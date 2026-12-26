import { describe, expect, it } from "vitest";
import type { AgentStreamMessage, FetchAgentTimelineResponseMessage } from "../messages.js";
import {
  BINARY_FRAME_V1_HEADER_BYTES,
  BINARY_FRAME_V1_VERSION,
  BinaryStreamCodecError,
  BinaryStreamOpcode,
  decodeBinaryStreamFrame,
  decodeBinaryStreamHeader,
  encodeBinaryStreamFrame,
  encodeBinaryStreamHeader,
  encodeBinaryStreamMessage,
  isBinaryStreamOpcode,
  MAX_BINARY_STREAM_PAYLOAD_BYTES,
} from "./binary-stream.js";

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new Error(`Invalid hex string length: ${hex.length}`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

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

/**
 * Golden byte vectors captured verbatim from baseline commit `3805ac6af`
 * (baseline binary stream encoder) to guarantee byte-exact
 * wire compatibility across older and newer endpoints.
 */
const GOLDEN_VECTORS = {
  agentStreamDefault: {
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
            text: "你好世界 🚀\n`code`\u0000",
          },
        },
      },
    } satisfies AgentStreamMessage,
    expectedChannelId: 0,
    expectedSeq: 42,
    hex:
      "38010000000000000000002a000000cb" +
      "86ae737562736372697074696f6e4964a57375625f31a76167656e744964a761" +
      "67656e745f31a974696d657374616d70b8323032362d31322d30315431303a30" +
      "303a30302e3030305aa37365712aa565706f6368a765706f63682d31a5657665" +
      "6e7484a474797065a874696d656c696e65a870726f7669646572a6636c617564" +
      "65a67475726e4964a67475726e2d39a46974656d82a474797065b16173736973" +
      "74616e745f6d657373616765a474657874b9e4bda0e5a5bde4b896e7958c20f0" +
      "9f9a800a60636f64656000",
  },
  agentStreamExplicit: {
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
    expectedChannelId: 7,
    expectedSeq: 0x01020304,
    hex:
      "380100000000000701020304000000a1" +
      "83a76167656e744964a76167656e745f32a974696d657374616d70b832303236" +
      "2d31322d30315431303a30303a30312e3030305aa56576656e7483a474797065" +
      "ae7475726e5f636f6d706c65746564a870726f7669646572a5636f646578a76d" +
      "6574726963739282a56c6162656ca54d6f64656ca576616c7565a76770742d35" +
      "2e3583a56c6162656ca54361636865a576616c7565a3393125a4746f6e65a26f" +
      "6b",
  },
  timelinePageDefault: {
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
          },
        ],
        error: null,
      },
    } satisfies FetchAgentTimelineResponseMessage,
    expectedChannelId: 0,
    expectedSeq: 0,
    hex:
      "390100000000000000000000000001f9" +
      "de0013a9726571756573744964ae7265712d74696d656c696e652d31a7616765" +
      "6e744964a76167656e745f31a56167656e74c0a9646972656374696f6ea47461" +
      "696caa70726f6a656374696f6ea970726f6a6563746564a565706f6368a76570" +
      "6f63682d37a57265736574c2ab7374616c65437572736f72c2a3676170c2a677" +
      "696e646f7783a66d696e53657101a66d617853657102a76e65787453657103ab" +
      "7374617274437572736f7282a565706f6368a765706f63682d37a373657101a9" +
      "656e64437572736f7282a565706f6368a765706f63682d37a373657102a86861" +
      "734f6c646572c3a86861734e65776572c2ab6d6572676557696e646f77c3ab72" +
      "65746972656d656e74739182a373657102ad72657469726546726f6d53657101" +
      "b56163746976655365676d656e74537461727453657101a7656e747269657391" +
      "87a870726f7669646572a6636c61756465a46974656d82a474797065b1617373" +
      "697374616e745f6d657373616765a474657874aa48656c6c6f20f09f8c8da974" +
      "696d657374616d70b8323032362d31322d30315431303a30303a30302e303030" +
      "5aa8736571537461727401a6736571456e6401af736f7572636553657152616e" +
      "6765739182a8737461727453657101a6656e6453657101a9636f6c6c61707365" +
      "6491af617373697374616e745f6d65726765a56572726f72c0",
  },
  timelinePageExplicit: {
    message: {
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: "req-2",
        agentId: "agent_9",
        agent: null,
        direction: "before",
        projection: "projected",
        epoch: "ep-2",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
        mergeWindow: false,
        retirements: [],
        activeSegmentStartSeq: 1,
        entries: [],
        error: null,
      },
    } satisfies FetchAgentTimelineResponseMessage,
    expectedChannelId: 3,
    expectedSeq: 99,
    hex:
      "39010000000000030000006300000102" +
      "de0013a9726571756573744964a57265712d32a76167656e744964a76167656e" +
      "745f39a56167656e74c0a9646972656374696f6ea66265666f7265aa70726f6a" +
      "656374696f6ea970726f6a6563746564a565706f6368a465702d32a572657365" +
      "74c2ab7374616c65437572736f72c2a3676170c2a677696e646f7783a66d696e" +
      "53657100a66d617853657100a76e65787453657101ab7374617274437572736f" +
      "72c0a9656e64437572736f72c0a86861734f6c646572c2a86861734e65776572" +
      "c2ab6d6572676557696e646f77c2ab7265746972656d656e747390b561637469" +
      "76655365676d656e74537461727453657101a7656e747269657390a56572726f" +
      "72c0",
  },
} as const;

