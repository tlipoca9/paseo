import { isDeepStrictEqual } from "node:util";

import {
  UsageReportEntrySchema,
  type ProviderUsage,
  type UsageReportEntry,
} from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";

import {
  computeExponentialBackoffMs,
  createPersistedJsonStore,
  createSingleflightGroup,
} from "../../cache/swr-cache.js";
import { formatLegacyUsage, type AgentUsageLookup, type ListUsageReportsOptions } from "./index.js";

const CACHE_VERSION = 1 as const;
const USAGE_OFF_ERROR = "Usage is off on this host.";

export const DEFAULT_USAGE_REFRESH_INTERVAL_MS = 300_000;
export const DEFAULT_USAGE_ERROR_BACKOFF_BASE_MS = 30_000;

const PersistedUsageCacheSnapshotSchema = z
  .object({
    version: z.literal(CACHE_VERSION),
    updatedAt: z.string(),
    lastHostRefreshAt: z.number().nullable(),
    hostReportIds: z.array(z.string()),
    reports: z.record(z.string(), UsageReportEntrySchema),
  })
  .strip();

export type PersistedUsageCacheSnapshot = z.infer<typeof PersistedUsageCacheSnapshotSchema>;

export interface UsageCacheStore {
  load(): Promise<PersistedUsageCacheSnapshot | null>;
  save(snapshot: PersistedUsageCacheSnapshot): Promise<void>;
}

export interface UsageCacheRegistryPort {
  listReports(options?: ListUsageReportsOptions): Promise<UsageReportEntry[]>;
  subscribe(listener: (entry: UsageReportEntry) => void): () => void;
  getRegisteredSourceIds(): readonly string[];
}

export type UsageCacheScheduleFn = (callback: () => void, delayMs: number) => () => void;

export interface UsageCacheDaemonOptions {
  registry: UsageCacheRegistryPort;
  agents?: Pick<AgentUsageLookup, "hasAgent" | "usageSession">;
  store?: UsageCacheStore;
  isEnabled: () => boolean;
  now?: () => number;
  schedule?: UsageCacheScheduleFn;
  refreshIntervalMs?: number;
  errorBackoffBaseMs?: number;
  logger: Pick<Logger, "warn" | "debug" | "info">;
}

interface AgentUsageSnapshot {
  sessionFingerprint: string;
  refreshedAt: number;
  reportIds: string[];
}

export function computeUsageBackoffDelayMs(input: {
  consecutiveFailures: number;
  baseDelayMs: number;
  maxDelayMs: number;
}): number {
  if (input.consecutiveFailures <= 0) {
    return input.maxDelayMs;
  }
  return computeExponentialBackoffMs({
    failures: input.consecutiveFailures,
    baseMs: input.baseDelayMs,
    maxMs: input.maxDelayMs,
  });
}

export function usageReportContentChanged(
  previous: UsageReportEntry | undefined,
  next: UsageReportEntry,
): boolean {
  if (!previous) return true;
  const pick = (entry: UsageReportEntry) => ({
    id: entry.id,
    sourceId: entry.sourceId,
    sourceLabel: entry.sourceLabel,
    icon: entry.icon,
    account: entry.account,
    report: entry.report,
    defaultEnabled: entry.defaultEnabled,
    loginErrors: entry.loginErrors,
    lastSuccessful: entry.lastSuccessful,
  });
  return !isDeepStrictEqual(pick(previous), pick(next));
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, Math.max(0, delayMs));
  timer.unref?.();
  return () => clearTimeout(timer);
}

export function createInMemoryUsageCacheStore(
  initial: PersistedUsageCacheSnapshot | null = null,
): UsageCacheStore {
  let stored = initial ? structuredClone(initial) : null;
  return {
    async load() {
      return stored ? structuredClone(stored) : null;
    },
    async save(snapshot) {
      stored = structuredClone(snapshot);
    },
  };
}

