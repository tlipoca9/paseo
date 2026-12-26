import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { PluginFrameOpcode } from "@getpaseo/protocol/binary-frames/plugin";
import {
  buildSshArgs,
  buildSshSpawnEnv,
  createLocalTransportManager,
  LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON,
  LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON,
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
  bufferedAmount = 0;
  readonly sentFrames: Array<string | Uint8Array> = [];
  readonly pendingSendCallbacks: Array<(error?: Error) => void> = [];
  readonly closeCalls: Array<{ code?: number; reason?: string | Buffer }> = [];
  holdSendCallbacks = false;
  pauseCount = 0;
  resumeCount = 0;
  paused = false;
  closeCount = 0;
  terminateCount = 0;

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  pause(): void {
    this.paused = true;
    this.pauseCount += 1;
  }

  resume(): void {
    this.paused = false;
    this.resumeCount += 1;
  }

  send(data: string | Buffer | Uint8Array, callback: (error?: Error) => void): void {
    const normalized = typeof data === "string" ? data : new Uint8Array(data);
    this.sentFrames.push(normalized);
    if (this.holdSendCallbacks) {
      this.pendingSendCallbacks.push(callback);
      return;
    }
    callback();
  }

  flushSendCallbacks(error?: Error): void {
    const callbacks = this.pendingSendCallbacks.splice(0);
    for (const cb of callbacks) {
      cb(error);
    }
  }

  close(code?: number, reason?: string | Buffer): void {
    if (this.readyState === 3) {
      return;
    }
    this.closeCount += 1;
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    this.emit("close", code ?? 1000, reason ?? "");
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
  options?: { softLimitBytes?: number; hardLimitBytes?: number; inboundStallTimeoutMs?: number },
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
    inboundStallTimeoutMs: options?.inboundStallTimeoutMs,
  });
  return { createWebSocket, events, manager, scheduledTimeouts };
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

