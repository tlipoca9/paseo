import {
  createSingleflightGroup,
  evaluateSwrFreshness as evaluateCacheSwrFreshness,
  type SingleflightGroup,
  type SwrFreshness,
} from "./cache/swr-cache.js";

export { createSingleflightGroup, type SingleflightGroup, type SwrFreshness };
export {
  createFileWorkspaceGitSnapshotStore,
  type FileWorkspaceGitSnapshotStoreOptions,
  type PersistedWorkspaceGitSnapshotRecord,
  type WorkspaceGitSnapshotStore,
} from "./workspace-git-policy.js";

export interface SwrFreshnessInput {
  savedAtMs: number;
  nowMs: number;
  freshWindowMs: number;
  maxStaleMs: number;
}

export function evaluateSwrFreshness(input: SwrFreshnessInput): SwrFreshness {
  return evaluateCacheSwrFreshness({ ...input, inclusiveBoundary: true });
}

export type ConcurrencyLane = "high" | "low";

export interface PriorityConcurrencyLimiter {
  readonly activeCount: number;
  readonly pendingCount: number;
  run<T>(lane: ConcurrencyLane, key: string, task: () => Promise<T> | T): Promise<T>;
  promote(key: string): void;
  clearQueue(): void;
}

export interface PriorityConcurrencyLimiterOptions {
  maxLowConcurrency?: number;
}

interface QueuedLimiterTask {
  key: string;
  start(isLow: boolean): void;
  rejectCleared(error: Error): void;
}

export function createPriorityConcurrencyLimiter(
  concurrency: number,
  options?: PriorityConcurrencyLimiterOptions,
): PriorityConcurrencyLimiter {
  const limit = Math.max(1, Math.floor(concurrency));
  const maxLow =
    options?.maxLowConcurrency === undefined
      ? limit
      : Math.min(limit, Math.max(1, Math.floor(options.maxLowConcurrency)));
  let active = 0;
  let activeLow = 0;
  const highQueue: QueuedLimiterTask[] = [];
  const lowQueue: QueuedLimiterTask[] = [];

  const startEntry = (entry: QueuedLimiterTask, isLow: boolean): void => {
    active += 1;
    if (isLow) activeLow += 1;
    entry.start(isLow);
  };

  const finish = (isLow: boolean): void => {
    active -= 1;
    if (isLow) activeLow -= 1;
    while (active < limit) {
      const highEntry = highQueue.shift();
      if (highEntry) {
        startEntry(highEntry, false);
        continue;
      }
      if (activeLow >= maxLow) return;
      const lowEntry = lowQueue.shift();
      if (!lowEntry) return;
      startEntry(lowEntry, true);
    }
  };

  return {
    get activeCount() {
      return active;
    },
    get pendingCount() {
      return highQueue.length + lowQueue.length;
    },
    run<T>(lane: ConcurrencyLane, key: string, task: () => Promise<T> | T): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const entry: QueuedLimiterTask = {
          key,
          start(isLow: boolean) {
            try {
              Promise.resolve(task()).then(resolve, reject).finally(() => finish(isLow));
            } catch (error) {
              reject(error);
              finish(isLow);
            }
          },
          rejectCleared: reject,
        };
        if (lane === "high") {
          if (active < limit) startEntry(entry, false);
          else highQueue.push(entry);
        } else if (active < limit && activeLow < maxLow) {
          startEntry(entry, true);
        } else {
          lowQueue.push(entry);
        }
      });
    },
    promote(key: string): void {
      let promoted = false;
      for (let i = 0; i < lowQueue.length; i += 1) {
        const entry = lowQueue[i];
        if (entry && entry.key === key) {
          lowQueue.splice(i, 1);
          highQueue.push(entry);
          promoted = true;
          i -= 1;
        }
      }
      if (promoted) {
        while (active < limit && highQueue.length > 0) {
          startEntry(highQueue.shift()!, false);
        }
      }
    },
    clearQueue(): void {
      const error = new Error("The queue was cleared");
      error.name = "AbortError";
      const pending = [...highQueue, ...lowQueue];
      highQueue.length = 0;
      lowQueue.length = 0;
      for (const entry of pending) entry.rejectCleared(error);
    },
  };
}
