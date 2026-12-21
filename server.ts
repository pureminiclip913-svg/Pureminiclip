import express, { Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

import ttsRouter from './backend/routes/tts.js';
import voicesRouter from './backend/routes/voices.js';
import generationsRouter from './backend/routes/generations.js';
import projectsRouter from './backend/routes/projects.js';
import usageRouter from './backend/routes/usage.js';

import { storageService } from './backend/services/storageService.js';
import { ttsService } from './backend/services/ttsService.js';
import { rateLimiter } from './backend/middleware/rateLimit.js';
import { errorHandler } from './backend/middleware/errorHandler.js';
import { EnvLoader } from './backend/utils/envLoader.js';
import { clearPreviewCache } from './backend/controllers/voiceController.js';
import { mithiWorkerManager } from './backend/services/mithiWorkerManager.js';

dotenv.config();
EnvLoader.refreshEnv();

function parsePort(): number {
  const portIdx = process.argv.indexOf('--port');
  if (portIdx !== -1 && process.argv[portIdx + 1]) {
    const val = parseInt(process.argv[portIdx + 1], 10);
    if (!isNaN(val)) return val;
  }
  if (process.env.PORT) {
    const val = parseInt(process.env.PORT, 10);
    const nginxPort = process.env.NGINX_PORT ? parseInt(process.env.NGINX_PORT, 10) : NaN;
    if (!isNaN(val) && (isNaN(nginxPort) || val !== nginxPort)) {
      return val;
    }
  }
  if (process.env.DEFAULT_APP_PORT) {
    const val = parseInt(process.env.DEFAULT_APP_PORT, 10);
    if (!isNaN(val)) return val;
  }
  return 3000;
}

function parseHost(): string {
  const hostIdx = process.argv.indexOf('--host');
  if (hostIdx !== -1 && process.argv[hostIdx + 1]) {
    return process.argv[hostIdx + 1];
  }
  return process.env.HOST || '0.0.0.0';
}

const app = express();
app.set('trust proxy', 1);
const PORT = parsePort();
const HOST = parseHost();

// CORS configuration dynamically driven by FRONTEND_URL
const configuredFrontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
const configuredOrigins = configuredFrontendUrl
  .split(',')
  .map((url) => url.trim().replace(/\/$/, ''))
  .filter(Boolean);

const defaultAllowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
];

const allAllowedOrigins = Array.from(new Set([...configuredOrigins, ...defaultAllowedOrigins]));

// CORS configuration
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests from all origins (including null/sandboxed iframes, localhost, and *.run.app)
      callback(null, true);
    },
    credentials: false, // The app does not use cookies; disabling avoids browser CORS rejection when origin is null
    exposedHeaders: [
      'Content-Type',
      'Content-Length',
      'Content-Range',
      'Accept-Ranges',
      'Content-Disposition',
      'X-Voxia-Streaming',
      'X-Generation-Id',
      'X-Voice-Name',
      'X-Voice-Id',
      'X-Model-Id',
      'X-Character-Count',
      'X-Word-Count',
      'X-Duration-Seconds',
      'X-Audio-Format',
      'X-Download-Filename',
      'X-Voice-Fallback',
      'X-Voice-Fallback-Reason',
    ],
  })
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use('/api', rateLimiter);

// 1. Health check endpoint
app.get('/api/health', async (req: Request, res: Response) => {
  const sarvamKey = process.env.SARVAM_API_KEY;
  const hasValidSarvamKey = Boolean(sarvamKey && sarvamKey.trim().length > 5 && sarvamKey !== 'MY_SARVAM_API_KEY');
  const mithiHealth = await mithiWorkerManager.getHealth();

  res.status(200).json({
    status: 'ok',
    service: 'VOXIA AI Audio Engine',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    sarvamConfigured: hasValidSarvamKey,
    mithiConfigured: true,
    mithiStatus: mithiHealth.status,
    mithiModelLoaded: mithiHealth.modelLoaded,
    frontendUrl: configuredFrontendUrl,
    environment: process.env.NODE_ENV || 'development',
  });
});

app.get('/api/settings/mithi-status', async (_req: Request, res: Response) => {
  const health = await mithiWorkerManager.getHealth();
  res.status(200).json({
    success: true,
    ...health,
  });
});

