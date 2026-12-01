import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CircuitBreakerStore,
  PLUGIN_CIRCUIT_BREAKER_THRESHOLD,
  PLUGIN_CIRCUIT_BREAKER_WINDOW_MS,
  attributeSharedHostCrash,
  clearPluginCircuitBreaker,
  createEmptyCircuitBreakerState,
  isPluginDowngraded,
  recordPluginCrash,
  resolveExecutionTier,
} from "./execution-tier.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("resolveExecutionTier", () => {
  it("routes plugins to Tier 1 shared host by default", () => {
    expect(
      resolveExecutionTier({
        manifestIsolation: "shared",
        hasNativeAddon: false,
        circuitBreakerDowngraded: false,
      }),
    ).toEqual({ tier: "shared", reason: "default" });
  });

  it("routes plugins declaring process isolation to Tier 2", () => {
    expect(
      resolveExecutionTier({
        manifestIsolation: "process",
        hasNativeAddon: false,
        circuitBreakerDowngraded: false,
      }),
    ).toEqual({ tier: "process", reason: "manifest" });
  });

  it("routes plugins with static native .node addons to Tier 2", () => {
    expect(
      resolveExecutionTier({
        manifestIsolation: "shared",
        hasNativeAddon: true,
        circuitBreakerDowngraded: false,
      }),
    ).toEqual({ tier: "process", reason: "native_addon" });
  });

  it("routes circuit-breaker downgraded plugins to Tier 2", () => {
    expect(
      resolveExecutionTier({
        manifestIsolation: "shared",
        hasNativeAddon: false,
        circuitBreakerDowngraded: true,
      }),
    ).toEqual({ tier: "process", reason: "circuit_breaker" });
  });

  it("prioritizes manifest > native_addon > circuit_breaker when multiple Tier 2 reasons apply", () => {
    expect(
      resolveExecutionTier({
        manifestIsolation: "process",
        hasNativeAddon: true,
        circuitBreakerDowngraded: true,
      }),
    ).toEqual({ tier: "process", reason: "manifest" });

    expect(
      resolveExecutionTier({
        manifestIsolation: "shared",
        hasNativeAddon: true,
        circuitBreakerDowngraded: true,
      }),
    ).toEqual({ tier: "process", reason: "native_addon" });
  });
});

describe("attributeSharedHostCrash", () => {
  it("blames the sole in-flight plugin", () => {
    expect(attributeSharedHostCrash(["plugin-a"])).toEqual({
      kind: "blamed",
      pluginId: "plugin-a",
    });
  });

  it("deduplicates multiple in-flight calls belonging to the same plugin", () => {
    expect(attributeSharedHostCrash(["plugin-a", "plugin-a"])).toEqual({
      kind: "blamed",
      pluginId: "plugin-a",
    });
  });

  it("returns ambiguous with sorted suspects when multiple plugins are concurrently in flight", () => {
    expect(attributeSharedHostCrash(["plugin-c", "plugin-a", "plugin-c"])).toEqual({
      kind: "ambiguous",
      suspects: ["plugin-a", "plugin-c"],
    });
  });

  it("returns unattributed when no plugins are in flight", () => {
    expect(attributeSharedHostCrash([])).toEqual({
      kind: "unattributed",
      suspects: [],
    });
  });
});

