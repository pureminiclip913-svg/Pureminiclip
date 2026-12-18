import fs from 'fs';
import os from 'os';
import path from 'path';

export interface SavedAudio {
  id: string;
  fileName: string;
  publicUrl: string;
  sizeBytes: number;
  format: string;
}

export interface CachedAudio {
  id: string;
  fileName: string;
  buffer?: Buffer;
  filePath?: string;
  sizeBytes: number;
  contentType: string;
  format: string;
  createdAt: number;
}

export interface AudioEntry {
  buffer?: Buffer;
  filePath?: string;
  sizeBytes: number;
  contentType: string;
  fileName: string;
}

export interface IStorageService {
  saveAudio(buffer: Buffer, format?: string, customId?: string): Promise<SavedAudio>;
  cacheAudioInMemory(id: string, buffer: Buffer, contentType: string, fileName: string): void;
  getAudioBuffer(idOrFileName: string): { buffer: Buffer; contentType: string; fileName: string } | null;
  getAudioEntry(idOrFileName: string): AudioEntry | null;
  deleteAudio(idOrFileName: string): Promise<boolean>;
  clear(): void;
}

const MEMORY_ITEM_MAX_BYTES = 48 * 1024 * 1024; // Spill files >48 MB to temp cache so Node heap stays lean
const TEMP_CACHE_DIR = path.join(os.tmpdir(), 'voxia-audio-cache');

function ensureTempCacheDir(): string {
  if (!fs.existsSync(TEMP_CACHE_DIR)) {
    fs.mkdirSync(TEMP_CACHE_DIR, { recursive: true });
  }
  return TEMP_CACHE_DIR;
}

function cleanupStaleTempCacheDir(): void {
  try {
    if (!fs.existsSync(TEMP_CACHE_DIR)) return;
    for (const entry of fs.readdirSync(TEMP_CACHE_DIR)) {
      try {
        fs.unlinkSync(path.join(TEMP_CACHE_DIR, entry));
      } catch {
        // ignore single-file unlink failure
      }
    }
  } catch {
    // ignore startup cleanup error
  }
}

cleanupStaleTempCacheDir();

/**
 * Hybrid Ephemeral Audio Cache.
 * Keeps normal files in RAM for zero-disk speed and spills oversized (>48 MB) long-script files
 * to temporary OS storage so 79,000+ char scripts never cause memory pressure.
 */
class MemoryStorageService implements IStorageService {
  private cache: Map<string, CachedAudio> = new Map();
  private itemsById: Map<string, CachedAudio> = new Map();
  private totalMemoryBytes = 0;
  private maxItems = 15;
  private maxTotalMemoryBytes = 96 * 1024 * 1024;

