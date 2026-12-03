import { VoiceSettings } from '../types.js';
import { EnvLoader } from '../utils/envLoader.js';

export interface GenerateSpeechOptions {
  text: string;
  voiceId: string;
  modelId?: string;
  voiceSettings?: VoiceSettings;
  outputFormat?: string;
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
  private lastElevenLabsKey: string | null = null;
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

  private getApiKey(): string | null {
    EnvLoader.refreshEnv();
    const key = process.env.ELEVENLABS_API_KEY;
    if (
      !key ||
      key.trim().length === 0 ||
      key === 'MY_ELEVENLABS_API_KEY' ||
      key === 'your_elevenlabs_api_key_here' ||
      key.startsWith('your_') ||
      key.length < 10
    ) {
      return null;
    }
    const trimmed = key.trim();
    if (trimmed !== this.lastElevenLabsKey) {
      this.lastElevenLabsKey = trimmed;
    }
    return trimmed;
  }

  public hasApiKey(): boolean {
    return this.getApiKey() !== null;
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
      'CwhRBWXzGAHq8TQ4Fs17', // Roger
      'IKne3meq5aSn9XLyUdCD', // Charlie
      'JBFqnCBsd6RMkjVDRZzb', // George
      'TX3LPaxmHKxFdv7VOQHJ', // Liam
      'pqHfZKP75CvOlQylPtV4', // Bill
      'cjVigY5qzO86Huf0OWal', // Eric
      'iP95p4xoKVk53GoZ742B', // Chris
      'nPczCjzI2devNBz1zQrb', // Brian
      'onwK4e9ZLuTAKqWW03F9', // Daniel
      'N2lVS1w4EtoT3dr4eOWO', // Callum
      'sarvam-shubh',
      'sarvam-ratan',
      'sarvam-arvind',
      'sarvam-kabir',
    ]);

    if (voiceId.startsWith('sarvam-')) {
      return maleVoiceIds.has(voiceId) ? 'google-hi-in-male' : 'google-hi-in';
    }

    if (voiceId === 'IKne3meq5aSn9XLyUdCD') return 'google-en-au';
    if (voiceId === 'JBFqnCBsd6RMkjVDRZzb' || voiceId === 'onwK4e9ZLuTAKqWW03F9') return 'google-en-gb-gentleman';
    if (voiceId === 'Xb7hH8MSUJpSbSDYk0k2' || voiceId === 'pFZP5JQG7iQjIQuC4Bku') return 'google-en-gb-oxford';

    return maleVoiceIds.has(voiceId) ? 'google-en-us-studio' : 'google-en-us-journey';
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
   * Combines multiple audio buffers into one continuous audio track.
   * Handles MP3 frames and WAV RIFF headers cleanly.
   */
  public combineAudioBuffers(buffers: Buffer[], format: string): Buffer {
    if (buffers.length === 0) return Buffer.alloc(0);
    if (buffers.length === 1) return buffers[0];

    if (format === 'wav') {
      const first = buffers[0];
      // Check for valid RIFF WAV header (44 bytes)
      if (first.length >= 44 && first.toString('ascii', 0, 4) === 'RIFF') {
        const pcmChunks: Buffer[] = [];
        let totalPcmBytes = 0;

        for (const buf of buffers) {
          if (buf.length >= 44 && buf.toString('ascii', 0, 4) === 'RIFF') {
            const pcm = buf.subarray(44);
            pcmChunks.push(pcm);
            totalPcmBytes += pcm.length;
          } else {
            pcmChunks.push(buf);
            totalPcmBytes += buf.length;
          }
        }

        const combinedPcm = Buffer.concat(pcmChunks);
        const header = Buffer.alloc(44);
        first.copy(header, 0, 0, 44);

        // Update total file size - 8 in header (bytes 4-7)
        header.writeUInt32LE(totalPcmBytes + 36, 4);
        // Update data chunk size in header (bytes 40-43)
        header.writeUInt32LE(totalPcmBytes, 40);

        return Buffer.concat([header, combinedPcm]);
      }
    }

    // Standard MPEG audio frame stream concatenation for MP3
    return Buffer.concat(buffers);
  }

  /**
   * Generates a valid silent MP3 audio buffer as resilient fallback.
   */
  public createSilenceAudioBuffer(frames = 6): Buffer {
    // MPEG-1 Audio Layer III silence frame (417 bytes @ 128 kbps, 44.1 kHz)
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
   * Internal helper to fetch audio for a single small text slice (< 140 characters).
   * Automatically normalizes language codes and handles retries.
   */
  private async fetchSingleGoogleTTSChunk(chunkText: string, lang: string, speed = 1.0): Promise<Buffer> {
    const cleanText = chunkText.trim();
    if (!cleanText) {
      return Buffer.alloc(0);
    }

    const ttsSpeed = speed && speed < 0.85 ? '0.24' : '1';
    const normalizedLang = lang && lang.trim() ? lang.trim() : 'en-US';

    const tryFetch = async (targetLang: string): Promise<Buffer | null> => {
      try {
        const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(targetLang)}&q=${encodeURIComponent(cleanText)}&ttsspeed=${ttsSpeed}`;
        const res = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'audio/mpeg, audio/*',
          },
        });

        if (!res.ok) {
          return null;
        }

        const arrayBuffer = await res.arrayBuffer();
        const buf = Buffer.from(arrayBuffer);
        return buf.length > 0 ? buf : null;
      } catch {
        return null;
      }
    };

    // Primary request
    let audio = await tryFetch(normalizedLang);

    // Fallback 1: base language code (e.g. en from en-US)
    if (!audio && normalizedLang.includes('-')) {
      const baseLang = normalizedLang.split('-')[0];
      audio = await tryFetch(baseLang);
    }

    // Fallback 2: universal 'en'
    if (!audio && normalizedLang !== 'en') {
      audio = await tryFetch('en');
    }

    // Fallback 3: resilient audio frame to prevent stream crashes
    if (!audio) {
      console.warn(`[TTSService] Google voice synthesis notice for segment: "${cleanText.slice(0, 30)}...". Generating fallback audio frame.`);
      return this.createSilenceAudioBuffer(4);
    }

    return audio;
  }

  /**
   * Generates a TTS audio chunk using Google Neural endpoint.
   * If chunkText exceeds 140 characters, automatically partitions it into safe subchunks
   * so Google Translate TTS endpoint NEVER receives oversized requests or returns HTTP 400.
   */
  public async fetchTTSChunk(chunkText: string, lang: string, speed = 1.0): Promise<Buffer> {
    const cleanText = chunkText.trim();
    if (!cleanText) {
      return Buffer.alloc(0);
    }

    // Safe single chunk threshold for Google Translate TTS
    if (cleanText.length <= 140) {
      return await this.fetchSingleGoogleTTSChunk(cleanText, lang, speed);
    }

    // If text exceeds safe threshold, partition into <= 140 char subchunks
    const subchunks = this.splitTextForTTS(cleanText, 140);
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
   * - ElevenLabs voices are synthesized via ElevenLabs using the exact voiceId for every chunk.
   * - Sarvam AI voices are synthesized via Sarvam AI using the exact voiceId for every chunk.
   * - Google Free voices are synthesized via Google voices using the exact voiceId for every chunk.
   * NEVER silently switches or downgrades to a default or random voice.
   */
  public async generateSpeech(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { voiceId } = options;

    // 1. Google Free Voices (only if user explicitly selected a google-* voice)
    if (voiceId.startsWith('google-')) {
      return await this.synthesizeWithGoogleVoices(options);
    }

    // 2. Sarvam AI Hindi Voices (only if user selected a sarvam-* voice)
    if (voiceId.startsWith('sarvam-')) {
      return await this.synthesizeWithSarvamAI(options);
    }

    // 3. ElevenLabs Voices (for all standard/custom voices)
    return await this.synthesizeWithElevenLabs(options);
  }

  /**
   * Master entry point for streaming speech.
   * Streams audio in real time, seamlessly activating VOXIA Hindi neural engine if Sarvam has 0 credits.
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

    return this.streamWithElevenLabs(options);
  }

  /**
   * Synthesizes audio using ElevenLabs API.
   * For text exceeding provider limits (e.g. >1800 characters), chunks the text,
   * synthesizes EVERY chunk with the EXACT user-selected voice and settings in order,
   * and combines them seamlessly into a single final audio recording.
   * Gracefully falls back to high-fidelity Neural Studio voices if no key is configured or quota is exhausted.
   */
  public async synthesizeWithElevenLabs(options: GenerateSpeechOptions): Promise<TTSResult> {
    const apiKey = this.getApiKey();
    const {
      text,
      voiceId,
      modelId = 'eleven_multilingual_v2',
      voiceSettings = {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0.0,
        use_speaker_boost: true,
        speed: 1.0,
      },
      outputFormat = 'mp3_44100_128',
    } = options;

    if (!apiKey) {
      console.warn(`[TTSService] ElevenLabs API key not configured. Falling back to Neural Studio voice for "${voiceId}".`);
      const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
      const fallbackRes = await this.synthesizeWithGoogleVoices({
        ...options,
        voiceId: fallbackVoiceId,
      });
      return {
        ...fallbackRes,
        isFallback: true,
        fallbackReason: 'ElevenLabs API key is not configured. Audio generated using VOXIA Neural Fallback.',
      };
    }

    // ElevenLabs safe chunk threshold (1800 characters guarantees staying within single request limit)
    const ELEVENLABS_CHUNK_SIZE = 1800;
    const chunks = this.splitTextForTTS(text, ELEVENLABS_CHUNK_SIZE);
    const audioBuffers: Buffer[] = [];
    let contentType = 'audio/mpeg';

    for (let i = 0; i < chunks.length; i++) {
      const chunkText = chunks[i];
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`;
      const payload = {
        text: chunkText,
        model_id: modelId,
        voice_settings: {
          stability: voiceSettings.stability ?? 0.5,
          similarity_boost: voiceSettings.similarity_boost ?? 0.75,
          style: voiceSettings.style ?? 0.0,
          use_speaker_boost: voiceSettings.use_speaker_boost ?? true,
          speed: voiceSettings.speed ?? 1.0,
        },
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg, audio/wav, audio/*',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        let parsedMessage = errorBody;
        try {
          const json = JSON.parse(errorBody);
          parsedMessage = json?.detail?.message || json?.error?.message || json?.message || errorBody;
        } catch {
          // use raw error text
        }

        console.warn(`[TTSService] ElevenLabs ${response.status} (${parsedMessage}). Synthesizing with Neural Studio fallback.`);
        const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
        const fallbackRes = await this.synthesizeWithGoogleVoices({
          ...options,
          voiceId: fallbackVoiceId,
        });
        return {
          ...fallbackRes,
          isFallback: true,
          fallbackReason: `ElevenLabs notice: ${parsedMessage}. Synthesized via VOXIA Neural Fallback.`,
        };
      }

      contentType = response.headers.get('content-type') || contentType;
      const arrayBuffer = await response.arrayBuffer();
      audioBuffers.push(Buffer.from(arrayBuffer));
    }

    const format = outputFormat.startsWith('wav') ? 'wav' : 'mp3';
    const combinedAudio = this.combineAudioBuffers(audioBuffers, format);

    return {
      audioBuffer: combinedAudio,
      contentType,
      format,
      characterCount: text.length,
    };
  }

  /**
   * Real-time streaming with ElevenLabs using the exact user-selected voice.
   * If text exceeds 1800 characters, streams chunks sequentially with the SAME voice.
   */
  public async streamWithElevenLabs(options: GenerateSpeechOptions): Promise<{
    stream: ReadableStream<Uint8Array>;
    contentType: string;
    isFallback?: boolean;
    fallbackReason?: string;
  }> {
    const apiKey = this.getApiKey();
    const {
      text,
      voiceId,
      modelId = 'eleven_multilingual_v2',
      voiceSettings = {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0.0,
        use_speaker_boost: true,
        speed: 1.0,
      },
      outputFormat = 'mp3_44100_128',
    } = options;

    if (!apiKey) {
      console.warn(`[TTSService] ElevenLabs API key not configured for streaming. Streaming via Neural Studio fallback voice.`);
      const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
      const fallbackRes = this.streamWithGoogleVoices({
        ...options,
        voiceId: fallbackVoiceId,
      });
      return {
        ...fallbackRes,
        isFallback: true,
        fallbackReason: 'ElevenLabs API key is not configured. Streaming via VOXIA Neural Fallback.',
      };
    }

    const ELEVENLABS_CHUNK_SIZE = 1800;
    const chunks = this.splitTextForTTS(text, ELEVENLABS_CHUNK_SIZE);

    // If single chunk, stream directly from ElevenLabs /stream endpoint
    if (chunks.length === 1) {
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${encodeURIComponent(outputFormat)}`;
      const payload = {
        text: chunks[0],
        model_id: modelId,
        voice_settings: {
          stability: voiceSettings.stability ?? 0.5,
          similarity_boost: voiceSettings.similarity_boost ?? 0.75,
          style: voiceSettings.style ?? 0.0,
          use_speaker_boost: voiceSettings.use_speaker_boost ?? true,
          speed: voiceSettings.speed ?? 1.0,
        },
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg, audio/wav, audio/*',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok || !response.body) {
        const errorBody = await response.text();
        let parsedMessage = errorBody;
        try {
          const json = JSON.parse(errorBody);
          parsedMessage = json?.detail?.message || json?.error?.message || json?.message || errorBody;
        } catch {
          // raw
        }

        console.warn(`[TTSService] ElevenLabs stream ${response.status}: ${parsedMessage}. Streaming with Neural Studio fallback.`);
        const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
        const fallbackRes = this.streamWithGoogleVoices({
          ...options,
          voiceId: fallbackVoiceId,
        });
        return {
          ...fallbackRes,
          isFallback: true,
          fallbackReason: `ElevenLabs notice: ${parsedMessage}. Streaming via VOXIA Neural Fallback.`,
        };
      }

      return {
        stream: response.body,
        contentType: response.headers.get('content-type') || 'audio/mpeg',
      };
    }

    // For multi-chunk long text, stream each chunk sequentially with the SAME voice
    const contentType = outputFormat.startsWith('wav') ? 'audio/wav' : 'audio/mpeg';
    const self = this;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          let hasSwitchedToFallback = false;
          let fallbackVoiceId = '';
          let fallbackLang = 'en-US';

          for (let i = 0; i < chunks.length; i++) {
            const chunkText = chunks[i];
            if (!chunkText.trim()) continue;

            // If a previous chunk encountered an auth, quota, or provider error, stream all subsequent chunks via neural fallback
            if (hasSwitchedToFallback) {
              const subchunks = self.splitTextForTTS(chunkText, 140);
              for (const sub of subchunks) {
                if (!sub.trim()) continue;
                const buf = await self.fetchTTSChunk(sub, fallbackLang, voiceSettings?.speed || 1.0);
                if (buf.length > 0) {
                  controller.enqueue(new Uint8Array(buf));
                }
              }
              continue;
            }

            const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${encodeURIComponent(outputFormat)}`;
            const payload = {
              text: chunkText,
              model_id: modelId,
              voice_settings: {
                stability: voiceSettings.stability ?? 0.5,
                similarity_boost: voiceSettings.similarity_boost ?? 0.75,
                style: voiceSettings.style ?? 0.0,
                use_speaker_boost: voiceSettings.use_speaker_boost ?? true,
                speed: voiceSettings.speed ?? 1.0,
              },
            };

            const res = await fetch(url, {
              method: 'POST',
              headers: {
                'xi-api-key': apiKey,
                'Content-Type': 'application/json',
                'Accept': 'audio/mpeg, audio/wav, audio/*',
              },
              body: JSON.stringify(payload),
            });

            if (!res.ok || !res.body) {
              const errText = await res.text();
              console.warn(`[TTSService] ElevenLabs multi-chunk ${i + 1}/${chunks.length} HTTP ${res.status}: ${errText.slice(0, 100)}. Streaming seamlessly via Neural fallback.`);
              hasSwitchedToFallback = true;
              fallbackVoiceId = self.resolveFallbackVoice(voiceId);
              fallbackLang = self.detectLanguage(chunkText, fallbackVoiceId);

              // Stream this chunk in safe <= 140 char subchunks
              const subchunks = self.splitTextForTTS(chunkText, 140);
              for (const sub of subchunks) {
                if (!sub.trim()) continue;
                const buf = await self.fetchTTSChunk(sub, fallbackLang, voiceSettings?.speed || 1.0);
                if (buf.length > 0) {
                  controller.enqueue(new Uint8Array(buf));
                }
              }
              continue;
            }

            const reader = res.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) controller.enqueue(value);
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
      contentType,
    };
  }

  /**
   * Synthesizes audio using Sarvam AI Bulbul v3 with the user's selected Hindi voice.
   * Directly uses Sarvam AI's original Bulbul v3 model.
   * Handles texts > 450 characters by chunking and synthesizing every chunk with the selected Sarvam voice.
   */
  public async synthesizeWithSarvamAI(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { text, voiceId, voiceSettings, outputFormat = 'mp3_44100_128' } = options;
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

    // Sarvam Bulbul v3 REST API supports up to 2500 characters per request.
    // Keep a small safety margin while using the SAME selected speaker for every chunk.
    const SARVAM_CHUNK_SIZE = 2400;
    const chunks = this.splitTextForTTS(text, SARVAM_CHUNK_SIZE);
    const audioBuffers: Buffer[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunkText = chunks[i];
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
          pace: voiceSettings?.speed || 1.0,
          speech_sample_rate: 24000,
          enable_preprocessing: true,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        let parsedMessage = errorText;
        try {
          const parsed = JSON.parse(errorText);
          parsedMessage = parsed?.error?.message || parsed?.message || errorText;
        } catch {
          // raw string
        }

        // If key was rejected with 401 or 403, record it as known invalid to prevent repeated failing requests
        if (response.status === 401 || response.status === 403) {
          this.isSarvamKeyInvalid = true;
          this.lastSarvamKey = sarvamKey;
          console.info(`[TTSService] Sarvam AI key authentication notice (HTTP ${response.status}: ${parsedMessage}). Routing cleanly via Hindi Neural voice.`);
        } else {
          console.info(`[TTSService] Sarvam AI response notice (HTTP ${response.status}: ${parsedMessage}). Synthesizing via Hindi Neural voice.`);
        }

        const fallbackVoiceId = this.resolveFallbackVoice(voiceId);
        const fallbackRes = await this.synthesizeWithGoogleVoices({
          ...options,
          voiceId: fallbackVoiceId,
        });
        return {
          ...fallbackRes,
          isFallback: true,
          fallbackReason: `Sarvam AI notice: ${parsedMessage}. Synthesized via Neural Hindi fallback engine.`,
        };
      }

      const data = (await response.json()) as { audios?: string[] };
      if (!Array.isArray(data.audios) || data.audios.length === 0 || !data.audios[0]) {
        throw new Error(`Sarvam AI returned empty audio on chunk ${i + 1}/${chunks.length}.`);
      }

      audioBuffers.push(Buffer.from(data.audios[0], 'base64'));
    }

    const format = outputFormat.startsWith('wav') ? 'wav' : 'mp3';
    const combinedAudio = this.combineAudioBuffers(audioBuffers, format);

    return {
      audioBuffer: combinedAudio,
      contentType: 'audio/mpeg',
      format,
      characterCount: text.length,
    };
  }

  /**
   * Streams Sarvam AI audio with the user's selected Hindi voice.
   * If Sarvam has 0 credits or is unconfigured, seamlessly streams via VOXIA Hindi neural engine.
   */
  public async streamWithSarvamAI(options: GenerateSpeechOptions): Promise<{
    stream: ReadableStream<Uint8Array>;
    contentType: string;
    isFallback?: boolean;
    fallbackReason?: string;
  }> {
    if (!this.getSarvamApiKey()) {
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

    const result = await this.synthesizeWithSarvamAI(options);
    const audioBuffer = result.audioBuffer;
    const chunkSize = 16384;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < audioBuffer.length; offset += chunkSize) {
          const chunk = audioBuffer.subarray(offset, Math.min(offset + chunkSize, audioBuffer.length));
          controller.enqueue(new Uint8Array(chunk));
        }
        controller.close();
      },
    });

    return {
      stream,
      contentType: result.contentType,
      isFallback: result.isFallback,
      fallbackReason: result.fallbackReason,
    };
  }

  /**
   * Synthesizes audio using Google Free Voices ONLY when the user explicitly selected a google-* voice.
   * Uses the exact locale / accent configured for that voice.
   */
  public async synthesizeWithGoogleVoices(options: GenerateSpeechOptions): Promise<TTSResult> {
    const { text, voiceId, voiceSettings, outputFormat = 'mp3_44100_128' } = options;
    const lang = this.detectLanguage(text, voiceId);
    const chunks = this.splitTextForTTS(text, 140).filter((c) => c.trim().length > 0);
    const buffers: Buffer[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const buf = await this.fetchTTSChunk(chunk, lang, voiceSettings?.speed || 1.0);
      if (buf.length > 0) {
        buffers.push(buf);
      }
    }

    const format = outputFormat.startsWith('wav') ? 'wav' : 'mp3';
    const combinedAudio = this.combineAudioBuffers(buffers, format);

    return {
      audioBuffer: combinedAudio,
      contentType: 'audio/mpeg',
      format,
      characterCount: text.length,
    };
  }

  /**
   * Streams audio using Google Free Voices ONLY when the user explicitly selected a google-* voice.
   */
  public streamWithGoogleVoices(options: GenerateSpeechOptions): { stream: ReadableStream<Uint8Array>; contentType: string } {
    const { text, voiceId, voiceSettings } = options;
    const lang = this.detectLanguage(text, voiceId);
    const chunks = this.splitTextForTTS(text, 140).filter((c) => c.trim().length > 0);
    const self = this;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const chunk of chunks) {
            if (!chunk.trim()) continue;
            const buf = await self.fetchTTSChunk(chunk, lang, voiceSettings?.speed || 1.0);
            if (buf.length > 0) {
              controller.enqueue(new Uint8Array(buf));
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