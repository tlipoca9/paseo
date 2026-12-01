import { readFile, stat } from "node:fs/promises";
import type pino from "pino";
import { writeFileAtomic } from "./atomic-file.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

const SNAPSHOT_FILE_VERSION = 1;
const DEFAULT_MAX_PERSISTED_SNAPSHOTS = 2_000;

export type SwrFreshness = "fresh" | "stale" | "expired";

export interface SwrFreshnessInput {
  savedAtMs: number;
  nowMs: number;
  freshWindowMs: number;
  maxStaleMs: number;
}

export function evaluateSwrFreshness(input: SwrFreshnessInput): SwrFreshness {
  const ageMs = Math.max(0, input.nowMs - input.savedAtMs);
  if (ageMs <= input.freshWindowMs) {
    return "fresh";
  }
  if (ageMs <= input.maxStaleMs) {
    return "stale";
  }
  return "expired";
}

export interface SingleflightGroup<K, V> {
  run(key: K, task: () => Promise<V>): Promise<V>;
  has(key: K): boolean;
  inFlightCount(): number;
}

export function createSingleflightGroup<K, V>(): SingleflightGroup<K, V> {
  const inFlight = new Map<K, Promise<V>>();

  function run(key: K, task: () => Promise<V>): Promise<V> {
    const existing = inFlight.get(key);
    if (existing) {
      return existing;
    }
    const promise = task().finally(() => {
      if (inFlight.get(key) === promise) {
        inFlight.delete(key);
      }
    });
    inFlight.set(key, promise);
    return promise;
  }

  function has(key: K): boolean {
    return inFlight.has(key);
  }

  function inFlightCount(): number {
    return inFlight.size;
  }

  return { run, has, inFlightCount };
}

export type ConcurrencyLane = "high" | "low";

export interface PriorityConcurrencyLimiter {
  readonly activeCount: number;
  readonly pendingCount: number;
  run<T>(lane: ConcurrencyLane, key: string, task: () => Promise<T> | T): Promise<T>;
  promote(key: string): void;
  clearQueue(): void;
}

interface QueuedLimiterTask {
  key: string;
  start(isLow: boolean): void;
  rejectCleared(error: Error): void;
}

function createQueueClearedAbortError(): Error {
  const error = new Error("The queue was cleared");
  error.name = "AbortError";
  return error;
}

export interface PriorityConcurrencyLimiterOptions {
  maxLowConcurrency?: number;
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

  function startEntry(entry: QueuedLimiterTask, isLow: boolean): void {
    active += 1;
    if (isLow) {
      activeLow += 1;
    }
    entry.start(isLow);
  }

  function drain(): void {
    while (active < limit) {
      const highEntry = highQueue.shift();
      if (highEntry) {
        startEntry(highEntry, false);
        continue;
      }
      if (activeLow >= maxLow) {
        return;
      }
      const lowEntry = lowQueue.shift();
      if (!lowEntry) {
        return;
      }
      startEntry(lowEntry, true);
    }
  }

  function run<T>(lane: ConcurrencyLane, key: string, task: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: QueuedLimiterTask = {
        key,
        start(isLow: boolean) {
          let result: Promise<T> | T;
          try {
            result = task();
          } catch (error) {
            active -= 1;
            if (isLow) {
              activeLow -= 1;
            }
            reject(error);
            drain();
            return;
          }
          Promise.resolve(result)
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              if (isLow) {
                activeLow -= 1;
              }
              drain();
            });
        },
        rejectCleared(error: Error) {
          reject(error);
        },
      };

      if (lane === "high") {
        if (active < limit) {
          startEntry(entry, false);
          return;
        }
        highQueue.push(entry);
        return;
      }

      if (active < limit && activeLow < maxLow) {
        startEntry(entry, true);
        return;
      }
      lowQueue.push(entry);
    });
  }

  function promote(key: string): void {
    let promoted = false;
    for (let index = 0; index < lowQueue.length; index += 1) {
      const entry = lowQueue[index];
      if (entry && entry.key === key) {
        lowQueue.splice(index, 1);
        highQueue.push(entry);
        promoted = true;
        index -= 1;
      }
    }
    if (promoted) {
      drain();
    }
  }

  function clearQueue(): void {
    const error = createQueueClearedAbortError();
    const pending = [...highQueue, ...lowQueue];
    highQueue.length = 0;
    lowQueue.length = 0;
    for (const entry of pending) {
      entry.rejectCleared(error);
    }
  }

  return {
    get activeCount(): number {
      return active;
    },
    get pendingCount(): number {
      return highQueue.length + lowQueue.length;
    },
    run,
    promote,
    clearQueue,
  };
}

