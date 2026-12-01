import { describe, expect, it } from "vitest";
import { decodeMsgpack, encodeMsgpack, MsgpackCodecError } from "./msgpack.js";

describe("msgpack codec", () => {
  it.each([
    { name: "null", value: null },
    { name: "boolean false", value: false },
    { name: "boolean true", value: true },
    { name: "zero", value: 0 },
    { name: "negative zero normalizes to positive zero like JSON", value: -0 },
    { name: "positive fixint max", value: 127 },
    { name: "uint8 min", value: 128 },
    { name: "uint8 max", value: 255 },
    { name: "uint16 min", value: 256 },
    { name: "uint16 max", value: 65535 },
    { name: "uint32 min", value: 65536 },
    { name: "uint32 max", value: 0xffffffff },
    { name: "negative fixint min", value: -32 },
    { name: "int8 min", value: -128 },
    { name: "int16 min", value: -32768 },
    { name: "int32 min", value: -2147483648 },
    { name: "large safe integer", value: Number.MAX_SAFE_INTEGER },
    { name: "negative safe integer", value: Number.MIN_SAFE_INTEGER },
    { name: "float64", value: 123.456789012345 },
    { name: "empty string", value: "" },
    { name: "fixstr boundary (31 bytes)", value: "a".repeat(31) },
    { name: "str8 boundary (32 bytes)", value: "b".repeat(32) },
    { name: "str8 max (255 bytes)", value: "c".repeat(255) },
    { name: "str16 boundary (256 bytes)", value: "d".repeat(256) },
    { name: "str32 boundary (65536 bytes)", value: "e".repeat(65536) },
    { name: "UTF-8 CJK + emoji + NUL + combining", value: '你好🚀\u0000e\u0301👨‍👩‍👧‍👦\n"\\' },
    {
      name: "nested JSON object skipping undefined",
      value: { a: 1, b: undefined, c: [1, undefined, { nested: "ok" }] },
    },
    { name: "large array (> 15 items)", value: Array.from({ length: 20 }, (_, i) => i) },
    {
      name: "large map (> 15 keys)",
      value: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])),
    },
  ])("round-trips $name identically to JSON", ({ value }) => {
    const encoded = encodeMsgpack(value);
    const decoded = decodeMsgpack(encoded);
    const jsonEquivalent: unknown = JSON.parse(JSON.stringify(value));
    expect(decoded).toEqual(jsonEquivalent);
  });

  it("normalizes non-finite numbers to null matching JSON.stringify", () => {
    expect(
      decodeMsgpack(
        encodeMsgpack({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: Number.NEGATIVE_INFINITY }),
      ),
    ).toEqual({
      a: null,
      b: null,
      c: null,
    });
  });

  it.each([
    { name: "empty buffer", bytes: new Uint8Array([]), code: "truncated" },
    { name: "truncated uint16", bytes: new Uint8Array([0xcd, 0x01]), code: "truncated" },
    { name: "truncated str8", bytes: new Uint8Array([0xd9, 0x05, 0x61, 0x62]), code: "truncated" },
    { name: "truncated array", bytes: new Uint8Array([0x92, 0x01]), code: "truncated" },
    { name: "truncated map value", bytes: new Uint8Array([0x81, 0xa1, 0x61]), code: "truncated" },
    { name: "trailing bytes", bytes: new Uint8Array([0x01, 0x02]), code: "trailing_bytes" },
    {
      name: "invalid UTF-8 string",
      bytes: new Uint8Array([0xa2, 0xc3, 0x28]),
      code: "invalid_utf8",
    },
    { name: "never-used marker 0xc1", bytes: new Uint8Array([0xc1]), code: "unsupported_format" },
    {
      name: "non-string map key",
      bytes: new Uint8Array([0x81, 0x01, 0x02]),
      code: "invalid_map_key",
    },
  ])("rejects malformed input: $name", ({ bytes, code }) => {
    let caught: unknown;
    try {
      decodeMsgpack(bytes);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MsgpackCodecError);
    if (!(caught instanceof MsgpackCodecError)) throw new Error("Expected MsgpackCodecError");
    expect(caught.code).toBe(code);
  });

  it("enforces maxBytes on encode and maxDepth on decode", () => {
    let encodeCaught: unknown;
    try {
      encodeMsgpack("a".repeat(128), { maxBytes: 64 });
    } catch (error) {
      encodeCaught = error;
    }
    expect(encodeCaught).toBeInstanceOf(MsgpackCodecError);
    if (!(encodeCaught instanceof MsgpackCodecError)) {
      throw new Error("Expected MsgpackCodecError");
    }
    expect(encodeCaught.code).toBe("payload_too_large");

    const deeplyNested = new Uint8Array(140);
    deeplyNested.fill(0x91, 0, 139);
    deeplyNested[139] = 0x00;
    let depthCaught: unknown;
    try {
      decodeMsgpack(deeplyNested);
    } catch (error) {
      depthCaught = error;
    }
    expect(depthCaught).toBeInstanceOf(MsgpackCodecError);
    if (!(depthCaught instanceof MsgpackCodecError)) {
      throw new Error("Expected MsgpackCodecError");
    }
    expect(depthCaught.code).toBe("max_depth_exceeded");
  });
});
