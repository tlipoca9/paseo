export type MsgpackCodecErrorCode =
  | "truncated"
  | "trailing_bytes"
  | "invalid_utf8"
  | "unsupported_format"
  | "invalid_map_key"
  | "payload_too_large"
  | "max_depth_exceeded"
  | "unsupported_value";

export class MsgpackCodecError extends Error {
  readonly code: MsgpackCodecErrorCode;

  constructor(code: MsgpackCodecErrorCode, message: string) {
    super(message);
    this.name = "MsgpackCodecError";
    this.code = code;
  }
}

export interface MsgpackEncodeOptions {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
}

export interface MsgpackDecodeOptions {
  readonly maxDepth?: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 128;
const INITIAL_BUFFER_BYTES = 256;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

class MsgpackWriter {
  private buffer: Uint8Array;
  private view: DataView;
  private offset = 0;
  private readonly maxBytes: number;
  private readonly maxDepth: number;

  constructor(maxBytes: number, maxDepth: number) {
    this.maxBytes = maxBytes;
    this.maxDepth = maxDepth;
    const initialSize = Math.min(INITIAL_BUFFER_BYTES, Math.max(16, maxBytes));
    this.buffer = new Uint8Array(initialSize);
    this.view = new DataView(this.buffer.buffer);
  }

  private ensure(extraBytes: number): void {
    const required = this.offset + extraBytes;
    if (required > this.maxBytes) {
      throw new MsgpackCodecError(
        "payload_too_large",
        `MessagePack payload exceeds max ${this.maxBytes} bytes`,
      );
    }
    if (required <= this.buffer.byteLength) {
      return;
    }
    let nextLength = this.buffer.byteLength;
    while (nextLength < required) {
      nextLength = Math.min(this.maxBytes, Math.max(required, nextLength * 2));
    }
    const grown = new Uint8Array(nextLength);
    grown.set(this.buffer.subarray(0, this.offset));
    this.buffer = grown;
    this.view = new DataView(grown.buffer);
  }

  private writeUint8(value: number): void {
    this.ensure(1);
    this.buffer[this.offset] = value;
    this.offset += 1;
  }

  private writeUint16(value: number): void {
    this.ensure(2);
    this.view.setUint16(this.offset, value, false);
    this.offset += 2;
  }

