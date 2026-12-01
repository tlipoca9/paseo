import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  UsageReportEntrySchema,
  type ProviderUsage,
  type UsageReportEntry,
} from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";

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
  const exponent = Math.min(input.consecutiveFailures - 1, 10);
  return Math.min(input.maxDelayMs, input.baseDelayMs * 2 ** exponent);
}

export function usageReportContentChanged(
  previous: UsageReportEntry | undefined,
  next: UsageReportEntry,
): boolean {
  if (!previous) {
    return true;
  }
  return !isDeepStrictEqual(comparableReportContent(previous), comparableReportContent(next));
}

function comparableReportContent(entry: UsageReportEntry) {
  return {
    id: entry.id,
    sourceId: entry.sourceId,
    sourceLabel: entry.sourceLabel,
    icon: entry.icon,
    account: entry.account,
    report: entry.report,
    defaultEnabled: entry.defaultEnabled,
    loginErrors: entry.loginErrors,
    lastSuccessful: entry.lastSuccessful,
  };
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, Math.max(0, delayMs));
  timer.unref?.();
  return () => clearTimeout(timer);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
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
  logger: Pick<Logger, "warn">,
): UsageCacheStore {
  return {
    async load() {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) {
          logger.warn({ err: error, filePath }, "Failed to read usage cache; starting empty");
        }
        return null;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch (error) {
        logger.warn({ err: error, filePath }, "Failed to parse usage cache; starting empty");
        return null;
      }

      const parsed = PersistedUsageCacheSnapshotSchema.safeParse(parsedJson);
      if (!parsed.success) {
        logger.warn(
          { filePath, issues: parsed.error.issues.length },
          "Ignoring invalid persisted usage cache",
        );
        return null;
      }
      return parsed.data;
    },
    async save(snapshot) {
      const dir = dirname(filePath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
      try {
        await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, filePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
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
  private hostReportIds: string[] = [];
  private hasHostSnapshot = false;
  private lastHostRefreshAt: number | null = null;
  private consecutiveFailures = 0;

  private readonly agentSnapshots = new Map<string, AgentUsageSnapshot>();
  private inFlightHostRefresh: Promise<UsageReportEntry[]> | null = null;
  private readonly inFlightAgentRefreshes = new Map<string, Promise<UsageReportEntry[]>>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly listeners = new Set<(entry: UsageReportEntry) => void>();

  private ready: Promise<void> | null = null;
  private loaded = false;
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
    if (this.closed || this.started) {
      return;
    }
    this.started = true;
    this.unsubscribeRegistry = this.registry.subscribe((entry) => {
      this.handleObservedReport(entry);
    });
    if (!this.isEnabled()) {
      return;
    }
    const startGeneration = this.generation;
    const boot = this.hydrateAndSchedule(
      startGeneration,
      "Failed to hydrate usage cache daemon on start",
    );
    this.trackBackgroundTask(boot);
  }

  setEnabled(enabled: boolean): void {
    if (this.closed) {
      return;
    }
    if (!enabled) {
      this.generation += 1;
      this.cancelTimer();
      this.inFlightHostRefresh = null;
      this.inFlightAgentRefreshes.clear();
      return;
    }
    if (!this.started) {
      return;
    }
    const resumeGeneration = this.generation;
    const resume = this.hydrateAndSchedule(resumeGeneration, "Failed to resume usage cache daemon");
    this.trackBackgroundTask(resume);
  }

  private async hydrateAndSchedule(
    expectedGeneration: number,
    errorMessage: string,
  ): Promise<void> {
    try {
      await this.ensureLoaded();
      if (this.closed || !this.isEnabled() || this.generation !== expectedGeneration) {
        return;
      }
      this.scheduleAfterHydration();
    } catch (error) {
      this.logger.warn({ err: error }, errorMessage);
    }
  }

  subscribe(listener: (entry: UsageReportEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async listReports(options: ListUsageReportsOptions = {}): Promise<UsageReportEntry[]> {
    if (!this.isEnabled()) {
      throw new Error(USAGE_OFF_ERROR);
    }
    if (options.agentId !== undefined && options.reportIds !== undefined) {
      throw new Error("agentId and reportIds cannot be combined");
    }
    await this.ensureLoaded();

    if (options.forceRefresh) {
      return await this.runForcedRefresh(options);
    }
    if (options.agentId !== undefined) {
      return await this.listAgentReports(options.agentId, options.onReport);
    }
    return await this.listHostReports(options.reportIds, options.onReport);
  }

  // COMPAT(providerUsageList): added in v0.1.98, remove after 2027-03-26.
  async listLegacyUsage(): Promise<{ fetchedAt: string; providers: ProviderUsage[] }> {
    if (!this.isEnabled()) {
      throw new Error(USAGE_OFF_ERROR);
    }
    const reports = await this.listReports();
    return formatLegacyUsage(reports, this.now());
  }

  onSourceRegistered(): void {
    if (this.closed || !this.started) {
      return;
    }
    this.hasHostSnapshot = false;
  }

  onSourceUnregistered(sourceId: string): void {
    if (this.closed) {
      return;
    }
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
    if (removed) {
      this.schedulePersist();
    }
  }

  invalidate(): void {
    if (this.closed) {
      return;
    }
    this.generation += 1;
    this.hasHostSnapshot = false;
    this.lastHostRefreshAt = null;
    this.consecutiveFailures = 0;
    this.inFlightHostRefresh = null;
    this.inFlightAgentRefreshes.clear();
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
    this.inFlightHostRefresh = null;
    this.inFlightAgentRefreshes.clear();
    await this.writeLane;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.ready ??= this.loadFromStore();
    await this.ready;
  }

  private async loadFromStore(): Promise<void> {
    try {
      const persisted = await this.store.load();
      if (!persisted) {
        return;
      }
      if (!this.hasHostSnapshot && this.reports.size === 0) {
        for (const [id, entry] of Object.entries(persisted.reports)) {
          this.reports.set(id, structuredClone(entry));
        }
        this.hostReportIds = [...persisted.hostReportIds];
        this.lastHostRefreshAt = persisted.lastHostRefreshAt;
        this.hasHostSnapshot = persisted.lastHostRefreshAt !== null;
      }
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to load persisted usage cache");
    } finally {
      this.loaded = true;
    }
  }

  private scheduleAfterHydration(): void {
    if (this.closed || !this.isEnabled()) {
      return;
    }
    if (!this.hasHostSnapshot || this.lastHostRefreshAt === null) {
      this.scheduleNextRefresh(this.refreshIntervalMs);
      return;
    }
    const intervalMs = this.currentRefreshDelayMs();
    const elapsedMs = Math.max(0, this.now() - this.lastHostRefreshAt);
    if (elapsedMs >= intervalMs) {
      this.triggerBackgroundHostRefresh();
      return;
    }
    this.scheduleNextRefresh(intervalMs - elapsedMs);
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
    if (this.closed || !this.started || !this.isEnabled()) {
      return;
    }
    const scheduledGeneration = this.generation;
    this.cancelScheduledRefresh = this.schedule(() => {
      this.cancelScheduledRefresh = null;
      if (this.closed || !this.isEnabled() || this.generation !== scheduledGeneration) {
        return;
      }
      this.triggerBackgroundHostRefresh();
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
      for (const entry of entries) {
        onReport?.(entry);
      }
      if (this.isHostSnapshotStale()) {
        this.triggerBackgroundHostRefresh();
      }
      return entries;
    }

    const refreshed = await this.runHostSingleflight(false, reportIds ? undefined : onReport);
    if (!reportIds) {
      return refreshed;
    }
    const requested = new Set(reportIds);
    const filtered = refreshed.filter((entry) => requested.has(entry.id));
    for (const entry of filtered) {
      onReport?.(entry);
    }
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
      for (const entry of entries) {
        onReport?.(entry);
      }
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
    if (this.closed || !this.isEnabled() || this.generation !== refreshGeneration) {
      return entries;
    }
    if (options.agentId !== undefined) {
      this.commitAgentRefresh(
        options.agentId,
        this.computeAgentSessionFingerprint(options.agentId),
        entries,
      );
      return entries;
    }
    if (options.reportIds !== undefined) {
      this.mergeRefreshedEntries(entries, false);
      return entries;
    }
    this.commitHostRefresh(entries, false);
    this.scheduleNextRefresh(this.currentRefreshDelayMs());
    return entries;
  }

  private triggerBackgroundHostRefresh(): void {
    if (this.closed || !this.isEnabled()) {
      return;
    }
    const task = this.runHostSingleflight(true, undefined).then(
      () => undefined,
      () => undefined,
    );
    this.trackBackgroundTask(task);
  }

  private runHostSingleflight(
    announceChanges: boolean,
    onReport: ((report: UsageReportEntry) => void) | undefined,
  ): Promise<UsageReportEntry[]> {
    if (this.inFlightHostRefresh) {
      const existing = this.inFlightHostRefresh;
      if (!onReport) {
        return existing;
      }
      return existing.then((entries) => {
        for (const entry of entries) onReport(entry);
        return entries;
      });
    }

    const refreshGeneration = this.generation;
    const request = this.registry
      .listReports({ onReport })
      .then((entries) => {
        if (this.closed || !this.isEnabled() || this.generation !== refreshGeneration) {
          return entries;
        }
        this.commitHostRefresh(entries, announceChanges);
        this.scheduleNextRefresh(this.currentRefreshDelayMs());
        return entries;
      })
      .catch((error: unknown) => {
        if (!this.closed && this.isEnabled() && this.generation === refreshGeneration) {
          this.consecutiveFailures += 1;
          this.logger.warn({ err: error }, "Background usage cache refresh failed");
          this.scheduleNextRefresh(this.currentRefreshDelayMs());
        }
        throw error;
      });

    this.inFlightHostRefresh = request;
    void request.then(
      () => {
        if (this.inFlightHostRefresh === request) this.inFlightHostRefresh = null;
        return undefined;
      },
      () => {
        if (this.inFlightHostRefresh === request) this.inFlightHostRefresh = null;
        return undefined;
      },
    );
    return request;
  }

  private triggerBackgroundAgentRefresh(agentId: string, fingerprint: string): void {
    if (this.closed || !this.isEnabled()) {
      return;
    }
    const task = this.runAgentSingleflight(agentId, fingerprint, true, undefined).then(
      () => undefined,
      (error: unknown) => {
        this.logger.warn({ err: error, agentId }, "Background agent usage refresh failed");
      },
    );
    this.trackBackgroundTask(task);
  }

  private runAgentSingleflight(
    agentId: string,
    fingerprint: string,
    announceChanges: boolean,
    onReport: ((report: UsageReportEntry) => void) | undefined,
  ): Promise<UsageReportEntry[]> {
    const flightKey = `${agentId}:${fingerprint}`;
    const existing = this.inFlightAgentRefreshes.get(flightKey);
    if (existing) {
      if (!onReport) {
        return existing;
      }
      return existing.then((entries) => {
        for (const entry of entries) onReport(entry);
        return entries;
      });
    }

    const refreshGeneration = this.generation;
    const request = this.registry.listReports({ agentId, onReport }).then((entries) => {
      if (this.closed || !this.isEnabled() || this.generation !== refreshGeneration) {
        return entries;
      }
      this.commitAgentRefresh(agentId, fingerprint, entries, announceChanges);
      return entries;
    });

    this.inFlightAgentRefreshes.set(flightKey, request);
    void request.then(
      () => {
        if (this.inFlightAgentRefreshes.get(flightKey) === request) {
          this.inFlightAgentRefreshes.delete(flightKey);
        }
        return undefined;
      },
      () => {
        if (this.inFlightAgentRefreshes.get(flightKey) === request) {
          this.inFlightAgentRefreshes.delete(flightKey);
        }
        return undefined;
      },
    );
    return request;
  }

  private commitHostRefresh(entries: readonly UsageReportEntry[], announceChanges: boolean): void {
    const nextIds: string[] = [];
    const changed: UsageReportEntry[] = [];
    for (const entry of entries) {
      const cloned = structuredClone(entry);
      const previous = this.reports.get(entry.id);
      if (announceChanges && usageReportContentChanged(previous, cloned)) {
        changed.push(cloned);
      }
      this.reports.set(entry.id, cloned);
      nextIds.push(entry.id);
    }
    const registered = new Set(this.registry.getRegisteredSourceIds());
    const activeIds = new Set(nextIds);
    for (const snapshot of this.agentSnapshots.values()) {
      for (const id of snapshot.reportIds) activeIds.add(id);
    }
    for (const [id, entry] of this.reports) {
      if (!activeIds.has(id) || !registered.has(entry.sourceId)) {
        this.reports.delete(id);
      }
    }
    this.hostReportIds = nextIds;
    this.hasHostSnapshot = true;
    this.lastHostRefreshAt = this.now();
    this.consecutiveFailures = 0;
    this.schedulePersist();
    for (const entry of changed) {
      this.announce(entry);
    }
  }

  private commitAgentRefresh(
    agentId: string,
    fingerprint: string,
    entries: readonly UsageReportEntry[],
    announceChanges = false,
  ): void {
    const ids: string[] = [];
    const changed: UsageReportEntry[] = [];
    for (const entry of entries) {
      const cloned = structuredClone(entry);
      const previous = this.reports.get(entry.id);
      if (announceChanges && usageReportContentChanged(previous, cloned)) {
        changed.push(cloned);
      }
      this.reports.set(entry.id, cloned);
      ids.push(entry.id);
      if (this.hasHostSnapshot && !this.hostReportIds.includes(entry.id)) {
        this.hostReportIds.push(entry.id);
      }
    }
    this.agentSnapshots.set(agentId, {
      sessionFingerprint: fingerprint,
      refreshedAt: this.now(),
      reportIds: ids,
    });
    this.schedulePersist();
    for (const entry of changed) {
      this.announce(entry);
    }
  }

  private mergeRefreshedEntries(
    entries: readonly UsageReportEntry[],
    announceChanges: boolean,
  ): void {
    const changed: UsageReportEntry[] = [];
    for (const entry of entries) {
      const cloned = structuredClone(entry);
      const previous = this.reports.get(entry.id);
      if (announceChanges && usageReportContentChanged(previous, cloned)) {
        changed.push(cloned);
      }
      this.reports.set(entry.id, cloned);
    }
    this.schedulePersist();
    for (const entry of changed) {
      this.announce(entry);
    }
  }

  private handleObservedReport(entry: UsageReportEntry): void {
    if (this.closed || !this.isEnabled()) {
      return;
    }
    const cloned = structuredClone(entry);
    this.reports.set(entry.id, cloned);
    this.schedulePersist();
    this.announce(cloned);
  }

  private isHostSnapshotStale(): boolean {
    if (this.lastHostRefreshAt === null) {
      return true;
    }
    return this.now() - this.lastHostRefreshAt >= this.currentRefreshDelayMs();
  }

  private selectCachedHostReports(reportIds: readonly string[] | undefined): UsageReportEntry[] {
    const registered = new Set(this.registry.getRegisteredSourceIds());
    if (reportIds !== undefined) {
      const result: UsageReportEntry[] = [];
      for (const id of new Set(reportIds)) {
        const entry = this.reports.get(id);
        if (entry && registered.has(entry.sourceId)) {
          result.push(structuredClone(entry));
        }
      }
      return result;
    }
    this.pruneInactiveAgents();
    const orderedIds = new Set<string>(this.hostReportIds);
    for (const snapshot of this.agentSnapshots.values()) {
      for (const id of snapshot.reportIds) orderedIds.add(id);
    }
    const result: UsageReportEntry[] = [];
    for (const id of orderedIds) {
      const entry = this.reports.get(id);
      if (entry && registered.has(entry.sourceId)) {
        result.push(structuredClone(entry));
      }
    }
    return result;
  }

  private selectRegisteredReportsByIds(ids: readonly string[]): UsageReportEntry[] {
    const registered = new Set(this.registry.getRegisteredSourceIds());
    const result: UsageReportEntry[] = [];
    for (const id of ids) {
      const entry = this.reports.get(id);
      if (entry && registered.has(entry.sourceId)) {
        result.push(structuredClone(entry));
      }
    }
    return result;
  }

  private pruneInactiveAgents(): void {
    if (!this.agents) return;
    for (const agentId of this.agentSnapshots.keys()) {
      if (!this.agents.hasAgent(agentId)) {
        this.agentSnapshots.delete(agentId);
      }
    }
  }

  private computeAgentSessionFingerprint(agentId: string): string {
    const session = this.agents?.usageSession(agentId);
    if (!session) return "";
    return `${session.sessionKey}:${session.provider}:${session.model ?? ""}`;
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
      if (registered.has(entry.sourceId)) {
        reports[id] = structuredClone(entry);
      }
    }
    const hostReportIds = this.hostReportIds.filter((id) => id in reports);
    return {
      version: CACHE_VERSION,
      updatedAt: new Date(this.now()).toISOString(),
      lastHostRefreshAt: this.lastHostRefreshAt,
      hostReportIds,
      reports,
    };
  }

  private schedulePersist(): void {
    const snapshot = this.buildSnapshot();
    this.writeLane = this.writeLane
      .then(() => this.store.save(snapshot))
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "Failed to persist usage cache snapshot");
      });
  }
}
