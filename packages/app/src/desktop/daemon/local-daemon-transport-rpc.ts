import {
  requestDesktopLocalTransportPort,
  type DesktopDaemonTransportTarget,
  type OpenLocalTransportSessionInput,
} from "./desktop-daemon";

export const LOCAL_TRANSPORT_ACK_THRESHOLD_BYTES = 512 * 1024;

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

export type LocalTransportPortClientMessage =
  | {
      readonly kind: "open";
      readonly sessionId: string;
      readonly target: DesktopDaemonTransportTarget;
    }
  | { readonly kind: "send"; readonly sessionId: string; readonly text: string }
  | { readonly kind: "send"; readonly sessionId: string; readonly binary: ArrayBuffer }
  | { readonly kind: "close"; readonly sessionId: string }
  | { readonly kind: "ack"; readonly sessionId: string; readonly bytes: number };

export interface MessagePortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  start(): void;
  close(): void;
}

export interface LocalDaemonTransportEvent {
  sessionId: string;
  kind: "open" | "message" | "close" | "error";
  text?: string | null;
  binary?: Uint8Array | null;
  code?: number | null;
  reason?: string | null;
  error?: string | null;
}

export type LocalTransportBinaryFrameConsumer = (
  sessionId: string,
  bytes: Uint8Array,
) => boolean | void;

export interface LocalDaemonTransportRpc {
  openSession(input: OpenLocalTransportSessionInput): Promise<void>;
  listenToEvents(handler: (event: LocalDaemonTransportEvent) => void): Promise<() => void>;
  sendMessage(input: {
    sessionId: string;
    text?: string;
    binary?: Uint8Array | ArrayBuffer;
  }): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  acknowledgeBytes?(sessionId: string, bytes: number): void;
  attachBinaryFrameConsumer?(consumer: LocalTransportBinaryFrameConsumer): () => void;
}

export interface CreateMessagePortLocalTransportRpcOptions {
  readonly getPort: () => Promise<MessagePortLike>;
  readonly ackThresholdBytes?: number;
}

const utf8Encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Always allocate a fresh, unaliased `ArrayBuffer` copy before passing it in
 * `MessagePort.postMessage(..., [transfer])`. This prevents detaching caller
 * `Uint8Array` views and avoids Node `Buffer.slice()` storage aliasing.
 */
function toTransferableArrayBuffer(data: Uint8Array | ArrayBuffer): ArrayBuffer {
  const source = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy.buffer;
}

function normalizeInboundBinary(value: unknown): Uint8Array | null {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  return null;
}

function parseServerPortEvent(raw: unknown): LocalDaemonTransportEvent | null {
  if (!isRecord(raw) || typeof raw.sessionId !== "string" || typeof raw.kind !== "string") {
    return null;
  }
  const sessionId = raw.sessionId;
  switch (raw.kind) {
    case "open":
      return { sessionId, kind: "open" };
    case "message": {
      if (typeof raw.text === "string") {
        return { sessionId, kind: "message", text: raw.text };
      }
      const binary = normalizeInboundBinary(raw.binary);
      if (binary !== null) {
        return { sessionId, kind: "message", binary };
      }
      return null;
    }
    case "close":
      return {
        sessionId,
        kind: "close",
        code: typeof raw.code === "number" ? raw.code : null,
        reason: typeof raw.reason === "string" ? raw.reason : null,
      };
    case "error":
      return {
        sessionId,
        kind: "error",
        error: typeof raw.error === "string" ? raw.error : "Local daemon transport error",
      };
    default:
      return null;
  }
}

function measureInboundEventBytes(event: LocalDaemonTransportEvent): number {
  if (event.binary) {
    return event.binary.byteLength;
  }
  if (typeof event.text === "string") {
    return utf8Encoder.encode(event.text).byteLength;
  }
  return 0;
}

