import type { Readable, Writable } from "node:stream";

const FRAME_HEADER_BYTES = 8;
const MAX_FRAME_HEADER_JSON_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_BINARY_BYTES = 128 * 1024 * 1024;

type BinaryFieldTag =
  | "serverBytecode"
  | "chunk"
  | "payload.data"
  | "payload.input"
  | "payload.output"
  | "payload.event";

type UndefinedFieldTag = "payload.output" | "payload.input" | "payload.event";

interface EncodedEnvelope {
  m: unknown;
  b?: BinaryFieldTag;
  u?: UndefinedFieldTag;
}

export interface EncodedSharedHostFrame {
  prefix: Buffer;
  binary: Uint8Array | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyRecordWithout(
  record: Record<string, unknown>,
  omittedKey: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== omittedKey) copy[key] = value;
  }
  return copy;
}

interface ExtractedFrameParts {
  envelope: EncodedEnvelope;
  binary: Uint8Array | null;
}

function extractTopLevelBinary(
  message: Record<string, unknown>,
  field: "serverBytecode" | "chunk",
): ExtractedFrameParts | null {
  const value = message[field];
  if (!(value instanceof Uint8Array)) return null;
  return {
    envelope: {
      m: copyRecordWithout(message, field),
      b: field,
    },
    binary: value,
  };
}

function extractPayloadField(
  message: Record<string, unknown>,
  payload: Record<string, unknown>,
  field: "data" | "input" | "output" | "event",
  preserveUndefined: boolean,
): ExtractedFrameParts | null {
  const value = payload[field];
  if (value instanceof Uint8Array) {
    return {
      envelope: {
        m: { ...message, payload: copyRecordWithout(payload, field) },
        b: `payload.${field}`,
      },
      binary: value,
    };
  }
  if (preserveUndefined && field !== "data" && field in payload && value === undefined) {
    return {
      envelope: {
        m: { ...message, payload: copyRecordWithout(payload, field) },
        u: `payload.${field}`,
      },
      binary: null,
    };
  }
  return null;
}

function extractCompartmentPayload(
  message: Record<string, unknown>,
  payload: Record<string, unknown>,
): ExtractedFrameParts | null {
  switch (payload.type) {
    case "paseo_frame":
      return extractPayloadField(message, payload, "data", false);
    case "invoke":
      return extractPayloadField(message, payload, "input", true);
    case "subscribe":
      return extractPayloadField(message, payload, "input", false);
    case "result":
      return extractPayloadField(message, payload, "output", true);
    case "subscription.event":
      return extractPayloadField(message, payload, "event", true);
    default:
      return null;
  }
}

function extractBinaryAndUndefined(message: unknown): ExtractedFrameParts {
  if (!isPlainObject(message)) {
    return { envelope: { m: message }, binary: null };
  }

  let extracted: ExtractedFrameParts | null = null;
  if (message.type === "compartment.open") {
    extracted = extractTopLevelBinary(message, "serverBytecode");
  } else if (message.type === "compartment.log") {
    extracted = extractTopLevelBinary(message, "chunk");
  } else if (message.type === "compartment.message" && isPlainObject(message.payload)) {
    extracted = extractCompartmentPayload(message, message.payload);
  }

  return extracted ?? { envelope: { m: message }, binary: null };
}

function attachBinaryAndUndefined(
  envelope: Record<string, unknown>,
  binary: Uint8Array | null,
): unknown {
  const message = envelope.m;
  const binaryTag = envelope.b;
  const undefinedTag = envelope.u;

  if (!isPlainObject(message)) return message;

  if (binaryTag === "serverBytecode") {
    message.serverBytecode = binary ?? new Uint8Array(0);
    return message;
  }
  if (binaryTag === "chunk") {
    message.chunk = binary ?? new Uint8Array(0);
    return message;
  }

  if (isPlainObject(message.payload)) {
    const payload = message.payload;
    if (binaryTag === "payload.data") {
      payload.data = binary ?? new Uint8Array(0);
    } else if (binaryTag === "payload.input") {
      payload.input = binary ?? new Uint8Array(0);
    } else if (binaryTag === "payload.output") {
      payload.output = binary ?? new Uint8Array(0);
    } else if (binaryTag === "payload.event") {
      payload.event = binary ?? new Uint8Array(0);
    }

    if (undefinedTag === "payload.output") {
      payload.output = undefined;
    } else if (undefinedTag === "payload.input") {
      payload.input = undefined;
    } else if (undefinedTag === "payload.event") {
      payload.event = undefined;
    }
  }

  return message;
}

