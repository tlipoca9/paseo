import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { AgentOptionControlSchema } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";

import type {
  AgentDraftControls,
  AgentMode,
  AgentModelDefinition,
  AgentOptionControl,
  AgentSlashCommand,
} from "./agent-sdk-types.js";

const CACHE_VERSION = 1 as const;
const MAX_CACHE_ENTRIES = 64;
const MAX_SWR_CACHE_ENTRIES = 128;

export const DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS = 10 * 60_000;
export const DEFAULT_PROVIDER_CATALOG_COLD_PROBE_TIMEOUT_MS = 2_000;

export type ProviderCatalogSwrFreshness = "fresh" | "stale";

export interface ProviderCatalogSwrKey {
  provider: string;
  cwd: string;
  providerVersion?: string | null;
  configFingerprint?: string | null;
}

export interface PersistedProviderCatalogEntry {
  fetchedAt: string;
  binaryFingerprint?: string;
  catalog: {
    models: AgentModelDefinition[];
    modes: AgentMode[];
    defaultModeId?: string | null;
  };
}

export interface PersistedCommandCatalogEntry {
  fetchedAt: string;
  commands: AgentSlashCommand[];
}

export interface PersistedControlsCatalogEntry {
  fetchedAt: string;
  controls: AgentOptionControl[];
  options: ProviderOptions;
}

export interface SwrCatalogReadResult<T> {
  value: T;
  fetchedAt: string;
  status: "fresh" | "stale" | "probed" | "refreshing";
  revalidating: boolean;
}

export type ProviderCatalogChangeEvent =
  | {
      kind: "commands";
      provider: string;
      key: string;
      commands: AgentSlashCommand[];
      fetchedAt: string;
    }
  | {
      kind: "controls";
      provider: string;
      key: string;
      controls: AgentOptionControl[];
      options: ProviderOptions;
      fetchedAt: string;
    };

export interface ProviderCatalogCacheTuning {
  now?: () => number;
  softTtlMs?: number;
  coldProbeTimeoutMs?: number;
}

export interface SwrCommandsReadOptions {
  forceRefresh?: boolean;
  coldProbeTimeoutMs?: number;
}

export interface SwrControlsReadOptions {
  forceRefresh?: boolean;
  coldProbeTimeoutMs?: number;
  fallbackControls?: AgentOptionControl[];
  fallbackOptions?: ProviderOptions;
}

interface InFlightSwrProbe<T> {
  epoch: number;
  promise: Promise<T>;
  coldTimedOut: boolean;
}

const AgentSelectOptionSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const AgentModelDefinitionSchema = z
  .object({
    provider: z.string(),
    id: z.string(),
    aliases: z.array(z.string()).optional(),
    isSelectable: z.boolean().optional(),
    label: z.string(),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    contextWindowMaxTokens: z.number().optional(),
    thinkingOptions: z.array(AgentSelectOptionSchema).optional(),
    defaultThinkingOptionId: z.string().optional(),
  })
  .passthrough();

const AgentModeSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    description: z.string().optional(),
    icon: z.string().optional(),
    colorTier: z.string().optional(),
    isUnattended: z.boolean().optional(),
  })
  .passthrough();

const AgentSlashCommandSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    argumentHint: z.string(),
    kind: z.enum(["command", "skill"]).optional(),
  })
  .strip();

const PersistedEntrySchema = z
  .object({
    fetchedAt: z.string(),
    binaryFingerprint: z.string().optional(),
    catalog: z
      .object({
        models: z.array(AgentModelDefinitionSchema),
        modes: z.array(AgentModeSchema),
        defaultModeId: z.string().nullable().optional(),
      })
      .strip(),
  })
  .strip();

const PersistedCommandEntrySchema = z
  .object({
    fetchedAt: z.string(),
    commands: z.array(AgentSlashCommandSchema),
  })
  .strip();

