import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { HexCleanupStyle, HexCleanupWorkerState } from '../../shared/types';

export interface HexCleanupRequest {
  text: string;
  asrFamily: 'qwen3';
  style: HexCleanupStyle;
  language: string;
  protectedTerms: string[];
  verbatim: boolean;
}

interface Request {
  id: number;
  input: HexCleanupRequest;
  deadline: number;
  resolve: (text: string) => void;
  timer: NodeJS.Timeout;
}

interface Worker {
  child: ChildProcessWithoutNullStreams;
  ready: boolean;
  startupTimer: NodeJS.Timeout;
  started: Promise<boolean>;
  settleStart: (ready: boolean) => void;
  closed: Promise<void>;
}

export function isHexCleanupEnglish(language: string): boolean {
  const trimmed = language.trim();
  return /^english$/i.test(trimmed) || /^en(?:[-_]|$)/i.test(trimmed);
}

export function normalizeHexCleanupLanguage(language: string): string {
  const trimmed = language.trim();
  if (/^english$/i.test(trimmed)) return 'en';
  return trimmed;
}

export function hexCleanupDeadlineMs(text: string): number {
  // Hex v3.7.0 estimates 140 words per overlapping ONNX window, line by line.
  const windows = text.split('\n').reduce((total, line) => {
    const words = line.match(/\S+/gu)?.length ?? 0;
    return total + Math.ceil(words / 140);
  }, 0);
  return Math.min(1000, 350 + Math.max(0, windows - 1) * 250);
}

export class HexCleanupRunner {
  private worker?: Worker;
  private stopping?: Promise<void>;
  private state: HexCleanupWorkerState = 'idle';
  private retryAfter = 0;
  private stopGeneration = 0;
  private failures = 0;
  private nextId = 1;
  private active?: Request;
  private queue: Request[] = [];

  private readonly resolveCommand: () => { file: string; args: string[] } | null;
  private readonly onStatusChange: () => void;

  constructor(
    resolveCommand: () => { file: string; args: string[] } | null,
    onStatusChange: () => void = () => {},
  ) {
    this.resolveCommand = resolveCommand;
    this.onStatusChange = onStatusChange;
  }

  getStatus(): HexCleanupWorkerState {
    return this.state;
  }

  startIfReady(): Promise<boolean> {
    if (this.worker) return this.worker.started;
    if (Date.now() < this.retryAfter) return Promise.resolve(false);
    if (this.stopping) {
      const generation = this.stopGeneration;
      return this.stopping.then(() => generation === this.stopGeneration && this.startIfReady());
    }
    const command = this.resolveCommand();
    if (!command) return Promise.resolve(false);

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command.file, command.args, { windowsHide: true });
    } catch {
      this.backOff();
      return Promise.resolve(false);
    }

    let settleStart!: Worker['settleStart'];
    const started = new Promise<boolean>((resolve) => { settleStart = resolve; });
    const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()); });
    const worker: Worker = {
      child, ready: false, started, settleStart, closed,
      startupTimer: setTimeout(() => this.fail(worker), 10_000),
    };
    this.worker = worker;
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => this.receive(worker, line));
    lines.on('error', () => this.fail(worker));
    child.stdout.on('error', () => this.fail(worker));
    child.stdin.on('error', () => this.fail(worker));
    child.on('error', () => this.fail(worker));
    child.once('exit', () => this.fail(worker));
    child.once('close', () => this.fail(worker));
    this.setState('starting');
    return started;
  }

  cleanup(input: HexCleanupRequest): Promise<string> {
    if (input.verbatim || !isHexCleanupEnglish(input.language) || !input.text.trim()) {
      return Promise.resolve(input.text);
    }
    const worker = this.worker;
    if (!worker?.ready) {
      void this.startIfReady();
      return Promise.resolve(input.text);
    }

    const budget = hexCleanupDeadlineMs(input.text);
    return new Promise((resolve) => {
      const request: Request = {
        id: this.nextId++, input, resolve, deadline: performance.now() + budget,
        timer: setTimeout(() => {
          if (this.active === request) {
            this.fail(worker);
          } else {
            this.queue = this.queue.filter((queued) => queued !== request);
            resolve(input.text);
          }
        }, budget),
      };
      this.queue.push(request);
      this.sendNext(worker);
    });
  }

  stop(): Promise<void> {
    this.stopGeneration++;
    this.retryAfter = 0;
    this.failures = 0;
    const worker = this.worker;
    if (worker) {
      this.detach(worker);
      this.waitForClose(worker, true);
    }
    this.setState('idle');
    return this.stopping ?? Promise.resolve();
  }

  private sendNext(worker: Worker): void {
    if (this.worker !== worker || this.active) return;
    while (this.queue.length > 0) {
      const request = this.queue.shift()!;
      if (performance.now() >= request.deadline) {
        clearTimeout(request.timer);
        request.resolve(request.input.text);
        continue;
      }
      this.active = request;
      worker.child.stdin.write(
        JSON.stringify({
          cmd: 'cleanup',
          id: request.id,
          ...request.input,
          language: normalizeHexCleanupLanguage(request.input.language),
        }) + '\n',
        (error) => { if (error) this.fail(worker); });
      return;
    }
  }

  private receive(worker: Worker, line: string): void {
    if (this.worker !== worker) return;
    let reply: {
      type?: string;
      version?: string;
      loadMs?: number;
      id?: number;
      ok?: boolean;
      text?: string;
      skippedReason?: string | null;
    } | null;
    try {
      reply = JSON.parse(line);
    } catch {
      this.fail(worker);
      return;
    }
    if (!worker.ready && reply?.type === 'ready' &&
        typeof reply.version === 'string' && typeof reply.loadMs === 'number') {
      worker.ready = true;
      clearTimeout(worker.startupTimer);
      worker.settleStart(true);
      this.setState('ready');
      return;
    }
    const request = this.active;
    if (!request || performance.now() >= request.deadline || reply?.id !== request.id || typeof reply.ok !== 'boolean') {
      this.fail(worker);
      return;
    }
    this.failures = 0;
    this.active = undefined;
    clearTimeout(request.timer);
    request.resolve(reply.ok && !reply.skippedReason && typeof reply.text === 'string' && reply.text.trim()
      ? reply.text : request.input.text);
    this.sendNext(worker);
  }

  private detach(worker: Worker): void {
    this.worker = undefined;
    clearTimeout(worker.startupTimer);
    worker.settleStart(false);
    const requests = this.active ? [this.active, ...this.queue] : this.queue;
    this.active = undefined;
    this.queue = [];
    for (const request of requests) {
      clearTimeout(request.timer);
      request.resolve(request.input.text);
    }
  }

  private waitForClose(worker: Worker, graceful: boolean): void {
    if (graceful) {
      worker.child.stdin.end('{"cmd":"shutdown"}\n');
    } else {
      worker.child.kill();
    }
    const killTimer = setTimeout(() => worker.child.kill(), 500);
    this.stopping = worker.closed.finally(() => {
      clearTimeout(killTimer);
      this.stopping = undefined;
    });
  }

  private fail(worker: Worker): void {
    if (this.worker !== worker) return;
    this.detach(worker);
    this.waitForClose(worker, false);
    this.backOff();
  }

  private backOff(): void {
    this.retryAfter = Date.now() + Math.min(5000, 250 * 2 ** this.failures++);
    this.setState('unhealthy');
  }

  private setState(state: HexCleanupWorkerState): void {
    if (this.state === state) return;
    this.state = state;
    this.onStatusChange();
  }
}
