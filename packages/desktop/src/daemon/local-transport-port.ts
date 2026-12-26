import type { RawData } from "ws";

export const LOCAL_TRANSPORT_REQUEST_PORT_IPC_CHANNEL = "paseo:local-transport:request-port";
export const LOCAL_TRANSPORT_PORT_IPC_CHANNEL = "paseo:local-transport:port";
export const LOCAL_TRANSPORT_PORT_WINDOW_MESSAGE_TYPE = "paseo:local-transport:port";

export const LOCAL_TRANSPORT_SOFT_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const LOCAL_TRANSPORT_HARD_BACKPRESSURE_BYTES = 64 * 1024 * 1024;
export const LOCAL_TRANSPORT_INBOUND_STALL_TIMEOUT_MS = 30_000;

export const LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON =
  "Local transport inbound backpressure limit exceeded";
export const LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON =
  "Local transport outbound backpressure limit exceeded";

const DEFAULT_PORT_ID = "primary";

export type LocalTransportWindowDetachReason = "window_closed" | "window_reloaded";

export type LocalTransportPortServerMessage =
  | { readonly kind: "open"; readonly sessionId: string }
  | { readonly kind: "message"; readonly sessionId: string; readonly text: string }
  | { readonly kind: "message"; readonly sessionId: string; readonly binary: ArrayBuffer }
  | {
      readonly kind: "close";
      readonly sessionId: string;
      readonly code: number;
      readonly reason: string;
    }
  | { readonly kind: "error"; readonly sessionId: string; readonly error: string };

export type LocalTransportPortClientMessage<TTarget = unknown> =
  | { readonly kind: "open"; readonly sessionId: string; readonly target: TTarget }
  | { readonly kind: "send"; readonly sessionId: string; readonly text: string }
  | {
      readonly kind: "send";
      readonly sessionId: string;
      readonly binary: ArrayBuffer | Uint8Array;
    }
  | { readonly kind: "close"; readonly sessionId: string }
  | { readonly kind: "ack"; readonly sessionId: string; readonly bytes: number };

export interface LocalTransportPort {
  onMessage(listener: (message: unknown) => void): void;
  onClose(listener: () => void): void;
  send(message: LocalTransportPortServerMessage): void;
  start(): void;
  close(): void;
}

export interface AttachWindowPortInput {
  readonly windowId: number;
  readonly portId?: string;
  readonly port: LocalTransportPort;
}

export interface LocalTransportSendInput {
  readonly sessionId: string;
  readonly text?: string;
  readonly binary?: Uint8Array | ArrayBuffer;
  readonly binaryBase64?: string;
}

export interface LocalTransportStats {
  readonly physicalLocalConnections: number;
  readonly activeSessions: number;
  readonly attachedPorts: number;
}

export interface BackpressureSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  pause?(): void;
  resume?(): void;
  send(data: string | Buffer | Uint8Array, callback: (error?: Error) => void): void;
  close(code?: number, data?: string | Buffer): void;
  terminate(): void;
}

export interface LocalTransportEventLike {
  sessionId: string;
  kind: "open" | "message" | "close" | "error";
  text?: string | null;
  binary?: ArrayBuffer | null;
  code?: number | null;
  reason?: string | null;
  error?: string | null;
}

interface WindowPortBinding {
  readonly key: string;
  readonly windowId: number;
  readonly portId: string;
  readonly port: LocalTransportPort;
  readonly sessionIds: Set<string>;
  closed: boolean;
}

export interface SessionBackpressureController {
  handleInboundMessage(ws: BackpressureSocketLike, data: RawData, isBinary: boolean): void;
  acknowledgeInbound(ws: BackpressureSocketLike | null, bytes: number): void;
  sendOutbound(ws: BackpressureSocketLike, payload: string | Uint8Array): Promise<void>;
  close(reason?: string): void;
}

