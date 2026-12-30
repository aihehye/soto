import fs from 'node:fs';
import path from 'node:path';

export const RECORDINGS_SUBDIR = 'recordings';
export const DEFAULT_MAX_RECORDINGS = 30;
export const DEFAULT_MAX_RECORDING_BYTES = 250 * 1024 * 1024; // 250 MB
export const WAV_HEADER_BYTES = 44;

export interface RecordingStoreOptions {
  maxFiles?: number;
  maxBytes?: number;
}

export interface SavedRecording {
  filePath: string;
  fileName: string;
  bytes: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatRecordingFilename(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  return `soto-${yyyy}${mm}${dd}-${hh}${min}${ss}.wav`;
}

function isManagedRecordingName(name: string): boolean {
  return /^soto-\d{8}-\d{6}(?:-\d+)?\.wav$/i.test(name);
}

export class RecordingStore {
  private readonly recordingsDir: string;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private lastSavedPath: string | null = null;
  private opChain: Promise<unknown> = Promise.resolve();

  constructor(userDataDir: string, options?: RecordingStoreOptions) {
    this.recordingsDir = path.join(path.resolve(userDataDir), RECORDINGS_SUBDIR);
    this.maxFiles =
      typeof options?.maxFiles === 'number' && Number.isFinite(options.maxFiles) && options.maxFiles > 0
        ? Math.floor(options.maxFiles)
        : DEFAULT_MAX_RECORDINGS;
    this.maxBytes =
      typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : DEFAULT_MAX_RECORDING_BYTES;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  getRecordingsDir(): string {
    return this.recordingsDir;
  }

  getLastSavedPath(): string | null {
    return this.lastSavedPath;
  }

  resolveExisting(filePath: string | null | undefined): string | null {
    if (!filePath || !filePath.trim()) return null;
    try {
      const resolved = path.resolve(filePath.trim());
      const stat = fs.statSync(resolved);
      return stat.isFile() ? resolved : null;
    } catch {
      return null;
    }
  }

  saveWav(wavBuffer: Uint8Array | Buffer, now: Date = new Date()): Promise<SavedRecording | null> {
    if (!wavBuffer || wavBuffer.byteLength <= WAV_HEADER_BYTES) {
      return Promise.resolve(null);
    }

    const buf = Buffer.isBuffer(wavBuffer)
      ? Buffer.from(wavBuffer)
      : Buffer.from(wavBuffer.buffer, wavBuffer.byteOffset, wavBuffer.byteLength);

    return this.serialize(async () => {
      try {
        await fs.promises.mkdir(this.recordingsDir, { recursive: true });
        const baseName = formatRecordingFilename(now);
        const ext = '.wav';
        const stem = baseName.slice(0, -ext.length);

        let fileName = baseName;
        let filePath = path.join(this.recordingsDir, fileName);
        let written = false;

        for (let attempt = 1; attempt <= 50; attempt++) {
          fileName = attempt === 1 ? baseName : `${stem}-${attempt}${ext}`;
          filePath = path.join(this.recordingsDir, fileName);
          try {
            const handle = await fs.promises.open(filePath, 'wx');
            try {
              await handle.writeFile(buf);
            } finally {
              await handle.close();
            }
            written = true;
            break;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            if (code !== 'EEXIST') {
              throw err;
            }
          }
        }

        if (!written) {
          return null;
        }

        this.lastSavedPath = filePath;
        await this.pruneUnlocked(filePath);
        return {
          filePath,
          fileName,
          bytes: buf.byteLength,
        };
      } catch {
        return null;
      }
    });
  }

  prune(protectedPath?: string): Promise<number> {
    return this.serialize(() => this.pruneUnlocked(protectedPath));
  }

  private async pruneUnlocked(protectedPath?: string): Promise<number> {
    try {
      let entries: string[];
      try {
        entries = await fs.promises.readdir(this.recordingsDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') return 0;
        throw err;
      }

      const items: Array<{ filePath: string; name: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;

      for (const name of entries) {
        if (!isManagedRecordingName(name)) continue;
        const filePath = path.join(this.recordingsDir, name);
        try {
          const stat = await fs.promises.stat(filePath);
          if (!stat.isFile()) continue;
          items.push({ filePath, name, size: stat.size, mtimeMs: stat.mtimeMs });
          totalBytes += stat.size;
        } catch {
          // Ignore disappearing files
        }
      }

      // Oldest first by mtime, then filename ascending
      items.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

      const protectedSet = new Set<string>();
      if (protectedPath) protectedSet.add(path.resolve(protectedPath));
      if (this.lastSavedPath) protectedSet.add(path.resolve(this.lastSavedPath));

      let remainingFiles = items.length;
      let pruned = 0;

      for (const item of items) {
        if (remainingFiles <= this.maxFiles && totalBytes <= this.maxBytes) break;
        if (protectedSet.has(path.resolve(item.filePath))) continue;
        try {
          await fs.promises.unlink(item.filePath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT') continue;
        }
        remainingFiles -= 1;
        totalBytes -= item.size;
        pruned += 1;
      }

      return pruned;
    } catch {
      return 0;
    }
  }
}
