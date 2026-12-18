import { Request, Response, NextFunction } from 'express';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { voiceService } from '../services/voiceService.js';
import { ttsService } from '../services/ttsService.js';

// Ephemeral cache for generated preview audio samples with exact MIME content type
interface CachedPreview {
  buffer: Buffer;
  contentType: string;
}
const previewCache = new Map<string, CachedPreview>();
const inFlightPreviewGeneration = new Map<string, Promise<CachedPreview>>();

/**
 * Applies audio transformations (pitch shift, tempo, EQ) via ffmpeg
 */
function applyAudioFilter(inputBuffer: Buffer, filterStr: string): Promise<Buffer> {
  return new Promise((resolve) => {
    try {
      const ff = spawn('ffmpeg', [
        '-i', 'pipe:0',
        '-af', filterStr,
        '-f', 'mp3',
        '-b:a', '128k',
        'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'ignore'] });

      const chunks: Buffer[] = [];
      ff.stdout.on('data', (chunk) => chunks.push(chunk));
      ff.on('close', (code) => {
        if (code === 0 && chunks.length > 0) {
          resolve(Buffer.concat(chunks));
        } else {
          resolve(inputBuffer);
        }
      });
      ff.on('error', () => resolve(inputBuffer));

      ff.stdin.write(inputBuffer);
      ff.stdin.end();
    } catch {
      resolve(inputBuffer);
    }
  });
}

export function clearPreviewCache(): void {
  previewCache.clear();
}

// Google Free Voice tailored speech profiles
const GOOGLE_VOICE_PROFILES: Record<string, { text: string; lang: string; filter?: string }> = {
  'google-en-us-journey': {
    text: 'Hello! I am Journey. Ready to bring your stories alive with natural, expressive American narration.',
    lang: 'en-US',
    filter: 'equalizer=f=3000:t=q:w=1:g=2',
  },
  'google-en-us-studio': {
    text: 'Welcome. This is Studio Voice, engineered for balanced, authoritative, and professional audiobooks.',
    lang: 'en-US',
    filter: 'asetrate=24000*0.82,atempo=1.22,equalizer=f=180:t=q:w=1:g=4',
  },
  'google-en-gb-oxford': {
    text: 'Good afternoon. Welcome to Oxford English. Poised, articulate, and crafted for literature and documentaries.',
    lang: 'en-GB',
    filter: 'equalizer=f=2500:t=q:w=1:g=2',
  },
  'google-en-gb-gentleman': {
    text: 'Good evening. This is the British Gentleman voice, deep, measured, and distinguished for high-end narratives.',
    lang: 'en-GB',
    filter: 'asetrate=24000*0.78,atempo=1.28,equalizer=f=160:t=q:w=1:g=5',
  },
  'google-en-au': {
    text: "G'day! This is Australian English, bright, energetic, and perfect for conversational media.",
    lang: 'en-AU',
  },
  'google-en-in': {
    text: 'Namaste and welcome. This is Indian English, clear and articulate for educational media and explainers.',
    lang: 'en-IN',
  },
  'google-en-ca': {
    text: 'Hello, this is Canadian English, clean, steady, and dependable for instructional broadcasts.',
    lang: 'en-CA',
  },
  'google-en-ie': {
    text: 'Top of the morning to you! This is Irish English, full of melodic warmth and storytelling charm.',
    lang: 'en-IE',
  },
  'google-en-za': {
    text: 'Hello there! This is South African English, dynamic and modern for global audio productions.',
    lang: 'en-ZA',
  },
  'google-hi-in': {
    text: 'नमस्ते! मैं हिंदी एक्सप्रेसिव आवाज़ हूँ। आपकी कहानियों और पॉडकास्ट के लिए प्रस्तुत।',
    lang: 'hi',
  },
  'google-hi-in-male': {
    text: 'नमस्कार। यह हिंदी स्टूडियो वॉइस है। समाचार, आख्यान और गंभीर प्रस्तुतियों के लिए उपयुक्त।',
    lang: 'hi',
    filter: 'asetrate=24000*0.80,atempo=1.25,equalizer=f=200:t=q:w=1:g=4',
  },
};

export async function getVoices(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const forceRefresh = req.query.refresh === 'true';
    const result = await voiceService.getVoices(forceRefresh);

    res.status(200).json({
      success: true,
      provider: result.provider,
      hasApiKey: result.hasApiKey,
      count: result.voices.length,
      voices: result.voices,
    });
  } catch (err) {
    next(err);
  }
}

export async function getVoiceById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { voiceId } = req.params;
    const voice = await voiceService.getVoiceById(voiceId);

    if (!voice) {
      res.status(404).json({
        success: false,
        error: {
          code: 'VOICE_NOT_FOUND',
          message: `Voice with ID '${voiceId}' was not found.`,
        },
      });
      return;
    }

    res.status(200).json({
      success: true,
      voice,
    });
  } catch (err) {
    next(err);
  }
}

