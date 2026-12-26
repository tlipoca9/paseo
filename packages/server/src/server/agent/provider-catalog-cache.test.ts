import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type {
  AgentDraftControls,
  AgentOptionControl,
  AgentSlashCommand,
} from "./agent-sdk-types.js";
import {
  DEFAULT_PROVIDER_CATALOG_COLD_PROBE_TIMEOUT_MS,
  DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS,
  ProviderCatalogCache,
  buildProviderCatalogSwrKey,
  classifySwrFreshness,
  type ProviderCatalogChangeEvent,
  type ProviderCatalogSwrKey,
} from "./provider-catalog-cache.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempCachePath(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, "cache", "provider-catalogs.json");
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_COMMANDS: AgentSlashCommand[] = [
  { name: "plan", description: "Create a plan", argumentHint: "", kind: "command" },
  { name: "review", description: "Review code", argumentHint: "<target>", kind: "skill" },
];

const UPDATED_COMMANDS: AgentSlashCommand[] = [
  ...SAMPLE_COMMANDS,
  { name: "ship", description: "Ship changes", argumentHint: "", kind: "skill" },
];

const SAMPLE_CONTROL: AgentOptionControl = {
  type: "select",
  key: "fast",
  label: "Fast",
  description: "Cursor fast mode",
  choices: [
    { value: "false", label: "Off" },
    { value: "true", label: "Fast" },
  ],
};

const SAMPLE_CONTROLS: AgentDraftControls = {
  controls: [SAMPLE_CONTROL],
  options: { fast: "false" },
};

const UPDATED_CONTROLS: AgentDraftControls = {
  controls: [SAMPLE_CONTROL],
  options: { fast: "true" },
};

describe("ProviderCatalogCache pure SWR helpers", () => {
  test("classifies freshness against soft TTL boundary and handles invalid timestamps", () => {
    expect(DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS).toBe(10 * 60_000);
    expect(DEFAULT_PROVIDER_CATALOG_COLD_PROBE_TIMEOUT_MS).toBe(2_000);

    expect(classifySwrFreshness({ fetchedAtMs: 1_000, nowMs: 1_000, softTtlMs: 600_000 })).toBe(
      "fresh",
    );
    expect(classifySwrFreshness({ fetchedAtMs: 1_000, nowMs: 600_999, softTtlMs: 600_000 })).toBe(
      "fresh",
    );
    expect(classifySwrFreshness({ fetchedAtMs: 1_000, nowMs: 601_000, softTtlMs: 600_000 })).toBe(
      "stale",
    );
    expect(
      classifySwrFreshness({ fetchedAtMs: Number.NaN, nowMs: 1_000, softTtlMs: 600_000 }),
    ).toBe("stale");
  });

  test("isolates keys across provider, cwd, providerVersion, and configFingerprint", () => {
    const base: ProviderCatalogSwrKey = {
      provider: "cursor",
      cwd: "/repo/a",
      providerVersion: "1.0.0",
      configFingerprint: "cfg-1",
    };
    expect(buildProviderCatalogSwrKey(base)).toBe(buildProviderCatalogSwrKey({ ...base }));
    expect(buildProviderCatalogSwrKey({ ...base, cwd: "/repo/b" })).not.toBe(
      buildProviderCatalogSwrKey(base),
    );
    expect(buildProviderCatalogSwrKey({ ...base, providerVersion: "1.1.0" })).not.toBe(
      buildProviderCatalogSwrKey(base),
    );
    expect(buildProviderCatalogSwrKey({ ...base, configFingerprint: "cfg-2" })).not.toBe(
      buildProviderCatalogSwrKey(base),
    );
  });
});