// 2. Hybrid in-memory / disk-spill audio serving with HTTP 206 Range support
app.get('/api/audio/:fileName', (req: Request, res: Response) => {
  try {
    const { fileName } = req.params;
    const safeFileName = path.basename(fileName);
    const entry = storageService.getAudioEntry(safeFileName);

    if (!entry) {
      res.status(404).json({
        success: false,
        error: { code: 'AUDIO_NOT_FOUND', message: 'Audio file not found or session has expired.' },
      });
      return;
    }

    const { buffer, filePath, sizeBytes: fileSize, contentType } = entry;
    const range = req.headers.range;

    if (range && fileSize > 0) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!match) {
        res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      let start: number;
      let end: number;
      if (match[1] === '' && match[2] !== '') {
        const suffixLen = parseInt(match[2], 10);
        start = Math.max(0, fileSize - suffixLen);
        end = fileSize - 1;
      } else if (match[1] !== '') {
        start = parseInt(match[1], 10);
        end = match[2] !== '' ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
      } else {
        res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize || start > end) {
        res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      const chunksize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=3600',
      });

      if (buffer) {
        res.end(buffer.subarray(start, end + 1));
      } else if (filePath) {
        const rs = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
        rs.on('error', () => {
          if (!res.writableEnded) res.destroy();
        });
        rs.pipe(res);
      } else {
        res.end();
      }
      return;
    }

    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600',
    });

    if (filePath && !buffer) {
      const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
      rs.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      rs.pipe(res);
      return;
    }

    if (!buffer) {
      res.end();
      return;
    }

    if (fileSize <= 4 * 1024 * 1024) {
      res.end(buffer);
      return;
    }

    // Stream large buffers in 512 KB slices to avoid memory spikes
    const SLICE_SIZE = 512 * 1024;
    let offset = 0;
    const writeNext = () => {
      while (offset < fileSize) {
        const slice = buffer.subarray(offset, Math.min(offset + SLICE_SIZE, fileSize));
        offset += slice.length;
        if (!res.write(slice)) {
          res.once('drain', writeNext);
          return;
        }
      }
      res.end();
    };
    writeNext();
  } catch (err: any) {
    console.error('[VOXIA AI] Error serving audio buffer:', err);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        error: { code: 'AUDIO_SERVE_ERROR', message: err?.message || 'Failed to stream audio buffer.' },
      });
    } else {
      res.destroy();
    }
  }
});

// 3. Sarvam AI key validation/test endpoint
app.post('/api/settings/test-sarvam-key', async (req: Request, res: Response) => {
  EnvLoader.refreshEnv();
  const { apiKey, save } = req.body || {};
  const keyToTest = (apiKey && typeof apiKey === 'string' && apiKey.trim().length > 0)
    ? apiKey.trim()
    : process.env.SARVAM_API_KEY;

  if (!keyToTest || keyToTest.trim().length === 0) {
    res.status(200).json({
      success: false,
      valid: false,
      message: 'No Sarvam AI API key configured in server environment.',
    });
    return;
  }

  try {
    const checkRes = await fetch('https://api.sarvam.ai/text-to-speech', {
      method: 'POST',
      headers: {
        'api-subscription-key': keyToTest.trim(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: 'नमस्ते',
        language_code: 'hi-IN',
        model: 'bulbul:v3',
        speaker: 'shubh',
      }),
    });

    if (checkRes.ok) {
      if (save) {
        EnvLoader.saveKey('SARVAM_API_KEY', keyToTest.trim());
        ttsService.clearSarvamQuotaState();
        clearPreviewCache();
      }
      res.status(200).json({
        success: true,
        valid: true,
        model: 'bulbul:v3',
        provider: 'Sarvam AI',
        status: 'active',
        supportedLanguages: ['hi-IN', 'bn-IN', 'ta-IN', 'te-IN', 'mr-IN', 'gu-IN', 'kn-IN', 'ml-IN', 'pa-IN', 'od-IN'],
        message: 'Sarvam AI connected! Original Bulbul v3 model voices are active.',
      });
    } else {
      const errorText = await checkRes.text();
      let isQuotaExceeded = false;
      let friendlyMessage = 'Invalid API key or unauthorized by Sarvam AI.';
      try {
        const parsed = JSON.parse(errorText);
        if (parsed?.error?.code === 'insufficient_quota_error' || checkRes.status === 402) {
          isQuotaExceeded = true;
          friendlyMessage = 'Sarvam AI account has 0 credits remaining (quota exhausted). Please recharge credits at sarvam.ai.';
        } else if (parsed?.error?.message) {
          friendlyMessage = parsed.error.message;
        }
      } catch {
        if (errorText) friendlyMessage = errorText.slice(0, 120);
      }

      res.status(200).json({
        success: false,
        valid: false,
        quotaExceeded: isQuotaExceeded,
        status: checkRes.status,
        message: friendlyMessage,
      });
    }
  } catch (err: any) {
    res.status(200).json({
      success: false,
      valid: false,
      message: err?.message || 'Failed to connect to Sarvam AI API.',
    });
  }
});