describe("binary stream golden baseline wire compatibility (3805ac6af)", () => {
  it("matches baseline bytes and decodes 0x38 agent_stream with default channelId and seq", () => {
    const vector = GOLDEN_VECTORS.agentStreamDefault;
    const encoded = encodeBinaryStreamFrame({
      opcode: BinaryStreamOpcode.AgentStream,
      message: vector.message,
    });
    expect(bytesToHex(encoded)).toBe(vector.hex);

    const encodedViaHelper = encodeBinaryStreamMessage(vector.message);
    expect(bytesToHex(encodedViaHelper)).toBe(vector.hex);

    const decoded = decodeBinaryStreamFrame(hexToBytes(vector.hex));
    expect(decoded).toEqual({
      opcode: BinaryStreamOpcode.AgentStream,
      channelId: vector.expectedChannelId,
      seq: vector.expectedSeq,
      message: vector.message,
    });
  });

  it("matches baseline bytes and decodes 0x38 agent_stream with explicit channelId and seq", () => {
    const vector = GOLDEN_VECTORS.agentStreamExplicit;
    const encoded = encodeBinaryStreamMessage(vector.message, {
      channelId: vector.expectedChannelId,
      seq: vector.expectedSeq,
    });
    expect(bytesToHex(encoded)).toBe(vector.hex);

    const decoded = decodeBinaryStreamFrame(hexToBytes(vector.hex));
    expect(decoded).toEqual({
      opcode: BinaryStreamOpcode.AgentStream,
      channelId: vector.expectedChannelId,
      seq: vector.expectedSeq,
      message: vector.message,
    });
  });

  it("matches baseline bytes and decodes 0x39 timeline page with default header", () => {
    const vector = GOLDEN_VECTORS.timelinePageDefault;
    const encoded = encodeBinaryStreamMessage(vector.message);
    expect(bytesToHex(encoded)).toBe(vector.hex);

    const decoded = decodeBinaryStreamFrame(hexToBytes(vector.hex));
    expect(decoded).toEqual({
      opcode: BinaryStreamOpcode.TimelinePage,
      channelId: vector.expectedChannelId,
      seq: vector.expectedSeq,
      message: vector.message,
    });
  });

  it("matches baseline bytes and decodes 0x39 timeline page with explicit channelId and seq", () => {
    const vector = GOLDEN_VECTORS.timelinePageExplicit;
    const encoded = encodeBinaryStreamFrame({
      opcode: BinaryStreamOpcode.TimelinePage,
      channelId: vector.expectedChannelId,
      seq: vector.expectedSeq,
      message: vector.message,
    });
    expect(bytesToHex(encoded)).toBe(vector.hex);

    const decoded = decodeBinaryStreamFrame(hexToBytes(vector.hex));
    expect(decoded).toEqual({
      opcode: BinaryStreamOpcode.TimelinePage,
      channelId: vector.expectedChannelId,
      seq: vector.expectedSeq,
      message: vector.message,
    });
  });
});

