import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  MUX_DEFAULT_INITIAL_CREDIT_BYTES,
  MUX_HARD_BACKPRESSURE_BYTES,
  MUX_SOFT_BACKPRESSURE_BYTES,
  MuxChannelFlowControl,
} from "@getpaseo/protocol/binary-frames/mux-flow-control";
import {
  BinaryStreamCodecError,
  BinaryStreamMuxOpcode,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeMuxFrame,
  MuxResetReason,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { validatePort, validateSshHost } from "@getpaseo/protocol/ssh-transport";
import { WebSocket, type RawData } from "ws";
import {
  buildSshProxyArgs,
  buildSshSpawnEnv,
  createSshProxy,
  resolveSshFailureDetail,
} from "./ssh-proxy.js";

export const LOCAL_TRANSPORT_REQUEST_PORT_IPC_CHANNEL = "paseo:local-transport:request-port";
export const LOCAL_TRANSPORT_PORT_IPC_CHANNEL = "paseo:local-transport:port";
export const LOCAL_TRANSPORT_PORT_WINDOW_MESSAGE_TYPE = "paseo:local-transport:port";
export const LOCAL_TRANSPORT_SETUP_TIMEOUT_MS = 30_000;

const WS_ENDPOINT_PATH = "/ws";
const DEFAULT_PORT_ID = "primary";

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
  | { readonly kind: "error"; readonly sessionId: string; readonly error: string }
  | { readonly kind: "credit"; readonly sessionId: string; readonly bytes: number };

export type LocalTransportPortClientMessage =
  | { readonly kind: "open"; readonly sessionId: string; readonly target: TransportTarget }
  | { readonly kind: "send"; readonly sessionId: string; readonly text: string }
  | {
      readonly kind: "send";
      readonly sessionId: string;
      readonly binary: ArrayBuffer | Uint8Array;
    }
  | { readonly kind: "close"; readonly sessionId: string }
  | { readonly kind: "credit"; readonly sessionId: string; readonly bytes: number };

export interface LocalTransportPort {
  onMessage(listener: (message: unknown) => void): void;
  onClose(listener: () => void): void;
  send(message: LocalTransportPortServerMessage): void;
  start(): void;
  close(): void;
}

export interface TransportEventPayload {
  sessionId: string;
  kind: "open" | "message" | "close" | "error";
  text?: string | null;
  binary?: ArrayBuffer | null;
  code?: number | null;
  reason?: string | null;
  error?: string | null;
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
  send(data: string | Buffer | Uint8Array, callback: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
}

export interface LocalTransportManagerDependencies {
  resolveEndpoint(target: TransportTarget): Promise<TransportEndpoint>;
  createWebSocket(url: string): TransportWebSocket;
  scheduleTimeout(callback: () => void, delayMs: number): () => void;
  emitEvent?(payload: TransportEventPayload): void;
  softLimitBytes?: number;
  hardLimitBytes?: number;
}

export interface LocalTransportStats {
  readonly physicalLocalConnections: number;
  readonly activeSessions: number;
  readonly attachedPorts: number;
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
}

export interface LocalTransportManager {
  attachWindowPort(input: AttachWindowPortInput): void;
  detachWindow(windowId: number, reason?: LocalTransportWindowDetachReason): void;
  open(rawInput: unknown): void;
  send(input: LocalTransportSendInput): Promise<void>;
  acknowledgeBytes(sessionId: string, bytes: number): void;
  close(sessionId: string): void;
  closeAll(): void;
  getStats(): LocalTransportStats;
}

interface OpenTransportSessionInput {
  sessionId: string;
  target: TransportTarget;
}

interface WindowPortBinding {
  readonly key: string;
  readonly windowId: number;
  readonly portId: string;
  readonly port: LocalTransportPort;
  readonly sessionIds: Set<string>;
  closed: boolean;
}

interface PendingPortDelivery {
  readonly message: LocalTransportPortServerMessage;
}

interface PendingMuxOutbound {
  readonly payloadKind: "text" | "binary";
  readonly payload: string | Uint8Array;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

interface LogicalSession {
  readonly id: string;
  readonly target: TransportTarget;
  readonly owner: WindowPortBinding | null;
  state: "opening" | "open" | "closed";
  cancelSetupDeadline: () => void;
  // Direct (SSH or legacy non-mux) transport fields.
  directWs: TransportWebSocket | null;
  directCloseTarget: (() => void) | null;
  // Multiplexed UDS transport fields.
  pool: LocalPhysicalPool | null;
  channelId: number | null;
  outboundSeq: number;
  pendingPreNegotiationSends: PendingMuxOutbound[];
  inboundFlowControl: MuxChannelFlowControl<PendingPortDelivery>;
  outboundFlowControl: MuxChannelFlowControl<PendingMuxOutbound>;
}

interface LocalPhysicalPool {
  readonly key: string;
  readonly target: LocalTransportTarget;
  state: "connecting" | "negotiating" | "multiplexed" | "closed";
  endpoint: TransportEndpoint | null;
  ws: TransportWebSocket | null;
  bootstrapSession: LogicalSession | null;
  bootstrapHelloSent: boolean;
  readonly waitingSessions: LogicalSession[];
  readonly channels: Map<number, LogicalSession>;
  nextChannelId: number;
}

function buildLocalWebSocketUrl(target: LocalTransportTarget): string {
  return `ws+unix://${target.transportPath}:${WS_ENDPOINT_PATH}`;
}

function poolKeyForLocalTarget(target: LocalTransportTarget): string {
  return `${target.transportType}:${target.transportPath}`;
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

function parseSessionId(value: unknown): string {
  const sessionId = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error("Desktop transport session ID is invalid.");
  }
  return sessionId;
}

function parseOpenTransportSessionInput(value: unknown): OpenTransportSessionInput {
  if (!isRecord(value)) {
    throw new Error("Desktop transport open input must be an object.");
  }

  return {
    sessionId: parseSessionId(value.sessionId),
    target: parseTransportTarget(value.target),
  };
}

function parsePortClientMessage(raw: unknown): LocalTransportPortClientMessage | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") {
    return null;
  }
  if (raw.kind === "open") {
    const { sessionId, target } = parseOpenTransportSessionInput(raw);
    return { kind: "open", sessionId, target };
  }
  if (raw.kind === "close") {
    return { kind: "close", sessionId: parseSessionId(raw.sessionId) };
  }
  if (raw.kind === "credit") {
    const sessionId = parseSessionId(raw.sessionId);
    const bytes = raw.bytes;
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0) {
      return null;
    }
    return { kind: "credit", sessionId, bytes };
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

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function toTightArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function normalizeBinaryInput(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function sendRawWebSocket(ws: TransportWebSocket, payload: string | Uint8Array): Promise<void> {
  if (ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("Local transport socket is not open."));
  }
  return new Promise<void>((resolve, reject) => {
    ws.send(payload, (error) => {
      if (error) {
        reject(new Error(`Local transport write failed: ${error.message}`));
        return;
      }
      resolve();
    });
  });
}

function prepareBootstrapHello(text: string): {
  isHello: boolean;
  optedOut: boolean;
  wireText: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { isHello: false, optedOut: false, wireText: text };
  }
  if (!isRecord(parsed) || parsed.type !== "hello") {
    return { isHello: false, optedOut: false, wireText: text };
  }
  const capabilities = isRecord(parsed.capabilities) ? parsed.capabilities : {};
  if (capabilities[CLIENT_CAPS.multiplex] === false) {
    return { isHello: true, optedOut: true, wireText: text };
  }
  return {
    isHello: true,
    optedOut: false,
    wireText: JSON.stringify({
      ...parsed,
      capabilities: {
        ...capabilities,
        [CLIENT_CAPS.multiplex]: true,
      },
    }),
  };
}

function classifyNegotiationReply(
  text: string,
): "mux_accepted" | "legacy_direct" | "hello_rejected" {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "legacy_direct";
  }
  if (!isRecord(parsed)) {
    return "legacy_direct";
  }
  if (parsed.type === "hello.rejected") {
    return "hello_rejected";
  }
  if (parsed.type !== "session" || !isRecord(parsed.message)) {
    return "legacy_direct";
  }
  if (parsed.message.type !== "status" || !isRecord(parsed.message.payload)) {
    return "legacy_direct";
  }
  const payload = parsed.message.payload;
  if (payload.status !== "server_info") {
    return "legacy_direct";
  }
  const features = isRecord(payload.features) ? payload.features : null;
  return features?.multiplex === true ? "mux_accepted" : "legacy_direct";
}

