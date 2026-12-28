import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import pino from "pino";
import { startRelayTransport } from "./relay-transport";

function createMockLogger() {
  const messages: { level: "debug" | "info" | "warn" | "error"; args: unknown[] }[] = [];
  const logger = {
    messages,
    child: () => logger,
    debug: (...args: unknown[]) => messages.push({ level: "debug", args }),
    info: (...args: unknown[]) => messages.push({ level: "info", args }),
    warn: (...args: unknown[]) => messages.push({ level: "warn", args }),
    error: (...args: unknown[]) => messages.push({ level: "error", args }),
  };
  return logger;
}

type TestLogger = ReturnType<typeof createMockLogger>;

function hasLogMessage(logger: TestLogger, level: "info" | "warn", message: string): boolean {
  return logger.messages.some((entry) => {
    return entry.level === level && entry.args.some((arg) => arg === message);
  });
}

class FakeRelayWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState = FakeRelayWebSocket.CONNECTING;
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  terminateCalls = 0;
  pingCalls = 0;
  deferSendCompletion = false;
  onSend: ((data: string | Uint8Array | ArrayBuffer) => void) | null = null;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  private readonly pendingSendCallbacks: Array<(error?: Error) => void> = [];

  constructor(readonly url: string) {}

  on(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(listener);
    this.listeners.set(event, handlers);
  }

  once(event: string, listener: (...args: unknown[]) => void) {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  close(code?: number, reason?: string) {
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate() {
    this.terminateCalls += 1;
    this.readyState = FakeRelayWebSocket.CLOSED;
    this.emit("close", 1006, "");
  }

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.sent.push(data);
    this.onSend?.(data);
    if (!callback) return;
    if (this.deferSendCompletion) {
      this.pendingSendCallbacks.push(callback);
      return;
    }
    callback();
  }

  completeNextSend() {
    this.pendingSendCallbacks.shift()?.();
  }

  ping() {
    if (this.readyState !== FakeRelayWebSocket.OPEN) {
      throw new Error(`WebSocket not open (readyState=${this.readyState})`);
    }
    this.pingCalls += 1;
  }

  open() {
    this.readyState = FakeRelayWebSocket.OPEN;
    this.emit("open");
  }

  message(data: unknown, isBinary = data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    this.emit("message", data, isBinary);
  }

  pong() {
    this.emit("pong");
  }

  private off(event: string, listener: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(
      event,
      handlers.filter((handler) => handler !== listener),
    );
  }

  private emit(event: string, ...args: unknown[]) {
    const handlers = this.listeners.get(event) ?? [];
    for (const handler of handlers.slice()) {
      handler(...args);
    }
  }
}

function createFakeWebSockets() {
  const sockets: FakeRelayWebSocket[] = [];
  return {
    sockets,
    createWebSocket(url: string) {
      const socket = new FakeRelayWebSocket(url);
      sockets.push(socket);
      return socket;
    },
  };
}

