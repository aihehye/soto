import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { GpuDeviceInfo, ModelStatus } from '../../shared/types';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { getCohereLanguageCode } from '../../shared/defaults.ts';
import type { AsrBackend, AsrStartOptions, TranscribeRequest, TranscribeResult } from './types';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { ARTIFACTS_META, getCohereNanoModelPath, getCrispAsrBinaryPath } from './modelManager.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { findFreePort, killProcessTree, pickBestGpuDevice, withGpuRuntimeEnv } from './llamaServerBackend.ts';
import {
  DEFAULT_MAX_CHUNK_SEC,
  DEFAULT_MIN_CHUNK_SEC,
  preprocessWavForAsr,
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
} from './wavUtils.ts';

const execFileAsync = promisify(execFile);

/**
 * Lossless Cohere Transcribe 2 GPU kernel optimization flags supported by CrispASR.
 * Keeps exact model weights (no quantization) while enabling FlashAttention, fused
 * QKV/GLU/gate-up projections, KV view caching, and graph/step cache reuse.
 */
export const CRISPASR_COHERE_V2_GPU_ENV: Record<string, string> = {
  CRISPASR_COHERE_V2_FLASH: '1',
  CRISPASR_COHERE_V2_ENC_FLASH: '1',
  CRISPASR_COHERE_V2_CROSS_F16: '1',
  CRISPASR_COHERE_V2_FUSED_QKV: '1',
  CRISPASR_COHERE_V2_FUSED_GLU: '1',
  CRISPASR_COHERE_V2_FUSED_GATE_UP: '1',
  CRISPASR_COHERE_V2_GRAPH_CACHE: '1',
  CRISPASR_COHERE_V2_STEP_CACHE: '1',
  CRISPASR_COHERE_V2_VIEW_KV: '1',
  CRISPASR_COHERE_V2_DIRECT_CONV: '1',
  CRISPASR_COHERE_V2_GQA_BROADCAST: '1',
  CRISPASR_COHERE_V2_BATCH: '1',
  CRISPASR_COHERE_V2_BATCH_BEAM: '0',
};

export function parseCrispDiagnosticsDevices(output: string): GpuDeviceInfo[] {
  const devices: GpuDeviceInfo[] = [];
  const seen = new Set<string>();

  for (const line of output.split(/\r?\n/)) {
    // Matches lines from `crispasr --diagnostics` such as:
    //   [0] gpu    name=CUDA0 desc=NVIDIA GeForce RTX 4050 Laptop GPU mem=5080/6140 MiB id=0000:01:00.0
    //   [1] gpu    name=Vulkan1 desc=NVIDIA GeForce RTX 4050 Laptop GPU mem=5152/5920 MiB id=0000:01:00.0
    //   [2] cpu    name=CPU desc=Intel(R) Core(TM) 7 240H mem=2557/15987 MiB id=?
    const match = line.match(/^\s*\[\d+\]\s+(\S+)\s+name=(\S+)\s+desc=(.+?)(?:\s+mem=|\s+id=|$)/i);
    if (!match) continue;

    const kind = match[1].trim().toLowerCase();
    const id = match[2].trim();
    const description = match[3].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const lowerId = id.toLowerCase();
    const lowerDesc = description.toLowerCase();

    let vendor: GpuDeviceInfo['vendor'] = 'other';
    let isDiscrete = kind === 'gpu';

    if (kind === 'cpu' || lowerId.startsWith('cpu')) {
      vendor = 'cpu';
      isDiscrete = false;
    } else if (
      lowerDesc.includes('nvidia') ||
      lowerDesc.includes('geforce') ||
      lowerDesc.includes('rtx') ||
      lowerDesc.includes('gtx') ||
      lowerDesc.includes('quadro') ||
      lowerDesc.includes('tesla')
    ) {
      vendor = 'nvidia';
      isDiscrete = true;
    } else if (lowerDesc.includes('intel')) {
      vendor = 'intel';
      isDiscrete = lowerDesc.includes('arc ');
    } else if (lowerDesc.includes('amd') || lowerDesc.includes('radeon')) {
      vendor = 'amd';
      isDiscrete =
        kind === 'gpu' ||
        lowerDesc.includes('radeon rx') ||
        lowerDesc.includes('radeon pro');
    }

    devices.push({ id, description, vendor, isDiscrete });
  }

  return devices;
}

export function resolveCrispGpuCliArgs(chosen: GpuDeviceInfo | null): {
  cliArgs: string[];
  useGpuEnv: boolean;
} {
  if (!chosen || chosen.vendor === 'cpu' || /^cpu/i.test(chosen.id)) {
    const cpuThreads = Math.min(8, Math.max(4, Math.floor((os.cpus()?.length || 8) / 2)));
    return {
      cliArgs: ['-t', String(cpuThreads)],
      useGpuEnv: false,
    };
  }

  const m = chosen.id.match(/^(cuda|vulkan|rocm|metal)(\d+)$/i);
  if (!m) {
    return { cliArgs: [], useGpuEnv: true };
  }

  const backend = m[1].toLowerCase();
  const deviceIdx = m[2];
  return {
    cliArgs: ['--gpu-backend', backend, '-dev', deviceIdx, '-t', '2'],
    // Experimental CRISPASR_COHERE_V2_* kernel flags break Cohere v2 decoding on Vulkan v0.8.59 (empty output);
    // keep them for CUDA only, while default Vulkan already runs at ~25x realtime.
    useGpuEnv: backend !== 'vulkan',
  };
}

