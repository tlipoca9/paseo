import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { PluginRuntime } from "./runtime.js";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) {
    await fn().catch(() => undefined);
  }
});

async function startDaemon(
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon(options);
  cleanups.push(() => instance.close());
  return instance;
}

async function connectApi(
  instance: TestPaseoDaemon,
  options?: { sessionPermissions?: string[] },
) {
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: randomUUID(),
    reconnect: { enabled: false },
    ...(options?.sessionPermissions ? { sessionPermissions: options.sessionPermissions } : {}),
  });
  await client.connect();
  const paseo = createPaseoApi(client);
  cleanups.push(async () => {
    await paseo.dispose().catch(() => undefined);
    await client.close().catch(() => undefined);
  });
  return { client, paseo };
}

async function waitForOnlineHost(paseo: PaseoApi): Promise<string> {
  let serverId: string | null = null;
  await expect
    .poll(async () => {
      const list = await paseo.hosts.list();
      const ready = list.hosts.find((host) => host.status === "online" && host.serverId);
      serverId = ready?.serverId ?? null;
      return serverId;
    })
    .not.toBeNull();
  return serverId!;
}

test("paseo.plugins.invokeRpc and observeRpc work across connected hosts (JSON, 4 MiB binary, timeout, dispose, access_denied)", async () => {
  const target = await startDaemon();
  const local = await startDaemon();

  const targetOwner = await connectApi(target);
  const localOwner = await connectApi(local);

  const pluginDir = await mkdtemp(path.join(tmpdir(), "paseo-rpc-sdk-ext-"));
  cleanups.push(() => rm(pluginDir, { recursive: true, force: true }));

  await writeFile(
    path.join(pluginDir, "paseo-plugin.json"),
    JSON.stringify({
      id: "sdk-rpc-probe",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
      runtime: { isolation: "process" },
    }),
  );
  await writeFile(
    path.join(pluginDir, "index.server.ts"),
    `
import { createHash } from "node:crypto";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const echoRpc = defineRpc({
  name: "probe.echo",
  input: z.object({ value: z.string() }),
  output: z.object({ echoed: z.string() }),
});
const binaryRpc = defineRpc({
  name: "probe.binary",
  input: z.instanceof(Uint8Array),
  output: z.object({ bytes: z.number(), sha256: z.string() }),
});
const slowRpc = defineRpc({
  name: "probe.slow",
  input: z.object({ delayMs: z.number() }),
  output: z.object({ ok: z.boolean() }),
});
const streamSub = defineSubscription({
  name: "probe.stream",
  input: z.object({ tag: z.string() }),
  event: z.union([z.object({ kind: z.literal("json"), tag: z.string() }), z.instanceof(Uint8Array)]),
});

export default function contribute(server) {
  server.handle(echoRpc, async ({ value }) => ({ echoed: value }));
  server.handle(binaryRpc, async (buf) => ({
    bytes: buf.byteLength,
    sha256: createHash("sha256").update(buf).digest("hex"),
  }));
  server.handle(slowRpc, async ({ delayMs }) => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { ok: true };
  });
  server.handle(streamSub, ({ tag }, { push, signal }) => {
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      void (async () => {
        if (signal.aborted) return;
        await push({ kind: "json", tag });
        if (signal.aborted) return;
        await push(new Uint8Array([1, 2, 3, 4]));
      })();
    });
  });
  return () => {};
}
`,
  );

  await targetOwner.client.patchDaemonConfig({ pluginsEnabled: true });
  await targetOwner.client.installDirectoryPlugin(pluginDir);

  await localOwner.paseo.hosts.add({ connection: `127.0.0.1:${target.port}` });
  const remoteServerId = await waitForOnlineHost(localOwner.paseo);

  const remote = await localOwner.paseo.hosts.client(remoteServerId);
  try {
    // 1. JSON invokeRpc
    const echoed = await remote.plugins.invokeRpc("sdk-rpc-probe", "probe.echo", {
      value: "hello-remote",
    });
    expect(echoed).toEqual({ echoed: "hello-remote" });

    // 2. 4 MiB binary Uint8Array invokeRpc over routed host channel
    const payload = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 4096) payload[i] = (i >>> 12) & 0xff;
    const expectedHash = createHash("sha256").update(payload).digest("hex");
    const binRes = await remote.plugins.invokeRpc("sdk-rpc-probe", "probe.binary", payload);
    expect(binRes).toEqual({ bytes: payload.byteLength, sha256: expectedHash });

    // 3. Short custom timeout rejects promptly
    const t0 = Date.now();
    await expect(
      remote.plugins.invokeRpc("sdk-rpc-probe", "probe.slow", { delayMs: 5_000 }, { timeout: 200 }),
    ).rejects.toThrow(/No response to plugin\.rpc\.invoke\.request after 200ms/i);
    expect(Date.now() - t0).toBeLessThan(3_000);

    // 4. Missing plugin produces wire handler_error
    await expect(
      remote.plugins.invokeRpc("nonexistent-plugin", "probe.echo", {}),
    ).rejects.toMatchObject({ code: "handler_error" });

    // 5. observeRpc receives both JSON and binary events and releases cleanly
    const events: unknown[] = [];
    const sub = remote.plugins.observeRpc(
      "sdk-rpc-probe",
      "probe.stream",
      { tag: "live" },
      {
        event(ev) {
          events.push(ev);
        },
        closed() {},
      },
    );
    await sub.ready;
    await expect.poll(() => events.length).toBe(2);
    expect(events[0]).toEqual({ kind: "json", tag: "live" });
    expect(events[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(events[1] as Uint8Array)).toEqual([1, 2, 3, 4]);
    await sub.release();
  } finally {
    await remote.dispose();
  }

  // 6. Disposed API rejects/throws "Paseo API is disposed"
  await expect(remote.plugins.invokeRpc("sdk-rpc-probe", "probe.echo", { value: "x" })).rejects.toThrow(
    "Paseo API is disposed",
  );
  expect(() =>
    remote.plugins.observeRpc(
      "sdk-rpc-probe",
      "probe.stream",
      { tag: "x" },
      { event() {}, closed() {} },
    ),
  ).toThrow("Paseo API is disposed");

  // 7. Insufficient permissions (missing daemon.manage) rejects with wire code access_denied
  const viewer = await connectApi(local, { sessionPermissions: ["daemon.read", "workspace.read"] });
  const viewerRemote = await viewer.paseo.hosts.client(remoteServerId);
  try {
    await expect(
      viewerRemote.plugins.invokeRpc("sdk-rpc-probe", "probe.echo", { value: "blocked" }),
    ).rejects.toMatchObject({ code: "access_denied" });
  } finally {
    await viewerRemote.dispose();
  }
}, 60_000);

