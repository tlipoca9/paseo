import pino from "pino";
import { expect, test } from "vitest";
import type { SessionOutboundMessage } from "../../messages.js";
import { UsageSourceRegistry } from "../../plugins/usage-sources/index.js";
import {
  UsageCacheDaemon,
  createInMemoryUsageCacheStore,
} from "../../plugins/usage-sources/cache-daemon.js";
import { UsageSession } from "./usage-session.js";

test("lists reports from usage sources", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const requested: Array<{ forceRefresh?: boolean; reportIds?: string[] }> = [];
  const entry = {
    id: "fixture:one",
    account: {},
    fetchedAt: "2026-01-01T00:00:00.000Z",
    sourceId: "fixture",
    sourceLabel: "Fixture",
    report: { status: "available" as const, windows: [] },
  };
  const usage = new UsageSession({
    isEnabled: () => true,
    emit: (message) => emitted.push(message),
    runtime: {
      async listUsageReports(options) {
        requested.push({ forceRefresh: options.forceRefresh, reportIds: options.reportIds });
        options.onReport?.(entry);
        return [entry];
      },
      async listLegacyUsage() {
        return { fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] };
      },
    },
    logger: pino({ level: "silent" }),
  });

  await usage.handleListReports({ type: "usage.list_reports.request", requestId: "list" });
  expect(requested).toEqual([{ forceRefresh: undefined, reportIds: undefined }]);
  expect(emitted).toEqual([
    { type: "usage.list_reports.update", payload: { requestId: "list", report: entry } },
    { type: "usage.list_reports.response", payload: { requestId: "list", error: null } },
  ]);
});

test("surfaces a legacy usage-list failure as an rpc_error envelope", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const usage = new UsageSession({
    isEnabled: () => true,
    emit: (message) => emitted.push(message),
    runtime: {
      async listUsageReports() {
        return [];
      },
      async listLegacyUsage(): Promise<never> {
        throw new Error("quota service down");
      },
    },
    logger: pino({ level: "silent" }),
  });
  await usage.handleLegacyList({ type: "provider.usage.list.request", requestId: "u1" });
  expect(emitted[0]).toMatchObject({
    type: "rpc_error",
    payload: { requestId: "u1", code: "provider_usage_list_failed" },
  });
});

test("request failures terminate with an error response and no updates", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const usage = new UsageSession({
    isEnabled: () => true,
    emit: (message) => emitted.push(message),
    logger: pino({ level: "silent" }),
  });
  await usage.handleListReports({ type: "usage.list_reports.request", requestId: "failed" });
  expect(emitted).toEqual([
    {
      type: "usage.list_reports.response",
      payload: { requestId: "failed", error: "Plugin runtime is unavailable" },
    },
  ]);
});

test("off rejects both protocols before runtime discovery and turning on restores reports", async () => {
  let enabled = false;
  let calls = 0;
  const emitted: SessionOutboundMessage[] = [];
  const usage = new UsageSession({
    isEnabled: () => enabled,
    emit: (message) => emitted.push(message),
    logger: pino({ level: "silent" }),
    runtime: {
      async listUsageReports() {
        calls++;
        return [];
      },
      async listLegacyUsage() {
        calls++;
        return { fetchedAt: "now", providers: [] };
      },
    },
  });
  await usage.handleListReports({ type: "usage.list_reports.request", requestId: "off" });
  await usage.handleLegacyList({ type: "provider.usage.list.request", requestId: "old" });
  expect(calls).toBe(0);
  expect(emitted[0]).toMatchObject({ payload: { error: "Usage is off on this host." } });
  expect(emitted[1]).toMatchObject({
    type: "rpc_error",
    payload: { error: "Usage is off on this host." },
  });
  enabled = true;
  await usage.handleListReports({ type: "usage.list_reports.request", requestId: "on" });
  expect(calls).toBe(1);
  expect(emitted[2]).toMatchObject({ payload: { error: null } });
});

test("UsageSession backed by UsageCacheDaemon serves non-forced reads under 1ms with 0 fetches and streams forced refreshes", async () => {
  let enabled = true;
  let nowMs = 1_700_000_000_000;
  let discoverCalls = 0;
  let fetchCalls = 0;
  const logger = pino({ level: "silent" });
  const registry = new UsageSourceRegistry(() => nowMs, 300_000, logger);
  registry.register({
    id: "codex",
    label: "Codex",
    discover: async () => {
      discoverCalls += 1;
      return [{ key: "work", label: "work", input: { token: "tok" } }];
    },
    fetch: async () => {
      fetchCalls += 1;
      return {
        status: "available",
        windows: [{ id: "five_hour", label: "5h", usedPct: fetchCalls * 15 }],
      };
    },
  });

  const daemon = new UsageCacheDaemon({
    registry,
    store: createInMemoryUsageCacheStore(),
    isEnabled: () => enabled,
    now: () => nowMs,
    schedule: () => () => {},
    logger,
  });
  daemon.start();

  const emitted: SessionOutboundMessage[] = [];
  const usage = new UsageSession({
    isEnabled: () => enabled,
    emit: (message) => emitted.push(message),
    runtime: {
      listUsageReports: (options) => daemon.listReports(options),
      listLegacyUsage: () => daemon.listLegacyUsage(),
    },
    logger,
  });

  try {
    // Initial cold fill populates persistent cache.
    await usage.handleListReports({ type: "usage.list_reports.request", requestId: "cold" });
    expect(discoverCalls).toBe(1);
    expect(fetchCalls).toBe(1);

    // Non-forced read serves from cache in < 1ms without calling discover or fetch.
    emitted.length = 0;
    const start = performance.now();
    await usage.handleListReports({ type: "usage.list_reports.request", requestId: "warm" });
    const warmElapsedMs = performance.now() - start;
    expect(warmElapsedMs).toBeLessThan(1);
    expect(discoverCalls).toBe(1);
    expect(fetchCalls).toBe(1);
    expect(emitted).toMatchObject([
      {
        type: "usage.list_reports.update",
        payload: {
          requestId: "warm",
          report: { id: "codex:work", report: { status: "available", windows: [{ usedPct: 15 }] } },
        },
      },
      { type: "usage.list_reports.response", payload: { requestId: "warm", error: null } },
    ]);

    // Forced refresh streams live updated report.
    emitted.length = 0;
    nowMs += 1_000;
    await usage.handleListReports({
      type: "usage.list_reports.request",
      requestId: "forced",
      forceRefresh: true,
    });
    expect(fetchCalls).toBe(2);
    expect(emitted).toMatchObject([
      {
        type: "usage.list_reports.update",
        payload: {
          requestId: "forced",
          report: { id: "codex:work", report: { status: "available", windows: [{ usedPct: 30 }] } },
        },
      },
      { type: "usage.list_reports.response", payload: { requestId: "forced", error: null } },
    ]);

    // Disabling host Check usage switch rejects immediately with zero probes.
    emitted.length = 0;
    enabled = false;
    daemon.setEnabled(false);
    await usage.handleListReports({
      type: "usage.list_reports.request",
      requestId: "disabled",
      forceRefresh: true,
    });
    expect(fetchCalls).toBe(2);
    expect(emitted).toEqual([
      {
        type: "usage.list_reports.response",
        payload: { requestId: "disabled", error: "Usage is off on this host." },
      },
    ]);
  } finally {
    await daemon.close();
  }
});