export function createFileUsageCacheStore(
  filePath: string,
  logger: Pick<Logger, "warn"> & Partial<Pick<Logger, "debug">>,
): UsageCacheStore {
  const store = createPersistedJsonStore({
    filePath,
    schema: PersistedUsageCacheSnapshotSchema,
    mode: 0o600,
    logger: {
      warn: logger.warn.bind(logger),
      debug: (logger.debug ?? (() => undefined)).bind(logger),
    },
  });
  let cached: PersistedUsageCacheSnapshot | null = null;
  return {
    async load() {
      await store.hydrate((snapshot) => {
        cached = snapshot;
      });
      return cached ? structuredClone(cached) : null;
    },
    async save(snapshot) {
      cached = structuredClone(snapshot);
      await store.save(() => snapshot);
    },
  };
}

/**
 * Persistent 5-minute SWR cache and low-frequency background daemon over `UsageSourceRegistry`.
 * Serves non-forced reads from memory/disk immediately (< 1ms), coalesces background refreshes via
 * Singleflight with exponential error backoff, supports forced streaming refreshes, and stops
 * completely when the host Check usage switch is off.
 */
export class UsageCacheDaemon {
  private readonly registry: UsageCacheRegistryPort;
  private readonly agents: Pick<AgentUsageLookup, "hasAgent" | "usageSession"> | undefined;
  private readonly store: UsageCacheStore;
  private readonly isEnabled: () => boolean;
  private readonly now: () => number;
  private readonly schedule: UsageCacheScheduleFn;
  private readonly refreshIntervalMs: number;
  private readonly errorBackoffBaseMs: number;
  private readonly logger: Pick<Logger, "warn" | "debug" | "info">;

  private readonly reports = new Map<string, UsageReportEntry>();
  private readonly agentSnapshots = new Map<string, AgentUsageSnapshot>();
  private readonly singleflight = createSingleflightGroup<string, UsageReportEntry[]>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly listeners = new Set<(entry: UsageReportEntry) => void>();
  private readonly dirtyReportIds = new Set<string>();
  private readonly removedSourceIds = new Set<string>();

  private hostReportIds: string[] = [];
  private hasHostSnapshot = false;
  private lastHostRefreshAt: number | null = null;
  private consecutiveFailures = 0;
  private ready: Promise<void> | null = null;
  private loaded = false;
  private invalidatedBeforeLoad = false;
  private started = false;
  private closed = false;
  private generation = 0;
  private cancelScheduledRefresh: (() => void) | null = null;
  private unsubscribeRegistry: (() => void) | null = null;
  private writeLane: Promise<void> = Promise.resolve();

  constructor(options: UsageCacheDaemonOptions) {
    this.registry = options.registry;
    this.agents = options.agents;
    this.store = options.store ?? createInMemoryUsageCacheStore();
    this.isEnabled = options.isEnabled;
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? defaultSchedule;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_USAGE_REFRESH_INTERVAL_MS;
    this.errorBackoffBaseMs = options.errorBackoffBaseMs ?? DEFAULT_USAGE_ERROR_BACKOFF_BASE_MS;
    this.logger = options.logger;
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.unsubscribeRegistry = this.registry.subscribe((entry) => this.handleObservedReport(entry));
    if (!this.isEnabled()) return;
    this.trackBackgroundTask(
      this.hydrateAndSchedule(this.generation, "Failed to hydrate usage cache daemon on start"),
    );
  }

  setEnabled(enabled: boolean): void {
    if (this.closed) return;
    if (!enabled) {
      this.generation += 1;
      this.cancelTimer();
      return;
    }
    if (!this.started) return;
    this.trackBackgroundTask(
      this.hydrateAndSchedule(this.generation, "Failed to resume usage cache daemon"),
    );
  }