export interface PersistedWorkspaceGitSnapshotRecord {
  cwd: string;
  snapshot: WorkspaceGitRuntimeSnapshot;
  savedAtMs: number;
}

export interface WorkspaceGitSnapshotStore {
  load(): Promise<PersistedWorkspaceGitSnapshotRecord[]>;
  save(records: readonly PersistedWorkspaceGitSnapshotRecord[]): Promise<void>;
}

export interface FileWorkspaceGitSnapshotStoreOptions {
  filePath: string;
  requireParentDir?: string;
  maxEntries?: number;
  logger?: Pick<pino.Logger, "warn" | "debug">;
}

interface PersistedSnapshotEnvelope {
  version: number;
  snapshots: PersistedWorkspaceGitSnapshotRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPersistedSnapshotRecord(value: unknown): value is PersistedWorkspaceGitSnapshotRecord {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.cwd !== "string" || typeof value.savedAtMs !== "number") {
    return false;
  }
  if (!isRecord(value.snapshot)) {
    return false;
  }
  return (
    typeof value.snapshot.cwd === "string" &&
    isRecord(value.snapshot.git) &&
    typeof value.snapshot.git.isGit === "boolean" &&
    isRecord(value.snapshot.forge)
  );
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    const stats = await stat(directory);
    return stats.isDirectory();
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    return false;
  }
}

export function createFileWorkspaceGitSnapshotStore(
  options: FileWorkspaceGitSnapshotStoreOptions,
): WorkspaceGitSnapshotStore {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_PERSISTED_SNAPSHOTS;

  async function load(): Promise<PersistedWorkspaceGitSnapshotRecord[]> {
    let raw: string;
    try {
      raw = await readFile(options.filePath, "utf8");
    } catch (error) {
      if (!isMissingFileError(error)) {
        options.logger?.debug(
          { err: error, filePath: options.filePath },
          "Unable to read persisted workspace git snapshots",
        );
      }
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      options.logger?.warn(
        { err: error, filePath: options.filePath },
        "Ignoring corrupt persisted workspace git snapshots file",
      );
      return [];
    }

    if (
      !isRecord(parsed) ||
      parsed.version !== SNAPSHOT_FILE_VERSION ||
      !Array.isArray(parsed.snapshots)
    ) {
      return [];
    }

    const valid: PersistedWorkspaceGitSnapshotRecord[] = [];
    for (const entry of parsed.snapshots) {
      if (isPersistedSnapshotRecord(entry)) {
        valid.push(entry);
      }
    }
    return valid.slice(0, maxEntries);
  }

  async function save(records: readonly PersistedWorkspaceGitSnapshotRecord[]): Promise<void> {
    if (options.requireParentDir) {
      const exists = await directoryExists(options.requireParentDir);
      if (!exists) {
        return;
      }
    }

    const sorted = [...records]
      .sort((left, right) => right.savedAtMs - left.savedAtMs)
      .slice(0, maxEntries);
    const payload: PersistedSnapshotEnvelope = {
      version: SNAPSHOT_FILE_VERSION,
      snapshots: sorted,
    };
    const serialized = JSON.stringify(payload);
    await writeFileAtomic(options.filePath, serialized);
  }

  return { load, save };
}
