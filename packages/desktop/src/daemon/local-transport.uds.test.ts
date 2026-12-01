import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  BinaryStreamMuxOpcode,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeMuxFrame,
  MuxResetReason,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { PluginFrameOpcode } from "@getpaseo/protocol/binary-frames/plugin";
import {
  createLocalTransportManager,
  type LocalTransportPort,
  type LocalTransportPortClientMessage,
  type LocalTransportPortServerMessage,
} from "./local-transport";

interface UdsTestServer {
  readonly socketPath: string;
  readonly wss: WebSocketServer;
  readonly openedChannels: Set<number>;
  readonly closedChannels: Set<number>;
  readonly resetChannels: Array<{ channelId: number; reasonCode: MuxResetReason }>;
  readonly receivedCredits: Array<{ channelId: number; creditBytes: number }>;
  sendOnChannel(input: {
    channelId: number;
    payloadKind: "text" | "binary";
    payload: string | Uint8Array;
    lowPriority?: boolean;
  }): void;
  close(): Promise<void>;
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

async function startRealUdsMuxServer(existingSocketPath?: string): Promise<UdsTestServer> {
  const isWindows = process.platform === "win32";
  const dir = existingSocketPath || isWindows ? null : await mkdtemp("/tmp/pdmux-");
  const socketPath =
    existingSocketPath ??
    (isWindows ? `\\\\.\\pipe\\paseo-dmux-${randomUUID()}` : path.join(dir!, "d.sock"));

  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  const openedChannels = new Set<number>();
  const closedChannels = new Set<number>();
  const resetChannels: Array<{ channelId: number; reasonCode: MuxResetReason }> = [];
  const receivedCredits: Array<{ channelId: number; creditBytes: number }> = [];
  let activePhysicalWs: WebSocket | null = null;

  wss.on("connection", (ws) => {
    activePhysicalWs = ws;
    let multiplexed = false;

    ws.on("message", (data, isBinary) => {
      if (!multiplexed) {
        const parsed = JSON.parse(String(data)) as {
          type?: string;
          capabilities?: Record<string, unknown>;
        };
        if (parsed.type === "hello" && parsed.capabilities?.multiplex === true) {
          multiplexed = true;
          openedChannels.add(1);
          ws.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "status",
                payload: {
                  status: "server_info",
                  serverId: "srv_real_uds",
                  features: { multiplex: true, encoding: "binary-v1" },
                },
              },
            }),
          );
        }
        return;
      }

      if (!isBinary) {
        return;
      }
      const frame = decodeMuxFrame(rawToUint8Array(data));
      switch (frame.opcode) {
        case BinaryStreamMuxOpcode.MuxOpen:
          openedChannels.add(frame.channelId);
          return;
        case BinaryStreamMuxOpcode.MuxClose:
          openedChannels.delete(frame.channelId);
          closedChannels.add(frame.channelId);
          return;
        case BinaryStreamMuxOpcode.MuxReset:
          openedChannels.delete(frame.channelId);
          resetChannels.push({ channelId: frame.channelId, reasonCode: frame.reasonCode });
          return;
        case BinaryStreamMuxOpcode.MuxCredit:
          receivedCredits.push({ channelId: frame.channelId, creditBytes: frame.creditBytes });
          return;
        case BinaryStreamMuxOpcode.MuxEnvelope: {
          if (frame.payloadKind === "text") {
            const text = decodeMuxTextPayload(frame.payload);
            const parsed = JSON.parse(text) as { type?: string };
            if (parsed.type === "hello") {
              ws.send(
                encodeMuxFrame({
                  opcode: BinaryStreamMuxOpcode.MuxEnvelope,
                  channelId: frame.channelId,
                  payloadKind: "text",
                  payload: JSON.stringify({
                    type: "session",
                    message: {
                      type: "status",
                      payload: {
                        status: "server_info",
                        serverId: "srv_real_uds",
                        features: { multiplex: true, encoding: "binary-v1" },
                      },
                    },
                  }),
                }),
              );
            } else {
              ws.send(
                encodeMuxFrame({
                  opcode: BinaryStreamMuxOpcode.MuxEnvelope,
                  channelId: frame.channelId,
                  payloadKind: "text",
                  payload: text,
                }),
              );
            }
          } else {
            // Echo binary payloads verbatim across real UDS without base64.
            ws.send(
              encodeMuxFrame({
                opcode: BinaryStreamMuxOpcode.MuxEnvelope,
                channelId: frame.channelId,
                payloadKind: "binary",
                payload: frame.payload,
              }),
            );
          }
          return;
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(socketPath, () => resolve());
  });

  let closed = false;
  const server: UdsTestServer = {
    socketPath,
    wss,
    openedChannels,
    closedChannels,
    resetChannels,
    receivedCredits,
    sendOnChannel(input) {
      if (!activePhysicalWs || activePhysicalWs.readyState !== WebSocket.OPEN) {
        throw new Error("No open physical UDS WebSocket");
      }
      activePhysicalWs.send(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxEnvelope,
          channelId: input.channelId,
          payloadKind: input.payloadKind,
          lowPriority: input.lowPriority,
          payload: input.payload,
        }),
      );
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const client of wss.clients) {
        client.close(1001, "Server shutting down");
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };

  cleanupStack.push(() => server.close());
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
      if (message.kind === "message" && "binary" in message) {
        port.postMessage(message, [message.binary]);
        return;
      }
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
    openCount(): number {
      return received.filter((msg) => msg.kind === "open").length;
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
  });
  cleanupStack.push(async () => {
    manager.closeAll();
  });
  return manager;
}

describe("Real UDS + MessageChannel LocalTransportManager integration", () => {
  it("multiplexes 24 logical sessions across 2 real MessageChannel windows over 1 physical UDS socket with 0 base64", async () => {
    const server = await startRealUdsMuxServer();
    const manager = createRealUdsLocalTransportManager();

    const win1Channel = new MessageChannel();
    const win2Channel = new MessageChannel();
    manager.attachWindowPort({ windowId: 1, port: adaptNodeMessagePort(win1Channel.port1) });
    manager.attachWindowPort({ windowId: 2, port: adaptNodeMessagePort(win2Channel.port1) });
    const win1 = createRendererMessagePortClient(win1Channel.port2);
    const win2 = createRendererMessagePortClient(win2Channel.port2);

    const target = { transportType: "socket", transportPath: server.socketPath } as const;

    for (let index = 1; index <= 24; index += 1) {
      const client = index <= 12 ? win1 : win2;
      client.send({ kind: "open", sessionId: `s-${index}`, target });
    }

    // Bootstrap session 1 opens first and sends hello to negotiate mux.
    await expect.poll(() => win1.hasOpen("s-1")).toBe(true);
    win1.send({
      kind: "send",
      sessionId: "s-1",
      text: JSON.stringify({
        type: "hello",
        clientId: "c-1",
        clientType: "browser",
        protocolVersion: 1,
      }),
    });

    // All 24 sessions become open across 1 physical UDS WebSocket.
    await expect.poll(() => win1.openCount()).toBe(12);
    await expect.poll(() => win2.openCount()).toBe(12);
    expect(server.wss.clients.size).toBe(1);
    expect(server.openedChannels.size).toBe(24);
    expect(manager.getStats().physicalLocalConnections).toBe(1);

    // Round-trip binary plugin frame (0x22) via transferable ArrayBuffer over MessageChannel + real UDS.
    const pluginBytes = new Uint8Array([PluginFrameOpcode.Input, 2, 0x70, 0x32, 0x00, 0xfe, 0xed]);
    const transferable = pluginBytes.buffer.slice(0);
    win2.send({ kind: "send", sessionId: "s-24", binary: transferable }, [transferable]);
    // Transfer detached the sender buffer (zero-copy transfer verified!).
    expect(transferable.byteLength).toBe(0);

    await expect.poll(() => win2.hasBinaryMessage("s-24")).toBe(true);
    const echoed = win2.received.find(
      (msg) => msg.kind === "message" && msg.sessionId === "s-24" && "binary" in msg,
    );
    if (!echoed || echoed.kind !== "message" || !("binary" in echoed)) {
      throw new Error("Expected binary echo on window 2");
    }
    expect(Array.from(new Uint8Array(echoed.binary))).toEqual(Array.from(pluginBytes));
    // Window 1 never received window 2's session-24 traffic.
    expect(win1.received.some((msg) => msg.sessionId === "s-24")).toBe(false);

    // Window 1 reload cleans up ONLY window 1's 12 channels without affecting window 2.
    manager.detachWindow(1, "window_reloaded");
    await expect.poll(() => server.resetChannels.length).toBe(12);
    expect(
      server.resetChannels.every((entry) => entry.reasonCode === MuxResetReason.WindowReloaded),
    ).toBe(true);
    expect(server.wss.clients.size).toBe(1);

    // Close window 2's remaining 12 sessions -> refcount 0 closes the real physical UDS socket.
    for (let index = 13; index <= 24; index += 1) {
      win2.send({ kind: "close", sessionId: `s-${index}` });
    }
    await expect.poll(() => server.wss.clients.size).toBe(0);
    expect(manager.getStats().physicalLocalConnections).toBe(0);

    win1.close();
    win2.close();
  });

  it("enforces per-channel soft/hard flow control and daemon restart broadcast over real UDS", async () => {
    const server = await startRealUdsMuxServer();
    const manager = createRealUdsLocalTransportManager({
      softLimitBytes: 4 * 1024,
      hardLimitBytes: 16 * 1024,
    });

    const win1Channel = new MessageChannel();
    const win2Channel = new MessageChannel();
    manager.attachWindowPort({ windowId: 1, port: adaptNodeMessagePort(win1Channel.port1) });
    manager.attachWindowPort({ windowId: 2, port: adaptNodeMessagePort(win2Channel.port1) });
    const win1 = createRendererMessagePortClient(win1Channel.port2);
    const win2 = createRendererMessagePortClient(win2Channel.port2);
    const target = { transportType: "socket", transportPath: server.socketPath } as const;

    win1.send({ kind: "open", sessionId: "slow", target });
    win2.send({ kind: "open", sessionId: "healthy", target });
    await expect.poll(() => win1.hasOpen("slow")).toBe(true);
    win1.send({
      kind: "send",
      sessionId: "slow",
      text: JSON.stringify({
        type: "hello",
        clientId: "slow-c",
        clientType: "browser",
        protocolVersion: 1,
      }),
    });
    await expect.poll(() => win2.hasOpen("healthy")).toBe(true);

    // Push 20 KiB (> 16 KiB hard limit) of low-priority stream frames on slow channel 1 without credit.
    for (let index = 0; index < 5; index += 1) {
      const chunk = new Uint8Array(4 * 1024);
      chunk[0] = BinaryStreamMuxOpcode.AgentStream;
      server.sendOnChannel({
        channelId: 1,
        payloadKind: "binary",
        lowPriority: true,
        payload: chunk,
      });
    }

    // Slow channel 1 is reset with 1009 + MuxReset(BackpressureLimitExceeded), while healthy channel 2 keeps working.
    await expect.poll(() => win1.hasClose("slow", 1009)).toBe(true);
    const hasBackpressureReset = () =>
      server.resetChannels.some(
        (entry) =>
          entry.channelId === 1 && entry.reasonCode === MuxResetReason.BackpressureLimitExceeded,
      );
    await expect.poll(hasBackpressureReset).toBe(true);

    // Healthy channel 2 still communicates cleanly over the same real physical UDS socket.
    server.sendOnChannel({
      channelId: 2,
      payloadKind: "text",
      payload: '{"healthy":true}',
    });
    await expect.poll(() => win2.hasTextMessage("healthy", '{"healthy":true}')).toBe(true);
    expect(server.wss.clients.size).toBe(1);

    // Real server shutdown broadcasts close to remaining healthy channel 2.
    await server.close();
    await expect.poll(() => win2.hasClose("healthy")).toBe(true);

    win1.close();
    win2.close();
  });
});
