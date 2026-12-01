import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, type RawData } from "ws";
import {
  DaemonClient,
  type DaemonTransport,
  type DaemonTransportFactory,
  type WebSocketLike,
} from "@getpaseo/client/internal/daemon-client";
import {
  BinaryStreamMuxOpcode,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeMuxFrame,
  MuxResetReason,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { BINARY_STREAM_ENCODING_V1 } from "@getpaseo/protocol/transport-negotiation";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { createPaseoDaemon, type PaseoDaemon } from "../bootstrap.js";
import { BuiltinPluginLoader } from "../plugins/builtin/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

const TEST_TIMEOUT_MS = 30_000;

interface UdsDaemonFixture {
  readonly daemon: PaseoDaemon;
  readonly socketPath: string;
  readonly wsUrl: string;
  readonly tempRoot: string;
  readonly paseoHome: string;
  readonly staticDir: string;
  stopDaemon(): Promise<void>;
  restartDaemon(): Promise<PaseoDaemon>;
  cleanup(): Promise<void>;
}

const activeFixtures: UdsDaemonFixture[] = [];

afterEach(async () => {
  while (activeFixtures.length > 0) {
    const fixture = activeFixtures.pop()!;
    await fixture.cleanup();
  }
});

async function startUdsDaemon(
  existing?: Pick<UdsDaemonFixture, "tempRoot" | "paseoHome" | "staticDir" | "socketPath">,
): Promise<UdsDaemonFixture> {
  const isWindows = process.platform === "win32";
  // Keep Unix socket path well under macOS's 104-byte sockaddr_un.sun_path limit.
  const tempRoot =
    existing?.tempRoot ??
    (await mkdtemp(isWindows ? path.join(os.tmpdir(), "pmux-") : "/tmp/pmux-"));
  const paseoHome = existing?.paseoHome ?? path.join(tempRoot, "home");
  const staticDir = existing?.staticDir ?? path.join(tempRoot, "static");
  const socketPath =
    existing?.socketPath ??
    (isWindows ? `\\\\.\\pipe\\paseo-mux-${randomUUID()}` : path.join(tempRoot, "d.sock"));
  const listenString = isWindows ? socketPath : `unix://${socketPath}`;
  await mkdir(paseoHome, { recursive: true });
  await mkdir(staticDir, { recursive: true });

  const launch = async (): Promise<PaseoDaemon> => {
    const daemon = await createPaseoDaemon(
      {
        listen: listenString,
        paseoHome,
        staticDir,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: false,
        appBaseUrl: "https://app.paseo.sh",
        pluginsEnabled: false,
      },
      pino({ level: "silent" }),
      {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      },
    );
    await daemon.start();
    return daemon;
  };

  let currentDaemon = await launch();
  let stopped = false;

  const fixture: UdsDaemonFixture = {
    get daemon() {
      return currentDaemon;
    },
    socketPath,
    wsUrl: `ws+unix://${socketPath}:/ws`,
    tempRoot,
    paseoHome,
    staticDir,
    async stopDaemon() {
      if (stopped) {
        return;
      }
      stopped = true;
      await currentDaemon.stop().catch(() => undefined);
    },
    async restartDaemon() {
      await fixture.stopDaemon();
      currentDaemon = await launch();
      stopped = false;
      return currentDaemon;
    },
    async cleanup() {
      await fixture.stopDaemon();
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    },
  };

  if (!existing) {
    activeFixtures.push(fixture);
  }
  return fixture;
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(data);
}

class SingleUdsMuxHarness {
  private ws: WebSocket | null = null;
  private multiplexed = false;
  private bootstrapChannel: MuxChannelHandle | null = null;
  private nextChannelId = 2;
  private readonly channels = new Map<number, MuxChannelHandle>();
  private readonly waiting: MuxChannelHandle[] = [];
  physicalConnectionsOpened = 0;

  constructor(private readonly wsUrl: string) {}

  createTransportFactory(): DaemonTransportFactory {
    return () => {
      const handle: MuxChannelHandle = {
        channelId: null,
        openHandlers: new Set(),
        messageHandlers: new Set(),
        closeHandlers: new Set(),
        errorHandlers: new Set(),
        closed: false,
        opened: false,
      };

      const transport: DaemonTransport = {
        send: (data) => {
          if (handle.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return;
          }
          if (!this.multiplexed && this.bootstrapChannel === handle && typeof data === "string") {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const caps =
              typeof parsed.capabilities === "object" && parsed.capabilities !== null
                ? (parsed.capabilities as Record<string, unknown>)
                : {};
            this.ws.send(
              JSON.stringify({
                ...parsed,
                capabilities: { ...caps, [CLIENT_CAPS.multiplex]: true },
              }),
            );
            return;
          }
          if (handle.channelId === null) {
            return;
          }
          const isText = typeof data === "string";
          let payload: string | Uint8Array;
          if (typeof data === "string" || data instanceof Uint8Array) {
            payload = data;
          } else {
            payload = new Uint8Array(data);
          }
          this.ws.send(
            encodeMuxFrame({
              opcode: BinaryStreamMuxOpcode.MuxEnvelope,
              channelId: handle.channelId,
              payloadKind: isText ? "text" : "binary",
              payload,
            }),
          );
        },
        close: () => {
          if (handle.closed) {
            return;
          }
          handle.closed = true;
          if (handle.channelId !== null && this.channels.get(handle.channelId) === handle) {
            this.channels.delete(handle.channelId);
            if (this.multiplexed && this.ws && this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(
                encodeMuxFrame({
                  opcode: BinaryStreamMuxOpcode.MuxClose,
                  channelId: handle.channelId,
                  code: 1000,
                }),
              );
            }
          }
          const waitIdx = this.waiting.indexOf(handle);
          if (waitIdx >= 0) {
            this.waiting.splice(waitIdx, 1);
          }
          this.closePhysicalIfIdle();
        },
        onMessage: (handler) => {
          handle.messageHandlers.add(handler);
          return () => handle.messageHandlers.delete(handler);
        },
        onOpen: (handler) => {
          handle.openHandlers.add(handler);
          return () => handle.openHandlers.delete(handler);
        },
        onClose: (handler) => {
          handle.closeHandlers.add(handler);
          return () => handle.closeHandlers.delete(handler);
        },
        onError: (handler) => {
          handle.errorHandlers.add(handler);
          return () => handle.errorHandlers.delete(handler);
        },
      };

      this.attachHandle(handle);
      return transport;
    };
  }

  private attachHandle(handle: MuxChannelHandle): void {
    if (!this.ws) {
      this.physicalConnectionsOpened += 1;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      this.multiplexed = false;
      this.nextChannelId = 2;
      this.bootstrapChannel = handle;
      handle.channelId = 1;

      ws.once("open", () => {
        if (this.ws !== ws || handle.closed) {
          return;
        }
        handle.opened = true;
        for (const listener of handle.openHandlers) {
          listener();
        }
      });

      ws.on("message", (data, isBinary) => {
        if (this.ws !== ws) {
          return;
        }
        this.handlePhysicalMessage(ws, data, isBinary);
      });

      ws.on("close", (code, reason) => {
        if (this.ws !== ws) {
          return;
        }
        this.ws = null;
        this.multiplexed = false;
        const affected = new Set<MuxChannelHandle>([
          ...this.channels.values(),
          ...this.waiting,
          ...(this.bootstrapChannel ? [this.bootstrapChannel] : []),
        ]);
        this.channels.clear();
        this.waiting.length = 0;
        this.bootstrapChannel = null;
        for (const channel of affected) {
          if (channel.closed) {
            continue;
          }
          channel.closed = true;
          for (const listener of channel.closeHandlers) {
            listener({ code, reason: reason ? String(reason) : "" });
          }
        }
      });
      return;
    }

    if (this.multiplexed) {
      this.openMuxChannel(handle);
      return;
    }
    this.waiting.push(handle);
  }

  private handlePhysicalMessage(ws: WebSocket, data: RawData, isBinary: boolean): void {
    if (!this.multiplexed) {
      this.handleBootstrapServerInfo(data, isBinary);
      return;
    }

    const frame = decodeMuxFrame(rawDataToUint8Array(data));
    if (frame.opcode === BinaryStreamMuxOpcode.MuxEnvelope) {
      this.deliverMuxEnvelope(ws, frame.channelId, frame.payloadKind, frame.payload);
      return;
    }
    if (
      frame.opcode === BinaryStreamMuxOpcode.MuxClose ||
      frame.opcode === BinaryStreamMuxOpcode.MuxReset
    ) {
      let closeCode = 1006;
      if (frame.opcode === BinaryStreamMuxOpcode.MuxClose) {
        closeCode = frame.code;
      } else if (frame.reasonCode === MuxResetReason.BackpressureLimitExceeded) {
        closeCode = 1009;
      }
      this.handleRemoteChannelEnd(frame.channelId, closeCode, frame.reason ?? "");
    }
  }

  private handleBootstrapServerInfo(data: RawData, isBinary: boolean): void {
    const text = isBinary ? Buffer.from(rawDataToUint8Array(data)).toString("utf8") : String(data);
    this.multiplexed = true;
    const bootstrap = this.bootstrapChannel;
    this.bootstrapChannel = null;
    if (bootstrap && !bootstrap.closed) {
      this.channels.set(1, bootstrap);
      for (const listener of bootstrap.messageHandlers) {
        listener(text, false);
      }
    }
    for (const queued of this.waiting.splice(0)) {
      if (!queued.closed) {
        this.openMuxChannel(queued);
      }
    }
  }

  private deliverMuxEnvelope(
    ws: WebSocket,
    channelId: number,
    payloadKind: "text" | "binary",
    payload: Uint8Array,
  ): void {
    const channel = this.channels.get(channelId);
    if (!channel || channel.closed) {
      return;
    }
    if (payloadKind === "text") {
      const text = decodeMuxTextPayload(payload);
      for (const listener of channel.messageHandlers) {
        listener(text, false);
      }
    } else {
      const copy = new Uint8Array(payload);
      for (const listener of channel.messageHandlers) {
        listener(copy, true);
      }
    }
    ws.send(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxCredit,
        channelId,
        creditBytes: Math.max(1, payload.byteLength),
      }),
    );
  }

  private handleRemoteChannelEnd(channelId: number, closeCode: number, reason: string): void {
    const channel = this.channels.get(channelId);
    if (!channel || channel.closed) {
      return;
    }
    channel.closed = true;
    this.channels.delete(channelId);
    for (const listener of channel.closeHandlers) {
      listener({ code: closeCode, reason });
    }
    this.closePhysicalIfIdle();
  }

  private openMuxChannel(handle: MuxChannelHandle): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const channelId = this.nextChannelId;
    this.nextChannelId += 1;
    handle.channelId = channelId;
    this.channels.set(channelId, handle);
    this.ws.send(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId,
        initialCreditBytes: 4 * 1024 * 1024,
      }),
    );
    handle.opened = true;
    for (const listener of handle.openHandlers) {
      listener();
    }
  }

  private closePhysicalIfIdle(): void {
    const activeCount =
      this.channels.size +
      this.waiting.length +
      (this.bootstrapChannel && !this.bootstrapChannel.closed ? 1 : 0);
    if (activeCount === 0 && this.ws) {
      const ws = this.ws;
      this.ws = null;
      this.multiplexed = false;
      ws.close();
    }
  }
}

