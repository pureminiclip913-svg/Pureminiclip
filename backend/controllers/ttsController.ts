import { Request, Response, NextFunction } from 'express';
import { ttsService } from '../services/ttsService.js';
import { storageService } from '../services/storageService.js';
import { databaseService } from '../services/databaseService.js';
import { voiceService } from '../services/voiceService.js';
import { usageService } from '../services/usageService.js';
import { GenerationRecord } from '../types.js';

interface TTSJob {
  id: string;
  status: 'processing' | 'completed' | 'failed';
  progress: number;
  completedChunks: number;
  totalChunks: number;
  createdAt: number;
  generation?: GenerationRecord;
  error?: {
    code: string;
    message: string;
    statusCode: number;
  };
  listeners: Set<(force?: boolean) => void>;
  streamSubscribers: Set<(ev: Record<string, unknown>) => void>;
}

function notifyJobListeners(job: TTSJob, force = false): void {
  if (job.listeners.size === 0) return;
  const callbacks = Array.from(job.listeners);
  if (force) {
    job.listeners.clear();
  }
  for (const cb of callbacks) {
    try {
      cb(force);
    } catch {
      // ignore listener errors
    }
  }
}

function emitJobStreamEvent(job: TTSJob, ev: Record<string, unknown>): void {
  if (job.streamSubscribers.size === 0) return;
  const subs = Array.from(job.streamSubscribers);
  for (const cb of subs) {
    try {
      cb(ev);
    } catch {
      // ignore subscriber errors
    }
  }
}

const ttsJobs = new Map<string, TTSJob>();
const MAX_JOBS = 16;

function pruneOldJobs(): void {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [id, job] of ttsJobs.entries()) {
    if (job.status !== 'processing' && job.createdAt < cutoff) {
      ttsJobs.delete(id);
    }
  }
  if (ttsJobs.size > MAX_JOBS) {
    for (const [id, job] of ttsJobs.entries()) {
      if (ttsJobs.size <= MAX_JOBS) break;
      if (job.status !== 'processing') {
        ttsJobs.delete(id);
      }
    }
  }
}

function finalizeWavHeader(buffer: Buffer): Buffer {
  if (buffer.length >= 44 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') {
    const totalPcmBytes = buffer.length - 44;
    buffer.writeUInt32LE(totalPcmBytes + 36, 4);
    buffer.writeUInt32LE(totalPcmBytes, 40);
  }
  return buffer;
}

/**
 * Generate TTS audio.
 *
 * Provider selection is authoritative:
 * - google-*    -> Google Neural TTS
 * - sarvam-*    -> Sarvam AI Bulbul v3
 * - mithi-hi-*  -> Mithi v1 Edge (local open-source 24 kHz mono WAV)
 *
 * There is NO automatic provider/voice fallback for Mithi.
 */