export function encodeSharedHostFrame(message: unknown): EncodedSharedHostFrame {
  const { envelope, binary } = extractBinaryAndUndefined(message);
  const headerJson = JSON.stringify(envelope);
  const headerByteLength = Buffer.byteLength(headerJson, "utf8");
  const binaryByteLength = binary ? binary.byteLength : 0;

  const prefix = Buffer.allocUnsafe(FRAME_HEADER_BYTES + headerByteLength);
  prefix.writeUInt32BE(headerByteLength, 0);
  prefix.writeUInt32BE(binaryByteLength, 4);
  prefix.write(headerJson, FRAME_HEADER_BYTES, headerByteLength, "utf8");

  return {
    prefix,
    binary,
  };
}

export class SharedHostFrameDecoder {
  private readonly onMessage: (message: unknown) => void;
  private readonly chunks: Buffer[] = [];
  private headOffset = 0;
  private bufferedBytes = 0;
  private headerLength = -1;
  private binaryLength = -1;
  private pendingEnvelope: Record<string, unknown> | null = null;
  private pendingBinary: Uint8Array | null = null;
  private pendingBinaryFilled = 0;

  constructor(onMessage: (message: unknown) => void) {
    this.onMessage = onMessage;
  }

  push(chunk: Buffer | Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.chunks.push(buffer);
    this.bufferedBytes += buffer.length;
    this.drain();
  }

  private drain(): void {
    while (true) {
      if (this.pendingBinary !== null) {
        if (this.bufferedBytes === 0) return;
        const remaining = this.pendingBinary.byteLength - this.pendingBinaryFilled;
        const toCopy = Math.min(remaining, this.bufferedBytes);
        this.copyBytesInto(this.pendingBinary, this.pendingBinaryFilled, toCopy);
        this.pendingBinaryFilled += toCopy;
        if (this.pendingBinaryFilled < this.pendingBinary.byteLength) return;

        const envelope = this.pendingEnvelope;
        const binary = this.pendingBinary;
        this.pendingEnvelope = null;
        this.pendingBinary = null;
        this.pendingBinaryFilled = 0;
        this.headerLength = -1;
        this.binaryLength = -1;
        if (envelope) {
          this.onMessage(attachBinaryAndUndefined(envelope, binary));
        }
        continue;
      }

      if (this.headerLength < 0) {
        if (this.bufferedBytes < FRAME_HEADER_BYTES) return;
        const headerBytes = this.readExactBuffer(FRAME_HEADER_BYTES);
        const headerLength = headerBytes.readUInt32BE(0);
        const binaryLength = headerBytes.readUInt32BE(4);
        if (headerLength > MAX_FRAME_HEADER_JSON_BYTES || binaryLength > MAX_FRAME_BINARY_BYTES) {
          throw new RangeError(
            `Shared host frame exceeds limits (header=${headerLength}, binary=${binaryLength})`,
          );
        }
        this.headerLength = headerLength;
        this.binaryLength = binaryLength;
      }

      if (this.bufferedBytes < this.headerLength) return;
      const headerJson = this.readExactUtf8(this.headerLength);
      const parsed: unknown = JSON.parse(headerJson);
      if (!isPlainObject(parsed)) {
        this.headerLength = -1;
        this.binaryLength = -1;
        throw new Error("Malformed shared host frame envelope");
      }

      const binaryLength = this.binaryLength;
      if (binaryLength === 0) {
        this.headerLength = -1;
        this.binaryLength = -1;
        this.onMessage(attachBinaryAndUndefined(parsed, null));
        continue;
      }

      // Fast path: if the full binary payload sits inside the current head chunk with negligible
      // backing-buffer slack, slice a zero-copy Uint8Array view directly out of it.
      const head = this.chunks[0];
      if (head && head.length - this.headOffset >= binaryLength) {
        const start = this.headOffset;
        this.advance(binaryLength);
        this.headerLength = -1;
        this.binaryLength = -1;
        let payload: Uint8Array;
        if (head.buffer.byteLength - binaryLength <= 1024) {
          payload = new Uint8Array(head.buffer, head.byteOffset + start, binaryLength);
        } else {
          payload = new Uint8Array(binaryLength);
          payload.set(head.subarray(start, start + binaryLength));
        }
        this.onMessage(attachBinaryAndUndefined(parsed, payload));
        continue;
      }

      // Multi-chunk path: allocate one exact-sized Uint8Array and fill it incrementally as pipe
      // chunks arrive (no intermediate Buffer.concat and zero slack bytes in the backing store).
      this.pendingEnvelope = parsed;
      this.pendingBinary = new Uint8Array(binaryLength);
      this.pendingBinaryFilled = 0;
    }
  }

  private advance(bytes: number): void {
    let remaining = bytes;
    this.bufferedBytes -= bytes;
    while (remaining > 0) {
      const head = this.chunks[0];
      if (!head) break;
      const available = head.length - this.headOffset;
      if (remaining < available) {
        this.headOffset += remaining;
        return;
      }
      remaining -= available;
      this.chunks.shift();
      this.headOffset = 0;
    }
  }

