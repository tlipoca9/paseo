import { readFile } from "node:fs/promises";
import { z, ZodError } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";
import type { PluginRuntimeIsolation } from "./manifest.js";

export const PLUGIN_CIRCUIT_BREAKER_WINDOW_MS = 10 * 60 * 1000;
export const PLUGIN_CIRCUIT_BREAKER_THRESHOLD = 3;

const CIRCUIT_BREAKER_FORMAT_VERSION = 1;

export type ExecutionTier = PluginRuntimeIsolation;

export type ExecutionTierReason = "default" | "manifest" | "native_addon" | "circuit_breaker";

export interface ExecutionTierInput {
  manifestIsolation: PluginRuntimeIsolation;
  hasNativeAddon: boolean;
  circuitBreakerDowngraded: boolean;
}

export interface ExecutionTierDecision {
  tier: ExecutionTier;
  reason: ExecutionTierReason;
}

export type CrashAttribution =
  | { kind: "blamed"; pluginId: string }
  | { kind: "ambiguous"; suspects: string[] }
  | { kind: "unattributed"; suspects: [] };

const PluginCircuitBreakerRecordSchema = z
  .object({
    crashTimestamps: z.array(z.number().int().nonnegative()),
    downgradedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

const CircuitBreakerStateSchema = z
  .object({
    formatVersion: z.literal(CIRCUIT_BREAKER_FORMAT_VERSION),
    plugins: z.record(z.string(), PluginCircuitBreakerRecordSchema),
  })
  .strict();

export type PluginCircuitBreakerRecord = z.infer<typeof PluginCircuitBreakerRecordSchema>;
export type CircuitBreakerState = z.infer<typeof CircuitBreakerStateSchema>;

export interface RecordPluginCrashInput {
  state: CircuitBreakerState;
  pluginId: string;
  nowMs: number;
  windowMs?: number;
  threshold?: number;
}

export interface RecordPluginCrashResult {
  nextState: CircuitBreakerState;
  crashCount: number;
  downgraded: boolean;
  newlyDowngraded: boolean;
}

export interface CircuitBreakerStoreOptions {
  filePath?: string;
  clock?: () => number;
  windowMs?: number;
  threshold?: number;
  onCorruptFile?: (error: unknown) => void;
}

export function resolveExecutionTier(input: ExecutionTierInput): ExecutionTierDecision {
  if (input.manifestIsolation === "process") {
    return { tier: "process", reason: "manifest" };
  }
  if (input.hasNativeAddon) {
    return { tier: "process", reason: "native_addon" };
  }
  if (input.circuitBreakerDowngraded) {
    return { tier: "process", reason: "circuit_breaker" };
  }
  return { tier: "shared", reason: "default" };
}

export function attributeSharedHostCrash(inFlightPluginIds: readonly string[]): CrashAttribution {
  const unique = [...new Set(inFlightPluginIds)].sort();
  if (unique.length === 1) {
    return { kind: "blamed", pluginId: unique[0]! };
  }
  if (unique.length > 1) {
    return { kind: "ambiguous", suspects: unique };
  }
  return { kind: "unattributed", suspects: [] };
}

export function createEmptyCircuitBreakerState(): CircuitBreakerState {
  return {
    formatVersion: CIRCUIT_BREAKER_FORMAT_VERSION,
    plugins: {},
  };
}

export function isPluginDowngraded(state: CircuitBreakerState, pluginId: string): boolean {
  const record = state.plugins[pluginId];
  return record !== undefined && record.downgradedAt !== null;
}

export function recordPluginCrash(input: RecordPluginCrashInput): RecordPluginCrashResult {
  const windowMs = input.windowMs ?? PLUGIN_CIRCUIT_BREAKER_WINDOW_MS;
  const threshold = input.threshold ?? PLUGIN_CIRCUIT_BREAKER_THRESHOLD;
  const cutoff = input.nowMs - windowMs;
  const previous = input.state.plugins[input.pluginId];
  const recent = (previous?.crashTimestamps ?? []).filter((timestamp) => timestamp >= cutoff);
  recent.push(input.nowMs);

  const wasDowngraded = previous !== undefined && previous.downgradedAt !== null;
  let downgradedAt: number | null = null;
  if (wasDowngraded) {
    downgradedAt = previous.downgradedAt;
  } else if (recent.length >= threshold) {
    downgradedAt = input.nowMs;
  }

  const nextState: CircuitBreakerState = {
    formatVersion: CIRCUIT_BREAKER_FORMAT_VERSION,
    plugins: {
      ...input.state.plugins,
      [input.pluginId]: {
        crashTimestamps: recent,
        downgradedAt,
      },
    },
  };

  return {
    nextState,
    crashCount: recent.length,
    downgraded: downgradedAt !== null,
    newlyDowngraded: !wasDowngraded && downgradedAt !== null,
  };
}

export function clearPluginCircuitBreaker(
  state: CircuitBreakerState,
  pluginId: string,
): CircuitBreakerState {
  if (!Object.hasOwn(state.plugins, pluginId)) return state;
  const nextPlugins: Record<string, PluginCircuitBreakerRecord> = { ...state.plugins };
  delete nextPlugins[pluginId];
  return {
    formatVersion: CIRCUIT_BREAKER_FORMAT_VERSION,
    plugins: nextPlugins,
  };
}

function getErrnoCode(error: unknown): string | null {
  if (!(error instanceof Error) || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

async function loadCircuitBreakerState(
  filePath: string,
  onCorruptFile?: (error: unknown) => void,
): Promise<CircuitBreakerState> {
  try {
    const raw = await readFile(filePath, "utf8");
    return CircuitBreakerStateSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      return createEmptyCircuitBreakerState();
    }
    if (error instanceof SyntaxError || error instanceof ZodError) {
      onCorruptFile?.(error);
      return createEmptyCircuitBreakerState();
    }
    throw error;
  }
}

export class CircuitBreakerStore {
  private readonly filePath: string | null;
  private readonly clock: () => number;
  private readonly windowMs: number;
  private readonly threshold: number;
  private readonly onCorruptFile?: (error: unknown) => void;
  private state: CircuitBreakerState = createEmptyCircuitBreakerState();
  private loadPromise: Promise<void> | null = null;
  private loaded = false;
  private dirty = false;
  private readonly clearedBeforeLoad = new Set<string>();
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: CircuitBreakerStoreOptions = {}) {
    this.filePath = options.filePath ?? null;
    this.clock = options.clock ?? Date.now;
    this.windowMs = options.windowMs ?? PLUGIN_CIRCUIT_BREAKER_WINDOW_MS;
    this.threshold = options.threshold ?? PLUGIN_CIRCUIT_BREAKER_THRESHOLD;
    this.onCorruptFile = options.onCorruptFile;
    if (!this.filePath) {
      this.loaded = true;
    }
  }

  ensureLoaded(): Promise<void> {
    if (this.loaded || !this.filePath) return Promise.resolve();
    if (!this.loadPromise) {
      const targetPath = this.filePath;
      this.loadPromise = loadCircuitBreakerState(targetPath, this.onCorruptFile).then(
        (diskState) => {
          const mergedPlugins: Record<string, PluginCircuitBreakerRecord> = {
            ...diskState.plugins,
          };
          let clearedFromDisk = false;
          for (const pluginId of this.clearedBeforeLoad) {
            if (Object.hasOwn(mergedPlugins, pluginId)) {
              delete mergedPlugins[pluginId];
              clearedFromDisk = true;
            }
          }
          this.clearedBeforeLoad.clear();
          if (this.dirty) {
            Object.assign(mergedPlugins, this.state.plugins);
          }
          this.state = {
            formatVersion: CIRCUIT_BREAKER_FORMAT_VERSION,
            plugins: mergedPlugins,
          };
          this.loaded = true;
          if (clearedFromDisk) {
            this.dirty = true;
            this.persist();
          }
          return undefined;
        },
      );
    }
    return this.loadPromise;
  }

  flush(): Promise<void> {
    return this.persistQueue;
  }

  isDowngraded(pluginId: string): boolean {
    return isPluginDowngraded(this.state, pluginId);
  }

  recordCrash(pluginId: string): Omit<RecordPluginCrashResult, "nextState"> {
    this.clearedBeforeLoad.delete(pluginId);
    const recorded = recordPluginCrash({
      state: this.state,
      pluginId,
      nowMs: this.clock(),
      windowMs: this.windowMs,
      threshold: this.threshold,
    });
    this.state = recorded.nextState;
    this.dirty = true;
    this.persist();
    return {
      crashCount: recorded.crashCount,
      downgraded: recorded.downgraded,
      newlyDowngraded: recorded.newlyDowngraded,
    };
  }

  clear(pluginId: string): boolean {
    if (!this.loaded) {
      this.clearedBeforeLoad.add(pluginId);
    }
    const nextState = clearPluginCircuitBreaker(this.state, pluginId);
    if (nextState === this.state) return false;
    this.state = nextState;
    this.dirty = true;
    this.persist();
    return true;
  }

  getRecord(pluginId: string): PluginCircuitBreakerRecord | null {
    const record = this.state.plugins[pluginId];
    if (!record) return null;
    return {
      crashTimestamps: [...record.crashTimestamps],
      downgradedAt: record.downgradedAt,
    };
  }

  private persist(): void {
    const targetPath = this.filePath;
    if (!targetPath) return;
    const payload = `${JSON.stringify(this.state, null, 2)}\n`;
    this.persistQueue = this.persistQueue
      .catch(() => undefined)
      .then(() => writePrivateFileAtomic(targetPath, payload));
  }
}
