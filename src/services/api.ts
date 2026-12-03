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
    const data = await res.json();

    if (!res.ok || data.success === false) {
      const errorMsg = data?.error?.message || data?.message || `Request failed (${res.status})`;
      const error: any = new Error(errorMsg);
      error.code = data?.error?.code || 'API_ERROR';
      error.status = res.status;
      throw error;
    }

    return data as T;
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

  // TTS Standard Generation - returns Blob URL for immediate browser playback and download
  public async generateTTS(options: TTSRequestOptions): Promise<Generation> {
    const res = await fetch(`${this.baseUrl}/tts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg, audio/wav, audio/*',
      },
      body: JSON.stringify(options),
    });

    if (!res.ok) {
      let errMessage = `Speech synthesis failed (${res.status})`;
      try {
        const text = await res.text();
        try {
          const errData = JSON.parse(text);
          errMessage = errData?.error?.message || errData?.message || errMessage;
        } catch {
          if (text && text.length < 200 && !text.includes('<!DOCTYPE')) {
            errMessage = text;
          }
        }
      } catch {
        // Non-JSON response
      }
      throw new Error(errMessage);
    }

    const contentType = res.headers.get('content-type') || 'audio/mpeg';
    const audioBlob = await res.blob();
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
      modelId: options.modelId || 'eleven_multilingual_v2',
      audioUrl,
      audioFileName: downloadFilename,
      format,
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

  // TTS Streaming Generation (consumes binary chunks with Web Streams)
  public async streamTTS(
    options: TTSRequestOptions,
    onChunk: (chunk: Uint8Array, totalBytes: number) => void,
    onComplete: (audioBlob: Blob, audioUrl: string, meta?: { isFallback?: boolean; fallbackReason?: string }) => void,
    onError: (err: Error) => void
  ): Promise<void> {
    try {
      const response = await fetch(`${this.baseUrl}/tts/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg, audio/wav, audio/*',
        },
        body: JSON.stringify(options),
      });

      if (!response.ok) {
        let errMessage = `Streaming synthesis failed (${response.status})`;
        try {
          const text = await response.text();
          try {
            const errData = JSON.parse(text);
            errMessage = errData?.error?.message || errData?.message || errMessage;
          } catch {
            if (text && text.length < 200 && !text.includes('<!DOCTYPE')) {
              errMessage = text;
            }
          }
        } catch {
          // Response was not text/JSON
        }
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
      const audioBlob = new Blob(chunks, { type: contentType });
      const audioUrl = URL.createObjectURL(audioBlob);

      onComplete(audioBlob, audioUrl, { isFallback, fallbackReason });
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
      voiceId: data.voiceId || '21m00Tcm4TlvDq8ikWAM',
      modelId: data.modelId || 'eleven_multilingual_v2',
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

  // Test API key
  public async testApiKey(apiKey?: string): Promise<{ valid: boolean; tier?: string; message?: string }> {
    const res = await fetch(`${this.baseUrl}/settings/test-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    });
    return res.json();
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

  // Save new ElevenLabs API key
  public async saveElevenLabsApiKey(apiKey: string): Promise<{
    success: boolean;
    valid: boolean;
    tier?: string;
    characterLimit?: number;
    characterCount?: number;
    message?: string;
  }> {
    const res = await fetch(`${this.baseUrl}/settings/save-elevenlabs-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    });
    return res.json();
  }
}

export const api = new ApiService();
