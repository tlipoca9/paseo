/// <reference lib="dom" />
import { WebSocket } from "ws";
import type pino from "pino";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { webSocketProxyAgent } from "./network/index.js";
import type { ExternalSocketMetadata } from "./websocket-server.js";

export interface RelayTransportOptions {
  logger: pino.Logger;
  attachSocket: (ws: RelaySocketLike, metadata?: ExternalSocketMetadata) => Promise<void>;
  relayEndpoint: string; // "host:port"
  relayUseTls: boolean;
  serverId: string;
  createWebSocket?: RelayWebSocketFactory;
}

export interface RelayTransportController {
  stop: () => Promise<void>;
}

export interface RelaySocketLike {
  readyState: number;
  bufferedAmount?: number;
  send: (data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) => void;
  close: (code?: number, reason?: string) => void;
  terminate: () => void;
  on: (event: "message" | "close" | "error", listener: (...args: unknown[]) => void) => void;
  once: (event: "close" | "error", listener: (...args: unknown[]) => void) => void;
}

interface RelayWebSocketLike extends RelaySocketLike {
  ping: () => void;
  on: (
    event: "open" | "message" | "close" | "error" | "pong",
    listener: (...args: unknown[]) => void,
  ) => void;
}

type RelayWebSocketFactory = (url: string) => RelayWebSocketLike;

type ControlMessage =
  | { type: "sync"; connectionIds: string[] }
  | { type: "connected"; connectionId: string }
  | { type: "disconnected"; connectionId: string }
  | { type: "ping" }
  | { type: "pong" };

const CONTROL_PING_INTERVAL_MS = 10_000;
const CONTROL_STALE_TIMEOUT_MS = 30_000;
const CONTROL_READY_TIMEOUT_MS = 8_000;
const CONTROL_RECONNECT_BASE_DELAY_MS = 500;
const CONTROL_RECONNECT_MAX_DELAY_MS = 5_000;
const CONTROL_RECONNECT_JITTER_RATIO = 0.2;
const DATA_OPEN_RETRY_DELAYS_MS = [300, 800, 1_500] as const;
const MAX_EXHAUSTED_CLIENT_CONNECTIONS = 1_024;
const RELAY_WEBSOCKET_OPTIONS = {
  handshakeTimeout: 10_000,
  perMessageDeflate: false,
  // Node cancels each non-final address when this expires, even if the next
  // address is unreachable. Allow high-latency routes time to connect.
  autoSelectFamilyAttemptTimeout: 5_000,
} as const;

function computeControlReconnectDelayMs(attempt: number): number {
  const exp = Math.min(
    CONTROL_RECONNECT_MAX_DELAY_MS,
    CONTROL_RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
  );
  const jitter = Math.floor(exp * CONTROL_RECONNECT_JITTER_RATIO * Math.random());
  return Math.min(CONTROL_RECONNECT_MAX_DELAY_MS, exp + jitter);
}

function isTransientPreOpenCloseCode(code: unknown): boolean {
  return code === undefined || code === 1006 || code === 1012 || code === 1013 || code === 1014;
}

function createDefaultRelayWebSocket(url: string): RelayWebSocketLike {
  return new WebSocket(url, { ...RELAY_WEBSOCKET_OPTIONS, agent: webSocketProxyAgent(url) });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function tryParseControlMessage(raw: unknown): ControlMessage | null {
  try {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else {
      text = String(raw);
    }
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) return null;
    if (parsed.type === "ping") return { type: "ping" };
    if (parsed.type === "pong") return { type: "pong" };
    if (parsed.type === "sync" && Array.isArray(parsed.connectionIds)) {
      const connectionIds = parsed.connectionIds.filter(
        (id: unknown) => typeof id === "string" && id.trim().length > 0,
      );
      return { type: "sync", connectionIds };
    }
    if (
      parsed.type === "connected" &&
      typeof parsed.connectionId === "string" &&
      parsed.connectionId.trim()
    ) {
      return { type: "connected", connectionId: parsed.connectionId.trim() };
    }
    if (
      parsed.type === "disconnected" &&
      typeof parsed.connectionId === "string" &&
      parsed.connectionId.trim()
    ) {
      return { type: "disconnected", connectionId: parsed.connectionId.trim() };
    }
    return null;
  } catch {
    return null;
  }
}

