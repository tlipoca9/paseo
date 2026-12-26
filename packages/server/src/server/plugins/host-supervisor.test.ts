import { EventEmitter } from "node:events";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { CircuitBreakerStore } from "./execution-tier.js";
import {
  PluginHostSupervisor,
  type ExternalPluginSpec,
  type PluginHostSupervisorHost,
  type PublishLease,
  type SupervisorTimerPort,
} from "./host-supervisor.js";
import { resolvePluginRuntimeConfig, type PluginManifest } from "./manifest.js";
import type { PluginChild } from "./runtime.js";

interface ScheduledTask {
  id: number;
  delayMs: number;
  callback: () => void;
  cancelled: boolean;
}

function createFakeTimers() {
  let nextId = 1;
  let nowMs = 1_000;
  const tasks = new Map<number, ScheduledTask>();
  const port: SupervisorTimerPort = {
    setTimeout(callback, delayMs) {
      const id = nextId++;
      tasks.set(id, { id, delayMs, callback, cancelled: false });
      return id;
    },
    clearTimeout(handle) {
      const task = tasks.get(handle);
      if (!task) return;
      task.cancelled = true;
      tasks.delete(handle);
    },
  };
  return {
    port,
    clock: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    pendingCount: () => tasks.size,
    delays: () => [...tasks.values()].map((task) => task.delayMs),
    fireAll: () => {
      const current = [...tasks.values()];
      tasks.clear();
      for (const task of current) {
        if (!task.cancelled) task.callback();
      }
    },
  };
}

function makeFakeChild(): PluginChild {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    connected: true,
    killed: false,
    pid: 4242,
    send: () => true,
    kill: () => true,
    disconnect: () => undefined,
  }) as unknown as PluginChild;
}

function makeLazySpec(input: {
  pluginId: string;
  activationEvents: string[];
  idleUnloadMs?: number;
  clientBundle?: string;
  canPublish?: () => boolean;
}): ExternalPluginSpec {
  const manifest: PluginManifest = {
    id: input.pluginId,
    name: `Plugin ${input.pluginId}`,
    runtime: {
      activationEvents: input.activationEvents,
      ...(input.idleUnloadMs !== undefined ? { idleUnloadMs: input.idleUnloadMs } : {}),
    },
  };
  return {
    pluginId: input.pluginId,
    directory: `/plugins/${input.pluginId}`,
    manifest,
    runtimeConfig: resolvePluginRuntimeConfig(manifest.runtime),
    clientBundle: input.clientBundle ?? `client(${input.pluginId})`,
    clientBundleHash: `hash-${input.pluginId}`,
    serverBundle: `server(${input.pluginId})`,
    serverBytecode: null,
    hasNativeAddon: false,
    canPublish: input.canPublish ?? (() => true),
  };
}