export class CrispAsrBackend implements AsrBackend {
  readonly id = 'crispasr' as const;

  private readonly resourcesDir?: string;
  private readonly listeners = new Set<(status: ModelStatus) => void>();
  private proc: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private isStopping = false;
  private pending: Promise<unknown> = Promise.resolve();
  private lastStartOptions: AsrStartOptions | null = null;
  private cachedDevicesKey: string | null = null;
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

  async listDevices(customBinaryPath?: string): Promise<GpuDeviceInfo[]> {
    const binPath = await this.resolveBinaryPath(customBinaryPath);
    if (!binPath) {
      this.updateStatus({ availableDevices: [] });
      return [];
    }

    try {
      const { stdout, stderr } = await execFileAsync(binPath, ['--diagnostics'], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        env: withGpuRuntimeEnv(binPath),
      });
      const devices = parseCrispDiagnosticsDevices(`${stdout ?? ''}\n${stderr ?? ''}`);
      this.updateStatus({ availableDevices: devices });
      return devices;
    } catch {
      return this.status.availableDevices;
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  start(options: AsrStartOptions): Promise<void> {
    if (
      this.proc &&
      this.proc.exitCode === null &&
      this.baseUrl &&
      this.status.state === 'ready' &&
      this.lastStartOptions &&
      this.lastStartOptions.gpuDeviceId === options.gpuDeviceId &&
      (this.lastStartOptions.customBinaryPath ?? '') === (options.customBinaryPath ?? '') &&
      Boolean(this.lastStartOptions.verbatim) === Boolean(options.verbatim)
    ) {
      return Promise.resolve();
    }
    return this.enqueue(() => this.startInternal(options));
  }

  private async startInternal(options: AsrStartOptions): Promise<void> {
    if (
      this.proc &&
      this.proc.exitCode === null &&
      this.baseUrl &&
      this.status.state === 'ready' &&
      this.lastStartOptions &&
      this.lastStartOptions.gpuDeviceId === options.gpuDeviceId &&
      (this.lastStartOptions.customBinaryPath ?? '') === (options.customBinaryPath ?? '') &&
      Boolean(this.lastStartOptions.verbatim) === Boolean(options.verbatim)
    ) {
      return;
    }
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

    const cacheKey = options.customBinaryPath?.trim() || '__default__';
    const devices =
      this.cachedDevicesKey === cacheKey && this.status.availableDevices.length > 0
        ? this.status.availableDevices
        : await this.listDevices(options.customBinaryPath);
    if (devices.length > 0) {
      this.cachedDevicesKey = cacheKey;
    }
    const chosen = pickBestGpuDevice(devices, options.gpuDeviceId);
    const { cliArgs: gpuCliArgs, useGpuEnv } = resolveCrispGpuCliArgs(chosen);

    this.updateStatus({
      ...presence,
      state: 'starting',
      activeDeviceId: chosen?.id ?? 'auto',
      activeDeviceName: chosen ? `${chosen.description} (CrispASR)` : 'Auto (CrispASR)',
      errorMessage: undefined,
    });

    const port = await findFreePort('127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;
    const args = [
      '--server', '--host', '127.0.0.1', '--port', String(port),
      '-m', modelPath, '--transcript-mode', options.verbatim ? 'verbatim' : 'clean', '-nt',
      ...gpuCliArgs,
    ];

    this.isStopping = false;
    let stderrTail = '';
    const procEnv = withGpuRuntimeEnv(
      binPath,
      useGpuEnv ? { ...process.env, ...CRISPASR_COHERE_V2_GPU_ENV } : process.env
    );
    const proc = spawn(binPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: procEnv,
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
      const friendlyName = chosen
        ? `${chosen.description} (${device || chosen.id})`
        : device
          ? `${device} (CrispASR)`
          : 'Auto (CrispASR)';
      this.updateStatus({
        state: 'ready',
        activeDeviceId: chosen?.id ?? device?.toLowerCase() ?? 'auto',
        activeDeviceName: friendlyName,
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

      await new Promise((r) => setTimeout(r, 50));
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
    if (this.status.state !== 'ready' || !this.baseUrl) {
      if (this.lastStartOptions) {
        await this.startInternal({ ...this.lastStartOptions, verbatim });
      }
    } else if (this.lastStartOptions && verbatim !== Boolean(this.lastStartOptions.verbatim)) {
      await this.startInternal({ ...this.lastStartOptions, verbatim });
    }

    if (this.status.state !== 'ready' || !this.baseUrl) {
      throw new Error(`CrispAsrBackend is not ready (state=${this.status.state})`);
    }

    const t0 = performance.now();
    const { hasSpeech, chunks } = preprocessWavForAsr(req.wavBuffer, {
      micProfile: req.micProfile ?? 'quiet',
      maxChunkSec: DEFAULT_MAX_CHUNK_SEC,
      minChunkSec: DEFAULT_MIN_CHUNK_SEC,
    });
    if (!hasSpeech || chunks.length === 0) {
      return {
        rawText: '',
        asrLatencyMs: Math.round(performance.now() - t0),
      };
    }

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