describe("binary stream header & opcode helpers", () => {
  it("recognizes only 0x38 and 0x39 as binary stream opcodes", () => {
    expect(isBinaryStreamOpcode(0x38)).toBe(true);
    expect(isBinaryStreamOpcode(0x39)).toBe(true);
    expect(isBinaryStreamOpcode(undefined)).toBe(false);
    expect(isBinaryStreamOpcode(0x30)).toBe(false);
    expect(isBinaryStreamOpcode(0x31)).toBe(false);
    expect(isBinaryStreamOpcode(0x32)).toBe(false);
    expect(isBinaryStreamOpcode(0x37)).toBe(false);
    expect(isBinaryStreamOpcode(0x3a)).toBe(false);
  });

  it("encodes and decodes 16-byte big-endian headers at boundary values", () => {
    const wire = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES);
    encodeBinaryStreamHeader(wire, {
      opcode: BinaryStreamOpcode.TimelinePage,
      flags: 0x1234,
      channelId: 0xdeadbeef,
      seq: 0x01020304,
      payloadLength: MAX_BINARY_STREAM_PAYLOAD_BYTES,
    });
    expect(Array.from(wire)).toEqual([
      0x39, 1, 0x12, 0x34, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0x04, 0x00, 0x00, 0x00,
    ]);
    expect(decodeBinaryStreamHeader(wire, { verifyPayloadLength: false })).toEqual({
      opcode: BinaryStreamOpcode.TimelinePage,
      version: BINARY_FRAME_V1_VERSION,
      flags: 0x1234,
      channelId: 0xdeadbeef,
      seq: 0x01020304,
      payloadLength: MAX_BINARY_STREAM_PAYLOAD_BYTES,
    });
  });

  it("handles non-zero byteOffset Uint8Array slices accurately", () => {
    const vector = GOLDEN_VECTORS.agentStreamDefault;
    const raw = hexToBytes(vector.hex);
    const padded = new Uint8Array(raw.byteLength + 10);
    padded.fill(0xaa);
    padded.set(raw, 5);
    const slice = padded.subarray(5, 5 + raw.byteLength);
    expect(decodeBinaryStreamFrame(slice).message).toEqual(vector.message);
  });

  it("respects explicit seq=0 even when agent_stream payload.seq is non-zero", () => {
    const encoded = encodeBinaryStreamMessage(GOLDEN_VECTORS.agentStreamDefault.message, {
      seq: 0,
    });
    const decoded = decodeBinaryStreamFrame(encoded);
    expect(decoded.seq).toBe(0);
    expect(decoded.channelId).toBe(0);
  });
});

