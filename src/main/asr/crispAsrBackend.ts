import fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { GpuDeviceInfo, ModelStatus } from '../../shared/types';
import { getCohereLanguageCode } from '../../shared/defaults';
import type { AsrBackend, AsrStartOptions, TranscribeRequest, TranscribeResult } from './types';
import { ARTIFACTS_META, getCohereNanoModelPath, getCrispAsrBinaryPath } from './modelManager';
import { findFreePort, killProcessTree } from './llamaServerBackend';
import {
  applyHighPassWav,
  applySpeechEqWav,
  compactInternalSilenceWav,
  DEFAULT_MAX_CHUNK_SEC,
  DEFAULT_MIN_CHUNK_SEC,
  getSilenceRmsThreshold,
  hasActiveSpeechWav,
  splitWavIntoChunks,
  trimSilenceWav,
} from './wavUtils';

const execFileAsync = promisify(execFile);

export class CrispAsrBackend implements AsrBackend {
  readonly id = 'crispasr' as const;

  private readonly resourcesDir?: string;
  private readonly listeners = new Set<(status: ModelStatus) => void>();
  private proc: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private isStopping = false;
  private pending: Promise<unknown> = Promise.resolve();
  private lastStartOptions: AsrStartOptions | null = null;
  private status: ModelStatus;

  constructor(options?: { resourcesDir?: string }) {
    this.resourcesDir = options?.resourcesDir;
    this.status = {
      state: 'uninitialized',
      engine: 'crispasr',
      modelName: ARTIFACTS_META.cohereNano.modelName,
      modelPresent: getCohereNanoModelPath(this.resourcesDir) !== null,
      mmprojPresent: false,
      runtimePresent: getCrispAsrBinaryPath(this.resourcesDir) !== null,
      activeDeviceId: 'auto',
      activeDeviceName: 'Auto (CrispASR)',
      availableDevices: [],
    };
  }