export interface CreatePortBridgeOptions<TTarget> {
  readonly softLimitBytes?: number;
  readonly hardLimitBytes?: number;
  readonly inboundStallTimeoutMs?: number;
  readonly scheduleTimeout: (callback: () => void, delayMs: number) => () => void;
  readonly fallbackEmitEvent?: (payload: LocalTransportEventLike) => void;
  readonly parseOpenInput: (raw: unknown) => { sessionId: string; target: TTarget };
  readonly onOpen: (rawInput: unknown) => void;
  readonly onSend: (input: LocalTransportSendInput) => Promise<void>;
  readonly onClose: (sessionId: string) => void;
  readonly getSessionSocket: (sessionId: string) => BackpressureSocketLike | null;
  readonly hasActiveSession: (sessionId: string) => boolean;
}

export interface LocalTransportPortBridge {
  attachWindowPort(input: AttachWindowPortInput): void;
  detachWindow(windowId: number, reason?: LocalTransportWindowDetachReason): void;
  registerSession(sessionId: string): void;
  handleInboundMessage(
    sessionId: string,
    ws: BackpressureSocketLike,
    data: RawData,
    isBinary: boolean,
  ): void;
  acknowledgeBytes(sessionId: string, bytes: number): void;
  sendOutbound(
    sessionId: string,
    ws: BackpressureSocketLike,
    payload: string | Uint8Array,
  ): Promise<void>;
  deliverEvent(payload: LocalTransportEventLike): void;
  closeSessionSocket(sessionId: string, ws: BackpressureSocketLike | null): void;
  closeAllPorts(): void;
  getAttachedPortCount(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSessionId(value: unknown): string {
  const sessionId = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error("Desktop transport session ID is invalid.");
  }
  return sessionId;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(data);
}

export function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

export function toTightArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function normalizeSendPayload(input: LocalTransportSendInput): string | Uint8Array {
  if (typeof input.text === "string") {
    return input.text;
  }
  if (input.binary instanceof Uint8Array) {
    return input.binary;
  }
  if (input.binary instanceof ArrayBuffer) {
    return new Uint8Array(input.binary);
  }
  if (typeof input.binaryBase64 === "string") {
    return Buffer.from(input.binaryBase64, "base64");
  }
  throw new Error("Local transport send requires text or binary payload.");
}

function toServerPortMessage(
  payload: LocalTransportEventLike,
): LocalTransportPortServerMessage | null {
  switch (payload.kind) {
    case "open":
      return { kind: "open", sessionId: payload.sessionId };
    case "message":
      if (typeof payload.text === "string") {
        return { kind: "message", sessionId: payload.sessionId, text: payload.text };
      }
      if (payload.binary instanceof ArrayBuffer) {
        return { kind: "message", sessionId: payload.sessionId, binary: payload.binary };
      }
      return null;
    case "close":
      return {
        kind: "close",
        sessionId: payload.sessionId,
        code: typeof payload.code === "number" ? payload.code : 1000,
        reason: typeof payload.reason === "string" ? payload.reason : "",
      };
    case "error":
      return {
        kind: "error",
        sessionId: payload.sessionId,
        error: typeof payload.error === "string" ? payload.error : "Local daemon transport error",
      };
  }
}

export function createSessionBackpressureController(options: {
  readonly sessionId: string;
  readonly softLimitBytes: number;
  readonly hardLimitBytes: number;
  readonly inboundStallTimeoutMs: number;
  readonly scheduleTimeout: (callback: () => void, delayMs: number) => () => void;
  readonly deliver: (payload: LocalTransportEventLike) => void;
  readonly closeForBackpressure: (code: number, reason: string) => void;
}): SessionBackpressureController {
  let inboundUnackedBytes = 0;
  let inboundPaused = false;
  let inFlightSendBytes = 0;
  let closing = false;
  let closed = false;
  let cancelStallTimer: () => void = () => undefined;
  const pendingSendCleanups = new Set<(reason: string) => void>();

  function clearStallTimer(): void {
    try {
      cancelStallTimer();
    } catch {
      // Ignore timer adapter cleanup failures.
    }
    cancelStallTimer = () => undefined;
  }

  function triggerHardLimit(reason: string): void {
    if (closing || closed) {
      return;
    }
    closing = true;
    clearStallTimer();
    options.closeForBackpressure(1008, reason);
  }

  function startStallTimer(): void {
    clearStallTimer();
    cancelStallTimer = options.scheduleTimeout(() => {
      if (closed || closing || !inboundPaused || inboundUnackedBytes < options.softLimitBytes) {
        return;
      }
      triggerHardLimit(LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON);
    }, options.inboundStallTimeoutMs);
  }

  return {
    handleInboundMessage(ws, data, isBinary) {
      if (closed || closing) {
        return;
      }

      let msgBytes: number;
      let eventPayload: LocalTransportEventLike;
      if (isBinary) {
        const bytes = rawDataToUint8Array(data);
        msgBytes = bytes.byteLength;
        eventPayload = {
          sessionId: options.sessionId,
          kind: "message",
          binary: toTightArrayBuffer(bytes),
        };
      } else {
        const text = rawDataToUtf8(data);
        msgBytes = Buffer.byteLength(text, "utf8");
        eventPayload = {
          sessionId: options.sessionId,
          kind: "message",
          text,
        };
      }

      if (inboundUnackedBytes + msgBytes > options.hardLimitBytes) {
        triggerHardLimit(LOCAL_TRANSPORT_INBOUND_BACKPRESSURE_REASON);
        return;
      }

      inboundUnackedBytes += msgBytes;
      options.deliver(eventPayload);

      if (!inboundPaused && inboundUnackedBytes >= options.softLimitBytes) {
        inboundPaused = true;
        ws.pause?.();
        startStallTimer();
      }
    },

    acknowledgeInbound(ws, bytes) {
      if (closed || closing || !Number.isInteger(bytes) || bytes <= 0) {
        return;
      }
      inboundUnackedBytes = Math.max(0, inboundUnackedBytes - bytes);
      if (inboundPaused && inboundUnackedBytes < options.softLimitBytes) {
        inboundPaused = false;
        clearStallTimer();
        ws?.resume?.();
      }
    },

    sendOutbound(ws, payload) {
      if (closed || closing) {
        return Promise.reject(new Error("Local transport session is closed."));
      }

      const msgBytes =
        typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
      const wsBuffered = typeof ws.bufferedAmount === "number" ? ws.bufferedAmount : 0;
      const outboundPendingBytes = inFlightSendBytes + wsBuffered;

      if (outboundPendingBytes + msgBytes > options.hardLimitBytes) {
        triggerHardLimit(LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON);
        return Promise.reject(new Error(LOCAL_TRANSPORT_OUTBOUND_BACKPRESSURE_REASON));
      }

      inFlightSendBytes += msgBytes;
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          pendingSendCleanups.delete(abortOnClose);
          inFlightSendBytes = Math.max(0, inFlightSendBytes - msgBytes);
          if (error) {
            reject(error);
            return;
          }
          resolve();
        };
        const abortOnClose = (reason: string) => {
          finish(new Error(reason));
        };
        pendingSendCleanups.add(abortOnClose);

        try {
          ws.send(payload, (error) => {
            finish(error ? new Error(`Local transport write failed: ${error.message}`) : undefined);
          });
        } catch (error) {
          finish(new Error(`Local transport write failed: ${getErrorMessage(error)}`));
        }
      });
    },

    close(reason = "Local transport session is closed.") {
      if (closed) {
        return;
      }
      closed = true;
      closing = true;
      clearStallTimer();
      for (const abort of Array.from(pendingSendCleanups)) {
        abort(reason);
      }
      pendingSendCleanups.clear();
    },
  };
}

