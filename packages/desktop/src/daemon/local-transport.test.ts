import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  BinaryStreamMuxOpcode,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeMuxFrame,
  MuxResetReason,
  type MuxFrame,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { PluginFrameOpcode } from "@getpaseo/protocol/binary-frames/plugin";
import {
  buildSshArgs,
  buildSshSpawnEnv,
  createLocalTransportManager,
  LOCAL_TRANSPORT_SETUP_TIMEOUT_MS,
  parseTransportTarget,
  resolveSshFailureDetail,
  type LocalTransportPort,
  type LocalTransportPortClientMessage,
  type LocalTransportPortServerMessage,
  type TransportEndpoint,
  type TransportEventPayload,
  type TransportWebSocket,
} from "./local-transport";

const SESSION_INPUT = {
  sessionId: "local-session-test",
  target: { transportType: "ssh", host: "build-box" },
} as const;

const UDS_TARGET = {
  transportType: "socket",
  transportPath: "/tmp/paseo-test.sock",
} as const;

function createConnectingSocket(): TransportWebSocket & {
  close: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
} {
  return {
    readyState: 0,
    once: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
  } as unknown as TransportWebSocket & {
    close: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
  };
}

class FakeTransportWebSocket extends EventEmitter implements TransportWebSocket {
  readyState = 0;
  readonly sentFrames: Array<string | Uint8Array> = [];
  closeCount = 0;
  terminateCount = 0;

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string | Buffer | Uint8Array, callback: (error?: Error) => void): void {
    const normalized = typeof data === "string" ? data : new Uint8Array(data);
    this.sentFrames.push(normalized);
    callback();
  }

  close(): void {
    if (this.readyState === 3) {
      return;
    }
    this.closeCount += 1;
    this.readyState = 3;
    this.emit("close", 1000, "");
  }

  terminate(): void {
    if (this.readyState === 3) {
      return;
    }
    this.terminateCount += 1;
    this.readyState = 3;
    this.emit("close", 1006, "");
  }

  receiveText(text: string): void {
    this.emit("message", Buffer.from(text, "utf8"), false);
  }

  receiveBinary(bytes: Uint8Array): void {
    this.emit("message", Buffer.from(bytes), true);
  }

  disconnectFromDaemon(code = 1001, reason = "Daemon restarting"): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }

  decodedMuxFrames(): MuxFrame[] {
    const frames: MuxFrame[] = [];
    for (const frame of this.sentFrames) {
      if (typeof frame === "string") {
        continue;
      }
      frames.push(decodeMuxFrame(frame));
    }
    return frames;
  }
}

class FakeWindowPort implements LocalTransportPort {
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<() => void>();
  readonly received: LocalTransportPortServerMessage[] = [];
  started = false;
  closed = false;

  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.add(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  send(message: LocalTransportPortServerMessage): void {
    if (this.closed) {
      return;
    }
    this.received.push(message);
  }

  start(): void {
    this.started = true;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  sendFromRenderer(message: LocalTransportPortClientMessage): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }
}

function createEndpoint(url = "ws://127.0.0.1:12345/ws"): TransportEndpoint & {
  close: ReturnType<typeof vi.fn>;
} {
  return {
    url,
    close: vi.fn(),
    failureDetail: () => null,
  };
}

interface ScheduledTimeout {
  callback: () => void;
  delayMs: number;
  cancelled: boolean;
}

function createManagerHarness(
  resolveEndpoint: () => Promise<TransportEndpoint>,
  sockets: TransportWebSocket[],
  options?: { softLimitBytes?: number; hardLimitBytes?: number },
) {
  const events: TransportEventPayload[] = [];
  const scheduledTimeouts: ScheduledTimeout[] = [];
  const createWebSocket = vi.fn(() => {
    const socket = sockets.shift();
    if (!socket) {
      throw new Error("No fake WebSocket is available");
    }
    return socket;
  });
  const manager = createLocalTransportManager({
    resolveEndpoint,
    createWebSocket,
    scheduleTimeout(callback, delayMs) {
      const scheduled = { callback, delayMs, cancelled: false };
      scheduledTimeouts.push(scheduled);
      return () => {
        scheduled.cancelled = true;
      };
    },
    emitEvent: (event) => events.push(event),
    softLimitBytes: options?.softLimitBytes,
    hardLimitBytes: options?.hardLimitBytes,
  });
  return { createWebSocket, events, manager, scheduledTimeouts };
}

function makeServerInfoJson(multiplex: boolean): string {
  return JSON.stringify({
    type: "session",
    message: {
      type: "status",
      payload: {
        status: "server_info",
        serverId: "srv_local",
        features: {
          ...(multiplex ? { multiplex: true } : {}),
          encoding: "binary-v1",
        },
      },
    },
  });
}

function makeHelloJson(clientId: string): string {
  return JSON.stringify({
    type: "hello",
    clientId,
    clientType: "browser",
    protocolVersion: 1,
    capabilities: { encoding: "binary-v1" },
  });
}

describe("Remote SSH desktop transport", () => {
  it("builds a batch-mode SSH stdio tunnel with optional connection settings", () => {
    expect(
      buildSshArgs({
        transportType: "ssh",
        host: "deploy@example.com",
        sshPort: 2222,
        daemonPort: 7777,
      }),
    ).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-p",
      "2222",
      "-W",
      "127.0.0.1:7777",
      "deploy@example.com",
    ]);
  });