function toTransportEventPayload(
  message: LocalTransportPortServerMessage,
): TransportEventPayload | null {
  switch (message.kind) {
    case "open":
      return { sessionId: message.sessionId, kind: "open" };
    case "message":
      if ("text" in message) {
        return { sessionId: message.sessionId, kind: "message", text: message.text };
      }
      return { sessionId: message.sessionId, kind: "message", binary: message.binary };
    case "close":
      return {
        sessionId: message.sessionId,
        kind: "close",
        code: message.code,
        reason: message.reason,
      };
    case "error":
      return { sessionId: message.sessionId, kind: "error", error: message.error };
    case "credit":
      return null;
  }
}

export function createLocalTransportManager(
  deps: LocalTransportManagerDependencies,
): LocalTransportManager {
  const softLimitBytes = deps.softLimitBytes ?? MUX_SOFT_BACKPRESSURE_BYTES;
  const hardLimitBytes = deps.hardLimitBytes ?? MUX_HARD_BACKPRESSURE_BYTES;
  const initialCreditBytes = Math.min(MUX_DEFAULT_INITIAL_CREDIT_BYTES, softLimitBytes);

  const sessions = new Map<string, LogicalSession>();
  const windowPorts = new Map<string, WindowPortBinding>();
  const localPools = new Map<string, LocalPhysicalPool>();

  function isCurrent(session: LogicalSession): boolean {
    return sessions.get(session.id) === session && session.state !== "closed";
  }

  function deliverToSession(
    session: LogicalSession,
    message: LocalTransportPortServerMessage,
  ): void {
    if (session.owner) {
      if (session.owner.closed) {
        return;
      }
      try {
        session.owner.port.send(message);
      } catch {
        // The renderer port may close concurrently while delivering an event.
      }
      return;
    }
    if (!deps.emitEvent) {
      return;
    }
    const payload = toTransportEventPayload(message);
    if (!payload) {
      return;
    }
    try {
      deps.emitEvent(payload);
    } catch {
      // Best-effort delivery when no window port is attached.
    }
  }

  function cancelSessionDeadline(session: LogicalSession): void {
    try {
      session.cancelSetupDeadline();
    } catch {
      // Continue cleanup if a custom timeout adapter throws.
    }
    session.cancelSetupDeadline = () => undefined;
  }

  function rejectPendingPreNegotiationSends(session: LogicalSession, error: Error): void {
    const queued = session.pendingPreNegotiationSends.splice(0);
    for (const item of queued) {
      item.reject(error);
    }
  }

  function closeSessionFlowControls(session: LogicalSession, error: Error): void {
    session.inboundFlowControl.close();
    const droppedOutbound = session.outboundFlowControl.close();
    for (const item of droppedOutbound) {
      item.frame.reject(error);
    }
    rejectPendingPreNegotiationSends(session, error);
  }

  function detachSessionRegistry(session: LogicalSession): void {
    if (sessions.get(session.id) === session) {
      sessions.delete(session.id);
    }
    session.owner?.sessionIds.delete(session.id);
  }

  function closePhysicalSocket(ws: TransportWebSocket | null): void {
    if (!ws) {
      return;
    }
    try {
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      } else if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    } catch {
      // Best-effort socket close.
    }
  }

  function disposeDirectResources(session: LogicalSession): void {
    const ws = session.directWs;
    session.directWs = null;
    closePhysicalSocket(ws);

    const closeTarget = session.directCloseTarget;
    session.directCloseTarget = null;
    try {
      closeTarget?.();
    } catch {
      // Best-effort endpoint close.
    }
  }

  function poolRefCount(pool: LocalPhysicalPool): number {
    const bootstrapCount =
      pool.state === "negotiating" &&
      pool.bootstrapSession &&
      pool.bootstrapSession.state !== "closed"
        ? 1
        : 0;
    return pool.channels.size + pool.waitingSessions.length + bootstrapCount;
  }

  function closePoolIfUnreferenced(pool: LocalPhysicalPool): void {
    if (pool.state === "closed" || poolRefCount(pool) > 0) {
      return;
    }
    disposePool(pool);
  }

  function disposePool(pool: LocalPhysicalPool): void {
    if (pool.state === "closed") {
      return;
    }
    pool.state = "closed";
    if (localPools.get(pool.key) === pool) {
      localPools.delete(pool.key);
    }
    pool.bootstrapSession = null;
    pool.waitingSessions.length = 0;
    pool.channels.clear();

    const ws = pool.ws;
    pool.ws = null;
    closePhysicalSocket(ws);

    const endpoint = pool.endpoint;
    pool.endpoint = null;
    try {
      endpoint?.close();
    } catch {
      // Best-effort endpoint close.
    }
  }

  function sendPoolControlFrame(pool: LocalPhysicalPool, frame: Uint8Array): void {
    if (pool.state !== "multiplexed" || !pool.ws || pool.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    void sendRawWebSocket(pool.ws, frame).catch(() => undefined);
  }

  function transmitMuxEnvelope(
    pool: LocalPhysicalPool,
    session: LogicalSession,
    item: PendingMuxOutbound,
  ): void {
    if (!pool.ws || pool.ws.readyState !== WebSocket.OPEN || session.channelId === null) {
      item.reject(new Error("Local transport mux connection is closed."));
      return;
    }
    session.outboundSeq = (session.outboundSeq + 1) >>> 0;
    const wire = encodeMuxFrame({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: session.channelId,
      seq: session.outboundSeq,
      payloadKind: item.payloadKind,
      payload: item.payload,
    });
    void sendRawWebSocket(pool.ws, wire).then(item.resolve, item.reject);
  }

  function sendSessionMuxOutbound(
    pool: LocalPhysicalPool,
    session: LogicalSession,
    payloadKind: "text" | "binary",
    payload: string | Uint8Array,
  ): Promise<void> {
    const bytes =
      typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
    return new Promise<void>((resolve, reject) => {
      const pending: PendingMuxOutbound = { payloadKind, payload, resolve, reject };
      const decision = session.outboundFlowControl.enqueue({
        frame: pending,
        bytes,
        lowPriority: false,
      });

      if (decision.action === "send") {
        transmitMuxEnvelope(pool, session, pending);
        return;
      }
      if (decision.action === "pause") {
        return;
      }
      if (decision.action === "closed") {
        reject(new Error("Local transport session is closed."));
        return;
      }

      const resetError = new Error("Channel backpressure limit exceeded");
      reject(resetError);
      for (const dropped of decision.droppedFrames) {
        dropped.frame.reject(resetError);
      }
      resetMuxChannelForBackpressure(pool, session);
    });
  }

  function resetMuxChannelForBackpressure(pool: LocalPhysicalPool, session: LogicalSession): void {
    if (!isCurrent(session)) {
      return;
    }
    const channelId = session.channelId;
    disposeSession(session, {
      notifyRemote: true,
      resetReason: MuxResetReason.BackpressureLimitExceeded,
      reasonText: "Channel backpressure limit exceeded",
    });
    if (channelId !== null) {
      deliverToSession(session, {
        kind: "close",
        sessionId: session.id,
        code: 1009,
        reason: "Channel backpressure limit exceeded",
      });
    }
    closePoolIfUnreferenced(pool);
  }

  function disposeSession(
    session: LogicalSession,
    options?: {
      notifyRemote?: boolean;
      resetReason?: MuxResetReason;
      reasonText?: string;
    },
  ): void {
    if (session.state === "closed") {
      return;
    }

    session.state = "closed";
    cancelSessionDeadline(session);
    detachSessionRegistry(session);
    closeSessionFlowControls(session, new Error(options?.reasonText ?? "Local transport closed"));

    const pool = session.pool;
    const channelId = session.channelId;
    session.pool = null;
    session.channelId = null;

    if (pool) {
      const waitingIdx = pool.waitingSessions.indexOf(session);
      if (waitingIdx >= 0) {
        pool.waitingSessions.splice(waitingIdx, 1);
      }

      if (pool.state === "multiplexed" && channelId !== null) {
        if (pool.channels.get(channelId) === session) {
          pool.channels.delete(channelId);
        }
        if (options?.notifyRemote !== false) {
          const controlFrame =
            options?.resetReason !== undefined
              ? encodeMuxFrame({
                  opcode: BinaryStreamMuxOpcode.MuxReset,
                  channelId,
                  reasonCode: options.resetReason,
                  ...(options.reasonText ? { reason: options.reasonText } : {}),
                })
              : encodeMuxFrame({
                  opcode: BinaryStreamMuxOpcode.MuxClose,
                  channelId,
                  code: 1000,
                  ...(options?.reasonText ? { reason: options.reasonText } : {}),
                });
          sendPoolControlFrame(pool, controlFrame);
        }
      } else if (pool.state === "negotiating" && pool.bootstrapSession === session) {
        if (!pool.bootstrapHelloSent) {
          pool.bootstrapSession = null;
          promoteNextBootstrapSession(pool);
        }
      }

      closePoolIfUnreferenced(pool);
    }

    disposeDirectResources(session);
  }

  function failOpeningSession(session: LogicalSession, message: string): void {
    if (!isCurrent(session) || session.state !== "opening") {
      return;
    }
    disposeSession(session, { notifyRemote: false, reasonText: message });
    deliverToSession(session, { kind: "error", sessionId: session.id, error: message });
  }

  function openMuxChannelOnPool(pool: LocalPhysicalPool, session: LogicalSession): void {
    if (!isCurrent(session) || pool.state !== "multiplexed") {
      return;
    }
    const channelId = pool.nextChannelId;
    pool.nextChannelId += 1;
    session.pool = pool;
    session.channelId = channelId;
    pool.channels.set(channelId, session);

    sendPoolControlFrame(
      pool,
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId,
        initialCreditBytes,
      }),
    );

    cancelSessionDeadline(session);
    session.state = "open";
    deliverToSession(session, { kind: "open", sessionId: session.id });
  }

  function promoteNextBootstrapSession(pool: LocalPhysicalPool): void {
    if (pool.state !== "negotiating" || pool.bootstrapSession !== null) {
      return;
    }
    while (pool.waitingSessions.length > 0) {
      const candidate = pool.waitingSessions.shift()!;
      if (!isCurrent(candidate)) {
        continue;
      }
      pool.bootstrapSession = candidate;
      pool.bootstrapHelloSent = false;
      candidate.channelId = 1;
      cancelSessionDeadline(candidate);
      candidate.state = "open";
      deliverToSession(candidate, { kind: "open", sessionId: candidate.id });
      return;
    }
    closePoolIfUnreferenced(pool);
  }

  function bindDirectSocketHandlers(
    session: LogicalSession,
    ws: TransportWebSocket,
    endpoint: TransportEndpoint,
  ): void {
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isCurrent(session) || session.state !== "open" || session.directWs !== ws) {
        return;
      }
      if (isBinary) {
        deliverToSession(session, {
          kind: "message",
          sessionId: session.id,
          binary: toTightArrayBuffer(rawDataToUint8Array(data)),
        });
        return;
      }
      deliverToSession(session, {
        kind: "message",
        sessionId: session.id,
        text: rawDataToUtf8(data),
      });
    });

    ws.on("close", (code: number, reason?: Buffer | string) => {
      if (!isCurrent(session) || session.directWs !== ws) {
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
      disposeSession(session, { notifyRemote: false });
      deliverToSession(session, {
        kind: "close",
        sessionId: session.id,
        code,
        reason: reason ? String(reason) : "",
      });
    });

    ws.on("error", (error: Error) => {
      if (!isCurrent(session) || session.directWs !== ws) {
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
      deliverToSession(session, { kind: "error", sessionId: session.id, error: detail });
    });
  }

  async function connectDirectSession(session: LogicalSession): Promise<void> {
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
        // Cancelled before endpoint resolved.
      }
      return;
    }

    let targetClosed = false;
    session.directCloseTarget = () => {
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
    session.directWs = ws;

    ws.once("open", () => {
      if (!isCurrent(session) || session.state !== "opening" || session.directWs !== ws) {
        return;
      }
      cancelSessionDeadline(session);
      session.state = "open";
      deliverToSession(session, { kind: "open", sessionId: session.id });
    });

    bindDirectSocketHandlers(session, ws, endpoint);
  }

  function transitionPoolToDirectFallback(
    pool: LocalPhysicalPool,
    strategy: "legacy_direct" | "repool_waiting",
  ): LogicalSession | null {
    const ws = pool.ws;
    const endpoint = pool.endpoint;
    const bootstrap = pool.bootstrapSession;
    const waiting = pool.waitingSessions.splice(0);

    pool.state = "closed";
    pool.ws = null;
    pool.endpoint = null;
    pool.bootstrapSession = null;
    pool.channels.clear();
    if (localPools.get(pool.key) === pool) {
      localPools.delete(pool.key);
    }

    if (bootstrap && isCurrent(bootstrap) && ws && endpoint) {
      bootstrap.pool = null;
      bootstrap.channelId = null;
      bootstrap.directWs = ws;
      let endpointClosed = false;
      bootstrap.directCloseTarget = () => {
        if (endpointClosed) {
          return;
        }
        endpointClosed = true;
        endpoint.close();
      };
      bindDirectSocketHandlers(bootstrap, ws, endpoint);
      const pendingSends = bootstrap.pendingPreNegotiationSends.splice(0);
      for (const item of pendingSends) {
        void sendRawWebSocket(ws, item.payload).then(item.resolve, item.reject);
      }
    } else {
      closePhysicalSocket(ws);
      try {
        endpoint?.close();
      } catch {
        // Best-effort close.
      }
    }

    for (const session of waiting) {
      if (!isCurrent(session)) {
        continue;
      }
      session.pool = null;
      session.channelId = null;
      if (strategy === "legacy_direct") {
        void connectDirectSession(session);
      } else {
        attachSessionToLocalPool(session, pool.target);
      }
    }

    return bootstrap && isCurrent(bootstrap) ? bootstrap : null;
  }

  function handlePoolDisconnect(
    pool: LocalPhysicalPool,
    details: { code: number; reason: string; isError: boolean },
  ): void {
    if (pool.state === "closed") {
      return;
    }

    const activeSessions = new Set<LogicalSession>();
    if (pool.bootstrapSession) {
      activeSessions.add(pool.bootstrapSession);
    }
    for (const session of pool.waitingSessions) {
      activeSessions.add(session);
    }
    for (const session of pool.channels.values()) {
      activeSessions.add(session);
    }

    const endpointFailure = pool.endpoint?.failureDetail() ?? null;
    disposePool(pool);

    for (const session of activeSessions) {
      if (!isCurrent(session)) {
        continue;
      }
      const wasOpening = session.state === "opening";
      session.state = "closed";
      cancelSessionDeadline(session);
      detachSessionRegistry(session);
      closeSessionFlowControls(
        session,
        new Error(details.reason || "Local transport disconnected"),
      );
      session.pool = null;
      session.channelId = null;

      if (wasOpening) {
        const suffix = endpointFailure ? `: ${endpointFailure}` : "";
        const errorText = details.isError
          ? `Failed to connect to ${describeTransportTarget(session.target)}: ${details.reason}${suffix}`
          : `${describeTransportTarget(session.target)} closed before the session became ready${suffix}.`;
        deliverToSession(session, {
          kind: "error",
          sessionId: session.id,
          error: errorText,
        });
      } else if (details.isError) {
        deliverToSession(session, {
          kind: "error",
          sessionId: session.id,
          error: details.reason,
        });
      } else {
        deliverToSession(session, {
          kind: "close",
          sessionId: session.id,
          code: details.code,
          reason: details.reason,
        });
      }
    }
  }

  function handlePoolMuxEnvelope(
    pool: LocalPhysicalPool,
    frame: {
      readonly channelId: number;
      readonly payloadKind: "text" | "binary";
      readonly lowPriority: boolean;
      readonly payload: Uint8Array;
    },
  ): void {
    const session = pool.channels.get(frame.channelId);
    if (!session || !isCurrent(session)) {
      sendPoolControlFrame(
        pool,
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxReset,
          channelId: frame.channelId,
          reasonCode: MuxResetReason.ChannelNotFound,
          reason: "Mux channel not found",
        }),
      );
      return;
    }

    let serverMessage: LocalTransportPortServerMessage;
    if (frame.payloadKind === "text") {
      try {
        serverMessage = {
          kind: "message",
          sessionId: session.id,
          text: decodeMuxTextPayload(frame.payload),
        };
      } catch (error) {
        if (error instanceof BinaryStreamCodecError) {
          disposeSession(session, {
            notifyRemote: true,
            resetReason: MuxResetReason.ProtocolError,
            reasonText: error.message,
          });
          deliverToSession(session, {
            kind: "close",
            sessionId: session.id,
            code: 1007,
            reason: error.message,
          });
          return;
        }
        throw error;
      }
    } else {
      serverMessage = {
        kind: "message",
        sessionId: session.id,
        binary: toTightArrayBuffer(frame.payload),
      };
    }

    const decision = session.inboundFlowControl.enqueue({
      frame: { message: serverMessage },
      bytes: frame.payload.byteLength,
      lowPriority: frame.lowPriority,
    });
    if (decision.action === "send") {
      deliverToSession(session, serverMessage);
      return;
    }
    if (decision.action === "pause" || decision.action === "closed") {
      return;
    }
    resetMuxChannelForBackpressure(pool, session);
  }

  function handlePoolMultiplexedMessage(pool: LocalPhysicalPool, data: RawData): void {
    const bytes = rawDataToUint8Array(data);
    let frame;
    try {
      frame = decodeMuxFrame(bytes);
    } catch (error) {
      if (error instanceof BinaryStreamCodecError) {
        handlePoolDisconnect(pool, {
          code: 1002,
          reason: `Invalid mux frame: ${error.message}`,
          isError: false,
        });
        return;
      }
      throw error;
    }

    switch (frame.opcode) {
      case BinaryStreamMuxOpcode.MuxEnvelope:
        handlePoolMuxEnvelope(pool, frame);
        return;

      case BinaryStreamMuxOpcode.MuxClose: {
        const session = pool.channels.get(frame.channelId);
        if (!session || !isCurrent(session)) {
          return;
        }
        disposeSession(session, { notifyRemote: false, reasonText: frame.reason });
        deliverToSession(session, {
          kind: "close",
          sessionId: session.id,
          code: frame.code,
          reason: frame.reason ?? "",
        });
        return;
      }

      case BinaryStreamMuxOpcode.MuxReset: {
        const session = pool.channels.get(frame.channelId);
        if (!session || !isCurrent(session)) {
          return;
        }
        const closeCode =
          frame.reasonCode === MuxResetReason.BackpressureLimitExceeded ? 1009 : 1006;
        disposeSession(session, { notifyRemote: false, reasonText: frame.reason });
        deliverToSession(session, {
          kind: "close",
          sessionId: session.id,
          code: closeCode,
          reason: frame.reason ?? "Mux channel reset",
        });
        return;
      }

      case BinaryStreamMuxOpcode.MuxCredit: {
        const session = pool.channels.get(frame.channelId);
        if (!session || !isCurrent(session)) {
          return;
        }
        const decision = session.outboundFlowControl.applyCredit(frame.creditBytes);
        for (const item of decision.framesToSend) {
          transmitMuxEnvelope(pool, session, item.frame);
        }
        return;
      }

      case BinaryStreamMuxOpcode.MuxOpen:
        // Clients initiate MuxOpen; unexpected server-initiated MuxOpen is rejected per channel.
        sendPoolControlFrame(
          pool,
          encodeMuxFrame({
            opcode: BinaryStreamMuxOpcode.MuxReset,
            channelId: frame.channelId,
            reasonCode: MuxResetReason.ProtocolError,
            reason: "Unexpected server MuxOpen",
          }),
        );
        return;
    }
  }

  function handlePoolNegotiatingMessage(
    pool: LocalPhysicalPool,
    data: RawData,
    isBinary: boolean,
  ): void {
    if (isBinary) {
      const directBootstrap = transitionPoolToDirectFallback(pool, "legacy_direct");
      if (directBootstrap) {
        deliverToSession(directBootstrap, {
          kind: "message",
          sessionId: directBootstrap.id,
          binary: toTightArrayBuffer(rawDataToUint8Array(data)),
        });
      }
      return;
    }

    const text = rawDataToUtf8(data);
    const outcome = classifyNegotiationReply(text);

    if (outcome === "mux_accepted") {
      pool.state = "multiplexed";
      const bootstrap = pool.bootstrapSession;
      pool.bootstrapSession = null;

      if (bootstrap && isCurrent(bootstrap)) {
        bootstrap.channelId = 1;
        pool.channels.set(1, bootstrap);
        deliverToSession(bootstrap, {
          kind: "message",
          sessionId: bootstrap.id,
          text,
        });
        const pendingSends = bootstrap.pendingPreNegotiationSends.splice(0);
        for (const item of pendingSends) {
          void sendSessionMuxOutbound(pool, bootstrap, item.payloadKind, item.payload).then(
            item.resolve,
            item.reject,
          );
        }
      } else {
        sendPoolControlFrame(
          pool,
          encodeMuxFrame({
            opcode: BinaryStreamMuxOpcode.MuxClose,
            channelId: 1,
            code: 1000,
            reason: "Bootstrap session closed",
          }),
        );
      }

      const waiting = pool.waitingSessions.splice(0);
      for (const session of waiting) {
        if (isCurrent(session)) {
          openMuxChannelOnPool(pool, session);
        }
      }
      closePoolIfUnreferenced(pool);
      return;
    }

    const directBootstrap = transitionPoolToDirectFallback(
      pool,
      outcome === "hello_rejected" ? "repool_waiting" : "legacy_direct",
    );
    if (directBootstrap) {
      deliverToSession(directBootstrap, {
        kind: "message",
        sessionId: directBootstrap.id,
        text,
      });
    }
  }

  async function connectLocalPool(pool: LocalPhysicalPool): Promise<void> {
    let endpoint: TransportEndpoint;
    try {
      endpoint = await deps.resolveEndpoint(pool.target);
    } catch (error) {
      handlePoolDisconnect(pool, {
        code: 1006,
        reason: getErrorMessage(error),
        isError: true,
      });
      return;
    }

    if (pool.state !== "connecting" || poolRefCount(pool) === 0) {
      try {
        endpoint.close();
      } catch {
        // Pool was cancelled while endpoint was resolving.
      }
      disposePool(pool);
      return;
    }

    pool.endpoint = endpoint;

    let ws: TransportWebSocket;
    try {
      ws = deps.createWebSocket(endpoint.url);
    } catch (error) {
      handlePoolDisconnect(pool, {
        code: 1006,
        reason: getErrorMessage(error),
        isError: true,
      });
      return;
    }
    pool.ws = ws;

    ws.once("open", () => {
      if (pool.state !== "connecting" || pool.ws !== ws) {
        return;
      }
      pool.state = "negotiating";
      promoteNextBootstrapSession(pool);
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (pool.ws !== ws || pool.state === "closed") {
        return;
      }
      if (pool.state === "multiplexed") {
        handlePoolMultiplexedMessage(pool, data);
        return;
      }
      if (pool.state === "negotiating") {
        handlePoolNegotiatingMessage(pool, data, isBinary);
      }
    });

    ws.on("close", (code: number, reason?: Buffer | string) => {
      if (pool.ws !== ws || pool.state === "closed") {
        return;
      }
      handlePoolDisconnect(pool, {
        code,
        reason: reason ? String(reason) : "",
        isError: false,
      });
    });

    ws.on("error", (error: Error) => {
      if (pool.ws !== ws || pool.state === "closed") {
        return;
      }
      handlePoolDisconnect(pool, {
        code: 1006,
        reason: error.message,
        isError: true,
      });
    });
  }

  function attachSessionToLocalPool(session: LogicalSession, target: LocalTransportTarget): void {
    const key = poolKeyForLocalTarget(target);
    let pool = localPools.get(key);
    if (!pool || pool.state === "closed") {
      pool = {
        key,
        target,
        state: "connecting",
        endpoint: null,
        ws: null,
        bootstrapSession: null,
        bootstrapHelloSent: false,
        waitingSessions: [],
        channels: new Map(),
        nextChannelId: 2,
      };
      localPools.set(key, pool);
      session.pool = pool;
      pool.waitingSessions.push(session);
      void connectLocalPool(pool);
      return;
    }

    session.pool = pool;
    if (pool.state === "multiplexed") {
      openMuxChannelOnPool(pool, session);
      return;
    }
    pool.waitingSessions.push(session);
  }

  function openSessionInternal(rawInput: unknown, owner: WindowPortBinding | null): void {
    const { sessionId, target } = parseOpenTransportSessionInput(rawInput);
    if (sessions.has(sessionId)) {
      throw new Error(`Local transport session already exists: ${sessionId}`);
    }

    const session: LogicalSession = {
      id: sessionId,
      target,
      owner,
      state: "opening",
      cancelSetupDeadline: () => undefined,
      directWs: null,
      directCloseTarget: null,
      pool: null,
      channelId: null,
      outboundSeq: 0,
      pendingPreNegotiationSends: [],
      inboundFlowControl: new MuxChannelFlowControl<PendingPortDelivery>({
        softLimitBytes,
        hardLimitBytes,
      }),
      outboundFlowControl: new MuxChannelFlowControl<PendingMuxOutbound>({
        softLimitBytes,
        hardLimitBytes,
      }),
    };
    sessions.set(sessionId, session);
    owner?.sessionIds.add(sessionId);

    session.cancelSetupDeadline = deps.scheduleTimeout(() => {
      failOpeningSession(
        session,
        `Connection to ${describeTransportTarget(target)} timed out during setup.`,
      );
    }, LOCAL_TRANSPORT_SETUP_TIMEOUT_MS);

    if (target.transportType === "ssh") {
      void connectDirectSession(session);
      return;
    }
    attachSessionToLocalPool(session, target);
  }

  function detachPortBinding(
    binding: WindowPortBinding,
    reason: LocalTransportWindowDetachReason,
  ): void {
    if (binding.closed) {
      return;
    }
    binding.closed = true;
    if (windowPorts.get(binding.key) === binding) {
      windowPorts.delete(binding.key);
    }
    const resetReason =
      reason === "window_reloaded" ? MuxResetReason.WindowReloaded : MuxResetReason.WindowClosed;
    const reasonText =
      reason === "window_reloaded" ? "Renderer window reloaded" : "Renderer window closed";

    const ownedSessionIds = Array.from(binding.sessionIds);
    binding.sessionIds.clear();
    for (const sessionId of ownedSessionIds) {
      const session = sessions.get(sessionId);
      if (session) {
        disposeSession(session, { notifyRemote: true, resetReason, reasonText });
      }
    }

    try {
      binding.port.close();
    } catch {
      // Best-effort port close.
    }
  }

  function attachWindowPort(input: AttachWindowPortInput): void {
    const portId = input.portId ?? DEFAULT_PORT_ID;
    const key = `${input.windowId}:${portId}`;
    const existing = windowPorts.get(key);
    if (existing) {
      detachPortBinding(existing, "window_reloaded");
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

    binding.port.onMessage((rawMessage: unknown) => {
      if (binding.closed) {
        return;
      }
      let message: LocalTransportPortClientMessage | null;
      try {
        message = parsePortClientMessage(rawMessage);
      } catch (error) {
        if (isRecord(rawMessage) && typeof rawMessage.sessionId === "string") {
          binding.port.send({
            kind: "error",
            sessionId: rawMessage.sessionId,
            error: getErrorMessage(error),
          });
        }
        return;
      }
      if (!message) {
        return;
      }

      switch (message.kind) {
        case "open":
          try {
            openSessionInternal(message, binding);
          } catch (error) {
            binding.port.send({
              kind: "error",
              sessionId: message.sessionId,
              error: getErrorMessage(error),
            });
          }
          return;
        case "send":
          void send(
            "text" in message
              ? { sessionId: message.sessionId, text: message.text }
              : { sessionId: message.sessionId, binary: message.binary },
          ).catch((error) => {
            if (!binding.closed) {
              binding.port.send({
                kind: "error",
                sessionId: message.sessionId,
                error: getErrorMessage(error),
              });
            }
          });
          return;
        case "credit":
          acknowledgeBytes(message.sessionId, message.bytes);
          return;
        case "close":
          close(message.sessionId);
          return;
      }
    });

    binding.port.onClose(() => {
      detachPortBinding(binding, "window_closed");
    });

    binding.port.start();
  }

  function detachWindow(
    windowId: number,
    reason: LocalTransportWindowDetachReason = "window_closed",
  ): void {
    const matching = Array.from(windowPorts.values()).filter(
      (binding) => binding.windowId === windowId,
    );
    for (const binding of matching) {
      detachPortBinding(binding, reason);
    }
  }

  function open(rawInput: unknown): void {
    openSessionInternal(rawInput, null);
  }

  async function sendNegotiatingBootstrapFrame(
    pool: LocalPhysicalPool,
    session: LogicalSession,
    payloadKind: "text" | "binary",
    payload: string | Uint8Array,
  ): Promise<void> {
    if (!pool.bootstrapHelloSent) {
      if (typeof payload !== "string") {
        const directBootstrap = transitionPoolToDirectFallback(pool, "repool_waiting");
        if (!directBootstrap?.directWs) {
          throw new Error("Local transport session is closed.");
        }
        await sendRawWebSocket(directBootstrap.directWs, payload);
        return;
      }
      const hello = prepareBootstrapHello(payload);
      if (!hello.isHello || hello.optedOut) {
        const directBootstrap = transitionPoolToDirectFallback(pool, "repool_waiting");
        if (!directBootstrap?.directWs) {
          throw new Error("Local transport session is closed.");
        }
        await sendRawWebSocket(directBootstrap.directWs, hello.wireText);
        return;
      }
      pool.bootstrapHelloSent = true;
      await sendRawWebSocket(pool.ws!, hello.wireText);
      return;
    }

    await new Promise<void>((resolve, reject) => {
      session.pendingPreNegotiationSends.push({
        payloadKind,
        payload,
        resolve,
        reject,
      });
    });
  }

  async function send(input: LocalTransportSendInput): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Local transport session not found: ${input.sessionId}`);
    }
    if (session.state !== "open") {
      throw new Error(
        session.state === "opening"
          ? "Local transport session is not open yet."
          : "Local transport session is closed.",
      );
    }

    const isText = typeof input.text === "string";
    if (
      !isText &&
      !(input.binary instanceof Uint8Array) &&
      !(input.binary instanceof ArrayBuffer)
    ) {
      throw new Error("Local transport send requires text or binary payload.");
    }
    const payloadKind: "text" | "binary" = isText ? "text" : "binary";
    const payload: string | Uint8Array = isText ? input.text! : normalizeBinaryInput(input.binary!);

    if (session.directWs) {
      await sendRawWebSocket(session.directWs, payload);
      return;
    }

    const pool = session.pool;
    if (!pool || pool.state === "closed" || !pool.ws) {
      throw new Error("Local transport session is closed.");
    }

    if (pool.state === "multiplexed") {
      await sendSessionMuxOutbound(pool, session, payloadKind, payload);
      return;
    }

    if (pool.state === "negotiating" && pool.bootstrapSession === session) {
      await sendNegotiatingBootstrapFrame(pool, session, payloadKind, payload);
      return;
    }

    throw new Error("Local transport session is not open yet.");
  }

  function acknowledgeBytes(sessionId: string, bytes: number): void {
    if (!Number.isInteger(bytes) || bytes <= 0) {
      return;
    }
    const session = sessions.get(sessionId);
    if (!session || !isCurrent(session)) {
      return;
    }
    const decision = session.inboundFlowControl.applyCredit(bytes);
    for (const queued of decision.framesToSend) {
      deliverToSession(session, queued.frame.message);
    }

    const pool = session.pool;
    if (pool && pool.state === "multiplexed" && session.channelId !== null) {
      sendPoolControlFrame(
        pool,
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxCredit,
          channelId: session.channelId,
          creditBytes: bytes,
        }),
      );
    }
  }

  function close(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session) {
      disposeSession(session, { notifyRemote: true });
    }
  }

  function closeAll(): void {
    for (const binding of Array.from(windowPorts.values())) {
      detachPortBinding(binding, "window_closed");
    }
    for (const session of Array.from(sessions.values())) {
      disposeSession(session, { notifyRemote: true });
    }
    for (const pool of Array.from(localPools.values())) {
      disposePool(pool);
    }
  }

  function getStats(): LocalTransportStats {
    return {
      physicalLocalConnections: localPools.size,
      activeSessions: sessions.size,
      attachedPorts: windowPorts.size,
    };
  }

  return {
    attachWindowPort,
    detachWindow,
    open,
    send,
    acknowledgeBytes,
    close,
    closeAll,
    getStats,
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

export function attachLocalTransportWindowPort(input: AttachWindowPortInput): void {
  localTransportManager.attachWindowPort(input);
}

export function detachLocalTransportWindow(
  windowId: number,
  reason: LocalTransportWindowDetachReason = "window_closed",
): void {
  localTransportManager.detachWindow(windowId, reason);
}

export function closeAllTransportSessions(): void {
  localTransportManager.closeAll();
}