function createHarness(overrides: {
  timers?: ReturnType<typeof createFakeTimers>;
  launchWithLease?: PluginHostSupervisorHost["launchWithLease"];
  isPluginBusy?: (pluginId: string) => boolean;
} = {}) {
  const timers = overrides.timers ?? createFakeTimers();
  const activePlugins = new Map<string, { child: PluginChild; spec: ExternalPluginSpec }>();
  const disposedStale: ExternalPluginSpec[] = [];
  const unloadedIds: string[] = [];
  const logs: Array<{ pluginId: string; stream: string; message: string }> = [];
  const circuitBreaker = new CircuitBreakerStore({ clock: timers.clock });

  const host: PluginHostSupervisorHost = {
    hasActivePlugin: (id) => activePlugins.has(id),
    activePluginIds: () => new Set(activePlugins.keys()),
    getActivePid: (id) => activePlugins.get(id)?.child.pid ?? null,
    getActiveTierHint: () => null,
    getActiveHookPlugins: () => [],
    dispatchHook: async () => undefined,
    isPluginBusy: overrides.isPluginBusy ?? (() => false),
    launchWithLease:
      overrides.launchWithLease ??
      (async ({ spec, child, lease }) => {
        if (!lease.canCommit()) {
          disposedStale.push(spec);
          return false;
        }
        activePlugins.set(spec.pluginId, { child, spec });
        return true;
      }),
    unloadIdlePlugin: async (id) => {
      activePlugins.delete(id);
      unloadedIds.push(id);
    },
    prepareRecovery: (id) => {
      const active = activePlugins.get(id);
      if (!active) return null;
      return { child: active.child, waitForSessionClose: async () => undefined };
    },
    failRecovery: (id) => {
      activePlugins.delete(id);
    },
    appendLog: (pluginId, stream, message) => logs.push({ pluginId, stream, message }),
    trackPendingEvent: () => undefined,
  };

  const supervisor = new PluginHostSupervisor({
    logger: pino({ level: "silent" }),
    daemonVersion: "0.18.2",
    host,
    spawnChild: makeFakeChild,
    useCustomChildSpawner: true,
    circuitBreakerStore: circuitBreaker,
    timers: timers.port,
    clock: timers.clock,
  });

  return { supervisor, activePlugins, disposedStale, unloadedIds, logs, timers, circuitBreaker };
}