const PersistedControlsEntrySchema = z
  .object({
    fetchedAt: z.string(),
    controls: z.array(AgentOptionControlSchema),
    options: z.record(z.string(), z.unknown()),
  })
  .strip();

const PersistedProviderCatalogCacheSchema = z
  .object({
    version: z.literal(CACHE_VERSION),
    entries: z.record(z.string(), z.record(z.string(), PersistedEntrySchema)),
    commands: z.record(z.string(), z.record(z.string(), PersistedCommandEntrySchema)).optional(),
    controls: z.record(z.string(), z.record(z.string(), PersistedControlsEntrySchema)).optional(),
  })
  .strip();

export function classifySwrFreshness(input: {
  fetchedAtMs: number;
  nowMs: number;
  softTtlMs: number;
}): ProviderCatalogSwrFreshness {
  if (!Number.isFinite(input.fetchedAtMs)) {
    return "stale";
  }
  return input.nowMs - input.fetchedAtMs < input.softTtlMs ? "fresh" : "stale";
}

export function buildProviderCatalogSwrKey(key: ProviderCatalogSwrKey): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "paseo.provider-catalog-swr/1",
        key.provider,
        key.cwd,
        key.providerVersion ?? "",
        key.configFingerprint ?? "",
      ]),
    )
    .digest("hex");
}

function getOrCreateProviderMap<T>(
  outer: Map<string, Map<string, T>>,
  provider: string,
): Map<string, T> {
  let inner = outer.get(provider);
  if (!inner) {
    inner = new Map();
    outer.set(provider, inner);
  }
  return inner;
}

function pruneSection<T extends { fetchedAt: string }>(
  section: Map<string, Map<string, T>>,
  maxEntries: number,
): void {
  const all: Array<{ provider: string; key: string; fetchedAtMs: number }> = [];
  for (const [provider, byKey] of section) {
    for (const [key, entry] of byKey) {
      const parsedMs = Date.parse(entry.fetchedAt);
      all.push({
        provider,
        key,
        fetchedAtMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      });
    }
  }
  if (all.length <= maxEntries) {
    return;
  }
  all.sort((left, right) => left.fetchedAtMs - right.fetchedAtMs);
  const excess = all.length - maxEntries;
  for (let index = 0; index < excess; index += 1) {
    const target = all[index];
    if (!target) continue;
    const byKey = section.get(target.provider);
    byKey?.delete(target.key);
    if (byKey && byKey.size === 0) {
      section.delete(target.provider);
    }
  }
}

function serializeSection<T>(
  section: Map<string, Map<string, T>>,
): Record<string, Record<string, T>> {
  const result: Record<string, Record<string, T>> = {};
  for (const [provider, byKey] of section) {
    if (byKey.size === 0) continue;
    result[provider] = Object.fromEntries(byKey.entries());
  }
  return result;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    void promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, value });
        }
        return undefined;
      },
      (error: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
        return undefined;
      },
    );
  });
}

/**
 * Persistent daemon-side SWR cache for provider catalogs:
 * - model/mode catalogs (`entries`) hydrated on startup for on-demand providers
 * - slash commands (`commands`) and provider controls (`controls`) served via 10-minute soft TTL
 *   SWR with Singleflight background revalidation and a 2-second cold probe cap.
 */
