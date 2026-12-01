import { describe, expect, it } from "vitest";
import type { AgentStreamMessage, FetchAgentTimelineResponseMessage } from "../messages.js";
import {
  BINARY_FRAME_V1_HEADER_BYTES,
  BINARY_FRAME_V1_MAX_PAYLOAD_BYTES,
  BINARY_FRAME_V1_VERSION,
  BinaryStreamCodecError,
  BinaryStreamMuxOpcode,
  decodeBinaryFrameV1Header,
  decodeBinaryStreamFrame,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeBinaryFrameV1Header,
  encodeBinaryStreamFrame,
  encodeBinaryStreamMessage,
  encodeMuxFrame,
  MUX_MAX_REASON_BYTES,
  MuxEnvelopeFlag,
  MuxResetReason,
} from "./stream-mux.js";

function expectCodecError(fn: () => unknown, code: BinaryStreamCodecError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BinaryStreamCodecError);
  if (!(caught instanceof BinaryStreamCodecError)) {
    throw new Error(`Expected BinaryStreamCodecError(${code})`);
  }
  expect(caught.code).toBe(code);
}

describe("binary frame v1 16-byte big-endian header", () => {
  it.each([
    {
      name: "minimum values",
      header: {
        opcode: BinaryStreamMuxOpcode.AgentStream,
        flags: 0,
        channelId: 0,
        seq: 0,
        payloadLength: 0,
      },
      expectedBytes: [0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      name: "big-endian byte order and max unsigned header fields",
      header: {
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        flags: 0x1234,
        channelId: 0xdeadbeef,
        seq: 0x01020304,
        payloadLength: BINARY_FRAME_V1_MAX_PAYLOAD_BYTES,
      },
      expectedBytes: [
        0x32, 1, 0x12, 0x34, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0x04, 0x00, 0x00, 0x00,
      ],
    },
  ])("encodes and decodes $name with exact wire layout", ({ header, expectedBytes }) => {
    const wire = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES);
    encodeBinaryFrameV1Header(wire, header);
    expect(Array.from(wire)).toEqual(expectedBytes);

    // Build a view with matching length for zero-payload case; for 64 MiB boundary verify header parser directly.
    if (header.payloadLength === 0) {
      expect(decodeBinaryFrameV1Header(wire)).toEqual({
        opcode: header.opcode,
        version: BINARY_FRAME_V1_VERSION,
        flags: header.flags,
        channelId: header.channelId,
        seq: header.seq,
        payloadLength: 0,
      });
    } else {
      expect(decodeBinaryFrameV1Header(wire, { verifyPayloadLength: false })).toEqual({
        opcode: header.opcode,
        version: BINARY_FRAME_V1_VERSION,
        flags: header.flags,
        channelId: header.channelId,
        seq: header.seq,
        payloadLength: BINARY_FRAME_V1_MAX_PAYLOAD_BYTES,
      });
    }
  });

  it.each([
    { name: "empty buffer", bytes: new Uint8Array([]), code: "truncated_header" as const },
    {
      name: "15-byte truncated header",
      bytes: new Uint8Array(15).fill(0x32),
      code: "truncated_header" as const,
    },
    {
      name: "version 0",
      bytes: new Uint8Array([0x32, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unsupported_version" as const,
    },
    {
      name: "future version 2",
      bytes: new Uint8Array([0x38, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unsupported_version" as const,
    },
    {
      name: "opcode outside 0x32-0x3f (0x30 host route)",
      bytes: new Uint8Array([0x30, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unknown_opcode" as const,
    },
    {
      name: "opcode outside 0x32-0x3f (0x31 chunked transport)",
      bytes: new Uint8Array([0x31, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unknown_opcode" as const,
    },
    {
      name: "payloadLength exceeds 64 MiB cap by 1 byte",
      bytes: new Uint8Array([0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x04, 0x00, 0x00, 0x01]),
      code: "payload_too_large" as const,
    },
    {
      name: "payloadLength larger than actual buffer",
      bytes: new Uint8Array([0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 1, 2]),
      code: "length_mismatch" as const,
    },
    {
      name: "payloadLength smaller than actual buffer",
      bytes: new Uint8Array([0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2]),
      code: "length_mismatch" as const,
    },
  ])("rejects invalid header: $name", ({ bytes, code }) => {
    expectCodecError(() => decodeBinaryFrameV1Header(bytes), code);
  });

  it("rejects out-of-range header fields on encode", () => {
    const buf = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES);
    expectCodecError(
      () =>
        encodeBinaryFrameV1Header(buf, {
          opcode: BinaryStreamMuxOpcode.AgentStream,
          flags: 0x10000,
          channelId: 0,
          seq: 0,
          payloadLength: 0,
        }),
      "invalid_flags",
    );
    expectCodecError(
      () =>
        encodeBinaryFrameV1Header(buf, {
          opcode: BinaryStreamMuxOpcode.AgentStream,
          flags: 0,
          channelId: -1,
          seq: 0,
          payloadLength: 0,
        }),
      "invalid_channel_id",
    );
    expectCodecError(
      () =>
        encodeBinaryFrameV1Header(buf, {
          opcode: BinaryStreamMuxOpcode.AgentStream,
          flags: 0,
          channelId: 0,
          seq: 0x1_0000_0000,
          payloadLength: 0,
        }),
      "invalid_seq",
    );
    expectCodecError(
      () =>
        encodeBinaryFrameV1Header(buf, {
          opcode: BinaryStreamMuxOpcode.AgentStream,
          flags: 0,
          channelId: 0,
          seq: 0,
          payloadLength: BINARY_FRAME_V1_MAX_PAYLOAD_BYTES + 1,
        }),
      "payload_too_large",
    );
  });
});

describe("mux control and envelope frames (0x32-0x36)", () => {
  it("round-trips MuxEnvelope binary payload as a zero-copy view", () => {
    const inner = new Uint8Array([0x20, 0x03, 0x66, 0x6f, 0x6f, 0xff, 0x00]);
    const wire = encodeMuxFrame({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 42,
      seq: 7,
      payloadKind: "binary",
      lowPriority: true,
      payload: inner,
    });
    expect(wire[0]).toBe(BinaryStreamMuxOpcode.MuxEnvelope);
    expect(wire[1]).toBe(BINARY_FRAME_V1_VERSION);
    expect(new DataView(wire.buffer, wire.byteOffset, wire.byteLength).getUint16(2, false)).toBe(
      MuxEnvelopeFlag.BinaryPayload | MuxEnvelopeFlag.LowPriority,
    );

    const decoded = decodeMuxFrame(wire);
    expect(decoded).toEqual({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 42,
      seq: 7,
      payloadKind: "binary",
      lowPriority: true,
      payload: inner,
    });
    if (decoded.opcode !== BinaryStreamMuxOpcode.MuxEnvelope) {
      throw new Error("Expected MuxEnvelope");
    }
    // Zero-copy view shares the backing ArrayBuffer.
    expect(decoded.payload.buffer).toBe(wire.buffer);
    expect(decoded.payload.byteOffset).toBe(BINARY_FRAME_V1_HEADER_BYTES);
  });

  it("round-trips MuxEnvelope text payload with UTF-8 edge cases", () => {
    const text = '{"type":"hello","note":"你好🚀\\u0000"}';
    const wire = encodeMuxFrame({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 1,
      payloadKind: "text",
      payload: text,
    });
    const decoded = decodeMuxFrame(wire);
    expect(decoded.opcode).toBe(BinaryStreamMuxOpcode.MuxEnvelope);
    if (decoded.opcode !== BinaryStreamMuxOpcode.MuxEnvelope) {
      throw new Error("Expected MuxEnvelope");
    }
    expect(decoded.payloadKind).toBe("text");
    expect(decoded.lowPriority).toBe(false);
    expect(decodeMuxTextPayload(decoded.payload)).toBe(text);
  });

  it.each([
    {
      name: "MuxOpen",
      frame: {
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId: 1,
        seq: 1,
        initialCreditBytes: 4 * 1024 * 1024,
      },
    },
    {
      name: "MuxClose without reason",
      frame: {
        opcode: BinaryStreamMuxOpcode.MuxClose,
        channelId: 9,
        seq: 2,
        code: 1000,
      },
    },
    {
      name: "MuxClose with UTF-8 reason",
      frame: {
        opcode: BinaryStreamMuxOpcode.MuxClose,
        channelId: 9,
        seq: 3,
        code: 1001,
        reason: "窗口已关闭 👋",
      },
    },
    {
      name: "MuxReset backpressure limit",
      frame: {
        opcode: BinaryStreamMuxOpcode.MuxReset,
        channelId: 12,
        seq: 4,
        reasonCode: MuxResetReason.BackpressureLimitExceeded,
        reason: "channel exceeded 64 MiB hard limit",
      },
    },
    {
      name: "MuxCredit window update",
      frame: {
        opcode: BinaryStreamMuxOpcode.MuxCredit,
        channelId: 0xffffffff,
        seq: 5,
        creditBytes: 1024 * 1024,
      },
    },
  ])("round-trips $name", ({ frame }) => {
    const wire = encodeMuxFrame(frame);
    expect(decodeMuxFrame(wire)).toEqual(frame);
  });

  it("rejects invalid mux frame semantics", () => {
    expectCodecError(
      () =>
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxOpen,
          channelId: 0,
          initialCreditBytes: 1024,
        }),
      "invalid_channel_id",
    );
    expectCodecError(
      () =>
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxCredit,
          channelId: 1,
          creditBytes: 0,
        }),
      "invalid_payload",
    );
    expectCodecError(
      () =>
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxClose,
          channelId: 1,
          code: 1000,
          reason: "x".repeat(MUX_MAX_REASON_BYTES + 1),
        }),
      "payload_too_large",
    );

    // Invalid flags bit on MuxEnvelope (bit 2 is unassigned).
    const badFlags = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES);
    encodeBinaryFrameV1Header(badFlags, {
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      flags: 0x0004,
      channelId: 1,
      seq: 0,
      payloadLength: 0,
    });
    expectCodecError(() => decodeMuxFrame(badFlags), "invalid_flags");

    // Invalid UTF-8 in MuxClose reason.
    const badUtf8Close = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 4);
    encodeBinaryFrameV1Header(badUtf8Close, {
      opcode: BinaryStreamMuxOpcode.MuxClose,
      flags: 0,
      channelId: 1,
      seq: 0,
      payloadLength: 4,
    });
    new DataView(badUtf8Close.buffer).setUint16(BINARY_FRAME_V1_HEADER_BYTES, 1000, false);
    badUtf8Close[BINARY_FRAME_V1_HEADER_BYTES + 2] = 0xc3;
    badUtf8Close[BINARY_FRAME_V1_HEADER_BYTES + 3] = 0x28;
    expectCodecError(() => decodeMuxFrame(badUtf8Close), "invalid_utf8");

    // Invalid UTF-8 via decodeMuxTextPayload.
    expectCodecError(() => decodeMuxTextPayload(new Uint8Array([0xff, 0xfe])), "invalid_utf8");

    // Unknown MuxReset reasonCode.
    const badReset = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 2);
    encodeBinaryFrameV1Header(badReset, {
      opcode: BinaryStreamMuxOpcode.MuxReset,
      flags: 0,
      channelId: 1,
      seq: 0,
      payloadLength: 2,
    });
    new DataView(badReset.buffer).setUint16(BINARY_FRAME_V1_HEADER_BYTES, 99, false);
    expectCodecError(() => decodeMuxFrame(badReset), "invalid_payload");
  });
});

