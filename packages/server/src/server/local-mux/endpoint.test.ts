import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  BinaryStreamMuxOpcode,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeMuxFrame,
  MuxResetReason,
  type MuxFrame,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { TerminalStreamOpcode } from "@getpaseo/protocol/binary-frames/terminal-wire";
import { PluginFrameOpcode } from "@getpaseo/protocol/binary-frames/plugin";
import { LocalMuxEndpoint, type VirtualMuxSocket } from "./endpoint.js";

class FakePhysicalSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly sentFrames: Array<string | Uint8Array> = [];
  readonly closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = [];

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void): void {
    const normalized = typeof data === "string" ? data : new Uint8Array(data);
    this.sentFrames.push(normalized);
    callback?.();
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  receiveFrame(data: string | Uint8Array): void {
    this.emit("message", typeof data === "string" ? data : Buffer.from(data));
  }

  decodedMuxFrames(): MuxFrame[] {
    const decoded: MuxFrame[] = [];
    for (const frame of this.sentFrames) {
      if (typeof frame === "string") {
        continue;
      }
      decoded.push(decodeMuxFrame(frame));
    }
    return decoded;
  }
}

function createHarness(options?: { softLimitBytes?: number; hardLimitBytes?: number }) {
  const physical = new FakePhysicalSocket();
  const admitted = new Map<number, VirtualMuxSocket>();
  let endpointClosed = false;

  const endpoint = new LocalMuxEndpoint({
    physicalSocket: physical,
    admitChannel: (socket) => {
      admitted.set(socket.channelId, socket);
    },
    onClose: () => {
      endpointClosed = true;
    },
    softLimitBytes: options?.softLimitBytes,
    hardLimitBytes: options?.hardLimitBytes,
  });

  return {
    physical,
    admitted,
    endpoint,
    isEndpointClosed: () => endpointClosed,
  };
}

