import type { Logger } from "pino";
import { z } from "zod";

import { createPersistedJsonStore, type PersistedJsonStore } from "../cache/swr-cache.js";
import type {
  AgentDraftControls,
  AgentMode,
  AgentModelDefinition,
  AgentSlashCommand,
} from "./agent-sdk-types.js";
import {
  PersistedCommandEntrySchema,
  PersistedControlsEntrySchema,
  ProviderCatalogSwrStore,
  type PersistedCommandCatalogEntry,
  type PersistedControlsCatalogEntry,
  type ProviderCatalogCacheTuning,
  type ProviderCatalogChangeEvent,
  type ProviderCatalogSwrKey,
  type SwrCatalogReadResult,
  type SwrCommandsReadOptions,
  type SwrControlsReadOptions,
} from "./provider-catalog-swr.js";

export {
  DEFAULT_PROVIDER_CATALOG_COLD_PROBE_TIMEOUT_MS,
  DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS,
  buildProviderCatalogSwrKey,
  classifySwrFreshness,
  type PersistedCommandCatalogEntry,
  type PersistedControlsCatalogEntry,
  type ProviderCatalogCacheTuning,
  type ProviderCatalogChangeEvent,
  type ProviderCatalogSwrFreshness,
  type ProviderCatalogSwrKey,
  type SwrCatalogReadResult,
  type SwrCommandsReadOptions,
  type SwrControlsReadOptions,
} from "./provider-catalog-swr.js";

const CACHE_VERSION = 1 as const;
const MAX_CACHE_ENTRIES = 64;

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

const PersistedProviderCatalogCacheSchema = z
  .object({
    version: z.literal(CACHE_VERSION),
    entries: z.record(z.string(), z.record(z.string(), PersistedEntrySchema)),
    commands: z.record(z.string(), z.record(z.string(), PersistedCommandEntrySchema)).optional(),
    controls: z.record(z.string(), z.record(z.string(), PersistedControlsEntrySchema)).optional(),
  })
  .strip();

interface PersistedCatalogSnapshot {
  version: typeof CACHE_VERSION;
  entries: Record<string, Record<string, PersistedProviderCatalogEntry>>;
  commands?: Record<string, Record<string, PersistedCommandCatalogEntry>>;
  controls?: Record<string, Record<string, PersistedControlsCatalogEntry>>;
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

/**
 * Best-effort daemon-side disk cache for provider model/mode catalogs.
 * Loads asynchronously without blocking the daemon event loop and writes atomically
 * (temp file + rename) serialized on a single lane.
 */
export class ProviderCatalogCache {
  private readonly entries = new Map<string, Map<string, PersistedProviderCatalogEntry>>();
  private readonly deletedProviders = new Set<string>();
  private readonly writtenKeys = new Map<string, Set<string>>();
  private readonly swr: ProviderCatalogSwrStore;
  private readonly store: PersistedJsonStore<PersistedCatalogSnapshot> | null;
  private readonly ready: Promise<void>;
  private hydrated = false;

  constructor(filePath: string | null, logger: Logger, tuning: ProviderCatalogCacheTuning = {}) {
    this.swr = new ProviderCatalogSwrStore({
      logger,
      tuning,
      ensureLoaded: () => (this.hydrated ? Promise.resolve() : this.ready),
      isHydrated: () => this.hydrated,
      onMutate: () => this.scheduleWrite(),
    });
    this.store =
      filePath === null
        ? null
        : createPersistedJsonStore({
            filePath,
            schema: PersistedProviderCatalogCacheSchema as z.ZodType<PersistedCatalogSnapshot>,
            mode: 0o600,
            logger,
          });
    this.ready = this.store
      ? this.store.hydrate((loaded) => this.mergeLoaded(loaded))
      : Promise.resolve();
    this.hydrated = filePath === null;
  }

  async get(provider: string, key: string): Promise<PersistedProviderCatalogEntry | undefined> {
    if (!this.hydrated) await this.ready;
    const entry = this.entries.get(provider)?.get(key);
    return entry ? structuredClone(entry) : undefined;
  }

