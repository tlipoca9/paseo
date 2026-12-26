import { describe, expect, it, vi } from "vitest";
import {
  BinaryStreamCodecError,
  BinaryStreamOpcode,
  decodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/binary-stream";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { BINARY_STREAM_ENCODING_V1 } from "@getpaseo/protocol/transport-negotiation";
import type { WSOutboundMessage } from "./messages.js";
import {
  createBinaryStreamDispatcher,
  isBinaryStreamEligibleMessage,
  tryEncodeBinaryStreamSessionMessage,
} from "./binary-stream-encoding.js";

const SAMPLE_AGENT_STREAM: WSOutboundMessage = {
  type: "session",
  message: {
    type: "agent_stream",
    payload: {
      agentId: "agent-1",
      timestamp: "2026-12-01T00:00:00.000Z",
      seq: 7,
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "assistant_message",
          text: "hello binary stream",
        },
      },
    },
  },
};

const SAMPLE_TIMELINE_RESPONSE: WSOutboundMessage = {
  type: "session",
  message: {
    type: "fetch_agent_timeline_response",
    payload: {
      requestId: "req-1",
      agentId: "agent-1",
      agent: null,
      direction: "tail",
      projection: "canonical",
      epoch: "ep-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 0, maxSeq: 0, nextSeq: 0 },
      startCursor: null,
      endCursor: null,
      hasOlder: false,
      hasNewer: false,
      entries: [],
      error: null,
    },
  },
};

describe("binary stream outbound encoding", () => {
  it("encodes agent_stream (0x38) and fetch_agent_timeline_response (0x39) into binary frames", () => {
    expect(isBinaryStreamEligibleMessage(SAMPLE_AGENT_STREAM)).toBe(true);
    expect(isBinaryStreamEligibleMessage(SAMPLE_TIMELINE_RESPONSE)).toBe(true);
    expect(isBinaryStreamEligibleMessage({ type: "pong" })).toBe(false);

    const streamBytes = tryEncodeBinaryStreamSessionMessage(SAMPLE_AGENT_STREAM);
    expect(streamBytes).toBeInstanceOf(Uint8Array);
    const decodedStream = decodeBinaryStreamFrame(streamBytes!);
    expect(decodedStream.opcode).toBe(BinaryStreamOpcode.AgentStream);
    expect(decodedStream.seq).toBe(7);
    expect(decodedStream.message).toEqual(SAMPLE_AGENT_STREAM.message);

    const timelineBytes = tryEncodeBinaryStreamSessionMessage(SAMPLE_TIMELINE_RESPONSE);
    expect(timelineBytes).toBeInstanceOf(Uint8Array);
    const decodedTimeline = decodeBinaryStreamFrame(timelineBytes!);
    expect(decodedTimeline.opcode).toBe(BinaryStreamOpcode.TimelinePage);
    expect(decodedTimeline.message).toEqual(SAMPLE_TIMELINE_RESPONSE.message);
  });

  it("falls back to JSON (returns null) when payload exceeds 64 MiB (payload_too_large)", () => {
    const result = tryEncodeBinaryStreamSessionMessage(SAMPLE_TIMELINE_RESPONSE, () => {
      throw new BinaryStreamCodecError("payload_too_large", "Payload exceeds 64 MiB");
    });
    expect(result).toBeNull();
  });

  it("rethrows non-size codec errors instead of swallowing them", () => {
    const throwInvalidPayload = () => {
      throw new BinaryStreamCodecError("invalid_payload", "Unencodable value");
    };
    expect(() =>
      tryEncodeBinaryStreamSessionMessage(SAMPLE_AGENT_STREAM, throwInvalidPayload),
    ).toThrow("Unencodable value");
  });

  it("dispatches binary frames to binary-v1 sockets and JSON text to legacy sockets independently", () => {
    const dispatcher = createBinaryStreamDispatcher();
    const logger = { warn: vi.fn() };
    const binarySocket = { id: "bin" };
    const legacySocket = { id: "json" };

    expect(
      dispatcher.setSocketEncoding(binarySocket, {
        [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1,
      }),
    ).toBe(BINARY_STREAM_ENCODING_V1);
    expect(dispatcher.setSocketEncoding(legacySocket, {})).toBe("json");

    const deliveries = dispatcher.prepareDeliveries(
      [binarySocket, legacySocket],
      SAMPLE_AGENT_STREAM,
      logger,
    );
    expect(deliveries).toHaveLength(2);
    expect(deliveries?.[0]?.ws).toBe(binarySocket);
    expect(deliveries?.[0]?.payload).toBeInstanceOf(Uint8Array);
    expect(deliveries?.[1]?.ws).toBe(legacySocket);
    expect(typeof deliveries?.[1]?.payload).toBe("string");

    // Non-eligible control messages always serialize as JSON for all sockets.
    const pongDeliveries = dispatcher.prepareDeliveries(
      [binarySocket, legacySocket],
      { type: "pong" },
      logger,
    );
    expect(pongDeliveries).toHaveLength(2);
    expect(pongDeliveries?.every((d) => typeof d.payload === "string")).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