test("PluginServerContext exposes startup paseo and daemonReady across cold boot, mid-init race, and hot reload", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "paseo-daemon-ready-"));
  cleanups.push(() => rm(workDir, { recursive: true, force: true }));
  const pluginDir = path.join(workDir, "ready-probe");
  await mkdir(pluginDir);

  await writeFile(
    path.join(pluginDir, "paseo-plugin.json"),
    JSON.stringify({
      id: "ready-probe",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
      runtime: { isolation: "process" },
    }),
  );
  await writeFile(
    path.join(pluginDir, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const statusRpc = defineRpc({
  name: "ready.status",
  input: z.object({}),
  output: z.object({
    hasStartupPaseo: z.boolean(),
    hasPluginsActions: z.boolean(),
    daemonReadyResolved: z.boolean(),
  }),
});

export default function contribute(server) {
  let daemonReadyResolved = false;
  const hasStartupPaseo = Boolean(server.paseo);
  const hasPluginsActions =
    typeof server.paseo?.plugins?.invokeRpc === "function" &&
    typeof server.paseo?.plugins?.observeRpc === "function";
  void server.daemonReady?.then(() => {
    daemonReadyResolved = true;
  });
  server.handle(statusRpc, async () => ({
    hasStartupPaseo,
    hasPluginsActions,
    daemonReadyResolved,
  }));
  return () => {};
}
`,
  );

  // Part A: Full daemon cold boot with pre-configured plugin (starts during bootstrap BEFORE
  // wsServer.agentMessages.start(), then resolves daemonReady after markDaemonReady()),
  // followed by a hot reload after startup (resolves daemonReady immediately via initialize).
  const coldDaemon = await startDaemon({
    pluginsEnabled: true,
    plugins: {
      "ready-probe": { enabled: true, source: "directory", path: pluginDir },
    },
  });
  const c2 = await connectApi(coldDaemon);
  await expect
    .poll(() => c2.paseo.plugins.invokeRpc("ready-probe", "ready.status", {}))
    .toEqual({
      hasStartupPaseo: true,
      hasPluginsActions: true,
      daemonReadyResolved: true,
    });

  // Hot reload after daemon startup: initialize carries daemonReady: true immediately
  await c2.client.reloadPlugin("ready-probe");
  await expect
    .poll(() => c2.paseo.plugins.invokeRpc("ready-probe", "ready.status", {}))
    .toEqual({
      hasStartupPaseo: true,
      hasPluginsActions: true,
      daemonReadyResolved: true,
    });

  // Part B: Direct PluginRuntime deferDaemonReady gate stays pending until markDaemonReady(),
  // AND resolves cleanly when markDaemonReady() fires while a plugin is mid-initialize.
  const runtime = new PluginRuntime(pino({ level: "silent" }), resolveDaemonVersion(import.meta.url), {
    deferDaemonReady: true,
    sessionHost: {
      attachPluginSocket: async (_pluginId, socket) => {
        const closed = new Promise<void>((resolve) => {
          socket.once("close", () => resolve());
        });
        socket.on("message", (frame) => {
          if (typeof frame !== "string") return;
          const message = JSON.parse(frame) as { type?: string };
          if (message.type !== "hello") return;
          socket.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "status",
                payload: {
                  status: "server_info",
                  serverId: "srv_test",
                  hostname: "srv_test",
                  version: resolveDaemonVersion(import.meta.url),
                  features: { pluginSubscriptions: true, connectedHosts: true },
                },
              },
            }),
          );
        });
        return { closed };
      },
    },
  });
  cleanups.push(() => runtime.stopAll());

  await runtime.startPlugin("ready-probe", pluginDir, () => true);
  const beforeMark = await runtime.invoke("ready-probe", "ready.status", {});
  expect(beforeMark).toEqual({
    hasStartupPaseo: true,
    hasPluginsActions: true,
    daemonReadyResolved: false,
  });

  runtime.markDaemonReady();
  await expect
    .poll(() => runtime.invoke("ready-probe", "ready.status", {}))
    .toEqual({
      hasStartupPaseo: true,
      hasPluginsActions: true,
      daemonReadyResolved: true,
    });

  // Part C: Mid-initialize race — markDaemonReady() fires BEFORE plugin finishes initialize/connect
  const raceRuntime = new PluginRuntime(
    pino({ level: "silent" }),
    resolveDaemonVersion(import.meta.url),
    {
      deferDaemonReady: true,
      sessionHost: {
        attachPluginSocket: async (_pluginId, socket) => {
          const closed = new Promise<void>((resolve) => {
            socket.once("close", () => resolve());
          });
          socket.on("message", (frame) => {
            if (typeof frame !== "string") return;
            const message = JSON.parse(frame) as { type?: string };
            if (message.type !== "hello") return;
            // Fire markDaemonReady() BEFORE hello/connect completes (mid-initialize!)
            raceRuntime.markDaemonReady();
            socket.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_test",
                    hostname: "srv_test",
                    version: resolveDaemonVersion(import.meta.url),
                    features: { pluginSubscriptions: true, connectedHosts: true },
                  },
                },
              }),
            );
          });
          return { closed };
        },
      },
    },
  );
  cleanups.push(() => raceRuntime.stopAll());

  await raceRuntime.startPlugin("ready-probe", pluginDir, () => true);
  await expect
    .poll(() => raceRuntime.invoke("ready-probe", "ready.status", {}))
    .toEqual({
      hasStartupPaseo: true,
      hasPluginsActions: true,
      daemonReadyResolved: true,
    });

  // Part D: Shared isolation mode also exposes startup paseo and deferred daemonReady
  const sharedPluginDir = path.join(workDir, "ready-probe-shared");
  await mkdir(sharedPluginDir);
  await writeFile(
    path.join(sharedPluginDir, "paseo-plugin.json"),
    JSON.stringify({
      id: "ready-probe-shared",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
      runtime: { isolation: "shared" },
    }),
  );
  await writeFile(
    path.join(sharedPluginDir, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const statusRpc = defineRpc({
  name: "ready.status",
  input: z.object({}),
  output: z.object({
    hasStartupPaseo: z.boolean(),
    hasPluginsActions: z.boolean(),
    daemonReadyResolved: z.boolean(),
  }),
});

export default function contribute(server) {
  let daemonReadyResolved = false;
  const hasStartupPaseo = Boolean(server.paseo);
  const hasPluginsActions =
    typeof server.paseo?.plugins?.invokeRpc === "function" &&
    typeof server.paseo?.plugins?.observeRpc === "function";
  void server.daemonReady?.then(() => {
    daemonReadyResolved = true;
  });
  server.handle(statusRpc, async () => ({
    hasStartupPaseo,
    hasPluginsActions,
    daemonReadyResolved,
  }));
  return () => {};
}
`,
  );

  const sharedRuntime = new PluginRuntime(
    pino({ level: "silent" }),
    resolveDaemonVersion(import.meta.url),
    {
      deferDaemonReady: true,
      sessionHost: {
        attachPluginSocket: async (_pluginId, socket) => {
          const closed = new Promise<void>((resolve) => {
            socket.once("close", () => resolve());
          });
          socket.on("message", (frame) => {
            if (typeof frame !== "string") return;
            const message = JSON.parse(frame) as { type?: string };
            if (message.type !== "hello") return;
            socket.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_test",
                    hostname: "srv_test",
                    version: resolveDaemonVersion(import.meta.url),
                    features: { pluginSubscriptions: true, connectedHosts: true },
                  },
                },
              }),
            );
          });
          return { closed };
        },
      },
    },
  );
  cleanups.push(() => sharedRuntime.stopAll());

  await sharedRuntime.startPlugin("ready-probe-shared", sharedPluginDir, () => true);
  expect(await sharedRuntime.invoke("ready-probe-shared", "ready.status", {})).toEqual({
    hasStartupPaseo: true,
    hasPluginsActions: true,
    daemonReadyResolved: false,
  });
  sharedRuntime.markDaemonReady();
  await expect
    .poll(() => sharedRuntime.invoke("ready-probe-shared", "ready.status", {}))
    .toEqual({
      hasStartupPaseo: true,
      hasPluginsActions: true,
      daemonReadyResolved: true,
    });
}, 60_000);
