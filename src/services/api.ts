import {
  Voice,
  Generation,
  Project,
  UsageInfo,
  HealthStatus,
  VoiceSettings,
} from '../types';

export interface TTSRequestOptions {
  text: string;
  voiceId: string;
  modelId?: string;
  stability?: number;
  similarity?: number;
  style?: number;
  speed?: number;
  outputFormat?: string;
  projectId?: string;
}

class ApiService {
  private baseUrl = '/api';

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;
    const headers = {
      'Content-Type': 'application/json',
      ...options.headers,
    };

    const res = await fetch(url, { ...options, headers });
    const rawText = await res.text();
    let data: any = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }

    if (!res.ok || data?.success === false) {
      const fallbackMsg =
        res.status === 429
          ? 'The server proxy rate limit was temporarily reached (429). Please wait a few seconds and try again.'
          : res.status === 502 || res.status === 503 || res.status === 504
          ? `Server temporarily unavailable (${res.status}). Please try again in a moment.`
          : `Request failed (${res.status})`;
      const errorMsg = data?.error?.message || data?.message || fallbackMsg;
      const error: any = new Error(errorMsg);
      error.code = data?.error?.code || 'API_ERROR';
      error.status = res.status;
      throw error;
    }

    return (data ?? {}) as T;
  }

  // Health
  public async getHealth(): Promise<HealthStatus> {
    const res = await fetch(`${this.baseUrl}/health`);
    if (!res.ok) {
      throw new Error('Server health check failed');
    }
    return res.json();
  }

  public async checkHealth(): Promise<HealthStatus> {
    return this.getHealth();
  }

  // Voices
  public async getVoices(refresh = false): Promise<Voice[]> {
    const res = await this.request<{ success: boolean; voices: Voice[]; provider: string; hasApiKey: boolean }>(
      `/voices${refresh ? '?refresh=true' : ''}`
    );
    return res.voices;
  }

  public async getVoicesWithMetadata(refresh = false): Promise<{ voices: Voice[]; provider: string; hasApiKey: boolean }> {
    return this.request<{ success: boolean; voices: Voice[]; provider: string; hasApiKey: boolean }>(
      `/voices${refresh ? '?refresh=true' : ''}`
    );
  }

  public async getVoiceById(voiceId: string): Promise<Voice> {
    const res = await this.request<{ success: boolean; voice: Voice }>(`/voices/${voiceId}`);
    return res.voice;
  }

  public async previewVoice(voiceId: string): Promise<{ previewUrl: string; name: string }> {
    return this.request<{ success: boolean; previewUrl: string; name: string; voiceId: string }>(
      '/voices/preview',
      {
        method: 'POST',
        body: JSON.stringify({ voiceId }),
      }
    );
  }

  private parseRetryAfterMs(res: Response): number | null {
    const raw = res.headers.get('retry-after');
    if (!raw) return null;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(35000, Math.max(0, secs * 1000));
    }
    return null;
  }

  private get429BackoffMs(res: Response | null, errorAttempt: number): number {
    const schedule = [5000, 10000, 15000, 20000, 25000, 30000];
    const base = schedule[Math.min(Math.max(0, errorAttempt - 1), schedule.length - 1)];
    const jitter = Math.floor(Math.random() * 1000);
    const headerMs = res ? this.parseRetryAfterMs(res) ?? 0 : 0;
    return Math.max(headerMs, base + jitter);
  }

  private async parseFriendlyError(res: Response, fallbackMsg: string): Promise<string> {
    if (res.status === 429) {
      return 'The server proxy rate limit was temporarily reached (429). Please wait a few seconds and try again.';
    }

    if (res.status === 502 || res.status === 503 || res.status === 504) {
      try {
        const text = await res.text();
        try {
          const errData = JSON.parse(text);
          const msg = errData?.error?.message || errData?.message;
          if (msg) return msg;
        } catch {
          // Non-JSON proxy/gateway response (e.g. nginx 502 Bad Gateway HTML)
        }
      } catch {
        // ignore read error
      }
      return `The VOXIA audio service is temporarily restarting or busy (${res.status}). Please try again in a few seconds.`;
    }

    try {
      const text = await res.text();
      try {
        const errData = JSON.parse(text);
        return errData?.error?.message || errData?.message || fallbackMsg;
      } catch {
        const trimmed = text.trim();
        if (trimmed && trimmed.length < 200 && !trimmed.includes('<!DOCTYPE') && !trimmed.includes('<html')) {
          return trimmed;
        }
      }
    } catch {
      // ignore read error
    }
    return fallbackMsg;
  }

  private async startTTSJobWithRetry(
    options: TTSRequestOptions,
    maxAttempts = 8
  ): Promise<{
    jobId: string;
    status?: 'processing' | 'completed' | 'failed';
    progress?: number;
    completedChunks?: number;
    totalChunks?: number;
    generation?: Generation;
    error?: { message?: string };
  }> {
    let lastError: Error | null = null;
    let rateLimitCount = 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let retryWaitMs = 1800 + attempt * 1000;
      try {
        const startRes = await fetch(`${this.baseUrl}/tts/jobs`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(options),
        });

        if (startRes.ok) {
          return (await startRes.json()) as {
            jobId: string;
            status?: 'processing' | 'completed' | 'failed';
            progress?: number;
            completedChunks?: number;
            totalChunks?: number;
            generation?: Generation;
            error?: { message?: string };
          };
        }

        if (startRes.status === 429) {
          rateLimitCount += 1;
          retryWaitMs = this.get429BackoffMs(startRes, rateLimitCount);
        }

        const msg = await this.parseFriendlyError(
          startRes,
          `Failed to start long-script synthesis (${startRes.status})`
        );
        lastError = new Error(msg);

        if (startRes.status < 500 && startRes.status !== 429) {
          throw lastError;
        }
      } catch (err: any) {
        if (
          err instanceof Error &&
          lastError === err &&
          !/\(5\d\d\)|restarting or busy|rate limit/i.test(err.message)
        ) {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
      }

      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, retryWaitMs));
      }
    }

    throw lastError || new Error('Failed to start speech synthesis job.');
  }

  // TTS Standard Generation - returns Blob URL for immediate browser playback and download
  public async generateTTS(
    options: TTSRequestOptions,
    onProgress?: (info: { percent: number; completedChunks: number; totalChunks: number }) => void
  ): Promise<Generation> {
    const trimmedLen = options.text.trim().length;
    const shouldUseAsyncJob =
      (options.voiceId.startsWith('mithi-hi-') && trimmedLen > 350) || trimmedLen > 600;

    if (shouldUseAsyncJob) {
      const { generation } = await this.generateTTSViaJobWithBlob(options, onProgress);
      return generation;
    }

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/tts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg, audio/wav, audio/*',
        },
        body: JSON.stringify(options),
      });
    } catch {
      const { generation } = await this.generateTTSViaJobWithBlob(options, onProgress);
      return generation;
    }

    if (!res.ok) {
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        if (res.status === 429) {
          await new Promise((r) => setTimeout(r, this.get429BackoffMs(res, 1)));
        }
        const { generation } = await this.generateTTSViaJobWithBlob(options, onProgress);
        return generation;
      }
      const errMessage = await this.parseFriendlyError(res, `Speech synthesis failed (${res.status})`);
      throw new Error(errMessage);
    }

    const contentType = res.headers.get('content-type') || 'audio/mpeg';
    let audioBlob: Blob;
    try {
      audioBlob = await res.blob();
      if (audioBlob.size === 0) {
        throw new Error('Empty audio response received.');
      }
    } catch {
      const { generation } = await this.generateTTSViaJobWithBlob(options, onProgress);
      return generation;
    }
    const audioUrl = URL.createObjectURL(audioBlob);

    const voiceName = decodeURIComponent(res.headers.get('x-voice-name') || '') || 'Voice';
    const characterCount = parseInt(res.headers.get('x-character-count') || '0', 10) || options.text.length;
    const wordCount = parseInt(res.headers.get('x-word-count') || '0', 10) || options.text.split(/\s+/).filter(Boolean).length;
    const durationSeconds = parseInt(res.headers.get('x-duration-seconds') || '0', 10) || Math.max(1, Math.round((wordCount / 140) * 60));
    const format = res.headers.get('x-audio-format') || (contentType.includes('wav') ? 'wav' : 'mp3');
    const today = new Date().toISOString().split('T')[0];
    const downloadFilename = res.headers.get('x-download-filename') || `voxia-tts-${today}.${format}`;
    const id = res.headers.get('x-generation-id') || `gen_${Date.now()}`;
    const isFallback = res.headers.get('x-voice-fallback') === 'true';
    const fallbackReason = decodeURIComponent(res.headers.get('x-voice-fallback-reason') || '');

    return {
      id,
      text: options.text,
      voiceId: options.voiceId,
      voiceName,
      modelId:
        options.modelId ||
        (options.voiceId.startsWith('google-')
          ? 'google_neural_tts'
          : options.voiceId.startsWith('mithi-hi-')
          ? 'mithi_v1_edge'
          : 'bulbul:v3'),
      audioUrl,
      audioFileName: downloadFilename,
      format,
      audioSizeBytes: audioBlob.size,
      characterCount,
      wordCount,
      durationSeconds,
      createdAt: new Date().toISOString(),
      status: 'completed',
      settings: {
        stability: options.stability ?? 0.5,
        similarity_boost: options.similarity ?? 0.75,
        style: options.style ?? 0.0,
        use_speaker_boost: true,
        speed: options.speed ?? 1.0,
      },
      projectId: options.projectId,
      isFallback,
      fallbackReason,
    };
  }

  private async generateTTSViaJobWithBlob(
    options: TTSRequestOptions,
    onProgress?: (info: { percent: number; completedChunks: number; totalChunks: number }) => void
  ): Promise<{ generation: Generation; audioBlob: Blob }> {
    const finalizeGeneration = async (job: {
      status?: 'processing' | 'completed' | 'failed';
      progress?: number;
      completedChunks?: number;
      totalChunks?: number;
      generation?: Generation;
      error?: { message?: string };
    }): Promise<{ generation: Generation; audioBlob: Blob } | null> => {
      onProgress?.({
        percent: job.progress ?? 0,
        completedChunks: job.completedChunks ?? 0,
        totalChunks: job.totalChunks ?? 1,
      });

      if (job.status === 'failed') {
        throw new Error(job.error?.message || 'Long-script speech generation failed.');
      }

      if (job.status === 'completed' && job.generation) {
        const audioBlob = await this.fetchAudioBlobWithFallback(
          job.generation.audioUrl,
          job.generation.audioSizeBytes
        );
        const objectUrl = URL.createObjectURL(audioBlob);
        return {
          generation: {
            ...job.generation,
            audioUrl: objectUrl,
            audioSizeBytes: audioBlob.size,
          },
          audioBlob,
        };
      }
      return null;
    };

    let streamedJobId: string | null = null;
    let lastProgress = 0;
    let receivedCompleted = false;

    const consumeJobNDJSONStream = async (
      streamRes: Response
    ): Promise<{ doneResult?: { generation: Generation; audioBlob: Blob }; rollover?: boolean }> => {
      if (!streamRes.body) return {};
      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawRollover = false;

      const processLine = async (rawLine: string): Promise<{ generation: Generation; audioBlob: Blob } | null> => {
        const line = rawLine.trim();
        if (!line) return null;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return null;
        }
        if (ev.jobId && !streamedJobId) {
          streamedJobId = ev.jobId;
        }
        if (ev.type === 'rollover') {
          sawRollover = true;
          lastProgress = ev.progress ?? lastProgress;
          return null;
        }
        if (ev.type === 'progress') {
          lastProgress = ev.progress ?? lastProgress;
          onProgress?.({
            percent: ev.progress ?? 0,
            completedChunks: ev.completedChunks ?? 0,
            totalChunks: ev.totalChunks ?? 1,
          });
        } else if (ev.type === 'completed' && ev.generation) {
          receivedCompleted = true;
          return await finalizeGeneration({
            status: 'completed',
            progress: 100,
            completedChunks: ev.completedChunks,
            totalChunks: ev.totalChunks,
            generation: ev.generation,
          });
        } else if (ev.type === 'failed') {
          receivedCompleted = true;
          throw new Error(ev.error?.message || 'Long-script speech generation failed.');
        }
        return null;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const rawLine of lines) {
            const doneResult = await processLine(rawLine);
            if (doneResult) return { doneResult };
          }
        }
        if (done) break;
      }

      if (buffer.trim()) {
        try {
          const doneResult = await processLine(buffer);
          if (doneResult) return { doneResult };
        } catch (trailingErr) {
          if (receivedCompleted) throw trailingErr;
        }
      }

      return { rollover: sawRollover };
    };

    // 1. Primary path: single-connection NDJSON progress stream (0 polling requests)
    let streamRateHits = 0;
    for (let streamAttempt = 0; streamAttempt < 4; streamAttempt++) {
      try {
        const streamRes = await fetch(`${this.baseUrl}/tts/jobs/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/x-ndjson, application/json',
          },
          body: JSON.stringify(options),
        });

        if (streamRes.ok && streamRes.body) {
          const { doneResult } = await consumeJobNDJSONStream(streamRes);
          if (doneResult) return doneResult;
          break;
        }

        if (streamRes.status === 429) {
          streamRateHits += 1;
          await new Promise((r) => setTimeout(r, this.get429BackoffMs(streamRes, streamRateHits)));
          continue;
        }
        if (streamRes.status >= 500) {
          await new Promise((r) => setTimeout(r, 1500 * (streamAttempt + 1)));
          continue;
        }
        if (streamRes.status === 404) {
          break;
        }
        const errMessage = await this.parseFriendlyError(
          streamRes,
          `Failed to start speech synthesis (${streamRes.status})`
        );
        throw new Error(errMessage);
      } catch (err: any) {
        if (
          receivedCompleted ||
          (err instanceof Error &&
            err.message &&
            !/Failed to fetch|network|Load failed|abort|interrupted|stream|body/i.test(err.message))
        ) {
          throw err;
        }
        if (streamedJobId) {
          break;
        }
        if (streamAttempt < 3) {
          await new Promise((r) => setTimeout(r, 1500 * (streamAttempt + 1)));
        }
      }
    }

    // 2. Reconnectable NDJSON stream path when a multi-minute job rolls over (1 request per ~4 minutes, zero polling)
    let streamReconnectRateHits = 0;
    let consecutiveStreamFailures = 0;
    const MAX_STREAM_RECONNECTS = 30;
    for (let reconnect = 0; streamedJobId && reconnect < MAX_STREAM_RECONNECTS; reconnect++) {
      await new Promise((r) => setTimeout(r, streamReconnectRateHits > 0 ? this.get429BackoffMs(null, streamReconnectRateHits) : 1200));
      try {
        const reRes = await fetch(`${this.baseUrl}/tts/jobs/${encodeURIComponent(streamedJobId)}/stream`, {
          headers: { Accept: 'application/x-ndjson, application/json' },
        });
        if (reRes.ok && reRes.body) {
          streamReconnectRateHits = 0;
          consecutiveStreamFailures = 0;
          const { doneResult } = await consumeJobNDJSONStream(reRes);
          if (doneResult) return doneResult;
          continue;
        }
        if (reRes.status === 404) {
          streamedJobId = null;
          break;
        }
        if (reRes.status === 429) {
          streamReconnectRateHits += 1;
          if (streamReconnectRateHits >= 8) break;
          await new Promise((r) => setTimeout(r, this.get429BackoffMs(reRes, streamReconnectRateHits)));
          continue;
        }
        consecutiveStreamFailures += 1;
        if (consecutiveStreamFailures >= 3) break;
      } catch (err: any) {
        if (
          receivedCompleted ||
          (err instanceof Error &&
            err.message &&
            !/Failed to fetch|network|Load failed|abort|interrupted|stream|body/i.test(err.message))
        ) {
          throw err;
        }
        consecutiveStreamFailures += 1;
        if (consecutiveStreamFailures >= 3) break;
      }
    }

    // 3. Fallback path (only if NDJSON streaming is unavailable): sparse long-polling with separate 429 patience
    let jobId = streamedJobId;
    if (!jobId) {
      const initialJob = await this.startTTSJobWithRetry(options);
      const immediateDone = await finalizeGeneration(initialJob);
      if (immediateDone) {
        return immediateDone;
      }
      jobId = initialJob.jobId;
      lastProgress = initialJob.progress ?? 0;
    }

    let transientPollErrors = 0;
    let rateLimitErrors = 0;
    let resubmitCount = 0;
    let nextDelayOverrideMs: number | null = null;
    const MAX_TRANSIENT_POLL_ERRORS = 16;
    const MAX_RATE_LIMIT_ERRORS = 40;

    while (true) {
      const delayMs =
        nextDelayOverrideMs !== null
          ? nextDelayOverrideMs
          : transientPollErrors > 0
            ? Math.min(20000, 4000 + transientPollErrors * 2000)
            : 8000;
      nextDelayOverrideMs = null;
      await new Promise((resolve) => setTimeout(resolve, delayMs));

      let pollRes: Response;
      try {
        const pollUrl = `${this.baseUrl}/tts/jobs/${encodeURIComponent(jobId)}?waitMs=25000&lastProgress=${lastProgress}`;
        pollRes = await fetch(pollUrl);
      } catch (netErr: any) {
        transientPollErrors += 1;
        if (transientPollErrors >= MAX_TRANSIENT_POLL_ERRORS) {
          throw new Error(netErr?.message || 'Lost connection while synthesizing script.');
        }
        continue;
      }

      if (!pollRes.ok) {
        if (pollRes.status === 404 && resubmitCount < 2) {
          resubmitCount += 1;
          transientPollErrors = 0;
          rateLimitErrors = 0;
          const restarted = await this.startTTSJobWithRetry(options);
          const done = await finalizeGeneration(restarted);
          if (done) return done;
          jobId = restarted.jobId;
          lastProgress = restarted.progress ?? 0;
          continue;
        }
        if (pollRes.status === 429 && rateLimitErrors < MAX_RATE_LIMIT_ERRORS) {
          rateLimitErrors += 1;
          const schedule = [15000, 25000, 35000, 45000, 60000];
          const waitBase = schedule[Math.min(rateLimitErrors - 1, schedule.length - 1)];
          nextDelayOverrideMs = Math.max(this.get429BackoffMs(pollRes, rateLimitErrors), waitBase);
          continue;
        }
        if (pollRes.status >= 500 && transientPollErrors < MAX_TRANSIENT_POLL_ERRORS) {
          transientPollErrors += 1;
          continue;
        }
        const errMessage = await this.parseFriendlyError(
          pollRes,
          `Failed to check synthesis progress (${pollRes.status})`
        );
        throw new Error(errMessage);
      }

      transientPollErrors = 0;
      rateLimitErrors = 0;
      const job = (await pollRes.json()) as {
        status: 'processing' | 'completed' | 'failed';
        progress?: number;
        completedChunks?: number;
        totalChunks?: number;
        generation?: Generation;
        error?: { message?: string };
      };

      lastProgress = job.progress ?? lastProgress;
      const done = await finalizeGeneration(job);
      if (done) {
        return done;
      }
    }
  }

  private async fetchAudioBlobWithFallback(audioUrl: string, expectedSizeBytes?: number): Promise<Blob> {
    const DIRECT_FETCH_SAFE_CAP = 24 * 1024 * 1024; // Stay comfortably under Cloud Run 32MB response cap

    if (expectedSizeBytes && expectedSizeBytes > DIRECT_FETCH_SAFE_CAP) {
      return await this.fetchAudioBlobByRanges(audioUrl, expectedSizeBytes);
    }

    let lastStatus = 0;
    let rateLimitHits = 0;

    for (let attempt = 0; attempt < 4; attempt++) {
      let waitMs = 1000 * (attempt + 1);
      try {
        const audioRes = await fetch(audioUrl);
        if (audioRes.ok) {
          return await audioRes.blob();
        }
        lastStatus = audioRes.status;
        if (audioRes.status === 429) {
          rateLimitHits += 1;
          waitMs = this.get429BackoffMs(audioRes, rateLimitHits);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        if (audioRes.status < 500 && audioRes.status !== 413) {
          throw new Error(`Synthesized audio could not be retrieved (${audioRes.status}).`);
        }
      } catch (err: any) {
        if (err?.message?.startsWith('Synthesized audio could not be retrieved (4')) {
          throw err;
        }
      }

      try {
        return await this.fetchAudioBlobByRanges(audioUrl, expectedSizeBytes);
      } catch (rangeErr: any) {
        if (attempt === 3) {
          if (rangeErr instanceof Error) throw rangeErr;
          break;
        }
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    throw new Error(`Synthesized audio could not be retrieved (${lastStatus || 500}).`);
  }

  private async fetchAudioBlobByRanges(audioUrl: string, expectedSizeBytes?: number): Promise<Blob> {
    const CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB per Range chunk stays cleanly within Cloud Run 32MB cap with minimal requests
    const parts: BlobPart[] = [];
    let offset = 0;
    let totalSize = expectedSizeBytes && expectedSizeBytes > 0 ? expectedSizeBytes : Infinity;
    let contentType = 'audio/mpeg';

    while (offset < totalSize) {
      const end = Number.isFinite(totalSize)
        ? Math.min(offset + CHUNK_BYTES - 1, totalSize - 1)
        : offset + CHUNK_BYTES - 1;

      let res: Response | null = null;
      let chunkRateHits = 0;
      for (let chunkAttempt = 0; chunkAttempt < 8; chunkAttempt++) {
        try {
          const r = await fetch(audioUrl, {
            headers: { Range: `bytes=${offset}-${end}` },
          });
          if (r.ok || r.status === 206) {
            res = r;
            break;
          }
          if (r.status === 429 || r.status >= 500) {
            let delay = 1000 * (chunkAttempt + 1);
            if (r.status === 429) {
              chunkRateHits += 1;
              delay = this.get429BackoffMs(r, chunkRateHits);
            }
            await new Promise((resolve) => setTimeout(resolve, delay));
            continue;
          }
          throw new Error(`Range request failed (${r.status})`);
        } catch (err) {
          if (chunkAttempt === 7) throw err;
          await new Promise((resolve) => setTimeout(resolve, 1000 * (chunkAttempt + 1)));
        }
      }

      if (!res) {
        throw new Error('The server proxy rate limit was temporarily reached (429) while downloading audio.');
      }

      if (offset === 0) {
        contentType = res.headers.get('content-type') || contentType;
      }

      const buf = await res.arrayBuffer();
      parts.push(buf);

      const contentRange = res.headers.get('content-range') || '';
      const rangeMatch = /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(contentRange);
      if (rangeMatch) {
        totalSize = parseInt(rangeMatch[3], 10);
        offset = parseInt(rangeMatch[2], 10) + 1;
      } else if (res.status === 200) {
        break;
      } else {
        if (buf.byteLength === 0) break;
        offset += buf.byteLength;
      }

      if (offset < totalSize) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

    return new Blob(parts, { type: contentType });
  }

  // TTS Streaming Generation (consumes binary chunks with Web Streams; automatically uses async job streaming on long scripts)
  public async streamTTS(
    options: TTSRequestOptions,
    onChunk: (chunk: Uint8Array, totalBytes: number) => void,
    onComplete: (
      audioBlob: Blob,
      audioUrl: string,
      meta?: {
        isFallback?: boolean;
        fallbackReason?: string;
        format?: string;
        downloadFilename?: string;
        generationId?: string;
        voiceName?: string;
        modelId?: string;
        characterCount?: number;
        wordCount?: number;
        durationSeconds?: number;
      }
    ) => void,
    onError: (err: Error) => void,
    onProgress?: (info: { percent: number; completedChunks: number; totalChunks: number }) => void
  ): Promise<void> {
    const completeViaJob = async () => {
      const { generation: gen, audioBlob } = await this.generateTTSViaJobWithBlob(options, onProgress);
      onChunk(new Uint8Array(0), audioBlob.size);
      onComplete(audioBlob, gen.audioUrl, {
        isFallback: gen.isFallback,
        fallbackReason: gen.fallbackReason,
        format: gen.format,
        downloadFilename: gen.audioFileName,
        generationId: gen.id,
        voiceName: gen.voiceName,
        modelId: gen.modelId,
        characterCount: gen.characterCount,
        wordCount: gen.wordCount,
        durationSeconds: gen.durationSeconds,
      });
    };

    try {
      const trimmedLen = options.text.trim().length;
      const shouldUseAsyncJob =
        (options.voiceId.startsWith('mithi-hi-') && trimmedLen > 350) || trimmedLen > 1200;

      if (shouldUseAsyncJob) {
        await completeViaJob();
        return;
      }

      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/tts/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'audio/mpeg, audio/wav, audio/*',
          },
          body: JSON.stringify(options),
        });
      } catch {
        await completeViaJob();
        return;
      }

      if (!response.ok) {
        if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
          if (response.status === 429) {
            await new Promise((r) => setTimeout(r, this.get429BackoffMs(response, 1)));
          }
          await completeViaJob();
          return;
        }
        const errMessage = await this.parseFriendlyError(
          response,
          `Streaming synthesis failed (${response.status})`
        );
        throw new Error(errMessage);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('Readable stream not supported by browser.');
      }

      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          totalBytes += value.length;
          onChunk(value, totalBytes);
        }
      }

      if (chunks.length === 0) {
        throw new Error('Streaming connection closed before receiving audio data.');
      }

      const contentType = response.headers.get('content-type') || 'audio/mpeg';
      const isFallback = response.headers.get('x-voice-fallback') === 'true';
      const fallbackReason = decodeURIComponent(response.headers.get('x-voice-fallback-reason') || '');
      const format = response.headers.get('x-audio-format') || (contentType.includes('wav') ? 'wav' : 'mp3');
      const today = new Date().toISOString().split('T')[0];
      const downloadFilename = response.headers.get('x-download-filename') || `voxia-tts-${today}.${format}`;
      const generationId = response.headers.get('x-generation-id') || `stream_${Date.now()}`;
      const voiceName = decodeURIComponent(response.headers.get('x-voice-name') || '') || 'AI Voice';
      const modelId = response.headers.get('x-model-id') || options.modelId;
      const characterCount = parseInt(response.headers.get('x-character-count') || '0', 10) || options.text.length;
      const wordCount = parseInt(response.headers.get('x-word-count') || '0', 10) || options.text.split(/\s+/).filter(Boolean).length;
      const durationSeconds = parseInt(response.headers.get('x-duration-seconds') || '0', 10) || Math.max(1, Math.round((wordCount / 140) * 60));

      let audioBlob: Blob;
      if (contentType.includes('wav') || format === 'wav') {
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.length;
        }
        if (
          merged.length >= 44 &&
          merged[0] === 0x52 && merged[1] === 0x49 && merged[2] === 0x46 && merged[3] === 0x46 &&
          merged[8] === 0x57 && merged[9] === 0x41 && merged[10] === 0x56 && merged[11] === 0x45
        ) {
          const pcmBytes = merged.length - 44;
          const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
          view.setUint32(4, pcmBytes + 36, true);
          view.setUint32(40, pcmBytes, true);
        }
        audioBlob = new Blob([merged], { type: 'audio/wav' });
      } else {
        audioBlob = new Blob(chunks, { type: contentType });
      }
      const audioUrl = URL.createObjectURL(audioBlob);

      onComplete(audioBlob, audioUrl, {
        isFallback,
        fallbackReason,
        format,
        downloadFilename,
        generationId,
        voiceName,
        modelId,
        characterCount,
        wordCount,
        durationSeconds,
      });
    } catch (err: any) {
      let friendlyError = err instanceof Error ? err : new Error(String(err));
      if (
        friendlyError.name === 'TypeError' &&
        friendlyError.message?.toLowerCase().includes('failed to fetch')
      ) {
        friendlyError = new Error(
          'Streaming connection was interrupted. Please switch off Real-Time Streaming or verify your network.'
        );
      }
      onError(friendlyError);
    }
  }

  // Generations
  public async getGenerations(): Promise<Generation[]> {
    const res = await this.request<{ success: boolean; generations: Generation[] }>('/generations');
    return res.generations;
  }

  public async getGenerationById(id: string): Promise<Generation> {
    const res = await this.request<{ success: boolean; generation: Generation }>(`/generations/${id}`);
    return res.generation;
  }

  public async deleteGeneration(id: string): Promise<void> {
    await this.request<{ success: boolean }>(`/generations/${id}`, {
      method: 'DELETE',
    });
  }

  public async clearAllGenerations(): Promise<void> {
    await this.request<{ success: boolean }>('/generations', {
      method: 'DELETE',
    });
  }

  // Projects
  public async getProjects(): Promise<Project[]> {
    const res = await this.request<{ success: boolean; projects: Project[] }>('/projects');
    return res.projects;
  }

  public async getProjectById(id: string): Promise<Project> {
    const res = await this.request<{ success: boolean; project: Project }>(`/projects/${id}`);
    return res.project;
  }

  public async createProject(data: {
    name: string;
    description?: string;
    text?: string;
    voiceId?: string;
    modelId?: string;
    settings?: VoiceSettings;
  }): Promise<Project> {
    const payload = {
      name: data.name,
      description: data.description || '',
      text: data.text || '',
      voiceId: data.voiceId || 'sarvam-aditya',
      modelId:
        data.modelId ||
        (data.voiceId?.startsWith('google-')
          ? 'google_neural_tts'
          : data.voiceId?.startsWith('mithi-hi-')
          ? 'mithi_v1_edge'
          : 'bulbul:v3'),
      settings: data.settings || {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0.0,
        use_speaker_boost: true,
        speed: 1.0,
      },
    };
    const res = await this.request<{ success: boolean; project: Project }>('/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return res.project;
  }

  public async updateProject(id: string, updates: Partial<Project>): Promise<Project> {
    const res = await this.request<{ success: boolean; project: Project }>(`/projects/${id}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return res.project;
  }

  public async deleteProject(id: string): Promise<void> {
    await this.request<{ success: boolean }>(`/projects/${id}`, {
      method: 'DELETE',
    });
  }

  // Usage
  public async getUsage(): Promise<UsageInfo> {
    const res = await this.request<{ success: boolean; usage: UsageInfo }>('/usage');
    return res.usage;
  }

  public async resetUsage(): Promise<UsageInfo> {
    const res = await this.request<{ success: boolean; usage: UsageInfo }>('/usage/reset', {
      method: 'POST',
    });
    return res.usage;
  }

  // Test Sarvam AI API key
  public async testSarvamApiKey(apiKey?: string, save?: boolean): Promise<{ valid: boolean; model?: string; provider?: string; message?: string; quotaExceeded?: boolean; status?: number }> {
    const res = await fetch(`${this.baseUrl}/settings/test-sarvam-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, save }),
    });
    return res.json();
  }

  // Save new Sarvam AI API key
  public async saveSarvamApiKey(apiKey: string): Promise<{ success: boolean; valid: boolean; quotaExceeded?: boolean; message: string }> {
    const res = await fetch(`${this.baseUrl}/settings/save-sarvam-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    });
    return res.json();
  }

  // Remove Sarvam AI API key
  public async removeSarvamApiKey(): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${this.baseUrl}/settings/remove-sarvam-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    return res.json();
  }

  // Mithi v1 Edge local worker health status
  public async getMithiStatus(): Promise<{
    success: boolean;
    status: string;
    modelLoaded: boolean;
    mode: 'local' | 'external';
    sampleRate: number;
    channels: number;
    voices: string[];
    errorCode?: string | null;
    error?: string | null;
  }> {
    const res = await fetch(`${this.baseUrl}/settings/mithi-status`);
    return res.json();
  }
}

export const api = new ApiService();