export async function previewVoice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { voiceId } = req.body || {};
    if (!voiceId) {
      res.status(400).json({
        success: false,
        error: {
          code: 'MISSING_VOICE_ID',
          message: 'voiceId is required to preview a voice.',
        },
      });
      return;
    }

    const voice = await voiceService.getVoiceById(voiceId);
    if (!voice) {
      res.status(404).json({
        success: false,
        error: {
          code: 'VOICE_NOT_FOUND',
          message: `Voice with ID '${voiceId}' was not found.`,
        },
      });
      return;
    }

    res.status(200).json({
      success: true,
      voiceId: voice.voice_id,
      name: voice.name,
      previewUrl: `/api/voices/preview-audio/${voice.voice_id}`,
    });
  } catch (err) {
    next(err);
  }
}

export async function getVoicePreviewAudio(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { voiceId } = req.params;
    const voice = await voiceService.getVoiceById(voiceId);

    if (!voice) {
      res.status(404).send('Voice not found');
      return;
    }

    const isMithiVoice = voice.provider === 'mithi' || voice.voice_id.startsWith('mithi-hi-');
    const previewExt = isMithiVoice ? 'wav' : 'mp3';
    const expectedContentType = isMithiVoice ? 'audio/wav' : 'audio/mpeg';

    // 1. If already cached in memory, serve immediately with its exact contentType
    const cached = previewCache.get(voiceId);
    if (cached) {
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Content-Length', cached.buffer.length);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(cached.buffer);
      return;
    }

    // 2. Check pre-rendered disk preview files using provider-specific extension (.wav for Mithi, .mp3 for Google/Sarvam)
    const diskPaths = [
      path.resolve(process.cwd(), 'public', 'previews', `${voiceId}.${previewExt}`),
      path.resolve(process.cwd(), 'data', 'previews', `${voiceId}.${previewExt}`),
    ];
    for (const p of diskPaths) {
      if (fs.existsSync(p)) {
        try {
          const buf = fs.readFileSync(p);
          const isValidDiskAsset = isMithiVoice
            ? buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE'
            : buf.length > 0;
          if (isValidDiskAsset) {
            previewCache.set(voiceId, { buffer: buf, contentType: expectedContentType });
            res.setHeader('Content-Type', expectedContentType);
            res.setHeader('Content-Length', buf.length);
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.send(buf);
            return;
          }
        } catch (err) {
          console.warn(`[VoiceController] Notice reading disk preview for ${voiceId}:`, err);
        }
      }
    }

    // 3. If Mithi v1 Edge voice, synthesize authentic 24 kHz mono WAV preview using the exact selected speaker
    if (isMithiVoice) {
      const sampleText =
        voice.sampleText ||
        `नमस्ते, मैं ${voice.name} हूँ। यह मीठी v1 एज मॉडल की वास्तविक हिंदी आवाज़ है।`;

      try {
        let pending = inFlightPreviewGeneration.get(voiceId);
        if (!pending) {
          pending = (async () => {
            const result = await ttsService.synthesizeWithMithi({
              text: sampleText,
              voiceId: voice.voice_id,
              outputFormat: 'wav_24000_16',
            });
            const entry: CachedPreview = {
              buffer: result.audioBuffer,
              contentType: 'audio/wav',
            };
            previewCache.set(voiceId, entry);
            try {
              const savePath = path.resolve(process.cwd(), 'public', 'previews', `${voiceId}.wav`);
              const saveDir = path.dirname(savePath);
              if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true });
              fs.writeFileSync(savePath, result.audioBuffer);
            } catch {}
            return entry;
          })().finally(() => {
            inFlightPreviewGeneration.delete(voiceId);
          });
          inFlightPreviewGeneration.set(voiceId, pending);
        }

        const entry = await pending;
        res.setHeader('Content-Type', entry.contentType);
        res.setHeader('Content-Length', entry.buffer.length);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(entry.buffer);
        return;
      } catch (err: any) {
        const statusCode = err?.statusCode || 503;
        res.status(statusCode).json({
          success: false,
          error: {
            code: err?.code || 'MITHI_PREVIEW_UNAVAILABLE',
            message: err?.message || `Failed to generate Mithi preview for ${voice.name}.`,
          },
        });
        return;
      }
    }

    // 4. If Google free voice, synthesize distinctive sample in that voice's accent and acoustic profile
    if (voice.provider === 'google' || voice.voice_id.startsWith('google-')) {
      const profile = GOOGLE_VOICE_PROFILES[voice.voice_id] || {
        text: voice.sampleText || `Hello, this is ${voice.name}, ready for your voice productions.`,
        lang: voice.languageCode || voice.labels?.language_code || 'en-US',
      };

      let buffer = await ttsService.fetchTTSChunk(profile.text, profile.lang);
      if (profile.filter && buffer.length > 0) {
        buffer = await applyAudioFilter(buffer, profile.filter);
      }

      if (buffer && buffer.length > 0) {
        previewCache.set(voiceId, { buffer, contentType: 'audio/mpeg' });
        try {
          const savePath = path.resolve(process.cwd(), 'public', 'previews', `${voiceId}.mp3`);
          const saveDir = path.dirname(savePath);
          if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true });
          fs.writeFileSync(savePath, buffer);
        } catch {}
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Content-Length', buffer.length);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.send(buffer);
        return;
      }
    }

    // 5. If Sarvam AI voice, synthesize preview using the EXACT SAME Sarvam API integration as full-text audio generation
    if (voice.provider === 'sarvam' || voice.voice_id.startsWith('sarvam-')) {
      const sampleText = voice.sampleText || `नमस्कार, यह सर्वम एआई की ${voice.name} आवाज़ है।`;

      try {
        const result = await ttsService.synthesizeWithSarvamAI({
          text: sampleText,
          voiceId: voice.voice_id,
          outputFormat: 'mp3_44100_128',
        });

        // Ensure that preview only plays the authentic selected Sarvam AI voice (no Google TTS fallback)
        if (result && !result.isFallback && result.audioBuffer && result.audioBuffer.length > 0) {
          previewCache.set(voiceId, { buffer: result.audioBuffer, contentType: 'audio/mpeg' });
          try {
            const savePath = path.resolve(process.cwd(), 'public', 'previews', `${voiceId}.mp3`);
            const saveDir = path.dirname(savePath);
            if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true });
            fs.writeFileSync(savePath, result.audioBuffer);
          } catch {}
          res.setHeader('Content-Type', 'audio/mpeg');
          res.setHeader('Content-Length', result.audioBuffer.length);
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.send(result.audioBuffer);
          return;
        }

        // When Sarvam voice preview cannot be generated from Sarvam AI, return 503 error instead of playing Google TTS
        res.status(503).json({
          success: false,
          error: {
            code: 'SARVAM_PREVIEW_UNAVAILABLE',
            message: result?.fallbackReason || `Sarvam AI preview is unavailable for ${voice.name}.`,
          },
        });
        return;
      } catch (err: any) {
        res.status(502).json({
          success: false,
          error: {
            code: 'SARVAM_API_ERROR',
            message: err?.message || 'Failed to synthesize Sarvam voice preview.',
          },
        });
        return;
      }
    }

    res.status(404).send('Preview audio not available');
  } catch (err) {
    next(err);
  }
}

