import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { ListUsageReportsOptions } from "./index.js";
import {
  DEFAULT_USAGE_ERROR_BACKOFF_BASE_MS,
  DEFAULT_USAGE_REFRESH_INTERVAL_MS,
  UsageCacheDaemon,
  computeUsageBackoffDelayMs,
  createFileUsageCacheStore,
  createInMemoryUsageCacheStore,
  usageReportContentChanged,
  type PersistedUsageCacheSnapshot,
  type UsageCacheRegistryPort,
} from "./cache-daemon.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempUsageCachePath(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, "cache", "usage-reports.json");
}

function makeReport(
  id: string,
  usedPct: number,
  options: {
    fetchedAt?: string;
    status?: "available" | "error";
    error?: string;
    lastSuccessfulPct?: number;
  } = {},
): UsageReportEntry {
  const [sourceId = "codex"] = id.split(":");
  const fetchedAt = options.fetchedAt ?? "2026-01-01T00:00:00.000Z";
  if (options.status === "error") {
    return {
      id,
      sourceId,
      sourceLabel: sourceId.toUpperCase(),
      account: { label: "acct" },
      fetchedAt,
      report: { status: "error", error: options.error ?? "network failed" },
      ...(options.lastSuccessfulPct !== undefined
        ? {
            lastSuccessful: {
              fetchedAt: "2025-12-31T23:55:00.000Z",
              report: {
                status: "available",
                windows: [{ id: "five_hour", label: "5h", usedPct: options.lastSuccessfulPct }],
              },
            },
          }
        : {}),
    };
  }
  return {
    id,
    sourceId,
    sourceLabel: sourceId.toUpperCase(),
    account: { label: "acct" },
    fetchedAt,
    successfulAt: fetchedAt,
    report: {
      status: "available",
      windows: [{ id: "five_hour", label: "5h", usedPct }],
    },
  };
}

interface FakeScheduledTask {
  delayMs: number;
  canceled: boolean;
  run: () => void;
}

function createFakeScheduler(): {
  tasks: FakeScheduledTask[];
  schedule: (callback: () => void, delayMs: number) => () => void;
  activeTasks: () => FakeScheduledTask[];
} {
  const tasks: FakeScheduledTask[] = [];
  return {
    tasks,
    schedule: (callback, delayMs) => {
      const task: FakeScheduledTask = {
        delayMs,
        canceled: false,
        run: () => {
          if (!task.canceled) {
            task.canceled = true;
            callback();
          }
        },
      };
      tasks.push(task);
      return () => {
        task.canceled = true;
      };
    },
    activeTasks: () => tasks.filter((task) => !task.canceled),
  };
}

