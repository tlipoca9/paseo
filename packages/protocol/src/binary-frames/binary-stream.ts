import type { AgentStreamMessage, FetchAgentTimelineResponseMessage } from "../messages.js";
import { decodeMsgpack, encodeMsgpack, MsgpackCodecError } from "./msgpack.js";

/**
 * Binary framing for high-frequency outbound session frames (`agent_stream` and
 * `fetch_agent_timeline_response`).
 *
 * Wire format (16-byte big-endian header + MessagePack map body):
 * `[opcode:u8][version:u8][flags:u16BE][channelId:u32BE][seq:u32BE][payloadLength:u32BE]`
 */
export const BINARY_FRAME_V1_VERSION = 1;
export const BINARY_FRAME_V1_HEADER_BYTES = 16;
export const MAX_BINARY_STREAM_PAYLOAD_BYTES = 64 * 1024 * 1024;

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

export const BinaryStreamOpcode = {
  /** High-frequency `agent_stream` outbound session message (MessagePack payload). */
  AgentStream: 0x38,
  /** High-frequency `fetch_agent_timeline_response` outbound session message (MessagePack payload). */
  TimelinePage: 0x39,
} as const;

export type BinaryStreamOpcode = (typeof BinaryStreamOpcode)[keyof typeof BinaryStreamOpcode];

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

export type BinaryStreamSessionMessage = AgentStreamMessage | FetchAgentTimelineResponseMessage;

export interface AgentStreamBinaryFrameInput {
  readonly opcode: typeof BinaryStreamOpcode.AgentStream;
  readonly channelId?: number;
  readonly seq?: number;
  readonly message: AgentStreamMessage;
}

export interface TimelinePageBinaryFrameInput {
  readonly opcode: typeof BinaryStreamOpcode.TimelinePage;
  readonly channelId?: number;
  readonly seq?: number;
  readonly message: FetchAgentTimelineResponseMessage;
}

export type BinaryStreamFrameInput = AgentStreamBinaryFrameInput | TimelinePageBinaryFrameInput;

export interface AgentStreamBinaryFrame {
  readonly opcode: typeof BinaryStreamOpcode.AgentStream;
  readonly channelId: number;
  readonly seq: number;
  readonly message: {
    readonly type: "agent_stream";
    readonly payload: Record<string, unknown>;
  };
}

export interface TimelinePageBinaryFrame {
  readonly opcode: typeof BinaryStreamOpcode.TimelinePage;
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

export interface BinaryStreamHeaderInput {
  readonly opcode: BinaryStreamOpcode;
  readonly flags: number;
  readonly channelId: number;
  readonly seq: number;
  readonly payloadLength: number;
}

export interface BinaryStreamHeader extends BinaryStreamHeaderInput {
  readonly version: typeof BINARY_FRAME_V1_VERSION;
}

export interface DecodeBinaryStreamHeaderOptions {
  readonly verifyPayloadLength?: boolean;
}

export function isBinaryStreamOpcode(value: number | undefined): value is BinaryStreamOpcode {
  return value === BinaryStreamOpcode.AgentStream || value === BinaryStreamOpcode.TimelinePage;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDefaultStreamSeq(frame: BinaryStreamFrameInput): number {
  if (frame.seq !== undefined) {
    return frame.seq;
  }
  if (frame.opcode === BinaryStreamOpcode.AgentStream) {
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

export function encodeBinaryStreamHeader(
  out: Uint8Array,
  header: BinaryStreamHeaderInput,
): DataView {
  if (out.byteLength < BINARY_FRAME_V1_HEADER_BYTES) {
    throw new BinaryStreamCodecError(
      "truncated_header",
      `Output buffer must be at least ${BINARY_FRAME_V1_HEADER_BYTES} bytes`,
    );
  }
  if (!isBinaryStreamOpcode(header.opcode)) {
    throw new BinaryStreamCodecError("unknown_opcode", `Unknown opcode: ${header.opcode}`);
  }
  assertUint16(header.flags, "invalid_flags", "flags");
  assertUint32(header.channelId, "invalid_channel_id", "channelId");
  assertUint32(header.seq, "invalid_seq", "seq");
  if (
    !Number.isInteger(header.payloadLength) ||
    header.payloadLength < 0 ||
    header.payloadLength > MAX_BINARY_STREAM_PAYLOAD_BYTES
  ) {
    throw new BinaryStreamCodecError(
      "payload_too_large",
      `Payload length ${header.payloadLength} exceeds max ${MAX_BINARY_STREAM_PAYLOAD_BYTES}`,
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

export function decodeBinaryStreamHeader(
  bytes: Uint8Array,
  options?: DecodeBinaryStreamHeaderOptions,
): BinaryStreamHeader {
  if (bytes.byteLength < BINARY_FRAME_V1_HEADER_BYTES) {
    throw new BinaryStreamCodecError(
      "truncated_header",
      `Expected at least ${BINARY_FRAME_V1_HEADER_BYTES} bytes, got ${bytes.byteLength}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const opcode = view.getUint8(0);
  if (!isBinaryStreamOpcode(opcode)) {
    throw new BinaryStreamCodecError(
      "unknown_opcode",
      `Unknown binary stream opcode: 0x${opcode.toString(16)}`,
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
  if (payloadLength > MAX_BINARY_STREAM_PAYLOAD_BYTES) {
    throw new BinaryStreamCodecError(
      "payload_too_large",
      `Header payloadLength ${payloadLength} exceeds max ${MAX_BINARY_STREAM_PAYLOAD_BYTES}`,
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

export function encodeBinaryStreamFrame(frame: BinaryStreamFrameInput): Uint8Array {
  if (!isBinaryStreamOpcode(frame.opcode)) {
    throw new BinaryStreamCodecError(
      "unknown_opcode",
      `Unknown binary stream opcode: ${String(frame.opcode)}`,
    );
  }
  const channelId = frame.channelId ?? 0;
  const seq = resolveDefaultStreamSeq(frame);
  assertUint32(channelId, "invalid_channel_id", "channelId");
  assertUint32(seq, "invalid_seq", "seq");

  let payloadBytes: Uint8Array;
  try {
    payloadBytes = encodeMsgpack(frame.message.payload, {
      maxBytes: MAX_BINARY_STREAM_PAYLOAD_BYTES,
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
  encodeBinaryStreamHeader(out, {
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
      opcode: BinaryStreamOpcode.AgentStream,
      channelId: options?.channelId,
      seq: options?.seq,
      message,
    });
  }
  return encodeBinaryStreamFrame({
    opcode: BinaryStreamOpcode.TimelinePage,
    channelId: options?.channelId,
    seq: options?.seq,
    message,
  });
}

export function decodeBinaryStreamFrame(bytes: Uint8Array): BinaryStreamFrame {
  const header = decodeBinaryStreamHeader(bytes);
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
  if (header.opcode === BinaryStreamOpcode.AgentStream) {
    return {
      opcode: BinaryStreamOpcode.AgentStream,
      channelId: header.channelId,
      seq: header.seq,
      message: { type: "agent_stream", payload },
    };
  }
  return {
    opcode: BinaryStreamOpcode.TimelinePage,
    channelId: header.channelId,
    seq: header.seq,
    message: { type: "fetch_agent_timeline_response", payload },
  };
}
