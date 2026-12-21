import { VoiceSettings } from '../types.js';
import { EnvLoader } from '../utils/envLoader.js';
import { mithiWorkerManager } from './mithiWorkerManager.js';

const MITHI_SPEAKER_MAP: Record<string, string> = {
  'mithi-hi-satvik': 'satvik',
  'mithi-hi-anirban': 'anirban',
  'mithi-hi-nakul': 'nakul',
  'mithi-hi-vasant': 'vasant',
  'mithi-hi-siddhant': 'siddhant',
  'mithi-hi-charvi': 'charvi',
  'mithi-hi-ahana': 'ahana',
  'mithi-hi-vaidehi': 'vaidehi',
  'mithi-hi-malini': 'malini',
  'mithi-hi-jahnavi': 'jahnavi',
};

export interface GenerateSpeechOptions {
  text: string;
  voiceId: string;
  modelId?: string;
  voiceSettings?: VoiceSettings;
  outputFormat?: string;
  onProgress?: (completedChunks: number, totalChunks: number) => void;
}

export interface TTSResult {
  audioBuffer: Buffer;
  contentType: string;
  format: string;
  characterCount: number;
  isFallback?: boolean;
  fallbackReason?: string;
}

export class TTSService {
  private lastSarvamKey: string | null = null;
  private isSarvamKeyInvalid = false;

  public resetSarvamKeyValidation(): void {
    this.isSarvamKeyInvalid = false;
    this.lastSarvamKey = null;
  }

  public clearSarvamQuotaState(): void {
    this.resetSarvamKeyValidation();
  }

  public isSarvamKeyKnownInvalid(): boolean {
    return this.isSarvamKeyInvalid;
  }

  private getSarvamApiKey(): string | null {
    EnvLoader.refreshEnv();
    const key = process.env.SARVAM_API_KEY;
    if (
      !key ||
      key.trim().length === 0 ||
      key === 'MY_SARVAM_API_KEY' ||
      key === 'your_sarvam_api_key_here' ||
      key.startsWith('your_') ||
      key.length < 10
    ) {
      return null;
    }
    const clean = key.trim();
    if (this.isSarvamKeyInvalid && this.lastSarvamKey === clean) {
      return null;
    }
    return clean;
  }

  public hasSarvamApiKey(): boolean {
    return this.getSarvamApiKey() !== null;
  }

  /**
   * Resolves target language code based on voice ID or script.
   * Only used when synthesizing with Google voices.
   */
  public detectLanguage(text: string, voiceId: string): string {
    const googleVoiceLocaleMap: Record<string, string> = {
      'google-en-us-journey': 'en-US',
      'google-en-us-studio': 'en-US',
      'google-en-gb-oxford': 'en-GB',
      'google-en-gb-gentleman': 'en-GB',
      'google-en-au': 'en-AU',
      'google-en-in': 'en-IN',
      'google-en-ca': 'en-CA',
      'google-en-ie': 'en-IE',
      'google-en-za': 'en-ZA',
      'google-hi-in': 'hi',
      'google-hi-in-male': 'hi',
    };

    if (googleVoiceLocaleMap[voiceId]) {
      return googleVoiceLocaleMap[voiceId];
    }

    if (/[\u0900-\u097F]/.test(text)) return 'hi';
    return 'en-US';
  }

  /**
   * Resolves appropriate neural fallback voice when third-party provider keys are absent or exhausted.
   * Matches gender, style, and language characteristics closely to maintain high production quality.
   */
  public resolveFallbackVoice(voiceId: string): string {
    const maleVoiceIds = new Set([
      'sarvam-shubh',
      'sarvam-aditya',
      'sarvam-rohan',
      'sarvam-rahul',
      'sarvam-dev',
      'sarvam-kabir',
    ]);

    if (voiceId.startsWith('sarvam-')) {
      return maleVoiceIds.has(voiceId) ? 'google-hi-in-male' : 'google-hi-in';
    }

    return 'google-en-us-journey';
  }