describe("high-frequency binary stream frames (0x38 agent_stream & 0x39 timeline page)", () => {
  it.each([
    {
      name: "assistant_message delta with UTF-8 CJK, emoji, NUL, and code quotes",
      message: {
        type: "agent_stream",
        payload: {
          subscriptionId: "sub_1",
          agentId: "agent_1",
          timestamp: "2026-12-01T10:00:00.000Z",
          seq: 42,
          epoch: "epoch-1",
          event: {
            type: "timeline",
            provider: "claude",
            turnId: "turn-9",
            item: {
              type: "assistant_message",
              text: '你好世界 🚀\n```ts\nconst s = "quote\\n\\u0000";\n```\n👨‍👩‍👧‍👦 e\u0301',
            },
          },
        },
      } satisfies AgentStreamMessage,
    },
    {
      name: "turn_completed with metrics and optional fields omitted",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent_2",
          timestamp: "2026-12-01T10:00:01.000Z",
          event: {
            type: "turn_completed",
            provider: "codex",
            metrics: [
              { label: "Model", value: "gpt-5.5" },
              { label: "Cache", value: "91%", tone: "ok" },
            ],
          },
        },
      } satisfies AgentStreamMessage,
    },
    {
      name: "fetch_agent_timeline_response with entries, retirements, cursors, and null agent",
      message: {
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: "req-timeline-1",
          agentId: "agent_1",
          agent: null,
          direction: "tail",
          projection: "projected",
          epoch: "epoch-7",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
          startCursor: { epoch: "epoch-7", seq: 1 },
          endCursor: { epoch: "epoch-7", seq: 2 },
          hasOlder: true,
          hasNewer: false,
          mergeWindow: true,
          retirements: [{ seq: 2, retireFromSeq: 1 }],
          activeSegmentStartSeq: 1,
          entries: [
            {
              provider: "claude",
              item: { type: "assistant_message", text: "Hello 🌍" },
              timestamp: "2026-12-01T10:00:00.000Z",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
              collapsed: ["assistant_merge"],
              turnId: undefined,
            },
            {
              provider: "codex",
              item: {
                type: "tool_call",
                callId: "call-1",
                name: "shell",
                status: "completed",
                error: null,
                detail: { type: "shell", command: "echo 'hi'", output: "hi\n", exitCode: 0 },
              },
              timestamp: "2026-12-01T10:00:01.000Z",
              seqStart: 2,
              seqEnd: 2,
              sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
              collapsed: [],
              turnMetrics: [{ label: "Tokens", value: "120" }],
            },
          ],
          error: null,
        },
      } satisfies FetchAgentTimelineResponseMessage,
    },
  ])("round-trips $name identically to JSON", ({ message }) => {
    const wire = encodeBinaryStreamMessage(message, { channelId: 3, seq: 99 });
    const expectedOpcode =
      message.type === "agent_stream"
        ? BinaryStreamMuxOpcode.AgentStream
        : BinaryStreamMuxOpcode.TimelinePage;
    expect(wire[0]).toBe(expectedOpcode);
    expect(wire[1]).toBe(BINARY_FRAME_V1_VERSION);

    const decoded = decodeBinaryStreamFrame(wire);
    expect(decoded.opcode).toBe(expectedOpcode);
    expect(decoded.channelId).toBe(3);
    expect(decoded.seq).toBe(99);
    const jsonEquivalent: unknown = JSON.parse(JSON.stringify(message));
    expect(decoded.message).toEqual(jsonEquivalent);
  });

  it("populates header seq from agent_stream payload.seq by default", () => {
    const message: AgentStreamMessage = {
      type: "agent_stream",
      payload: {
        agentId: "agent_1",
        timestamp: "2026-12-01T10:00:00.000Z",
        seq: 1234,
        event: { type: "turn_started", provider: "claude" },
      },
    };
    const wire = encodeBinaryStreamFrame({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      message,
    });
    const decoded = decodeBinaryStreamFrame(wire);
    expect(decoded.seq).toBe(1234);
    expect(decoded.channelId).toBe(0);
    expect(decoded.message).toEqual(message);
  });

  it("rejects corrupted MessagePack, non-object payload, invalid UTF-8, and non-zero flags on stream frames", () => {
    // Non-object MessagePack payload (integer 42).
    const nonObject = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 1);
    encodeBinaryFrameV1Header(nonObject, {
      opcode: BinaryStreamMuxOpcode.AgentStream,
      flags: 0,
      channelId: 0,
      seq: 0,
      payloadLength: 1,
    });
    nonObject[BINARY_FRAME_V1_HEADER_BYTES] = 42;
    expectCodecError(() => decodeBinaryStreamFrame(nonObject), "invalid_payload");

    // Truncated MessagePack payload.
    const truncated = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 2);
    encodeBinaryFrameV1Header(truncated, {
      opcode: BinaryStreamMuxOpcode.TimelinePage,
      flags: 0,
      channelId: 0,
      seq: 0,
      payloadLength: 2,
    });
    truncated[BINARY_FRAME_V1_HEADER_BYTES] = 0x81; // map of 1 entry, missing key/value
    truncated[BINARY_FRAME_V1_HEADER_BYTES + 1] = 0xa1;
    expectCodecError(() => decodeBinaryStreamFrame(truncated), "invalid_payload");

    // Invalid UTF-8 inside MessagePack payload.
    const badUtf8 = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 5);
    encodeBinaryFrameV1Header(badUtf8, {
      opcode: BinaryStreamMuxOpcode.AgentStream,
      flags: 0,
      channelId: 0,
      seq: 0,
      payloadLength: 5,
    });
    badUtf8.set([0x81, 0xa1, 0x61, 0xa1, 0xff], BINARY_FRAME_V1_HEADER_BYTES);
    expectCodecError(() => decodeBinaryStreamFrame(badUtf8), "invalid_utf8");

    // Non-zero flags on v1 AgentStream.
    const badFlags = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES + 1);
    encodeBinaryFrameV1Header(badFlags, {
      opcode: BinaryStreamMuxOpcode.AgentStream,
      flags: 1,
      channelId: 0,
      seq: 0,
      payloadLength: 1,
    });
    badFlags[BINARY_FRAME_V1_HEADER_BYTES] = 0x80;
    expectCodecError(() => decodeBinaryStreamFrame(badFlags), "invalid_flags");
  });
});
