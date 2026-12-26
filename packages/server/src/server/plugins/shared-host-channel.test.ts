import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  SharedHostFrameChannel,
  SharedHostFrameDecoder,
  encodeSharedHostFrame,
} from "./shared-host-channel.js";
import {
  isSharedHostMessage,
  isSharedHostRequest,
  type SharedHostMessage,
  type SharedHostRequest,
} from "./shared-host-protocol.js";

function encodeSamples(samples: ReadonlyArray<SharedHostRequest | SharedHostMessage>): Buffer {
  const wireBuffers: Buffer[] = [];
  for (const sample of samples) {
    const encoded = encodeSharedHostFrame(sample);
    wireBuffers.push(encoded.prefix);
    if (encoded.binary && encoded.binary.byteLength > 0) {
      wireBuffers.push(
        Buffer.from(encoded.binary.buffer, encoded.binary.byteOffset, encoded.binary.byteLength),
      );
    }
  }
  return Buffer.concat(wireBuffers);
}

function decodeFragmented(combined: Buffer, stepSizes: readonly number[]): unknown[] {
  const decoded: unknown[] = [];
  const decoder = new SharedHostFrameDecoder((message) => {
    decoded.push(message);
  });
  let offset = 0;
  let stepIndex = 0;
  while (offset < combined.length) {
    const step = stepSizes[stepIndex % stepSizes.length] ?? 1024;
    stepIndex += 1;
    decoder.push(combined.subarray(offset, Math.min(combined.length, offset + step)));
    offset += step;
  }
  return decoded;
}

function expectUint8Array(value: unknown): Uint8Array {
  expect(value).toBeInstanceOf(Uint8Array);
  if (!(value instanceof Uint8Array)) {
    throw new Error("Expected Uint8Array");
  }
  return value;
}