  private writeUint32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.offset, value, false);
    this.offset += 4;
  }

  private writeInt8(value: number): void {
    this.ensure(1);
    this.view.setInt8(this.offset, value);
    this.offset += 1;
  }

  private writeInt16(value: number): void {
    this.ensure(2);
    this.view.setInt16(this.offset, value, false);
    this.offset += 2;
  }

  private writeInt32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.offset, value, false);
    this.offset += 4;
  }

  private writeFloat64(value: number): void {
    this.ensure(8);
    this.view.setFloat64(this.offset, value, false);
    this.offset += 8;
  }

  private writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buffer.set(bytes, this.offset);
    this.offset += bytes.byteLength;
  }

  private writeNumber(value: number): void {
    if (!Number.isFinite(value)) {
      this.writeUint8(0xc0);
      return;
    }
    const normalized = Object.is(value, -0) ? 0 : value;
    if (Number.isInteger(normalized)) {
      if (normalized >= 0) {
        if (normalized <= 0x7f) {
          this.writeUint8(normalized);
          return;
        }
        if (normalized <= 0xff) {
          this.writeUint8(0xcc);
          this.writeUint8(normalized);
          return;
        }
        if (normalized <= 0xffff) {
          this.writeUint8(0xcd);
          this.writeUint16(normalized);
          return;
        }
        if (normalized <= 0xffffffff) {
          this.writeUint8(0xce);
          this.writeUint32(normalized);
          return;
        }
      } else {
        if (normalized >= -32) {
          this.writeUint8(normalized & 0xff);
          return;
        }
        if (normalized >= -128) {
          this.writeUint8(0xd0);
          this.writeInt8(normalized);
          return;
        }
        if (normalized >= -32768) {
          this.writeUint8(0xd1);
          this.writeInt16(normalized);
          return;
        }
        if (normalized >= -2147483648) {
          this.writeUint8(0xd2);
          this.writeInt32(normalized);
          return;
        }
      }
    }
    this.writeUint8(0xcb);
    this.writeFloat64(normalized);
  }

  private writeString(value: string): void {
    const encoded = textEncoder.encode(value);
    const len = encoded.byteLength;
    if (len <= 31) {
      this.writeUint8(0xa0 | len);
    } else if (len <= 0xff) {
      this.writeUint8(0xd9);
      this.writeUint8(len);
    } else if (len <= 0xffff) {
      this.writeUint8(0xda);
      this.writeUint16(len);
    } else {
      this.writeUint8(0xdb);
      this.writeUint32(len);
    }
    this.writeBytes(encoded);
  }

  private writeBinary(bytes: Uint8Array): void {
    const len = bytes.byteLength;
    if (len <= 0xff) {
      this.writeUint8(0xc4);
      this.writeUint8(len);
    } else if (len <= 0xffff) {
      this.writeUint8(0xc5);
      this.writeUint16(len);
    } else {
      this.writeUint8(0xc6);
      this.writeUint32(len);
    }
    this.writeBytes(bytes);
  }

  private writeArray(values: readonly unknown[], depth: number): void {
    const len = values.length;
    if (len <= 15) {
      this.writeUint8(0x90 | len);
    } else if (len <= 0xffff) {
      this.writeUint8(0xdc);
      this.writeUint16(len);
    } else {
      this.writeUint8(0xdd);
      this.writeUint32(len);
    }
    for (let index = 0; index < len; index += 1) {
      const item = values[index];
      this.writeValue(item === undefined ? null : item, depth + 1);
    }
  }

  private writeObject(record: Record<string, unknown>, depth: number): void {
    const entries: Array<[string, unknown]> = [];
    for (const [key, entry] of Object.entries(record)) {
      if (entry !== undefined) {
        entries.push([key, entry]);
      }
    }
    const len = entries.length;
    if (len <= 15) {
      this.writeUint8(0x80 | len);
    } else if (len <= 0xffff) {
      this.writeUint8(0xde);
      this.writeUint16(len);
    } else {
      this.writeUint8(0xdf);
      this.writeUint32(len);
    }
    for (const [key, entry] of entries) {
      this.writeString(key);
      this.writeValue(entry, depth + 1);
    }
  }

  writeValue(value: unknown, depth: number): void {
    if (depth > this.maxDepth) {
      throw new MsgpackCodecError(
        "max_depth_exceeded",
        `MessagePack nesting depth exceeds max ${this.maxDepth}`,
      );
    }
    if (value === null || value === undefined) {
      this.writeUint8(0xc0);
      return;
    }
    if (typeof value === "boolean") {
      this.writeUint8(value ? 0xc3 : 0xc2);
      return;
    }
    if (typeof value === "number") {
      this.writeNumber(value);
      return;
    }
    if (typeof value === "string") {
      this.writeString(value);
      return;
    }
    if (value instanceof Uint8Array) {
      this.writeBinary(value);
      return;
    }
    if (Array.isArray(value)) {
      this.writeArray(value, depth);
      return;
    }
    if (typeof value === "object") {
      this.writeObject(Object(value), depth);
      return;
    }
    throw new MsgpackCodecError(
      "unsupported_value",
      `Unsupported MessagePack value type: ${typeof value}`,
    );
  }

  finish(): Uint8Array {
    return this.buffer.subarray(0, this.offset).slice();
  }
}

class MsgpackReader {
  private readonly view: DataView;
  private offset = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly maxDepth: number,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private requireBytes(count: number): void {
    if (count < 0 || this.offset + count > this.bytes.byteLength) {
      throw new MsgpackCodecError("truncated", "Unexpected end of MessagePack buffer");
    }
  }

  private readUint8(): number {
    this.requireBytes(1);
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  private readUint16(): number {
    this.requireBytes(2);
    const value = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return value;
  }

  private readUint32(): number {
    this.requireBytes(4);
    const value = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return value;
  }

  private readInt8(): number {
    this.requireBytes(1);
    const value = this.view.getInt8(this.offset);
    this.offset += 1;
    return value;
  }

  private readInt16(): number {
    this.requireBytes(2);
    const value = this.view.getInt16(this.offset, false);
    this.offset += 2;
    return value;
  }

  private readInt32(): number {
    this.requireBytes(4);
    const value = this.view.getInt32(this.offset, false);
    this.offset += 4;
    return value;
  }

  private readFloat32(): number {
    this.requireBytes(4);
    const value = this.view.getFloat32(this.offset, false);
    this.offset += 4;
    return value;
  }

  private readFloat64(): number {
    this.requireBytes(8);
    const value = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return value;
  }

  private readUint64(): number {
    this.requireBytes(8);
    const high = this.view.getUint32(this.offset, false);
    const low = this.view.getUint32(this.offset + 4, false);
    this.offset += 8;
    return high * 0x100000000 + low;
  }

  private readInt64(): number {
    this.requireBytes(8);
    const high = this.view.getInt32(this.offset, false);
    const low = this.view.getUint32(this.offset + 4, false);
    this.offset += 8;
    return high * 0x100000000 + low;
  }

  private readString(byteLength: number): string {
    this.requireBytes(byteLength);
    const slice = this.bytes.subarray(this.offset, this.offset + byteLength);
    this.offset += byteLength;
    try {
      return textDecoder.decode(slice);
    } catch {
      throw new MsgpackCodecError("invalid_utf8", "Invalid UTF-8 string in MessagePack payload");
    }
  }

  private readBinary(byteLength: number): Uint8Array {
    this.requireBytes(byteLength);
    const slice = this.bytes.subarray(this.offset, this.offset + byteLength).slice();
    this.offset += byteLength;
    return slice;
  }

  private readArray(length: number, depth: number): unknown[] {
    if (length > this.bytes.byteLength - this.offset) {
      throw new MsgpackCodecError("truncated", "MessagePack array length exceeds remaining bytes");
    }
    const items: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      items.push(this.readValue(depth + 1));
    }
    return items;
  }

