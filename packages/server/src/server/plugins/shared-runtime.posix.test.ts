import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { settingsRpc } from "@getpaseo/plugin";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import { DaemonConfigStore } from "../daemon-config-store.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { PluginService } from "./index.js";
import { PluginRuntime, type PluginPaseoSessionHost } from "./runtime.js";

const temporaryDirectories: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

async function writePluginDir(input: {
  id: string;
  manifestExtra?: Record<string, unknown>;
  serverSource?: string;
  clientSource?: string;
  extraFiles?: Record<string, string | Uint8Array>;
}): Promise<string> {
  const dir = await makeTempDir(`paseo-plugin-${input.id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id: input.id,
      requirements: { paseo: ">=0.18.0" },
      ...input.manifestExtra,
    }),
    "utf8",
  );
  if (input.serverSource !== undefined) {
    await writeFile(path.join(dir, "index.server.ts"), input.serverSource, "utf8");
  }
  if (input.clientSource !== undefined) {
    await writeFile(path.join(dir, "index.client.ts"), input.clientSource, "utf8");
  }
  for (const [relativePath, content] of Object.entries(input.extraFiles ?? {})) {
    const targetPath = path.join(dir, relativePath);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, content);
  }
  return dir;
}

function createFakeSessionHost(): {
  host: PluginPaseoSessionHost;
  seenClientIds: string[];
} {
  const seenClientIds: string[] = [];
  const host: PluginPaseoSessionHost = {
    async attachPluginSocket(pluginId, socket) {
      const closed = new Promise<void>((resolve) => socket.once("close", resolve));
      socket.on("message", (data) => {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as { type?: string; clientId?: string };
        if (parsed.type !== "hello") return;
        if (typeof parsed.clientId === "string") seenClientIds.push(parsed.clientId);
        if (parsed.clientId !== `plugin:${pluginId}`) return;
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "shared-runtime-test",
                hostname: "shared-runtime-test",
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
  return { host, seenClientIds };
}

const activeRuntimes: PluginRuntime[] = [];
const activeServices: PluginService[] = [];

afterEach(async () => {
  await Promise.all(activeServices.splice(0).map((service) => service.stopAllPlugins()));
  await Promise.all(activeRuntimes.splice(0).map((runtime) => runtime.stopAll()));
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("SharedPluginHost integration in PluginRuntime and PluginService", () => {
  it("runs 4 external plugins in 1 shared OS PID with isolated globals/settings/logs, exclusive plugin:<id> sessions, and independent stop/reload", async () => {
    const settingsDir = await makeTempDir("paseo-plugin-settings-");
    const sessions = createFakeSessionHost();
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      settingsDirectory: settingsDir,
      sessionHost: sessions.host,
    });
    activeRuntimes.push(runtime);

    const makePluginSource = (tag: string) => `
      import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      (globalThis as Record<string, unknown>).pluginTag = ${JSON.stringify(tag)};
      const settingsDef = defineSettings({
        id: "prefs",
        scope: "host",
        version: 1,
        schema: z.object({ label: z.string().default(${JSON.stringify(tag)}) }),
      });
      const inspectRpc = defineRpc({
        name: "inspect",
        input: z.object({}),
        output: z.object({ pid: z.number(), tag: z.string(), setting: z.string() }),
      });
      const ticksSub = defineSubscription({
        name: "ticks",
        input: z.object({}),
        event: z.object({ seq: z.number(), tag: z.string() }),
      });
      export default function contribute(server: PluginServerContext) {
        const settings = server.registerSettings(settingsDef);
        console.log("ready:" + ${JSON.stringify(tag)});
        server.handle(inspectRpc, async () => {
          const current = await settings.read();
          return {
            pid: process.pid,
            tag: String((globalThis as Record<string, unknown>).pluginTag),
            setting: current.values.label,
          };
        });
        server.handle(ticksSub, async (_input, { push, signal }) => {
          let seq = 1;
          await push({ seq: seq++, tag: ${JSON.stringify(tag)} });
          const timer = setInterval(() => {
            if (!signal.aborted) void push({ seq: seq++, tag: ${JSON.stringify(tag)} });
          }, 25);
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => {
              clearInterval(timer);
              resolve();
            }, { once: true });
          });
        });
        return () => {
          console.log("cleanup:" + ${JSON.stringify(tag)});
        };
      }
    `;

    const dirs = await Promise.all([
      writePluginDir({ id: "alpha", serverSource: makePluginSource("alpha") }),
      writePluginDir({ id: "beta", serverSource: makePluginSource("beta") }),
      writePluginDir({ id: "gamma", serverSource: makePluginSource("gamma") }),
      writePluginDir({ id: "delta", serverSource: makePluginSource("delta") }),
    ]);

    await Promise.all([
      runtime.startPlugin("alpha", dirs[0]!),
      runtime.startPlugin("beta", dirs[1]!),
      runtime.startPlugin("gamma", dirs[2]!),
      runtime.startPlugin("delta", dirs[3]!),
    ]);

    const prefsRpc = settingsRpc("prefs");
    const alphaInitial = (await runtime.invoke("alpha", prefsRpc.read.name, {})) as {
      revision: number;
    };
    await runtime.invoke("alpha", prefsRpc.write.name, {
      revision: alphaInitial.revision,
      values: { label: "alpha-custom" },
    });

    const results = (await Promise.all([
      runtime.invoke("alpha", "inspect", {}),
      runtime.invoke("beta", "inspect", {}),
      runtime.invoke("gamma", "inspect", {}),
      runtime.invoke("delta", "inspect", {}),
    ])) as Array<{ pid: number; tag: string; setting: string }>;

    const sharedPid = runtime.getSharedHostInfo()?.pid;
    expect(sharedPid).toBeTypeOf("number");
    expect(new Set(results.map((item) => item.pid))).toEqual(new Set([sharedPid]));
    expect(results.map((item) => item.tag)).toEqual(["alpha", "beta", "gamma", "delta"]);
    expect(results.map((item) => item.setting)).toEqual(["alpha-custom", "beta", "gamma", "delta"]);

    expect(sessions.seenClientIds.sort()).toEqual([
      "plugin:alpha",
      "plugin:beta",
      "plugin:delta",
      "plugin:gamma",
    ]);

    expect(runtime.getLogs("alpha").map((e) => e.message)).toContain("ready:alpha");
    expect(runtime.getLogs("alpha").map((e) => e.message)).not.toContain("ready:beta");

    // Start live subscription on gamma, stop & restart beta -> gamma subscription continues uninterrupted!
    const gammaEvents: Array<{ seq: number; tag: string }> = [];
    const gammaSub = runtime.startSubscription("gamma", "ticks", {});
    await gammaSub.ready;
    gammaSub.attach({
      event: (ev) => gammaEvents.push(ev as { seq: number; tag: string }),
      closed: () => undefined,
    });
    await expect.poll(() => gammaEvents.length).toBeGreaterThanOrEqual(1);

    await runtime.stopPluginById("beta");
    expect(runtime.getLogs("beta").map((e) => e.message)).toContain("cleanup:beta");
    await runtime.startPlugin("beta", dirs[1]!);

    const beforeCount = gammaEvents.length;
    await expect.poll(() => gammaEvents.length).toBeGreaterThan(beforeCount + 1);
    gammaSub.release();
  });

  it("routes manifest isolation=process and static native .node plugins to dedicated Tier 2 PIDs", async () => {
    const sessions = createFakeSessionHost();
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: sessions.host,
    });
    activeRuntimes.push(runtime);

    const pidSource = `
      import { defineRpc } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const pidRpc = defineRpc({ name: "pid", input: z.object({}), output: z.number() });
      export default function contribute(server: PluginServerContext) {
        server.handle(pidRpc, () => process.pid);
        return () => undefined;
      }
    `;

    const nativeSource = `
      import { defineRpc } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      // Static .node reference detected by compiler; never executed on call.
      function unusedLoader() {
        return require("./server/addon.node");
      }
      void unusedLoader;
      const pidRpc = defineRpc({ name: "pid", input: z.object({}), output: z.number() });
      export default function contribute(server: PluginServerContext) {
        server.handle(pidRpc, () => process.pid);
        return () => undefined;
      }
    `;

    const sharedDir = await writePluginDir({ id: "tier1-default", serverSource: pidSource });
    const manifestProcessDir = await writePluginDir({
      id: "tier2-manifest",
      manifestExtra: { runtime: { isolation: "process" } },
      serverSource: pidSource,
    });
    const nativeDir = await writePluginDir({
      id: "tier2-native",
      serverSource: nativeSource,
      extraFiles: { "server/addon.node": new Uint8Array([0, 1, 2, 3]) },
    });

    await runtime.startPlugin("tier1-default", sharedDir);
    await runtime.startPlugin("tier2-manifest", manifestProcessDir);
    await runtime.startPlugin("tier2-native", nativeDir);

    const sharedPid = (await runtime.invoke("tier1-default", "pid", {})) as number;
    const manifestPid = (await runtime.invoke("tier2-manifest", "pid", {})) as number;
    const nativePid = (await runtime.invoke("tier2-native", "pid", {})) as number;

    expect(sharedPid).toBe(runtime.getSharedHostInfo()?.pid);
    expect(manifestPid).not.toBe(sharedPid);
    expect(nativePid).not.toBe(sharedPid);
    expect(nativePid).not.toBe(manifestPid);
    expect(runtime.getPluginExecutionState("tier1-default").tier).toBe("shared");
    expect(runtime.getPluginExecutionState("tier2-manifest").tier).toBe("process");
    expect(runtime.getPluginExecutionState("tier2-native").tier).toBe("process");
  });

  it("recovers healthy plugins after shared-host crashes, downgrades a 3-strike offender to Tier 2 persistently, avoids false blame on concurrent calls, and clears on reload", async () => {
    const home = await makeTempDir("paseo-cb-e2e-");
    const circuitBreakerPath = path.join(home, "runtime", "plugin-circuit-breaker.json");

    const crasherSource = `
      import { defineRpc } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const pidRpc = defineRpc({ name: "pid", input: z.object({}), output: z.number() });
      const crashRpc = defineRpc({ name: "crash", input: z.object({}), output: z.null() });
      export default function contribute(server: PluginServerContext) {
        server.handle(pidRpc, () => process.pid);
        server.handle(crashRpc, () => {
          process.kill(process.pid, "SIGKILL");
          return null;
        });
        return () => undefined;
      }
    `;
    const healthySource = `
      import { defineRpc } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const pidRpc = defineRpc({ name: "pid", input: z.object({}), output: z.number() });
      const slowRpc = defineRpc({ name: "slow", input: z.object({ ms: z.number() }), output: z.string() });
      export default function contribute(server: PluginServerContext) {
        server.handle(pidRpc, () => process.pid);
        server.handle(slowRpc, async ({ ms }) => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          return "done";
        });
        return () => undefined;
      }
    `;

    const crasherDir = await writePluginDir({ id: "crasher", serverSource: crasherSource });
    const healthyDir = await writePluginDir({ id: "healthy", serverSource: healthySource });

    const configStore = new DaemonConfigStore(home, {
      mcp: { injectIntoAgents: true },
      browserTools: { enabled: false },
      providers: {},
      metadataGeneration: { providers: [] },
      autoArchiveAfterMerge: false,
      enableTerminalAgentHooks: false,
      appendSystemPrompt: "",
      pluginsEnabled: true,
      plugins: {
        crasher: { source: "directory", path: crasherDir, enabled: true },
        healthy: { source: "directory", path: healthyDir, enabled: true },
      },
    });
    const sessions = createFakeSessionHost();
    const service = new PluginService(pino({ level: "silent" }), configStore, "0.18.2", {
      circuitBreakerPath,
    });
    service.bindPaseoSessionHost(sessions.host);
    activeServices.push(service);
    await service.start();

    const initialCrasherPid = (await service.invokePluginRpc("crasher", "pid", {})) as number;
    const initialHealthyPid = (await service.invokePluginRpc("healthy", "pid", {})) as number;
    expect(initialCrasherPid).toBe(initialHealthyPid);

    // Crash #1 (sole in-flight = crasher) -> both recover on a fresh shared PID.
    await expect(service.invokePluginRpc("crasher", "crash", {})).rejects.toThrow();
    const after1CrasherPid = (await service.invokePluginRpc("crasher", "pid", {})) as number;
    const after1HealthyPid = (await service.invokePluginRpc("healthy", "pid", {})) as number;
    expect(after1CrasherPid).toBe(after1HealthyPid);
    expect(after1HealthyPid).not.toBe(initialHealthyPid);

    // Concurrent crash (both healthy.slow and crasher.crash in flight) -> ambiguous, NO strike!
    const slowPending = service
      .invokePluginRpc("healthy", "slow", { ms: 2_000 })
      .catch(() => "aborted");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await expect(service.invokePluginRpc("crasher", "crash", {})).rejects.toThrow();
    await slowPending;
    const afterAmbiguousCrasherPid = (await service.invokePluginRpc(
      "crasher",
      "pid",
      {},
    )) as number;
    const afterAmbiguousHealthyPid = (await service.invokePluginRpc(
      "healthy",
      "pid",
      {},
    )) as number;
    expect(afterAmbiguousCrasherPid).toBe(afterAmbiguousHealthyPid);

    // Crash #2 (sole in-flight = crasher) -> still shared (strike 2/3).
    await expect(service.invokePluginRpc("crasher", "crash", {})).rejects.toThrow();
    const after2CrasherPid = (await service.invokePluginRpc("crasher", "pid", {})) as number;
    const after2HealthyPid = (await service.invokePluginRpc("healthy", "pid", {})) as number;
    expect(after2CrasherPid).toBe(after2HealthyPid);

    // Crash #3 (sole in-flight = crasher) -> strike 3/3 -> crasher downgraded to dedicated Tier 2 PID!
    await expect(service.invokePluginRpc("crasher", "crash", {})).rejects.toThrow();
    const after3CrasherPid = (await service.invokePluginRpc("crasher", "pid", {})) as number;
    const after3HealthyPid = (await service.invokePluginRpc("healthy", "pid", {})) as number;
    expect(after3CrasherPid).not.toBe(after3HealthyPid);

    // Persisted downgrade survives restart!
    await service.stopAllPlugins();
    const sessions2 = createFakeSessionHost();
    const service2 = new PluginService(pino({ level: "silent" }), configStore, "0.18.2", {
      circuitBreakerPath,
    });
    service2.bindPaseoSessionHost(sessions2.host);
    activeServices.push(service2);
    await service2.start();

    const restartedCrasherPid = (await service2.invokePluginRpc("crasher", "pid", {})) as number;
    const restartedHealthyPid = (await service2.invokePluginRpc("healthy", "pid", {})) as number;
    expect(restartedCrasherPid).not.toBe(restartedHealthyPid);

    // Reloading crasher clears the circuit breaker and returns it to Tier 1 shared host!
    await service2.reloadPlugin("crasher");
    const reloadedCrasherPid = (await service2.invokePluginRpc("crasher", "pid", {})) as number;
    const currentHealthyPid = (await service2.invokePluginRpc("healthy", "pid", {})) as number;
    expect(reloadedCrasherPid).toBe(currentHealthyPid);
  }, 30_000);

  it("advertises lazy plugin client bundles at startup without booting server code, Singleflight-activates on matching hook/RPC/provider/usage, and unloads cleanly when idle", async () => {
    const markerDir = await makeTempDir("paseo-lazy-markers-");
    const shareMarker = path.join(markerDir, "share-boots.txt");
    const hookMarker = path.join(markerDir, "hook-boots.txt");
    const providerMarker = path.join(markerDir, "provider-boots.txt");
    const usageMarker = path.join(markerDir, "usage-boots.txt");

    const lazyShareDir = await writePluginDir({
      id: "lazy-share",
      manifestExtra: {
        runtime: {
          activationEvents: ["onRpc:share.create"],
          idleUnloadMs: 150,
        },
      },
      clientSource: `export default function contribute() {}`,
      serverSource: `
        import { appendFileSync } from "node:fs";
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";
        const createRpc = defineRpc({
          name: "share.create",
          input: z.object({ id: z.string() }),
          output: z.string(),
        });
        export default function contribute(server: PluginServerContext) {
          appendFileSync(${JSON.stringify(shareMarker)}, "boot\\n");
          server.handle(createRpc, ({ id }) => "shared:" + id);
          return () => undefined;
        }
      `,
    });

    const lazyHookDir = await writePluginDir({
      id: "lazy-retry",
      manifestExtra: {
        runtime: {
          activationEvents: ["onHook:agent.turn.finish.before"],
          idleUnloadMs: 150,
        },
      },
      clientSource: `export default function contribute() {}`,
      serverSource: `
        import { appendFileSync } from "node:fs";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        export default function contribute(server: PluginServerContext) {
          appendFileSync(${JSON.stringify(hookMarker)}, "boot\\n");
          server.addHook("agent.turn.finish.before", async () => ({
            action: "continue",
            prompt: "retry once",
          }));
          return () => undefined;
        }
      `,
    });

    const lazyProviderDir = await writePluginDir({
      id: "lazy-prov",
      manifestExtra: {
        runtime: {
          activationEvents: ["onProvider:lazy-ai"],
          idleUnloadMs: 120,
        },
      },
      serverSource: `
        import { appendFileSync } from "node:fs";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        export default function contribute(server: PluginServerContext) {
          appendFileSync(${JSON.stringify(providerMarker)}, "boot\\n");
          server.registerProvider({
            id: "lazy-ai",
            label: "Lazy AI",
            async connect(request) {
              return {
                version: request.versions[0] ?? 1,
                capabilities: [],
                async send() {},
                onEvent() { return () => undefined; },
                async close() {},
              };
            },
          });
          return () => undefined;
        }
      `,
    });

    const lazyUsageDir = await writePluginDir({
      id: "lazy-usage",
      manifestExtra: {
        runtime: {
          activationEvents: ["onUsageSource:lazy-meter"],
          idleUnloadMs: 150,
        },
      },
      serverSource: `
        import { appendFileSync } from "node:fs";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";
        export default function contribute(server: PluginServerContext) {
          appendFileSync(${JSON.stringify(usageMarker)}, "boot\\n");
          server.registerUsageSource({
            id: "lazy-meter",
            label: "Lazy Meter",
            input: z.object({ account: z.string() }),
            async discover() { return [{ key: "acct-1", label: "Account 1", input: { account: "acct-1" } }]; },
            async fetch(input) { return { account: input.account, remaining: 99 }; },
          });
          return () => undefined;
        }
      `,
    });

    const sessions = createFakeSessionHost();
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      sessionHost: sessions.host,
      sharedHostIdleGraceMs: 100,
    });
    activeRuntimes.push(runtime);

    await Promise.all([
      runtime.startPlugin("lazy-share", lazyShareDir),
      runtime.startPlugin("lazy-retry", lazyHookDir),
      runtime.startPlugin("lazy-prov", lazyProviderDir),
      runtime.startPlugin("lazy-usage", lazyUsageDir),
    ]);

    // 1. All client bundles advertised at startup, ZERO server instances or host process started!
    expect(runtime.catalog().map((item) => item.id)).toEqual([
      "lazy-prov",
      "lazy-retry",
      "lazy-share",
      "lazy-usage",
    ]);
    expect(
      runtime.catalog().find((item) => item.id === "lazy-share")?.clientBundle.length,
    ).toBeGreaterThan(0);
    expect(runtime.getSharedHostInfo()).toBeNull();
    expect(runtime.getPluginExecutionState("lazy-share").status).toBe("dormant");
    expect(runtime.hasBeforeTurnFinishHooks()).toBe(true);
    await expect(readFile(shareMarker, "utf8")).rejects.toThrow();
    await expect(readFile(hookMarker, "utf8")).rejects.toThrow();

    // 2. Unmatched RPC must NOT wake the dormant plugin.
    await expect(runtime.invoke("lazy-share", "unrelated", {})).rejects.toThrow();
    expect(runtime.getPluginExecutionState("lazy-share").status).toBe("dormant");

    // 3. 4 concurrent matching RPC calls coalesce into 1 Singleflight boot!
    const rpcReplies = await Promise.all([
      runtime.invoke("lazy-share", "share.create", { id: "1" }),
      runtime.invoke("lazy-share", "share.create", { id: "2" }),
      runtime.invoke("lazy-share", "share.create", { id: "3" }),
      runtime.invoke("lazy-share", "share.create", { id: "4" }),
    ]);
    expect(rpcReplies).toEqual(["shared:1", "shared:2", "shared:3", "shared:4"]);
    expect((await readFile(shareMarker, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(runtime.getPluginExecutionState("lazy-share").status).toBe("active");

    // 4. Matching hook activates lazy-retry on first trigger.
    const decision = await runtime.beforeTurnFinish({
      agent: {
        id: "agent-1",
        workspaceId: null,
        parentAgentId: null,
        provider: "claude",
        cwd: "/tmp",
        title: null,
        background: false,
        metadata: {},
      },
      turnId: "turn-1",
      outcome: { kind: "completed" },
      attempt: 0,
      lastAssistantText: "hi",
    });
    expect(decision).toEqual({ action: "continue", prompt: "retry once" });
    expect((await readFile(hookMarker, "utf8")).trim().split("\n")).toHaveLength(1);

    // 5. Provider connection activates lazy-prov and prevents idle unload while connection stays open!
    const conn = await runtime.connectProvider("lazy-prov", "lazy-ai", {
      versions: [1],
      capabilities: [],
    });
    expect((await readFile(providerMarker, "utf8")).trim().split("\n")).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(runtime.getPluginExecutionState("lazy-prov").status).toBe("active");
    await conn.close();

    // 6. Usage source activates on discoverUsage + fetchUsage.
    const discovered = await runtime.discoverUsage("lazy-usage", "lazy-meter", { kind: "global" });
    expect(discovered).toEqual([
      { key: "acct-1", label: "Account 1", input: { account: "acct-1" } },
    ]);
    const fetched = await runtime.fetchUsage("lazy-usage", "lazy-meter", { account: "acct-1" });
    expect(fetched).toEqual({ account: "acct-1", remaining: 99 });
    expect((await readFile(usageMarker, "utf8")).trim().split("\n")).toHaveLength(1);

    // 7. After idleUnloadMs with no active work, lazy plugins unload cleanly back to dormant (keeping client catalog!).
    await expect
      .poll(() => runtime.getPluginExecutionState("lazy-share").status, { timeout: 2_000 })
      .toBe("dormant");
    await expect
      .poll(() => runtime.getPluginExecutionState("lazy-prov").status, { timeout: 2_000 })
      .toBe("dormant");
    await expect
      .poll(() => runtime.getPluginExecutionState("lazy-retry").status, { timeout: 2_000 })
      .toBe("dormant");
    await expect
      .poll(() => runtime.getPluginExecutionState("lazy-usage").status, { timeout: 2_000 })
      .toBe("dormant");
    expect(runtime.catalog().map((item) => item.id)).toEqual([
      "lazy-prov",
      "lazy-retry",
      "lazy-share",
      "lazy-usage",
    ]);

    // 8. Re-activation works cleanly after idle unload!
    expect(await runtime.invoke("lazy-share", "share.create", { id: "again" })).toBe(
      "shared:again",
    );
    expect((await readFile(shareMarker, "utf8")).trim().split("\n")).toHaveLength(2);
  }, 30_000);

  it("keeps built-in plugins in-process via InternalPluginChild regardless of pluginsEnabled", async () => {
    const home = await makeTempDir("paseo-builtin-invariant-");
    const builtinRoot = await makeTempDir("paseo-builtin-root-");
    const builtinDir = path.join(builtinRoot, "inproc-builtin");
    await mkdir(builtinDir, { recursive: true });
    await writeFile(
      path.join(builtinDir, "paseo-plugin.json"),
      JSON.stringify({ id: "inproc-builtin", requirements: { paseo: ">=0.18.0" } }),
      "utf8",
    );
    await writeFile(
      path.join(builtinDir, "index.server.ts"),
      `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";
        const pidRpc = defineRpc({ name: "pid", input: z.object({}), output: z.number() });
        export default function contribute(server: PluginServerContext) {
          server.handle(pidRpc, () => process.pid);
          return () => undefined;
        }
      `,
      "utf8",
    );
    const externalDir = await writePluginDir({
      id: "ext-disabled",
      serverSource: `export default function contribute() { return () => undefined; }`,
    });

    const configStore = new DaemonConfigStore(home, {
      mcp: { injectIntoAgents: true },
      browserTools: { enabled: false },
      providers: {},
      metadataGeneration: { providers: [] },
      autoArchiveAfterMerge: false,
      enableTerminalAgentHooks: false,
      appendSystemPrompt: "",
      pluginsEnabled: false,
      plugins: {
        "ext-disabled": { source: "directory", path: externalDir, enabled: true },
      },
    });
    const sessions = createFakeSessionHost();
    const service = new PluginService(pino({ level: "silent" }), configStore, "0.18.2", {
      builtinPlugins: new BuiltinPluginLoader(builtinRoot, ["inproc-builtin"]),
    });
    service.bindPaseoSessionHost(sessions.host);
    activeServices.push(service);
    await service.start();

    expect(service.catalog().map((entry) => entry.id)).toEqual(["inproc-builtin"]);
    const builtinPid = (await service.invokePluginRpc("inproc-builtin", "pid", {})) as number;
    expect(builtinPid).toBe(process.pid);
  });
});
