import { describe, expect, it } from "vitest";
import {
  BinaryStreamCodecError,
  BinaryStreamMuxOpcode,
  decodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import type { WSOutboundMessage } from "../messages.js";
import {
  isBinaryStreamEligibleMessage,
  tryEncodeBinaryStreamSessionMessage,
} from "./stream-encoding.js";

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
    expect(decodedStream.opcode).toBe(BinaryStreamMuxOpcode.AgentStream);
    expect(decodedStream.seq).toBe(7);
    expect(decodedStream.message).toEqual(SAMPLE_AGENT_STREAM.message);

    const timelineBytes = tryEncodeBinaryStreamSessionMessage(SAMPLE_TIMELINE_RESPONSE);
    expect(timelineBytes).toBeInstanceOf(Uint8Array);
    const decodedTimeline = decodeBinaryStreamFrame(timelineBytes!);
    expect(decodedTimeline.opcode).toBe(BinaryStreamMuxOpcode.TimelinePage);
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
});
