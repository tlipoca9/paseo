import { validatePort, validateSshHost } from "@getpaseo/protocol/ssh-transport";
import {
  createLocalTransportPortBridge,
  normalizeSendPayload,
  type AttachWindowPortInput,
  type LocalTransportSendInput,
  type LocalTransportStats,
  type LocalTransportWindowDetachReason,
} from "./local-transport-port.js";
export * from "./local-transport-port.js";
import { WebSocket, type RawData } from "ws";
import {
  buildSshProxyArgs,
  buildSshSpawnEnv,
  createSshProxy,
  resolveSshFailureDetail,
} from "./ssh-proxy.js";

export interface LocalTransportTarget {
  transportType: "socket" | "pipe";
  transportPath: string;
}

export interface SshTransportTarget {
  transportType: "ssh";
  host: string;
  sshPort?: number;
  daemonPort?: number;
}

export type TransportTarget = LocalTransportTarget | SshTransportTarget;

export interface TransportEventPayload {
  sessionId: string;
  kind: "open" | "message" | "close" | "error";
  text?: string | null;
  binary?: ArrayBuffer | null;
  code?: number | null;
  reason?: string | null;
  error?: string | null;
}

interface Session {
  id: string;
  target: TransportTarget;
  ws: TransportWebSocket | null;
  state: "opening" | "open" | "closed";
  closeTarget: (() => void) | null;
  cancelSetupDeadline: () => void;
}

interface OpenTransportSessionInput {
  sessionId: string;
  target: TransportTarget;
}

export interface TransportEndpoint {
  url: string;
  close: () => void;
  failureDetail: () => string | null;
}

