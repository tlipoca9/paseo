import type { AgentStreamMessage, FetchAgentTimelineResponseMessage } from "../messages.js";
import { decodeMsgpack, encodeMsgpack, MsgpackCodecError } from "./msgpack.js";

/**
 * Spec 5 binary framing for single-connection channel multiplexing and high-frequency data-plane
 * frames (`agent_stream` deltas and `fetch_agent_timeline_response` pages).
 *
 * Opcodes strictly occupy the unoccupied `0x32`–`0x3f` sub-range (`0x30` is `HOST_ROUTE_OPCODE`,
 * `0x31` is `ChunkedTransport`). Every frame begins with a 16-byte big-endian header:
 * `[opcode:u8][version:u8][flags:u16BE][channelId:u32BE][seq:u32BE][payloadLength:u32BE]`.
 */
export const BINARY_FRAME_V1_VERSION = 1;
export const BINARY_FRAME_V1_HEADER_BYTES = 16;
export const BINARY_FRAME_V1_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
export const MUX_MAX_REASON_BYTES = 1024;

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const MuxEnvelopeFlag = {
  None: 0x0000,
  /** Payload is an inner binary frame (`Uint8Array`); when unset, payload is UTF-8 text bytes. */
  BinaryPayload: 0x0001,
  /** Low-priority streaming frame eligible for soft-watermark pause under backpressure. */
  LowPriority: 0x0002,
} as const;

const MUX_ENVELOPE_ALLOWED_FLAGS = MuxEnvelopeFlag.BinaryPayload | MuxEnvelopeFlag.LowPriority;

export const MuxResetReason = {
  Normal: 0,
  BackpressureLimitExceeded: 1,
  ChannelNotFound: 2,
  ProtocolError: 3,
  WindowClosed: 4,
  WindowReloaded: 5,
  DaemonClosing: 6,
  InternalError: 7,
} as const;

export type MuxResetReason = (typeof MuxResetReason)[keyof typeof MuxResetReason];

export interface MuxEnvelopeFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxEnvelope;
  readonly channelId: number;
  readonly seq?: number;
  readonly payloadKind: "text" | "binary";
  readonly lowPriority?: boolean;
  readonly payload: Uint8Array | string;
}

export interface MuxEnvelopeFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxEnvelope;
  readonly channelId: number;
  readonly seq: number;
  readonly payloadKind: "text" | "binary";
  readonly lowPriority: boolean;
  readonly payload: Uint8Array;
}

export interface MuxOpenFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxOpen;
  readonly channelId: number;
  readonly seq?: number;
  readonly initialCreditBytes: number;
}

export interface MuxOpenFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxOpen;
  readonly channelId: number;
  readonly seq: number;
  readonly initialCreditBytes: number;
}

export interface MuxCloseFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxClose;
  readonly channelId: number;
  readonly seq?: number;
  readonly code: number;
  readonly reason?: string;
}

export interface MuxCloseFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxClose;
  readonly channelId: number;
  readonly seq: number;
  readonly code: number;
  readonly reason?: string;
}

export interface MuxResetFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxReset;
  readonly channelId: number;
  readonly seq?: number;
  readonly reasonCode: MuxResetReason;
  readonly reason?: string;
}

export interface MuxResetFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxReset;
  readonly channelId: number;
  readonly seq: number;
  readonly reasonCode: MuxResetReason;
  readonly reason?: string;
}

export interface MuxCreditFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxCredit;
  readonly channelId: number;
  readonly seq?: number;
  readonly creditBytes: number;
}

export interface MuxCreditFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.MuxCredit;
  readonly channelId: number;
  readonly seq: number;
  readonly creditBytes: number;
}

export type MuxFrameInput =
  | MuxEnvelopeFrameInput
  | MuxOpenFrameInput
  | MuxCloseFrameInput
  | MuxResetFrameInput
  | MuxCreditFrameInput;