describe("shared-host binary frame codec", () => {
  it("round-trips JSON messages, undefined outputs, and all top-level Uint8Array fields across fragmented chunks", () => {
    const bytecode = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const bigPayload = new Uint8Array(256 * 1024);
    for (let i = 0; i < bigPayload.length; i += 1) {
      bigPayload[i] = i & 0xff;
    }
    const emptyBytes = new Uint8Array(0);

    const samples: Array<SharedHostRequest | SharedHostMessage> = [
      {
        type: "host.ready",
        pid: 1234,
        runtimeKind: "node",
        nodeVersion: "26.12.1",
        runtimeAbiVersion: "abi:test",
      },
      {
        type: "compartment.open",
        slotId: "slot-1",
        pluginId: "demo",
        request: {
          type: "initialize",
          pluginId: "demo",
          bundle: "export default () => () => {};",
          appVersion: "0.18.2",
          pluginDirectory: "/tmp/demo",
        },
        serverBytecode: bytecode,
      },
      {
        type: "compartment.message",
        slotId: "slot-1",
        payload: {
          type: "result",
          requestId: "req-undef",
          output: undefined,
        },
      },
      {
        type: "compartment.message",
        slotId: "slot-1",
        payload: {
          type: "subscription.event",
          subscriptionId: "sub-1",
          event: bigPayload,
        },
      },
      {
        type: "compartment.message",
        slotId: "slot-1",
        payload: {
          type: "invoke",
          requestId: "req-bin",
          method: "upload",
          input: emptyBytes,
        },
      },
      {
        type: "compartment.message",
        slotId: "slot-1",
        payload: {
          type: "paseo_frame",
          isBinary: true,
          data: new Uint8Array([0x20, 0x01, 0x61, 0xff]),
        },
      },
      {
        type: "compartment.log",
        slotId: "slot-1",
        stream: "stderr",
        chunk: new Uint8Array([0x68, 0x69]),
      },
    ];

    const combined = encodeSamples(samples);
    // Feed in uneven chunks (including tiny 3-byte splits across header boundaries and 17 KiB splits inside payloads).
    const decoded = decodeFragmented(combined, [3, 5, 11, 17 * 1024, 2, 19 * 1024, 7]);

    expect(decoded).toHaveLength(samples.length);
    expect(decoded[0]).toEqual(samples[0]);

    const openDecoded = decoded[1];
    expect(isSharedHostRequest(openDecoded) && openDecoded.type === "compartment.open").toBe(true);
    const openReq = openDecoded as Extract<SharedHostRequest, { type: "compartment.open" }>;
    expect([...expectUint8Array(openReq.serverBytecode)]).toEqual([...bytecode]);

    const undefDecoded = decoded[2];
    expect(isSharedHostMessage(undefDecoded) && undefDecoded.type === "compartment.message").toBe(
      true,
    );
    const undefMsg = undefDecoded as Extract<SharedHostMessage, { type: "compartment.message" }>;
    expect(undefMsg.payload).toEqual({
      type: "result",
      requestId: "req-undef",
      output: undefined,
    });
    expect("output" in undefMsg.payload).toBe(true);

    const bigDecoded = decoded[3];
    expect(isSharedHostMessage(bigDecoded) && bigDecoded.type === "compartment.message").toBe(true);
    const bigMsg = bigDecoded as Extract<SharedHostMessage, { type: "compartment.message" }>;
    expect(bigMsg.payload.type).toBe("subscription.event");
    const bigEvent = expectUint8Array(
      (bigMsg.payload as { type: "subscription.event"; event: unknown }).event,
    );
    expect(bigEvent.byteLength).toBe(bigPayload.byteLength);
    expect(bigEvent.buffer.byteLength - bigEvent.byteLength).toBeLessThanOrEqual(1024);
    expect(bigEvent[0]).toBe(0);
    expect(bigEvent[bigEvent.length - 1]).toBe(0xff);

    const emptyDecoded = decoded[4];
    expect(isSharedHostRequest(emptyDecoded) && emptyDecoded.type === "compartment.message").toBe(
      true,
    );
    const emptyReq = emptyDecoded as Extract<SharedHostRequest, { type: "compartment.message" }>;
    expect(emptyReq.payload.type).toBe("invoke");
    const emptyInput = expectUint8Array(
      (emptyReq.payload as { type: "invoke"; input: unknown }).input,
    );
    expect(emptyInput.byteLength).toBe(0);

    const frameDecoded = decoded[5];
    expect(isSharedHostMessage(frameDecoded) && frameDecoded.type === "compartment.message").toBe(
      true,
    );
    const frameMsg = frameDecoded as Extract<SharedHostMessage, { type: "compartment.message" }>;
    expect(frameMsg.payload.type).toBe("paseo_frame");
    const frameData = expectUint8Array(
      (frameMsg.payload as { type: "paseo_frame"; data: unknown }).data,
    );
    expect([...frameData]).toEqual([0x20, 0x01, 0x61, 0xff]);

    const logDecoded = decoded[6];
    expect(isSharedHostMessage(logDecoded) && logDecoded.type === "compartment.log").toBe(true);
    const logMsg = logDecoded as Extract<SharedHostMessage, { type: "compartment.log" }>;
    expect([...expectUint8Array(logMsg.chunk)]).toEqual([0x68, 0x69]);
  });

  it("delivers bidirectional frames and honors write backpressure over Node streams", async () => {
    const parentToChild = new PassThrough({ highWaterMark: 16 * 1024 });
    const childToParent = new PassThrough({ highWaterMark: 16 * 1024 });

    const parentReceived: unknown[] = [];
    const childReceived: unknown[] = [];

    const parentChannel = new SharedHostFrameChannel({
      readable: childToParent,
      writable: parentToChild,
      onMessage: (message) => parentReceived.push(message),
    });
    const childChannel = new SharedHostFrameChannel({
      readable: parentToChild,
      writable: childToParent,
      onMessage: (message) => childReceived.push(message),
    });

    await new Promise<void>((resolve, reject) => {
      parentChannel.send({ type: "host.shutdown" } satisfies SharedHostRequest, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      childChannel.send(
        {
          type: "compartment.message",
          slotId: "s1",
          payload: {
            type: "subscription.event",
            subscriptionId: "sub",
            event: new Uint8Array(64 * 1024).fill(9),
          },
        } satisfies SharedHostMessage,
        (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        },
      );
    });

    expect(childReceived).toEqual([{ type: "host.shutdown" }]);
    expect(parentReceived).toHaveLength(1);
    parentChannel.close();
    childChannel.close();
  });

  it("enforces separate 16 MiB header and 128 MiB binary frame limits", () => {
    const decoder = new SharedHostFrameDecoder(() => undefined);

    const oversizeHeader = Buffer.alloc(8);
    oversizeHeader.writeUInt32BE(16 * 1024 * 1024 + 1, 0);
    oversizeHeader.writeUInt32BE(0, 4);
    expect(() => decoder.push(oversizeHeader)).toThrow(RangeError);

    const decoder2 = new SharedHostFrameDecoder(() => undefined);
    const oversizeBinary = Buffer.alloc(8);
    oversizeBinary.writeUInt32BE(2, 0);
    oversizeBinary.writeUInt32BE(128 * 1024 * 1024 + 1, 4);
    expect(() => decoder2.push(oversizeBinary)).toThrow(RangeError);
  });

  it("settles blocked-writer send callbacks exactly once on drain and does not double-settle on close", async () => {
    const readable = new PassThrough();
    const writable = new PassThrough({ highWaterMark: 1024 });
    // Pause writable's readable side so writes exceed highWaterMark and return false.
    writable.pause();

    const channel = new SharedHostFrameChannel({
      readable,
      writable,
      onMessage: () => undefined,
    });

    let callbackCount = 0;
    let callbackError: Error | null = null;
    const drained = channel.send(
      {
        type: "compartment.message",
        slotId: "s1",
        payload: {
          type: "subscription.event",
          subscriptionId: "sub",
          event: new Uint8Array(4 * 1024).fill(7),
        },
      } satisfies SharedHostMessage,
      (error) => {
        callbackCount += 1;
        callbackError = error;
      },
    );
    expect(drained).toBe(false);
    expect(callbackCount).toBe(0);

    // Drain the stream so writable emits "drain".
    writable.resume();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(callbackCount).toBe(1);
    expect(callbackError).toBeNull();

    // Closing afterward must not invoke the settled callback a second time.
    channel.close();
    expect(callbackCount).toBe(1);
  });

  it("emits Truncated shared host frame at EOF error BEFORE close on partial 3B header or partial body, and stays silent on clean EOF", async () => {
    // 1. Partial 3-byte header at EOF
    const headerEvents: string[] = [];
    const headerIn = new PassThrough();
    const headerOut = new PassThrough();
    const headerChannel = new SharedHostFrameChannel({
      readable: headerIn,
      writable: headerOut,
      onMessage: () => undefined,
      onError: (err) => headerEvents.push(`error:${err.message}`),
      onClose: () => headerEvents.push("close"),
    });
    headerIn.write(Buffer.from([0x00, 0x00, 0x01]));
    headerIn.end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(headerEvents).toEqual(["error:Truncated shared host frame at EOF", "close"]);
    headerChannel.close();

    // 2. Partial binary body at EOF
    const bodyEvents: string[] = [];
    const bodyIn = new PassThrough();
    const bodyOut = new PassThrough();
    const bodyChannel = new SharedHostFrameChannel({
      readable: bodyIn,
      writable: bodyOut,
      onMessage: () => undefined,
      onError: (err) => bodyEvents.push(`error:${err.message}`),
      onClose: () => bodyEvents.push("close"),
    });
    const encoded = encodeSharedHostFrame({
      type: "compartment.log",
      slotId: "s1",
      stream: "stdout",
      chunk: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    } satisfies SharedHostMessage);
    bodyIn.write(encoded.prefix);
    bodyIn.write(encoded.binary!.subarray(0, 3));
    bodyIn.end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(bodyEvents).toEqual(["error:Truncated shared host frame at EOF", "close"]);
    bodyChannel.close();

    // 3. Clean EOF at exact frame boundary emits ONLY close (no error)
    const cleanEvents: string[] = [];
    const cleanIn = new PassThrough();
    const cleanOut = new PassThrough();
    const cleanChannel = new SharedHostFrameChannel({
      readable: cleanIn,
      writable: cleanOut,
      onMessage: () => cleanEvents.push("message"),
      onError: (err) => cleanEvents.push(`error:${err.message}`),
      onClose: () => cleanEvents.push("close"),
    });
    const full = encodeSharedHostFrame({ type: "host.shutdown" } satisfies SharedHostRequest);
    cleanIn.write(full.prefix);
    cleanIn.end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cleanEvents).toEqual(["message", "close"]);
    cleanChannel.close();
  });
});