export function createMessagePortLocalTransportRpc(
  options: CreateMessagePortLocalTransportRpcOptions,
): LocalDaemonTransportRpc {
  const ackThresholdBytes = options.ackThresholdBytes ?? LOCAL_TRANSPORT_ACK_THRESHOLD_BYTES;

  let activePort: MessagePortLike | null = null;
  let portPromise: Promise<MessagePortLike> | null = null;
  const listeners = new Set<(event: LocalDaemonTransportEvent) => void>();
  const binaryConsumers = new Set<LocalTransportBinaryFrameConsumer>();
  const pendingAckBytes = new Map<string, number>();

  function postAck(port: MessagePortLike, sessionId: string, bytes: number): void {
    const message: LocalTransportPortClientMessage = { kind: "ack", sessionId, bytes };
    port.postMessage(message, []);
  }

  function recordDispatchedBytes(port: MessagePortLike, sessionId: string, bytes: number): void {
    if (bytes <= 0) {
      return;
    }
    const accumulated = (pendingAckBytes.get(sessionId) ?? 0) + bytes;
    if (accumulated >= ackThresholdBytes) {
      pendingAckBytes.delete(sessionId);
      postAck(port, sessionId, accumulated);
      return;
    }
    pendingAckBytes.set(sessionId, accumulated);
  }

  function handlePortMessage(event: MessageEvent<unknown>): void {
    const parsed = parseServerPortEvent(event.data);
    if (!parsed) {
      return;
    }

    if (parsed.kind === "close") {
      pendingAckBytes.delete(parsed.sessionId);
    }

    let consumedByBinaryTap = false;
    if (parsed.kind === "message" && parsed.binary && binaryConsumers.size > 0) {
      for (const consumer of binaryConsumers) {
        if (consumer(parsed.sessionId, parsed.binary) === true) {
          consumedByBinaryTap = true;
        }
      }
    }

    if (!consumedByBinaryTap) {
      for (const listener of listeners) {
        listener(parsed);
      }
    }

    if (parsed.kind === "message" && activePort) {
      recordDispatchedBytes(activePort, parsed.sessionId, measureInboundEventBytes(parsed));
    }
  }

  async function ensurePort(): Promise<MessagePortLike> {
    if (activePort) {
      return activePort;
    }
    if (!portPromise) {
      portPromise = options
        .getPort()
        .then((port) => {
          activePort = port;
          port.addEventListener("message", handlePortMessage);
          port.start();
          return port;
        })
        .catch((error: unknown) => {
          portPromise = null;
          throw error;
        });
    }
    return portPromise;
  }

  return {
    async openSession(input) {
      const port = await ensurePort();
      const message: LocalTransportPortClientMessage = {
        kind: "open",
        sessionId: input.sessionId,
        target: input.target,
      };
      port.postMessage(message, []);
    },

    async listenToEvents(handler) {
      await ensurePort();
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },

    async sendMessage(input) {
      const port = await ensurePort();
      if (typeof input.text === "string") {
        const message: LocalTransportPortClientMessage = {
          kind: "send",
          sessionId: input.sessionId,
          text: input.text,
        };
        port.postMessage(message, []);
        return;
      }
      if (input.binary instanceof Uint8Array || input.binary instanceof ArrayBuffer) {
        const transferable = toTransferableArrayBuffer(input.binary);
        const message: LocalTransportPortClientMessage = {
          kind: "send",
          sessionId: input.sessionId,
          binary: transferable,
        };
        port.postMessage(message, [transferable]);
        return;
      }
      throw new Error("Local transport send requires text or binary payload.");
    },

    async closeSession(sessionId) {
      pendingAckBytes.delete(sessionId);
      if (!activePort) {
        return;
      }
      const message: LocalTransportPortClientMessage = {
        kind: "close",
        sessionId,
      };
      activePort.postMessage(message, []);
    },

    acknowledgeBytes(sessionId, bytes) {
      if (!activePort || !Number.isInteger(bytes) || bytes <= 0) {
        return;
      }
      postAck(activePort, sessionId, bytes);
    },

    attachBinaryFrameConsumer(consumer) {
      binaryConsumers.add(consumer);
      return () => {
        binaryConsumers.delete(consumer);
      };
    },
  };
}

export const defaultLocalDaemonTransportRpc: LocalDaemonTransportRpc =
  createMessagePortLocalTransportRpc({
    getPort: () => requestDesktopLocalTransportPort({ portId: "primary" }),
  });