  public async saveAudio(buffer: Buffer, format: string = 'mp3', customId?: string): Promise<SavedAudio> {
    const id = customId || `gen_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const ext = format.startsWith('wav') ? 'wav' : format.startsWith('pcm') ? 'raw' : 'mp3';
    const fileName = `${id}.${ext}`;
    const contentType = ext === 'wav' ? 'audio/wav' : ext === 'raw' ? 'audio/pcm' : 'audio/mpeg';

    this.cacheAudioInMemory(id, buffer, contentType, fileName);

    return {
      id,
      fileName,
      publicUrl: `/api/audio/${fileName}`,
      sizeBytes: buffer.length,
      format: ext,
    };
  }

  private removeEntryFiles(item: CachedAudio): void {
    if (item.filePath) {
      try {
        if (fs.existsSync(item.filePath)) {
          fs.unlinkSync(item.filePath);
        }
      } catch {
        // ignore cleanup error
      }
    }
  }

  private evictOldestItem(): boolean {
    const oldest = this.itemsById.entries().next();
    if (oldest.done) return false;
    const [oldestId, oldestItem] = oldest.value;
    this.itemsById.delete(oldestId);
    this.cache.delete(oldestItem.id);
    if (this.cache.get(oldestItem.fileName)?.id === oldestItem.id) {
      this.cache.delete(oldestItem.fileName);
    }
    if (oldestItem.buffer) {
      this.totalMemoryBytes = Math.max(0, this.totalMemoryBytes - oldestItem.buffer.length);
    }
    this.removeEntryFiles(oldestItem);
    return true;
  }

  public cacheAudioInMemory(id: string, buffer: Buffer, contentType: string, fileName: string): void {
    const existing = this.itemsById.get(id);
    if (existing) {
      if (existing.buffer) {
        this.totalMemoryBytes = Math.max(0, this.totalMemoryBytes - existing.buffer.length);
      }
      this.removeEntryFiles(existing);
      this.itemsById.delete(id);
    }

    const shouldSpillToDisk = buffer.length > MEMORY_ITEM_MAX_BYTES;
    const memAddition = shouldSpillToDisk ? 0 : buffer.length;

    while (
      this.itemsById.size >= this.maxItems ||
      (this.itemsById.size > 0 && this.totalMemoryBytes + memAddition > this.maxTotalMemoryBytes)
    ) {
      if (!this.evictOldestItem()) break;
    }

    const format = fileName.endsWith('.wav') ? 'wav' : fileName.endsWith('.raw') ? 'raw' : 'mp3';
    const item: CachedAudio = {
      id,
      fileName,
      sizeBytes: buffer.length,
      contentType,
      format,
      createdAt: Date.now(),
    };

    if (shouldSpillToDisk) {
      try {
        const dir = ensureTempCacheDir();
        const safeName = path.basename(`${id}.${format}`);
        const diskPath = path.join(dir, safeName);
        fs.writeFileSync(diskPath, buffer);
        item.filePath = diskPath;
      } catch (err) {
        console.warn('[StorageService] Disk spill failed, falling back to RAM cache:', err);
        item.buffer = buffer;
        this.totalMemoryBytes += buffer.length;
      }
    } else {
      item.buffer = buffer;
      this.totalMemoryBytes += buffer.length;
    }

    this.itemsById.set(id, item);
    this.cache.set(id, item);
    this.cache.set(fileName, item);
  }

  public getAudioEntry(idOrFileName: string): AudioEntry | null {
    const item = this.cache.get(idOrFileName);
    if (!item) {
      return null;
    }
    if (item.filePath && !fs.existsSync(item.filePath)) {
      return null;
    }
    return {
      buffer: item.buffer,
      filePath: item.filePath,
      sizeBytes: item.sizeBytes,
      contentType: item.contentType,
      fileName: item.fileName,
    };
  }

  public getAudioBuffer(idOrFileName: string): { buffer: Buffer; contentType: string; fileName: string } | null {
    const item = this.cache.get(idOrFileName);
    if (!item) {
      return null;
    }
    if (item.buffer) {
      return {
        buffer: item.buffer,
        contentType: item.contentType,
        fileName: item.fileName,
      };
    }
    if (item.filePath && fs.existsSync(item.filePath)) {
      return {
        buffer: fs.readFileSync(item.filePath),
        contentType: item.contentType,
        fileName: item.fileName,
      };
    }
    return null;
  }

  public async deleteAudio(idOrFileName: string): Promise<boolean> {
    const item = this.cache.get(idOrFileName) || this.itemsById.get(idOrFileName);
    if (item) {
      this.itemsById.delete(item.id);
      if (item.buffer) {
        this.totalMemoryBytes = Math.max(0, this.totalMemoryBytes - item.buffer.length);
      }
      this.removeEntryFiles(item);
      this.cache.delete(item.id);
      if (this.cache.get(item.fileName)?.id === item.id) {
        this.cache.delete(item.fileName);
      }
      return true;
    }
    return this.cache.delete(idOrFileName);
  }

  public clear(): void {
    for (const item of this.itemsById.values()) {
      this.removeEntryFiles(item);
    }
    this.cache.clear();
    this.itemsById.clear();
    this.totalMemoryBytes = 0;
  }
}

export const storageService: IStorageService = new MemoryStorageService();