export type MuxFrame =
  | MuxEnvelopeFrame
  | MuxOpenFrame
  | MuxCloseFrame
  | MuxResetFrame
  | MuxCreditFrame;

export type BinaryStreamSessionMessage = AgentStreamMessage | FetchAgentTimelineResponseMessage;

export interface AgentStreamBinaryFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.AgentStream;
  readonly channelId?: number;
  readonly seq?: number;
  readonly message: AgentStreamMessage;
}

export interface TimelinePageBinaryFrameInput {
  readonly opcode: typeof BinaryStreamMuxOpcode.TimelinePage;
  readonly channelId?: number;
  readonly seq?: number;
  readonly message: FetchAgentTimelineResponseMessage;
}

export type BinaryStreamFrameInput = AgentStreamBinaryFrameInput | TimelinePageBinaryFrameInput;

export interface AgentStreamBinaryFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.AgentStream;
  readonly channelId: number;
  readonly seq: number;
  readonly message: {
    readonly type: "agent_stream";
    readonly payload: Record<string, unknown>;
  };
}

export interface TimelinePageBinaryFrame {
  readonly opcode: typeof BinaryStreamMuxOpcode.TimelinePage;
  readonly channelId: number;
  readonly seq: number;
  readonly message: {
    readonly type: "fetch_agent_timeline_response";
    readonly payload: Record<string, unknown>;
  };
}

export type BinaryStreamFrame = AgentStreamBinaryFrame | TimelinePageBinaryFrame;

export interface EncodeBinaryStreamOptions {
  readonly channelId?: number;
  readonly seq?: number;
}

export const BinaryStreamMuxOpcode = {
  /** Multiplexed logical channel data envelope (`channelId >= 1`). */
  MuxEnvelope: 0x32,
  /** Open a logical channel (`channelId >= 1`, payload: `initialCreditBytes: u32BE`). */
  MuxOpen: 0x33,
  /** Gracefully close a logical channel (`channelId >= 1`, payload: `code: u16BE` + optional UTF-8 reason). */
  MuxClose: 0x34,
  /** Abruptly reset/evict a logical channel (`channelId >= 1`, payload: `reasonCode: u16BE` + optional UTF-8 reason). */
  MuxReset: 0x35,
  /** Replenish per-channel flow-control credit (`channelId >= 1`, payload: `creditBytes: u32BE > 0`). */
  MuxCredit: 0x36,
  /** High-frequency `agent_stream` outbound session message (MessagePack payload). */
  AgentStream: 0x38,
  /** High-frequency `fetch_agent_timeline_response` outbound session message (MessagePack payload). */
  TimelinePage: 0x39,
} as const;

export type BinaryStreamMuxOpcode =
  (typeof BinaryStreamMuxOpcode)[keyof typeof BinaryStreamMuxOpcode];

export type BinaryStreamCodecErrorCode =
  | "truncated_header"
  | "unsupported_version"
  | "unknown_opcode"
  | "length_mismatch"
  | "payload_too_large"
  | "invalid_channel_id"
  | "invalid_flags"
  | "invalid_seq"
  | "invalid_payload"
  | "invalid_utf8";

export class BinaryStreamCodecError extends Error {
  readonly code: BinaryStreamCodecErrorCode;

  constructor(code: BinaryStreamCodecErrorCode, message: string) {
    super(message);
    this.name = "BinaryStreamCodecError";
    this.code = code;
  }
}

export interface BinaryFrameV1HeaderInput {
  readonly opcode: BinaryStreamMuxOpcode;
  readonly flags: number;
  readonly channelId: number;
  readonly seq: number;
  readonly payloadLength: number;
}

export interface BinaryFrameV1Header extends BinaryFrameV1HeaderInput {
  readonly version: typeof BINARY_FRAME_V1_VERSION;
}

export interface DecodeHeaderOptions {
  readonly verifyPayloadLength?: boolean;
}

