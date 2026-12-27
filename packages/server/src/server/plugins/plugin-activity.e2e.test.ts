import { fork } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import { PluginActivityRegistry } from "../agent-activity/plugin-registry.js";
import { PluginRuntime, type PluginChild, type PluginPaseoSessionHost } from "./runtime.js";

const temporaryDirectories: string[] = [];
const activeRuntimes: PluginRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

async function writePluginDir(input: {
  id: string;
  manifestExtra?: Record<string, unknown>;
  serverSource: string;
}): Promise<string> {
  const dir = await makeTempDir(`paseo-plugin-activity-${input.id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id: input.id,
      requirements: { paseo: ">=0.18.0" },
      ...input.manifestExtra,
    }),
    "utf8",
  );
  await writeFile(path.join(dir, "index.server.ts"), input.serverSource, "utf8");
  return dir;
}

function createFakeSessionHost(): PluginPaseoSessionHost {
  return {
    async attachPluginSocket(pluginId, socket) {
      const closed = new Promise<void>((resolve) => socket.once("close", resolve));
      socket.on("message", (data) => {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as { type?: string; clientId?: string };
        if (parsed.type !== "hello") return;
        if (parsed.clientId !== `plugin:${pluginId}`) return;
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "plugin-activity-test",
                hostname: "plugin-activity-test",
                version: "0.18.2",
                protocolHash: PROTOCOL_BUILD_HASH,
                features: {},
              },
            },
          }),
        );
      });
      return { closed };
    },
  };
}

function spawnObservedPluginChild(onMessage: (message: unknown) => void): PluginChild {
  const loaderUrl = new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
  const setup = `import { register } from "node:module"; register(${JSON.stringify(loaderUrl)});`;
  const child = fork(new URL("./plugin-process.ts", import.meta.url), [], {
    execArgv: [
      "--experimental-strip-types",
      "--import",
      `data:text/javascript,${encodeURIComponent(setup)}`,
    ],
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  }) as PluginChild;
  child.on("message", onMessage);
  return child;
}

afterEach(async () => {
  await Promise.all(activeRuntimes.splice(0).map((runtime) => runtime.stopAll()));
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("PluginRuntime activity producer IPC E2E", () => {
  it("commits synchronous contribute() pre-ready upserts across external and builtin plugins, supports live updates, and enforces late-binding rules", async () => {
    const registry = new PluginActivityRegistry();
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: createFakeSessionHost(),
    });
    activeRuntimes.push(runtime);
    runtime.bindActivityRegistry(registry);

    const extDir = await writePluginDir({
      id: "activity-ext",
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const mutateRpc = defineRpc({
          name: "mutate",
          input: z.object({ action: z.enum(["update", "remove-handle", "add-two", "clear-agent"]) }),
          output: z.object({ ok: z.boolean() }),
        });

        export default function contribute(server: PluginServerContext) {
          const bootReg = server.activities.upsert({
            id: "boot-task",
            agentId: "agent-1",
            state: "running",
            label: "Booting background worker",
            wakesAgent: true,
            countsAsRunning: true,
            onStop: () => undefined,
          });

          server.handle(mutateRpc, ({ action }) => {
            if (action === "update") {
              bootReg.update({
                state: "needs_input",
                label: "Waiting for confirmation",
                wakesAgent: false,
                onStop: undefined,
              });
            } else if (action === "remove-handle") {
              bootReg.remove();
            } else if (action === "add-two") {
              server.activities.upsert({
                id: "task-a",
                agentId: "agent-2",
                state: "running",
                label: "Task A",
              });
              server.activities.upsert({
                id: "task-b",
                agentId: "agent-2",
                state: "running",
                label: "Task B",
              });
            } else if (action === "clear-agent") {
              server.activities.clearAgent("agent-2");
            }
            return { ok: true };
          });

          return () => undefined;
        }
      `,
    });

    await runtime.startPlugin("activity-ext", extDir);

    // Rebinding while plugins are running must fail fast.
    expect(() => runtime.bindActivityRegistry(new PluginActivityRegistry())).toThrow(
      "Cannot replace the plugin activity registry while running",
    );

    expect(registry.listEntriesForAgent("agent-1")).toEqual([
      expect.objectContaining({
        pluginId: "activity-ext",
        agentId: "agent-1",
        id: "boot-task",
        state: "running",
        label: "Booting background worker",
        wakesAgent: true,
        countsAsRunning: true,
        hasStopHandler: true,
      }),
    ]);
    expect(registry.hasBusyEntries("activity-ext")).toBe(true);
    expect(registry.hasWakingWork("agent-1")).toBe(true);

    // Live registration.update()
    await runtime.invoke("activity-ext", "mutate", { action: "update" });
    await expect
      .poll(() => registry.listEntriesForAgent("agent-1"))
      .toEqual([
        expect.objectContaining({
          id: "boot-task",
          state: "needs_input",
          label: "Waiting for confirmation",
          wakesAgent: false,
          hasStopHandler: false,
        }),
      ]);
    expect(registry.hasWakingWork("agent-1")).toBe(false);

    // Live registration.remove()
    await runtime.invoke("activity-ext", "mutate", { action: "remove-handle" });
    await expect.poll(() => registry.listEntriesForAgent("agent-1")).toEqual([]);
    expect(registry.hasBusyEntries("activity-ext")).toBe(false);

    // Live clearAgent()
    await runtime.invoke("activity-ext", "mutate", { action: "add-two" });
    await expect.poll(() => registry.listEntriesForAgent("agent-2").length).toBe(2);
    await runtime.invoke("activity-ext", "mutate", { action: "clear-agent" });
    await expect.poll(() => registry.listEntriesForAgent("agent-2")).toEqual([]);

    // Builtin plugin publish site (startBuiltinPlugin)
    const builtinDir = await writePluginDir({
      id: "activity-builtin",
      serverSource: `
        import type { PluginServerContext } from "@getpaseo/plugin/server";

        export default function contribute(server: PluginServerContext) {
          server.activities.upsert({
            id: "builtin-boot",
            agentId: "agent-builtin",
            state: "running",
            label: "Built-in pre-ready work",
          });
          return () => undefined;
        }
      `,
    });

    await runtime.startBuiltinPlugin({ id: "activity-builtin", directory: builtinDir });
    expect(registry.listEntriesForAgent("agent-builtin")).toEqual([
      expect.objectContaining({
        pluginId: "activity-builtin",
        id: "builtin-boot",
        state: "running",
        label: "Built-in pre-ready work",
      }),
    ]);

    // Stopping plugin clears entries immediately
    await runtime.stopPluginById("activity-builtin");
    expect(registry.listEntriesForAgent("agent-builtin")).toEqual([]);
    expect(registry.hasBusyEntries("activity-builtin")).toBe(false);
  }, 30_000);

  it("discards buffered pre-ready activities when canPublish()/lease.canCommit() rejects launch or contribute() throws", async () => {
    const registry = new PluginActivityRegistry();
    const changeEvents: Array<{
      affectedAgentIds: readonly string[];
      affectedPluginIds: readonly string[];
    }> = [];
    registry.onChange((event) => changeEvents.push(event));

    let allowPublish = true;
    const observedTypes: string[] = [];

    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: createFakeSessionHost(),
      activityRegistry: registry,
      spawnChild: () =>
        spawnObservedPluginChild((raw) => {
          const type = (raw as { type?: string } | null)?.type;
          if (type) observedTypes.push(type);
          // Flip canPublish AFTER pre-ready activity.upsert and ready arrive from the real worker!
          if (type === "ready") {
            allowPublish = false;
          }
        }),
    });
    activeRuntimes.push(runtime);

    const rejectedDir = await writePluginDir({
      id: "activity-rejected",
      serverSource: `
        import type { PluginServerContext } from "@getpaseo/plugin/server";

        export default function contribute(server: PluginServerContext) {
          server.activities.upsert({
            id: "should-discard",
            agentId: "agent-rejected",
            state: "running",
            label: "Buffered before rejection",
            wakesAgent: true,
          });
          return () => undefined;
        }
      `,
    });

    await expect(
      runtime.startPlugin("activity-rejected", rejectedDir, () => allowPublish),
    ).rejects.toThrow("Plugin start cancelled: activity-rejected");

    expect(observedTypes).toContain("activity.upsert");
    expect(observedTypes).toContain("ready");
    expect(registry.getEntriesByPlugin("activity-rejected")).toEqual([]);
    expect(registry.listEntriesForAgent("agent-rejected")).toEqual([]);
    expect(registry.hasBusyEntries("activity-rejected")).toBe(false);
    expect(changeEvents).toEqual([]);

    // Also verify a plugin that upserts then throws during contribute() never touches the registry.
    allowPublish = true;
    const throwingDir = await writePluginDir({
      id: "activity-throws",
      serverSource: `
        import type { PluginServerContext } from "@getpaseo/plugin/server";

        export default function contribute(server: PluginServerContext) {
          server.activities.upsert({
            id: "orphan",
            agentId: "agent-throws",
            state: "running",
            label: "Should never commit",
          });
          throw new Error("contribute failed");
        }
      `,
    });

    await expect(runtime.startPlugin("activity-throws", throwingDir)).rejects.toThrow(
      "contribute failed",
    );
    expect(registry.getEntriesByPlugin("activity-throws")).toEqual([]);
    expect(changeEvents).toEqual([]);
  }, 30_000);

  it("keeps lazy plugins loaded while active entries exist via isPluginBusy, then unloads once cleared", async () => {
    const registry = new PluginActivityRegistry();
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: createFakeSessionHost(),
      activityRegistry: registry,
    });
    activeRuntimes.push(runtime);

    const lazyDir = await writePluginDir({
      id: "activity-lazy",
      manifestExtra: {
        runtime: {
          activationEvents: ["onRpc:start-task", "onRpc:finish-task"],
          idleUnloadMs: 120,
        },
      },
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const startRpc = defineRpc({
          name: "start-task",
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
        });
        const finishRpc = defineRpc({
          name: "finish-task",
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
        });

        export default function contribute(server: PluginServerContext) {
          server.handle(startRpc, () => {
            server.activities.upsert({
              id: "bg-1",
              agentId: "agent-lazy",
              state: "running",
              label: "Detached background job",
              countsAsRunning: false,
            });
            return { ok: true };
          });
          server.handle(finishRpc, () => {
            server.activities.remove("agent-lazy", "bg-1");
            return { ok: true };
          });
          return () => undefined;
        }
      `,
    });

    await runtime.startPlugin("activity-lazy", lazyDir);
    expect(runtime.getPluginExecutionState("activity-lazy").status).toBe("dormant");

    await runtime.invoke("activity-lazy", "start-task", {});
    await expect.poll(() => registry.hasBusyEntries("activity-lazy")).toBe(true);
    expect(runtime.getPluginExecutionState("activity-lazy").status).toBe("active");

    // Wait longer than idleUnloadMs; active entry must keep plugin loaded.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(runtime.getPluginExecutionState("activity-lazy").status).toBe("active");
    expect(registry.hasBusyEntries("activity-lazy")).toBe(true);

    // Clear the activity; plugin must now transition back to dormant.
    await runtime.invoke("activity-lazy", "finish-task", {});
    await expect.poll(() => registry.hasBusyEntries("activity-lazy")).toBe(false);
    await expect
      .poll(() => runtime.getPluginExecutionState("activity-lazy").status, { timeout: 3_000 })
      .toBe("dormant");
  }, 30_000);

  function listPluginEntryIds(registry: PluginActivityRegistry, pluginId: string): string[] {
    return registry.getEntriesByPlugin(pluginId).map((entry) => entry.id);
  }

  function listAgentEntryIds(registry: PluginActivityRegistry, agentId: string): string[] {
    return registry.listEntriesForAgent(agentId).map((entry) => entry.id);
  }

  it("unconditionally clears dead instance entries on shared-host crash recovery (recovering === true) without affecting replacement instance", async () => {
    const registry = new PluginActivityRegistry();
    const survivorHistory: Array<readonly string[]> = [];
    registry.onChange((event) => {
      if (event.affectedPluginIds.includes("survivor")) {
        survivorHistory.push(listPluginEntryIds(registry, "survivor"));
      }
    });

    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: createFakeSessionHost(),
      activityRegistry: registry,
    });
    activeRuntimes.push(runtime);

    const stateDir = await makeTempDir("paseo-activity-recover-state-");
    const counterFile = path.join(stateDir, "boot-count.txt");

    const survivorDir = await writePluginDir({
      id: "survivor",
      serverSource: `
        import { readFileSync, writeFileSync } from "node:fs";
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const addLiveRpc = defineRpc({
          name: "add-live",
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
        });

        export default function contribute(server: PluginServerContext) {
          const counterPath = ${JSON.stringify(counterFile)};
          let bootCount = 0;
          try {
            bootCount = Number(readFileSync(counterPath, "utf8").trim()) || 0;
          } catch {}
          bootCount += 1;
          writeFileSync(counterPath, String(bootCount), "utf8");

          server.activities.upsert({
            id: "boot-" + bootCount,
            agentId: "agent-recover",
            state: "running",
            label: "Boot #" + bootCount,
          });

          server.handle(addLiveRpc, () => {
            server.activities.upsert({
              id: "live-" + bootCount,
              agentId: "agent-recover",
              state: "running",
              label: "Live #" + bootCount,
            });
            return { ok: true };
          });
          return () => undefined;
        }
      `,
    });

    const crasherDir = await writePluginDir({
      id: "crasher",
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const crashRpc = defineRpc({
          name: "crash-host",
          input: z.object({}),
          output: z.null(),
        });

        export default function contribute(server: PluginServerContext) {
          server.handle(crashRpc, () => {
            process.kill(process.pid, "SIGKILL");
            return null;
          });
          return () => undefined;
        }
      `,
    });

    await runtime.startPlugin("survivor", survivorDir);
    await runtime.startPlugin("crasher", crasherDir);

    const firstHostPid = runtime.getSharedHostInfo()?.pid;
    expect(firstHostPid).toBeTypeOf("number");
    expect(runtime.getPluginExecutionState("survivor").tier).toBe("shared");
    expect(runtime.getPluginExecutionState("crasher").tier).toBe("shared");

    await runtime.invoke("survivor", "add-live", {});
    await expect.poll(() => listPluginEntryIds(registry, "survivor")).toEqual(["boot-1", "live-1"]);
    const boot1InstanceId = registry.getEntriesByPlugin("survivor")[0]!.instanceId;

    // Kill the shared host process; supervisor enters recovering === true for both plugins.
    await expect(runtime.invoke("crasher", "crash-host", {})).rejects.toThrow();

    // Wait for survivor to recover under a new instanceId and publish boot-2.
    await expect
      .poll(() => listPluginEntryIds(registry, "survivor"), {
        timeout: 15_000,
      })
      .toEqual(["boot-2"]);

    const recoveredEntries = registry.getEntriesByPlugin("survivor");
    expect(recoveredEntries).toHaveLength(1);
    expect(recoveredEntries[0]!.instanceId).not.toBe(boot1InstanceId);

    // Crucially, the registry must have observed an immediate drop to [] on handleChildClose
    // BEFORE boot-2 committed!
    const emptySnapshotIndex = survivorHistory.findIndex((ids) => ids.length === 0);
    const recoveredSnapshotIndex = survivorHistory.findIndex(
      (ids) => ids.length === 1 && ids[0] === "boot-2",
    );
    expect(emptySnapshotIndex).toBeGreaterThan(-1);
    expect(recoveredSnapshotIndex).toBeGreaterThan(emptySnapshotIndex);
    expect(Number((await readFile(counterFile, "utf8")).trim())).toBe(2);
  }, 30_000);

  it("invokes onStop handlers via stopPluginActivity (single item, all items, error propagation, missing handler, and timeout)", async () => {
    const registry = new PluginActivityRegistry();
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: createFakeSessionHost(),
      activityRegistry: registry,
    });
    activeRuntimes.push(runtime);

    const stopDir = await writePluginDir({
      id: "activity-stop",
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const stoppedRpc = defineRpc({
          name: "stopped-list",
          input: z.object({}),
          output: z.array(z.string()),
        });

        export default function contribute(server: PluginServerContext) {
          const stopped: string[] = [];

          const okReg = server.activities.upsert({
            id: "ok-task",
            agentId: "agent-stop",
            state: "running",
            label: "Stoppable task",
            onStop: async () => {
              await new Promise((resolve) => setTimeout(resolve, 10));
              stopped.push("ok-task");
              okReg.remove();
            },
          });

          server.activities.upsert({
            id: "fail-task",
            agentId: "agent-stop",
            state: "running",
            label: "Failing stop handler",
            onStop: async () => {
              throw new Error("stop exploded");
            },
          });

          server.activities.upsert({
            id: "hang-task",
            agentId: "agent-stop",
            state: "running",
            label: "Hanging stop handler",
            onStop: () => new Promise<void>(() => {}),
          });

          server.activities.upsert({
            id: "no-handler",
            agentId: "agent-stop",
            state: "running",
            label: "Not stoppable",
          });

          const batch1 = server.activities.upsert({
            id: "batch-1",
            agentId: "agent-batch",
            state: "running",
            label: "Batch 1",
            onStop: () => {
              stopped.push("batch-1");
              batch1.remove();
            },
          });

          const batch2 = server.activities.upsert({
            id: "batch-2",
            agentId: "agent-batch",
            state: "running",
            label: "Batch 2",
            onStop: () => {
              stopped.push("batch-2");
              batch2.remove();
            },
          });

          server.handle(stoppedRpc, () => stopped);
          return () => undefined;
        }
      `,
    });

    await runtime.startPlugin("activity-stop", stopDir);

    // Normal single-item stop
    await runtime.stopPluginActivity("activity-stop", "agent-stop", "ok-task");
    await expect.poll(() => listAgentEntryIds(registry, "agent-stop")).not.toContain("ok-task");

    // Failing stop handler propagates error via activity.stop.error
    await expect(
      runtime.stopPluginActivity("activity-stop", "agent-stop", "fail-task"),
    ).rejects.toThrow("stop exploded");

    // Missing stop handler rejects cleanly
    await expect(
      runtime.stopPluginActivity("activity-stop", "agent-stop", "no-handler"),
    ).rejects.toThrow("No stop handler registered");

    // Hanging stop handler times out cleanly
    await expect(
      runtime.stopPluginActivity("activity-stop", "agent-stop", "hang-task", { timeoutMs: 120 }),
    ).rejects.toThrow("Plugin RPC timed out: activity-stop.activity.stop");

    // Stopping all stoppable items for an agent (itemId omitted)
    await runtime.stopPluginActivity("activity-stop", "agent-batch");
    await expect.poll(() => registry.listEntriesForAgent("agent-batch")).toEqual([]);

    const stoppedList = (await runtime.invoke("activity-stop", "stopped-list", {})) as string[];
    expect(stoppedList.sort()).toEqual(["batch-1", "batch-2", "ok-task"]);
  }, 30_000);
});