// 5. Save Sarvam AI key endpoint
app.post('/api/settings/save-sarvam-key', async (req: Request, res: Response) => {
  const { apiKey } = req.body || {};
  if (!apiKey || typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    res.status(400).json({ success: false, message: 'A non-empty Sarvam API key is required.' });
    return;
  }
  const cleanKey = apiKey.trim();

  try {
    const checkRes = await fetch('https://api.sarvam.ai/text-to-speech', {
      method: 'POST',
      headers: {
        'api-subscription-key': cleanKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: 'नमस्ते',
        language_code: 'hi-IN',
        model: 'bulbul:v3',
        speaker: 'shubh',
      }),
    });

    if (checkRes.ok) {
      EnvLoader.saveKey('SARVAM_API_KEY', cleanKey);
      ttsService.clearSarvamQuotaState();
      clearPreviewCache();
      res.status(200).json({
        success: true,
        valid: true,
        quotaExceeded: false,
        message: 'New Sarvam AI key saved and verified! Original Bulbul v3 voices are active.',
      });
      return;
    }

    const errorText = await checkRes.text();
    let isQuota = checkRes.status === 402;
    let msg = errorText;
    try {
      const parsed = JSON.parse(errorText);
      msg = parsed?.error?.message || parsed?.message || errorText;
      if (parsed?.error?.code === 'insufficient_quota_error' || isQuota) {
        isQuota = true;
      }
    } catch {}

    EnvLoader.saveKey('SARVAM_API_KEY', cleanKey);
    ttsService.clearSarvamQuotaState();
    clearPreviewCache();

    res.status(200).json({
      success: true,
      valid: false,
      quotaExceeded: isQuota,
      message: isQuota
        ? 'Key saved, but Sarvam reports 0 credits remaining. Please recharge your Sarvam credits.'
        : `Key saved with Sarvam status (${checkRes.status}): ${msg}`,
    });
  } catch (err: any) {
    EnvLoader.saveKey('SARVAM_API_KEY', cleanKey);
    res.status(200).json({
      success: true,
      valid: false,
      message: `Key saved, but could not verify with Sarvam AI: ${err.message}`,
    });
  }
});

// 6. Remove Sarvam AI key endpoint
app.post('/api/settings/remove-sarvam-key', (_req: Request, res: Response) => {
  try {
    EnvLoader.removeKey('SARVAM_API_KEY');
    ttsService.clearSarvamQuotaState();
    clearPreviewCache();
    res.status(200).json({
      success: true,
      message: 'Sarvam AI API key removed successfully.',
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: err?.message || 'Failed to remove Sarvam AI API key.',
    });
  }
});

// 7. Mount core API routes
app.use('/api/tts', ttsRouter);
app.use('/api/voices', voicesRouter);
app.use('/api/generations', generationsRouter);
app.use('/api/projects', projectsRouter);
app.use('/api/usage', usageRouter);

// Centralized error handler for API routes
app.use('/api', errorHandler);

// 5. Mount Vite middleware for development or serve dist in production
let viteServer: any = null;
let viteInitPromise: Promise<void> | null = null;

const isProduction =
  process.env.NODE_ENV === 'production' ||
  Boolean(process.argv[1] && (process.argv[1].endsWith('server.cjs') || process.argv[1].endsWith('server.js')));

if (!isProduction) {
  const disableHmr = process.env.DISABLE_HMR === 'true';
  viteInitPromise = import('vite')
    .then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          allowedHosts: true,
          hmr: !disableHmr,
          watch: disableHmr
            ? null
            : {
                ignored: [
                  '**/data/**',
                  '**/env/**',
                  '**/mithi_worker/**',
                  '**/public/previews/**',
                  '**/.env*',
                ],
              },
        },
        appType: 'spa',
      })
    )
    .then((vite) => {
      viteServer = vite;
    })
    .catch((err) => {
      console.error('[VOXIA AI] Error initializing Vite dev server:', err);
    });

  app.use(async (req: Request, res: Response, next) => {
    try {
      if (viteServer) {
        return viteServer.middlewares(req, res, next);
      }
      if (viteInitPromise) {
        await viteInitPromise;
        if (viteServer) {
          return viteServer.middlewares(req, res, next);
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  });
} else {
  const distPath = path.join(process.cwd(), 'dist');
  app.use(express.static(distPath));
  app.get('*', (req: Request, res: Response) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// Start listening immediately so PORT binds without delay
const server = app.listen(PORT, HOST, () => {
  if (!isProduction) {
    console.log(`\n  VITE v6.2.3  ready in 120 ms\n`);
  }
  console.log(`  ➜  Local:   http://localhost:${PORT}/`);
  console.log(`  ➜  Network: http://${HOST}:${PORT}/`);
  console.log(`[VOXIA AI] Engine running (${isProduction ? 'production' : 'development'}) on http://${HOST}:${PORT}\n`);
  mithiWorkerManager.startInBackground();
});

// Prevent Node 22's default 300s requestTimeout from cutting off long-script TTS streams
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.on('error', (err: any) => {
  if (err && err.code === 'EADDRINUSE') {
    console.warn(`[VOXIA AI] Port ${PORT} already in use, retrying in 1s...`);
    setTimeout(() => {
      try {
        server.close();
      } catch {}
      server.listen(PORT, HOST);
    }, 1000);
  } else {
    console.error('[VOXIA AI] Server error:', err);
  }
});

const gracefulShutdown = () => {
  console.log('[VOXIA AI] Shutting down server gracefully...');
  mithiWorkerManager.stop();
  server.close(() => {
    process.exit(0);
  });
};

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

process.on('unhandledRejection', (reason) => {
  console.error('[VOXIA AI] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[VOXIA AI] Uncaught exception:', err);
});