describe("plugin crash circuit breaker state machine", () => {
  it("downgrades a plugin on its 3rd attributed crash within 10 minutes", () => {
    expect(PLUGIN_CIRCUIT_BREAKER_THRESHOLD).toBe(3);
    expect(PLUGIN_CIRCUIT_BREAKER_WINDOW_MS).toBe(10 * 60 * 1000);

    const start = 1_000_000;
    const state0 = createEmptyCircuitBreakerState();

    const first = recordPluginCrash({ state: state0, pluginId: "flaky", nowMs: start });
    expect(first.crashCount).toBe(1);
    expect(first.downgraded).toBe(false);
    expect(first.newlyDowngraded).toBe(false);
    expect(isPluginDowngraded(first.nextState, "flaky")).toBe(false);

    const second = recordPluginCrash({
      state: first.nextState,
      pluginId: "flaky",
      nowMs: start + 5 * 60 * 1000,
    });
    expect(second.crashCount).toBe(2);
    expect(second.downgraded).toBe(false);
    expect(second.newlyDowngraded).toBe(false);

    const third = recordPluginCrash({
      state: second.nextState,
      pluginId: "flaky",
      nowMs: start + 10 * 60 * 1000,
    });
    expect(third.crashCount).toBe(3);
    expect(third.downgraded).toBe(true);
    expect(third.newlyDowngraded).toBe(true);
    expect(isPluginDowngraded(third.nextState, "flaky")).toBe(true);
  });

  it("prunes crashes outside the 10-minute sliding window before tripping", () => {
    const start = 2_000_000;
    const first = recordPluginCrash({
      state: createEmptyCircuitBreakerState(),
      pluginId: "flaky",
      nowMs: start,
    });
    const second = recordPluginCrash({
      state: first.nextState,
      pluginId: "flaky",
      nowMs: start + 2 * 60 * 1000,
    });
    const thirdOutsideWindow = recordPluginCrash({
      state: second.nextState,
      pluginId: "flaky",
      nowMs: start + PLUGIN_CIRCUIT_BREAKER_WINDOW_MS + 1,
    });

    expect(thirdOutsideWindow.crashCount).toBe(2);
    expect(thirdOutsideWindow.downgraded).toBe(false);
    expect(isPluginDowngraded(thirdOutsideWindow.nextState, "flaky")).toBe(false);
  });

  it("clears both crash history and downgrade status on explicit clear", () => {
    const start = 3_000_000;
    let state = createEmptyCircuitBreakerState();
    for (let index = 0; index < 3; index += 1) {
      state = recordPluginCrash({
        state,
        pluginId: "flaky",
        nowMs: start + index * 1000,
      }).nextState;
    }
    expect(isPluginDowngraded(state, "flaky")).toBe(true);

    const cleared = clearPluginCircuitBreaker(state, "flaky");
    expect(isPluginDowngraded(cleared, "flaky")).toBe(false);

    const nextCrash = recordPluginCrash({
      state: cleared,
      pluginId: "flaky",
      nowMs: start + 5_000,
    });
    expect(nextCrash.crashCount).toBe(1);
    expect(nextCrash.downgraded).toBe(false);
  });
});

describe("CircuitBreakerStore persistence", () => {
  it("persists downgrade status across restarts and clears it when reset", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-cb-store-"));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, "plugin-circuit-breaker.json");

    let now = 10_000_000;
    const store1 = new CircuitBreakerStore({ filePath, clock: () => now });
    await store1.ensureLoaded();
    expect(store1.isDowngraded("crasher")).toBe(false);

    store1.recordCrash("crasher");
    now += 1_000;
    store1.recordCrash("crasher");
    now += 1_000;
    const third = store1.recordCrash("crasher");
    await store1.flush();
    expect(third.newlyDowngraded).toBe(true);
    expect(store1.isDowngraded("crasher")).toBe(true);

    const reloaded = new CircuitBreakerStore({ filePath, clock: () => now });
    await reloaded.ensureLoaded();
    expect(reloaded.isDowngraded("crasher")).toBe(true);
    expect(reloaded.isDowngraded("healthy")).toBe(false);

    const cleared = reloaded.clear("crasher");
    await reloaded.flush();
    expect(cleared).toBe(true);
    expect(reloaded.isDowngraded("crasher")).toBe(false);

    const afterClear = new CircuitBreakerStore({ filePath, clock: () => now });
    await afterClear.ensureLoaded();
    expect(afterClear.isDowngraded("crasher")).toBe(false);
    const persistedJson = JSON.parse(await readFile(filePath, "utf8")) as {
      plugins: Record<string, unknown>;
    };
    expect(persistedJson.plugins).toEqual({});
  });

  it("recovers cleanly from a corrupted state file", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-cb-corrupt-"));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, "plugin-circuit-breaker.json");
    await writeFile(filePath, "{not valid json", "utf8");

    const store = new CircuitBreakerStore({ filePath });
    await store.ensureLoaded();
    expect(store.isDowngraded("any")).toBe(false);
    const first = store.recordCrash("any");
    await store.flush();
    expect(first.crashCount).toBe(1);
  });
});