function createFakeRegistry(options: {
  sourceIds?: string[];
  listReports: (input?: ListUsageReportsOptions) => Promise<UsageReportEntry[]>;
}): {
  registry: UsageCacheRegistryPort;
  calls: ListUsageReportsOptions[];
  emitObserved: (entry: UsageReportEntry) => void;
  setSourceIds: (ids: string[]) => void;
} {
  const calls: ListUsageReportsOptions[] = [];
  const listeners = new Set<(entry: UsageReportEntry) => void>();
  let sourceIds = [...(options.sourceIds ?? ["codex", "claude"])];
  return {
    calls,
    emitObserved: (entry) => {
      for (const listener of listeners) listener(entry);
    },
    setSourceIds: (ids) => {
      sourceIds = [...ids];
    },
    registry: {
      listReports: async (input = {}) => {
        calls.push(input);
        return await options.listReports(input);
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getRegisteredSourceIds: () => sourceIds,
    },
  };
}

describe("UsageCacheDaemon pure decision helpers", () => {
  test("computes exponential error backoff from 30s capped at 5m", () => {
    expect(DEFAULT_USAGE_REFRESH_INTERVAL_MS).toBe(300_000);
    expect(DEFAULT_USAGE_ERROR_BACKOFF_BASE_MS).toBe(30_000);

    expect(
      computeUsageBackoffDelayMs({
        consecutiveFailures: 0,
        baseDelayMs: 30_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(300_000);
    expect(
      computeUsageBackoffDelayMs({
        consecutiveFailures: 1,
        baseDelayMs: 30_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(30_000);
    expect(
      computeUsageBackoffDelayMs({
        consecutiveFailures: 2,
        baseDelayMs: 30_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(60_000);
    expect(
      computeUsageBackoffDelayMs({
        consecutiveFailures: 3,
        baseDelayMs: 30_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(120_000);
    expect(
      computeUsageBackoffDelayMs({
        consecutiveFailures: 4,
        baseDelayMs: 30_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(240_000);
    expect(
      computeUsageBackoffDelayMs({
        consecutiveFailures: 5,
        baseDelayMs: 30_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(300_000);
  });

  test("detects semantic report changes while ignoring timestamp-only ticks", () => {
    const first = makeReport("codex:work", 25, { fetchedAt: "2026-01-01T00:00:00.000Z" });
    const sameContentNewerTime = makeReport("codex:work", 25, {
      fetchedAt: "2026-01-01T00:05:00.000Z",
    });
    const changedPct = makeReport("codex:work", 42, { fetchedAt: "2026-01-01T00:05:00.000Z" });

    expect(usageReportContentChanged(undefined, first)).toBe(true);
    expect(usageReportContentChanged(first, sameContentNewerTime)).toBe(false);
    expect(usageReportContentChanged(first, changedPct)).toBe(true);
  });
});

describe("UsageCacheDaemon persistent SWR cache and Check usage switch", () => {
  test("persists reports including lastSuccessful across restarts and serves non-forced reads under 1ms with 0 external calls", async () => {
    const cachePath = await createTempUsageCachePath("paseo-usage-cache-persist-");
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const scheduler1 = createFakeScheduler();
    const initialReports = [
      makeReport("codex:work", 31, { fetchedAt: new Date(nowMs).toISOString() }),
      makeReport("claude:team", 0, {
        fetchedAt: new Date(nowMs).toISOString(),
        status: "error",
        error: "rate limited",
        lastSuccessfulPct: 68,
      }),
    ];
    const fake1 = createFakeRegistry({
      sourceIds: ["codex", "claude"],
      listReports: async (input) => {
        for (const report of initialReports) input?.onReport?.(report);
        return initialReports;
      },
    });

    const daemon1 = new UsageCacheDaemon({
      registry: fake1.registry,
      store: createFileUsageCacheStore(cachePath, logger),
      isEnabled: () => true,
      now: () => nowMs,
      schedule: scheduler1.schedule,
      logger,
    });
    daemon1.start();
    const cold = await daemon1.listReports();
    expect(cold).toEqual(initialReports);
    expect(fake1.calls).toHaveLength(1);
    await daemon1.close();

    // Restart with a fresh UsageCacheDaemon reading from disk.
    nowMs += 60_000;
    const scheduler2 = createFakeScheduler();
    const fake2 = createFakeRegistry({
      sourceIds: ["codex", "claude"],
      listReports: async () => {
        throw new Error("fresh persisted cache must not probe externally");
      },
    });
    const daemon2 = new UsageCacheDaemon({
      registry: fake2.registry,
      store: createFileUsageCacheStore(cachePath, logger),
      isEnabled: () => true,
      now: () => nowMs,
      schedule: scheduler2.schedule,
      logger,
    });
    daemon2.start();
    await daemon2.flush();

    const streamed: string[] = [];
    const start = performance.now();
    const cached = await daemon2.listReports({ onReport: (entry) => streamed.push(entry.id) });
    const elapsedMs = performance.now() - start;

    expect(cached).toEqual(initialReports);
    expect(streamed).toEqual(["codex:work", "claude:team"]);
    expect(cached[1]?.lastSuccessful?.report.windows[0]?.usedPct).toBe(68);
    expect(fake2.calls).toHaveLength(0);
    expect(elapsedMs).toBeLessThan(1);

    const legacy = await daemon2.listLegacyUsage();
    expect(legacy.providers).toHaveLength(2);
    expect(fake2.calls).toHaveLength(0);

    await daemon2.close();
  });

  test("serves stale snapshot immediately after 5 minutes while coalescing Singleflight background refresh and pushing changes", async () => {
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const scheduler = createFakeScheduler();
    const seededReport = makeReport("codex:work", 20, { fetchedAt: new Date(nowMs).toISOString() });
    const seeded: PersistedUsageCacheSnapshot = {
      version: 1,
      updatedAt: new Date(nowMs).toISOString(),
      lastHostRefreshAt: nowMs,
      hostReportIds: ["codex:work"],
      reports: { "codex:work": seededReport },
    };

    let releaseRefresh!: (entries: UsageReportEntry[]) => void;
    const pendingRefresh = new Promise<UsageReportEntry[]>((resolve) => {
      releaseRefresh = resolve;
    });
    const fake = createFakeRegistry({
      sourceIds: ["codex"],
      listReports: () => pendingRefresh,
    });

    const daemon = new UsageCacheDaemon({
      registry: fake.registry,
      store: createInMemoryUsageCacheStore(seeded),
      isEnabled: () => true,
      now: () => nowMs,
      schedule: scheduler.schedule,
      logger,
    });
    const pushed: UsageReportEntry[] = [];
    daemon.subscribe((entry) => pushed.push(entry));
    daemon.start();
    await daemon.flush();

    // Advance past 5-minute TTL.
    nowMs += DEFAULT_USAGE_REFRESH_INTERVAL_MS;

    const start = performance.now();
    const [first, second] = await Promise.all([daemon.listReports(), daemon.listReports()]);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(2);
    expect(first).toEqual([seededReport]);
    expect(second).toEqual([seededReport]);
    // Both concurrent stale reads coalesced into one Singleflight background refresh.
    expect(fake.calls).toHaveLength(1);
    expect(pushed).toEqual([]);

    const updated = makeReport("codex:work", 55, { fetchedAt: new Date(nowMs).toISOString() });
    releaseRefresh([updated]);
    await daemon.waitForBackgroundRefreshes();

    expect(pushed).toEqual([updated]);
    expect(await daemon.listReports()).toEqual([updated]);
    expect(fake.calls).toHaveLength(1);

    await daemon.close();
  });

  test("forced refresh streams live updates, updates cache, and backs off exponentially on background errors", async () => {
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const scheduler = createFakeScheduler();
    let attempt = 0;

    const fake = createFakeRegistry({
      sourceIds: ["codex"],
      listReports: async (input) => {
        attempt += 1;
        if (attempt === 2 || attempt === 3) {
          throw new Error("vendor 503");
        }
        const entry = makeReport("codex:work", attempt * 10, {
          fetchedAt: new Date(nowMs).toISOString(),
        });
        input?.onReport?.(entry);
        return [entry];
      },
    });

    const daemon = new UsageCacheDaemon({
      registry: fake.registry,
      store: createInMemoryUsageCacheStore(),
      isEnabled: () => true,
      now: () => nowMs,
      schedule: scheduler.schedule,
      logger,
    });
    daemon.start();

    const streamed: number[] = [];
    const forced = await daemon.listReports({
      forceRefresh: true,
      onReport: (entry) => {
        if (entry.report.status === "available") {
          streamed.push(entry.report.windows[0]?.usedPct ?? -1);
        }
      },
    });
    expect(streamed).toEqual([10]);
    expect(forced[0]?.report.status).toBe("available");
    expect(scheduler.activeTasks().at(-1)?.delayMs).toBe(300_000);

    // First background failure -> 30s backoff.
    nowMs += 300_000;
    scheduler.activeTasks()[0]?.run();
    await daemon.waitForBackgroundRefreshes();
    expect(scheduler.activeTasks().at(-1)?.delayMs).toBe(30_000);

    // Second consecutive failure -> 60s backoff.
    nowMs += 30_000;
    scheduler.activeTasks()[0]?.run();
    await daemon.waitForBackgroundRefreshes();
    expect(scheduler.activeTasks().at(-1)?.delayMs).toBe(60_000);

    // Recovery -> resets back to 5-minute interval.
    nowMs += 60_000;
    scheduler.activeTasks()[0]?.run();
    await daemon.waitForBackgroundRefreshes();
    expect(scheduler.activeTasks().at(-1)?.delayMs).toBe(300_000);
    expect(await daemon.listReports()).toMatchObject([
      { id: "codex:work", report: { status: "available", windows: [{ usedPct: 40 }] } },
    ]);

    await daemon.close();
  });

  test("stops completely when Check usage is disabled and refuses all requests with zero discovery or fetches", async () => {
    const logger = createTestLogger();
    let enabled = false;
    const nowMs = 1_700_000_000_000;
    const scheduler = createFakeScheduler();
    const fake = createFakeRegistry({
      sourceIds: ["codex"],
      listReports: async () => [makeReport("codex:work", 15)],
    });

    const daemon = new UsageCacheDaemon({
      registry: fake.registry,
      store: createInMemoryUsageCacheStore(),
      isEnabled: () => enabled,
      now: () => nowMs,
      schedule: scheduler.schedule,
      logger,
    });
    daemon.start();

    expect(scheduler.activeTasks()).toHaveLength(0);
    await expect(daemon.listReports()).rejects.toThrow("Usage is off on this host.");
    await expect(daemon.listReports({ forceRefresh: true })).rejects.toThrow(
      "Usage is off on this host.",
    );
    await expect(daemon.listLegacyUsage()).rejects.toThrow("Usage is off on this host.");
    expect(fake.calls).toHaveLength(0);

    // Turn Check usage ON -> requests succeed and periodic timer arms.
    enabled = true;
    daemon.setEnabled(true);
    expect(await daemon.listReports()).toHaveLength(1);
    expect(fake.calls).toHaveLength(1);
    expect(scheduler.activeTasks()).toHaveLength(1);

    // Turn Check usage OFF -> active timer is immediately canceled and requests reject with 0 calls.
    enabled = false;
    daemon.setEnabled(false);
    expect(scheduler.activeTasks()).toHaveLength(0);
    await expect(daemon.listReports()).rejects.toThrow("Usage is off on this host.");
    expect(fake.calls).toHaveLength(1);

    await daemon.close();
  });

  test("never probes or serves unregistered Antigravity entries from legacy persisted cache", async () => {
    const logger = createTestLogger();
    const nowMs = 1_700_000_000_000;
    const scheduler = createFakeScheduler();
    const seeded: PersistedUsageCacheSnapshot = {
      version: 1,
      updatedAt: new Date(nowMs).toISOString(),
      lastHostRefreshAt: nowMs,
      hostReportIds: ["codex:work", "antigravity:default"],
      reports: {
        "codex:work": makeReport("codex:work", 12, { fetchedAt: new Date(nowMs).toISOString() }),
        "antigravity:default": makeReport("antigravity:default", 99, {
          fetchedAt: new Date(nowMs).toISOString(),
        }),
      },
    };
    const fake = createFakeRegistry({
      sourceIds: ["codex"],
      listReports: async () => [makeReport("codex:work", 12)],
    });

    const daemon = new UsageCacheDaemon({
      registry: fake.registry,
      store: createInMemoryUsageCacheStore(seeded),
      isEnabled: () => true,
      now: () => nowMs,
      schedule: scheduler.schedule,
      logger,
    });
    daemon.start();
    await daemon.flush();

    const reports = await daemon.listReports();
    expect(reports.map((entry) => entry.id)).toEqual(["codex:work"]);
    expect(fake.calls).toHaveLength(0);

    await daemon.close();
  });

  test("preserves early observed updates and untouched disk reports across cold-start hydration with 0o600 permissions", async () => {
    const cachePath = await createTempUsageCachePath("paseo-usage-cold-interleave-");
    const logger = createTestLogger();
    const nowMs = 1_700_000_000_000;
    const initial = [
      makeReport("codex:work", 20, { fetchedAt: new Date(nowMs).toISOString() }),
      makeReport("claude:team", 40, { fetchedAt: new Date(nowMs).toISOString() }),
    ];

    const fake1 = createFakeRegistry({
      sourceIds: ["codex", "claude"],
      listReports: async () => initial,
    });
    const daemon1 = new UsageCacheDaemon({
      registry: fake1.registry,
      store: createFileUsageCacheStore(cachePath, logger),
      isEnabled: () => true,
      now: () => nowMs,
      schedule: createFakeScheduler().schedule,
      logger,
    });
    daemon1.start();
    await daemon1.listReports();
    await daemon1.close();

    // Restart cold and push an observed update for codex:work BEFORE disk hydration settles.
    const fake2 = createFakeRegistry({
      sourceIds: ["codex", "claude"],
      listReports: async () => {
        throw new Error("should serve hydrated snapshot without probing");
      },
    });
    const daemon2 = new UsageCacheDaemon({
      registry: fake2.registry,
      store: createFileUsageCacheStore(cachePath, logger),
      isEnabled: () => true,
      now: () => nowMs + 10_000,
      schedule: createFakeScheduler().schedule,
      logger,
    });
    daemon2.start();
    const updatedCodex = makeReport("codex:work", 88, {
      fetchedAt: new Date(nowMs + 10_000).toISOString(),
    });
    fake2.emitObserved(updatedCodex);
    await daemon2.flush();

    const merged = await daemon2.listReports();
    expect(merged).toEqual([updatedCodex, initial[1]]);
    expect(fake2.calls).toHaveLength(0);

    if (process.platform !== "win32") {
      const info = await stat(cachePath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    await daemon2.close();
  });
});