export function createLocalTransportPortBridge<TTarget>(
  options: CreatePortBridgeOptions<TTarget>,
): LocalTransportPortBridge {
  const softLimitBytes = options.softLimitBytes ?? LOCAL_TRANSPORT_SOFT_BACKPRESSURE_BYTES;
  const hardLimitBytes = options.hardLimitBytes ?? LOCAL_TRANSPORT_HARD_BACKPRESSURE_BYTES;
  const inboundStallTimeoutMs =
    options.inboundStallTimeoutMs ?? LOCAL_TRANSPORT_INBOUND_STALL_TIMEOUT_MS;

  const windowPorts = new Map<string, WindowPortBinding>();
  const sessionOwners = new Map<string, WindowPortBinding>();
  const backpressureBySession = new Map<string, SessionBackpressureController>();
  const pendingCloseOptions = new Map<string, { code?: number; reason?: string }>();
  let currentOpeningOwner: WindowPortBinding | null = null;

  function parsePortClientMessage(raw: unknown): LocalTransportPortClientMessage<TTarget> | null {
    if (!isRecord(raw) || typeof raw.kind !== "string") {
      return null;
    }
    if (raw.kind === "open") {
      const { sessionId, target } = options.parseOpenInput(raw);
      return { kind: "open", sessionId, target };
    }
    if (raw.kind === "close") {
      return { kind: "close", sessionId: parseSessionId(raw.sessionId) };
    }
    if (raw.kind === "ack") {
      const sessionId = parseSessionId(raw.sessionId);
      const bytes = raw.bytes;
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0) {
        return null;
      }
      return { kind: "ack", sessionId, bytes };
    }
    if (raw.kind === "send") {
      const sessionId = parseSessionId(raw.sessionId);
      if (typeof raw.text === "string") {
        return { kind: "send", sessionId, text: raw.text };
      }
      if (raw.binary instanceof ArrayBuffer || raw.binary instanceof Uint8Array) {
        return { kind: "send", sessionId, binary: raw.binary };
      }
      return null;
    }
    return null;
  }

  function deliverToOwner(
    owner: WindowPortBinding | undefined,
    payload: LocalTransportEventLike,
  ): void {
    if (owner) {
      if (!owner.closed) {
        const message = toServerPortMessage(payload);
        if (message) {
          try {
            owner.port.send(message);
          } catch {
            // Renderer port may close concurrently while delivering an event.
          }
        }
      }
      return;
    }
    if (!options.fallbackEmitEvent) {
      return;
    }
    try {
      options.fallbackEmitEvent(payload);
    } catch {
      // Best-effort delivery when no window port is attached.
    }
  }

  function deliverEvent(payload: LocalTransportEventLike): void {
    const owner = sessionOwners.get(payload.sessionId);
    deliverToOwner(owner, payload);
    if (payload.kind === "close" || !options.hasActiveSession(payload.sessionId)) {
      if (owner) {
        owner.sessionIds.delete(payload.sessionId);
        sessionOwners.delete(payload.sessionId);
      }
    }
  }

  function detachBinding(binding: WindowPortBinding): void {
    if (binding.closed) {
      return;
    }
    binding.closed = true;
    if (windowPorts.get(binding.key) === binding) {
      windowPorts.delete(binding.key);
    }
    const ownedSessionIds = Array.from(binding.sessionIds);
    binding.sessionIds.clear();
    for (const sessionId of ownedSessionIds) {
      if (sessionOwners.get(sessionId) === binding) {
        sessionOwners.delete(sessionId);
      }
      options.onClose(sessionId);
    }
    try {
      binding.port.close();
    } catch {
      // Best-effort port cleanup.
    }
  }

  function registerSession(sessionId: string): void {
    if (currentOpeningOwner && !currentOpeningOwner.closed) {
      sessionOwners.set(sessionId, currentOpeningOwner);
      currentOpeningOwner.sessionIds.add(sessionId);
    }
    const controller = createSessionBackpressureController({
      sessionId,
      softLimitBytes,
      hardLimitBytes,
      inboundStallTimeoutMs,
      scheduleTimeout: options.scheduleTimeout,
      deliver: deliverEvent,
      closeForBackpressure: (code, reason) => {
        const owner = sessionOwners.get(sessionId);
        pendingCloseOptions.set(sessionId, { code, reason });
        options.onClose(sessionId);
        deliverToOwner(owner, { sessionId, kind: "close", code, reason });
        if (owner) {
          owner.sessionIds.delete(sessionId);
          sessionOwners.delete(sessionId);
        }
      },
    });
    backpressureBySession.set(sessionId, controller);
  }

  return {
    attachWindowPort(input) {
      const portId = input.portId?.trim() || DEFAULT_PORT_ID;
      const key = `${input.windowId}:${portId}`;
      const existing = windowPorts.get(key);
      if (existing) {
        detachBinding(existing);
      }

      const binding: WindowPortBinding = {
        key,
        windowId: input.windowId,
        portId,
        port: input.port,
        sessionIds: new Set(),
        closed: false,
      };
      windowPorts.set(key, binding);

      binding.port.onMessage((raw) => {
        if (binding.closed) {
          return;
        }
        let message: LocalTransportPortClientMessage<TTarget> | null;
        try {
          message = parsePortClientMessage(raw);
        } catch (error) {
          const sessionId = isRecord(raw) && typeof raw.sessionId === "string" ? raw.sessionId : "";
          if (sessionId) {
            try {
              binding.port.send({ kind: "error", sessionId, error: getErrorMessage(error) });
            } catch {
              // Port may already be closed.
            }
          }
          return;
        }
        if (!message) {
          return;
        }
        switch (message.kind) {
          case "open": {
            const prevOwner = currentOpeningOwner;
            currentOpeningOwner = binding;
            try {
              options.onOpen({ sessionId: message.sessionId, target: message.target });
            } catch (error) {
              try {
                binding.port.send({
                  kind: "error",
                  sessionId: message.sessionId,
                  error: getErrorMessage(error),
                });
              } catch {
                // Port may already be closed.
              }
            } finally {
              currentOpeningOwner = prevOwner;
            }
            return;
          }
          case "send":
            void options
              .onSend(
                "text" in message
                  ? { sessionId: message.sessionId, text: message.text }
                  : { sessionId: message.sessionId, binary: message.binary },
              )
              .catch(() => undefined);
            return;
          case "ack":
            backpressureBySession
              .get(message.sessionId)
              ?.acknowledgeInbound(options.getSessionSocket(message.sessionId), message.bytes);
            return;
          case "close":
            options.onClose(message.sessionId);
            return;
        }
      });

      binding.port.onClose(() => {
        detachBinding(binding);
      });

      binding.port.start();
    },

    detachWindow(windowId) {
      const matching = Array.from(windowPorts.values()).filter(
        (binding) => binding.windowId === windowId,
      );
      for (const binding of matching) {
        detachBinding(binding);
      }
    },

    registerSession,

    handleInboundMessage(sessionId, ws, data, isBinary) {
      backpressureBySession.get(sessionId)?.handleInboundMessage(ws, data, isBinary);
    },

    acknowledgeBytes(sessionId, bytes) {
      backpressureBySession
        .get(sessionId)
        ?.acknowledgeInbound(options.getSessionSocket(sessionId), bytes);
    },

    sendOutbound(sessionId, ws, payload) {
      const controller = backpressureBySession.get(sessionId);
      if (!controller) {
        return Promise.reject(new Error("Local transport session is closed."));
      }
      return controller.sendOutbound(ws, payload);
    },

    deliverEvent,

    closeSessionSocket(sessionId, ws) {
      const closeOptions = pendingCloseOptions.get(sessionId);
      pendingCloseOptions.delete(sessionId);
      const controller = backpressureBySession.get(sessionId);
      backpressureBySession.delete(sessionId);
      controller?.close(closeOptions?.reason);
      if (ws) {
        try {
          if (ws.readyState === 0) {
            ws.terminate();
          } else if (ws.readyState === 1) {
            ws.close(closeOptions?.code, closeOptions?.reason);
          }
        } catch {
          // Closing is best-effort; the endpoint still owns the underlying transport.
        }
      }
    },

    closeAllPorts() {
      for (const binding of Array.from(windowPorts.values())) {
        detachBinding(binding);
      }
      for (const controller of backpressureBySession.values()) {
        controller.close();
      }
      backpressureBySession.clear();
      pendingCloseOptions.clear();
      sessionOwners.clear();
    },

    getAttachedPortCount() {
      return windowPorts.size;
    },
  };
}