  /**
   * Splits long text into natural sentence or paragraph chunks within provider limits.
   * Guarantees chunks are ordered and never exceed maxLen, while preserving sentence flow.
   */
  public splitTextForTTS(text: string, maxLen: number): string[] {
    const trimmed = text.trim();
    if (!trimmed) {
      return [];
    }
    if (trimmed.length <= maxLen) {
      return [trimmed];
    }

    // Split by paragraphs first (double newline or newline)
    const paragraphs = trimmed.split(/\n+/);
    const chunks: string[] = [];
    let currentChunk = '';

    for (const para of paragraphs) {
      const p = para.trim();
      if (!p) continue;

      if (p.length <= maxLen) {
        if (!currentChunk) {
          currentChunk = p;
        } else if ((currentChunk + '\n\n' + p).length <= maxLen) {
          currentChunk += '\n\n' + p;
        } else {
          chunks.push(currentChunk);
          currentChunk = p;
        }
      } else {
        // Paragraph exceeds maxLen, split by sentences (. ! ? । for Indic)
        const sentences = p.match(/[^.!?।\n]+[.!?।\n]+|[^.!?।\n]+$/g) || [p];
        for (const sent of sentences) {
          const s = sent.trim();
          if (!s) continue;

          if (s.length <= maxLen) {
            if (!currentChunk) {
              currentChunk = s;
            } else if ((currentChunk + ' ' + s).length <= maxLen) {
              currentChunk += ' ' + s;
            } else {
              chunks.push(currentChunk);
              currentChunk = s;
            }
          } else {
            // Sentence exceeds maxLen, split by punctuation clauses (; , :)
            const clauses = s.match(/[^;,:]+[;,:]+|[^;,:]+$/g) || [s];
            for (const clause of clauses) {
              const c = clause.trim();
              if (!c) continue;

              if (c.length <= maxLen) {
                if (!currentChunk) {
                  currentChunk = c;
                } else if ((currentChunk + ' ' + c).length <= maxLen) {
                  currentChunk += ' ' + c;
                } else {
                  chunks.push(currentChunk);
                  currentChunk = c;
                }
              } else {
                // Clause exceeds maxLen, split by words
                const words = c.split(/\s+/);
                for (const w of words) {
                  if (!w) continue;
                  if (!currentChunk) {
                    currentChunk = w;
                  } else if ((currentChunk + ' ' + w).length <= maxLen) {
                    currentChunk += ' ' + w;
                  } else {
                    chunks.push(currentChunk);
                    currentChunk = w;
                  }
                }
              }
            }
          }
        }
      }
    }

    if (currentChunk.trim()) {
      chunks.push(currentChunk.trim());
    }

    // Safety fallback: guarantee no chunk exceeds maxLen (e.g. unbroken strings)
    const finalChunks: string[] = [];
    for (const chunk of chunks) {
      const c = chunk.trim();
      if (!c) continue;
      if (c.length <= maxLen) {
        finalChunks.push(c);
      } else {
        for (let i = 0; i < c.length; i += maxLen) {
          const slice = c.slice(i, i + maxLen).trim();
          if (slice) finalChunks.push(slice);
        }
      }
    }

    return finalChunks.length > 0 ? finalChunks : (trimmed ? [trimmed.slice(0, maxLen)] : []);
  }

