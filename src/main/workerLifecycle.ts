export const DEFAULT_WORKER_IDLE_UNLOAD_MS = 90_000;

export interface WorkerIdleControllerOptions {
  /** Delay after dictation finishes before unloading idle AI workers (ms). */
  idleUnloadMs?: number;
  /** Called immediately on dictation start to pre-warm ASR/Hex/Qwen in parallel. */
  prewarm: () => void | Promise<unknown>;
  /** Called once idleUnloadMs elapses with no active dictation to free RAM/VRAM. */
  unload: () => void | Promise<unknown>;
}

/**
 * Coordinates on-demand AI worker lifecycle:
 * - Zero AI worker RAM/VRAM while idle (after `idleUnloadMs` of inactivity).
 * - Immediate parallel pre-warm on hotkey press so boot hides behind speech.
 * - Workers stay 100% hot across back-to-back dictations within `idleUnloadMs`.
 */
export class WorkerIdleController {
  private readonly idleUnloadMs: number;
  private readonly prewarmFn: () => void | Promise<unknown>;
  private readonly unloadFn: () => void | Promise<unknown>;
  private timer: NodeJS.Timeout | null = null;
  private active = false;
  private disposed = false;

  constructor(options: WorkerIdleControllerOptions) {
    this.idleUnloadMs = options.idleUnloadMs ?? DEFAULT_WORKER_IDLE_UNLOAD_MS;
    this.prewarmFn = options.prewarm;
    this.unloadFn = options.unload;
  }

  isActive(): boolean {
    return this.active;
  }

  hasPendingUnload(): boolean {
    return this.timer !== null;
  }

  markActive(): void {
    if (this.disposed) return;
    this.active = true;
    this.clearTimer();
    try {
      const res = this.prewarmFn();
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Pre-warm errors are surfaced through backend status listeners
    }
  }

  markIdle(): void {
    if (this.disposed) return;
    this.active = false;
    this.scheduleUnload();
  }

  scheduleUnload(): void {
    if (this.disposed || this.active || this.idleUnloadMs <= 0) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || this.active) return;
      try {
        const res = this.unloadFn();
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Non-fatal during idle unload
      }
    }, this.idleUnloadMs);
    this.timer.unref?.();
  }

  clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.active = false;
    this.clearTimer();
  }
}