describe("PluginHostSupervisor", () => {
  it("indexes dormant hook, rpc, provider, and usageSource declarations and lists dormant catalog/stubs", () => {
    const { supervisor } = createHarness();
    supervisor.registerLazy(
      makeLazySpec({
        pluginId: "retry",
        activationEvents: ["onHook:agent.turn.finish.before", "onRpc:retry.status"],
      }),
    );
    supervisor.registerLazy(
      makeLazySpec({
        pluginId: "acme",
        activationEvents: ["onProvider:acme-ai", "onUsageSource:acme-usage"],
      }),
    );

    expect(supervisor.isDormant("retry")).toBe(true);
    expect(supervisor.hasDormantHook("agent.turn.finish.before")).toBe(true);
    expect(supervisor.hasDormantHook("agent.created")).toBe(false);
    expect(supervisor.getDormantHookPlugins("agent.turn.finish.before")).toEqual(["retry"]);
    expect(supervisor.matchesTrigger("retry", { kind: "rpc", target: "retry.status" })).toBe(true);
    expect(supervisor.matchesTrigger("retry", { kind: "rpc", target: "other" })).toBe(false);
    expect(supervisor.matchesTrigger("acme", { kind: "provider", target: "acme-ai" })).toBe(true);
    expect(supervisor.matchesTrigger("acme", { kind: "usage", target: "acme-usage" })).toBe(true);

    expect(supervisor.listDormantCatalog()).toEqual([
      {
        id: "acme",
        clientBundle: "client(acme)",
        clientBundleHash: "hash-acme",
        requirements: undefined,
      },
      {
        id: "retry",
        clientBundle: "client(retry)",
        clientBundleHash: "hash-retry",
        requirements: undefined,
      },
    ]);
    expect(supervisor.listDormantProviders("acme")).toEqual([
      { id: "acme-ai", label: "Plugin acme" },
    ]);
    expect(supervisor.listDormantUsageSources("acme")).toEqual([
      { id: "acme-usage", label: "Plugin acme" },
    ]);
  });

  it("coalesces concurrent lazy activations via singleflight and recovers cleanly after a transient boot failure", async () => {
    let launchCalls = 0;
    const firstLaunchStarted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let failNext = false;
    const activeMap = new Map<string, boolean>();

    const harness = createHarness({
      launchWithLease: async ({ spec, lease }) => {
        launchCalls += 1;
        firstLaunchStarted.resolve();
        await gate.promise;
        if (failNext) throw new Error("transient boot failure");
        if (!lease.canCommit()) return false;
        activeMap.set(spec.pluginId, true);
        harness.activePlugins.set(spec.pluginId, { child: makeFakeChild(), spec });
        return true;
      },
    });

    harness.supervisor.registerLazy(
      makeLazySpec({ pluginId: "share", activationEvents: ["onRpc:share.create"] }),
    );

    const p1 = harness.supervisor.ensureActivated("share", { kind: "rpc", target: "share.create" });
    const p2 = harness.supervisor.ensureActivated("share", { kind: "rpc", target: "share.create" });
    const p3 = harness.supervisor.ensureActivated("share", { kind: "rpc", target: "share.create" });
    await firstLaunchStarted.promise;
    expect(launchCalls).toBe(1);

    gate.resolve();
    await Promise.all([p1, p2, p3]);
    expect(harness.supervisor.getExecutionState("share").status).toBe("active");

    // Re-register dormant and fail once, then retry cleanly.
    harness.activePlugins.delete("share");
    harness.supervisor.registerLazy(
      makeLazySpec({ pluginId: "share", activationEvents: ["onRpc:share.create"] }),
    );
    failNext = true;
    await expect(
      harness.supervisor.ensureActivated("share", { kind: "rpc", target: "share.create" }),
    ).rejects.toThrow("transient boot failure");
    expect(harness.supervisor.getExecutionState("share").status).toBe("dormant");

    failNext = false;
    await harness.supervisor.ensureActivated("share", { kind: "rpc", target: "share.create" });
    expect(launchCalls).toBe(3);
    expect(harness.supervisor.getExecutionState("share").status).toBe("active");
  });

  it("enforces unified monotonic generation publish lease on concurrent unregister + re-register during lazy activation", async () => {
    const bootStarted = Promise.withResolvers<void>();
    const allowBootFinish = Promise.withResolvers<void>();
    const observedLeases: PublishLease[] = [];
    let staleStoppedCount = 0;

    const harness = createHarness({
      launchWithLease: async ({ spec, child, lease }) => {
        observedLeases.push(lease);
        bootStarted.resolve();
        await allowBootFinish.promise;
        // Runtime checks lease.canCommit() atomically right before plugins.set()!
        if (!lease.canCommit()) {
          staleStoppedCount += 1;
          return false;
        }
        harness.activePlugins.set(spec.pluginId, { child, spec });
        return true;
      },
    });

    const v1 = makeLazySpec({
      pluginId: "reloading-plugin",
      activationEvents: ["onRpc:op"],
      clientBundle: "client-v1",
    });
    harness.supervisor.registerLazy(v1);

    // Start lazy activation of v1.
    const activationPromise = harness.supervisor.ensureActivated("reloading-plugin", {
      kind: "rpc",
      target: "op",
    });
    await bootStarted.promise;

    // While v1 is still booting: unregister and immediately re-register v2 as dormant!
    harness.supervisor.unregisterPlugin("reloading-plugin");
    const v2 = makeLazySpec({
      pluginId: "reloading-plugin",
      activationEvents: ["onRpc:op"],
      clientBundle: "client-v2",
    });
    harness.supervisor.registerLazy(v2);

    // Let stale v1 finish booting -> lease.canCommit() MUST be false, stale instance disposed, NEVER published!
    allowBootFinish.resolve();
    await expect(activationPromise).rejects.toThrow("Plugin start cancelled");

    expect(observedLeases).toHaveLength(1);
    expect(observedLeases[0]!.canCommit()).toBe(false);
    expect(staleStoppedCount).toBe(1);
    expect(harness.activePlugins.has("reloading-plugin")).toBe(false);
    // v2 dormant state MUST remain completely intact!
    expect(harness.supervisor.getExecutionState("reloading-plugin").status).toBe("dormant");
    expect(harness.supervisor.listDormantCatalog()).toEqual([
      {
        id: "reloading-plugin",
        clientBundle: "client-v2",
        clientBundleHash: "hash-reloading-plugin",
        requirements: undefined,
      },
    ]);
  });

  it("cancels in-flight crash recovery cleanly when unregisterPlugin bumps generation mid-recovery", async () => {
    const recoveryStarted = Promise.withResolvers<void>();
    const allowRecoveryFinish = Promise.withResolvers<void>();
    let discardedReplacements = 0;

    const harness = createHarness({
      launchWithLease: async ({ spec, child, lease }) => {
        recoveryStarted.resolve();
        await allowRecoveryFinish.promise;
        if (!lease.canCommit()) {
          discardedReplacements += 1;
          return false;
        }
        harness.activePlugins.set(spec.pluginId, { child, spec });
        return true;
      },
    });

    const spec = makeLazySpec({ pluginId: "recover-me", activationEvents: ["onStartup"] });
    const recoveryPromise = harness.supervisor.scheduleRecovery("recover-me", {
      spec,
      waitForSessionClose: async () => undefined,
    });
    await recoveryStarted.promise;

    // Unregister while recovery is launching replacement.
    harness.supervisor.unregisterPlugin("recover-me");
    allowRecoveryFinish.resolve();
    await recoveryPromise;

    expect(discardedReplacements).toBe(1);
    expect(harness.activePlugins.has("recover-me")).toBe(false);
    expect(harness.supervisor.getExecutionState("recover-me").status).toBe("stopped");
  });

  it("blocks idle unload across all 5 busy resource dimensions and unloads once idle", async () => {
    const timers = createFakeTimers();
    const busyFlags = {
      pendingRequest: false,
      subscription: false,
      providerConnection: false,
      tunnelExposure: false,
      sessionAttachment: false,
    };
    const isAnyBusy = () =>
      busyFlags.pendingRequest ||
      busyFlags.subscription ||
      busyFlags.providerConnection ||
      busyFlags.tunnelExposure ||
      busyFlags.sessionAttachment;

    const harness = createHarness({ timers, isPluginBusy: isAnyBusy });
    harness.supervisor.registerLazy(
      makeLazySpec({
        pluginId: "busy-check",
        activationEvents: ["onRpc:ping"],
        idleUnloadMs: 5_000,
      }),
    );
    await harness.supervisor.ensureActivated("busy-check", { kind: "rpc", target: "ping" });
    expect(harness.supervisor.getExecutionState("busy-check").status).toBe("active");

    // Verify EACH of the 5 busy states independently prevents idle unload!
    for (const key of Object.keys(busyFlags) as Array<keyof typeof busyFlags>) {
      busyFlags[key] = true;
      timers.advance(5_000);
      timers.fireAll();
      await Promise.resolve();
      expect(harness.unloadedIds, `busy flag "${key}" must block idle unload`).toEqual([]);
      expect(harness.supervisor.getExecutionState("busy-check").status).toBe("active");
      busyFlags[key] = false;
    }

    // Once all 5 resources are idle and idleUnloadMs elapses -> unloads cleanly back to dormant!
    timers.advance(5_000);
    timers.fireAll();
    await Promise.resolve();
    expect(harness.unloadedIds).toEqual(["busy-check"]);
    expect(harness.supervisor.getExecutionState("busy-check").status).toBe("dormant");
  });

  it("tracks circuit-breaker crash strikes and resets cleanly via resetCircuitBreaker", () => {
    const { supervisor } = createHarness();
    expect(supervisor.isCircuitBreakerDowngraded("flaky")).toBe(false);

    expect(supervisor.recordCrash("flaky").downgraded).toBe(false);
    expect(supervisor.recordCrash("flaky").downgraded).toBe(false);
    const third = supervisor.recordCrash("flaky");
    expect(third.downgraded).toBe(true);
    expect(third.newlyDowngraded).toBe(true);
    expect(supervisor.isCircuitBreakerDowngraded("flaky")).toBe(true);

    expect(supervisor.resetCircuitBreaker("flaky")).toBe(true);
    expect(supervisor.isCircuitBreakerDowngraded("flaky")).toBe(false);
  });
});