describe("binary stream error codes", () => {
  const minimalAgentStream: AgentStreamMessage = {
    type: "agent_stream",
    payload: {
      agentId: "agent_1",
      timestamp: "2026-12-01T10:00:00.000Z",
      event: { type: "turn_started", provider: "claude" },
    },
  };

  it.each([
    { name: "empty buffer", bytes: new Uint8Array([]), code: "truncated_header" as const },
    {
      name: "15-byte truncated header",
      bytes: new Uint8Array(15).fill(0x38),
      code: "truncated_header" as const,
    },
    {
      name: "version 0",
      bytes: new Uint8Array([0x38, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unsupported_version" as const,
    },
    {
      name: "future version 2",
      bytes: new Uint8Array([0x39, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unsupported_version" as const,
    },
    {
      name: "host route opcode 0x30",
      bytes: new Uint8Array([0x30, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unknown_opcode" as const,
    },
    {
      name: "retired mux opcode 0x32",
      bytes: new Uint8Array([0x32, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      code: "unknown_opcode" as const,
    },
    {
      name: "payloadLength exceeds 64 MiB cap by 1 byte",
      bytes: new Uint8Array([0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x04, 0x00, 0x00, 0x01]),
      code: "payload_too_large" as const,
    },
    {
      name: "payloadLength larger than actual buffer",
      bytes: new Uint8Array([0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0x80]),
      code: "length_mismatch" as const,
    },
    {
      name: "payloadLength smaller than actual buffer",
      bytes: new Uint8Array([0x39, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x80, 0x00]),
      code: "length_mismatch" as const,
    },
    {
      name: "non-zero flags on v1 stream frame",
      bytes: new Uint8Array([0x38, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x80]),
      code: "invalid_flags" as const,
    },
    {
      name: "non-object MessagePack payload (integer 42)",
      bytes: new Uint8Array([0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 42]),
      code: "invalid_payload" as const,
    },
    {
      name: "non-object MessagePack payload (array)",
      bytes: new Uint8Array([0x39, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x90]),
      code: "invalid_payload" as const,
    },
    {
      name: "truncated MessagePack map",
      bytes: new Uint8Array([0x39, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0x81, 0xa1]),
      code: "invalid_payload" as const,
    },
    {
      name: "invalid UTF-8 inside MessagePack map",
      bytes: new Uint8Array([
        0x38, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0x81, 0xa1, 0x61, 0xa1, 0xff,
      ]),
      code: "invalid_utf8" as const,
    },
  ])("decode rejects $name with $code", ({ bytes, code }) => {
    expectCodecError(() => decodeBinaryStreamFrame(bytes), code);
  });

  it("encode rejects invalid header fields, unknown opcode, and unencodable payloads", () => {
    expectCodecError(
      () =>
        encodeBinaryStreamHeader(new Uint8Array(15), {
          opcode: BinaryStreamOpcode.AgentStream,
          flags: 0,
          channelId: 0,
          seq: 0,
          payloadLength: 0,
        }),
      "truncated_header",
    );

    const headerBuf = new Uint8Array(BINARY_FRAME_V1_HEADER_BYTES);
    expectCodecError(
      () =>
        encodeBinaryStreamHeader(headerBuf, {
          opcode: 0x32 as BinaryStreamOpcode,
          flags: 0,
          channelId: 0,
          seq: 0,
          payloadLength: 0,
        }),
      "unknown_opcode",
    );
    expectCodecError(
      () =>
        encodeBinaryStreamHeader(headerBuf, {
          opcode: BinaryStreamOpcode.AgentStream,
          flags: 0x10000,
          channelId: 0,
          seq: 0,
          payloadLength: 0,
        }),
      "invalid_flags",
    );
    expectCodecError(
      () =>
        encodeBinaryStreamHeader(headerBuf, {
          opcode: BinaryStreamOpcode.AgentStream,
          flags: 0,
          channelId: 0,
          seq: 0,
          payloadLength: MAX_BINARY_STREAM_PAYLOAD_BYTES + 1,
        }),
      "payload_too_large",
    );

    expectCodecError(
      () => encodeBinaryStreamMessage(minimalAgentStream, { channelId: -1 }),
      "invalid_channel_id",
    );
    expectCodecError(
      () => encodeBinaryStreamMessage(minimalAgentStream, { channelId: 0x1_0000_0000 }),
      "invalid_channel_id",
    );
    expectCodecError(
      () => encodeBinaryStreamMessage(minimalAgentStream, { seq: -1 }),
      "invalid_seq",
    );
    expectCodecError(
      () => encodeBinaryStreamMessage(minimalAgentStream, { seq: 1.5 }),
      "invalid_seq",
    );
    expectCodecError(
      () =>
        encodeBinaryStreamFrame({
          opcode: 0x32 as typeof BinaryStreamOpcode.AgentStream,
          message: minimalAgentStream,
        }),
      "unknown_opcode",
    );

    const circularPayload: Record<string, unknown> = { agentId: "a" };
    circularPayload.self = circularPayload;
    expectCodecError(
      () =>
        encodeBinaryStreamFrame({
          opcode: BinaryStreamOpcode.AgentStream,
          message: {
            type: "agent_stream",
            payload: circularPayload as unknown as AgentStreamMessage["payload"],
          },
        }),
      "invalid_payload",
    );
  });
});
