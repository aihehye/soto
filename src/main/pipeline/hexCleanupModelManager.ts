import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { HexCleanupDownloadProgress, HexCleanupStatus } from '../../shared/types';

const execFileAsync = promisify(execFile);
const MODEL_DIR = 'hex-cleanup-tagger-v3';
const MODEL_FILES = ['cleanup_tagger_v3.int8.onnx', 'tokenizer.json', 'runtime.json'];
const ARCHIVE = 'HexCleanupTagger-3-onnx.zip';
const ARCHIVE_URL = 'https://github.com/anomalyco/hex/releases/download/model-cleanup-tagger-3/' + ARCHIVE;
// Hex v3.7.0, docs/cleanup-v3-runtime.md.
const ARCHIVE_SHA256 = 'e8e468e3e36b45a0c62f6aab136a49ecb0de451e43690f02bffe5303140c42ce';
const ARCHIVE_BYTES = 26_975_342;

function isFile(file: string): boolean {
  try {
    const info = statSync(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function hasModel(dir: string): boolean {
  return MODEL_FILES.every((name) => isFile(path.join(dir, name)));
}

export class HexCleanupModelManager {
  private readonly installDir: string;
  private readonly bundledDir: string;
  private readonly binary: string;
  private inFlight?: Promise<void>;
  private downloadProgress?: HexCleanupDownloadProgress;
  private downloadError?: string;

  constructor(userData: string, appPath: string, packagedResources?: string) {
    this.installDir = path.join(userData, 'resources', 'models', MODEL_DIR);
    this.bundledDir = path.join(packagedResources ?? appPath, 'resources', 'models', MODEL_DIR);
    const binaryName = process.platform === 'win32' ? 'wisper-hex-cleanup.exe' : 'wisper-hex-cleanup';
    this.binary = packagedResources
      ? path.join(packagedResources, 'hex-cleanup', binaryName)
      : path.join(appPath, 'native', 'hex-cleanup', binaryName);
  }

  getModelDir(): string | undefined {
    return [this.installDir, this.bundledDir].find(hasModel);
  }

  getBinary(): string | undefined {
    return isFile(this.binary) ? this.binary : undefined;
  }

  getStatus(): Omit<HexCleanupStatus, 'worker'> {
    return {
      modelPresent: !!this.getModelDir(),
      binaryPresent: !!this.getBinary(),
      downloadProgress: this.downloadProgress,
      downloadError: this.downloadError,
    };
  }

  download(onStatusChange: () => void): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.downloadError = undefined;
    this.downloadProgress = { phase: 'downloading', downloadedBytes: 0, totalBytes: ARCHIVE_BYTES };
    this.inFlight = this.install((progress) => {
      const previous = this.downloadProgress;
      if (previous?.phase === progress.phase &&
          progress.downloadedBytes - previous.downloadedBytes < ARCHIVE_BYTES / 100 &&
          progress.downloadedBytes >= previous.downloadedBytes) return;
      this.downloadProgress = progress;
      onStatusChange();
    }).catch((error: unknown) => {
      this.downloadError = error instanceof Error ? error.message : 'Model download failed.';
    }).finally(() => {
      this.inFlight = undefined;
      this.downloadProgress = undefined;
      onStatusChange();
    });
    onStatusChange();
    return this.inFlight;
  }

  private async install(onProgress: (progress: HexCleanupDownloadProgress) => void): Promise<void> {
    if (this.getModelDir()) return;
    const parent = path.dirname(this.installDir);
    await mkdir(parent, { recursive: true });
    const partial = path.join(parent, ARCHIVE + '.part');
    let offset = await stat(partial).then(({ size }) => size, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
    if (offset > ARCHIVE_BYTES) {
      await rm(partial);
      offset = 0;
    }

    const report = (downloadedBytes: number, phase: HexCleanupDownloadProgress['phase']) => onProgress({
      phase, downloadedBytes, totalBytes: ARCHIVE_BYTES,
    });
    report(offset, 'downloading');
    if (offset < ARCHIVE_BYTES) {
      const response = await fetch(ARCHIVE_URL, {
        headers: offset ? { Range: 'bytes=' + offset + '-', 'Accept-Encoding': 'identity' } : {},
        signal: AbortSignal.timeout(300_000),
      });
      const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      const canAppend = offset > 0 && response.status === 206 && Number(range?.[1]) === offset
        && Number(range?.[2]) === ARCHIVE_BYTES - 1 && Number(range?.[3]) === ARCHIVE_BYTES;
      if (!response.body || (!canAppend && response.status !== 200)) {
        await response.body?.cancel();
        throw new Error('Model download failed (HTTP ' + response.status + ').');
      }
      if (!canAppend) offset = 0;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          offset += chunk.length;
          if (offset > ARCHIVE_BYTES) {
            callback(new Error('Model download exceeded the expected size.'));
            return;
          }
          report(offset, 'downloading');
          callback(null, chunk);
        },
      });
      const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
      await pipeline(body, meter, createWriteStream(partial, {
        flags: canAppend ? 'a' : 'w',
      }));
      if (offset !== ARCHIVE_BYTES) throw new Error('Model download was incomplete. Try again to resume.');
    }

    report(ARCHIVE_BYTES, 'verifying');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(partial)) hash.update(chunk);
    if (hash.digest('hex') !== ARCHIVE_SHA256) {
      await rm(partial);
      throw new Error('Model checksum did not match. Download the model again.');
    }

    report(ARCHIVE_BYTES, 'installing');
    const staging = await mkdtemp(path.join(parent, '.hex-cleanup-'));
    const extracted = path.join(staging, 'extracted');
    try {
      await mkdir(extracted);
      const options = { timeout: 30_000, windowsHide: true };
      if (process.platform === 'win32') {
        // Windows' built-in tar also reads ZIP files and accepts the .part suffix.
        await execFileAsync('tar.exe', ['-xf', partial, '-C', extracted], options);
      } else {
        await execFileAsync('unzip', ['-q', partial, '-d', extracted], options);
      }
      const entries = await readdir(extracted, { recursive: true, withFileTypes: true });
      const modelDir = entries.find((entry) => entry.isFile() &&
        entry.name === MODEL_FILES[0] && hasModel(entry.parentPath))?.parentPath;
      if (!modelDir) throw new Error('The archive is missing required cleanup model files.');
      const readyDir = path.join(staging, 'ready');
      await mkdir(readyDir);
      for (const file of MODEL_FILES) {
        await rename(path.join(modelDir, file), path.join(readyDir, file));
      }
      if (!hasModel(this.installDir)) {
        const previousDir = path.join(staging, 'previous');
        const moved = await rename(this.installDir, previousDir).then(() => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          });
        try {
          await rename(readyDir, this.installDir);
        } catch (error) {
          if (moved) await rename(previousDir, this.installDir);
          throw error;
        }
      }
      await rm(partial, { force: true }).catch(() => {});
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
}