export class ProviderCatalogCache {
  private readonly entries = new Map<string, Map<string, PersistedProviderCatalogEntry>>();
  private readonly commands = new Map<string, Map<string, PersistedCommandCatalogEntry>>();
  private readonly controls = new Map<string, Map<string, PersistedControlsCatalogEntry>>();
  private readonly deletedProviders = new Set<string>();
  private readonly invalidatedSwrProviders = new Set<string>();
  private readonly writtenKeys = new Map<string, Set<string>>();
  private readonly writtenCommandKeys = new Map<string, Set<string>>();
  private readonly writtenControlKeys = new Map<string, Set<string>>();
  private readonly providerSwrEpochs = new Map<string, number>();
  private readonly inFlightCommands = new Map<string, InFlightSwrProbe<AgentSlashCommand[]>>();
  private readonly inFlightControls = new Map<string, InFlightSwrProbe<AgentDraftControls>>();
  private readonly backgroundRevalidations = new Set<Promise<void>>();
  private readonly listeners = new Set<(event: ProviderCatalogChangeEvent) => void>();
  private readonly now: () => number;
  private readonly softTtlMs: number;
  private readonly coldProbeTimeoutMs: number;
  private readonly ready: Promise<void>;
  private loaded = false;
  private writeLane: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string | null,
    private readonly logger: Logger,
    tuning: ProviderCatalogCacheTuning = {},
  ) {
    this.now = tuning.now ?? Date.now;
    this.softTtlMs = tuning.softTtlMs ?? DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS;
    this.coldProbeTimeoutMs =
      tuning.coldProbeTimeoutMs ?? DEFAULT_PROVIDER_CATALOG_COLD_PROBE_TIMEOUT_MS;
    this.ready = this.filePath === null ? Promise.resolve() : this.loadFromDisk();
    if (this.filePath === null) {
      this.loaded = true;
    }
  }

  async get(provider: string, key: string): Promise<PersistedProviderCatalogEntry | undefined> {
    await this.ensureLoaded();
    const entry = this.entries.get(provider)?.get(key);
    return entry ? structuredClone(entry) : undefined;
  }

  set(provider: string, key: string, entry: PersistedProviderCatalogEntry): void {
    this.deletedProviders.delete(provider);
    this.recordWrittenKey(this.writtenKeys, provider, key);
    getOrCreateProviderMap(this.entries, provider).set(key, structuredClone(entry));
    pruneSection(this.entries, MAX_CACHE_ENTRIES);
    this.scheduleWrite();
  }

  deleteProvider(provider: string): void {
    this.deletedProviders.add(provider);
    this.writtenKeys.delete(provider);
    this.entries.delete(provider);
    this.clearProviderSwrState(provider);
    this.scheduleWrite();
  }

  invalidateProvider(provider: string): void {
    this.deleteProvider(provider);
  }

  invalidateProviderSwr(provider: string): void {
    this.clearProviderSwrState(provider);
    this.scheduleWrite();
  }

  invalidateAllSwr(): void {
    const providers = new Set<string>([
      ...this.commands.keys(),
      ...this.controls.keys(),
      ...this.providerSwrEpochs.keys(),
    ]);
    for (const key of this.inFlightCommands.keys()) {
      const separator = key.indexOf(":");
      if (separator > 0) providers.add(key.slice(0, separator));
    }
    for (const key of this.inFlightControls.keys()) {
      const separator = key.indexOf(":");
      if (separator > 0) providers.add(key.slice(0, separator));
    }
    for (const provider of providers) {
      this.clearProviderSwrState(provider);
    }
    this.scheduleWrite();
  }

  subscribe(listener: (event: ProviderCatalogChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getCommands(key: ProviderCatalogSwrKey): Promise<PersistedCommandCatalogEntry | undefined> {
    await this.ensureLoaded();
    const cacheKey = buildProviderCatalogSwrKey(key);
    const entry = this.commands.get(key.provider)?.get(cacheKey);
    return entry ? structuredClone(entry) : undefined;
  }

  writeCommands(key: ProviderCatalogSwrKey, commands: readonly AgentSlashCommand[]): void {
    const cacheKey = buildProviderCatalogSwrKey(key);
    this.storeCommands(key.provider, cacheKey, [...commands], false);
  }

  async readCommands(
    key: ProviderCatalogSwrKey,
    probe: () => Promise<AgentSlashCommand[]>,
    options: SwrCommandsReadOptions = {},
  ): Promise<SwrCatalogReadResult<AgentSlashCommand[]>> {
    await this.ensureLoaded();
    const cacheKey = buildProviderCatalogSwrKey(key);
    const cached = this.commands.get(key.provider)?.get(cacheKey);
    const nowMs = this.now();

    if (cached && !options.forceRefresh) {
      const freshness = classifySwrFreshness({
        fetchedAtMs: Date.parse(cached.fetchedAt),
        nowMs,
        softTtlMs: this.softTtlMs,
      });
      if (freshness === "fresh") {
        return {
          value: structuredClone(cached.commands),
          fetchedAt: cached.fetchedAt,
          status: "fresh",
          revalidating: false,
        };
      }
      this.startCommandRevalidation(key.provider, cacheKey, probe);
      return {
        value: structuredClone(cached.commands),
        fetchedAt: cached.fetchedAt,
        status: "stale",
        revalidating: true,
      };
    }

    const inFlight = this.startCommandRevalidation(key.provider, cacheKey, probe);
    if (inFlight.coldTimedOut && !options.forceRefresh) {
      return {
        value: [],
        fetchedAt: new Date(nowMs).toISOString(),
        status: "refreshing",
        revalidating: true,
      };
    }

    const timeoutMs = options.coldProbeTimeoutMs ?? this.coldProbeTimeoutMs;
    const outcome = await raceWithTimeout(inFlight.promise, timeoutMs);
    if (outcome.timedOut) {
      inFlight.coldTimedOut = true;
      this.logger.warn(
        { provider: key.provider, cwd: key.cwd, timeoutMs },
        "Cold provider command catalog probe timed out; continuing refresh in background",
      );
      return {
        value: [],
        fetchedAt: new Date(this.now()).toISOString(),
        status: "refreshing",
        revalidating: true,
      };
    }

    const stored = this.commands.get(key.provider)?.get(cacheKey);
    return {
      value: structuredClone(outcome.value),
      fetchedAt: stored?.fetchedAt ?? new Date(this.now()).toISOString(),
      status: "probed",
      revalidating: false,
    };
  }

  async getControls(
    key: ProviderCatalogSwrKey,
  ): Promise<PersistedControlsCatalogEntry | undefined> {
    await this.ensureLoaded();
    const cacheKey = buildProviderCatalogSwrKey(key);
    const entry = this.controls.get(key.provider)?.get(cacheKey);
    return entry ? structuredClone(entry) : undefined;
  }

  writeControls(key: ProviderCatalogSwrKey, controls: AgentDraftControls): void {
    const cacheKey = buildProviderCatalogSwrKey(key);
    this.storeControls(key.provider, cacheKey, controls, false);
  }

  async readControls(
    key: ProviderCatalogSwrKey,
    probe: () => Promise<AgentDraftControls>,
    options: SwrControlsReadOptions = {},
  ): Promise<SwrCatalogReadResult<AgentDraftControls>> {
    await this.ensureLoaded();
    const cacheKey = buildProviderCatalogSwrKey(key);
    const cached = this.controls.get(key.provider)?.get(cacheKey);
    const nowMs = this.now();

    if (cached && !options.forceRefresh) {
      const freshness = classifySwrFreshness({
        fetchedAtMs: Date.parse(cached.fetchedAt),
        nowMs,
        softTtlMs: this.softTtlMs,
      });
      const snapshot: AgentDraftControls = {
        controls: structuredClone(cached.controls),
        options: structuredClone(cached.options),
      };
      if (freshness === "fresh") {
        return {
          value: snapshot,
          fetchedAt: cached.fetchedAt,
          status: "fresh",
          revalidating: false,
        };
      }
      this.startControlsRevalidation(key.provider, cacheKey, probe);
      return {
        value: snapshot,
        fetchedAt: cached.fetchedAt,
        status: "stale",
        revalidating: true,
      };
    }

    const inFlight = this.startControlsRevalidation(key.provider, cacheKey, probe);
    const fallbackValue: AgentDraftControls = {
      controls: structuredClone(options.fallbackControls ?? []),
      options: structuredClone(options.fallbackOptions ?? {}),
    };
    if (inFlight.coldTimedOut && !options.forceRefresh) {
      return {
        value: fallbackValue,
        fetchedAt: new Date(nowMs).toISOString(),
        status: "refreshing",
        revalidating: true,
      };
    }

    const timeoutMs = options.coldProbeTimeoutMs ?? this.coldProbeTimeoutMs;
    const outcome = await raceWithTimeout(inFlight.promise, timeoutMs);
    if (outcome.timedOut) {
      inFlight.coldTimedOut = true;
      this.logger.warn(
        { provider: key.provider, cwd: key.cwd, timeoutMs },
        "Cold provider controls catalog probe timed out; continuing refresh in background",
      );
      return {
        value: fallbackValue,
        fetchedAt: new Date(this.now()).toISOString(),
        status: "refreshing",
        revalidating: true,
      };
    }

    const stored = this.controls.get(key.provider)?.get(cacheKey);
    return {
      value: structuredClone(outcome.value),
      fetchedAt: stored?.fetchedAt ?? new Date(this.now()).toISOString(),
      status: "probed",
      revalidating: false,
    };
  }

  async waitForRevalidations(): Promise<void> {
    while (this.backgroundRevalidations.size > 0) {
      await Promise.allSettled(this.backgroundRevalidations);
    }
  }

  async flush(): Promise<void> {
    await this.ensureLoaded();
    await this.writeLane;
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.ready;
    }
  }

  private recordWrittenKey(
    writtenMap: Map<string, Set<string>>,
    provider: string,
    key: string,
  ): void {
    let keys = writtenMap.get(provider);
    if (!keys) {
      keys = new Set();
      writtenMap.set(provider, keys);
    }
    keys.add(key);
  }

  private clearProviderSwrState(provider: string): void {
    const nextEpoch = (this.providerSwrEpochs.get(provider) ?? 0) + 1;
    this.providerSwrEpochs.set(provider, nextEpoch);
    this.invalidatedSwrProviders.add(provider);
    this.writtenCommandKeys.delete(provider);
    this.writtenControlKeys.delete(provider);
    this.commands.delete(provider);
    this.controls.delete(provider);
    const prefix = `${provider}:`;
    for (const key of this.inFlightCommands.keys()) {
      if (key.startsWith(prefix)) this.inFlightCommands.delete(key);
    }
    for (const key of this.inFlightControls.keys()) {
      if (key.startsWith(prefix)) this.inFlightControls.delete(key);
    }
  }

  private startCommandRevalidation(
    provider: string,
    cacheKey: string,
    probe: () => Promise<AgentSlashCommand[]>,
  ): InFlightSwrProbe<AgentSlashCommand[]> {
    const flightKey = `${provider}:${cacheKey}`;
    const existing = this.inFlightCommands.get(flightKey);
    if (existing) {
      return existing;
    }

    const epoch = this.providerSwrEpochs.get(provider) ?? 0;
    const promise = probe().then((commands) => {
      const cloned = structuredClone(commands);
      if ((this.providerSwrEpochs.get(provider) ?? 0) === epoch) {
        this.storeCommands(provider, cacheKey, cloned, true);
      }
      return cloned;
    });

    const entry: InFlightSwrProbe<AgentSlashCommand[]> = {
      epoch,
      promise,
      coldTimedOut: false,
    };
    this.inFlightCommands.set(flightKey, entry);

    const tracked = promise.then(
      () => undefined,
      (error: unknown) => {
        this.logger.warn(
          { err: error, provider },
          "Background provider command catalog revalidation failed",
        );
      },
    );
    this.trackRevalidation(tracked);
    void tracked.finally(() => {
      if (this.inFlightCommands.get(flightKey) === entry) {
        this.inFlightCommands.delete(flightKey);
      }
    });
    return entry;
  }

  private startControlsRevalidation(
    provider: string,
    cacheKey: string,
    probe: () => Promise<AgentDraftControls>,
  ): InFlightSwrProbe<AgentDraftControls> {
    const flightKey = `${provider}:${cacheKey}`;
    const existing = this.inFlightControls.get(flightKey);
    if (existing) {
      return existing;
    }

    const epoch = this.providerSwrEpochs.get(provider) ?? 0;
    const promise = probe().then((result) => {
      const cloned = structuredClone(result);
      if ((this.providerSwrEpochs.get(provider) ?? 0) === epoch) {
        this.storeControls(provider, cacheKey, cloned, true);
      }
      return cloned;
    });

    const entry: InFlightSwrProbe<AgentDraftControls> = {
      epoch,
      promise,
      coldTimedOut: false,
    };
    this.inFlightControls.set(flightKey, entry);

    const tracked = promise.then(
      () => undefined,
      (error: unknown) => {
        this.logger.warn(
          { err: error, provider },
          "Background provider controls catalog revalidation failed",
        );
      },
    );
    this.trackRevalidation(tracked);
    void tracked.finally(() => {
      if (this.inFlightControls.get(flightKey) === entry) {
        this.inFlightControls.delete(flightKey);
      }
    });
    return entry;
  }

  private trackRevalidation(task: Promise<void>): void {
    this.backgroundRevalidations.add(task);
    void task.finally(() => {
      this.backgroundRevalidations.delete(task);
    });
  }

  private storeCommands(
    provider: string,
    cacheKey: string,
    commands: AgentSlashCommand[],
    notifyIfChanged: boolean,
  ): void {
    const previous = this.commands.get(provider)?.get(cacheKey);
    const fetchedAt = new Date(this.now()).toISOString();
    const cloned = structuredClone(commands);
    this.deletedProviders.delete(provider);
    this.invalidatedSwrProviders.delete(provider);
    this.recordWrittenKey(this.writtenCommandKeys, provider, cacheKey);
    getOrCreateProviderMap(this.commands, provider).set(cacheKey, {
      fetchedAt,
      commands: cloned,
    });
    pruneSection(this.commands, MAX_SWR_CACHE_ENTRIES);
    this.scheduleWrite();

    if (notifyIfChanged && (!previous || !isDeepStrictEqual(previous.commands, cloned))) {
      this.emitChange({
        kind: "commands",
        provider,
        key: cacheKey,
        commands: structuredClone(cloned),
        fetchedAt,
      });
    }
  }

  private storeControls(
    provider: string,
    cacheKey: string,
    result: AgentDraftControls,
    notifyIfChanged: boolean,
  ): void {
    const previous = this.controls.get(provider)?.get(cacheKey);
    const fetchedAt = new Date(this.now()).toISOString();
    const clonedControls = structuredClone(result.controls);
    const clonedOptions = structuredClone(result.options);
    this.deletedProviders.delete(provider);
    this.invalidatedSwrProviders.delete(provider);
    this.recordWrittenKey(this.writtenControlKeys, provider, cacheKey);
    getOrCreateProviderMap(this.controls, provider).set(cacheKey, {
      fetchedAt,
      controls: clonedControls,
      options: clonedOptions,
    });
    pruneSection(this.controls, MAX_SWR_CACHE_ENTRIES);
    this.scheduleWrite();

    const changed =
      !previous ||
      !isDeepStrictEqual(previous.controls, clonedControls) ||
      !isDeepStrictEqual(previous.options, clonedOptions);
    if (notifyIfChanged && changed) {
      this.emitChange({
        kind: "controls",
        provider,
        key: cacheKey,
        controls: structuredClone(clonedControls),
        options: structuredClone(clonedOptions),
        fetchedAt,
      });
    }
  }

  private emitChange(event: ProviderCatalogChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn(
          { err: error, provider: event.provider, kind: event.kind },
          "Provider catalog cache listener failed",
        );
      }
    }
  }

  private async loadFromDisk(): Promise<void> {
    if (this.filePath === null) {
      this.loaded = true;
      return;
    }
    try {
      let raw: string;
      try {
        raw = await readFile(this.filePath, "utf8");
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) {
          this.logger.warn(
            { err: error, filePath: this.filePath },
            "Failed to read provider catalog cache; starting empty",
          );
        }
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch (error) {
        this.logger.warn(
          { err: error, filePath: this.filePath },
          "Failed to parse provider catalog cache; starting empty",
        );
        return;
      }

      const parsed = PersistedProviderCatalogCacheSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.logger.warn(
          { filePath: this.filePath, issues: parsed.error.issues.length },
          "Ignoring invalid provider catalog cache",
        );
        return;
      }

      this.hydrateEntries(parsed.data.entries);
      this.hydrateCommands(parsed.data.commands);
      this.hydrateControls(parsed.data.controls);
      pruneSection(this.entries, MAX_CACHE_ENTRIES);
      pruneSection(this.commands, MAX_SWR_CACHE_ENTRIES);
      pruneSection(this.controls, MAX_SWR_CACHE_ENTRIES);
    } finally {
      this.loaded = true;
    }
  }

  private hydrateEntries(
    persisted: z.infer<typeof PersistedProviderCatalogCacheSchema>["entries"],
  ): void {
    for (const [provider, byKey] of Object.entries(persisted)) {
      if (this.deletedProviders.has(provider)) continue;
      const written = this.writtenKeys.get(provider);
      let map = this.entries.get(provider);
      for (const [key, value] of Object.entries(byKey)) {
        if (written?.has(key)) continue;
        if (!map) {
          map = new Map();
          this.entries.set(provider, map);
        }
        map.set(key, value as PersistedProviderCatalogEntry);
      }
    }
  }

  private hydrateCommands(
    persisted: z.infer<typeof PersistedProviderCatalogCacheSchema>["commands"],
  ): void {
    if (!persisted) return;
    for (const [provider, byKey] of Object.entries(persisted)) {
      if (this.deletedProviders.has(provider) || this.invalidatedSwrProviders.has(provider)) {
        continue;
      }
      const written = this.writtenCommandKeys.get(provider);
      let map = this.commands.get(provider);
      for (const [key, value] of Object.entries(byKey)) {
        if (written?.has(key)) continue;
        if (!map) {
          map = new Map();
          this.commands.set(provider, map);
        }
        map.set(key, value);
      }
    }
  }

  private hydrateControls(
    persisted: z.infer<typeof PersistedProviderCatalogCacheSchema>["controls"],
  ): void {
    if (!persisted) return;
    for (const [provider, byKey] of Object.entries(persisted)) {
      if (this.deletedProviders.has(provider) || this.invalidatedSwrProviders.has(provider)) {
        continue;
      }
      const written = this.writtenControlKeys.get(provider);
      let map = this.controls.get(provider);
      for (const [key, value] of Object.entries(byKey)) {
        if (written?.has(key)) continue;
        if (!map) {
          map = new Map();
          this.controls.set(provider, map);
        }
        map.set(key, value);
      }
    }
  }

  private snapshotJson(): string {
    const entries = serializeSection(this.entries);
    const commands = serializeSection(this.commands);
    const controls = serializeSection(this.controls);
    return `${JSON.stringify({ version: CACHE_VERSION, entries, commands, controls }, null, 2)}\n`;
  }

  private scheduleWrite(): void {
    if (this.filePath === null) {
      return;
    }
    this.writeLane = this.writeLane
      .then(() => this.ready)
      .then(() => this.writeAtomically(this.snapshotJson()))
      .catch((error) => {
        this.logger.warn(
          { err: error, filePath: this.filePath },
          "Failed to persist provider catalog cache",
        );
      });
  }

  private async writeAtomically(payload: string): Promise<void> {
    if (this.filePath === null) return;
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      await rename(tmpPath, this.filePath);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }
}