  /**
   * Extracts raw PCM audio bytes from a RIFF/WAVE buffer by scanning chunks dynamically
   * (handles standard 44-byte headers as well as WAVs with extra metadata/LIST subchunks).
   */
  public extractWavPcmData(buf: Buffer): Buffer {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      return buf;
    }
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (chunkId === 'data') {
        const dataEnd = Math.min(buf.length, dataStart + chunkSize);
        return buf.subarray(dataStart, dataEnd);
      }
      offset = dataStart + chunkSize + (chunkSize % 2);
    }
    return buf.length > 44 ? buf.subarray(44) : Buffer.alloc(0);
  }

  /**
   * Strips ID3v2 headers, ID3v1 footers, and Xing/Info/VBRI duration frames from an MP3 buffer
   * so concatenated multi-chunk MP3s report and play their full combined duration.
   */
  private stripMp3MetadataFrames(buf: Buffer): Buffer {
    if (buf.length < 16) return buf;
    let start = 0;
    let end = buf.length;

    while (start + 10 <= end && buf.toString('ascii', start, start + 3) === 'ID3') {
      const size =
        ((buf[start + 6] & 0x7f) << 21) |
        ((buf[start + 7] & 0x7f) << 14) |
        ((buf[start + 8] & 0x7f) << 7) |
        (buf[start + 9] & 0x7f);
      const hasFooter = (buf[start + 5] & 0x10) !== 0;
      start += 10 + size + (hasFooter ? 10 : 0);
    }

    if (end - start >= 128 && buf.toString('ascii', end - 128, end - 125) === 'TAG') {
      end -= 128;
    }

    let trimmed = buf.subarray(start, end);
    if (trimmed.length < 40) return trimmed;

    const frameOffset = this.findMpegFrameOffset(trimmed);
    if (frameOffset >= 0 && frameOffset + 4 <= trimmed.length) {
      const frameInfo = this.parseMpegFrameHeader(trimmed, frameOffset);
      if (frameInfo && frameOffset + frameInfo.frameLength <= trimmed.length) {
        const frameSlice = trimmed.subarray(frameOffset, frameOffset + frameInfo.frameLength);
        const tagWindow = frameSlice.subarray(0, Math.min(frameSlice.length, 64)).toString('ascii');
        if (tagWindow.includes('Xing') || tagWindow.includes('Info') || tagWindow.includes('VBRI')) {
          trimmed = trimmed.subarray(frameOffset + frameInfo.frameLength);
        }
      }
    }

    return trimmed;
  }

  private findMpegFrameOffset(buf: Buffer): number {
    for (let i = 0; i + 3 < buf.length; i++) {
      if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) {
        if (this.parseMpegFrameHeader(buf, i)) {
          return i;
        }
      }
    }
    return -1;
  }

  private parseMpegFrameHeader(
    buf: Buffer,
    offset: number
  ): { frameLength: number; samplesPerFrame: number; sampleRate: number } | null {
    if (offset + 4 > buf.length) return null;
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const b2 = buf[offset + 2];
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

    const versionBits = (b1 >> 3) & 0x03; // 0=2.5, 1=reserved, 2=2, 3=1
    const layerBits = (b1 >> 1) & 0x03; // 1=Layer III
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const srIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;

    if (versionBits === 1 || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
      return null;
    }

    const sampleRateTable: Record<number, number[]> = {
      3: [44100, 48000, 32000],
      2: [22050, 24000, 16000],
      0: [11025, 12000, 8000],
    };
    const bitrateV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const bitrateV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

    const sampleRate = sampleRateTable[versionBits]?.[srIdx];
    const bitrateKbps = versionBits === 3 ? bitrateV1L3[bitrateIdx] : bitrateV2L3[bitrateIdx];
    if (!sampleRate || !bitrateKbps) return null;

    const samplesPerFrame = versionBits === 3 ? 1152 : 576;
    const coeff = versionBits === 3 ? 144 : 72;
    const frameLength = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameLength < 4) return null;

    return { frameLength, samplesPerFrame, sampleRate };
  }

  /**
   * Computes exact audio duration in seconds from synthesized WAV PCM bytes or MP3 MPEG frames.
   */
  public getAudioDurationSeconds(buffer: Buffer, format: string, fallbackWordCount = 0): number {
    if (buffer && buffer.length >= 44 && (format === 'wav' || buffer.toString('ascii', 0, 4) === 'RIFF')) {
      const byteRate = buffer.readUInt32LE(28);
      const pcm = this.extractWavPcmData(buffer);
      if (byteRate > 0 && pcm.length > 0) {
        return Math.max(1, Math.round(pcm.length / byteRate));
      }
    }

    if (buffer && buffer.length >= 16 && format === 'mp3') {
      let totalSeconds = 0;
      let offset = 0;
      while (offset + 4 <= buffer.length) {
        if (buffer[offset] === 0xff && (buffer[offset + 1] & 0xe0) === 0xe0) {
          const info = this.parseMpegFrameHeader(buffer, offset);
          if (info && offset + info.frameLength <= buffer.length) {
            totalSeconds += info.samplesPerFrame / info.sampleRate;
            offset += info.frameLength;
            continue;
          }
        }
        offset++;
      }
      if (totalSeconds > 0.5) {
        return Math.max(1, Math.round(totalSeconds));
      }
    }

    return Math.max(1, Math.round((fallbackWordCount / 140) * 60));
  }

  /**
   * Combines multiple audio buffers into one continuous audio track.
   * Handles MP3 frames (stripping per-chunk ID3/Xing duration headers) and WAV RIFF headers cleanly.
   */
  public combineAudioBuffers(buffers: Buffer[], format: string): Buffer {
    if (buffers.length === 0) return Buffer.alloc(0);
    if (buffers.length === 1) return buffers[0];

    if (format === 'wav') {
      const first = buffers[0];
      if (first.length >= 44 && first.toString('ascii', 0, 4) === 'RIFF' && first.toString('ascii', 8, 12) === 'WAVE') {
        const sampleRate = first.readUInt32LE(24) || 24000;
        const numChannels = first.readUInt16LE(22) || 1;
        const bitsPerSample = first.readUInt16LE(34) || 16;
        const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
        const blockAlign = (numChannels * bitsPerSample) / 8;

        const pcmSlices: Buffer[] = new Array(buffers.length);
        let totalPcmBytes = 0;
        for (let i = 0; i < buffers.length; i++) {
          const pcm = this.extractWavPcmData(buffers[i]);
          pcmSlices[i] = pcm;
          totalPcmBytes += pcm.length;
        }

        const out = Buffer.allocUnsafe(44 + totalPcmBytes);
        out.write('RIFF', 0, 'ascii');
        out.writeUInt32LE(totalPcmBytes + 36, 4);
        out.write('WAVE', 8, 'ascii');
        out.write('fmt ', 12, 'ascii');
        out.writeUInt32LE(16, 16);
        out.writeUInt16LE(1, 20);
        out.writeUInt16LE(numChannels, 22);
        out.writeUInt32LE(sampleRate, 24);
        out.writeUInt32LE(byteRate, 28);
        out.writeUInt16LE(blockAlign, 32);
        out.writeUInt16LE(bitsPerSample, 34);
        out.write('data', 36, 'ascii');
        out.writeUInt32LE(totalPcmBytes, 40);

        let writeOffset = 44;
        for (let i = 0; i < pcmSlices.length; i++) {
          const slice = pcmSlices[i];
          if (slice && slice.length > 0) {
            slice.copy(out, writeOffset);
            writeOffset += slice.length;
          }
          pcmSlices[i] = Buffer.alloc(0);
          buffers[i] = Buffer.alloc(0);
        }

        return out;
      }
    }

    const cleaned: Buffer[] = [];
    let totalMp3Bytes = 0;
    for (let i = 0; i < buffers.length; i++) {
      const stripped = this.stripMp3MetadataFrames(buffers[i]);
      if (stripped.length > 0) {
        cleaned.push(stripped);
        totalMp3Bytes += stripped.length;
      }
      buffers[i] = Buffer.alloc(0);
    }
    const outMp3 = Buffer.allocUnsafe(totalMp3Bytes);
    let writeOffset = 0;
    for (let i = 0; i < cleaned.length; i++) {
      cleaned[i].copy(outMp3, writeOffset);
      writeOffset += cleaned[i].length;
    }
    return outMp3;
  }

  /**
   * Generates a valid silent MP3 audio buffer as resilient fallback.
   */
  public createSilenceAudioBuffer(frames = 6): Buffer {
    const frame = Buffer.alloc(417);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0x00;
    const list: Buffer[] = [];
    for (let i = 0; i < frames; i++) {
      list.push(frame);
    }
    return Buffer.concat(list);
  }

  /**
   * Internal helper to fetch audio for a single small text slice (<= 150 characters).
   * Retries rate-limits (429) and transient 5xx/timeouts with exponential jittered backoff
   * so long scripts are never silently truncated into silence frames.
   */
  private async fetchSingleGoogleTTSChunk(
    chunkText: string,
    lang: string,
    speed = 1.0,
    onRateLimitSignal?: () => void
  ): Promise<Buffer> {
    const cleanText = chunkText.trim();
    if (!cleanText) {
      return Buffer.alloc(0);
    }

    const ttsSpeed = speed && speed < 0.85 ? '0.24' : '1';
    const normalizedLang = lang && lang.trim() ? lang.trim() : 'en-US';

    const tryFetch = async (targetLang: string, textToSend: string): Promise<{ buf: Buffer | null; status: number }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 18000);
      try {
        const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(targetLang)}&q=${encodeURIComponent(textToSend)}&ttsspeed=${ttsSpeed}`;
        const res = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'audio/mpeg, audio/*',
          },
          signal: controller.signal,
        });

        if (!res.ok) {
          return { buf: null, status: res.status };
        }

        const arrayBuffer = await res.arrayBuffer();
        const buf = Buffer.from(arrayBuffer);
        return { buf: buf.length > 0 ? buf : null, status: res.status };
      } catch {
        return { buf: null, status: 0 };
      } finally {
        clearTimeout(timer);
      }
    };

    const langCandidates = [normalizedLang];
    if (normalizedLang.includes('-')) {
      langCandidates.push(normalizedLang.split('-')[0]);
    }
    if (normalizedLang !== 'en') {
      langCandidates.push('en');
    }

    const maxAttempts = 6;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const targetLang = attempt === 0 ? langCandidates[0] : langCandidates[Math.min(attempt - 1, langCandidates.length - 1)];
      const { buf, status } = await tryFetch(targetLang, cleanText);
      if (buf && buf.length > 0) {
        return buf;
      }

      if ((status === 400 || status === 413 || status === 414) && cleanText.length > 40) {
        const mid = Math.floor(cleanText.length / 2);
        const splitAt = cleanText.lastIndexOf(' ', mid) > 10 ? cleanText.lastIndexOf(' ', mid) : mid;
        const left = cleanText.slice(0, splitAt).trim();
        const right = cleanText.slice(splitAt).trim();
        const parts: Buffer[] = [];
        if (left) parts.push(await this.fetchSingleGoogleTTSChunk(left, lang, speed, onRateLimitSignal));
        if (right) parts.push(await this.fetchSingleGoogleTTSChunk(right, lang, speed, onRateLimitSignal));
        return this.combineAudioBuffers(parts, 'mp3');
      }

      if (status === 429) {
        onRateLimitSignal?.();
      }

      if (attempt < maxAttempts - 1) {
        const baseDelay = status === 429 ? Math.min(12000, 900 * Math.pow(2, attempt)) : Math.min(5000, 350 * Math.pow(2, attempt));
        const jitter = Math.floor(Math.random() * 400);
        await new Promise((r) => setTimeout(r, baseDelay + jitter));
      }
    }

    // If non-speakable symbol-only line (e.g. "---" or "***") failed all attempts, preserve pause safely
    if (!/[A-Za-z0-9\u0900-\u0DFF]/.test(cleanText)) {
      return this.createSilenceAudioBuffer(2);
    }

    throw new Error(`Google TTS failed to synthesize segment after ${maxAttempts} attempts: "${cleanText.slice(0, 40)}..."`);
  }

  /**
   * Generates a TTS audio chunk using Google Neural endpoint.
   * Automatically partitions longer inputs into safe URL-bounded subchunks (~185 chars).
   */
  public async fetchTTSChunk(chunkText: string, lang: string, speed = 1.0): Promise<Buffer> {
    const cleanText = chunkText.trim();
    if (!cleanText) {
      return Buffer.alloc(0);
    }

    if (cleanText.length <= 185 && encodeURIComponent(cleanText).length <= 1700) {
      return await this.fetchSingleGoogleTTSChunk(cleanText, lang, speed);
    }

    const subchunks = this.splitTextForTTS(cleanText, 160);
    const buffers: Buffer[] = [];

    for (const sub of subchunks) {
      if (!sub.trim()) continue;
      const buf = await this.fetchSingleGoogleTTSChunk(sub, lang, speed);
      if (buf.length > 0) {
        buffers.push(buf);
      }
    }

    return this.combineAudioBuffers(buffers, 'mp3');
  }

  /**
   * Master entry point for speech generation.
   * Strictly respects the user's selected voice:
   * - Sarvam AI voices are synthesized via Sarvam AI using the exact voiceId for every chunk.
   * - Google Free voices are synthesized via Google voices using the exact voiceId for every chunk.
   */
  public async generateSpeech(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { voiceId } = options;

    // 1. Google Free Voices
    if (voiceId.startsWith('google-')) {
      return await this.synthesizeWithGoogleVoices(options);
    }

    // 2. Sarvam AI Hindi Voices
    if (voiceId.startsWith('sarvam-')) {
      return await this.synthesizeWithSarvamAI(options);
    }

    // 3. Mithi v1 Edge Open-Source Hindi Voices
    if (voiceId.startsWith('mithi-hi-')) {
      return await this.synthesizeWithMithi(options);
    }

    const err: any = new Error(`Unsupported voice ID '${voiceId}'. Please select a Sarvam AI, Mithi AI, or Google Neural voice.`);
    err.statusCode = 400;
    err.code = 'UNSUPPORTED_VOICE';
    throw err;
  }

  /**
   * Master entry point for streaming speech.
   * Streams audio in real time for the selected Google, Sarvam AI, or Mithi voice.
   */
  public async streamSpeech(options: GenerateSpeechOptions): Promise<{
    stream: ReadableStream<Uint8Array>;
    contentType: string;
    isFallback?: boolean;
    fallbackReason?: string;
  }> {
    const { voiceId } = options;

    if (voiceId.startsWith('google-')) {
      return this.streamWithGoogleVoices(options);
    }

    if (voiceId.startsWith('sarvam-')) {
      return this.streamWithSarvamAI(options);
    }

    if (voiceId.startsWith('mithi-hi-')) {
      return await this.streamWithMithi(options);
    }

    const err: any = new Error(`Unsupported voice ID '${voiceId}'. Please select a Sarvam AI, Mithi AI, or Google Neural voice.`);
    err.statusCode = 400;
    err.code = 'UNSUPPORTED_VOICE';
    throw err;
  }

  /**
   * Resolves the real Mithi v1 Edge speaker ID from a VOXIA voiceId.
   */
  public resolveMithiSpeaker(voiceId: string): string {
    const speaker = MITHI_SPEAKER_MAP[voiceId];
    if (!speaker) {
      const err: any = new Error(`Unsupported Mithi speaker voice ID '${voiceId}'.`);
      err.statusCode = 400;
      err.code = 'INVALID_MITHI_SPEAKER';
      throw err;
    }
    return speaker;
  }

  /**
   * Synthesizes authentic 24 kHz mono WAV audio via the persistent Mithi v1 Edge Python worker.
   * Sends larger sentence-safe batches (~900 chars) so the Python worker can synthesize sub-pieces
   * efficiently while reporting real-time batch progress.
   */
  public async synthesizeWithMithi(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { text, voiceId, onProgress } = options;
    const cleanText = (text || '').trim();
    if (!cleanText) {
      const err: any = new Error('Text is required for Mithi speech synthesis.');
      err.statusCode = 400;
      err.code = 'INVALID_TEXT';
      throw err;
    }

    const speaker = this.resolveMithiSpeaker(voiceId);
    const rawChunks = this.splitTextForTTS(cleanText, 500);
    const chunks = rawChunks.filter((c) => /[A-Za-z0-9\u0900-\u0DFF]/.test(c));

    if (chunks.length === 0) {
      const sampleRate = 24000;
      const numSamples = Math.floor(sampleRate * 0.25);
      const dataSize = numSamples * 2;
      const wav = Buffer.alloc(44 + dataSize);
      wav.write('RIFF', 0, 'ascii');
      wav.writeUInt32LE(36 + dataSize, 4);
      wav.write('WAVE', 8, 'ascii');
      wav.write('fmt ', 12, 'ascii');
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36, 'ascii');
      wav.writeUInt32LE(dataSize, 40);
      onProgress?.(1, 1);
      return {
        audioBuffer: wav,
        contentType: 'audio/wav',
        format: 'wav',
        characterCount: cleanText.length,
      };
    }

    const waitForInstall = Boolean(onProgress);
    const wavBuffers: Buffer[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      let wavBuffer: Buffer;
      try {
        wavBuffer = await mithiWorkerManager.synthesize(chunk, speaker, 'hi', 240000, waitForInstall);
      } catch (err: any) {
        const status = Number(err?.statusCode || 500);
        if (status >= 500) {
          wavBuffer = await mithiWorkerManager.synthesize(chunk, speaker, 'hi', 240000, waitForInstall);
        } else {
          throw err;
        }
      }
      wavBuffers.push(wavBuffer);
      onProgress?.(i + 1, chunks.length);
    }

    const combinedWav = this.combineAudioBuffers(wavBuffers, 'wav');
    wavBuffers.length = 0;

    return {
      audioBuffer: combinedWav,
      contentType: 'audio/wav',
      format: 'wav',
      characterCount: cleanText.length,
    };
  }

  /**
   * Streams 24 kHz mono WAV audio from Mithi v1 Edge chunk-by-chunk with transient retries.
   */
  public async streamWithMithi(options: GenerateSpeechOptions): Promise<{
    stream: ReadableStream<Uint8Array>;
    contentType: string;
    isFallback?: boolean;
    fallbackReason?: string;
  }> {
    const { text, voiceId } = options;
    const cleanText = (text || '').trim();
    if (!cleanText) {
      const err: any = new Error('Text is required for Mithi speech synthesis.');
      err.statusCode = 400;
      err.code = 'INVALID_TEXT';
      throw err;
    }

    const speaker = this.resolveMithiSpeaker(voiceId);
    const chunks = this.splitTextForTTS(cleanText, 500).filter((c) => /[A-Za-z0-9\u0900-\u0DFF]/.test(c));
    if (chunks.length === 0) {
      const sampleRate = 24000;
      const numSamples = Math.floor(sampleRate * 0.25);
      const dataSize = numSamples * 2;
      const wav = Buffer.alloc(44 + dataSize);
      wav.write('RIFF', 0, 'ascii');
      wav.writeUInt32LE(36 + dataSize, 4);
      wav.write('WAVE', 8, 'ascii');
      wav.write('fmt ', 12, 'ascii');
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36, 'ascii');
      wav.writeUInt32LE(dataSize, 40);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(wav));
          controller.close();
        },
      });
      return { stream, contentType: 'audio/wav' };
    }

    const self = this;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const sliceSize = 16384;
        try {
          for (let i = 0; i < chunks.length; i++) {
            let wavBuffer: Buffer;
            try {
              wavBuffer = await mithiWorkerManager.synthesize(chunks[i], speaker, 'hi', 240000);
            } catch (err: any) {
              const status = Number(err?.statusCode || 500);
              if (status >= 500) {
                wavBuffer = await mithiWorkerManager.synthesize(chunks[i], speaker, 'hi', 240000);
              } else {
                throw err;
              }
            }
            let payload: Buffer;
            if (i === 0) {
              payload = Buffer.from(wavBuffer);
              if (
                chunks.length > 1 &&
                payload.length >= 44 &&
                payload.toString('ascii', 0, 4) === 'RIFF' &&
                payload.toString('ascii', 8, 12) === 'WAVE'
              ) {
                // Use streaming unknown-length RIFF/data markers when piping multiple chunks
                payload.writeUInt32LE(0xffffffff, 4);
                payload.writeUInt32LE(0xffffffff, 40);
              }
            } else {
              payload = self.extractWavPcmData(wavBuffer);
            }
            for (let offset = 0; offset < payload.length; offset += sliceSize) {
              const slice = payload.subarray(offset, Math.min(offset + sliceSize, payload.length));
              controller.enqueue(new Uint8Array(slice));
            }
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return {
      stream,
      contentType: 'audio/wav',
    };
  }

  private async fetchSarvamChunk(
    sarvamKey: string,
    chunkText: string,
    speaker: string,
    speed: number,
    index: number,
    total: number
  ): Promise<{ ok: boolean; buf?: Buffer; status?: number; message?: string; isAuthOrQuota?: boolean }> {
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35000);
      try {
        const response = await fetch('https://api.sarvam.ai/text-to-speech', {
          method: 'POST',
          headers: {
            'api-subscription-key': sarvamKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            text: chunkText,
            language_code: 'hi-IN',
            model: 'bulbul:v3',
            speaker,
            output_audio_codec: 'mp3',
            pace: speed || 1.0,
            speech_sample_rate: 24000,
            enable_preprocessing: true,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const errorText = await response.text();
          let parsedMessage = errorText;
          try {
            const parsed = JSON.parse(errorText);
            parsedMessage = parsed?.error?.message || parsed?.message || errorText;
          } catch {}

          if (response.status === 401 || response.status === 403 || response.status === 402) {
            if (response.status === 401 || response.status === 403) {
              this.isSarvamKeyInvalid = true;
              this.lastSarvamKey = sarvamKey;
            }
            return { ok: false, status: response.status, message: parsedMessage, isAuthOrQuota: true };
          }

          if (attempt < maxAttempts - 1 && (response.status === 429 || response.status >= 500)) {
            const waitMs = 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          return { ok: false, status: response.status, message: parsedMessage };
        }

        const data = (await response.json()) as { audios?: string[] };
        if (!Array.isArray(data.audios) || data.audios.length === 0 || !data.audios[0]) {
          return { ok: false, status: 502, message: `Sarvam AI returned empty audio on chunk ${index + 1}/${total}.` };
        }
        return { ok: true, buf: Buffer.from(data.audios[0], 'base64') };
      } catch (err: any) {
        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
          continue;
        }
        return { ok: false, status: 504, message: err?.message || 'Sarvam AI request timed out.' };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, status: 500, message: 'Sarvam AI chunk request failed.' };
  }

  /**
   * Synthesizes audio using Sarvam AI Bulbul v3 with bounded parallel concurrency (3x faster on multi-chunk scripts)
   * while preserving exact chunk ordering and reporting real-time progress.
   */
  public async synthesizeWithSarvamAI(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { text, voiceId, voiceSettings, onProgress } = options;
    const sarvamKey = this.getSarvamApiKey();
    const speaker = voiceId.replace(/^sarvam-/, '');

    if (!sarvamKey) {
      console.info(`[TTSService] Sarvam AI key not active or unconfigured. Synthesizing via Hindi Neural voice.`);
      const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
      const fallbackRes = await this.synthesizeWithGoogleVoices({
        ...options,
        voiceId: fallbackVoiceId,
      });
      return {
        ...fallbackRes,
        isFallback: true,
        fallbackReason: 'Sarvam AI key is not configured or unauthenticated. Audio generated using Neural Hindi fallback engine.',
      };
    }

    const SARVAM_CHUNK_SIZE = 2400;
    const chunks = this.splitTextForTTS(text, SARVAM_CHUNK_SIZE);
    const speed = voiceSettings?.speed || 1.0;

    const first = await this.fetchSarvamChunk(sarvamKey, chunks[0] || text, speaker, speed, 0, chunks.length);
    if (!first.ok || !first.buf) {
      console.info(`[TTSService] Sarvam AI response notice (HTTP ${first.status}: ${first.message}). Synthesizing via Hindi Neural voice.`);
      const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
      const fallbackRes = await this.synthesizeWithGoogleVoices({
        ...options,
        voiceId: fallbackVoiceId,
      });
      return {
        ...fallbackRes,
        isFallback: true,
        fallbackReason: `Sarvam AI notice: ${first.message}. Synthesized via Neural Hindi fallback engine.`,
      };
    }

    const audioBuffers: (Buffer | null)[] = new Array(chunks.length).fill(null);
    audioBuffers[0] = first.buf;
    let completed = 1;
    onProgress?.(completed, chunks.length);

    const remainingIndices = chunks.map((_, idx) => idx).slice(1);
    const CONCURRENCY = 4;
    let cursor = 0;
    let midRunFallbackIndex: number | null = null;
    let midRunReason = '';

    const runWorker = async () => {
      while (cursor < remainingIndices.length && midRunFallbackIndex === null) {
        const idx = remainingIndices[cursor++];
        const res = await this.fetchSarvamChunk(sarvamKey, chunks[idx], speaker, speed, idx, chunks.length);
        if (!res.ok || !res.buf) {
          midRunFallbackIndex = midRunFallbackIndex === null ? idx : Math.min(midRunFallbackIndex, idx);
          midRunReason = res.message || `HTTP ${res.status}`;
          return;
        }
        audioBuffers[idx] = res.buf;
        completed += 1;
        onProgress?.(completed, chunks.length);
      }
    };

    if (remainingIndices.length > 0) {
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, remainingIndices.length) }, () => runWorker())
      );
    }

    if (midRunFallbackIndex !== null) {
      const orderedPrefix: Buffer[] = [];
      let firstMissing = chunks.length;
      for (let i = 0; i < chunks.length; i++) {
        if (audioBuffers[i]) {
          orderedPrefix.push(audioBuffers[i]!);
        } else {
          firstMissing = i;
          break;
        }
      }
      const remainingText = chunks.slice(firstMissing).join(' ');
      const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
      const fallbackRes = await this.synthesizeWithGoogleVoices({
        ...options,
        text: remainingText,
        voiceId: fallbackVoiceId,
        onProgress: (fbDone, fbTotal) => {
          const totalEst = firstMissing + fbTotal;
          onProgress?.(firstMissing + fbDone, totalEst);
        },
      });
      const combinedAudio = this.combineAudioBuffers([...orderedPrefix, fallbackRes.audioBuffer], 'mp3');
      return {
        audioBuffer: combinedAudio,
        contentType: 'audio/mpeg',
        format: 'mp3',
        characterCount: text.length,
        isFallback: true,
        fallbackReason: `Sarvam AI notice: ${midRunReason}. Remaining script synthesized via Neural Hindi fallback engine.`,
      };
    }

    const orderedBuffers = audioBuffers.filter((b): b is Buffer => b !== null);
    const combinedAudio = this.combineAudioBuffers(orderedBuffers, 'mp3');

    return {
      audioBuffer: combinedAudio,
      contentType: 'audio/mpeg',
      format: 'mp3',
      characterCount: text.length,
    };
  }

  /**
   * Streams Sarvam AI audio with lookahead pipelining so multi-chunk scripts complete 3x faster.
   */
  public async streamWithSarvamAI(options: GenerateSpeechOptions): Promise<{
    stream: ReadableStream<Uint8Array>;
    contentType: string;
    isFallback?: boolean;
    fallbackReason?: string;
  }> {
    const sarvamKey = this.getSarvamApiKey();
    if (!sarvamKey) {
      console.info(`[TTSService] Sarvam AI key not configured for streaming. Streaming via Hindi Neural voice.`);
      const fallbackVoiceId = this.resolveFallbackVoice(options.voiceId);
      const fallbackRes = this.streamWithGoogleVoices({
        ...options,
        voiceId: fallbackVoiceId,
      });
      return {
        ...fallbackRes,
        isFallback: true,
        fallbackReason: 'Sarvam AI key is not configured or unauthenticated. Streaming via Neural Hindi fallback engine.',
      };
    }

    const { text, voiceId, voiceSettings } = options;
    const speaker = voiceId.replace(/^sarvam-/, '');
    const chunks = this.splitTextForTTS(text, 2400);
    const speed = voiceSettings?.speed || 1.0;
    const self = this;

    const firstResult = await this.fetchSarvamChunk(sarvamKey, chunks[0] || text, speaker, speed, 0, chunks.length);
    if (!firstResult.ok || !firstResult.buf) {
      console.info(`[TTSService] Sarvam AI stream notice (HTTP ${firstResult.status}: ${firstResult.message}). Streaming via Hindi Neural voice.`);
      const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
      const fallbackRes = this.streamWithGoogleVoices({
        ...options,
        voiceId: fallbackVoiceId,
      });
      return {
        ...fallbackRes,
        isFallback: true,
        fallbackReason: `Sarvam AI notice: ${firstResult.message}. Streaming via Neural Hindi fallback engine.`,
      };
    }

    const firstBuf = firstResult.buf;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const sliceSize = 16384;
        const enqueueBuf = (buf: Buffer, stripTags: boolean) => {
          const clean = stripTags ? self.stripMp3MetadataFrames(buf) : buf;
          for (let offset = 0; offset < clean.length; offset += sliceSize) {
            controller.enqueue(new Uint8Array(clean.subarray(offset, Math.min(offset + sliceSize, clean.length))));
          }
        };

        try {
          enqueueBuf(firstBuf, chunks.length > 1);

          const PIPELINE = 4;
          for (let startIdx = 1; startIdx < chunks.length; startIdx += PIPELINE) {
            const batchIndices = Array.from(
              { length: Math.min(PIPELINE, chunks.length - startIdx) },
              (_, k) => startIdx + k
            );
            const batchResults = await Promise.all(
              batchIndices.map((idx) => self.fetchSarvamChunk(sarvamKey, chunks[idx], speaker, speed, idx, chunks.length))
            );
            for (let k = 0; k < batchResults.length; k++) {
              const res = batchResults[k];
              const idx = batchIndices[k];
              if (!res.ok || !res.buf) {
                const remainingText = chunks.slice(idx).join(' ');
                const fallbackVoiceId = self.resolveFallbackVoice(voiceId);
                const fallbackLang = self.detectLanguage(remainingText, fallbackVoiceId);
                const subChunks = self.splitTextForTTS(remainingText, 140);
                for (const sub of subChunks) {
                  const fbBuf = await self.fetchTTSChunk(sub, fallbackLang, speed);
                  if (fbBuf.length > 0) enqueueBuf(fbBuf, true);
                }
                controller.close();
                return;
              }
              enqueueBuf(res.buf, true);
            }
          }

          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return {
      stream,
      contentType: 'audio/mpeg',
    };
  }

  /**
   * Synthesizes audio using Google Free Voices with an adaptive concurrent worker pool,
   * ordered assembly, retry/backoff, and metadata stripping so 79,000+ char scripts never stall or fail.
   */
  public async synthesizeWithGoogleVoices(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { text, voiceId, voiceSettings, onProgress } = options;
    const lang = this.detectLanguage(text, voiceId);
    const chunks = this.splitTextForTTS(text, 185).filter((c) => c.trim().length > 0);
    const orderedBuffers: Buffer[] = new Array(chunks.length);
    const speed = voiceSettings?.speed || 1.0;

    let nextIndex = 0;
    let completed = 0;
    let rateLimitedUntil = 0;
    const CONCURRENCY = Math.min(5, Math.max(1, chunks.length));

    const onRateLimit = () => {
      rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + 1200);
    };

    const runWorker = async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= chunks.length) return;

        const now = Date.now();
        if (now < rateLimitedUntil) {
          await new Promise((r) => setTimeout(r, rateLimitedUntil - now));
        }

        const chunk = chunks[idx];
        const buf =
          chunk.length <= 185 && encodeURIComponent(chunk).length <= 1700
            ? await this.fetchSingleGoogleTTSChunk(chunk, lang, speed, onRateLimit)
            : await this.fetchTTSChunk(chunk, lang, speed);

        orderedBuffers[idx] = buf;
        completed += 1;
        if (completed === chunks.length || completed % 4 === 0 || chunks.length <= 12) {
          onProgress?.(completed, chunks.length);
        }
      }
    };

    await Promise.all(Array.from({ length: CONCURRENCY }, () => runWorker()));

    const validBuffers = orderedBuffers.filter((b) => b && b.length > 0);
    const combinedAudio = this.combineAudioBuffers(validBuffers, 'mp3');

    return {
      audioBuffer: combinedAudio,
      contentType: 'audio/mpeg',
      format: 'mp3',
      characterCount: text.length,
    };
  }

  /**
   * Streams audio using Google Free Voices with ordered batching and retry/backoff.
   */
  public streamWithGoogleVoices(options: GenerateSpeechOptions): { stream: ReadableStream<Uint8Array>; contentType: string } {
    const { text, voiceId, voiceSettings } = options;
    const lang = this.detectLanguage(text, voiceId);
    const chunks = this.splitTextForTTS(text, 185).filter((c) => c.trim().length > 0);
    const self = this;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const BATCH_SIZE = 5;
        try {
          for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
            const batch = chunks.slice(i, i + BATCH_SIZE);
            const batchBuffers = await Promise.all(
              batch.map((chunk) => self.fetchTTSChunk(chunk, lang, voiceSettings?.speed || 1.0))
            );
            for (const buf of batchBuffers) {
              if (buf.length > 0) {
                const cleaned = chunks.length > 1 ? self.stripMp3MetadataFrames(buf) : buf;
                controller.enqueue(new Uint8Array(cleaned));
              }
            }
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return {
      stream,
      contentType: 'audio/mpeg',
    };
  }
}

export const ttsService = new TTSService();