  private readMap(length: number, depth: number): Record<string, unknown> {
    if (length * 2 > this.bytes.byteLength - this.offset) {
      throw new MsgpackCodecError("truncated", "MessagePack map length exceeds remaining bytes");
    }
    const record: Record<string, unknown> = {};
    for (let index = 0; index < length; index += 1) {
      const key = this.readValue(depth + 1);
      if (typeof key !== "string") {
        throw new MsgpackCodecError("invalid_map_key", "MessagePack map key must be a string");
      }
      const value = this.readValue(depth + 1);
      if (key === "__proto__") {
        Object.defineProperty(record, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        record[key] = value;
      }
    }
    return record;
  }

  private readNumericOrScalarMarker(marker: number): number | boolean | null | undefined {
    switch (marker) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xca:
        return this.readFloat32();
      case 0xcb:
        return this.readFloat64();
      case 0xcc:
        return this.readUint8();
      case 0xcd:
        return this.readUint16();
      case 0xce:
        return this.readUint32();
      case 0xcf:
        return this.readUint64();
      case 0xd0:
        return this.readInt8();
      case 0xd1:
        return this.readInt16();
      case 0xd2:
        return this.readInt32();
      case 0xd3:
        return this.readInt64();
      default:
        return undefined;
    }
  }

  private readVariableMarker(marker: number, depth: number): unknown {
    switch (marker) {
      case 0xc4:
        return this.readBinary(this.readUint8());
      case 0xc5:
        return this.readBinary(this.readUint16());
      case 0xc6:
        return this.readBinary(this.readUint32());
      case 0xd9:
        return this.readString(this.readUint8());
      case 0xda:
        return this.readString(this.readUint16());
      case 0xdb:
        return this.readString(this.readUint32());
      case 0xdc:
        return this.readArray(this.readUint16(), depth);
      case 0xdd:
        return this.readArray(this.readUint32(), depth);
      case 0xde:
        return this.readMap(this.readUint16(), depth);
      case 0xdf:
        return this.readMap(this.readUint32(), depth);
      default:
        throw new MsgpackCodecError(
          "unsupported_format",
          `Unsupported MessagePack format byte: 0x${marker.toString(16)}`,
        );
    }
  }

  readValue(depth: number): unknown {
    if (depth > this.maxDepth) {
      throw new MsgpackCodecError(
        "max_depth_exceeded",
        `MessagePack nesting depth exceeds max ${this.maxDepth}`,
      );
    }
    const marker = this.readUint8();

    if (marker <= 0x7f) {
      return marker;
    }
    if (marker >= 0xe0) {
      return marker - 256;
    }
    if (marker >= 0x80 && marker <= 0x8f) {
      return this.readMap(marker & 0x0f, depth);
    }
    if (marker >= 0x90 && marker <= 0x9f) {
      return this.readArray(marker & 0x0f, depth);
    }
    if (marker >= 0xa0 && marker <= 0xbf) {
      return this.readString(marker & 0x1f);
    }

    const scalar = this.readNumericOrScalarMarker(marker);
    if (scalar !== undefined) {
      return scalar;
    }
    return this.readVariableMarker(marker, depth);
  }

  assertComplete(): void {
    if (this.offset !== this.bytes.byteLength) {
      throw new MsgpackCodecError(
        "trailing_bytes",
        `Unexpected ${this.bytes.byteLength - this.offset} trailing byte(s) after MessagePack value`,
      );
    }
  }
}

export function encodeMsgpack(value: unknown, options?: MsgpackEncodeOptions): Uint8Array {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const writer = new MsgpackWriter(maxBytes, maxDepth);
  writer.writeValue(value, 0);
  return writer.finish();
}

export function decodeMsgpack(bytes: Uint8Array, options?: MsgpackDecodeOptions): unknown {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const reader = new MsgpackReader(bytes, maxDepth);
  const value = reader.readValue(0);
  reader.assertComplete();
  return value;
}