describe("Direct UDS MessagePort bridge and bidirectional backpressure", () => {
  it("opens 1 dedicated UDS socket per session across windows, delivers binary without base64, and isolates window detach", async () => {
    const ws1 = new FakeTransportWebSocket();
    const ws2 = new FakeTransportWebSocket();
    const { createWebSocket, manager } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [ws1, ws2],
    );

    const win1 = new FakeWindowPort();
    const win2 = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1 });
    manager.attachWindowPort({ windowId: 2, port: win2 });

    win1.sendFromRenderer({ kind: "open", sessionId: "s-win1", target: UDS_TARGET });
    win2.sendFromRenderer({ kind: "open", sessionId: "s-win2", target: UDS_TARGET });
    await Promise.resolve();

    expect(createWebSocket).toHaveBeenCalledTimes(2);
    ws1.open();
    ws2.open();

    expect(manager.getStats()).toEqual({
      physicalLocalConnections: 2,
      activeSessions: 2,
      attachedPorts: 2,
    });

    // Deliver binary plugin frame on session 2 -> tight ArrayBuffer arrives only on window 2.
    const pluginBytes = new Uint8Array([PluginFrameOpcode.Event, 2, 0x70, 0x31, 0x00, 0xff]);
    ws2.receiveBinary(pluginBytes);
    const binEvent = win2.received.find((msg) => msg.kind === "message" && "binary" in msg);
    expect(binEvent).toBeDefined();
    if (!binEvent || binEvent.kind !== "message" || !("binary" in binEvent)) {
      throw new Error("Expected binary message on win2");
    }
    expect(binEvent.binary).toBeInstanceOf(ArrayBuffer);
    expect(binEvent.binary.byteLength).toBe(pluginBytes.byteLength);
    expect(Array.from(new Uint8Array(binEvent.binary))).toEqual(Array.from(pluginBytes));
    expect(win1.received.some((msg) => msg.sessionId === "s-win2")).toBe(false);

    // Reloading window 1 closes ONLY window 1's UDS socket.
    manager.detachWindow(1, "window_reloaded");
    expect(ws1.closeCount).toBe(1);
    expect(ws2.closeCount).toBe(0);
    expect(manager.getStats()).toEqual({
      physicalLocalConnections: 1,
      activeSessions: 1,
      attachedPorts: 1,
    });

    // Window 2 continues communicating cleanly.
    ws2.receiveText("still-healthy");
    expect(
      win2.received.some(
        (msg) => msg.kind === "message" && "text" in msg && msg.text === "still-healthy",
      ),
    ).toBe(true);

    manager.closeAll();
    expect(ws2.closeCount).toBe(1);
    expect(manager.getStats()).toEqual({
      physicalLocalConnections: 0,
      activeSessions: 0,
      attachedPorts: 0,
    });
  });

  it("enforces inbound soft-limit ws.pause/resume on ack and isolates same-chunk hard-limit overrun to the slow session", async () => {
    const slowWs = new FakeTransportWebSocket();
    const healthyWs = new FakeTransportWebSocket();
    const { manager, scheduledTimeouts } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [slowWs, healthyWs],
      { softLimitBytes: 100, hardLimitBytes: 250, inboundStallTimeoutMs: 5_000 },
    );

    const win1 = new FakeWindowPort();
    const win2 = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1 });
    manager.attachWindowPort({ windowId: 2, port: win2 });

    win1.sendFromRenderer({ kind: "open", sessionId: "slow", target: UDS_TARGET });
    win2.sendFromRenderer({ kind: "open", sessionId: "healthy", target: UDS_TARGET });
    await Promise.resolve();
    slowWs.open();
    healthyWs.open();

    // Deliver 60 B (below soft limit 100) -> not paused.
    slowWs.receiveBinary(new Uint8Array(60));
    expect(slowWs.paused).toBe(false);

    // Deliver another 50 B (total 110 >= 100 soft limit) -> ws.pause() called and stall timer armed.
    slowWs.receiveBinary(new Uint8Array(50));
    expect(slowWs.paused).toBe(true);
    expect(slowWs.pauseCount).toBe(1);
    const stallTimer = scheduledTimeouts.find((t) => t.delayMs === 5_000);
    expect(stallTimer).toBeDefined();
    expect(stallTimer!.cancelled).toBe(false);

    // Renderer acks 60 B (unacked drops to 50 < 100) -> ws.resume() called and stall timer cancelled!
    win1.sendFromRenderer({ kind: "ack", sessionId: "slow", bytes: 60 });
    expect(slowWs.paused).toBe(false);
    expect(slowWs.resumeCount).toBe(1);
    expect(stallTimer!.cancelled).toBe(true);

    // Now simulate a same-chunk burst after pause() that exceeds the 250 B hard limit BEFORE delivery:
    // unacked is 50; +80 => 130 (delivered & paused), +80 => 210 (delivered), +80 => 290 > 250 (REJECTED before delivery!),
    // +10 (trailing same-chunk message) => DROPPED!
    const receivedBeforeBurst = win1.received.filter((m) => m.kind === "message").length;
    slowWs.receiveBinary(new Uint8Array(80));
    slowWs.receiveBinary(new Uint8Array(80));
    slowWs.receiveBinary(new Uint8Array(80)); // trips hard limit BEFORE delivery
    slowWs.receiveBinary(new Uint8Array(10)); // trailing same-chunk message dropped

    const receivedAfterBurst = win1.received.filter((m) => m.kind === "message").length;
    expect(receivedAfterBurst - receivedBeforeBurst).toBe(2);
    expect(slowWs.closeCalls).toEqual([
      { code: 1008, reason: LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON },
    ]);
    expect(win1.received.at(-1)).toEqual({
      kind: "close",
      sessionId: "slow",
      code: 1008,
      reason: LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON,
    });

    // Healthy window 2 session is completely unaffected.
    expect(healthyWs.closeCount).toBe(0);
    expect(healthyWs.paused).toBe(false);
    healthyWs.receiveText("win2-ok");
    expect(
      win2.received.some((m) => m.kind === "message" && "text" in m && m.text === "win2-ok"),
    ).toBe(true);
  });

  it("closes a stalled paused session when the inbound stall timeout expires without ack", async () => {
    const slowWs = new FakeTransportWebSocket();
    const { manager, scheduledTimeouts } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [slowWs],
      { softLimitBytes: 100, hardLimitBytes: 1_000, inboundStallTimeoutMs: 2_500 },
    );

    const win1 = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1 });
    win1.sendFromRenderer({ kind: "open", sessionId: "stalled", target: UDS_TARGET });
    await Promise.resolve();
    slowWs.open();

    slowWs.receiveBinary(new Uint8Array(120));
    expect(slowWs.paused).toBe(true);

    const stallTimer = scheduledTimeouts.find((t) => t.delayMs === 2_500);
    expect(stallTimer).toBeDefined();
    stallTimer!.callback();

    expect(slowWs.closeCalls).toEqual([
      { code: 1008, reason: LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON },
    ]);
    expect(win1.received.at(-1)).toEqual({
      kind: "close",
      sessionId: "stalled",
      code: 1008,
      reason: LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON,
    });
  });

  it("enforces outbound hard limit on blocked daemon, closes only that session, and settles pending callbacks once", async () => {
    const blockedWs = new FakeTransportWebSocket();
    blockedWs.holdSendCallbacks = true;
    const healthyWs = new FakeTransportWebSocket();
    const { manager } = createManagerHarness(
      async () => createEndpoint("ws+unix:///tmp/paseo-test.sock:/ws"),
      [blockedWs, healthyWs],
      { softLimitBytes: 100, hardLimitBytes: 250 },
    );

    const win1 = new FakeWindowPort();
    const win2 = new FakeWindowPort();
    manager.attachWindowPort({ windowId: 1, port: win1 });
    manager.attachWindowPort({ windowId: 2, port: win2 });

    win1.sendFromRenderer({ kind: "open", sessionId: "blocked", target: UDS_TARGET });
    win2.sendFromRenderer({ kind: "open", sessionId: "healthy", target: UDS_TARGET });
    await Promise.resolve();
    blockedWs.open();
    healthyWs.open();

    // Send 100 B (inFlight = 100) + simulate ws.bufferedAmount = 100 => outboundPendingBytes = 200.
    let firstSettledCount = 0;
    const firstSend = manager.send({ sessionId: "blocked", binary: new Uint8Array(100) }).then(
      () => {
        firstSettledCount += 1;
      },
      () => {
        firstSettledCount += 1;
      },
    );
    blockedWs.bufferedAmount = 100;

    // Next 60 B write pushes outboundPendingBytes (200 + 60 = 260) over 250 hard limit!
    await expect(
      manager.send({ sessionId: "blocked", binary: new Uint8Array(60) }),
    ).rejects.toThrow(LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON);

    await firstSend;
    // Even if ws invokes the original send callback AFTER close, it must not double-settle or throw.
    blockedWs.flushSendCallbacks();
    await Promise.resolve();
    expect(firstSettledCount).toBe(1);

    expect(blockedWs.closeCalls).toEqual([
      { code: 1008, reason: LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON },
    ]);
    expect(win1.received.at(-1)).toEqual({
      kind: "close",
      sessionId: "blocked",
      code: 1008,
      reason: LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON,
    });

    // Subsequent sends on the closed session reject immediately.
    await expect(manager.send({ sessionId: "blocked", text: "after-close" })).rejects.toThrow();

    // Healthy sibling window stays open and can still send.
    await expect(manager.send({ sessionId: "healthy", text: "still-open" })).resolves.toBeUndefined();
    expect(healthyWs.closeCount).toBe(0);
    expect(healthyWs.sentFrames).toEqual(["still-open"]);
  });
});