describe("LocalMuxEndpoint", () => {
  it("sends bootstrap channel 1 server_info plain and wraps subsequent traffic in MuxEnvelope", async () => {
    const { physical, endpoint } = createHarness();
    const ch1 = endpoint.openBootstrapChannel();

    await ch1.send(
      '{"type":"session","message":{"type":"status","payload":{"status":"server_info"}}}',
    );
    await ch1.send('{"type":"pong"}');

    const pluginPayload = new Uint8Array([
      PluginFrameOpcode.Event,
      1,
      0x41,
      0x00,
      0x00,
      0xde,
      0xad,
    ]);
    await ch1.send(pluginPayload);

    expect(physical.sentFrames[0]).toBe(
      '{"type":"session","message":{"type":"status","payload":{"status":"server_info"}}}',
    );

    const muxFrames = physical.decodedMuxFrames();
    expect(muxFrames).toHaveLength(2);
    expect(muxFrames[0]).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 1,
      payloadKind: "text",
      lowPriority: false,
    });
    if (muxFrames[0]?.opcode === BinaryStreamMuxOpcode.MuxEnvelope) {
      expect(decodeMuxTextPayload(muxFrames[0].payload)).toBe('{"type":"pong"}');
    }
    expect(muxFrames[1]).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 1,
      payloadKind: "binary",
      lowPriority: false,
    });
    if (muxFrames[1]?.opcode === BinaryStreamMuxOpcode.MuxEnvelope) {
      expect(Array.from(muxFrames[1].payload)).toEqual(Array.from(pluginPayload));
    }
  });

  it("multiplexes 24 isolated logical channels over one physical socket and closes single channels cleanly", async () => {
    const { physical, admitted, endpoint } = createHarness();
    const ch1 = endpoint.openBootstrapChannel();
    admitted.set(1, ch1);
    const receivedByChannel = new Map<number, Array<string | Uint8Array>>();

    function trackChannel(socket: VirtualMuxSocket): void {
      const messages: Array<string | Uint8Array> = [];
      receivedByChannel.set(socket.channelId, messages);
      socket.on("message", (data: unknown) => {
        messages.push(typeof data === "string" ? data : new Uint8Array(data as Buffer));
      });
    }

    trackChannel(ch1);
    for (let channelId = 2; channelId <= 24; channelId += 1) {
      physical.receiveFrame(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxOpen,
          channelId,
          initialCreditBytes: 4 * 1024 * 1024,
        }),
      );
      const channel = admitted.get(channelId);
      expect(channel).not.toBeUndefined();
      trackChannel(channel!);
    }

    expect(endpoint.channelCount).toBe(24);

    // Send distinct text and binary frames to channel 7 and channel 24.
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 7,
        payloadKind: "text",
        payload: '{"channel":7}',
      }),
    );
    const binaryFrame = new Uint8Array([PluginFrameOpcode.Input, 2, 0x69, 0x64, 0xfe, 0xed]);
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 24,
        payloadKind: "binary",
        payload: binaryFrame,
      }),
    );

    expect(receivedByChannel.get(7)).toEqual(['{"channel":7}']);
    expect(receivedByChannel.get(24)).toEqual([binaryFrame]);
    expect(receivedByChannel.get(1)).toEqual([]);

    // Closing channel 7 via MuxClose closes only channel 7.
    let closed7 = false;
    let closed24 = false;
    admitted.get(7)!.on("close", () => {
      closed7 = true;
    });
    admitted.get(24)!.on("close", () => {
      closed24 = true;
    });

    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxClose,
        channelId: 7,
        code: 1000,
        reason: "client closed",
      }),
    );

    expect(closed7).toBe(true);
    expect(closed24).toBe(false);
    expect(endpoint.channelCount).toBe(23);
    expect(physical.readyState).toBe(1);
  });

  it("enforces per-channel soft pause and hard reset without head-of-line blocking sibling channels", async () => {
    const { physical, admitted } = createHarness({
      softLimitBytes: 1024,
      hardLimitBytes: 4096,
    });

    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId: 2,
        initialCreditBytes: 1024,
      }),
    );
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId: 3,
        initialCreditBytes: 1024,
      }),
    );

    const slow = admitted.get(2)!;
    const healthy = admitted.get(3)!;

    function makeLowPriorityChunk(byteLength: number, fill: number): Uint8Array {
      const bytes = new Uint8Array(byteLength);
      bytes.fill(fill);
      bytes[0] = TerminalStreamOpcode.Output;
      return bytes;
    }

    // Fill slow channel's 1024-byte soft window.
    await slow.send(makeLowPriorityChunk(1024, 1));
    expect(physical.decodedMuxFrames()).toHaveLength(1);

    // Next low-priority frame on slow channel pauses instead of writing immediately.
    let secondCompleted = false;
    const secondSend = slow.send(makeLowPriorityChunk(1024, 2)).then(() => {
      secondCompleted = true;
      return undefined;
    });
    await Promise.resolve();
    expect(secondCompleted).toBe(false);
    expect(physical.decodedMuxFrames()).toHaveLength(1);

    // Healthy sibling channel sends immediately without being blocked by slow channel.
    await healthy.send('{"type":"pong"}');
    expect(physical.decodedMuxFrames()).toHaveLength(2);
    expect(physical.decodedMuxFrames()[1]).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 3,
      payloadKind: "text",
    });

    // Credit replenishment flushes the paused frame on slow channel.
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxCredit,
        channelId: 2,
        creditBytes: 1024,
      }),
    );
    await secondSend;
    expect(secondCompleted).toBe(true);

    // Now overflow slow channel past 4096-byte hard limit without credit.
    let slowClosed = false;
    slow.on("close", () => {
      slowClosed = true;
    });

    const p1 = slow.send(makeLowPriorityChunk(1024, 3));
    const p2 = slow.send(makeLowPriorityChunk(1024, 4));
    const p3 = slow.send(makeLowPriorityChunk(1024, 5));
    const overflow = slow.send(makeLowPriorityChunk(1024, 6));

    const settled = await Promise.allSettled([p1, p2, p3, overflow]);
    expect(settled.every((item) => item.status === "rejected")).toBe(true);
    expect(slowClosed).toBe(true);
    expect(slow.readyState).toBe(3);

    const lastFrame = physical.decodedMuxFrames().at(-1);
    expect(lastFrame).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxReset,
      channelId: 2,
      reasonCode: MuxResetReason.BackpressureLimitExceeded,
    });

    // Healthy sibling channel and physical socket remain completely unaffected.
    expect(physical.readyState).toBe(1);
    expect(healthy.readyState).toBe(1);
    await healthy.send('{"type":"still-alive"}');
    expect(physical.decodedMuxFrames().at(-1)).toMatchObject({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: 3,
    });
  });

  it("emits MuxCredit back to sender when inbound channel payload bytes cross threshold and closes all channels on physical disconnect", () => {
    const { physical, admitted, endpoint, isEndpointClosed } = createHarness({
      softLimitBytes: 1024,
      hardLimitBytes: 4096,
    });

    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId: 2,
        initialCreditBytes: 1024,
      }),
    );
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId: 3,
        initialCreditBytes: 1024,
      }),
    );

    // 256 bytes is 1/4 of 1024-byte soft window -> triggers MuxCredit replenishment.
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 2,
        payloadKind: "binary",
        payload: new Uint8Array(256),
      }),
    );

    expect(physical.decodedMuxFrames()).toContainEqual({
      opcode: BinaryStreamMuxOpcode.MuxCredit,
      channelId: 2,
      seq: 0,
      creditBytes: 256,
    });

    const closedIds: number[] = [];
    for (const [id, socket] of admitted) {
      socket.on("close", () => closedIds.push(id));
    }

    physical.close(1006, "daemon restart");
    expect(closedIds.sort((a, b) => a - b)).toEqual([2, 3]);
    expect(endpoint.channelCount).toBe(0);
    expect(isEndpointClosed()).toBe(true);
  });

  it("buffers early MuxEnvelope frames until async channel admission completes", async () => {
    const physical = new FakePhysicalSocket();
    const received: string[] = [];
    let finishAdmit: (() => void) | null = null;

    const endpoint = new LocalMuxEndpoint({
      physicalSocket: physical,
      admitChannel: async (socket) => {
        await new Promise<void>((resolve) => {
          finishAdmit = resolve;
        });
        socket.on("message", (data: unknown) => {
          received.push(String(data));
        });
      },
    });
    expect(endpoint.channelCount).toBe(0);

    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxOpen,
        channelId: 2,
        initialCreditBytes: 1024,
      }),
    );
    physical.receiveFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxEnvelope,
        channelId: 2,
        payloadKind: "text",
        payload: '{"type":"hello"}',
      }),
    );

    expect(received).toEqual([]);
    finishAdmit!();
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual(['{"type":"hello"}']);
  });
});
