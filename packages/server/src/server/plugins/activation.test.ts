import { describe, expect, it } from "vitest";
import { resolvePluginRuntimeConfig, type PluginManifest } from "./manifest.js";
import {
  PluginActivationController,
  type ActivationTimerPort,
  type LazyPluginRegistration,
} from "./activation.js";

interface ScheduledTask {
  id: number;
  delayMs: number;
  callback: () => void;
  cancelled: boolean;
}

function createFakeTimerPort() {
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();
  const port: ActivationTimerPort = {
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

function makeLazyRegistration(input: {
  pluginId: string;
  activationEvents: string[];
  idleUnloadMs?: number;
  clientBundle?: string;
}): LazyPluginRegistration {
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
    canPublish: () => true,
  };
}

describe("PluginActivationController", () => {
  it("indexes hook, rpc, provider, and usageSource activation events and advertises dormant catalog entries", () => {
    const controller = new PluginActivationController();
    controller.register(
      makeLazyRegistration({
        pluginId: "retry",
        activationEvents: ["onHook:agent.turn.finish.before", "onRpc:retry.status"],
      }),
    );
    controller.register(
      makeLazyRegistration({
        pluginId: "acme",
        activationEvents: ["onProvider:acme-ai", "onUsageSource:acme-usage"],
      }),
    );

    expect(controller.isDormant("retry")).toBe(true);
    expect(controller.hasHook("agent.turn.finish.before")).toBe(true);
    expect(controller.hasHook("agent.created")).toBe(false);
    expect(controller.getPluginsForHook("agent.turn.finish.before")).toEqual(["retry"]);
    expect(controller.matchesRpc("retry", "retry.status")).toBe(true);
    expect(controller.matchesRpc("retry", "other")).toBe(false);
    expect(controller.matchesProvider("acme", "acme-ai")).toBe(true);
    expect(controller.matchesProvider("acme", "other")).toBe(false);
    expect(controller.matchesUsageSource("acme", "acme-usage")).toBe(true);
    expect(controller.matchesUsageSource("acme", "other")).toBe(false);

    expect(controller.getCatalogEntries()).toEqual([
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
    expect(controller.getProviderStubs("acme")).toEqual([{ id: "acme-ai", label: "Plugin acme" }]);
    expect(controller.getUsageSourceStubs("acme")).toEqual([
      { id: "acme-usage", label: "Plugin acme" },
    ]);
  });

  it("coalesces concurrent activations via Singleflight and retries after a failed activation", async () => {
    const controller = new PluginActivationController();
    controller.register(
      makeLazyRegistration({
        pluginId: "share",
        activationEvents: ["onRpc:share.create"],
      }),
    );

    let launchCount = 0;
    const gate = Promise.withResolvers<void>();
    const launcher = async () => {
      launchCount += 1;
      await gate.promise;
    };

    const p1 = controller.activate("share", launcher);
    const p2 = controller.activate("share", launcher);
    const p3 = controller.activate("share", launcher);
    expect(launchCount).toBe(1);

    gate.resolve();
    await Promise.all([p1, p2, p3]);
    expect(controller.isActive("share")).toBe(true);
    expect(controller.isDormant("share")).toBe(false);

    // Once active, subsequent activate calls are a no-op.
    await controller.activate("share", launcher);
    expect(launchCount).toBe(1);

    // Failed activation does not poison later retries.
    controller.markDormant("share");
    await expect(
      controller.activate("share", async () => {
        launchCount += 1;
        throw new Error("transient boot failure");
      }),
    ).rejects.toThrow("transient boot failure");
    expect(controller.isDormant("share")).toBe(true);

    await controller.activate("share", async () => {
      launchCount += 1;
    });
    expect(launchCount).toBe(3);
    expect(controller.isActive("share")).toBe(true);
  });

  it("schedules idle unload after idleUnloadMs and refuses to unload while busy", async () => {
    const timers = createFakeTimerPort();
    const controller = new PluginActivationController({ timers: timers.port });
    controller.register(
      makeLazyRegistration({
        pluginId: "share",
        activationEvents: ["onRpc:share.create"],
        idleUnloadMs: 5_000,
      }),
    );

    await controller.activate("share", async () => undefined);
    let busy = true;
    let unloadCalls = 0;

    controller.scheduleIdleUnload({
      pluginId: "share",
      isBusy: () => busy,
      onUnload: async () => {
        unloadCalls += 1;
      },
    });
    // Busy now -> no timer armed.
    expect(timers.pendingCount()).toBe(0);

    // Now idle -> timer armed with 5000ms.
    busy = false;
    controller.scheduleIdleUnload({
      pluginId: "share",
      isBusy: () => busy,
      onUnload: async () => {
        unloadCalls += 1;
      },
    });
    expect(timers.delays()).toEqual([5_000]);

    // Becomes busy right before timer fires -> unload skipped!
    busy = true;
    timers.fireAll();
    await Promise.resolve();
    expect(unloadCalls).toBe(0);
    expect(controller.isActive("share")).toBe(true);

    // Idle again and timer fires while still idle -> unloads and returns to dormant.
    busy = false;
    controller.scheduleIdleUnload({
      pluginId: "share",
      isBusy: () => busy,
      onUnload: async () => {
        unloadCalls += 1;
      },
    });
    timers.fireAll();
    await Promise.resolve();
    expect(unloadCalls).toBe(1);
    expect(controller.isDormant("share")).toBe(true);
    expect(controller.isActive("share")).toBe(false);
  });

  it("cancels idle timers and removes indexes on unregister", async () => {
    const timers = createFakeTimerPort();
    const controller = new PluginActivationController({ timers: timers.port });
    controller.register(
      makeLazyRegistration({
        pluginId: "retry",
        activationEvents: ["onHook:agent.turn.finish.before"],
        idleUnloadMs: 1_000,
      }),
    );

    await controller.activate("retry", async () => undefined);
    let unloaded = false;
    controller.scheduleIdleUnload({
      pluginId: "retry",
      isBusy: () => false,
      onUnload: async () => {
        unloaded = true;
      },
    });
    expect(timers.pendingCount()).toBe(1);

    controller.unregister("retry");
    expect(timers.pendingCount()).toBe(0);
    expect(controller.has("retry")).toBe(false);
    expect(controller.hasHook("agent.turn.finish.before")).toBe(false);
    expect(controller.getPluginsForHook("agent.turn.finish.before")).toEqual([]);
    timers.fireAll();
    await Promise.resolve();
    expect(unloaded).toBe(false);
  });
});