  set(provider: string, key: string, entry: PersistedProviderCatalogEntry): void {
    if (!this.hydrated) {
      let keys = this.writtenKeys.get(provider);
      if (!keys) {
        keys = new Set();
        this.writtenKeys.set(provider, keys);
      }
      keys.add(key);
    }

    let providerEntries = this.entries.get(provider);
    if (!providerEntries) {
      providerEntries = new Map();
      this.entries.set(provider, providerEntries);
    }
    providerEntries.set(key, structuredClone(entry));
    this.prune();
    this.scheduleWrite();
  }

  deleteProvider(provider: string): void {
    if (!this.hydrated) this.deletedProviders.add(provider);
    this.writtenKeys.delete(provider);
    this.entries.delete(provider);
    this.swr.clearProvider(provider);
    this.scheduleWrite();
  }

  invalidateProvider(provider: string): void {
    this.deleteProvider(provider);
  }

  invalidateProviderSwr(provider: string): void {
    this.swr.clearProvider(provider);
    this.scheduleWrite();
  }

  invalidateAllSwr(): void {
    this.swr.clearAll();
    this.scheduleWrite();
  }

  subscribe(listener: (event: ProviderCatalogChangeEvent) => void): () => void {
    return this.swr.subscribe(listener);
  }

  getCommands(key: ProviderCatalogSwrKey): Promise<PersistedCommandCatalogEntry | undefined> {
    return this.swr.getCommands(key);
  }

  writeCommands(key: ProviderCatalogSwrKey, commands: readonly AgentSlashCommand[]): void {
    this.swr.writeCommands(key, commands);
  }

  readCommands(
    key: ProviderCatalogSwrKey,
    probe: () => Promise<AgentSlashCommand[]>,
    options?: SwrCommandsReadOptions,
  ): Promise<SwrCatalogReadResult<AgentSlashCommand[]>> {
    return this.swr.readCommands(key, probe, options);
  }

  getControls(key: ProviderCatalogSwrKey): Promise<PersistedControlsCatalogEntry | undefined> {
    return this.swr.getControls(key);
  }

  writeControls(key: ProviderCatalogSwrKey, controls: AgentDraftControls): void {
    this.swr.writeControls(key, controls);
  }

  readControls(
    key: ProviderCatalogSwrKey,
    probe: () => Promise<AgentDraftControls>,
    options?: SwrControlsReadOptions,
  ): Promise<SwrCatalogReadResult<AgentDraftControls>> {
    return this.swr.readControls(key, probe, options);
  }

  waitForRevalidations(): Promise<void> {
    return this.swr.waitForRevalidations();
  }

  async flush(): Promise<void> {
    await this.ready;
    await this.store?.flush();
  }

  private mergeLoaded(loaded: PersistedCatalogSnapshot | null): void {
    if (loaded) {
      for (const [provider, byKey] of Object.entries(loaded.entries)) {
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
      this.prune();
      this.swr.mergeLoaded(loaded.commands, loaded.controls, this.deletedProviders);
    }
    this.hydrated = true;
    this.deletedProviders.clear();
    this.writtenKeys.clear();
  }

  private prune(): void {
    const all: Array<{ provider: string; key: string; fetchedAtMs: number }> = [];
    for (const [provider, byKey] of this.entries) {
      for (const [key, entry] of byKey) {
        const parsedMs = Date.parse(entry.fetchedAt);
        all.push({
          provider,
          key,
          fetchedAtMs: Number.isFinite(parsedMs) ? parsedMs : 0,
        });
      }
    }
    if (all.length <= MAX_CACHE_ENTRIES) return;
    all.sort((a, b) => a.fetchedAtMs - b.fetchedAtMs);
    const excess = all.length - MAX_CACHE_ENTRIES;
    for (let index = 0; index < excess; index += 1) {
      const target = all[index]!;
      const byKey = this.entries.get(target.provider);
      byKey?.delete(target.key);
      if (byKey && byKey.size === 0) this.entries.delete(target.provider);
    }
  }

  private snapshotData(): PersistedCatalogSnapshot {
    const entries: Record<string, Record<string, PersistedProviderCatalogEntry>> = {};
    for (const [provider, byKey] of this.entries) {
      if (byKey.size === 0) continue;
      entries[provider] = Object.fromEntries(byKey.entries());
    }
    return { version: CACHE_VERSION, entries, ...this.swr.serialize() };
  }

  private scheduleWrite(): void {
    if (!this.store) return;
    void this.store.save(() => this.snapshotData()).catch(() => undefined);
  }
}
