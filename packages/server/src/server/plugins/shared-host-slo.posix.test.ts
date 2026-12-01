import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import {
  buildSharedHostEnv,
  createDefaultSharedHostRuntimePort,
  resolveSharedHostLaunchSpec,
  type SharedHostRuntimeKind,
  type SharedHostRuntimePort,
} from "./node-runtime.js";
import { PluginRuntime, type PluginPaseoSessionHost } from "./runtime.js";

const execFileAsync = promisify(execFile);

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, "../..");
const DIST_MODULE_PATH = path.join(PACKAGE_ROOT, "dist/server/server/plugins/shared-host.js");
const DIST_BUNDLE_PATH = path.join(
  PACKAGE_ROOT,
  "dist/server/plugin-shared-host/shared-plugin-host.mjs",
);
const ELECTRON_BINARY_PATH =
  process.platform === "darwin"
    ? path.join(WORKSPACE_ROOT, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
    : path.join(WORKSPACE_ROOT, "node_modules/electron/dist/electron");

const MB = 1024 * 1024;
const temporaryDirectories: string[] = [];
const activeRuntimes: PluginRuntime[] = [];

interface HostMemorySnapshot {
  pid: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
}

function parseHostMemorySnapshot(value: unknown): HostMemorySnapshot {
  if (typeof value !== "object" || value === null) {
    throw new Error("Expected memory snapshot object");
  }
  const pid: unknown = Reflect.get(value, "pid");
  const rss: unknown = Reflect.get(value, "rss");
  const heapUsed: unknown = Reflect.get(value, "heapUsed");
  const heapTotal: unknown = Reflect.get(value, "heapTotal");
  const external: unknown = Reflect.get(value, "external");
  if (
    typeof pid !== "number" ||
    typeof rss !== "number" ||
    typeof heapUsed !== "number" ||
    typeof heapTotal !== "number" ||
    typeof external !== "number"
  ) {
    throw new Error("Malformed host memory snapshot");
  }
  return { pid, rss, heapUsed, heapTotal, external };
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

async function writePluginDir(id: string, serverSource: string): Promise<string> {
  const dir = await makeTempDir(`paseo-slo-${id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id,
      requirements: { paseo: ">=0.18.0" },
    }),
    "utf8",
  );
  await writeFile(path.join(dir, "index.server.ts"), serverSource, "utf8");
  return dir;
}

function createFakeSessionHost(): PluginPaseoSessionHost {
  return {
    async attachPluginSocket(pluginId, socket) {
      const closed = new Promise<void>((resolve) => socket.once("close", resolve));
      socket.on("message", (data) => {
        if (typeof data !== "string") return;
        const parsed: unknown = JSON.parse(data);
        if (typeof parsed !== "object" || parsed === null) return;
        if (Reflect.get(parsed, "type") !== "hello") return;
        if (Reflect.get(parsed, "clientId") !== `plugin:${pluginId}`) return;
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "slo-test",
                hostname: "slo-test",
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

function createBuiltBundleRuntimePort(): SharedHostRuntimePort {
  const defaults = createDefaultSharedHostRuntimePort(import.meta.url);
  return {
    ...defaults,
    modulePath: DIST_MODULE_PATH,
  };
}

function createElectronFallbackRuntimePort(electronBinaryPath: string): SharedHostRuntimePort {
  const defaults = createDefaultSharedHostRuntimePort(import.meta.url);
  return {
    ...defaults,
    isElectron: true,
    currentExecPath: electronBinaryPath,
    modulePath: DIST_MODULE_PATH,
    env: { ...defaults.env, PATH: "" },
    fileExists: async (filePath) => filePath === DIST_BUNDLE_PATH,
    probeNodeBinary: async () => null,
  };
}

function percentile(sorted: readonly number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * ratio));
  return sorted[index] ?? 0;
}

async function measureZeroPluginHostRssBytes(
  execPath: string,
  execArgv: readonly string[],
  kind: SharedHostRuntimeKind,
): Promise<number> {
  const script = `import(${JSON.stringify(DIST_BUNDLE_PATH)}).then(() => { process.stdout.write(String(process.memoryUsage().rss)); });`;
  const { stdout } = await execFileAsync(execPath, [...execArgv, "-e", script], {
    env: buildSharedHostEnv(process.env, kind),
    timeout: 10_000,
    maxBuffer: 16 * 1024,
  });
  const bytes = Number(stdout.trim());
  if (!Number.isFinite(bytes) || bytes <= 0) {
    throw new Error(`Invalid zero-plugin host RSS output: ${stdout}`);
  }
  return bytes;
}

async function writeFourRepresentativePlugins(): Promise<{
  lumenDir: string;
  memoryDir: string;
  retryDir: string;
  shareDir: string;
}> {
  const lumenDir = await writePluginDir(
    "paseo-lumen",
    `
      import { defineRpc, defineSubscription } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const statusRpc = defineRpc({
        name: "lumen.status",
        input: z.object({ cwd: z.string() }),
        output: z.object({ ok: z.boolean() }),
      });
      const memoryRpc = defineRpc({
        name: "host.memory",
        input: z.object({}),
        output: z.object({
          pid: z.number(),
          rss: z.number(),
          heapUsed: z.number(),
          heapTotal: z.number(),
          external: z.number(),
        }),
      });
      const eventsSub = defineSubscription({
        name: "lumen.events",
        input: z.object({ id: z.string() }),
        event: z.object({ seq: z.number() }),
      });
      export default function setup(ctx: PluginServerContext) {
        ctx.handle(statusRpc, async () => ({ ok: true }));
        ctx.handle(memoryRpc, async () => {
          const mem = process.memoryUsage();
          return {
            pid: process.pid,
            rss: mem.rss,
            heapUsed: mem.heapUsed,
            heapTotal: mem.heapTotal,
            external: mem.external,
          };
        });
        ctx.handle(eventsSub, () => () => {});
        return () => {};
      }
    `,
  );

  const memoryDir = await writePluginDir(
    "observational-memory",
    `
      import { defineSettings } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const settingsDef = defineSettings({
        id: "memory",
        scope: "host",
        version: 1,
        schema: z.object({ enabled: z.boolean().default(true) }),
      });
      export default function setup(ctx: PluginServerContext) {
        ctx.registerSettings(settingsDef);
        ctx.addHook("agent.handoff.before", async ({ request }) => request);
        return () => {};
      }
    `,
  );

  const retryDir = await writePluginDir(
    "turn-retry",
    `
      import { defineSettings } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const retrySettings = defineSettings({
        id: "retry",
        scope: "host",
        version: 1,
        schema: z.object({ maxRetries: z.number().int().default(3) }),
      });
      export default function setup(ctx: PluginServerContext) {
        ctx.registerSettings(retrySettings);
        ctx.addHook("agent.turn.finish.before", async (event) => {
          if (event.outcome.kind === "failed" && event.attempt < 3) {
            return { action: "continue", prompt: "Retry once." };
          }
          return { action: "finish" };
        });
        return () => {};
      }
    `,
  );

  const shareDir = await writePluginDir(
    "conversation-share",
    `
      import { defineRpc } from "@getpaseo/plugin";
      import type { PluginServerContext } from "@getpaseo/plugin/server";
      import { z } from "zod";
      const shareRpc = defineRpc({
        name: "share.create",
        input: z.object({ agentId: z.string() }),
        output: z.object({ url: z.string() }),
      });
      export default function setup(ctx: PluginServerContext) {
        ctx.handle(shareRpc, async ({ agentId }) => ({ url: "https://example.test/" + agentId }));
        return () => {};
      }
    `,
  );

  return { lumenDir, memoryDir, retryDir, shareDir };
}

afterEach(async () => {
  await Promise.all(activeRuntimes.splice(0).map((runtime) => runtime.stopAll()));
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("SharedPluginHost SLO verification", () => {
  it("runs 4 representative external plugins in 1 pure-Node PID under 35 MB RSS, < 20 MB delta, and < 0.2 ms hook p95", async () => {
    expect(existsSync(DIST_BUNDLE_PATH)).toBe(true);

    const runtimePort = createBuiltBundleRuntimePort();
    const launchSpec = await resolveSharedHostLaunchSpec(runtimePort);
    expect(launchSpec.kind).toBe("node");
    expect(launchSpec.entryPath).toBe(DIST_BUNDLE_PATH);

    const zeroPluginRssBytes = await measureZeroPluginHostRssBytes(
      launchSpec.execPath,
      launchSpec.execArgv,
      launchSpec.kind,
    );

    const settingsDir = await makeTempDir("paseo-slo-settings-");
    const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
      settingsDirectory: settingsDir,
      sessionHost: createFakeSessionHost(),
      sharedHostRuntimePort: runtimePort,
    });
    activeRuntimes.push(runtime);

    const { lumenDir, memoryDir, retryDir, shareDir } = await writeFourRepresentativePlugins();

    await runtime.startPlugin("paseo-lumen", lumenDir);
    await Promise.all([
      runtime.startPlugin("observational-memory", memoryDir),
      runtime.startPlugin("turn-retry", retryDir),
      runtime.startPlugin("conversation-share", shareDir),
    ]);

    const hostInfo = runtime.getSharedHostInfo();
    expect(hostInfo).not.toBeNull();
    expect(hostInfo?.runtimeKind).toBe("node");

    const pluginIds = ["paseo-lumen", "observational-memory", "turn-retry", "conversation-share"];
    const pids = new Set(pluginIds.map((id) => runtime.getPluginExecutionState(id).pid));
    expect(pids.size).toBe(1);
    expect(pids.has(hostInfo?.pid ?? -1)).toBe(true);

    await runtime.invoke("paseo-lumen", "lumen.status", { cwd: "/repo" });
    await runtime.invoke("conversation-share", "share.create", { agentId: "agent-1" });

    const hookEvent = {
      agent: {
        id: "agent-slo",
        workspaceId: "wks-1",
        parentAgentId: null,
        provider: "codex",
        cwd: "/repo",
        title: "SLO",
        background: false,
        metadata: {},
      },
      turnId: "turn-1",
      outcome: { kind: "completed" as const },
      attempt: 0,
      lastAssistantText: "done",
    };

    for (let i = 0; i < 50; i += 1) {
      const decision = await runtime.beforeTurnFinish(hookEvent);
      expect(decision).toEqual({ action: "finish" });
    }

    const iterations = 250;
    const samplesMs: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const started = process.hrtime.bigint();
      const decision = await runtime.beforeTurnFinish(hookEvent);
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      expect(decision).toEqual({ action: "finish" });
      samplesMs.push(elapsedMs);
    }
    samplesMs.sort((a, b) => a - b);
    const hookP50Ms = percentile(samplesMs, 0.5);
    const hookP95Ms = percentile(samplesMs, 0.95);
    const hookP99Ms = percentile(samplesMs, 0.99);

    const fourPluginMem = parseHostMemorySnapshot(
      await runtime.invoke("paseo-lumen", "host.memory", {}),
    );

    const zeroPluginRssMb = zeroPluginRssBytes / MB;
    const fourPluginRssMb = fourPluginMem.rss / MB;
    const fourPluginDeltaMb = (fourPluginMem.rss - zeroPluginRssBytes) / MB;

    process.stderr.write(
      `[SharedPluginHost SLO / pure-node] pid=${fourPluginMem.pid} ` +
        `0-plugin RSS=${zeroPluginRssMb.toFixed(2)} MB, 4-plugin RSS=${fourPluginRssMb.toFixed(2)} MB ` +
        `(4-plugin delta=${fourPluginDeltaMb.toFixed(2)} MB, heapUsed=${(fourPluginMem.heapUsed / MB).toFixed(2)} MB, external=${(fourPluginMem.external / MB).toFixed(2)} MB), ` +
        `agent.turn.finish.before p50=${hookP50Ms.toFixed(4)} ms p95=${hookP95Ms.toFixed(4)} ms p99=${hookP99Ms.toFixed(4)} ms\n`,
    );

    expect(fourPluginRssMb).toBeLessThan(35);
    expect(fourPluginDeltaMb).toBeLessThan(20);
    expect(hookP95Ms).toBeLessThan(0.2);
  }, 30_000);

  it.skipIf(!existsSync(ELECTRON_BINARY_PATH))(
    "falls back to single Electron host process under 85 MB RSS and < 20 MB 4-plugin delta when pure Node is unavailable",
    async () => {
      const runtimePort = createElectronFallbackRuntimePort(ELECTRON_BINARY_PATH);
      const launchSpec = await resolveSharedHostLaunchSpec(runtimePort);
      expect(launchSpec.kind).toBe("electron");
      expect(launchSpec.execPath).toBe(ELECTRON_BINARY_PATH);
      expect(launchSpec.entryPath).toBe(DIST_BUNDLE_PATH);

      const zeroPluginRssBytes = await measureZeroPluginHostRssBytes(
        launchSpec.execPath,
        launchSpec.execArgv,
        launchSpec.kind,
      );

      const settingsDir = await makeTempDir("paseo-slo-electron-settings-");
      const runtime = new PluginRuntime(pino({ level: "silent" }), "0.18.2", {
        settingsDirectory: settingsDir,
        sessionHost: createFakeSessionHost(),
        sharedHostRuntimePort: runtimePort,
      });
      activeRuntimes.push(runtime);

      const { lumenDir, memoryDir, retryDir, shareDir } = await writeFourRepresentativePlugins();

      await runtime.startPlugin("paseo-lumen", lumenDir);
      await Promise.all([
        runtime.startPlugin("observational-memory", memoryDir),
        runtime.startPlugin("turn-retry", retryDir),
        runtime.startPlugin("conversation-share", shareDir),
      ]);

      const hostInfo = runtime.getSharedHostInfo();
      expect(hostInfo).not.toBeNull();
      expect(hostInfo?.runtimeKind).toBe("electron");

      const pluginIds = ["paseo-lumen", "observational-memory", "turn-retry", "conversation-share"];
      const pids = new Set(pluginIds.map((id) => runtime.getPluginExecutionState(id).pid));
      expect(pids.size).toBe(1);
      expect(pids.has(hostInfo?.pid ?? -1)).toBe(true);

      const fourPluginMem = parseHostMemorySnapshot(
        await runtime.invoke("paseo-lumen", "host.memory", {}),
      );

      const zeroPluginRssMb = zeroPluginRssBytes / MB;
      const fourPluginRssMb = fourPluginMem.rss / MB;
      const fourPluginDeltaMb = (fourPluginMem.rss - zeroPluginRssBytes) / MB;

      process.stderr.write(
        `[SharedPluginHost SLO / electron-fallback] pid=${fourPluginMem.pid} ` +
          `0-plugin RSS=${zeroPluginRssMb.toFixed(2)} MB, 4-plugin RSS=${fourPluginRssMb.toFixed(2)} MB ` +
          `(4-plugin delta=${fourPluginDeltaMb.toFixed(2)} MB, heapUsed=${(fourPluginMem.heapUsed / MB).toFixed(2)} MB)\n`,
      );

      expect(fourPluginRssMb).toBeLessThan(85);
      expect(fourPluginDeltaMb).toBeLessThan(20);
    },
    30_000,
  );
});