  it("rejects unsafe SSH targets at the IPC boundary", () => {
    expect(() =>
      parseTransportTarget({ transportType: "ssh", host: "-oProxyCommand=bad" }),
    ).toThrow("SSH host is invalid");
    expect(() =>
      parseTransportTarget({ transportType: "ssh", host: "build-box", sshPort: 0 }),
    ).toThrow("SSH port must be between 1 and 65535");
    expect(() =>
      parseTransportTarget({ transportType: "ssh", host: "build-box", daemonPort: 65536 }),
    ).toThrow("Daemon port must be between 1 and 65535");
  });

  it("surfaces SSH stderr before the child exit event settles", () => {
    expect(resolveSshFailureDetail(null, "Permission denied.\n")).toBe("Permission denied.");
    expect(resolveSshFailureDetail("ssh exited with code 255", "earlier stderr")).toBe(
      "ssh exited with code 255",
    );
  });

  it("strips AppImage runtime variables from the SSH child environment on Linux", () => {
    const appDir = "/tmp/.mount_Paseo-ssh";
    const callerEnv: NodeJS.ProcessEnv = {
      APPIMAGE: "/home/user/app/Paseo-x86_64.AppImage",
      APPDIR: appDir,
      ARGV0: "/home/user/app/Paseo-x86_64.AppImage",
      OWD: "/home/user",
      APPIMAGE_LIBRARY_PATH: `${appDir}/usr/lib`,
      PATH: `${appDir}:/usr/bin`,
      LD_LIBRARY_PATH: `${appDir}/usr/lib:/opt/lib`,
      HOME: "/home/user",
    };

    const sshEnv = buildSshSpawnEnv(callerEnv, "linux");

    expect("APPIMAGE" in sshEnv).toBe(false);
    expect("APPDIR" in sshEnv).toBe(false);
    expect("ARGV0" in sshEnv).toBe(false);
    expect("OWD" in sshEnv).toBe(false);
    expect("APPIMAGE_LIBRARY_PATH" in sshEnv).toBe(false);
    expect(sshEnv.PATH).toBe("/usr/bin");
    expect(sshEnv.LD_LIBRARY_PATH).toBe("/opt/lib");
    expect(sshEnv.HOME).toBe("/home/user");
    expect(callerEnv.APPIMAGE).toBe("/home/user/app/Paseo-x86_64.AppImage");
  });
});