  private copyBytesInto(target: Uint8Array, targetOffset: number, count: number): void {
    let copied = 0;
    while (copied < count) {
      const head = this.chunks[0];
      if (!head) break;
      const available = head.length - this.headOffset;
      const step = Math.min(count - copied, available);
      target.set(head.subarray(this.headOffset, this.headOffset + step), targetOffset + copied);
      copied += step;
      if (step < available) {
        this.headOffset += step;
      } else {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.bufferedBytes -= copied;
  }

  private readExactBuffer(count: number): Buffer {
    const head = this.chunks[0];
    if (head && head.length - this.headOffset >= count) {
      const slice = head.subarray(this.headOffset, this.headOffset + count);
      this.advance(count);
      return slice;
    }
    const target = Buffer.allocUnsafe(count);
    this.copyBytesInto(target, 0, count);
    return target;
  }

  private readExactUtf8(count: number): string {
    const head = this.chunks[0];
    if (head && head.length - this.headOffset >= count) {
      const text = head.toString("utf8", this.headOffset, this.headOffset + count);
      this.advance(count);
      return text;
    }
    const buffer = this.readExactBuffer(count);
    return buffer.toString("utf8");
  }
}

export interface SharedHostFrameChannelOptions {
  readable: Readable;
  writable: Writable;
  onMessage: (message: unknown) => void;
  onClose?: () => void;
  onError?: (error: Error) => void;
}

export class SharedHostFrameChannel {
  private readonly readable: Readable;
  private readonly writable: Writable;
  private readonly decoder: SharedHostFrameDecoder;
  private readonly onClose?: () => void;
  private readonly onError?: (error: Error) => void;
  private readonly drainWaiters: Array<(error: Error | null) => void> = [];
  private closed = false;

  constructor(options: SharedHostFrameChannelOptions) {
    this.readable = options.readable;
    this.writable = options.writable;
    this.onClose = options.onClose;
    this.onError = options.onError;
    this.decoder = new SharedHostFrameDecoder(options.onMessage);

    this.readable.on("data", (chunk: Buffer | string) => {
      try {
        const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        this.decoder.push(buffer);
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        this.onError?.(normalized);
      }
    });
    this.readable.once("end", () => this.markClosed());
    this.readable.once("close", () => this.markClosed());
    this.readable.on("error", (error) => {
      this.onError?.(error);
      this.markClosed();
    });

    this.writable.on("drain", () => {
      const waiters = this.drainWaiters.splice(0);
      for (const resolve of waiters) resolve(null);
    });
    this.writable.once("close", () => this.markClosed());
    this.writable.on("error", (error) => {
      const waiters = this.drainWaiters.splice(0);
      for (const resolve of waiters) resolve(error);
      this.markClosed();
    });
  }

  isConnected(): boolean {
    return !this.closed && !this.writable.destroyed && !this.writable.writableEnded;
  }

  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    if (!this.isConnected()) {
      callback?.(new Error("Shared plugin host channel is disconnected"));
      return false;
    }

    let encoded: EncodedSharedHostFrame;
    try {
      encoded = encodeSharedHostFrame(message);
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      callback?.(normalized);
      return false;
    }

    let writeFinished = false;
    let writeError: Error | null = null;
    let decided = false;
    let drained = true;
    const onFinalWrite = callback
      ? (error?: Error | null): void => {
          writeFinished = true;
          writeError = error ?? null;
          if (decided && drained) {
            callback(writeError);
          }
        }
      : undefined;

    if (encoded.binary && encoded.binary.byteLength > 0) {
      this.writable.cork();
      this.writable.write(encoded.prefix);
      drained = onFinalWrite
        ? this.writable.write(encoded.binary, onFinalWrite)
        : this.writable.write(encoded.binary);
      this.writable.uncork();
    } else {
      drained = onFinalWrite
        ? this.writable.write(encoded.prefix, onFinalWrite)
        : this.writable.write(encoded.prefix);
    }

    decided = true;
    if (callback) {
      if (!drained) {
        this.drainWaiters.push(callback);
      } else if (writeFinished) {
        callback(writeError);
      }
    }
    return drained;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.drainWaiters.splice(0);
    for (const resolve of waiters) {
      resolve(new Error("Shared plugin host channel closed"));
    }
    if (!this.writable.destroyed && !this.writable.writableEnded) {
      this.writable.end();
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.drainWaiters.splice(0);
    for (const resolve of waiters) {
      resolve(new Error("Shared plugin host channel disconnected"));
    }
    this.onClose?.();
  }
}