  subscribe(listener: (entry: UsageReportEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async listReports(options: ListUsageReportsOptions = {}): Promise<UsageReportEntry[]> {
    if (!this.isEnabled()) throw new Error(USAGE_OFF_ERROR);
    if (options.agentId !== undefined && options.reportIds !== undefined) {
      throw new Error("agentId and reportIds cannot be combined");
    }
    await this.ensureLoaded();
    if (options.forceRefresh) return await this.runForcedRefresh(options);
    if (options.agentId !== undefined) {
      return await this.listAgentReports(options.agentId, options.onReport);
    }
    return await this.listHostReports(options.reportIds, options.onReport);
  }

  // COMPAT(providerUsageList): added in v0.1.98, remove after 2027-03-26.
  async listLegacyUsage(): Promise<{ fetchedAt: string; providers: ProviderUsage[] }> {
    if (!this.isEnabled()) throw new Error(USAGE_OFF_ERROR);
    return formatLegacyUsage(await this.listReports(), this.now());
  }

  onSourceRegistered(): void {
    if (!this.closed && this.started) this.hasHostSnapshot = false;
  }

  onSourceUnregistered(sourceId: string): void {
    if (this.closed) return;
    if (!this.loaded) this.removedSourceIds.add(sourceId);
    let removed = false;
    for (const [id, entry] of this.reports) {
      if (entry.sourceId === sourceId) {
        this.reports.delete(id);
        removed = true;
      }
    }
    const prefix = `${sourceId}:`;
    const nextHostIds = this.hostReportIds.filter((id) => !id.startsWith(prefix));
    if (nextHostIds.length !== this.hostReportIds.length) {
      this.hostReportIds = nextHostIds;
      removed = true;
    }
    for (const snapshot of this.agentSnapshots.values()) {
      snapshot.reportIds = snapshot.reportIds.filter((id) => !id.startsWith(prefix));
    }
    if (removed) this.schedulePersist();
  }

  invalidate(): void {
    if (this.closed) return;
    this.generation += 1;
    if (!this.loaded) this.invalidatedBeforeLoad = true;
    this.hasHostSnapshot = false;
    this.lastHostRefreshAt = null;
    this.consecutiveFailures = 0;
    this.agentSnapshots.clear();
    this.cancelTimer();
    this.schedulePersist();
  }

  async flush(): Promise<void> {
    await this.ensureLoaded();
    await this.writeLane;
  }

  async waitForBackgroundRefreshes(): Promise<void> {
    while (this.backgroundTasks.size > 0) {
      await Promise.allSettled(this.backgroundTasks);
    }
    await this.writeLane;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.generation += 1;
    this.cancelTimer();
    this.unsubscribeRegistry?.();
    this.unsubscribeRegistry = null;
    await this.writeLane;
  }

  private isGenerationActive(expectedGeneration: number): boolean {
    return !this.closed && this.isEnabled() && this.generation === expectedGeneration;
  }

  private async hydrateAndSchedule(
    expectedGeneration: number,
    errorMessage: string,
  ): Promise<void> {
    try {
      await this.ensureLoaded();
      if (!this.isGenerationActive(expectedGeneration)) return;
      if (!this.hasHostSnapshot || this.lastHostRefreshAt === null) {
        this.scheduleNextRefresh(this.refreshIntervalMs);
        return;
      }
      const intervalMs = this.currentRefreshDelayMs();
      const elapsedMs = Math.max(0, this.now() - this.lastHostRefreshAt);
      if (elapsedMs >= intervalMs) {
        this.triggerBackgroundHostRefresh();
      } else {
        this.scheduleNextRefresh(intervalMs - elapsedMs);
      }
    } catch (error) {
      this.logger.warn({ err: error }, errorMessage);
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.ready ??= this.loadFromStore();
    await this.ready;
  }

  private async loadFromStore(): Promise<void> {
    try {
      const persisted = await this.store.load();
      if (!persisted || this.invalidatedBeforeLoad) {
        return;
      }
      for (const [id, entry] of Object.entries(persisted.reports)) {
        if (this.dirtyReportIds.has(id) || this.removedSourceIds.has(entry.sourceId)) continue;
        this.reports.set(id, structuredClone(entry));
      }
      if (!this.hasHostSnapshot) {
        const mergedIds = new Set<string>();
        for (const id of persisted.hostReportIds) {
          const entry = this.reports.get(id);
          if (entry && !this.removedSourceIds.has(entry.sourceId)) mergedIds.add(id);
        }
        for (const id of this.hostReportIds) mergedIds.add(id);
        this.hostReportIds = [...mergedIds];
        this.lastHostRefreshAt = persisted.lastHostRefreshAt;
        this.hasHostSnapshot = persisted.lastHostRefreshAt !== null;
      }
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to load persisted usage cache");
    } finally {
      this.loaded = true;
      this.dirtyReportIds.clear();
      this.removedSourceIds.clear();
    }
  }

  private currentRefreshDelayMs(): number {
    return computeUsageBackoffDelayMs({
      consecutiveFailures: this.consecutiveFailures,
      baseDelayMs: this.errorBackoffBaseMs,
      maxDelayMs: this.refreshIntervalMs,
    });
  }

  private scheduleNextRefresh(delayMs: number): void {
    this.cancelTimer();
    if (this.closed || !this.started || !this.isEnabled()) return;
    const scheduledGeneration = this.generation;
    this.cancelScheduledRefresh = this.schedule(() => {
      this.cancelScheduledRefresh = null;
      if (this.isGenerationActive(scheduledGeneration)) {
        this.triggerBackgroundHostRefresh();
      }
    }, delayMs);
  }

  private cancelTimer(): void {
    this.cancelScheduledRefresh?.();
    this.cancelScheduledRefresh = null;
  }

  private async listHostReports(
    reportIds: readonly string[] | undefined,
    onReport: ((report: UsageReportEntry) => void) | undefined,
  ): Promise<UsageReportEntry[]> {
    if (this.hasHostSnapshot) {
      const entries = this.selectCachedHostReports(reportIds);
      for (const entry of entries) onReport?.(entry);
      if (
        this.lastHostRefreshAt === null ||
        this.now() - this.lastHostRefreshAt >= this.currentRefreshDelayMs()
      ) {
        this.triggerBackgroundHostRefresh();
      }
      return entries;
    }

    const refreshed = await this.runHostSingleflight(false, reportIds ? undefined : onReport);
    if (!reportIds) return refreshed;
    const requested = new Set(reportIds);
    const filtered = refreshed.filter((entry) => requested.has(entry.id));
    for (const entry of filtered) onReport?.(entry);
    return filtered;
  }

  private async listAgentReports(
    agentId: string,
    onReport: ((report: UsageReportEntry) => void) | undefined,
  ): Promise<UsageReportEntry[]> {
    if (this.agents && !this.agents.hasAgent(agentId)) {
      throw new Error(`Unknown agent: ${agentId}`);
    }
    const fingerprint = this.computeAgentSessionFingerprint(agentId);
    const cached = this.agentSnapshots.get(agentId);
    if (cached && cached.sessionFingerprint === fingerprint) {
      const entries = this.selectRegisteredReportsByIds(cached.reportIds);
      for (const entry of entries) onReport?.(entry);
      if (this.now() - cached.refreshedAt >= this.refreshIntervalMs) {
        this.triggerBackgroundAgentRefresh(agentId, fingerprint);
      }
      return entries;
    }
    return await this.runAgentSingleflight(agentId, fingerprint, false, onReport);
  }

  private async runForcedRefresh(options: ListUsageReportsOptions): Promise<UsageReportEntry[]> {
    const refreshGeneration = this.generation;
    const entries = await this.registry.listReports({
      forceRefresh: true,
      reportIds: options.reportIds,
      agentId: options.agentId,
      onReport: options.onReport,
    });
    if (!this.isGenerationActive(refreshGeneration)) return entries;
    if (options.agentId !== undefined) {
      this.commitAgentRefresh(
        options.agentId,
        this.computeAgentSessionFingerprint(options.agentId),
        entries,
      );
    } else if (options.reportIds !== undefined) {
      this.upsertReports(entries, false);
      this.schedulePersist();
    } else {
      this.commitHostRefresh(entries, false);
      this.scheduleNextRefresh(this.currentRefreshDelayMs());
    }
    return entries;
  }

  private runSingleflight(
    flightKey: string,
    task: () => Promise<UsageReportEntry[]>,
    onReport?: (report: UsageReportEntry) => void,
  ): Promise<UsageReportEntry[]> {
    const joined = this.singleflight.has(flightKey);
    const promise = this.singleflight.run(flightKey, task);
    if (!joined || !onReport) return promise;
    return promise.then((entries) => {
      for (const entry of entries) onReport(entry);
      return entries;
    });
  }

  private triggerBackgroundHostRefresh(): void {
    if (this.closed || !this.isEnabled()) return;
    this.trackBackgroundTask(
      this.runHostSingleflight(true, undefined).then(
        () => undefined,
        () => undefined,
      ),
    );
  }

  private runHostSingleflight(
    announceChanges: boolean,
    onReport: ((report: UsageReportEntry) => void) | undefined,
  ): Promise<UsageReportEntry[]> {
    const refreshGeneration = this.generation;
    return this.runSingleflight(
      `host:${refreshGeneration}`,
      async () => {
        try {
          const entries = await this.registry.listReports({ onReport });
          if (this.isGenerationActive(refreshGeneration)) {
            this.commitHostRefresh(entries, announceChanges);
            this.scheduleNextRefresh(this.currentRefreshDelayMs());
          }
          return entries;
        } catch (error) {
          if (this.isGenerationActive(refreshGeneration)) {
            this.consecutiveFailures += 1;
            this.logger.warn({ err: error }, "Background usage cache refresh failed");
            this.scheduleNextRefresh(this.currentRefreshDelayMs());
          }
          throw error;
        }
      },
      onReport,
    );
  }

  private triggerBackgroundAgentRefresh(agentId: string, fingerprint: string): void {
    if (this.closed || !this.isEnabled()) return;
    this.trackBackgroundTask(
      this.runAgentSingleflight(agentId, fingerprint, true, undefined).then(
        () => undefined,
        (error: unknown) => {
          this.logger.warn({ err: error, agentId }, "Background agent usage refresh failed");
        },
      ),
    );
  }

  private runAgentSingleflight(
    agentId: string,
    fingerprint: string,
    announceChanges: boolean,
    onReport: ((report: UsageReportEntry) => void) | undefined,
  ): Promise<UsageReportEntry[]> {
    const refreshGeneration = this.generation;
    return this.runSingleflight(
      `agent:${refreshGeneration}:${agentId}:${fingerprint}`,
      async () => {
        const entries = await this.registry.listReports({ agentId, onReport });
        if (this.isGenerationActive(refreshGeneration)) {
          this.commitAgentRefresh(agentId, fingerprint, entries, announceChanges);
        }
        return entries;
      },
      onReport,
    );
  }

  private upsertReports(
    entries: readonly UsageReportEntry[],
    announceChanges: boolean,
  ): { ids: string[]; changed: UsageReportEntry[] } {
    const ids: string[] = [];
    const changed: UsageReportEntry[] = [];
    for (const entry of entries) {
      const cloned = structuredClone(entry);
      if (announceChanges && usageReportContentChanged(this.reports.get(entry.id), cloned)) {
        changed.push(cloned);
      }
      if (!this.loaded) this.dirtyReportIds.add(entry.id);
      this.reports.set(entry.id, cloned);
      ids.push(entry.id);
    }
    return { ids, changed };
  }

  private commitHostRefresh(entries: readonly UsageReportEntry[], announceChanges: boolean): void {
    const { ids: nextIds, changed } = this.upsertReports(entries, announceChanges);
    const registered = new Set(this.registry.getRegisteredSourceIds());
    const activeIds = new Set(nextIds);
    for (const snapshot of this.agentSnapshots.values()) {
      for (const id of snapshot.reportIds) activeIds.add(id);
    }
    for (const [id, entry] of this.reports) {
      if (!activeIds.has(id) || !registered.has(entry.sourceId)) this.reports.delete(id);
    }
    this.hostReportIds = nextIds;
    this.hasHostSnapshot = true;
    this.lastHostRefreshAt = this.now();
    this.consecutiveFailures = 0;
    this.schedulePersist();
    for (const entry of changed) this.announce(entry);
  }

  private commitAgentRefresh(
    agentId: string,
    fingerprint: string,
    entries: readonly UsageReportEntry[],
    announceChanges = false,
  ): void {
    const { ids, changed } = this.upsertReports(entries, announceChanges);
    if (this.hasHostSnapshot) {
      for (const id of ids) {
        if (!this.hostReportIds.includes(id)) this.hostReportIds.push(id);
      }
    }
    this.agentSnapshots.set(agentId, {
      sessionFingerprint: fingerprint,
      refreshedAt: this.now(),
      reportIds: ids,
    });
    this.schedulePersist();
    for (const entry of changed) this.announce(entry);
  }

  private handleObservedReport(entry: UsageReportEntry): void {
    if (this.closed || !this.isEnabled()) return;
    const cloned = structuredClone(entry);
    if (!this.loaded) this.dirtyReportIds.add(entry.id);
    this.reports.set(entry.id, cloned);
    this.schedulePersist();
    this.announce(cloned);
  }

  private selectCachedHostReports(reportIds: readonly string[] | undefined): UsageReportEntry[] {
    if (reportIds !== undefined) {
      return this.selectRegisteredReportsByIds(new Set(reportIds));
    }
    if (this.agents) {
      for (const agentId of this.agentSnapshots.keys()) {
        if (!this.agents.hasAgent(agentId)) this.agentSnapshots.delete(agentId);
      }
    }
    const orderedIds = new Set<string>(this.hostReportIds);
    for (const snapshot of this.agentSnapshots.values()) {
      for (const id of snapshot.reportIds) orderedIds.add(id);
    }
    return this.selectRegisteredReportsByIds(orderedIds);
  }

  private selectRegisteredReportsByIds(ids: Iterable<string>): UsageReportEntry[] {
    const registered = new Set(this.registry.getRegisteredSourceIds());
    const result: UsageReportEntry[] = [];
    for (const id of ids) {
      const entry = this.reports.get(id);
      if (entry && registered.has(entry.sourceId)) result.push(structuredClone(entry));
    }
    return result;
  }

  private computeAgentSessionFingerprint(agentId: string): string {
    const session = this.agents?.usageSession(agentId);
    return session ? `${session.sessionKey}:${session.provider}:${session.model ?? ""}` : "";
  }

  private announce(entry: UsageReportEntry): void {
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch (error) {
        this.logger.warn({ err: error, reportId: entry.id }, "Usage cache listener failed");
      }
    }
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => {
      this.backgroundTasks.delete(task);
    });
  }

  private buildSnapshot(): PersistedUsageCacheSnapshot {
    const registered = new Set(this.registry.getRegisteredSourceIds());
    const reports: Record<string, UsageReportEntry> = {};
    for (const [id, entry] of this.reports) {
      if (registered.has(entry.sourceId)) reports[id] = structuredClone(entry);
    }
    return {
      version: CACHE_VERSION,
      updatedAt: new Date(this.now()).toISOString(),
      lastHostRefreshAt: this.lastHostRefreshAt,
      hostReportIds: this.hostReportIds.filter((id) => id in reports),
      reports,
    };
  }

  private schedulePersist(): void {
    this.writeLane = this.writeLane
      .then(async () => {
        await this.ensureLoaded();
        return this.store.save(this.buildSnapshot());
      })
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "Failed to persist usage cache snapshot");
      });
  }
}
