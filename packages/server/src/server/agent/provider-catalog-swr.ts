import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { AgentOptionControlSchema } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";

import { createSingleflightGroup, evaluateSwrFreshness } from "../cache/swr-cache.js";
import type {
  AgentDraftControls,
  AgentOptionControl,
  AgentSlashCommand,
} from "./agent-sdk-types.js";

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

export interface SwrControlsReadOptions extends SwrCommandsReadOptions {
  fallbackControls?: AgentOptionControl[];
  fallbackOptions?: ProviderOptions;
}

const AgentSlashCommandSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    argumentHint: z.string(),
    kind: z.enum(["command", "skill"]).optional(),
  })
  .strip();

export const PersistedCommandEntrySchema = z
  .object({
    fetchedAt: z.string(),
    commands: z.array(AgentSlashCommandSchema),
  })
  .strip();

export const PersistedControlsEntrySchema = z
  .object({
    fetchedAt: z.string(),
    controls: z.array(AgentOptionControlSchema),
    options: z.record(z.string(), z.unknown()),
  })
  .strip();

type SwrKind = "commands" | "controls";

export function classifySwrFreshness(input: {
  fetchedAtMs: number;
  nowMs: number;
  softTtlMs: number;
}): ProviderCatalogSwrFreshness {
  return evaluateSwrFreshness({
    savedAtMs: input.fetchedAtMs,
    nowMs: input.nowMs,
    freshWindowMs: input.softTtlMs,
    maxStaleMs: input.softTtlMs,
    inclusiveBoundary: false,
  }) === "fresh"
    ? "fresh"
    : "stale";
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

function extractSwrValue(kind: SwrKind, entry: { fetchedAt: string }): unknown {
  if (kind === "commands") {
    return structuredClone((entry as PersistedCommandCatalogEntry).commands);
  }
  const { controls, options } = entry as PersistedControlsCatalogEntry;
  return structuredClone({ controls, options });
}

function pruneSwrSection<T extends { fetchedAt: string }>(
  section: Map<string, Map<string, T>>,
): void {
  const all: Array<{ provider: string; key: string; fetchedAtMs: number }> = [];
  for (const [provider, byKey] of section) {
    for (const [key, entry] of byKey) {
      const parsedMs = Date.parse(entry.fetchedAt);
      all.push({ provider, key, fetchedAtMs: Number.isFinite(parsedMs) ? parsedMs : 0 });
    }
  }
  if (all.length <= MAX_SWR_CACHE_ENTRIES) return;
  all.sort((a, b) => a.fetchedAtMs - b.fetchedAtMs);
  const excess = all.length - MAX_SWR_CACHE_ENTRIES;
  for (let index = 0; index < excess; index += 1) {
    const target = all[index];
    if (!target) continue;
    const byKey = section.get(target.provider);
    byKey?.delete(target.key);
    if (byKey && byKey.size === 0) section.delete(target.provider);
  }
}

function serializeSwrSection<T>(
  section: Map<string, Map<string, T>>,
): Record<string, Record<string, T>> {
  const out: Record<string, Record<string, T>> = {};
  for (const [provider, byKey] of section) {
    if (byKey.size > 0) out[provider] = Object.fromEntries(byKey.entries());
  }
  return out;
}

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ProviderCatalogSwrStoreDeps {
  logger: Logger;
  tuning: ProviderCatalogCacheTuning;
  ensureLoaded: () => Promise<void>;
  isHydrated: () => boolean;
  onMutate: () => void;
}

/**
 * Parameterized SWR catalog store for provider slash commands and draft controls:
 * 10-minute soft TTL, Singleflight background revalidation, 2-second cold probe cap,
 * and epoch-based invalidation.
 */
export class ProviderCatalogSwrStore {
  private readonly sections = {
    commands: new Map<string, Map<string, PersistedCommandCatalogEntry>>(),
    controls: new Map<string, Map<string, PersistedControlsCatalogEntry>>(),
  };
  private readonly invalidatedProviders = new Set<string>();
  private readonly writtenKeys = new Set<string>();
  private readonly providerEpochs = new Map<string, number>();
  private readonly flights = createSingleflightGroup<string, unknown>();
  private readonly timedOutFlights = new Set<string>();
  private readonly backgroundRevalidations = new Set<Promise<void>>();
  private readonly listeners = new Set<(event: ProviderCatalogChangeEvent) => void>();
  private readonly now: () => number;
  private readonly softTtlMs: number;
  private readonly coldProbeTimeoutMs: number;
  private invalidatedAll = false;
  private globalEpoch = 0;

  constructor(private readonly deps: ProviderCatalogSwrStoreDeps) {
    this.now = deps.tuning.now ?? Date.now;
    this.softTtlMs = deps.tuning.softTtlMs ?? DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS;
    this.coldProbeTimeoutMs =
      deps.tuning.coldProbeTimeoutMs ?? DEFAULT_PROVIDER_CATALOG_COLD_PROBE_TIMEOUT_MS;
  }

  subscribe(listener: (event: ProviderCatalogChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clearProvider(provider: string): void {
    this.providerEpochs.set(provider, (this.providerEpochs.get(provider) ?? 0) + 1);
    if (!this.deps.isHydrated()) this.invalidatedProviders.add(provider);
    this.sections.commands.delete(provider);
    this.sections.controls.delete(provider);
    const commandsPrefix = `commands:${provider}:`;
    const controlsPrefix = `controls:${provider}:`;
    for (const key of this.writtenKeys) {
      if (key.startsWith(commandsPrefix) || key.startsWith(controlsPrefix)) {
        this.writtenKeys.delete(key);
      }
    }
  }

  clearAll(): void {
    this.globalEpoch += 1;
    if (!this.deps.isHydrated()) this.invalidatedAll = true;
    this.writtenKeys.clear();
    this.sections.commands.clear();
    this.sections.controls.clear();
  }

  async getCommands(key: ProviderCatalogSwrKey): Promise<PersistedCommandCatalogEntry | undefined> {
    if (!this.deps.isHydrated()) await this.deps.ensureLoaded();
    const entry = this.sections.commands.get(key.provider)?.get(buildProviderCatalogSwrKey(key));
    return entry ? structuredClone(entry) : undefined;
  }

  writeCommands(key: ProviderCatalogSwrKey, commands: readonly AgentSlashCommand[]): void {
    this.commit("commands", key.provider, buildProviderCatalogSwrKey(key), [...commands], false);
  }

  readCommands(
    key: ProviderCatalogSwrKey,
    probe: () => Promise<AgentSlashCommand[]>,
    options: SwrCommandsReadOptions = {},
  ): Promise<SwrCatalogReadResult<AgentSlashCommand[]>> {
    return this.read("commands", key, probe, options, () => []);
  }

  async getControls(
    key: ProviderCatalogSwrKey,
  ): Promise<PersistedControlsCatalogEntry | undefined> {
    if (!this.deps.isHydrated()) await this.deps.ensureLoaded();
    const entry = this.sections.controls.get(key.provider)?.get(buildProviderCatalogSwrKey(key));
    return entry ? structuredClone(entry) : undefined;
  }

  writeControls(key: ProviderCatalogSwrKey, controls: AgentDraftControls): void {
    this.commit("controls", key.provider, buildProviderCatalogSwrKey(key), controls, false);
  }

  readControls(
    key: ProviderCatalogSwrKey,
    probe: () => Promise<AgentDraftControls>,
    options: SwrControlsReadOptions = {},
  ): Promise<SwrCatalogReadResult<AgentDraftControls>> {
    return this.read("controls", key, probe, options, () => ({
      controls: structuredClone(options.fallbackControls ?? []),
      options: structuredClone(options.fallbackOptions ?? {}),
    }));
  }

  async waitForRevalidations(): Promise<void> {
    while (this.backgroundRevalidations.size > 0) {
      await Promise.allSettled(this.backgroundRevalidations);
    }
  }

  mergeLoaded(
    persistedCommands: Record<string, Record<string, PersistedCommandCatalogEntry>> | undefined,
    persistedControls: Record<string, Record<string, PersistedControlsCatalogEntry>> | undefined,
    deletedProviders: ReadonlySet<string>,
  ): void {
    if (!this.invalidatedAll) {
      this.mergeSection("commands", this.sections.commands, persistedCommands, deletedProviders);
      this.mergeSection("controls", this.sections.controls, persistedControls, deletedProviders);
    }
    this.invalidatedProviders.clear();
    this.writtenKeys.clear();
  }

  serialize(): {
    commands: Record<string, Record<string, PersistedCommandCatalogEntry>>;
    controls: Record<string, Record<string, PersistedControlsCatalogEntry>>;
  } {
    return {
      commands: serializeSwrSection(this.sections.commands),
      controls: serializeSwrSection(this.sections.controls),
    };
  }

  private epoch(provider: string): string {
    return `${this.globalEpoch}:${this.providerEpochs.get(provider) ?? 0}`;
  }

  private async read<TVal>(
    kind: SwrKind,
    key: ProviderCatalogSwrKey,
    probe: () => Promise<TVal>,
    options: SwrCommandsReadOptions,
    fallback: () => TVal,
  ): Promise<SwrCatalogReadResult<TVal>> {
    if (!this.deps.isHydrated()) await this.deps.ensureLoaded();
    const cacheKey = buildProviderCatalogSwrKey(key);
    const cached = this.sections[kind].get(key.provider)?.get(cacheKey);
    const nowMs = this.now();

    if (cached && !options.forceRefresh) {
      const value = extractSwrValue(kind, cached) as TVal;
      const freshness = classifySwrFreshness({
        fetchedAtMs: Date.parse(cached.fetchedAt),
        nowMs,
        softTtlMs: this.softTtlMs,
      });
      if (freshness === "fresh") {
        return { value, fetchedAt: cached.fetchedAt, status: "fresh", revalidating: false };
      }
      this.startProbe(kind, key.provider, cacheKey, probe);
      return { value, fetchedAt: cached.fetchedAt, status: "stale", revalidating: true };
    }

    const { flightKey, promise } = this.startProbe(kind, key.provider, cacheKey, probe);
    const refreshing = (ts: number): SwrCatalogReadResult<TVal> => ({
      value: fallback(),
      fetchedAt: new Date(ts).toISOString(),
      status: "refreshing",
      revalidating: true,
    });
    if (this.timedOutFlights.has(flightKey) && !options.forceRefresh) return refreshing(nowMs);

    const timeoutMs = options.coldProbeTimeoutMs ?? this.coldProbeTimeoutMs;
    const outcome = await raceWithTimeout(promise, timeoutMs);
    if (outcome.timedOut) {
      this.timedOutFlights.add(flightKey);
      const label = kind === "commands" ? "command" : "controls";
      this.deps.logger.warn(
        { provider: key.provider, cwd: key.cwd, timeoutMs },
        `Cold provider ${label} catalog probe timed out; continuing refresh in background`,
      );
      return refreshing(this.now());
    }

    const stored = this.sections[kind].get(key.provider)?.get(cacheKey);
    return {
      value: structuredClone(outcome.value),
      fetchedAt: stored?.fetchedAt ?? new Date(this.now()).toISOString(),
      status: "probed",
      revalidating: false,
    };
  }

  private startProbe<TVal>(
    kind: SwrKind,
    provider: string,
    cacheKey: string,
    probe: () => Promise<TVal>,
  ): { flightKey: string; promise: Promise<TVal> } {
    const epoch = this.epoch(provider);
    const flightKey = `${kind}:${provider}:${epoch}:${cacheKey}`;
    const isNew = !this.flights.has(flightKey);
    const promise = this.flights.run(flightKey, async () => {
      const cloned = structuredClone(await probe());
      if (this.epoch(provider) === epoch) this.commit(kind, provider, cacheKey, cloned, true);
      return cloned;
    }) as Promise<TVal>;

    if (isNew) {
      const label = kind === "commands" ? "command" : "controls";
      const tracked = promise.then(
        () => undefined,
        (err: unknown) => {
          this.deps.logger.warn(
            { err, provider },
            `Background provider ${label} catalog revalidation failed`,
          );
        },
      );
      this.backgroundRevalidations.add(tracked);
      void tracked.finally(() => {
        this.timedOutFlights.delete(flightKey);
        this.backgroundRevalidations.delete(tracked);
      });
    }
    return { flightKey, promise };
  }

  private commit(
    kind: SwrKind,
    provider: string,
    key: string,
    value: unknown,
    notify: boolean,
  ): void {
    const fetchedAt = new Date(this.now()).toISOString();
    const cloned = structuredClone(value);
    if (!this.deps.isHydrated()) this.writtenKeys.add(`${kind}:${provider}:${key}`);

    let previous: { fetchedAt: string } | undefined;
    if (kind === "commands") {
      previous = this.sections.commands.get(provider)?.get(key);
      let byKey = this.sections.commands.get(provider);
      if (!byKey) {
        byKey = new Map();
        this.sections.commands.set(provider, byKey);
      }
      byKey.set(key, { fetchedAt, commands: cloned as AgentSlashCommand[] });
      pruneSwrSection(this.sections.commands);
    } else {
      previous = this.sections.controls.get(provider)?.get(key);
      let byKey = this.sections.controls.get(provider);
      if (!byKey) {
        byKey = new Map();
        this.sections.controls.set(provider, byKey);
      }
      byKey.set(key, { fetchedAt, ...(cloned as AgentDraftControls) });
      pruneSwrSection(this.sections.controls);
    }
    this.deps.onMutate();

    if (!notify) return;
    if (previous && isDeepStrictEqual(extractSwrValue(kind, previous), cloned)) return;
    const event: ProviderCatalogChangeEvent =
      kind === "commands"
        ? {
            kind,
            provider,
            key,
            commands: structuredClone(cloned as AgentSlashCommand[]),
            fetchedAt,
          }
        : { kind, provider, key, ...structuredClone(cloned as AgentDraftControls), fetchedAt };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.deps.logger.warn({ err, provider, kind }, "Provider catalog cache listener failed");
      }
    }
  }

  private mergeSection<T extends { fetchedAt: string }>(
    kind: SwrKind,
    target: Map<string, Map<string, T>>,
    persisted: Record<string, Record<string, T>> | undefined,
    deletedProviders: ReadonlySet<string>,
  ): void {
    if (!persisted) return;
    for (const [provider, byKey] of Object.entries(persisted)) {
      if (deletedProviders.has(provider) || this.invalidatedProviders.has(provider)) continue;
      let map = target.get(provider);
      for (const [key, value] of Object.entries(byKey)) {
        if (this.writtenKeys.has(`${kind}:${provider}:${key}`)) continue;
        if (!map) {
          map = new Map();
          target.set(provider, map);
        }
        map.set(key, value);
      }
    }
    pruneSwrSection(target);
  }
}