  onStatusChange(cb: (status: ModelStatus) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  getStatus(): ModelStatus {
    return { ...this.status, availableDevices: [...this.status.availableDevices] };
  }

  private updateStatus(patch: Partial<ModelStatus>): void {
    this.status = { ...this.status, ...patch };
    const snapshot = this.getStatus();
    for (const cb of this.listeners) {
      try {
        cb(snapshot);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private async resolveBinaryPath(customBinaryPath?: string): Promise<string | null> {
    if (customBinaryPath && customBinaryPath.trim()) {
      const explicit = customBinaryPath.trim();
      if (fs.existsSync(explicit)) {
        return explicit;
      }
    }

    const binName = process.platform === 'win32' ? 'crispasr.exe' : 'crispasr';
    const bundled = getCrispAsrBinaryPath(this.resourcesDir);
    if (bundled) return bundled;

    const locator = process.platform === 'win32' ? 'where' : 'which';
    try {
      const { stdout } = await execFileAsync(locator, [binName], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      });
      const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
      if (firstLine && fs.existsSync(firstLine.trim())) {
        return firstLine.trim();
      }
    } catch {
      // Not on PATH
    }

    return null;
  }

  async listDevices(): Promise<GpuDeviceInfo[]> {
    return [];
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  start(options: AsrStartOptions): Promise<void> {
    return this.enqueue(() => this.startInternal(options));
  }

  private async startInternal(options: AsrStartOptions): Promise<void> {
    await this.stopInternal();
    this.lastStartOptions = { ...options };
    const binPath = await this.resolveBinaryPath(options.customBinaryPath);
    const modelPath = getCohereNanoModelPath(this.resourcesDir);
    const presence = { runtimePresent: binPath !== null, modelPresent: modelPath !== null };

    if (!binPath || !modelPath) {
      const message = !binPath
        ? 'CrispASR binary not found. Set its path in Settings or install it in the resources folder.'
        : 'Cohere Transcribe 2 Nano model not found. Download it in Settings.';
      this.updateStatus({ ...presence, state: 'missing', errorMessage: message });
      throw new Error(message);
    }

    this.updateStatus({
      ...presence,
      state: 'starting',
      activeDeviceId: 'auto',
      activeDeviceName: 'Auto (CrispASR)',
      errorMessage: undefined,
    });

    const port = await findFreePort('127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    const args = [
      '--server', '--host', '127.0.0.1', '--port', String(port),
      '-m', modelPath, '--transcript-mode', options.verbatim ? 'verbatim' : 'clean', '-nt',
    ];

    this.isStopping = false;
    let stderrTail = '';
    const proc = spawn(binPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });

    this.proc = proc;
    this.baseUrl = baseUrl;

    let earlyExitError: Error | null = null;
    proc.once('error', (err) => {
      earlyExitError = err;
    });
    proc.once('exit', (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
        this.baseUrl = null;
      }
      if (!this.isStopping) {
        const msg = `crispasr exited unexpectedly (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`;
        earlyExitError = new Error(msg);
        if (this.status.state === 'ready' || this.status.state === 'starting') {
          this.updateStatus({ state: 'error', errorMessage: msg });
        }
      }
    });

    try {
      await this.waitForHealth(baseUrl, () => earlyExitError);
      const device = stderrTail.match(/^cohere_v2: encoder [^\r\n]*, backend ([^\r\n]+)/m)?.[1].trim();
      this.updateStatus({
        state: 'ready',
        activeDeviceId: device?.toLowerCase() ?? 'auto',
        activeDeviceName: device ? `${device} (CrispASR)` : 'Auto (CrispASR)',
        errorMessage: undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.updateStatus({ state: 'error', errorMessage: message });
      await this.stopInternal();
      throw err;
    }
  }

  private async waitForHealth(
    baseUrl: string,
    getExitError: () => Error | null,
    timeoutMs = 45000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const exitErr = getExitError();
      if (exitErr) throw exitErr;

      try {
        const res = await fetch(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          const data = (await res.json()) as { status?: string; backend?: string };
          if (data.status === 'ok' && data.backend === 'cohere_v2') return;
        }
      } catch {
        // Still booting
      }

      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('Timed out waiting for crispasr /health check');
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.stopInternal());
  }

  private async stopInternal(): Promise<void> {
    this.isStopping = true;
    const proc = this.proc;
    this.proc = null;
    this.baseUrl = null;

    if (proc) {
      await killProcessTree(proc);
    }

    if (this.status.state !== 'error') {
      this.updateStatus({ state: 'uninitialized' });
    }
  }

  restart(options: AsrStartOptions): Promise<void> {
    return this.start(options);
  }

  transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    return this.enqueue(() => this.transcribeInternal(req));
  }

  private async transcribeInternal(req: TranscribeRequest): Promise<TranscribeResult> {
    const verbatim = Boolean(req.rumble.verbatim);
    if (this.status.state === 'ready' && this.lastStartOptions && verbatim !== Boolean(this.lastStartOptions.verbatim)) {
      await this.startInternal({ ...this.lastStartOptions, verbatim });
    }

    if (this.status.state !== 'ready' || !this.baseUrl) {
      throw new Error(`CrispAsrBackend is not ready (state=${this.status.state})`);
    }

    const t0 = performance.now();
    const highPassed = applyHighPassWav(req.wavBuffer);
    const rmsThreshold = getSilenceRmsThreshold(req.micProfile ?? 'quiet');
    if (!hasActiveSpeechWav(highPassed, rmsThreshold)) {
      return {
        rawText: '',
        asrLatencyMs: Math.round(performance.now() - t0),
      };
    }

    const trimmed = trimSilenceWav(highPassed, 80, 110, rmsThreshold);
    const compacted = compactInternalSilenceWav(trimmed, { rmsThreshold });
    const preprocessed = applySpeechEqWav(compacted, { includeHighPass: false });
    const chunks = splitWavIntoChunks(preprocessed, DEFAULT_MAX_CHUNK_SEC, DEFAULT_MIN_CHUNK_SEC);

    const language = getCohereLanguageCode(req.language);
    const texts: string[] = [];
    let detectedLanguage: string | undefined;

    for (const chunk of chunks) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(chunk)], { type: 'audio/wav' }), 'audio.wav');
      form.append('language', language);

      const res = await fetch(`${this.baseUrl}/v1/audio/transcriptions`, {
        method: 'POST',
        body: form,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`crispasr HTTP ${res.status}: ${errBody}`);
      }

      const data = (await res.json()) as { text?: string; language?: string };
      detectedLanguage ??= data.language;
      const text = data.text?.trim();
      if (text) texts.push(text);
    }

    const asrLatencyMs = Math.round(performance.now() - t0);
    return {
      rawText: texts.join(' ').trim(),
      detectedLanguage,
      asrLatencyMs,
    };
  }
}