export async function generateTTS(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const {
      text,
      voiceId,
      modelId,
      stability = 0.5,
      similarity = 0.75,
      style = 0.0,
      speed = 1.0,
      outputFormat = 'mp3_44100_128',
      projectId,
    } = req.body || {};

    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_TEXT',
          message: 'Text is required.',
        },
      });
      return;
    }

    if (typeof voiceId !== 'string' || !voiceId.trim()) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_VOICE',
          message: 'voiceId is required.',
        },
      });
      return;
    }

    const trimmedText = text.trim();
    const normalizedVoiceId = voiceId.trim();

    const isGoogleVoice = normalizedVoiceId.startsWith('google-');
    const isSarvamVoice = normalizedVoiceId.startsWith('sarvam-');
    const isMithiVoice = normalizedVoiceId.startsWith('mithi-hi-');

    // Provider-specific models are intentionally fixed because these providers
    // require their own model identifiers.
    const effectiveModelId = isGoogleVoice
      ? 'google_neural_tts'
      : isSarvamVoice
        ? 'bulbul:v3'
        : isMithiVoice
          ? 'mithi_v1_edge'
          : modelId || 'bulbul:v3';

    const voice = await voiceService.getVoiceById(normalizedVoiceId);
    const voiceName = voice?.name || 'Voice';

    const voiceSettings = {
      stability: Number(stability),
      similarity_boost: Number(similarity),
      style: Number(style),
      use_speaker_boost: true,
      speed: Number(speed),
    };

    // IMPORTANT:
    // ttsService is responsible for calling ONLY the provider represented by
    // normalizedVoiceId. If that provider fails, the error is propagated.
    const result = await ttsService.generateSpeech({
      text: trimmedText,
      voiceId: normalizedVoiceId,
      modelId: effectiveModelId,
      voiceSettings,
      outputFormat,
    });

    const wordCount = trimmedText.split(/\s+/).filter(Boolean).length;
    const ext = result.format.startsWith('wav')
      ? 'wav'
      : result.format.startsWith('pcm')
        ? 'raw'
        : 'mp3';
    const actualDuration = ttsService.getAudioDurationSeconds(result.audioBuffer, ext, wordCount);
    const today = new Date().toISOString().split('T')[0];

    const downloadFileName = `voxia-tts-${today}.${ext}`;
    const genId = `gen_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    // Track character usage only for credit-metered providers; Mithi is free & open-source
    if (!isMithiVoice) {
      await usageService.trackGeneration(trimmedText.length);
    }

    // Save generation metadata.
    const generationRecord: GenerationRecord = {
      id: genId,
      text: trimmedText,
      voiceId: normalizedVoiceId,
      voiceName,
      modelId: effectiveModelId,
      audioUrl: `/api/audio/${genId}`,
      audioFileName: downloadFileName,
      format: ext,
      audioSizeBytes: result.audioBuffer.length,
      characterCount: trimmedText.length,
      wordCount,
      durationSeconds: actualDuration,
      createdAt: new Date().toISOString(),
      status: 'completed',
      settings: voiceSettings,
      projectId: projectId || undefined,
      isFallback: result.isFallback,
      fallbackReason: result.fallbackReason,
    };

    await databaseService.createGeneration(generationRecord);

    // Keep audio in memory for subsequent API access without writing it to disk.
    storageService.cacheAudioInMemory(
      genId,
      result.audioBuffer,
      result.contentType,
      downloadFileName
    );

    const headers: Record<string, string | number> = {
      'Content-Type': result.contentType,
      'Content-Length': result.audioBuffer.length,
      'Content-Disposition': `inline; filename="${downloadFileName}"`,
      'X-Generation-Id': genId,
      'X-Voice-Name': encodeURIComponent(voiceName),
      'X-Voice-Id': normalizedVoiceId,
      'X-Model-Id': effectiveModelId,
      'X-Character-Count': String(trimmedText.length),
      'X-Word-Count': String(wordCount),
      'X-Duration-Seconds': String(actualDuration),
      'X-Audio-Format': ext,
      'X-Download-Filename': downloadFileName,
    };

    if (result.isFallback) {
      headers['X-Voice-Fallback'] = 'true';
      if (result.fallbackReason) {
        headers['X-Voice-Fallback-Reason'] = encodeURIComponent(result.fallbackReason);
      }
    }

    res.writeHead(200, headers);
    res.end(result.audioBuffer);
  } catch (err) {
    // Provider errors (including Sarvam quota/API errors) are passed to the
    // application's error handler. Nothing is silently retried with another voice.
    next(err);
  }
}

/**
 * Stream TTS audio.
 *
 * The selected provider/voice/model remains authoritative for every chunk.
 * There is NO automatic fallback.
 */
export async function streamTTS(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const {
      text,
      voiceId,
      modelId,
      stability = 0.5,
      similarity = 0.75,
      style = 0.0,
      speed = 1.0,
      outputFormat = 'mp3_44100_128',
      projectId,
    } = req.body || {};

    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_TEXT',
          message: 'Text is required.',
        },
      });
      return;
    }

    if (typeof voiceId !== 'string' || !voiceId.trim()) {
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_VOICE',
          message: 'voiceId is required.',
        },
      });
      return;
    }

    const trimmedText = text.trim();
    const normalizedVoiceId = voiceId.trim();

    const isGoogleVoice = normalizedVoiceId.startsWith('google-');
    const isSarvamVoice = normalizedVoiceId.startsWith('sarvam-');
    const isMithiVoice = normalizedVoiceId.startsWith('mithi-hi-');

    const effectiveModelId = isGoogleVoice
      ? 'google_neural_tts'
      : isSarvamVoice
        ? 'bulbul:v3'
        : isMithiVoice
          ? 'mithi_v1_edge'
          : modelId || 'bulbul:v3';

    const voice = await voiceService.getVoiceById(normalizedVoiceId);
    const voiceName = voice?.name || 'Voice';

    const voiceSettings = {
      stability: Number(stability),
      similarity_boost: Number(similarity),
      style: Number(style),
      use_speaker_boost: true,
      speed: Number(speed),
    };

    const streamResult = await ttsService.streamSpeech({
      text: trimmedText,
      voiceId: normalizedVoiceId,
      modelId: effectiveModelId,
      voiceSettings,
      outputFormat,
    });

    const { stream, contentType } = streamResult;

    const reader = stream.getReader();

    // Pre-read one chunk so provider initialization/API failures can be caught
    // before HTTP streaming headers are committed.
    const first = await reader.read();

    const today = new Date().toISOString().split('T')[0];

    const ext = isMithiVoice || contentType.includes('wav') || outputFormat.startsWith('wav')
      ? 'wav'
      : outputFormat.startsWith('pcm')
        ? 'raw'
        : 'mp3';

    const downloadFileName = `voxia-tts-${today}.${ext}`;
    const wordCount = trimmedText.split(/\s+/).filter(Boolean).length;
    const estimatedDuration = Math.max(1, Math.round((wordCount / 140) * 60));
    const genId = `gen_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    res.setHeader('Content-Type', contentType);
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Content-Disposition', `inline; filename="${downloadFileName}"`);
    res.setHeader('X-Voxia-Streaming', 'true');
    res.setHeader('X-Generation-Id', genId);
    res.setHeader('X-Voice-Name', encodeURIComponent(voiceName));
    res.setHeader('X-Voice-Id', normalizedVoiceId);
    res.setHeader('X-Model-Id', effectiveModelId);
    res.setHeader('X-Character-Count', String(trimmedText.length));
    res.setHeader('X-Word-Count', String(wordCount));
    res.setHeader('X-Duration-Seconds', String(estimatedDuration));
    res.setHeader('X-Audio-Format', ext);
    res.setHeader('X-Download-Filename', downloadFileName);

    if (streamResult.isFallback) {
      res.setHeader('X-Voice-Fallback', 'true');
      if (streamResult.fallbackReason) {
        res.setHeader('X-Voice-Fallback-Reason', encodeURIComponent(streamResult.fallbackReason));
      }
    }

    const collectedChunks: Buffer[] = [];

    if (first.value) {
      const chunkBuf = Buffer.from(first.value);
      collectedChunks.push(chunkBuf);
      res.write(chunkBuf);
    }

    if (first.done) {
      if (!isMithiVoice) {
        usageService.trackGeneration(trimmedText.length).catch(console.warn);
      }
      const totalBuffer = ext === 'wav' ? finalizeWavHeader(Buffer.concat(collectedChunks)) : Buffer.concat(collectedChunks);
      const actualDuration = ttsService.getAudioDurationSeconds(totalBuffer, ext, wordCount);
      storageService.cacheAudioInMemory(genId, totalBuffer, contentType, downloadFileName);
      const record: GenerationRecord = {
        id: genId,
        text: trimmedText,
        voiceId: normalizedVoiceId,
        voiceName,
        modelId: effectiveModelId,
        audioUrl: `/api/audio/${genId}`,
        audioFileName: downloadFileName,
        format: ext,
        audioSizeBytes: totalBuffer.length,
        characterCount: trimmedText.length,
        wordCount,
        durationSeconds: actualDuration,
        createdAt: new Date().toISOString(),
        status: 'completed',
        settings: voiceSettings,
        projectId: projectId || undefined,
        isFallback: streamResult.isFallback,
        fallbackReason: streamResult.fallbackReason,
      };
      databaseService.createGeneration(record).catch(console.warn);
      res.end();
      return;
    }

    const pump = async () => {
      while (true) {
        if (res.destroyed || res.writableEnded) {
          await reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();

        if (done) {
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          break;
        }

        if (value) {
          const chunkBuf = Buffer.from(value);
          collectedChunks.push(chunkBuf);
          if (!res.destroyed && !res.writableEnded) {
            res.write(chunkBuf);
          }
        }
      }

      // Post-stream accounting/storage should not interrupt an already
      // completed audio response.
      try {
        if (!isMithiVoice) {
          await usageService.trackGeneration(trimmedText.length);
        }

        const totalBuffer = ext === 'wav' ? finalizeWavHeader(Buffer.concat(collectedChunks)) : Buffer.concat(collectedChunks);
        const actualDuration = ttsService.getAudioDurationSeconds(totalBuffer, ext, wordCount);

        storageService.cacheAudioInMemory(
          genId,
          totalBuffer,
          contentType,
          downloadFileName
        );

        const record: GenerationRecord = {
          id: genId,
          text: trimmedText,
          voiceId: normalizedVoiceId,
          voiceName,
          modelId: effectiveModelId,
          audioUrl: `/api/audio/${genId}`,
          audioFileName: downloadFileName,
          format: ext,
          audioSizeBytes: totalBuffer.length,
          characterCount: trimmedText.length,
          wordCount,
          durationSeconds: actualDuration,
          createdAt: new Date().toISOString(),
          status: 'completed',
          settings: voiceSettings,
          projectId: projectId || undefined,
          isFallback: streamResult.isFallback,
          fallbackReason: streamResult.fallbackReason,
        };

        await databaseService.createGeneration(record);
      } catch (err) {
        console.warn('Notice during post-stream accounting:', err);
      }
    };

    pump().catch((err) => {
      console.error('Error during streaming chunk pipe:', err);

      if (!res.headersSent) {
        next(err);
      } else {
        // Destroy the stream so the client detects an incomplete transfer rather than saving truncated audio
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    });
  } catch (err) {
    next(err);
  }
}

