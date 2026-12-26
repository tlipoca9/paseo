import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import {
  buildSharedHostEnv,
  createDefaultSharedHostRuntimePort,
  resolveSharedHostLaunchSpec,
} from "./node-runtime.js";
import { SharedHostFrameDecoder } from "./shared-host-channel.js";
import { SharedPluginHost, type SharedHostCrashEvent } from "./shared-host.js";
import type { PluginChild } from "./runtime.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DIST_SHARED_HOST_DIR = path.join(PACKAGE_ROOT, "dist/server/plugin-shared-host");
const tempDirs: string[] = [];

function wrapPluginBundle(body: string): string {
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${body}\nreturn module.exports;\n})`;
}

function attachFakeSessionHandshake(child: PluginChild, pluginId: string): void {
  child.on("message", (raw) => {
    const message = raw as { type?: string; data?: string | Uint8Array; isBinary?: boolean };
    if (message.type !== "paseo_frame" || message.isBinary || typeof message.data !== "string") {
      return;
    }
    const parsed = JSON.parse(message.data) as { type?: string; clientId?: string };
    if (parsed.type !== "hello") return;
    if (parsed.clientId !== `plugin:${pluginId}`) return;
    child.send({
      type: "paseo_frame",
      isBinary: false,
      data: JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "shared-host-test",
            hostname: "shared-host-test",
            version: "0.18.2",
            protocolHash: PROTOCOL_BUILD_HASH,
            features: {},
          },
        },
      }),
    });
  });
}

async function initializeSlot(
  host: SharedPluginHost,
  pluginId: string,
  bundle: string,
): Promise<{ child: PluginChild; stdout: string[]; stderr: string[] }> {
  const child = await host.openSlot({
    pluginId,
    slotId: `${pluginId}-${Date.now()}-${Math.random()}`,
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.on("data", (chunk) => stdout.push(chunk.toString()));
  child.stderr?.on("data", (chunk) => stderr.push(chunk.toString()));
  attachFakeSessionHandshake(child, pluginId);

  const ready = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Slot ${pluginId} timed out`)), 10_000);
    child.on("message", (raw) => {
      const message = raw as { type?: string; error?: string };
      if (message.type === "ready") {
        clearTimeout(timeout);
        resolve();
      } else if (message.type === "fatal") {
        clearTimeout(timeout);
        reject(new Error(message.error ?? "fatal"));
      }
    });
  });

  child.send({
    type: "initialize",
    pluginId,
    pluginDirectory: process.cwd(),
    appVersion: "0.18.2",
    bundle,
  });
  await ready;
  return { child, stdout, stderr };
}

function invokeSlotRpc(child: PluginChild, method: string, input: unknown): Promise<unknown> {
  const requestId = `req-${Date.now()}-${Math.random()}`;
  return new Promise((resolve, reject) => {
    const onMessage = (raw: unknown) => {
      const message = raw as {
        type?: string;
        requestId?: string;
        output?: unknown;
        error?: string;
      };
      if (message.requestId !== requestId) return;
      if (message.type === "result") resolve(message.output);
      else if (message.type === "error") reject(new Error(message.error ?? "error"));
    };
    const onClose = () => reject(new Error("Slot closed"));
    child.on("message", onMessage);
    child.on("close", onClose);
    child.send({ type: "invoke", requestId, method, input });
  });
}

async function shutdownSlot(child: PluginChild): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    child.on("close", () => resolve());
  });
  child.send({ type: "shutdown" });
  await closed;
}

const activeHosts: SharedPluginHost[] = [];

