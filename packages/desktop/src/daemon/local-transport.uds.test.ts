import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { PluginFrameOpcode } from "@getpaseo/protocol/binary-frames/plugin";
import {
  createLocalTransportManager,
  LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON,
  type LocalTransportPort,
  type LocalTransportPortClientMessage,
  type LocalTransportPortServerMessage,
} from "./local-transport";

interface UdsEchoServer {
  readonly socketPath: string;
  readonly wss: WebSocketServer;
  readonly clients: Set<WebSocket>;
  close(options?: { removeDir?: boolean }): Promise<void>;
}

const cleanupStack: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupStack.length > 0) {
    const fn = cleanupStack.pop()!;
    await fn();
  }
});

function rawToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(data);
}

async function startRealUdsEchoServer(existingSocketPath?: string): Promise<UdsEchoServer> {
  const isWindows = process.platform === "win32";
  const dir = existingSocketPath || isWindows ? null : await mkdtemp("/tmp/puds-");
  const socketPath =
    existingSocketPath ??
    (isWindows ? `\\\\.\\pipe\\paseo-uds-${randomUUID()}` : path.join(dir!, "d.sock"));

  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  const clients = new Set<WebSocket>();

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("close", () => {
      clients.delete(ws);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.send(rawToUint8Array(data));
      } else {
        const text = String(data);
        if (text.startsWith("flood:")) {
          const size = Number.parseInt(text.slice("flood:".length), 10);
          ws.send(new Uint8Array(size).fill(0x5a));
          return;
        }
        ws.send(text);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(socketPath, () => resolve());
  });

  let closed = false;
  const server: UdsEchoServer = {
    socketPath,
    wss,
    clients,
    async close(options?: { removeDir?: boolean }) {
      if (closed) {
        return;
      }
      closed = true;
      for (const client of wss.clients) {
        client.close(1001, "Server shutting down");
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (dir && options?.removeDir !== false) {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };

  if (dir) {
    cleanupStack.push(async () => {
      await server.close({ removeDir: true });
      await rm(dir, { recursive: true, force: true });
    });
  } else {
    cleanupStack.push(() => server.close({ removeDir: false }));
  }
  return server;
}

function adaptNodeMessagePort(port: MessagePort): LocalTransportPort {
  const closeListeners = new Set<() => void>();
  return {
    onMessage(listener) {
      port.addEventListener("message", (event) => {
        listener(event.data);
      });
    },
    onClose(listener) {
      closeListeners.add(listener);
    },
    send(message: LocalTransportPortServerMessage) {
      // Mirrors Electron MessagePortMain.postMessage(message, []) (never transfer ArrayBuffer).
      port.postMessage(message, []);
    },
    start() {
      port.start();
    },
    close() {
      port.close();
      for (const listener of closeListeners) {
        listener();
      }
    },
  };
}

function createRendererMessagePortClient(port: MessagePort) {
  const received: LocalTransportPortServerMessage[] = [];
  port.addEventListener("message", (event) => {
    received.push(event.data as LocalTransportPortServerMessage);
  });
  port.start();

  return {
    received,
    hasOpen(sessionId: string): boolean {
      return received.some((msg) => msg.kind === "open" && msg.sessionId === sessionId);
    },
    hasBinaryMessage(sessionId: string): boolean {
      return received.some(
        (msg) =>
          msg.kind === "message" &&
          msg.sessionId === sessionId &&
          "binary" in msg &&
          msg.binary instanceof ArrayBuffer,
      );
    },
    hasTextMessage(sessionId: string, text: string): boolean {
      return received.some(
        (msg) =>
          msg.kind === "message" &&
          msg.sessionId === sessionId &&
          "text" in msg &&
          msg.text === text,
      );
    },
    hasClose(sessionId: string, code?: number): boolean {
      return received.some(
        (msg) =>
          msg.kind === "close" &&
          msg.sessionId === sessionId &&
          (code === undefined || msg.code === code),
      );
    },
    send(message: LocalTransportPortClientMessage, transfer?: Transferable[]) {
      port.postMessage(message, transfer ?? []);
    },
    close() {
      port.close();
    },
  };
}

function createRealUdsLocalTransportManager(options?: {
  softLimitBytes?: number;
  hardLimitBytes?: number;
  inboundStallTimeoutMs?: number;
}) {
  const manager = createLocalTransportManager({
    resolveEndpoint: async (target) => {
      if (target.transportType === "ssh") {
        throw new Error("SSH not used in UDS integration test");
      }
      return {
        url: `ws+unix://${target.transportPath}:/ws`,
        close: () => undefined,
        failureDetail: () => null,
      };
    },
    createWebSocket: (url) => new WebSocket(url),
    scheduleTimeout: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    },
    softLimitBytes: options?.softLimitBytes,
    hardLimitBytes: options?.hardLimitBytes,
    inboundStallTimeoutMs: options?.inboundStallTimeoutMs,
  });
  cleanupStack.push(async () => {
    manager.closeAll();
  });
  return manager;
}

describe("Real UDS + MessageChannel LocalTransportManager integration", () => {
  it("opens independent UDS sockets per session across 2 windows with zero base64, isolates reload cleanup, and reconnects after daemon restart", async () => {
    const server = await startRealUdsEchoServer();
    const manager = createRealUdsLocalTransportManager();

    const win1Channel = new MessageChannel();
    const win2Channel = new MessageChannel();
    manager.attachWindowPort({ windowId: 1, port: adaptNodeMessagePort(win1Channel.port1) });
    manager.attachWindowPort({ windowId: 2, port: adaptNodeMessagePort(win2Channel.port1) });
    const win1 = createRendererMessagePortClient(win1Channel.port2);
    const win2 = createRendererMessagePortClient(win2Channel.port2);

    const target = { transportType: "socket", transportPath: server.socketPath } as const;

    win1.send({ kind: "open", sessionId: "win1-s1", target });
    win1.send({ kind: "open", sessionId: "win1-s2", target });
    win2.send({ kind: "open", sessionId: "win2-s1", target });

    await expect.poll(() => win1.hasOpen("win1-s1")).toBe(true);
    await expect.poll(() => win1.hasOpen("win1-s2")).toBe(true);
    await expect.poll(() => win2.hasOpen("win2-s1")).toBe(true);

    expect(server.wss.clients.size).toBe(3);
    expect(manager.getStats().physicalLocalConnections).toBe(3);

    // Round-trip binary plugin frame (0x22) over MessageChannel + real UDS without base64.
    const pluginBytes = new Uint8Array([PluginFrameOpcode.Input, 2, 0x70, 0x32, 0x00, 0xfe, 0xed]);
    const copy = new Uint8Array(pluginBytes.byteLength);
    copy.set(pluginBytes);
    win2.send({ kind: "send", sessionId: "win2-s1", binary: copy.buffer }, [copy.buffer]);

    await expect.poll(() => win2.hasBinaryMessage("win2-s1")).toBe(true);
    const echoed = win2.received.find(
      (msg) => msg.kind === "message" && msg.sessionId === "win2-s1" && "binary" in msg,
    );
    if (!echoed || echoed.kind !== "message" || !("binary" in echoed)) {
      throw new Error("Expected binary echo on window 2");
    }
    expect(Array.from(new Uint8Array(echoed.binary))).toEqual(Array.from(pluginBytes));
    expect(win1.received.some((msg) => msg.sessionId === "win2-s1")).toBe(false);

    // Window 1 reload closes ONLY window 1's 2 UDS sockets without affecting window 2.
    manager.detachWindow(1, "window_reloaded");
    await expect.poll(() => server.wss.clients.size).toBe(1);
    expect(manager.getStats().physicalLocalConnections).toBe(1);

    win2.send({ kind: "send", sessionId: "win2-s1", text: "after-win1-reload" });
    await expect.poll(() => win2.hasTextMessage("win2-s1", "after-win1-reload")).toBe(true);

    // Simulate daemon restart on the same UDS socket path: old socket closes cleanly, new session reconnects.
    const socketPath = server.socketPath;
    await server.close({ removeDir: false });
    await expect.poll(() => win2.hasClose("win2-s1")).toBe(true);
    expect(manager.getStats().physicalLocalConnections).toBe(0);

    const restartedServer = await startRealUdsEchoServer(socketPath);
    win2.send({ kind: "open", sessionId: "win2-s2", target });
    await expect.poll(() => win2.hasOpen("win2-s2")).toBe(true);
    expect(restartedServer.wss.clients.size).toBe(1);

    win2.send({ kind: "send", sessionId: "win2-s2", text: "after-daemon-restart" });
    await expect.poll(() => win2.hasTextMessage("win2-s2", "after-daemon-restart")).toBe(true);

    win1.close();
    win2.close();
  });

  it("pauses/resumes on ack and isolates hard-limit overrun on real UDS without affecting sibling window", async () => {
    const server = await startRealUdsEchoServer();
    const manager = createRealUdsLocalTransportManager({
      softLimitBytes: 1_024,
      hardLimitBytes: 4_096,
      inboundStallTimeoutMs: 30_000,
    });

    const win1Channel = new MessageChannel();
    const win2Channel = new MessageChannel();
    manager.attachWindowPort({ windowId: 1, port: adaptNodeMessagePort(win1Channel.port1) });
    manager.attachWindowPort({ windowId: 2, port: adaptNodeMessagePort(win2Channel.port1) });
    const win1 = createRendererMessagePortClient(win1Channel.port2);
    const win2 = createRendererMessagePortClient(win2Channel.port2);

    const target = { transportType: "socket", transportPath: server.socketPath } as const;
    win1.send({ kind: "open", sessionId: "slow-uds", target });
    win2.send({ kind: "open", sessionId: "fast-uds", target });

    await expect.poll(() => win1.hasOpen("slow-uds")).toBe(true);
    await expect.poll(() => win2.hasOpen("fast-uds")).toBe(true);

    // 1. Trigger soft limit (1,536 >= 1,024), ack bytes, and confirm session stays healthy.
    const softBurst = new Uint8Array(1_536).fill(0x41);
    win1.send({ kind: "send", sessionId: "slow-uds", binary: softBurst.buffer }, [
      softBurst.buffer,
    ]);
    await expect.poll(() => win1.hasBinaryMessage("slow-uds")).toBe(true);
    win1.send({ kind: "ack", sessionId: "slow-uds", bytes: 1_536 });
    win1.send({ kind: "send", sessionId: "slow-uds", text: "after-ack" });
    await expect.poll(() => win1.hasTextMessage("slow-uds", "after-ack")).toBe(true);

    // 2. Ask server to push a 5,120 B binary frame (> 4,096 B inbound hard limit) to slow-uds ->
    // closes ONLY slow-uds with 1008 inbound backpressure before delivery.
    win1.send({ kind: "send", sessionId: "slow-uds", text: "flood:5120" });

    await expect.poll(() => win1.hasClose("slow-uds", 1008)).toBe(true);
    const closeMsg = win1.received.find(
      (msg) => msg.kind === "close" && msg.sessionId === "slow-uds",
    );
    expect(closeMsg).toEqual({
      kind: "close",
      sessionId: "slow-uds",
      code: 1008,
      reason: LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON,
    });

    // Healthy window 2 session remains open and responsive over its independent UDS socket.
    win2.send({ kind: "send", sessionId: "fast-uds", text: "still-responsive" });
    await expect.poll(() => win2.hasTextMessage("fast-uds", "still-responsive")).toBe(true);
    await expect.poll(() => server.wss.clients.size).toBe(1);

    win1.close();
    win2.close();
  });
});