function startTTSJobInBackground(params: {
  trimmedText: string;
  normalizedVoiceId: string;
  effectiveModelId: string;
  voiceName: string;
  voiceSettings: {
    stability: number;
    similarity_boost: number;
    style: number;
    use_speaker_boost: boolean;
    speed: number;
  };
  outputFormat: string;
  projectId?: string;
  onProgressEvent?: (event: Record<string, unknown>) => void;
}): { job: TTSJob; jobPromise: Promise<void> } {
  const {
    trimmedText,
    normalizedVoiceId,
    effectiveModelId,
    voiceName,
    voiceSettings,
    outputFormat,
    projectId,
    onProgressEvent,
  } = params;

  const isMithiVoice = normalizedVoiceId.startsWith('mithi-hi-');
  const jobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const job: TTSJob = {
    id: jobId,
    status: 'processing',
    progress: 0,
    completedChunks: 0,
    totalChunks: 1,
    createdAt: Date.now(),
    listeners: new Set(),
    streamSubscribers: new Set(),
  };
  ttsJobs.set(jobId, job);

  const jobPromise = (async () => {
    try {
      const result = await ttsService.generateSpeech({
        text: trimmedText,
        voiceId: normalizedVoiceId,
        modelId: effectiveModelId,
        voiceSettings,
        outputFormat,
        onProgress: (completedChunks, totalChunks) => {
          job.completedChunks = completedChunks;
          job.totalChunks = Math.max(1, totalChunks);
          job.progress = Math.min(99, Math.round((completedChunks / Math.max(1, totalChunks)) * 100));
          notifyJobListeners(job, false);
          const ev = {
            type: 'progress',
            jobId,
            progress: job.progress,
            completedChunks: job.completedChunks,
            totalChunks: job.totalChunks,
          };
          onProgressEvent?.(ev);
          emitJobStreamEvent(job, ev);
        },
      });

      const wordCount = trimmedText.split(/\s+/).filter(Boolean).length;
      const today = new Date().toISOString().split('T')[0];
      const ext = result.format.startsWith('wav')
        ? 'wav'
        : result.format.startsWith('pcm')
          ? 'raw'
          : 'mp3';
      const actualDuration = ttsService.getAudioDurationSeconds(result.audioBuffer, ext, wordCount);
      const downloadFileName = `voxia-tts-${today}.${ext}`;
      const genId = `gen_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

      if (!isMithiVoice) {
        await usageService.trackGeneration(trimmedText.length);
      }

      const generationRecord: GenerationRecord = {
        id: genId,
        text: trimmedText,
        voiceId: normalizedVoiceId,
        voiceName,
        modelId: effectiveModelId,
        audioUrl: `/api/audio/${genId}`,
        audioFileName: downloadFileName,
        format: ext,
        audioSizeBytes: result.audioBuffer.length,
        characterCount: trimmedText.length,
        wordCount,
        durationSeconds: actualDuration,
        createdAt: new Date().toISOString(),
        status: 'completed',
        settings: voiceSettings,
        projectId: projectId || undefined,
        isFallback: result.isFallback,
        fallbackReason: result.fallbackReason,
      };

      storageService.cacheAudioInMemory(genId, result.audioBuffer, result.contentType, downloadFileName);
      await databaseService.createGeneration(generationRecord);

      job.generation = generationRecord;
      job.progress = 100;
      job.status = 'completed';
      notifyJobListeners(job, true);
      const completedEv = {
        type: 'completed',
        jobId,
        progress: 100,
        completedChunks: job.completedChunks,
        totalChunks: job.totalChunks,
        generation: generationRecord,
      };
      onProgressEvent?.(completedEv);
      emitJobStreamEvent(job, completedEv);
    } catch (err: any) {
      job.status = 'failed';
      job.error = {
        code: err?.code || 'TTS_JOB_FAILED',
        message: err?.message || 'Speech generation failed.',
        statusCode: Number(err?.statusCode || 500),
      };
      notifyJobListeners(job, true);
      const failedEv = {
        type: 'failed',
        jobId,
        error: job.error,
      };
      onProgressEvent?.(failedEv);
      emitJobStreamEvent(job, failedEv);
    }
  })();

  return { job, jobPromise };
}

function attachNDJSONStreamToJob(job: TTSJob, res: Response, emitStarted: boolean): Promise<void> {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  return new Promise<void>((resolve) => {
    let streamClosed = false;

    const writeLine = (payload: Record<string, unknown>) => {
      if (streamClosed || res.writableEnded || res.destroyed) return;
      try {
        res.write(`${JSON.stringify(payload)}\n`);
      } catch {
        streamClosed = true;
      }
    };

    const cleanup = () => {
      if (streamClosed) return;
      streamClosed = true;
      clearInterval(heartbeat);
      clearTimeout(rolloverTimer);
      job.streamSubscribers.delete(onEvent);
      res.off('close', cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      resolve();
    };

    const onEvent = (ev: Record<string, unknown>) => {
      writeLine(ev);
      if (ev.type === 'completed' || ev.type === 'failed') {
        cleanup();
      }
    };

    // Keep connection warm and gracefully roll over at 240s before nginx/Cloud Run 300s proxy timeout
    const heartbeat = setInterval(() => {
      writeLine({ type: 'heartbeat' });
    }, 5000);

    const rolloverTimer = setTimeout(() => {
      writeLine({
        type: 'rollover',
        jobId: job.id,
        progress: job.progress,
        completedChunks: job.completedChunks,
        totalChunks: job.totalChunks,
      });
      cleanup();
    }, 240000);

    res.on('close', cleanup);
    job.streamSubscribers.add(onEvent);

    if (emitStarted) {
      writeLine({
        type: 'started',
        jobId: job.id,
        status: job.status,
        progress: job.progress,
        completedChunks: job.completedChunks,
        totalChunks: job.totalChunks,
      });
    }

    if (job.status === 'completed' && job.generation) {
      writeLine({
        type: 'completed',
        jobId: job.id,
        progress: 100,
        completedChunks: job.completedChunks,
        totalChunks: job.totalChunks,
        generation: job.generation,
      });
      cleanup();
    } else if (job.status === 'failed') {
      writeLine({
        type: 'failed',
        jobId: job.id,
        error: job.error,
      });
      cleanup();
    }
  });
}

/**
 * Single-connection NDJSON stream for long-script TTS jobs.
 * Emits jobId, live chunk progress, keep-alive heartbeats, clean 240s rollover, and completion metadata.
 */
export async function streamTTSJob(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const {
      text,
      voiceId,
      modelId,
      stability = 0.5,
      similarity = 0.75,
      style = 0.0,
      speed = 1.0,
      outputFormat = 'mp3_44100_128',
      projectId,
    } = req.body || {};

    const trimmedText = String(text || '').trim();
    const normalizedVoiceId = String(voiceId || '').trim();

    if (!trimmedText || !normalizedVoiceId) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_REQUEST', message: 'text and voiceId are required.' },
      });
      return;
    }

    pruneOldJobs();

    const isGoogleVoice = normalizedVoiceId.startsWith('google-');
    const isSarvamVoice = normalizedVoiceId.startsWith('sarvam-');
    const isMithiVoice = normalizedVoiceId.startsWith('mithi-hi-');

    const effectiveModelId = isGoogleVoice
      ? 'google_neural_tts'
      : isSarvamVoice
        ? 'bulbul:v3'
        : isMithiVoice
          ? 'mithi_v1_edge'
          : modelId || 'bulbul:v3';

    const voice = await voiceService.getVoiceById(normalizedVoiceId);
    const voiceName = voice?.name || 'Voice';

    const voiceSettings = {
      stability: Number(stability),
      similarity_boost: Number(similarity),
      style: Number(style),
      use_speaker_boost: true,
      speed: Number(speed),
    };

    const { job } = startTTSJobInBackground({
      trimmedText,
      normalizedVoiceId,
      effectiveModelId,
      voiceName,
      voiceSettings,
      outputFormat,
      projectId,
    });

    await attachNDJSONStreamToJob(job, res, true);
  } catch (err) {
    if (!res.headersSent) {
      next(err);
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

/**
 * Reconnectable NDJSON stream for an already-started TTS job.
 */
export async function streamExistingTTSJob(req: Request, res: Response): Promise<void> {
  const { jobId } = req.params;
  const job = ttsJobs.get(jobId);
  if (!job) {
    res.status(404).json({
      success: false,
      error: {
        code: 'JOB_NOT_FOUND',
        message: 'Synthesis job not found or expired.',
      },
    });
    return;
  }

  await attachNDJSONStreamToJob(job, res, true);
}

/**
 * Start an asynchronous long-script TTS job (prevents HTTP gateway/proxy timeouts on long scripts).
 */
export async function createTTSJob(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const {
      text,
      voiceId,
      modelId,
      stability = 0.5,
      similarity = 0.75,
      style = 0.0,
      speed = 1.0,
      outputFormat = 'mp3_44100_128',
      projectId,
    } = req.body || {};

    const trimmedText = String(text || '').trim();
    const normalizedVoiceId = String(voiceId || '').trim();

    if (!trimmedText || !normalizedVoiceId) {
      res.status(400).json({
        success: false,
        error: { code: 'INVALID_REQUEST', message: 'text and voiceId are required.' },
      });
      return;
    }

    pruneOldJobs();

    const isGoogleVoice = normalizedVoiceId.startsWith('google-');
    const isSarvamVoice = normalizedVoiceId.startsWith('sarvam-');
    const isMithiVoice = normalizedVoiceId.startsWith('mithi-hi-');

    const effectiveModelId = isGoogleVoice
      ? 'google_neural_tts'
      : isSarvamVoice
        ? 'bulbul:v3'
        : isMithiVoice
          ? 'mithi_v1_edge'
          : modelId || 'bulbul:v3';

    const voice = await voiceService.getVoiceById(normalizedVoiceId);
    const voiceName = voice?.name || 'Voice';

    const voiceSettings = {
      stability: Number(stability),
      similarity_boost: Number(similarity),
      style: Number(style),
      use_speaker_boost: true,
      speed: Number(speed),
    };

    const { job, jobPromise } = startTTSJobInBackground({
      trimmedText,
      normalizedVoiceId,
      effectiveModelId,
      voiceName,
      voiceSettings,
      outputFormat,
      projectId,
    });

    // Give fast requests up to 2.5s to finish in a single HTTP round-trip so polling isn't needed at all
    await Promise.race([
      jobPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 2500)),
    ]);

    if (res.writableEnded || res.destroyed) {
      return;
    }

    res.status(job.status === 'processing' ? 202 : 200).json({
      success: true,
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      completedChunks: job.completedChunks,
      totalChunks: job.totalChunks,
      generation: job.generation,
      error: job.error,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Poll status of an asynchronous long-script TTS job.
 * Supports optional ?waitMs=12000&lastProgress=N long-polling: wakes immediately when job finishes
 * or advances by >=20%, eliminating burst polling that can trip proxy 429 limits.
 */
export async function getTTSJobStatus(req: Request, res: Response): Promise<void> {
  const { jobId } = req.params;
  const job = ttsJobs.get(jobId);
  if (!job) {
    res.status(404).json({
      success: false,
      error: {
        code: 'JOB_NOT_FOUND',
        message: 'Synthesis job not found or expired.',
      },
    });
    return;
  }

  const rawWait = parseInt(String(req.query.waitMs || '0'), 10);
  const waitMs = Number.isFinite(rawWait) ? Math.max(0, Math.min(rawWait, 25000)) : 0;
  const rawLastProgress = parseInt(String(req.query.lastProgress ?? '-1'), 10);
  const rawLastChunks = parseInt(String(req.query.lastChunks ?? '-1'), 10);

  const shouldWait = () => {
    if (job.status !== 'processing') return false;
    if (!Number.isNaN(rawLastProgress) && rawLastProgress >= 0) {
      return job.progress < rawLastProgress + 20;
    }
    if (!Number.isNaN(rawLastChunks) && rawLastChunks >= 0) {
      return job.completedChunks <= rawLastChunks;
    }
    return true;
  };

  if (waitMs > 0 && shouldWait()) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.listeners.delete(onUpdate);
        res.off('close', cleanup);
        resolve();
      };
      const onUpdate = (force?: boolean) => {
        if (force || !shouldWait()) {
          cleanup();
        }
      };
      const timer = setTimeout(cleanup, waitMs);
      job.listeners.add(onUpdate);
      res.on('close', cleanup);
    });
  }

  if (res.writableEnded || res.destroyed) {
    return;
  }

  res.status(200).json({
    success: true,
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    completedChunks: job.completedChunks,
    totalChunks: job.totalChunks,
    generation: job.generation,
    error: job.error,
  });
}