export function isMuxOpcode(value: number | undefined): boolean {
  return (
    value === BinaryStreamMuxOpcode.MuxEnvelope ||
    value === BinaryStreamMuxOpcode.MuxOpen ||
    value === BinaryStreamMuxOpcode.MuxClose ||
    value === BinaryStreamMuxOpcode.MuxReset ||
    value === BinaryStreamMuxOpcode.MuxCredit
  );
}

export function isBinaryStreamOpcode(value: number | undefined): boolean {
  return (
    value === BinaryStreamMuxOpcode.AgentStream || value === BinaryStreamMuxOpcode.TimelinePage
  );
}

export function isBinaryStreamMuxOpcode(value: number | undefined): value is BinaryStreamMuxOpcode {
  return isMuxOpcode(value) || isBinaryStreamOpcode(value);
}

function assertUint16(value: number, code: BinaryStreamCodecErrorCode, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT16) {
    throw new BinaryStreamCodecError(code, `Invalid ${name}: ${value}`);
  }
}

function assertUint32(value: number, code: BinaryStreamCodecErrorCode, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new BinaryStreamCodecError(code, `Invalid ${name}: ${value}`);
  }
}

export function encodeBinaryFrameV1Header(
  out: Uint8Array,
  header: BinaryFrameV1HeaderInput,
): DataView {
  if (out.byteLength < BINARY_FRAME_V1_HEADER_BYTES) {
    throw new BinaryStreamCodecError(
      "truncated_header",
      `Output buffer must be at least ${BINARY_FRAME_V1_HEADER_BYTES} bytes`,
    );
  }
  if (!isBinaryStreamMuxOpcode(header.opcode)) {
    throw new BinaryStreamCodecError("unknown_opcode", `Unknown opcode: ${header.opcode}`);
  }
  assertUint16(header.flags, "invalid_flags", "flags");
  assertUint32(header.channelId, "invalid_channel_id", "channelId");
  assertUint32(header.seq, "invalid_seq", "seq");
  if (
    !Number.isInteger(header.payloadLength) ||
    header.payloadLength < 0 ||
    header.payloadLength > BINARY_FRAME_V1_MAX_PAYLOAD_BYTES
  ) {
    throw new BinaryStreamCodecError(
      "payload_too_large",
      `Payload length ${header.payloadLength} exceeds max ${BINARY_FRAME_V1_MAX_PAYLOAD_BYTES}`,
    );
  }
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, header.opcode);
  view.setUint8(1, BINARY_FRAME_V1_VERSION);
  view.setUint16(2, header.flags, false);
  view.setUint32(4, header.channelId, false);
  view.setUint32(8, header.seq, false);
  view.setUint32(12, header.payloadLength, false);
  return view;
}