interface MuxChannelHandle {
  channelId: number | null;
  readonly openHandlers: Set<() => void>;
  readonly messageHandlers: Set<(data: unknown, isBinary: boolean) => void>;
  readonly closeHandlers: Set<(event?: unknown) => void>;
  readonly errorHandlers: Set<(event?: unknown) => void>;
  closed: boolean;
  opened: boolean;
}

describe("Real UDS daemon multiplexing and binary-v1 stream framing", () => {
  it(
    "negotiates protocolHash, binary-v1 (0x38/0x39), and multiplex on UDS while preserving JSON fallback for legacy peers",
    async () => {
      const fixture = await startUdsDaemon();
      const observedBinaryOpcodes: number[] = [];

      const client = new DaemonClient({
        url: fixture.wsUrl,
        clientId: "uds-binary-v1-client",
        reconnect: { enabled: false },
        webSocketFactory: (url) => {
          const rawWs = new WebSocket(url);
          rawWs.on("message", (data, isBinary) => {
            if (isBinary) {
              const bytes = rawDataToUint8Array(data);
              if (bytes.byteLength > 0) {
                observedBinaryOpcodes.push(bytes[0]!);
              }
            }
          });
          return rawWs as unknown as WebSocketLike;
        },
      });

      await client.connect();
      try {
        const serverInfo = client.getLastServerInfoMessage();
        expect(serverInfo?.protocolHash).toBe(PROTOCOL_BUILD_HASH);
        expect(serverInfo?.features?.encoding).toBe(BINARY_STREAM_ENCODING_V1);
        expect(serverInfo?.features?.multiplex).toBe(true);
        expect(client.getNegotiatedCapabilities()?.codecMode).toBe("lean");

        // Create a real agent and trigger both timeline fetch (0x39) and live stream (0x38).
        const created = await client.createAgent({
          cwd: fixture.tempRoot,
          provider: "claude",
        });
        const timelineSub = client.subscribeAgentTimeline(created.id, () => undefined);
        await timelineSub.ready;

        const streamPromise = new Promise<void>((resolve) => {
          const unsubscribe = client.on("agent_stream", (event) => {
            if (event.type === "agent_stream" && event.payload.agentId === created.id) {
              unsubscribe();
              resolve();
            }
          });
        });

        await client.sendMessage(created.id, "hello over binary-v1");
        await streamPromise;
        timelineSub();

        const timeline = await client.fetchAgentTimeline(created.id, {
          direction: "tail",
          limit: 20,
        });
        expect(timeline.agentId).toBe(created.id);
        expect(timeline.error).toBeNull();
        expect(observedBinaryOpcodes).toContain(BinaryStreamMuxOpcode.AgentStream);
        expect(observedBinaryOpcodes).toContain(BinaryStreamMuxOpcode.TimelinePage);

        // Legacy raw WebSocket client without encoding: "binary-v1" receives JSON text timeline response.
        const legacyWs = new WebSocket(fixture.wsUrl);
        await new Promise<void>((resolve, reject) => {
          legacyWs.once("open", () => resolve());
          legacyWs.once("error", reject);
        });
        try {
          const legacyFrames: Array<{ isBinary: boolean; text?: string }> = [];
          legacyWs.on("message", (data, isBinary) => {
            legacyFrames.push({
              isBinary,
              ...(isBinary ? {} : { text: String(data) }),
            });
          });
          legacyWs.send(
            JSON.stringify({
              type: "hello",
              clientId: "legacy-json-client",
              clientType: "cli",
              protocolVersion: 1,
              capabilities: { owned_subscriptions: true },
            }),
          );
          await expect.poll(() => legacyFrames.length).toBeGreaterThanOrEqual(1);

          legacyWs.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "fetch_agent_timeline_request",
                requestId: "legacy-tl-1",
                agentId: created.id,
                direction: "tail",
                limit: 10,
              },
            }),
          );

          const hasLegacyTimelineResponse = () =>
            legacyFrames.some(
              (frame) =>
                !frame.isBinary &&
                frame.text?.includes('"type":"fetch_agent_timeline_response"') === true &&
                frame.text?.includes('"requestId":"legacy-tl-1"') === true,
            );
          await expect.poll(hasLegacyTimelineResponse).toBe(true);
          expect(legacyFrames.every((frame) => !frame.isBinary)).toBe(true);
        } finally {
          legacyWs.close();
        }
      } finally {
        await client.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "multiplexes 24 concurrent logical DaemonClients over 1 physical UDS connection and closes physical UDS at refcount 0",
    async () => {
      const fixture = await startUdsDaemon();
      const mux = new SingleUdsMuxHarness(fixture.wsUrl);
      const transportFactory = mux.createTransportFactory();

      const clients = Array.from(
        { length: 24 },
        (_v, index) =>
          new DaemonClient({
            url: fixture.wsUrl,
            clientId: `mux-client-${index + 1}`,
            capabilities: { [CLIENT_CAPS.multiplex]: true },
            transportFactory,
            reconnect: { enabled: false },
          }),
      );

      await Promise.all(clients.map((client) => client.connect()));

      expect(mux.physicalConnectionsOpened).toBe(1);
      expect(fixture.daemon.getPhysicalWebSocketCount()).toBe(1);
      expect(fixture.daemon.getActiveMuxConnectionCount()).toBe(1);

      // Verify every single logical channel has an isolated working session and lean codec.
      const agentLists = await Promise.all(clients.map((client) => client.fetchAgents()));
      expect(agentLists).toHaveLength(24);
      for (const client of clients) {
        expect(client.getNegotiatedCapabilities()).toMatchObject({
          multiplex: true,
          transportMode: "multiplex",
          encoding: BINARY_STREAM_ENCODING_V1,
          protocolHashMatched: true,
          codecMode: "lean",
        });
      }

      // Close first 23 clients -> physical UDS stays active.
      await Promise.all(clients.slice(0, 23).map((client) => client.close()));
      expect(fixture.daemon.getPhysicalWebSocketCount()).toBe(1);

      // 24th client still operates independently.
      const remainingAgents = await clients[23]!.fetchAgents();
      expect(Array.isArray(remainingAgents.entries)).toBe(true);

      // Closing the 24th client drops refcount to 0 and closes the physical UDS connection.
      await clients[23]!.close();
      await expect.poll(() => fixture.daemon.getPhysicalWebSocketCount()).toBe(0);
      await expect.poll(() => fixture.daemon.getActiveMuxConnectionCount()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "broadcasts disconnect to all multiplexed logical channels on daemon restart and recovers on a single UDS connection",
    async () => {
      const fixture = await startUdsDaemon();
      const mux = new SingleUdsMuxHarness(fixture.wsUrl);
      const transportFactory = mux.createTransportFactory();

      const clients = Array.from(
        { length: 4 },
        (_v, index) =>
          new DaemonClient({
            url: fixture.wsUrl,
            clientId: `restart-client-${index + 1}`,
            capabilities: { [CLIENT_CAPS.multiplex]: true },
            transportFactory,
            reconnect: { enabled: false },
          }),
      );

      await Promise.all(clients.map((client) => client.connect()));
      expect(fixture.daemon.getPhysicalWebSocketCount()).toBe(1);

      const disconnectedIds = new Set<string>();
      for (let index = 0; index < clients.length; index += 1) {
        const clientId = `restart-client-${index + 1}`;
        clients[index]!.subscribeConnectionStatus((state) => {
          if (state.status === "disconnected") {
            disconnectedIds.add(clientId);
          }
        });
      }
      expect(disconnectedIds.size).toBe(0);

      // Stop daemon -> all 4 logical channels receive disconnect broadcast cleanly.
      await fixture.stopDaemon();
      await expect.poll(() => disconnectedIds.size).toBe(4);
      await Promise.all(clients.map((client) => client.close()));

      // Restart daemon on the same UDS path -> fresh logical clients share 1 new physical UDS socket.
      const restarted = await fixture.restartDaemon();
      const recovered = Array.from(
        { length: 4 },
        (_v, index) =>
          new DaemonClient({
            url: fixture.wsUrl,
            clientId: `recovered-client-${index + 1}`,
            capabilities: { [CLIENT_CAPS.multiplex]: true },
            transportFactory,
            reconnect: { enabled: false },
          }),
      );

      await Promise.all(recovered.map((client) => client.connect()));
      expect(restarted.getPhysicalWebSocketCount()).toBe(1);
      expect(restarted.getActiveMuxConnectionCount()).toBe(1);
      await Promise.all(recovered.map((client) => client.close()));
      await expect.poll(() => restarted.getPhysicalWebSocketCount()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