afterEach(async () => {
  await Promise.all(activeHosts.splice(0).map((host) => host.dispose()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SharedPluginHost (real OS host process)", () => {
  it("runs 4 plugins in 1 shared OS PID with isolated globals, routed logs, independent shutdown, and binary Uint8Array RPC", async () => {
    const host = new SharedPluginHost({ logger: pino({ level: "silent" }) });
    activeHosts.push(host);

    const makeBundle = (tag: string) =>
      wrapPluginBundle(`
        const { defineRpc } = require("@getpaseo/plugin");
        const { z } = require("zod");
        globalThis.tag = ${JSON.stringify(tag)};
        process.env.PLUGIN_TAG = ${JSON.stringify(tag)};
        const infoRpc = defineRpc({
          name: "info",
          input: z.object({}),
          output: z.object({ pid: z.number(), tag: z.string(), envTag: z.string() }),
        });
        const echoBytes = defineRpc({
          name: "echo-bytes",
          input: z.instanceof(Uint8Array),
          output: z.instanceof(Uint8Array),
        });
        exports.default = (server) => {
          console.log("boot:" + ${JSON.stringify(tag)});
          console.error("warn:" + ${JSON.stringify(tag)});
          server.handle(infoRpc, () => ({
            pid: process.pid,
            tag: globalThis.tag,
            envTag: process.env.PLUGIN_TAG,
          }));
          server.handle(echoBytes, (bytes) => {
            const copy = new Uint8Array(bytes.byteLength);
            for (let i = 0; i < bytes.byteLength; i += 1) copy[i] = bytes[i] ^ 0xff;
            return copy;
          });
          return () => {
            console.log("stop:" + ${JSON.stringify(tag)});
          };
        };
      `);

    const slots = await Promise.all([
      initializeSlot(host, "p1", makeBundle("one")),
      initializeSlot(host, "p2", makeBundle("two")),
      initializeSlot(host, "p3", makeBundle("three")),
      initializeSlot(host, "p4", makeBundle("four")),
    ]);

    const hostInfo = host.getHostInfo();
    expect(hostInfo).not.toBeNull();
    expect(hostInfo!.runtimeKind).toBe("node");

    const infos = (await Promise.all(
      slots.map((slot) => invokeSlotRpc(slot.child, "info", {})),
    )) as Array<{ pid: number; tag: string; envTag: string }>;

    const pids = new Set(infos.map((info) => info.pid));
    expect(pids.size).toBe(1);
    expect(infos[0]!.pid).toBe(hostInfo!.pid);
    expect(infos.map((info) => info.tag)).toEqual(["one", "two", "three", "four"]);
    expect(infos.map((info) => info.envTag)).toEqual(["one", "two", "three", "four"]);

    expect(slots[0]!.stdout.join("")).toContain("boot:one");
    expect(slots[0]!.stdout.join("")).not.toContain("boot:two");
    expect(slots[0]!.stderr.join("")).toContain("warn:one");
    expect(slots[1]!.stdout.join("")).toContain("boot:two");
    expect(slots[1]!.stdout.join("")).not.toContain("boot:one");

    const binaryInput = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
    const binaryOutput = await invokeSlotRpc(slots[0]!.child, "echo-bytes", binaryInput);
    expect(binaryOutput instanceof Uint8Array).toBe(true);
    expect([...(binaryOutput as Uint8Array)]).toEqual([0xef, 0xdf, 0xcf, 0xbf]);

    // Shut down p2 independently; p1, p3, p4 stay alive on the exact same OS PID.
    await shutdownSlot(slots[1]!.child);
    expect(slots[1]!.stdout.join("")).toContain("stop:two");

    const remainingInfo = (await invokeSlotRpc(slots[2]!.child, "info", {})) as {
      pid: number;
      tag: string;
    };
    expect(remainingInfo).toEqual({ pid: hostInfo!.pid, tag: "three", envTag: "three" });
  });

  it("auto-shuts down after the idle grace period once the final slot closes", async () => {
    const host = new SharedPluginHost({
      logger: pino({ level: "silent" }),
      idleGraceMs: 120,
    });
    activeHosts.push(host);

    const bundle = wrapPluginBundle(`
      exports.default = () => () => undefined;
    `);
    const slot = await initializeSlot(host, "solo", bundle);
    const firstPid = host.getHostInfo()?.pid;
    expect(firstPid).toBeTypeOf("number");

    await shutdownSlot(slot.child);
    // Still alive immediately during grace window.
    expect(host.getHostInfo()?.pid).toBe(firstPid);

    await expect.poll(() => host.getHostInfo(), { timeout: 2_000 }).toBeNull();
  });

  it("attributes an OS host crash to the sole in-flight plugin and avoids false blame on concurrent in-flight plugins", async () => {
    const crashEvents: SharedHostCrashEvent[] = [];
    const host = new SharedPluginHost({
      logger: pino({ level: "silent" }),
      onHostCrash: (event) => crashEvents.push(event),
    });
    activeHosts.push(host);

    const killerBundle = wrapPluginBundle(`
      const { defineRpc } = require("@getpaseo/plugin");
      const { z } = require("zod");
      const boom = defineRpc({ name: "boom", input: z.object({}), output: z.null() });
      exports.default = (server) => {
        server.handle(boom, () => {
          process.kill(process.pid, "SIGKILL");
          return null;
        });
        return () => undefined;
      };
    `);
    const healthyBundle = wrapPluginBundle(`
      exports.default = () => () => undefined;
    `);

    const slotA = await initializeSlot(host, "killer", killerBundle);
    const slotB = await initializeSlot(host, "bystander", healthyBundle);

    const endA = host.beginInFlight("killer");
    const closedA = once(slotA.child as unknown as NodeJS.EventEmitter, "close");
    const closedB = once(slotB.child as unknown as NodeJS.EventEmitter, "close");
    void invokeSlotRpc(slotA.child, "boom", {}).catch(() => undefined);
    await Promise.all([closedA, closedB]);
    endA();

    expect(crashEvents).toHaveLength(1);
    expect(crashEvents[0]!.attribution).toEqual({ kind: "blamed", pluginId: "killer" });
    expect(crashEvents[0]!.affectedPluginIds.sort()).toEqual(["bystander", "killer"]);

    // Second crash with two concurrent in-flight plugins -> ambiguous, no false single blame!
    const slotA2 = await initializeSlot(host, "killer", killerBundle);
    const slotB2 = await initializeSlot(host, "bystander", healthyBundle);
    const endA2 = host.beginInFlight("killer");
    const endB2 = host.beginInFlight("bystander");
    const closedA2 = once(slotA2.child as unknown as NodeJS.EventEmitter, "close");
    const closedB2 = once(slotB2.child as unknown as NodeJS.EventEmitter, "close");
    void invokeSlotRpc(slotA2.child, "boom", {}).catch(() => undefined);
    await Promise.all([closedA2, closedB2]);
    endA2();
    endB2();

    expect(crashEvents).toHaveLength(2);
    expect(crashEvents[1]!.attribution).toEqual({
      kind: "ambiguous",
      suspects: ["bystander", "killer"],
    });
  });

  it("boots the built shared-plugin-host bundle in an isolated directory with no node_modules ancestors", async () => {
    expect(
      existsSync(path.join(DIST_SHARED_HOST_DIR, "shared-plugin-host.mjs")),
      "Run `npm run build --workspace=@getpaseo/server` before testing the bundled shared plugin host",
    ).toBe(true);

    // Mirror packaged app.asar.unpacked layout: pure system Node executes the unpacked host directory
    // with no workspace node_modules reachable along its parent path.
    const isolatedDir = await mkdtemp(path.join(tmpdir(), "paseo-unpacked-shared-host-"));
    tempDirs.push(isolatedDir);
    const copiedHostDir = path.join(isolatedDir, "plugin-shared-host");
    await cp(DIST_SHARED_HOST_DIR, copiedHostDir, { recursive: true });

    const defaultPort = createDefaultSharedHostRuntimePort();
    const fakeModulePath = path.join(isolatedDir, "server/plugins/shared-host.js");
    const host = new SharedPluginHost({
      logger: pino({ level: "silent" }),
      runtimePort: {
        ...defaultPort,
        modulePath: fakeModulePath,
      },
    });
    activeHosts.push(host);

    const bundle = wrapPluginBundle(`
      const { defineRpc } = require("@getpaseo/plugin");
      const { z } = require("zod");
      const pingRpc = defineRpc({
        name: "ping",
        input: z.object({ value: z.string() }),
        output: z.object({ echoed: z.string() }),
      });
      exports.default = (server) => {
        server.handle(pingRpc, ({ value }) => ({ echoed: value }));
        return () => undefined;
      };
    `);

    const slot = await initializeSlot(host, "unpacked-smoke", bundle);
    expect(host.getHostInfo()?.runtimeKind).toBe("node");
    const response = await invokeSlotRpc(slot.child, "ping", { value: "unpacked-ok" });
    expect(response).toEqual({ echoed: "unpacked-ok" });
    await shutdownSlot(slot.child);
  });

  it("exits shared-host-process fail-closed on truncated stdin frame at EOF", async () => {
    const port = createDefaultSharedHostRuntimePort();
    const spec = await resolveSharedHostLaunchSpec(port);
    const child = spawn(spec.execPath, [...spec.execArgv, spec.entryPath], {
      env: buildSharedHostEnv(port.env, spec.kind),
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const stderrChunks: string[] = [];
    child.stderr?.on("data", (chunk: Buffer | string) => stderrChunks.push(chunk.toString()));

    const ready = new Promise<void>((resolve, reject) => {
      const readable = child.stdio[3] as Readable;
      const decoder = new SharedHostFrameDecoder((raw) => {
        if ((raw as { type?: string }).type === "host.ready") {
          readable.removeAllListeners("data");
          resolve();
        }
      });
      readable.on("data", (chunk: Buffer) => {
        try {
          decoder.push(chunk);
        } catch (err) {
          reject(err);
        }
      });
    });
    await ready;

    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
    // Write a truncated 3-byte header and close stdin -> host process must fail-closed with exit code 1.
    child.stdin!.write(Buffer.from([0x00, 0x00, 0x01]));
    child.stdin!.end();

    const [code] = await exited;
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("Truncated shared host frame at EOF");
  });

  it("fails closed on pre-ready and post-ready truncated EOF from host process, and isolates dying host teardown from replacement host slots", async () => {
    const scriptDir = await mkdtemp(path.join(tmpdir(), "paseo-fake-shared-host-"));
    tempDirs.push(scriptDir);

    // 1. Pre-ready truncated EOF rejects openSlot immediately (no 10s ready hang)
    const { mkdir } = await import("node:fs/promises");
    const preReadyScript = path.join(scriptDir, "pre-ready-truncated.mjs");
    await writeFile(
      preReadyScript,
      `
        import net from "node:net";
        const out = new net.Socket({ fd: 3, readable: false, writable: true });
        out.end(Buffer.from([0x00, 0x00, 0x02]));
        setInterval(() => {}, 1000);
      `,
    );
    const defaultPort = createDefaultSharedHostRuntimePort();
    const activeBundleDir = path.join(scriptDir, "plugin-shared-host");
    const activeBundlePath = path.join(activeBundleDir, "shared-plugin-host.mjs");
    await mkdir(activeBundleDir, { recursive: true });
    await cp(preReadyScript, activeBundlePath, { force: true });
    const fakeModuleDir = path.join(scriptDir, "a", "b");
    const preReadyHost = new SharedPluginHost({
      logger: pino({ level: "silent" }),
      runtimePort: {
        ...defaultPort,
        isElectron: false,
        modulePath: path.join(fakeModuleDir, "shared-host.js"),
        fileExists: async (p) => p === activeBundlePath,
      },
    });
    activeHosts.push(preReadyHost);
    await expect(preReadyHost.openSlot({ pluginId: "p-pre", slotId: "s-pre" })).rejects.toThrow(
      /Truncated shared host frame at EOF|closed before ready/i,
    );

    // 2. Post-ready truncated EOF + delayed old-host exit must NOT clear a newer replacement host's slots!
    const oldExitMarker = path.join(scriptDir, "old-exited.txt");
    const postReadyScript = path.join(scriptDir, "post-ready-truncated.mjs");
    await writeFile(
      postReadyScript,
      `
        import { writeFileSync } from "node:fs";
        import net from "node:net";
        const out = new net.Socket({ fd: 3, readable: false, writable: true });
        const readyJson = Buffer.from(JSON.stringify({
          m: { type: "host.ready", pid: process.pid, runtimeKind: "node", nodeVersion: process.versions.node, runtimeAbiVersion: "abi:test" }
        }), "utf8");
        const prefix = Buffer.alloc(8 + readyJson.length);
        prefix.writeUInt32BE(readyJson.length, 0);
        prefix.writeUInt32BE(0, 4);
        readyJson.copy(prefix, 8);
        out.write(prefix);
        process.stdin.once("data", () => {
          // Send 3 truncated bytes on fd 3 and close fd 3 while keeping process alive briefly.
          out.end(Buffer.from([0x00, 0x00, 0x03]));
          setTimeout(() => {
            writeFileSync(${JSON.stringify(oldExitMarker)}, "done");
            process.exit(0);
          }, 150);
        });
      `,
    );
    const replacementScript = path.join(scriptDir, "replacement-host.mjs");
    await writeFile(
      replacementScript,
      `
        import net from "node:net";
        const out = new net.Socket({ fd: 3, readable: false, writable: true });
        function sendFrame(msg) {
          const json = Buffer.from(JSON.stringify({ m: msg }), "utf8");
          const buf = Buffer.alloc(8 + json.length);
          buf.writeUInt32BE(json.length, 0);
          buf.writeUInt32BE(0, 4);
          json.copy(buf, 8);
          out.write(buf);
        }
        sendFrame({ type: "host.ready", pid: process.pid, runtimeKind: "node", nodeVersion: process.versions.node, runtimeAbiVersion: "abi:test" });
        let acc = Buffer.alloc(0);
        process.stdin.on("data", (chunk) => {
          acc = Buffer.concat([acc, chunk]);
          while (acc.length >= 8) {
            const hLen = acc.readUInt32BE(0);
            const bLen = acc.readUInt32BE(4);
            if (acc.length < 8 + hLen + bLen) return;
            const env = JSON.parse(acc.subarray(8, 8 + hLen).toString("utf8"));
            acc = acc.subarray(8 + hLen + bLen);
            const req = env.m;
            if (req.type === "compartment.open") {
              sendFrame({ type: "compartment.message", slotId: req.slotId, payload: { type: "ready", methods: ["ping"] } });
            } else if (req.type === "compartment.message" && req.payload?.type === "invoke") {
              sendFrame({ type: "compartment.message", slotId: req.slotId, payload: { type: "result", requestId: req.payload.requestId, output: "pong-from-new-host" } });
            } else if (req.type === "host.shutdown") {
              process.exit(0);
            }
          }
        });
      `,
    );
    await cp(postReadyScript, activeBundlePath, { force: true });

    const crashEvents: SharedHostCrashEvent[] = [];
    const scopedHost = new SharedPluginHost({
      logger: pino({ level: "silent" }),
      runtimePort: {
        ...defaultPort,
        isElectron: false,
        modulePath: path.join(fakeModuleDir, "shared-host.js"),
        fileExists: async (p) => p === activeBundlePath,
      },
      onHostCrash: (event) => crashEvents.push(event),
    });
    activeHosts.push(scopedHost);

    const oldSlot = await scopedHost.openSlot({ pluginId: "old-plugin", slotId: "slot-old" });
    const oldPid = scopedHost.getHostInfo()!.pid;
    const oldClosed = once(oldSlot as unknown as NodeJS.EventEmitter, "close");

    // Swap bundle on disk to the healthy replacement BEFORE triggering old host truncation,
    // so immediately opening a replacement slot starts a brand-new host process while old host exits.
    await cp(replacementScript, activeBundlePath, { force: true });
    oldSlot.send({
      type: "initialize",
      pluginId: "old-plugin",
      pluginDirectory: process.cwd(),
      appVersion: "0.18.2",
      bundle: "",
    });
    await oldClosed;
    expect(crashEvents).toHaveLength(1);
    expect(crashEvents[0]!.affectedPluginIds).toEqual(["old-plugin"]);

    // Immediately open a slot on the NEW replacement host!
    const newSlot = await scopedHost.openSlot({ pluginId: "new-plugin", slotId: "slot-new" });
    const newPid = scopedHost.getHostInfo()!.pid;
    expect(newPid).not.toBe(oldPid);

    const newReady = new Promise<void>((resolve) => {
      newSlot.on("message", (m) => {
        if ((m as { type?: string }).type === "ready") resolve();
      });
    });
    newSlot.send({
      type: "initialize",
      pluginId: "new-plugin",
      pluginDirectory: process.cwd(),
      appVersion: "0.18.2",
      bundle: "",
    });
    await newReady;

    // Wait briefly for any old-host close event to settle; new slot must remain 100% alive!
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(scopedHost.activeSlotCount()).toBe(1);
    expect(newSlot.connected).toBe(true);
    const reply = await invokeSlotRpc(newSlot, "ping", {});
    expect(reply).toBe("pong-from-new-host");
  });
});