export function decodeBinaryFrameV1Header(
  bytes: Uint8Array,
  options?: DecodeHeaderOptions,
): BinaryFrameV1Header {
  if (bytes.byteLength < BINARY_FRAME_V1_HEADER_BYTES) {
    throw new BinaryStreamCodecError(
      "truncated_header",
      `Expected at least ${BINARY_FRAME_V1_HEADER_BYTES} bytes, got ${bytes.byteLength}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const opcode = view.getUint8(0);
  if (!isBinaryStreamMuxOpcode(opcode)) {
    throw new BinaryStreamCodecError(
      "unknown_opcode",
      `Unknown binary stream/mux opcode: 0x${opcode.toString(16)}`,
    );
  }
  const version = view.getUint8(1);
  if (version !== BINARY_FRAME_V1_VERSION) {
    throw new BinaryStreamCodecError(
      "unsupported_version",
      `Unsupported binary frame version: ${version}`,
    );
  }
  const flags = view.getUint16(2, false);
  const channelId = view.getUint32(4, false);
  const seq = view.getUint32(8, false);
  const payloadLength = view.getUint32(12, false);
  if (payloadLength > BINARY_FRAME_V1_MAX_PAYLOAD_BYTES) {
    throw new BinaryStreamCodecError(
      "payload_too_large",
      `Header payloadLength ${payloadLength} exceeds max ${BINARY_FRAME_V1_MAX_PAYLOAD_BYTES}`,
    );
  }
  if (options?.verifyPayloadLength !== false) {
    const actualPayloadLength = bytes.byteLength - BINARY_FRAME_V1_HEADER_BYTES;
    if (payloadLength !== actualPayloadLength) {
      throw new BinaryStreamCodecError(
        "length_mismatch",
        `Header payloadLength ${payloadLength} does not match buffer payload length ${actualPayloadLength}`,
      );
    }
  }
  return {
    opcode,
    version: BINARY_FRAME_V1_VERSION,
    flags,
    channelId,
    seq,
    payloadLength,
  };
}

function assertPositiveChannelId(channelId: number): void {
  assertUint32(channelId, "invalid_channel_id", "channelId");
  if (channelId === 0) {
    throw new BinaryStreamCodecError("invalid_channel_id", "Mux frame requires channelId >= 1");
  }
}

function isMuxResetReason(value: number): value is MuxResetReason {
  return (
    Number.isInteger(value) &&
    value >= MuxResetReason.Normal &&
    value <= MuxResetReason.InternalError
  );
}

function decodeUtf8Strict(bytes: Uint8Array, label: string): string {
  try {
    return textDecoder.decode(bytes);
  } catch {
    throw new BinaryStreamCodecError("invalid_utf8", `Invalid UTF-8 in ${label}`);
  }
}

export function decodeMuxTextPayload(payload: Uint8Array): string {
  return decodeUtf8Strict(payload, "MuxEnvelope text payload");
}

function encodeReasonTailFrame(params: {
  opcode: typeof BinaryStreamMuxOpcode.MuxClose | typeof BinaryStreamMuxOpcode.MuxReset;
  channelId: number;
  seq: number;
  code: number;
  reason: string | undefined;
}): Uint8Array {
  assertPositiveChannelId(params.channelId);
  assertUint16(params.code, "invalid_payload", "code");
  const reasonBytes =
    params.reason !== undefined ? textEncoder.encode(params.reason) : new Uint8Array(0);
  if (reasonBytes.byteLength > MUX_MAX_REASON_BYTES) {
    throw new BinaryStreamCodecError(
      "payload_too_large",
      `Mux reason length ${reasonBytes.byteLength} exceeds max ${MUX_MAX_REASON_BYTES}`,
    );
  }
  const payloadLength = 2 + reasonBytes.byteLength;
  const out = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + payloadLength);
  const view = encodeBinaryFrameV1Header(out, {
    opcode: params.opcode,
    flags: 0,
    channelId: params.channelId,
    seq: params.seq,
    payloadLength,
  });
  view.setUint16(BINARY_FRAME_V1_HEADER_BYTES, params.code, false);
  if (reasonBytes.byteLength > 0) {
    out.set(reasonBytes, BINARY_FRAME_V1_HEADER_BYTES + 2);
  }
  return out;
}

export function encodeMuxFrame(frame: MuxFrameInput): Uint8Array {
  const seq = frame.seq ?? 0;
  switch (frame.opcode) {
    case BinaryStreamMuxOpcode.MuxEnvelope: {
      assertPositiveChannelId(frame.channelId);
      const payloadBytes =
        typeof frame.payload === "string" ? textEncoder.encode(frame.payload) : frame.payload;
      if (payloadBytes.byteLength > BINARY_FRAME_V1_MAX_PAYLOAD_BYTES) {
        throw new BinaryStreamCodecError(
          "payload_too_large",
          `MuxEnvelope payload ${payloadBytes.byteLength} exceeds max ${BINARY_FRAME_V1_MAX_PAYLOAD_BYTES}`,
        );
      }
      const binaryFlag = frame.payloadKind === "binary" ? MuxEnvelopeFlag.BinaryPayload : 0;
      const priorityFlag = frame.lowPriority === true ? MuxEnvelopeFlag.LowPriority : 0;
      const out = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + payloadBytes.byteLength);
      encodeBinaryFrameV1Header(out, {
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        flags: binaryFlag | priorityFlag,
        channelId: frame.channelId,
        seq,
        payloadLength: payloadBytes.byteLength,
      });
      if (payloadBytes.byteLength > 0) {
        out.set(payloadBytes, BINARY_FRAME_V1_HEADER_BYTES);
      }
      return out;
    }

    case BinaryStreamMuxOpcode.MuxOpen: {
      assertPositiveChannelId(frame.channelId);
      assertUint32(frame.initialCreditBytes, "invalid_payload", "initialCreditBytes");
      const out = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 4);
      const view = encodeBinaryFrameV1Header(out, {
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        flags: 0,
        channelId: frame.channelId,
        seq,
        payloadLength: 4,
      });
      view.setUint32(BINARY_FRAME_V1_HEADER_BYTES, frame.initialCreditBytes, false);
      return out;
    }

    case BinaryStreamMuxOpcode.MuxClose:
      return encodeReasonTailFrame({
        opcode: BinaryStreamMuxOpcode.MuxClose,
        channelId: frame.channelId,
        seq,
        code: frame.code,
        reason: frame.reason,
      });

    case BinaryStreamMuxOpcode.MuxReset:
      if (!isMuxResetReason(frame.reasonCode)) {
        throw new BinaryStreamCodecError(
          "invalid_payload",
          `Invalid MuxReset reasonCode: ${frame.reasonCode}`,
        );
      }
      return encodeReasonTailFrame({
        opcode: BinaryStreamMuxOpcode.MuxReset,
        channelId: frame.channelId,
        seq,
        code: frame.reasonCode,
        reason: frame.reason,
      });

    case BinaryStreamMuxOpcode.MuxCredit: {
      assertPositiveChannelId(frame.channelId);
      assertUint32(frame.creditBytes, "invalid_payload", "creditBytes");
      if (frame.creditBytes === 0) {
        throw new BinaryStreamCodecError("invalid_payload", "MuxCredit creditBytes must be > 0");
      }
      const out = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 4);
      const view = encodeBinaryFrameV1Header(out, {
        opcode: BinaryStreamMuxOpcode.MuxCredit,
        flags: 0,
        channelId: frame.channelId,
        seq,
        payloadLength: 4,
      });
      view.setUint32(BINARY_FRAME_V1_HEADER_BYTES, frame.creditBytes, false);
      return out;
    }
  }
}

function decodeMuxReason(payload: Uint8Array, label: string): string | undefined {
  if (payload.byteLength === 2) {
    return undefined;
  }
  const reasonLength = payload.byteLength - 2;
  if (reasonLength > MUX_MAX_REASON_BYTES) {
    throw new BinaryStreamCodecError(
      "payload_too_large",
      `${label} exceeds max ${MUX_MAX_REASON_BYTES} bytes`,
    );
  }
  return decodeUtf8Strict(payload.subarray(2), label);
}

function decodeMuxEnvelopeFrame(
  header: BinaryFrameV1Header,
  payload: Uint8Array,
): MuxEnvelopeFrame {
  if ((header.flags & ~MUX_ENVELOPE_ALLOWED_FLAGS) !== 0) {
    throw new BinaryStreamCodecError(
      "invalid_flags",
      `Unsupported MuxEnvelope flags: 0x${header.flags.toString(16)}`,
    );
  }
  return {
    opcode: BinaryStreamMuxOpcode.MuxEnvelope,
    channelId: header.channelId,
    seq: header.seq,
    payloadKind: (header.flags & MuxEnvelopeFlag.BinaryPayload) !== 0 ? "binary" : "text",
    lowPriority: (header.flags & MuxEnvelopeFlag.LowPriority) !== 0,
    payload,
  };
}

function decodeMuxOpenFrame(header: BinaryFrameV1Header, payloadView: DataView): MuxOpenFrame {
  if (header.flags !== 0) {
    throw new BinaryStreamCodecError("invalid_flags", "MuxOpen requires flags === 0");
  }
  if (header.payloadLength !== 4) {
    throw new BinaryStreamCodecError("invalid_payload", "MuxOpen payload must be 4 bytes");
  }
  return {
    opcode: BinaryStreamMuxOpcode.MuxOpen,
    channelId: header.channelId,
    seq: header.seq,
    initialCreditBytes: payloadView.getUint32(0, false),
  };
}

function decodeMuxCloseFrame(
  header: BinaryFrameV1Header,
  payload: Uint8Array,
  payloadView: DataView,
): MuxCloseFrame {
  if (header.flags !== 0) {
    throw new BinaryStreamCodecError("invalid_flags", "MuxClose requires flags === 0");
  }
  if (header.payloadLength < 2) {
    throw new BinaryStreamCodecError("invalid_payload", "MuxClose payload too short");
  }
  const code = payloadView.getUint16(0, false);
  const reason = decodeMuxReason(payload, "MuxClose reason");
  return {
    opcode: BinaryStreamMuxOpcode.MuxClose,
    channelId: header.channelId,
    seq: header.seq,
    code,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function decodeMuxResetFrame(
  header: BinaryFrameV1Header,
  payload: Uint8Array,
  payloadView: DataView,
): MuxResetFrame {
  if (header.flags !== 0) {
    throw new BinaryStreamCodecError("invalid_flags", "MuxReset requires flags === 0");
  }
  if (header.payloadLength < 2) {
    throw new BinaryStreamCodecError("invalid_payload", "MuxReset payload too short");
  }
  const reasonCode = payloadView.getUint16(0, false);
  if (!isMuxResetReason(reasonCode)) {
    throw new BinaryStreamCodecError(
      "invalid_payload",
      `Unknown MuxReset reasonCode: ${reasonCode}`,
    );
  }
  const reason = decodeMuxReason(payload, "MuxReset reason");
  return {
    opcode: BinaryStreamMuxOpcode.MuxReset,
    channelId: header.channelId,
    seq: header.seq,
    reasonCode,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function decodeMuxCreditFrame(header: BinaryFrameV1Header, payloadView: DataView): MuxCreditFrame {
  if (header.flags !== 0) {
    throw new BinaryStreamCodecError("invalid_flags", "MuxCredit requires flags === 0");
  }
  if (header.payloadLength !== 4) {
    throw new BinaryStreamCodecError("invalid_payload", "MuxCredit payload must be 4 bytes");
  }
  const creditBytes = payloadView.getUint32(0, false);
  if (creditBytes === 0) {
    throw new BinaryStreamCodecError("invalid_payload", "MuxCredit creditBytes must be > 0");
  }
  return {
    opcode: BinaryStreamMuxOpcode.MuxCredit,
    channelId: header.channelId,
    seq: header.seq,
    creditBytes,
  };
}

export function decodeMuxFrame(bytes: Uint8Array): MuxFrame {
  const header = decodeBinaryFrameV1Header(bytes);
  if (!isMuxOpcode(header.opcode)) {
    throw new BinaryStreamCodecError(
      "unknown_opcode",
      `Opcode 0x${header.opcode.toString(16)} is not a mux frame`,
    );
  }
  assertPositiveChannelId(header.channelId);
  const payload = bytes.subarray(BINARY_FRAME_V1_HEADER_BYTES);
  const payloadView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

  switch (header.opcode) {
    case BinaryStreamMuxOpcode.MuxEnvelope:
      return decodeMuxEnvelopeFrame(header, payload);
    case BinaryStreamMuxOpcode.MuxOpen:
      return decodeMuxOpenFrame(header, payloadView);
    case BinaryStreamMuxOpcode.MuxClose:
      return decodeMuxCloseFrame(header, payload, payloadView);
    case BinaryStreamMuxOpcode.MuxReset:
      return decodeMuxResetFrame(header, payload, payloadView);
    case BinaryStreamMuxOpcode.MuxCredit:
      return decodeMuxCreditFrame(header, payloadView);
    default:
      throw new BinaryStreamCodecError(
        "unknown_opcode",
        `Opcode 0x${header.opcode.toString(16)} is not a mux frame`,
      );
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDefaultStreamSeq(frame: BinaryStreamFrameInput): number {
  if (frame.seq !== undefined) {
    return frame.seq;
  }
  if (frame.opcode === BinaryStreamMuxOpcode.AgentStream) {
    const candidate = frame.message.payload.seq;
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 0 &&
      candidate <= MAX_UINT32
    ) {
      return candidate;
    }
  }
  return 0;
}

export function encodeBinaryStreamFrame(frame: BinaryStreamFrameInput): Uint8Array {
  const channelId = frame.channelId ?? 0;
  const seq = resolveDefaultStreamSeq(frame);
  let payloadBytes: Uint8Array;
  try {
    payloadBytes = encodeMsgpack(frame.message.payload, {
      maxBytes: BINARY_FRAME_V1_MAX_PAYLOAD_BYTES,
    });
  } catch (error) {
    if (error instanceof MsgpackCodecError) {
      const code: BinaryStreamCodecErrorCode =
        error.code === "payload_too_large" ? "payload_too_large" : "invalid_payload";
      throw new BinaryStreamCodecError(code, error.message);
    }
    throw error;
  }
  const out = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + payloadBytes.byteLength);
  encodeBinaryFrameV1Header(out, {
    opcode: frame.opcode,
    flags: 0,
    channelId,
    seq,
    payloadLength: payloadBytes.byteLength,
  });
  out.set(payloadBytes, BINARY_FRAME_V1_HEADER_BYTES);
  return out;
}

export function encodeBinaryStreamMessage(
  message: BinaryStreamSessionMessage,
  options?: EncodeBinaryStreamOptions,
): Uint8Array {
  if (message.type === "agent_stream") {
    return encodeBinaryStreamFrame({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      channelId: options?.channelId,
      seq: options?.seq,
      message,
    });
  }
  return encodeBinaryStreamFrame({
    opcode: BinaryStreamMuxOpcode.TimelinePage,
    channelId: options?.channelId,
    seq: options?.seq,
    message,
  });
}

export function decodeBinaryStreamFrame(bytes: Uint8Array): BinaryStreamFrame {
  const header = decodeBinaryFrameV1Header(bytes);
  if (!isBinaryStreamOpcode(header.opcode)) {
    throw new BinaryStreamCodecError(
      "unknown_opcode",
      `Opcode 0x${header.opcode.toString(16)} is not a binary stream frame`,
    );
  }
  if (header.flags !== 0) {
    throw new BinaryStreamCodecError(
      "invalid_flags",
      `Binary stream frame requires flags === 0, got 0x${header.flags.toString(16)}`,
    );
  }
  let payload: unknown;
  try {
    payload = decodeMsgpack(bytes.subarray(BINARY_FRAME_V1_HEADER_BYTES));
  } catch (error) {
    if (error instanceof MsgpackCodecError) {
      const code: BinaryStreamCodecErrorCode =
        error.code === "invalid_utf8" ? "invalid_utf8" : "invalid_payload";
      throw new BinaryStreamCodecError(code, error.message);
    }
    throw error;
  }
  if (!isPlainRecord(payload)) {
    throw new BinaryStreamCodecError(
      "invalid_payload",
      "Binary stream frame payload must decode to a MessagePack map object",
    );
  }
  if (header.opcode === BinaryStreamMuxOpcode.AgentStream) {
    return {
      opcode: BinaryStreamMuxOpcode.AgentStream,
      channelId: header.channelId,
      seq: header.seq,
      message: { type: "agent_stream", payload },
    };
  }
  return {
    opcode: BinaryStreamMuxOpcode.TimelinePage,
    channelId: header.channelId,
    seq: header.seq,
    message: { type: "fetch_agent_timeline_response", payload },
  };
}
