import { readFile } from "node:fs/promises";
import type { Logger } from "pino";
import type { z } from "zod";
import { writeFileAtomic } from "../atomic-file.js";

export type SwrFreshness = "fresh" | "stale" | "expired";

export interface SwrFreshnessInput {
  savedAtMs: number;
  nowMs: number;
  freshWindowMs: number;
  maxStaleMs: number;
  /** Default false (`<` matches catalog-cache); true (`<=` matches git-swr). */
  inclusiveBoundary?: boolean;
}

export function evaluateSwrFreshness(input: SwrFreshnessInput): SwrFreshness {
  if (
    !Number.isFinite(input.savedAtMs) ||
    input.savedAtMs < 0 ||
    !Number.isFinite(input.nowMs) ||
    input.nowMs < 0
  ) {
    return "expired";
  }
  const ageMs = Math.max(0, input.nowMs - input.savedAtMs);
  const freshWindowMs = Number.isNaN(input.freshWindowMs) ? -1 : input.freshWindowMs;
  const maxStaleMs = Number.isNaN(input.maxStaleMs) ? -1 : input.maxStaleMs;
  const inclusive = input.inclusiveBoundary === true;
  if (inclusive ? ageMs <= freshWindowMs : ageMs < freshWindowMs) {
    return "fresh";
  }
  if (inclusive ? ageMs <= maxStaleMs : ageMs < maxStaleMs) {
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
    let raw: Promise<V>;
    try {
      raw = Promise.resolve(task());
    } catch (error) {
      return Promise.reject(error);
    }
    const promise = raw.finally(() => {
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

export interface ExponentialBackoffInput {
  failures: number;
  baseMs: number;
  maxMs: number;
}

export function computeExponentialBackoffMs(input: ExponentialBackoffInput): number {
  if (!Number.isFinite(input.failures) || input.failures <= 0) {
    return 0;
  }
  const baseMs = Number.isFinite(input.baseMs) && input.baseMs > 0 ? input.baseMs : 0;
  const maxMs = Number.isFinite(input.maxMs) && input.maxMs > 0 ? input.maxMs : 0;
  if (baseMs === 0 || maxMs === 0) {
    return 0;
  }
  const exponent = Math.min(Math.floor(input.failures) - 1, 30);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export interface PersistedJsonStore<T> {
  /**
   * One-time startup disk load; invokes `mergeLoaded(snapshot)` synchronously inside
   * the store's hydration barrier BEFORE any queued save/scheduleSave executes.
   */
  hydrate(mergeLoaded: (snapshot: T | null) => void): Promise<void>;
  /** Enqueues an immediate atomic write strictly AFTER hydration settles. */
  save(readSnapshot: () => T): Promise<void>;
  /** Debounces a write; coalesces repeats and never writes before hydration settles. */
  scheduleSave(readSnapshot: () => T, debounceMs?: number): void;
  /** Waits for hydration + any pending debounced or in-flight write to settle. */
  flush(): Promise<void>;
  /** Cancels pending debounce timers, awaits in-flight tail, ignores post-dispose writes. */
  dispose(): Promise<void>;
}

export interface PersistedJsonStoreOptions<T> {
  filePath: string;
  schema: z.ZodType<T>;
  mode?: number;
  logger: Pick<Logger, "warn" | "debug">;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

export function createPersistedJsonStore<T>(
  options: PersistedJsonStoreOptions<T>,
): PersistedJsonStore<T> {
  const { filePath, schema, logger } = options;
  const mode = options.mode ?? 0o600;

  let hydrationPromise: Promise<void> | null = null;
  let hydrationBarrier: Promise<void> | null = null;
  let writeTail: Promise<void> = Promise.resolve();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingScheduledRead: (() => T) | null = null;
  let disposed = false;

  async function loadFromDisk(): Promise<T | null> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (!isMissingFileError(error)) {
        logger.warn({ err: error, filePath }, "Failed to read persisted JSON cache; starting empty");
      }
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      logger.warn({ err: error, filePath }, "Failed to parse persisted JSON cache; starting empty");
      return null;
    }

    const parsed = schema.safeParse(parsedJson);
    if (!parsed.success) {
      logger.warn(
        { filePath, issues: parsed.error.issues.length },
        "Ignoring invalid persisted JSON cache",
      );
      return null;
    }
    return parsed.data;
  }

  function hydrate(mergeLoaded: (snapshot: T | null) => void): Promise<void> {
    if (hydrationPromise) {
      return hydrationPromise;
    }
    if (disposed) {
      return Promise.resolve();
    }
    const load = (async () => {
      const loaded = await loadFromDisk();
      mergeLoaded(loaded);
    })();
    hydrationPromise = load;
    hydrationBarrier = load.then(
      () => undefined,
      () => undefined,
    );
    return load;
  }

  function enqueueWrite(readSnapshot: () => T, swallowError: boolean): Promise<void> {
    const attempt = writeTail.then(async () => {
      if (hydrationBarrier) {
        await hydrationBarrier;
      }
      const snapshot = readSnapshot();
      const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
      await writeFileAtomic(filePath, payload, { mode });
    });

    const settled = attempt.catch((error: unknown) => {
      logger.warn({ err: error, filePath }, "Failed to persist JSON cache");
      if (!swallowError) {
        throw error;
      }
    });

    writeTail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  }

  function save(readSnapshot: () => T): Promise<void> {
    if (disposed) {
      return Promise.resolve();
    }
    return enqueueWrite(readSnapshot, false);
  }

  function scheduleSave(readSnapshot: () => T, debounceMs = 0): void {
    if (disposed) {
      return;
    }
    pendingScheduledRead = readSnapshot;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const delayMs = Math.max(0, Number.isFinite(debounceMs) ? debounceMs : 0);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const reader = pendingScheduledRead;
      pendingScheduledRead = null;
      if (!disposed && reader) {
        void enqueueWrite(reader, true);
      }
    }, delayMs);
    debounceTimer.unref?.();
  }

  async function flush(): Promise<void> {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    let pendingWrite: Promise<void> | null = null;
    if (!disposed && pendingScheduledRead !== null) {
      const reader = pendingScheduledRead;
      pendingScheduledRead = null;
      pendingWrite = enqueueWrite(reader, false);
    }
    if (pendingWrite) {
      await pendingWrite;
    } else if (hydrationBarrier) {
      await hydrationBarrier;
    }
    await writeTail;
  }

  async function dispose(): Promise<void> {
    disposed = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingScheduledRead = null;
    if (hydrationBarrier) {
      await hydrationBarrier;
    }
    await writeTail;
  }

  return {
    hydrate,
    save,
    scheduleSave,
    flush,
    dispose,
  };
}