describe("local transport session lifecycle", () => {
  it("releases an opening transport when its setup deadline expires", async () => {
    const firstEndpoint = createEndpoint();
    const secondEndpoint = createEndpoint();
    const firstSocket = createConnectingSocket();
    const secondSocket = createConnectingSocket();
    const endpoints = [firstEndpoint, secondEndpoint];
    const { events, manager, scheduledTimeouts } = createManagerHarness(
      async () => endpoints.shift() ?? createEndpoint(),
      [firstSocket, secondSocket],
    );

    manager.open(SESSION_INPUT);
    await Promise.resolve();

    expect(scheduledTimeouts[0]?.delayMs).toBe(LOCAL_TRANSPORT_SETUP_TIMEOUT_MS);
    scheduledTimeouts[0]?.callback();

    expect(firstSocket.terminate).toHaveBeenCalledTimes(1);
    expect(firstEndpoint.close).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      {
        sessionId: SESSION_INPUT.sessionId,
        kind: "error",
        error: "Connection to Remote SSH host build-box timed out during setup.",
      },
    ]);

    manager.close(SESSION_INPUT.sessionId);
    expect(firstSocket.terminate).toHaveBeenCalledTimes(1);
    expect(firstEndpoint.close).toHaveBeenCalledTimes(1);

    expect(() => manager.open(SESSION_INPUT)).not.toThrow();
    await Promise.resolve();
    manager.close(SESSION_INPUT.sessionId);
    expect(secondSocket.terminate).toHaveBeenCalledTimes(1);
    expect(secondEndpoint.close).toHaveBeenCalledTimes(1);
  });

  it("releases a connecting transport when the caller closes it", async () => {
    const endpoint = createEndpoint();
    const socket = createConnectingSocket();
    const { events, manager, scheduledTimeouts } = createManagerHarness(
      async () => endpoint,
      [socket],
    );

    manager.open(SESSION_INPUT);
    await Promise.resolve();
    manager.close(SESSION_INPUT.sessionId);
    manager.close(SESSION_INPUT.sessionId);

    expect(socket.terminate).toHaveBeenCalledTimes(1);
    expect(endpoint.close).toHaveBeenCalledTimes(1);
    expect(scheduledTimeouts[0]?.cancelled).toBe(true);
    expect(events).toEqual([]);
  });

  it("closes an endpoint that resolves after the caller cancels setup", async () => {
    const endpoint = createEndpoint();
    let resolveEndpoint: ((endpoint: TransportEndpoint) => void) | null = null;
    const endpointPromise = new Promise<TransportEndpoint>((resolve) => {
      resolveEndpoint = resolve;
    });
    const socket = createConnectingSocket();
    const { createWebSocket, events, manager } = createManagerHarness(
      () => endpointPromise,
      [socket],
    );

    manager.open(SESSION_INPUT);
    manager.close(SESSION_INPUT.sessionId);
    resolveEndpoint?.(endpoint);
    await Promise.resolve();
    await Promise.resolve();

    expect(endpoint.close).toHaveBeenCalledTimes(1);
    expect(createWebSocket).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});

