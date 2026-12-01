export const STREAM_HIDDEN_FALLBACK_FLUSH_MS = 250;

export interface StreamFrameSchedulerPorts {
  readonly isBackgrounded: () => boolean;
  readonly requestAnimationFrame: ((callback: () => void) => number) | null;
  readonly cancelAnimationFrame: ((id: number) => void) | null;
  readonly setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  readonly hiddenFallbackMs?: number;
}

export interface StreamFrameScheduler {
  schedule(callback: () => void): number;
  cancel(id: number): void;
  cancelAll(): void;
  getPendingCount(): number;
}

interface PendingHandle {
  frameId: number | null;
  timerId: ReturnType<typeof setTimeout>;
}

/**
 * Coordinates stream frame commits on the display's `requestAnimationFrame` cadence when
 * visible (naturally adapting to 60Hz/120Hz panels) and falls back to a 250ms timer when
 * the page is hidden or dormant so the store continues advancing without wasting wakeups.
 */
export function createStreamFrameScheduler(ports: StreamFrameSchedulerPorts): StreamFrameScheduler {
  const hiddenFallbackMs = ports.hiddenFallbackMs ?? STREAM_HIDDEN_FALLBACK_FLUSH_MS;
  const pending = new Map<number, PendingHandle>();
  let nextId = 1;

  const clearHandle = (handle: PendingHandle) => {
    if (handle.frameId !== null) {
      ports.cancelAnimationFrame?.(handle.frameId);
    }
    ports.clearTimeout(handle.timerId);
  };

  return {
    schedule(callback) {
      const id = nextId;
      nextId += 1;

      const run = () => {
        const handle = pending.get(id);
        if (!handle) {
          return;
        }
        pending.delete(id);
        clearHandle(handle);
        callback();
      };

      const backgrounded = ports.isBackgrounded();
      const timerId = ports.setTimeout(run, hiddenFallbackMs);
      const frameId =
        !backgrounded && ports.requestAnimationFrame ? ports.requestAnimationFrame(run) : null;
      pending.set(id, { frameId, timerId });
      return id;
    },

    cancel(id) {
      const handle = pending.get(id);
      if (!handle) {
        return;
      }
      pending.delete(id);
      clearHandle(handle);
    },

    cancelAll() {
      for (const handle of pending.values()) {
        clearHandle(handle);
      }
      pending.clear();
    },

    getPendingCount() {
      return pending.size;
    },
  };
}