export function startRelayTransport({
  logger,
  attachSocket,
  relayEndpoint,
  relayUseTls,
  serverId,
  createWebSocket = createDefaultRelayWebSocket,
}: RelayTransportOptions): RelayTransportController {
  const relayLogger = logger.child({ module: "relay-transport" });

  let stopped = false;
  let controlWs: RelayWebSocketLike | null = null;
  let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  const dataSockets = new Map<string, RelayWebSocketLike>(); // connectionId -> ws
  const connectingDataSockets = new Set<string>();
  const dataRetryTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; nextAttempt: number }
  >();
  const activeClientConnections = new Set<string>();
  const exhaustedClientConnections = new Set<string>();
  let controlKeepaliveInterval: ReturnType<typeof setInterval> | null = null;
  let controlReadyTimeout: ReturnType<typeof setTimeout> | null = null;
  let controlLastSeenAt = 0;
  let controlConnectionSeq = 0;

  const markConnectionExhausted = (connectionId: string): void => {
    exhaustedClientConnections.delete(connectionId);
    exhaustedClientConnections.add(connectionId);
    if (exhaustedClientConnections.size > MAX_EXHAUSTED_CLIENT_CONNECTIONS) {
      const oldest = exhaustedClientConnections.values().next().value;
      if (oldest !== undefined) exhaustedClientConnections.delete(oldest);
    }
  };

  const clearDataRetry = (connectionId: string): void => {
    const pending = dataRetryTimers.get(connectionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    dataRetryTimers.delete(connectionId);
  };

  const closeDataSocket = (connectionId: string): void => {
    connectingDataSockets.delete(connectionId);
    const existing = dataSockets.get(connectionId);
    if (!existing) return;
    dataSockets.delete(connectionId);
    try {
      existing.close(1001, "Client disconnected");
    } catch {
      // ignore
    }
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }
    if (controlKeepaliveInterval) {
      clearInterval(controlKeepaliveInterval);
      controlKeepaliveInterval = null;
    }
    if (controlReadyTimeout) {
      clearTimeout(controlReadyTimeout);
      controlReadyTimeout = null;
    }
    for (const pending of dataRetryTimers.values()) {
      clearTimeout(pending.timer);
    }
    dataRetryTimers.clear();
    connectingDataSockets.clear();
    activeClientConnections.clear();
    exhaustedClientConnections.clear();
    if (controlWs) {
      try {
        controlWs.close();
      } catch {
        // ignore
      }
      controlWs = null;
    }
    for (const ws of dataSockets.values()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    dataSockets.clear();
  };

  const connectControl = (): void => {
    if (stopped) return;

    const connectionId = ++controlConnectionSeq;
    const url = buildRelayWebSocketUrl({
      endpoint: relayEndpoint,
      useTls: relayUseTls,
      serverId,
      role: "server",
    });
    const socket = createWebSocket(url);
    controlWs = socket;
    let controlConnected = false;

    const markControlReady = () => {
      if (controlWs !== socket) return;
      if (controlConnected) return;
      controlConnected = true;
      reconnectAttempt = 0;
      if (controlReadyTimeout) {
        clearTimeout(controlReadyTimeout);
        controlReadyTimeout = null;
      }
      relayLogger.info({ connectionId }, "relay_control_connected");
    };

    socket.on("open", () => {
      if (controlWs !== socket) return;

      controlLastSeenAt = Date.now();
      if (controlKeepaliveInterval) {
        clearInterval(controlKeepaliveInterval);
        controlKeepaliveInterval = null;
      }
      if (controlReadyTimeout) {
        clearTimeout(controlReadyTimeout);
        controlReadyTimeout = null;
      }
      controlReadyTimeout = setTimeout(() => {
        if (stopped) return;
        if (controlWs !== socket) return;
        if (controlConnected) return;
        relayLogger.warn(
          { url, connectionId, waitedMs: CONTROL_READY_TIMEOUT_MS },
          "relay_control_ready_timeout_terminating",
        );
        try {
          socket.terminate();
        } catch {
          // ignore
        }
      }, CONTROL_READY_TIMEOUT_MS);
      controlKeepaliveInterval = setInterval(() => {
        if (stopped) return;
        if (controlWs !== socket) return;
        if (socket.readyState !== WebSocket.OPEN) return;

        const now = Date.now();
        const staleForMs = now - controlLastSeenAt;
        // If the control socket is half-open or silently dropped, ws may never emit "close".
        // Use a WebSocket protocol ping to detect staleness and force a reconnect.
        // Cloudflare's runtime auto-responds to protocol pings at the edge without waking the
        // hibernated relay Durable Object, so this keepalive does not incur DO CPU billing.
        if (staleForMs > CONTROL_STALE_TIMEOUT_MS) {
          relayLogger.warn(
            { url, staleForMs, connectionId, staleTimeoutMs: CONTROL_STALE_TIMEOUT_MS },
            "relay_control_stale_terminating",
          );
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          return;
        }

        try {
          socket.ping();
        } catch (error) {
          relayLogger.warn({ err: error, connectionId }, "relay_control_ping_send_failed");
          try {
            socket.terminate();
          } catch {
            // ignore
          }
        }
      }, CONTROL_PING_INTERVAL_MS);
      try {
        socket.ping();
      } catch (error) {
        relayLogger.warn({ err: error, connectionId }, "relay_control_ping_send_failed");
        try {
          socket.terminate();
        } catch {
          // ignore
        }
      }
      relayLogger.debug({ connectionId }, "relay_control_open_waiting_for_ready");
    });

    socket.on("close", (code, reason) => {
      if (controlWs !== socket) return;
      relayLogger.warn(
        { code, reason: reason?.toString?.(), url, connectionId },
        "relay_control_disconnected",
      );
      controlWs = null;
      if (controlKeepaliveInterval) {
        clearInterval(controlKeepaliveInterval);
        controlKeepaliveInterval = null;
      }
      if (controlReadyTimeout) {
        clearTimeout(controlReadyTimeout);
        controlReadyTimeout = null;
      }
      scheduleReconnect();
    });

    socket.on("error", (err) => {
      if (controlWs !== socket) return;
      relayLogger.warn({ err, connectionId }, "relay_error");
      // close event will schedule reconnect
    });

    socket.on("pong", () => {
      if (controlWs !== socket) return;
      controlLastSeenAt = Date.now();
      relayLogger.debug({ connectionId }, "relay_control_pong_received");
    });

    socket.on("message", (data) => {
      if (controlWs !== socket) return;
      controlLastSeenAt = Date.now();
      const msg = tryParseControlMessage(data);
      if (msg) {
        markControlReady();
      }
      if (!msg) return;
      if (msg.type === "ping") {
        try {
          socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        } catch {
          // ignore
        }
        return;
      }
      if (msg.type === "pong") return;
      if (msg.type === "sync") {
        const syncIds = new Set(msg.connectionIds);
        for (const existingId of activeClientConnections) {
          if (syncIds.has(existingId)) continue;
          activeClientConnections.delete(existingId);
          clearDataRetry(existingId);
          if (connectingDataSockets.has(existingId)) {
            closeDataSocket(existingId);
          }
        }
        for (const exhaustedId of exhaustedClientConnections) {
          if (!syncIds.has(exhaustedId)) {
            exhaustedClientConnections.delete(exhaustedId);
          }
        }
        for (const clientConnectionId of msg.connectionIds) {
          if (exhaustedClientConnections.has(clientConnectionId)) continue;
          activeClientConnections.add(clientConnectionId);
          ensureClientDataSocket(clientConnectionId, { immediateIfRetrying: true });
        }
        return;
      }
      if (msg.type === "connected") {
        if (exhaustedClientConnections.has(msg.connectionId)) return;
        activeClientConnections.add(msg.connectionId);
        ensureClientDataSocket(msg.connectionId);
        return;
      }
      if (msg.type === "disconnected") {
        activeClientConnections.delete(msg.connectionId);
        exhaustedClientConnections.delete(msg.connectionId);
        clearDataRetry(msg.connectionId);
        closeDataSocket(msg.connectionId);
      }
    });
  };

  const scheduleReconnect = (): void => {
    if (stopped) return;
    if (reconnectTimeout) return;

    reconnectAttempt += 1;
    const delayMs = computeControlReconnectDelayMs(reconnectAttempt);
    reconnectTimeout = setTimeout(() => {
      reconnectTimeout = null;
      connectControl();
    }, delayMs);
  };

  const openClientDataSocket = (connectionId: string, attempt: number): void => {
    if (stopped) return;
    if (!connectionId) return;
    if (!activeClientConnections.has(connectionId)) return;
    if (dataSockets.has(connectionId)) return;

    clearDataRetry(connectionId);

    const url = buildRelayWebSocketUrl({
      endpoint: relayEndpoint,
      useTls: relayUseTls,
      serverId,
      role: "server",
      connectionId,
    });
    const socket = createWebSocket(url);
    dataSockets.set(connectionId, socket);
    connectingDataSockets.add(connectionId);

    let attached = false;
    const openTimeout = setTimeout(() => {
      if (stopped) return;
      if (socket.readyState === WebSocket.OPEN) return;
      relayLogger.warn({ connectionId, attempt }, "relay_data_open_timeout_terminating");
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }, 15_000);

    socket.on("open", () => {
      clearTimeout(openTimeout);
      if (
        stopped ||
        dataSockets.get(connectionId) !== socket ||
        !activeClientConnections.has(connectionId)
      ) {
        if (dataSockets.get(connectionId) === socket) {
          dataSockets.delete(connectionId);
          connectingDataSockets.delete(connectionId);
        }
        try {
          socket.close(1001, "Client disconnected");
        } catch {
          // ignore
        }
        return;
      }
      connectingDataSockets.delete(connectionId);
      relayLogger.info({ connectionId }, "relay_data_connected");
      if (attached) return;
      attached = true;
      const externalMetadata: ExternalSocketMetadata = {
        transport: "relay",
        externalSessionKey: `session:${connectionId}`,
        relayConnectionId: connectionId,
      };
      void attachSocket(socket, externalMetadata);
    });

    socket.on("close", (code, reason) => {
      clearTimeout(openTimeout);
      relayLogger.warn(
        { code, reason: reason?.toString?.(), url, connectionId },
        "relay_data_disconnected",
      );
      const isCurrent = dataSockets.get(connectionId) === socket;
      if (isCurrent) {
        dataSockets.delete(connectionId);
        connectingDataSockets.delete(connectionId);
      }
      if (!isCurrent || stopped) return;
      if (attached) {
        activeClientConnections.delete(connectionId);
        return;
      }
      if (!activeClientConnections.has(connectionId)) return;

      if (!isTransientPreOpenCloseCode(code)) {
        activeClientConnections.delete(connectionId);
        return;
      }

      const retryDelayMs = DATA_OPEN_RETRY_DELAYS_MS[attempt];
      if (retryDelayMs === undefined) {
        activeClientConnections.delete(connectionId);
        markConnectionExhausted(connectionId);
        relayLogger.warn(
          { connectionId, attempts: attempt + 1 },
          "relay_data_open_retries_exhausted",
        );
        return;
      }

      const nextAttempt = attempt + 1;
      relayLogger.info(
        { connectionId, attempt: nextAttempt, delayMs: retryDelayMs, code },
        "relay_data_open_retry_scheduled",
      );
      const timer = setTimeout(() => {
        if (dataRetryTimers.get(connectionId)?.timer === timer) {
          dataRetryTimers.delete(connectionId);
        }
        openClientDataSocket(connectionId, nextAttempt);
      }, retryDelayMs);
      dataRetryTimers.set(connectionId, { timer, nextAttempt });
    });

    socket.on("error", (err) => {
      relayLogger.warn({ err, connectionId }, "relay_data_error");
    });
  };

  const ensureClientDataSocket = (
    connectionId: string,
    options?: { immediateIfRetrying?: boolean },
  ): void => {
    if (stopped) return;
    if (!connectionId) return;
    if (dataSockets.has(connectionId)) return;
    const pendingRetry = dataRetryTimers.get(connectionId);
    if (pendingRetry) {
      if (!options?.immediateIfRetrying) return;
      clearDataRetry(connectionId);
      openClientDataSocket(connectionId, pendingRetry.nextAttempt);
      return;
    }
    openClientDataSocket(connectionId, 0);
  };

  connectControl();

  return { stop };
}