describe("relay-transport control lifecycle", () => {
  const controllers: Array<{ stop: () => Promise<void> }> = [];
  let relay: ReturnType<typeof createFakeWebSockets>;

  beforeEach(() => {
    relay = createFakeWebSockets();
  });

  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.stop()));
    controllers.length = 0;
    vi.useRealTimers();
  });

  test("logs relay_control_connected only after first valid control message", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    expect(control).toBeDefined();

    control.open();
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(false);
    expect(control.pingCalls).toBeGreaterThan(0);

    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(hasLogMessage(logger, "info", "relay_control_connected")).toBe(true);
  });

  test("terminates and reconnects when control socket opens but never becomes ready", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const firstControl = relay.sockets[0];
    firstControl.open();

    vi.advanceTimersByTime(8_000);
    expect(hasLogMessage(logger, "warn", "relay_control_ready_timeout_terminating")).toBe(true);
    expect(firstControl.terminateCalls).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(relay.sockets.length).toBeGreaterThanOrEqual(2);
  });

  test("terminates stale control sockets in under one minute", () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    logger.messages.length = 0;

    vi.advanceTimersByTime(40_000);
    expect(hasLogMessage(logger, "warn", "relay_control_stale_terminating")).toBe(true);
    expect(control.terminateCalls).toBe(1);
  });

  test("passes stable relay external session metadata when attaching data socket", async () => {
    const logger = createMockLogger();
    const attachedSockets: unknown[] = [];
    const attachedMetadata: unknown[] = [];
    const attachSocket = async (socket: unknown, metadata: unknown) => {
      attachedSockets.push(socket);
      attachedMetadata.push(metadata);
    };
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket,
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    const dataSocket = relay.sockets[1];
    expect(dataSocket).toBeDefined();
    dataSocket.open();

    await Promise.resolve();

    expect(attachedSockets).toEqual([dataSocket]);
    expect(attachedMetadata).toEqual([
      {
        transport: "relay",
        externalSessionKey: "session:clt_test",
        relayConnectionId: "clt_test",
      },
    ]);
  });

  test("uses relayUseTls for control and data socket URLs", () => {
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "[::1]:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0];
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_test" }));

    expect(relay.sockets[0]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
    expect(relay.sockets[1]?.url).toMatch(/^wss:\/\/\[::1\]\/ws\?/);
  });

  test("retries transient pre-open data socket failures and attaches once connected", async () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const attachedSockets: unknown[] = [];
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async (socket) => {
        attachedSockets.push(socket);
      },
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0]!;
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_retry" }));

    // First attempt fails before open with abnormal close (1006, e.g. TLS ECONNRESET).
    const firstData = relay.sockets[1]!;
    firstData.terminate();
    expect(relay.sockets).toHaveLength(2);

    vi.advanceTimersByTime(299);
    expect(relay.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(relay.sockets).toHaveLength(3);

    // Second attempt also fails before open -> retries after 800ms.
    const secondData = relay.sockets[2]!;
    secondData.terminate();
    vi.advanceTimersByTime(799);
    expect(relay.sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(relay.sockets).toHaveLength(4);

    // Third attempt opens and attaches cleanly.
    const thirdData = relay.sockets[3]!;
    thirdData.open();
    await Promise.resolve();
    expect(attachedSockets).toEqual([thirdData]);

    // Closing AFTER attach does not retry.
    thirdData.terminate();
    vi.advanceTimersByTime(10_000);
    expect(relay.sockets).toHaveLength(4);
  });

  test("cancels pending data socket retries on disconnected, non-transient close, sync prune, and stop", async () => {
    vi.useFakeTimers();
    const logger = createMockLogger();
    const controller = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async () => {},
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(controller);

    const control = relay.sockets[0]!;
    control.open();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));

    // 1. disconnected cancels a scheduled retry.
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_disc" }));
    relay.sockets[1]!.terminate();
    control.message(JSON.stringify({ type: "disconnected", connectionId: "clt_disc" }));
    vi.advanceTimersByTime(5_000);
    expect(relay.sockets).toHaveLength(2);

    // 2. Non-transient close code (e.g. 4004 client gone) does not retry.
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_perm" }));
    relay.sockets[2]!.close(4004, "Client not found");
    vi.advanceTimersByTime(5_000);
    expect(relay.sockets).toHaveLength(3);

    // 3. Stale pending retry and connecting socket are pruned when a new sync omits the connectionId.
    const attachedLate: unknown[] = [];
    const lateController = startRelayTransport({
      logger: logger as unknown as pino.Logger,
      attachSocket: async (socket) => {
        attachedLate.push(socket);
      },
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      serverId: "srv_test_sync_prune",
      createWebSocket: relay.createWebSocket,
    });
    controllers.push(lateController);
    const lateControl = relay.sockets[relay.sockets.length - 1]!;
    lateControl.open();
    lateControl.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    lateControl.message(JSON.stringify({ type: "connected", connectionId: "clt_connecting" }));
    const staleConnecting = relay.sockets[relay.sockets.length - 1]!;
    lateControl.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    expect(staleConnecting.readyState).toBe(FakeRelayWebSocket.CLOSED);
    // Even if a late open somehow fires on the pruned socket, it must not attach.
    staleConnecting.open();
    await Promise.resolve();
    expect(attachedLate).toEqual([]);

    control.message(JSON.stringify({ type: "connected", connectionId: "clt_stale" }));
    relay.sockets[relay.sockets.length - 1]!.terminate();
    control.message(JSON.stringify({ type: "sync", connectionIds: [] }));
    const countAfterStaleSync = relay.sockets.length;
    vi.advanceTimersByTime(5_000);
    expect(relay.sockets).toHaveLength(countAfterStaleSync);

    // 4. Exhausts retries after 3 pre-open retries (4 total attempts) and ignores subsequent sync/connected for the same id.
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_exhaust" }));
    relay.sockets[relay.sockets.length - 1]!.terminate();
    vi.advanceTimersByTime(300);
    relay.sockets[relay.sockets.length - 1]!.terminate();
    vi.advanceTimersByTime(800);
    relay.sockets[relay.sockets.length - 1]!.terminate();
    vi.advanceTimersByTime(1_500);
    relay.sockets[relay.sockets.length - 1]!.terminate();
    const countAfterExhaust = relay.sockets.length;
    vi.advanceTimersByTime(10_000);
    control.message(JSON.stringify({ type: "sync", connectionIds: ["clt_exhaust"] }));
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_exhaust" }));
    vi.advanceTimersByTime(5_000);
    expect(relay.sockets).toHaveLength(countAfterExhaust);
    expect(hasLogMessage(logger, "warn", "relay_data_open_retries_exhausted")).toBe(true);

    // 5. stop() clears any pending retry timer cleanly.
    control.message(JSON.stringify({ type: "connected", connectionId: "clt_stop" }));
    relay.sockets[relay.sockets.length - 1]!.terminate();
    await controller.stop();
    const countAfterStop = relay.sockets.length;
    vi.advanceTimersByTime(5_000);
    expect(relay.sockets).toHaveLength(countAfterStop);
  });

  test("caps control reconnect backoff at 5 seconds and preserves retry budget when sync preempts retry", () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const logger = createMockLogger();
      const controller = startRelayTransport({
        logger: logger as unknown as pino.Logger,
        attachSocket: async () => {},
        relayEndpoint: "relay.paseo.sh:443",
        relayUseTls: true,
        serverId: "srv_test",
        createWebSocket: relay.createWebSocket,
      });
      controllers.push(controller);

      // Fail control socket 6 times: delays should be 500, 1000, 2000, 4000, 5000, 5000ms.
      const expectedDelays = [500, 1_000, 2_000, 4_000, 5_000, 5_000];
      for (let i = 0; i < expectedDelays.length; i += 1) {
        const ws = relay.sockets[i]!;
        ws.terminate();
        vi.advanceTimersByTime(expectedDelays[i]! - 1);
        expect(relay.sockets).toHaveLength(i + 1);
        vi.advanceTimersByTime(1);
        expect(relay.sockets).toHaveLength(i + 2);
      }

      // Once control reconnects and sends sync, a client waiting in retry backoff connects immediately
      // without resetting its total 4-attempt budget.
      const recoveredControl = relay.sockets[expectedDelays.length]!;
      recoveredControl.open();
      recoveredControl.message(JSON.stringify({ type: "sync", connectionIds: ["clt_fast"] }));
      const baseCount = relay.sockets.length - 1;
      // Attempt 0 fails -> schedules retry attempt 1 (300ms). Preempt via sync -> attempt 1 runs immediately.
      relay.sockets[relay.sockets.length - 1]!.terminate();
      recoveredControl.message(JSON.stringify({ type: "sync", connectionIds: ["clt_fast"] }));
      expect(relay.sockets).toHaveLength(baseCount + 2);
      // Attempt 1 fails -> schedules attempt 2 (800ms). Preempt via sync -> attempt 2 runs immediately.
      relay.sockets[relay.sockets.length - 1]!.terminate();
      recoveredControl.message(JSON.stringify({ type: "sync", connectionIds: ["clt_fast"] }));
      expect(relay.sockets).toHaveLength(baseCount + 3);
      // Attempt 2 fails -> schedules attempt 3 (1500ms). Preempt via sync -> attempt 3 runs immediately.
      relay.sockets[relay.sockets.length - 1]!.terminate();
      recoveredControl.message(JSON.stringify({ type: "sync", connectionIds: ["clt_fast"] }));
      expect(relay.sockets).toHaveLength(baseCount + 4);
      // Attempt 3 fails -> retries exhausted (4 attempts total, no 5th attempt).
      relay.sockets[relay.sockets.length - 1]!.terminate();
      vi.advanceTimersByTime(10_000);
      expect(relay.sockets).toHaveLength(baseCount + 4);
    } finally {
      randomSpy.mockRestore();
    }
  });
});