export interface TransportWebSocket {
  readonly readyState: number;
  once(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): void;
  on(event: "close", listener: (code: number, reason?: Buffer | string) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  readonly bufferedAmount?: number;
  send(data: string | Buffer | Uint8Array, callback: (error?: Error) => void): void;
  pause?(): void;
  resume?(): void;
  close(code?: number, data?: string | Buffer): void;
  terminate(): void;
}

export interface LocalTransportManagerDependencies {
  resolveEndpoint(target: TransportTarget): Promise<TransportEndpoint>;
  createWebSocket(url: string): TransportWebSocket;
  scheduleTimeout(callback: () => void, delayMs: number): () => void;
  emitEvent?(payload: TransportEventPayload): void;
  softLimitBytes?: number;
  hardLimitBytes?: number;
  inboundStallTimeoutMs?: number;
}

export interface LocalTransportManager {
  open(rawInput: unknown): void;
  attachWindowPort(input: AttachWindowPortInput): void;
  detachWindow(windowId: number, reason?: LocalTransportWindowDetachReason): void;
  acknowledgeBytes(sessionId: string, bytes: number): void;
  getStats(): LocalTransportStats;
  send(input: LocalTransportSendInput): Promise<void>;
  close(sessionId: string): void;
  closeAll(): void;
}

const WS_ENDPOINT_PATH = "/ws";
export const LOCAL_TRANSPORT_SETUP_TIMEOUT_MS = 30_000;

/**
 * Build a WebSocket URL that connects through a Unix domain socket or Windows
 * named pipe.  The `ws` library supports these via the `ws+unix://` scheme:
 *
 *   ws+unix:///path/to/socket:/ws
 *   ws+unix://./pipe/paseo:/ws        (Windows named pipe)
 *
 * The part before `:` is the IPC path, the part after is the HTTP request
 * path used during the WebSocket upgrade handshake.
 */
function buildLocalWebSocketUrl(target: LocalTransportTarget): string {
  const ipcPath = target.transportPath;
  return `ws+unix://${ipcPath}:${WS_ENDPOINT_PATH}`;
}

function describeTransportTarget(target: TransportTarget): string {
  if (target.transportType === "ssh") {
    return `Remote SSH host ${target.host}`;
  }
  return target.transportType === "pipe" ? "local daemon pipe" : "local daemon socket";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTransportTarget(value: unknown): TransportTarget {
  if (!isRecord(value)) {
    throw new Error("Desktop transport target must be an object.");
  }

  if (value.transportType === "socket" || value.transportType === "pipe") {
    const transportPath = typeof value.transportPath === "string" ? value.transportPath.trim() : "";
    if (!transportPath) {
      throw new Error("Local transport path is required.");
    }
    return { transportType: value.transportType, transportPath };
  }

  if (value.transportType === "ssh") return parseSshTransportTarget(value);
  throw new Error("Unsupported desktop transport type.");
}

function parseSshTransportTarget(value: Record<string, unknown>): SshTransportTarget {
  const host = validateSshHost(typeof value.host === "string" ? value.host : "");
  const sshPort =
    value.sshPort === undefined ? undefined : validatePortValue(value.sshPort, "SSH port");
  const daemonPort =
    value.daemonPort === undefined ? undefined : validatePortValue(value.daemonPort, "Daemon port");
  return {
    transportType: "ssh",
    host,
    ...(sshPort !== undefined ? { sshPort } : {}),
    ...(daemonPort !== undefined ? { daemonPort } : {}),
  };
}

function validatePortValue(value: unknown, label: string): number {
  if (typeof value !== "number") throw new Error(`${label} must be between 1 and 65535.`);
  try {
    return validatePort(value, label);
  } catch {
    throw new Error(`${label} must be between 1 and 65535.`);
  }
}

function parseOpenTransportSessionInput(value: unknown): OpenTransportSessionInput {
  if (!isRecord(value)) {
    throw new Error("Desktop transport open input must be an object.");
  }

  const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error("Desktop transport session ID is invalid.");
  }

  return {
    sessionId,
    target: parseTransportTarget(value.target),
  };
}

export function buildSshArgs(target: SshTransportTarget): string[] {
  return buildSshProxyArgs(target);
}

export { buildSshSpawnEnv, resolveSshFailureDetail };

async function resolveTransportEndpoint(target: TransportTarget): Promise<TransportEndpoint> {
  if (target.transportType === "ssh") {
    return createSshProxy(target);
  }
  return {
    url: buildLocalWebSocketUrl(target),
    close: () => undefined,
    failureDetail: () => null,
  };
}

function decodeTransportMessage(input: LocalTransportSendInput): string | Uint8Array {
  return normalizeSendPayload(input);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createLocalTransportManager(
  deps: LocalTransportManagerDependencies,
): LocalTransportManager {
  const sessions = new Map<string, Session>();

  function isCurrent(session: Session): boolean {
    return sessions.get(session.id) === session && session.state !== "closed";
  }

  const portBridge = createLocalTransportPortBridge<TransportTarget>({
    softLimitBytes: deps.softLimitBytes,
    hardLimitBytes: deps.hardLimitBytes,
    inboundStallTimeoutMs: deps.inboundStallTimeoutMs,
    scheduleTimeout: deps.scheduleTimeout,
    fallbackEmitEvent: deps.emitEvent,
    parseOpenInput: parseOpenTransportSessionInput,
    onOpen: (rawInput) => open(rawInput),
    onSend: (input) => send(input),
    onClose: (sessionId) => close(sessionId),
    getSessionSocket: (sessionId) => sessions.get(sessionId)?.ws ?? null,
    hasActiveSession: (sessionId) => {
      const session = sessions.get(sessionId);
      return session !== undefined && session.state !== "closed";
    },
  });
  const emitEvent = (payload: TransportEventPayload): void => {
    portBridge.deliverEvent(payload);
  };

  function disposeSession(session: Session): void {
    if (session.state === "closed") {
      return;
    }

    session.state = "closed";
    try {
      session.cancelSetupDeadline();
    } catch {
      // Continue releasing the socket and endpoint if a runtime adapter fails.
    }
    session.cancelSetupDeadline = () => undefined;
    if (sessions.get(session.id) === session) {
      sessions.delete(session.id);
    }

    const ws = session.ws;
    session.ws = null;
    portBridge.closeSessionSocket(session.id, ws);

    const closeTarget = session.closeTarget;
    session.closeTarget = null;
    try {
      closeTarget?.();
    } catch {
      // Closing is best-effort and must not prevent the registry from being released.
    }
  }

  function failOpeningSession(session: Session, message: string): void {
    if (!isCurrent(session) || session.state !== "opening") {
      return;
    }
    disposeSession(session);
    emitEvent({ sessionId: session.id, kind: "error", error: message });
  }

  async function connectSession(session: Session): Promise<void> {
    let endpoint: TransportEndpoint;
    try {
      endpoint = await deps.resolveEndpoint(session.target);
    } catch (error) {
      failOpeningSession(
        session,
        `Failed to connect to ${describeTransportTarget(session.target)}: ${getErrorMessage(error)}`,
      );
      return;
    }

    if (!isCurrent(session) || session.state !== "opening") {
      try {
        endpoint.close();
      } catch {
        // The cancelled session no longer owns any other resources to release.
      }
      return;
    }

    let targetClosed = false;
    session.closeTarget = () => {
      if (targetClosed) {
        return;
      }
      targetClosed = true;
      endpoint.close();
    };

    let ws: TransportWebSocket;
    try {
      ws = deps.createWebSocket(endpoint.url);
    } catch (error) {
      failOpeningSession(
        session,
        `Failed to connect to ${describeTransportTarget(session.target)}: ${getErrorMessage(error)}`,
      );
      return;
    }
    session.ws = ws;

    ws.once("open", () => {
      if (!isCurrent(session) || session.state !== "opening") {
        return;
      }
      session.cancelSetupDeadline();
      session.cancelSetupDeadline = () => undefined;
      session.state = "open";
      emitEvent({ sessionId: session.id, kind: "open" });
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isCurrent(session) || session.state !== "open") {
        return;
      }
      portBridge.handleInboundMessage(session.id, ws, data, isBinary);
    });

    ws.on("close", (code: number, reason?: Buffer | string) => {
      if (!isCurrent(session)) {
        return;
      }
      if (session.state === "opening") {
        const failureDetail = endpoint.failureDetail();
        const detail = failureDetail ? `: ${failureDetail}` : "";
        failOpeningSession(
          session,
          `${describeTransportTarget(session.target)} closed before the session became ready${detail}.`,
        );
        return;
      }

      disposeSession(session);
      emitEvent({
        sessionId: session.id,
        kind: "close",
        code,
        reason: reason ? String(reason) : "",
      });
    });

    ws.on("error", (error: Error) => {
      if (!isCurrent(session)) {
        return;
      }
      const failureDetail = endpoint.failureDetail();
      const detail = failureDetail ? `${error.message}: ${failureDetail}` : error.message;
      if (session.state === "opening") {
        failOpeningSession(
          session,
          `Failed to connect to ${describeTransportTarget(session.target)}: ${detail}`,
        );
        return;
      }

      emitEvent({ sessionId: session.id, kind: "error", error: detail });
    });
  }

  function open(rawInput: unknown): void {
    const { sessionId, target } = parseOpenTransportSessionInput(rawInput);
    if (sessions.has(sessionId)) {
      throw new Error(`Local transport session already exists: ${sessionId}`);
    }

    const session: Session = {
      id: sessionId,
      target,
      ws: null,
      state: "opening",
      closeTarget: null,
      cancelSetupDeadline: () => undefined,
    };
    sessions.set(sessionId, session);
    portBridge.registerSession(sessionId);
    session.cancelSetupDeadline = deps.scheduleTimeout(() => {
      failOpeningSession(
        session,
        `Connection to ${describeTransportTarget(target)} timed out during setup.`,
      );
    }, LOCAL_TRANSPORT_SETUP_TIMEOUT_MS);
    void connectSession(session);
  }

  async function send(input: LocalTransportSendInput): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Local transport session not found: ${input.sessionId}`);
    }

    const ws = session.ws;
    if (session.state !== "open" || !ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        session.state === "opening"
          ? "Local transport session is not open yet."
          : "Local transport session is closed.",
      );
    }

    const payload = decodeTransportMessage(input);
    await portBridge.sendOutbound(session.id, ws, payload);
  }

  function close(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session) {
      disposeSession(session);
    }
  }

  function closeAll(): void {
    for (const session of sessions.values()) {
      disposeSession(session);
    }
  }

  return {
    open,
    send,
    close,
    closeAll: () => {
      portBridge.closeAllPorts();
      closeAll();
    },
    attachWindowPort: (input) => portBridge.attachWindowPort(input),
    detachWindow: (windowId, reason) => portBridge.detachWindow(windowId, reason),
    acknowledgeBytes: (sessionId, bytes) => portBridge.acknowledgeBytes(sessionId, bytes),
    getStats: () => ({
      physicalLocalConnections: Array.from(sessions.values()).filter(
        (s) => s.state !== "closed" && s.ws !== null && s.target.transportType !== "ssh",
      ).length,
      activeSessions: sessions.size,
      attachedPorts: portBridge.getAttachedPortCount(),
    }),
  };
}

const localTransportManager = createLocalTransportManager({
  resolveEndpoint: resolveTransportEndpoint,
  createWebSocket: (url) => new WebSocket(url),
  scheduleTimeout: (callback, delayMs) => {
    const timeout = setTimeout(callback, delayMs);
    timeout.unref();
    return () => clearTimeout(timeout);
  },
});

export const attachLocalTransportWindowPort = (input: AttachWindowPortInput): void =>
  localTransportManager.attachWindowPort(input);
export const detachLocalTransportWindow = (
  windowId: number,
  reason: LocalTransportWindowDetachReason = "window_closed",
): void => localTransportManager.detachWindow(windowId, reason);

export function closeAllTransportSessions(): void {
  localTransportManager.closeAll();
}
