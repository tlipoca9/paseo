import { describe, expect, it } from "vitest";

import {
  BinaryStreamMuxOpcode,
  decodeBinaryFrame,
  encodeBinaryStreamMessage,
  encodeDiffFrame,
  encodeHostRouteFrame,
  encodeMuxFrame,
  encodePluginEventFrame,
  decodeHostRouteFrame,
  DiffOpcode,
  MAX_HOST_ROUTE_ID_BYTES,
  encodeFileTransferFrame,
  encodeTerminalStreamFrame,
  FileTransferOpcode,
  TerminalStreamOpcode,
} from "./index.js";

describe("binary frame demux", () => {
  it("routes terminal frames by opcode", () => {
    expect(
      decodeBinaryFrame(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 7,
          payload: "ls",
        }),
      ),
    ).toEqual({
      kind: "terminal",
      frame: {
        opcode: TerminalStreamOpcode.Input,
        slot: 7,
        payload: new TextEncoder().encode("ls"),
      },
    });
  });

  it("routes file-transfer frames by opcode", () => {
    expect(
      decodeBinaryFrame(
        encodeFileTransferFrame({
          opcode: FileTransferOpcode.FileChunk,
          requestId: "req-upload",
          payload: new TextEncoder().encode("hello"),
        }),
      ),
    ).toEqual({
      kind: "file_transfer",
      frame: {
        opcode: FileTransferOpcode.FileChunk,
        requestId: "req-upload",
        payload: new TextEncoder().encode("hello"),
      },
    });
  });

  it("rejects unknown binary opcodes", () => {
    expect(decodeBinaryFrame(new Uint8Array([0xff, 0]))).toBeNull();
  });
});

describe("host route binary framing", () => {
  it("wraps terminal and file frames unchanged and leaves their direct interpretation intact", () => {
    const frames = [
      encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Input, slot: 7, payload: "echo" }),
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileChunk,
        requestId: "upload",
        payload: new Uint8Array([0, 255, 128, 1]),
      }),
    ];
    for (const payload of frames) {
      const wire = encodeHostRouteFrame("channel", payload);
      const decoded = decodeBinaryFrame(wire);
      expect(decoded).toEqual({ kind: "host_route", frame: { routeId: "channel", payload } });
      expect(wire.subarray(10)).toEqual(payload);
      expect(decodeBinaryFrame(decodeHostRouteFrame(wire)!.payload)).toEqual(
        decodeBinaryFrame(payload),
      );
    }
  });
  it("rejects truncated, oversized identifiers and invalid UTF-8 without throwing", () => {
    for (const bytes of [
      new Uint8Array([0x30]),
      new Uint8Array([0x30, 0, 4, 65]),
      new Uint8Array([0x30, 0, 0]),
      new Uint8Array([0x30, 1, 1]),
      new Uint8Array([0x30, 0, 1, 255]),
    ])
      expect(decodeBinaryFrame(bytes)).toBeNull();
    expect(() =>
      encodeHostRouteFrame("a".repeat(MAX_HOST_ROUTE_ID_BYTES + 1), new Uint8Array()),
    ).toThrow("Invalid host route ID");
  });
});

it.each([
  TerminalStreamOpcode.ReplayBegin,
  TerminalStreamOpcode.ReplayData,
  TerminalStreamOpcode.ReplayEnd,
])("decodes replay opcode %s directly and inside a host route", (opcode) => {
  const payload = new TextEncoder().encode("界 replay");
  const bytes = encodeTerminalStreamFrame({ opcode, slot: 12, payload });
  const expected = { kind: "terminal", frame: { opcode, slot: 12, payload } };
  expect(decodeBinaryFrame(bytes)).toEqual(expected);
  const routed = decodeBinaryFrame(encodeHostRouteFrame("host", bytes));
  expect(routed?.kind).toBe("host_route");
  if (routed?.kind !== "host_route") throw new Error("Missing host route");
  expect(decodeBinaryFrame(routed.frame.payload)).toEqual(expected);
});

describe("Spec 5 mux and stream binary frames demux cleanly alongside all existing opcode families", () => {
  it("routes all 7 binary frame families without opcode conflicts and leaves 0x31 chunked transport untouched", () => {
    const pluginBytes = encodePluginEventFrame("sub-1", new Uint8Array([1, 2, 3]));
    const streamBytes = encodeBinaryStreamMessage({
      type: "agent_stream",
      payload: {
        agentId: "agent-1",
        timestamp: "2026-12-01T10:00:00.000Z",
        seq: 1,
        event: { type: "turn_started", provider: "claude" },
      },
    });
    const muxBytes = encodeMuxFrame({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 5,
      seq: 2,
      payloadKind: "binary",
      payload: streamBytes,
    });
    const diffBytes = encodeDiffFrame({
      opcode: DiffOpcode.End,
      slot: 1,
      revision: 1,
      diffTooLarge: false,
      omitted: [],
      error: null,
    });

    expect(decodeBinaryFrame(pluginBytes)?.kind).toBe("plugin");
    expect(decodeBinaryFrame(diffBytes)?.kind).toBe("diff");
    expect(decodeBinaryFrame(encodeHostRouteFrame("route-1", pluginBytes))?.kind).toBe(
      "host_route",
    );
    expect(decodeBinaryFrame(streamBytes)?.kind).toBe("stream");

    const decodedMux = decodeBinaryFrame(muxBytes);
    expect(decodedMux?.kind).toBe("mux");
    if (
      decodedMux?.kind !== "mux" ||
      decodedMux.frame.opcode !== BinaryStreamMuxOpcode.MuxEnvelope
    ) {
      throw new Error("Expected decoded MuxEnvelope");
    }
    expect(decodeBinaryFrame(decodedMux.frame.payload)).toEqual(decodeBinaryFrame(streamBytes));

    // 0x31 belongs to ChunkedTransport below decodeBinaryFrame, and unassigned 0x37/0x3a..0x3f return null.
    expect(decodeBinaryFrame(new Uint8Array([0x31, 1, 0, 3, 65]))).toBeNull();
    expect(
      decodeBinaryFrame(new Uint8Array([0x37, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    ).toBeNull();
    expect(
      decodeBinaryFrame(new Uint8Array([0x3f, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    ).toBeNull();
  });
});