describe("ProviderCatalogCache persistent SWR commands and controls", () => {
  test("persists commands and controls across restarts and serves warm hits under 1ms with 0 probes", async () => {
    const cachePath = await createTempCachePath("paseo-catalog-swr-persist-");
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const key: ProviderCatalogSwrKey = {
      provider: "cursor",
      cwd: "/workspace/app",
      providerVersion: "v1",
      configFingerprint: "fp1",
    };

    const cache1 = new ProviderCatalogCache(cachePath, logger, { now: () => nowMs });
    let commandProbes = 0;
    let controlProbes = 0;
    const coldCommands = await cache1.readCommands(key, async () => {
      commandProbes += 1;
      return SAMPLE_COMMANDS;
    });
    const coldControls = await cache1.readControls(key, async () => {
      controlProbes += 1;
      return SAMPLE_CONTROLS;
    });

    expect(coldCommands).toEqual({
      value: SAMPLE_COMMANDS,
      fetchedAt: new Date(nowMs).toISOString(),
      status: "probed",
      revalidating: false,
    });
    expect(coldControls).toEqual({
      value: SAMPLE_CONTROLS,
      fetchedAt: new Date(nowMs).toISOString(),
      status: "probed",
      revalidating: false,
    });
    expect(commandProbes).toBe(1);
    expect(controlProbes).toBe(1);
    await cache1.flush();

    // Restart with a fresh instance reading from the same disk file.
    nowMs += 60_000;
    const cache2 = new ProviderCatalogCache(cachePath, logger, { now: () => nowMs });
    await cache2.flush();

    const startCommands = performance.now();
    const warmCommands = await cache2.readCommands(key, async () => {
      commandProbes += 1;
      return UPDATED_COMMANDS;
    });
    const commandHitMs = performance.now() - startCommands;

    const startControls = performance.now();
    const warmControls = await cache2.readControls(key, async () => {
      controlProbes += 1;
      return UPDATED_CONTROLS;
    });
    const controlHitMs = performance.now() - startControls;

    expect(warmCommands).toEqual({
      value: SAMPLE_COMMANDS,
      fetchedAt: new Date(1_700_000_000_000).toISOString(),
      status: "fresh",
      revalidating: false,
    });
    expect(warmControls).toEqual({
      value: SAMPLE_CONTROLS,
      fetchedAt: new Date(1_700_000_000_000).toISOString(),
      status: "fresh",
      revalidating: false,
    });
    expect(commandProbes).toBe(1);
    expect(controlProbes).toBe(1);
    expect(commandHitMs).toBeLessThan(1);
    expect(controlHitMs).toBeLessThan(1);
  });

  test("serves stale snapshot immediately after 10-min soft TTL, coalesces background revalidation via Singleflight, and notifies only on change", async () => {
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const cache = new ProviderCatalogCache(null, logger, { now: () => nowMs });
    const key: ProviderCatalogSwrKey = {
      provider: "cursor",
      cwd: "/workspace/app",
      providerVersion: "v1",
      configFingerprint: "fp1",
    };

    cache.writeCommands(key, SAMPLE_COMMANDS);
    cache.writeControls(key, SAMPLE_CONTROLS);

    const events: ProviderCatalogChangeEvent[] = [];
    const unsubscribe = cache.subscribe((event) => events.push(event));

    // Advance past 10-minute soft TTL.
    nowMs += DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS;
    const deferredCommands = createDeferred<AgentSlashCommand[]>();
    const deferredControls = createDeferred<AgentDraftControls>();
    let commandProbes = 0;
    let controlProbes = 0;

    // Three concurrent stale reads coalesce into one Singleflight background probe.
    const [cmd1, cmd2, cmd3] = await Promise.all([
      cache.readCommands(key, () => {
        commandProbes += 1;
        return deferredCommands.promise;
      }),
      cache.readCommands(key, () => {
        commandProbes += 1;
        return deferredCommands.promise;
      }),
      cache.readCommands(key, () => {
        commandProbes += 1;
        return deferredCommands.promise;
      }),
    ]);

    expect([cmd1.status, cmd2.status, cmd3.status]).toEqual(["stale", "stale", "stale"]);
    expect([cmd1.revalidating, cmd2.revalidating, cmd3.revalidating]).toEqual([true, true, true]);
    expect(cmd1.value).toEqual(SAMPLE_COMMANDS);
    expect(commandProbes).toBe(1);

    const [ctrl1, ctrl2] = await Promise.all([
      cache.readControls(key, () => {
        controlProbes += 1;
        return deferredControls.promise;
      }),
      cache.readControls(key, () => {
        controlProbes += 1;
        return deferredControls.promise;
      }),
    ]);
    expect([ctrl1.status, ctrl2.status]).toEqual(["stale", "stale"]);
    expect(ctrl1.value).toEqual(SAMPLE_CONTROLS);
    expect(controlProbes).toBe(1);

    // Commands change -> event emitted; controls unchanged -> no event emitted.
    deferredCommands.resolve(UPDATED_COMMANDS);
    deferredControls.resolve(SAMPLE_CONTROLS);
    await cache.waitForRevalidations();

    expect(events).toEqual([
      {
        kind: "commands",
        provider: "cursor",
        key: buildProviderCatalogSwrKey(key),
        commands: UPDATED_COMMANDS,
        fetchedAt: new Date(nowMs).toISOString(),
      },
    ]);

    // Subsequent read sees fresh updated commands with 0 new probes.
    const freshAfter = await cache.readCommands(key, async () => {
      commandProbes += 1;
      return [];
    });
    expect(freshAfter.status).toBe("fresh");
    expect(freshAfter.value).toEqual(UPDATED_COMMANDS);
    expect(commandProbes).toBe(1);

    unsubscribe();
  });

  test("caps cold probe wait at timeout, returns empty refreshing result, and populates cache once background probe settles", async () => {
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const cache = new ProviderCatalogCache(null, logger, {
      now: () => nowMs,
      coldProbeTimeoutMs: 25,
    });
    const key: ProviderCatalogSwrKey = {
      provider: "cursor",
      cwd: "/workspace/slow",
      providerVersion: "v1",
      configFingerprint: "fp1",
    };

    const events: ProviderCatalogChangeEvent[] = [];
    cache.subscribe((event) => events.push(event));

    const slowCommands = createDeferred<AgentSlashCommand[]>();
    let commandProbes = 0;
    const first = await cache.readCommands(key, () => {
      commandProbes += 1;
      return slowCommands.promise;
    });

    expect(first).toEqual({
      value: [],
      fetchedAt: new Date(nowMs).toISOString(),
      status: "refreshing",
      revalidating: true,
    });
    expect(commandProbes).toBe(1);

    // A second caller arriving while the already-timed-out probe is still running does not wait again.
    const secondStart = performance.now();
    const second = await cache.readCommands(key, () => {
      commandProbes += 1;
      return slowCommands.promise;
    });
    expect(performance.now() - secondStart).toBeLessThan(10);
    expect(second.status).toBe("refreshing");
    expect(second.value).toEqual([]);
    expect(commandProbes).toBe(1);

    // Background probe eventually finishes -> populates cache and notifies subscribers.
    nowMs += 5_000;
    slowCommands.resolve(SAMPLE_COMMANDS);
    await cache.waitForRevalidations();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "commands", commands: SAMPLE_COMMANDS });

    const after = await cache.readCommands(key, async () => {
      commandProbes += 1;
      return [];
    });
    expect(after.status).toBe("fresh");
    expect(after.value).toEqual(SAMPLE_COMMANDS);
    expect(commandProbes).toBe(1);

    // Controls cold timeout preserves both fallbackControls and fallbackOptions, and settles cleanly on late error.
    const slowControls = createDeferred<AgentDraftControls>();
    const controlsTimeout = await cache.readControls(key, () => slowControls.promise, {
      fallbackControls: SAMPLE_CONTROLS.controls,
      fallbackOptions: { fast: "true" },
    });
    expect(controlsTimeout).toEqual({
      value: { controls: SAMPLE_CONTROLS.controls, options: { fast: "true" } },
      fetchedAt: new Date(nowMs).toISOString(),
      status: "refreshing",
      revalidating: true,
    });
    slowControls.reject(new Error("late probe failure"));
    await cache.waitForRevalidations();
  });

  test("invalidateProviderSwr clears commands/controls, keeps models/modes intact, and drops stale pre-invalidation probes", async () => {
    const logger = createTestLogger();
    let nowMs = 1_700_000_000_000;
    const cache = new ProviderCatalogCache(null, logger, { now: () => nowMs });
    const key: ProviderCatalogSwrKey = {
      provider: "cursor",
      cwd: "/workspace/app",
      providerVersion: "v1",
      configFingerprint: "fp1",
    };

    cache.set("cursor", "models-key", {
      fetchedAt: new Date(nowMs).toISOString(),
      catalog: { models: [], modes: [] },
    });
    cache.writeCommands(key, SAMPLE_COMMANDS);

    nowMs += DEFAULT_PROVIDER_CATALOG_SOFT_TTL_MS;
    const staleProbe = createDeferred<AgentSlashCommand[]>();
    const staleRead = await cache.readCommands(key, () => staleProbe.promise);
    expect(staleRead.status).toBe("stale");

    // Provider config changes while staleProbe is still in flight.
    cache.invalidateProviderSwr("cursor");

    // Stale probe finishes AFTER invalidation -> must NOT repopulate cache.
    staleProbe.resolve(SAMPLE_COMMANDS);
    await cache.waitForRevalidations();

    expect(await cache.getCommands(key)).toBeUndefined();
    expect(await cache.get("cursor", "models-key")).toBeDefined();

    // Full deleteProvider removes models/modes as well.
    cache.deleteProvider("cursor");
    expect(await cache.get("cursor", "models-key")).toBeUndefined();
  });

  test("preserves early in-memory mutations and untouched disk keys across cold-start hydration with 0o600 permissions", async () => {
    const cachePath = await createTempCachePath("paseo-catalog-cold-interleave-");
    const logger = createTestLogger();
    const nowMs = 1_700_000_000_000;
    const fetchedAt = new Date(nowMs).toISOString();

    const cursorCmdKey: ProviderCatalogSwrKey = {
      provider: "cursor",
      cwd: "/workspace/a",
      providerVersion: "v1",
      configFingerprint: "fp1",
    };
    const codexCmdKey: ProviderCatalogSwrKey = {
      provider: "codex",
      cwd: "/workspace/b",
      providerVersion: "v1",
      configFingerprint: "fp1",
    };

    const seed = new ProviderCatalogCache(cachePath, logger, { now: () => nowMs });
    seed.set("cursor", "key-a", {
      fetchedAt,
      catalog: { models: [{ provider: "cursor", id: "old-a", label: "Old A" }], modes: [] },
    });
    seed.set("cursor", "key-sibling", {
      fetchedAt,
      catalog: { models: [{ provider: "cursor", id: "sibling", label: "Sibling" }], modes: [] },
    });
    seed.set("codex", "key-b", {
      fetchedAt,
      catalog: { models: [{ provider: "codex", id: "model-b", label: "Model B" }], modes: [] },
    });
    seed.set("claude", "key-c", {
      fetchedAt,
      catalog: { models: [{ provider: "claude", id: "model-c", label: "Model C" }], modes: [] },
    });
    seed.writeCommands(cursorCmdKey, SAMPLE_COMMANDS);
    seed.writeCommands(codexCmdKey, SAMPLE_COMMANDS);
    seed.writeControls(codexCmdKey, SAMPLE_CONTROLS);
    await seed.flush();

    // Start a cold cache and mutate synchronously BEFORE hydrate() finishes reading disk.
    const cold = new ProviderCatalogCache(cachePath, logger, { now: () => nowMs + 1_000 });
    const updatedEntryA = {
      fetchedAt: new Date(nowMs + 1_000).toISOString(),
      catalog: { models: [{ provider: "cursor", id: "new-a", label: "New A" }], modes: [] },
    };
    cold.set("cursor", "key-a", updatedEntryA);
    cold.deleteProvider("claude");
    cold.writeCommands(cursorCmdKey, UPDATED_COMMANDS);
    await cold.flush();

    expect(await cold.get("cursor", "key-a")).toEqual(updatedEntryA);
    expect((await cold.get("cursor", "key-sibling"))?.catalog.models[0]?.id).toBe("sibling");
    expect((await cold.get("codex", "key-b"))?.catalog.models[0]?.id).toBe("model-b");
    expect(await cold.get("claude", "key-c")).toBeUndefined();
    expect((await cold.getCommands(cursorCmdKey))?.commands).toEqual(UPDATED_COMMANDS);
    expect((await cold.getCommands(codexCmdKey))?.commands).toEqual(SAMPLE_COMMANDS);
    expect((await cold.getControls(codexCmdKey))?.options).toEqual(SAMPLE_CONTROLS.options);

    if (process.platform !== "win32") {
      const info = await stat(cachePath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    // Reload from disk to confirm the merged state was persisted without clobbering B.
    const reloaded = new ProviderCatalogCache(cachePath, logger, { now: () => nowMs + 2_000 });
    expect(await reloaded.get("cursor", "key-a")).toEqual(updatedEntryA);
    expect((await reloaded.get("cursor", "key-sibling"))?.catalog.models[0]?.id).toBe("sibling");
    expect((await reloaded.get("codex", "key-b"))?.catalog.models[0]?.id).toBe("model-b");
    expect(await reloaded.get("claude", "key-c")).toBeUndefined();
    expect((await reloaded.getCommands(cursorCmdKey))?.commands).toEqual(UPDATED_COMMANDS);
    expect((await reloaded.getCommands(codexCmdKey))?.commands).toEqual(SAMPLE_COMMANDS);
  });
});