describe("single-UDS multiplexer and MessagePort bridge", () => {
  it("multiplexes 24 concurrent logical sessions across 2 windows over 1 physical UDS socket and closes it at refcount 0", async () => {
    const physicalWs = new FakeTransportWebSocket();
    const endpoint = createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws");
    const { createWebSocket, manager } = createManagerHarness(async () => endpoint, [physicalWs]);

    const win1Port = new FakeWindowPort();
    const win2Port = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1Port });
    manager.attachWindowPort({ windowId: 2, port: win2Port });

    // Open 24 logical sessions concurrently across two windows (12 per window).
    for (let index = 1; index <= 24; index += 1) {
      const port = index <= 12 ? win1Port : win2Port;
      port.sendFromRenderer({
        kind: "open",
        sessionId: `session-${index}`,
        target: UDS_TARGET,
      });
    }

    await Promise.resolve();
    expect(createWebSocket).toHaveBeenCalledTimes(1);
    expect(manager.getStats().physicalLocalConnections).toBe(1);

    // Physical UDS opens -> bootstrap session-1 gets open first to negotiate hello/server_info.
    physicalWs.open();
    expect(win1Port.received).toEqual([{ kind: "open", sessionId: "session-1" }]);
    expect(win2Port.received).toEqual([]);

    // Bootstrap session sends hello -> manager injects capabilities.multiplex = true.
    win1Port.sendFromRenderer({
      kind: "send",
      sessionId: "session-1",
      text: makeHelloJson("client-1"),
    });
    await Promise.resolve();

    expect(physicalWs.sentFrames).toHaveLength(1);
    const parsedBootstrapHello = JSON.parse(String(physicalWs.sentFrames[0])) as {
      capabilities: Record<string, unknown>;
    };
    expect(parsedBootstrapHello.capabilities.multiplex).toBe(true);

    // Daemon replies plain server_info with features.multiplex: true -> activates sessions 2..24.
    physicalWs.receiveText(makeServerInfoJson(true));

    expect(createWebSocket).toHaveBeenCalledTimes(1);
    const muxOpens = physicalWs
      .decodedMuxFrames()
      .filter((frame) => frame.opcode === BinaryStreamMuxOpcode.MuxOpen);
    expect(muxOpens).toHaveLength(23);
    expect(muxOpens.map((frame) => frame.channelId)).toEqual(
      Array.from({ length: 23 }, (_v, idx) => idx + 2),
    );

    const win1Opened = win1Port.received
      .filter((msg) => msg.kind === "open")
      .map((msg) => msg.sessionId);
    const win2Opened = win2Port.received
      .filter((msg) => msg.kind === "open")
      .map((msg) => msg.sessionId);
    expect(win1Opened).toEqual(Array.from({ length: 12 }, (_v, idx) => `session-${idx + 1}`));
    expect(win2Opened).toEqual(Array.from({ length: 12 }, (_v, idx) => `session-${idx + 13}`));

    // Close first 23 sessions -> physical UDS stays open.
    for (let index = 1; index <= 23; index += 1) {
      const port = index <= 12 ? win1Port : win2Port;
      port.sendFromRenderer({ kind: "close", sessionId: `session-${index}` });
    }
    expect(physicalWs.closeCount).toBe(0);
    expect(manager.getStats().physicalLocalConnections).toBe(1);

    // Close 24th session -> refcount hits 0 -> physical UDS closes immediately.
    win2Port.sendFromRenderer({ kind: "close", sessionId: "session-24" });
    expect(physicalWs.closeCount).toBe(1);
    expect(endpoint.close).toHaveBeenCalledTimes(1);
    expect(manager.getStats().physicalLocalConnections).toBe(0);
  });

  it("forwards plugin (0x20-0x2f) and stream (0x38-0x39) binary payloads as ArrayBuffer with 0 base64 and strict window isolation", async () => {
    const physicalWs = new FakeTransportWebSocket();
    const { manager } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [physicalWs],
    );

    const win1Port = new FakeWindowPort();
    const win2Port = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1Port });
    manager.attachWindowPort({ windowId: 2, port: win2Port });

    win1Port.sendFromRenderer({ kind: "open", sessionId: "w1-s1", target: UDS_TARGET });
    win2Port.sendFromRenderer({ kind: "open", sessionId: "w2-s2", target: UDS_TARGET });
    await Promise.resolve();
    physicalWs.open();

    win1Port.sendFromRenderer({
      kind: "send",
      sessionId: "w1-s1",
      text: makeHelloJson("c1"),
    });
    await Promise.resolve();
    physicalWs.receiveText(makeServerInfoJson(true));

    win1Port.received.length = 0;
    win2Port.received.length = 0;

    // Inbound plugin binary frame (0x21) for channel 2 (window 2).
    const pluginFrame = new Uint8Array([PluginFrameOpcode.Output, 3, 0x61, 0x62, 0x63, 0x00, 0xff]);
    physicalWs.receiveBinary(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 2,
        payloadKind: "binary",
        payload: pluginFrame,
      }),
    );

    // Inbound binary stream frame (0x38) for channel 1 (window 1).
    const streamFrame = new Uint8Array([
      BinaryStreamMuxOpcode.AgentStream,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      2,
      0x80,
      0x01,
    ]);
    physicalWs.receiveBinary(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 1,
        payloadKind: "binary",
        payload: streamFrame,
      }),
    );

    // Window 1 receives ONLY channel 1's stream frame as raw ArrayBuffer (no base64).
    expect(win1Port.received).toHaveLength(1);
    const win1Msg = win1Port.received[0];
    expect(win1Msg?.kind).toBe("message");
    if (win1Msg?.kind === "message" && "binary" in win1Msg) {
      expect(win1Msg.binary).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(win1Msg.binary))).toEqual(Array.from(streamFrame));
      expect("binaryBase64" in win1Msg).toBe(false);
    } else {
      throw new Error("Expected binary message on window 1");
    }

    // Window 2 receives ONLY channel 2's plugin frame as raw ArrayBuffer (no base64).
    expect(win2Port.received).toHaveLength(1);
    const win2Msg = win2Port.received[0];
    expect(win2Msg?.kind).toBe("message");
    if (win2Msg?.kind === "message" && "binary" in win2Msg) {
      expect(win2Msg.binary).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(win2Msg.binary))).toEqual(Array.from(pluginFrame));
      expect("binaryBase64" in win2Msg).toBe(false);
    } else {
      throw new Error("Expected binary message on window 2");
    }

    // Outbound binary frame (0x22) from window 2 over MessagePort -> MuxEnvelope(channel 2) with 0 base64.
    const outboundPlugin = new Uint8Array([PluginFrameOpcode.Input, 1, 0x78, 0xca, 0xfe]);
    win2Port.sendFromRenderer({
      kind: "send",
      sessionId: "w2-s2",
      binary: outboundPlugin.buffer.slice(0),
    });
    await Promise.resolve();

    const lastSent = physicalWs.decodedMuxFrames().at(-1);
    expect(lastSent).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 2,
      payloadKind: "binary",
    });
    if (lastSent?.opcode === BinaryStreamMuxOpcode.MuxEnvelope) {
      expect(Array.from(lastSent.payload)).toEqual(Array.from(outboundPlugin));
    }
  });

  it("cleans up window channels on page reload without affecting other windows, and broadcasts close to all channels on daemon restart", async () => {
    const firstWs = new FakeTransportWebSocket();
    const secondWs = new FakeTransportWebSocket();
    const { createWebSocket, manager } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [firstWs, secondWs],
    );

    const win1Port = new FakeWindowPort();
    const win2Port = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1Port });
    manager.attachWindowPort({ windowId: 2, port: win2Port });

    win1Port.sendFromRenderer({ kind: "open", sessionId: "w1-s1", target: UDS_TARGET });
    win2Port.sendFromRenderer({ kind: "open", sessionId: "w2-s2", target: UDS_TARGET });
    await Promise.resolve();
    firstWs.open();
    win1Port.sendFromRenderer({ kind: "send", sessionId: "w1-s1", text: makeHelloJson("c1") });
    await Promise.resolve();
    firstWs.receiveText(makeServerInfoJson(true));

    // Page reload on window 1 detaches ONLY window 1's port and resets ONLY channel 1.
    manager.detachWindow(1, "window_reloaded");
    expect(win1Port.closed).toBe(true);
    expect(win2Port.closed).toBe(false);
    expect(firstWs.closeCount).toBe(0);
    expect(firstWs.decodedMuxFrames().at(-1)).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxReset,
      channelId: 1,
      reasonCode: MuxResetReason.WindowReloaded,
    });

    // Window 1 attaches a fresh port after reload and joins the SAME physical UDS socket on channel 3.
    const win1ReloadedPort = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1ReloadedPort });
    win1ReloadedPort.sendFromRenderer({ kind: "open", sessionId: "w1-s3", target: UDS_TARGET });
    await Promise.resolve();
    expect(createWebSocket).toHaveBeenCalledTimes(1);
    expect(win1ReloadedPort.received).toContainEqual({ kind: "open", sessionId: "w1-s3" });

    // Daemon restart closes physical UDS -> both remaining channels receive close broadcast.
    firstWs.disconnectFromDaemon(1001, "Daemon restarting");
    expect(win2Port.received).toContainEqual({
      kind: "close",
      sessionId: "w2-s2",
      code: 1001,
      reason: "Daemon restarting",
    });
    expect(win1ReloadedPort.received).toContainEqual({
      kind: "close",
      sessionId: "w1-s3",
      code: 1001,
      reason: "Daemon restarting",
    });
    expect(manager.getStats().physicalLocalConnections).toBe(0);

    // Reconnecting after restart opens a fresh physical UDS WebSocket.
    win2Port.sendFromRenderer({ kind: "open", sessionId: "w2-reconnect", target: UDS_TARGET });
    await Promise.resolve();
    expect(createWebSocket).toHaveBeenCalledTimes(2);
    secondWs.open();
    expect(win2Port.received).toContainEqual({ kind: "open", sessionId: "w2-reconnect" });
  });

  it("enforces per-channel soft pause and hard reset without head-of-line blocking healthy channels", async () => {
    const physicalWs = new FakeTransportWebSocket();
    const { manager } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [physicalWs],
      { softLimitBytes: 1024, hardLimitBytes: 4096 },
    );

    const win1Port = new FakeWindowPort();
    const win2Port = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1Port });
    manager.attachWindowPort({ windowId: 2, port: win2Port });

    win1Port.sendFromRenderer({ kind: "open", sessionId: "slow-ch", target: UDS_TARGET });
    win2Port.sendFromRenderer({ kind: "open", sessionId: "fast-ch", target: UDS_TARGET });
    await Promise.resolve();
    physicalWs.open();
    win1Port.sendFromRenderer({ kind: "send", sessionId: "slow-ch", text: makeHelloJson("slow") });
    await Promise.resolve();
    physicalWs.receiveText(makeServerInfoJson(true));

    win1Port.received.length = 0;
    win2Port.received.length = 0;

    // Daemon sends 1024 bytes low-priority (fills soft window) then another 1024 bytes (pauses).
    physicalWs.receiveBinary(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 1,
        payloadKind: "binary",
        lowPriority: true,
        payload: new Uint8Array(1024).fill(1),
      }),
    );
    physicalWs.receiveBinary(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 1,
        payloadKind: "binary",
        lowPriority: true,
        payload: new Uint8Array(1024).fill(2),
      }),
    );

    // Only the first 1024-byte chunk reached window 1; the second is paused pending credit.
    expect(win1Port.received).toHaveLength(1);

    // Meanwhile healthy channel 2 receives frames immediately without blocking.
    physicalWs.receiveBinary(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 2,
        payloadKind: "text",
        payload: '{"ok":true}',
      }),
    );
    expect(win2Port.received).toEqual([
      { kind: "message", sessionId: "fast-ch", text: '{"ok":true}' },
    ]);

    // Window 1 acknowledges 1024 bytes -> flushes paused chunk AND sends MuxCredit(1, 1024) to daemon.
    win1Port.sendFromRenderer({ kind: "credit", sessionId: "slow-ch", bytes: 1024 });
    expect(win1Port.received).toHaveLength(2);
    expect(physicalWs.decodedMuxFrames().at(-1)).toEqual({
      opcode: BinaryStreamMuxOpcode.MuxCredit,
      channelId: 1,
      seq: 0,
      creditBytes: 1024,
    });

    // Overflow slow channel past 4096-byte hard watermark without credit -> resets ONLY channel 1.
    for (let index = 0; index < 4; index += 1) {
      physicalWs.receiveBinary(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxEnvelope,
          channelId: 1,
          payloadKind: "binary",
          lowPriority: true,
          payload: new Uint8Array(1024).fill(index + 3),
        }),
      );
    }

    expect(win1Port.received.at(-1)).toMatchObject({
      kind: "close",
      sessionId: "slow-ch",
      code: 1009,
    });
    expect(physicalWs.decodedMuxFrames().at(-1)).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxReset,
      channelId: 1,
      reasonCode: MuxResetReason.BackpressureLimitExceeded,
    });

    // Healthy channel 2 still works on the same physical UDS socket.
    physicalWs.receiveBinary(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 2,
        payloadKind: "text",
        payload: '{"stillHealthy":true}',
      }),
    );
    expect(win2Port.received.at(-1)).toEqual({
      kind: "message",
      sessionId: "fast-ch",
      text: '{"stillHealthy":true}',
    });
    expect(physicalWs.closeCount).toBe(0);
  });

  it("falls back to direct per-session WebSockets when a legacy daemon omits features.multiplex", async () => {
    const ws1 = new FakeTransportWebSocket();
    const ws2 = new FakeTransportWebSocket();
    const { createWebSocket, manager } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [ws1, ws2],
    );

    const winPort = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: winPort });

    winPort.sendFromRenderer({ kind: "open", sessionId: "legacy-1", target: UDS_TARGET });
    winPort.sendFromRenderer({ kind: "open", sessionId: "legacy-2", target: UDS_TARGET });
    await Promise.resolve();

    ws1.open();
    winPort.sendFromRenderer({
      kind: "send",
      sessionId: "legacy-1",
      text: makeHelloJson("legacy-c1"),
    });
    await Promise.resolve();

    // Legacy daemon replies server_info WITHOUT features.multiplex.
    ws1.receiveText(makeServerInfoJson(false));
    await Promise.resolve();

    // Manager opens a dedicated direct WebSocket for session 2.
    expect(createWebSocket).toHaveBeenCalledTimes(2);
    ws2.open();
    expect(winPort.received).toContainEqual({ kind: "open", sessionId: "legacy-2" });

    // Session 1 sends plain text directly (not MuxEnvelope).
    winPort.sendFromRenderer({ kind: "send", sessionId: "legacy-1", text: '{"type":"ping"}' });
    await Promise.resolve();
    expect(ws1.sentFrames.at(-1)).toBe('{"type":"ping"}');

    // Session 2 sends plain text directly on ws2.
    winPort.sendFromRenderer({ kind: "send", sessionId: "legacy-2", text: '{"type":"ping"}' });
    await Promise.resolve();
    expect(ws2.sentFrames.at(-1)).toBe('{"type":"ping"}');
    expect(decodeMuxTextPayload(new TextEncoder().encode("ok"))).toBe("ok");
  });
});
