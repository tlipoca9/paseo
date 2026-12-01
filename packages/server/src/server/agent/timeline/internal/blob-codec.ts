import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  constants as zlibConstants,
  zstdCompressSync,
  zstdDecompress,
  zstdDecompressSync,
  type ZstdOptions,
} from "node:zlib";
import type { TimelineBlobDictionaryRegistry } from "./blob-dictionary.js";

export const TIMELINE_BLOB_INLINE_THRESHOLD_BYTES = 2048;
export const DEFAULT_ZSTD_COMPRESSION_LEVEL = 3;

export type TimelineBlobEncoding = "zstd_dict" | "zstd" | "raw";

export type TimelineBlobCorruptionReason =
  | "unknown_encoding"
  | "invalid_dict_version"
  | "invalid_raw_bytes"
  | "decompress_failed"
  | "byte_length_mismatch"
  | "hash_mismatch";

export interface TimelineBlobCorruptionErrorInput {
  hash: string;
  reason: TimelineBlobCorruptionReason;
  expectedBytes?: number;
  actualBytes?: number;
  detail?: string;
  cause?: unknown;
}

export class TimelineBlobCorruptionError extends Error {
  readonly hash: string;
  readonly reason: TimelineBlobCorruptionReason;
  readonly expectedBytes?: number;
  readonly actualBytes?: number;

  constructor(input: TimelineBlobCorruptionErrorInput) {
    const suffix = input.detail ? `: ${input.detail}` : "";
    super(`Corrupt timeline blob ${input.hash} (${input.reason})${suffix}`, {
      cause: input.cause,
    });
    this.name = "TimelineBlobCorruptionError";
    this.hash = input.hash;
    this.reason = input.reason;
    this.expectedBytes = input.expectedBytes;
    this.actualBytes = input.actualBytes;
  }
}

export class TimelineBlobUnknownDictionaryError extends Error {
  readonly hash: string;
  readonly dictVersion: number;

  constructor(hash: string, dictVersion: number) {
    super(`Timeline blob ${hash} requires unknown Zstd dictionary version ${dictVersion}`);
    this.name = "TimelineBlobUnknownDictionaryError";
    this.hash = hash;
    this.dictVersion = dictVersion;
  }
}

export interface EncodedTimelineBlob {
  encoding: TimelineBlobEncoding;
  dictVersion: number;
  rawBytes: number;
  payload: Uint8Array;
}

export interface EncodedTimelineBlobWithHash extends EncodedTimelineBlob {
  hash: string;
}

export interface SelectEncodedBlobInput {
  raw: Uint8Array;
  compressed: Uint8Array;
  compressedEncoding: "zstd_dict" | "zstd";
  dictVersion: number;
}

export interface EncodeTimelineBlobOptions {
  dictionaries: TimelineBlobDictionaryRegistry;
  compressionLevel?: number;
}

export interface StoredTimelineBlobRow {
  hash: string;
  encoding: string;
  dict_version: number;
  raw_bytes: number;
  payload: Uint8Array;
}

const zstdDecompressAsync = promisify(zstdDecompress);

/** Pure boundary decision: payloads strictly larger than the threshold are externalized. */
export function shouldExternalizePayload(
  byteLength: number,
  thresholdBytes = TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
): boolean {
  return byteLength > thresholdBytes;
}

export function hashBlobPayload(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseTimelineBlobEncoding(value: string): TimelineBlobEncoding | null {
  if (value === "zstd_dict" || value === "zstd" || value === "raw") return value;
  return null;
}

/** Pure compression comparison: falls back to raw storage when compression does not shrink bytes. */
export function selectEncodedBlob(input: SelectEncodedBlobInput): EncodedTimelineBlob {
  if (input.compressed.byteLength >= input.raw.byteLength) {
    return {
      encoding: "raw",
      dictVersion: 0,
      rawBytes: input.raw.byteLength,
      payload: input.raw,
    };
  }
  const dictVersion = input.compressedEncoding === "zstd_dict" ? input.dictVersion : 0;
  return {
    encoding: input.compressedEncoding,
    dictVersion,
    rawBytes: input.raw.byteLength,
    payload: input.compressed,
  };
}

export function encodeTimelineBlob(
  raw: Uint8Array,
  options: EncodeTimelineBlobOptions,
): EncodedTimelineBlobWithHash {
  const hash = hashBlobPayload(raw);
  const level = options.compressionLevel ?? DEFAULT_ZSTD_COMPRESSION_LEVEL;
  const activeVersion = options.dictionaries.activeVersion;
  const dictionary = activeVersion > 0 ? options.dictionaries.get(activeVersion) : undefined;
  const compressedEncoding = dictionary ? "zstd_dict" : "zstd";
  const dictVersion = dictionary ? activeVersion : 0;
  const zstdOptions: ZstdOptions = {
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: level,
      [zlibConstants.ZSTD_c_checksumFlag]: 1,
    },
  };
  if (dictionary) zstdOptions.dictionary = dictionary;
  const compressed = zstdCompressSync(raw, zstdOptions);
  const selected = selectEncodedBlob({
    raw,
    compressed,
    compressedEncoding,
    dictVersion,
  });
  return { hash, ...selected };
}

interface ValidatedDecodePlan {
  encoding: TimelineBlobEncoding;
  dictionary?: Uint8Array;
  rawBytes: number;
}

function validateDecodePlan(
  row: StoredTimelineBlobRow,
  dictionaries: TimelineBlobDictionaryRegistry,
): ValidatedDecodePlan {
  const encoding = parseTimelineBlobEncoding(row.encoding);
  if (encoding === null) {
    throw new TimelineBlobCorruptionError({
      hash: row.hash,
      reason: "unknown_encoding",
      detail: `unsupported encoding '${row.encoding}'`,
    });
  }
  if (!Number.isInteger(row.raw_bytes) || row.raw_bytes < 0) {
    throw new TimelineBlobCorruptionError({
      hash: row.hash,
      reason: "invalid_raw_bytes",
      detail: `raw_bytes=${String(row.raw_bytes)}`,
    });
  }
  if (encoding === "zstd_dict") {
    const dictionary = dictionaries.get(row.dict_version);
    if (!dictionary) {
      throw new TimelineBlobUnknownDictionaryError(row.hash, row.dict_version);
    }
    return { encoding, dictionary, rawBytes: row.raw_bytes };
  }
  if (row.dict_version !== 0) {
    throw new TimelineBlobCorruptionError({
      hash: row.hash,
      reason: "invalid_dict_version",
      detail: `encoding '${encoding}' requires dict_version 0, got ${row.dict_version}`,
    });
  }
  return { encoding, rawBytes: row.raw_bytes };
}

function verifyDecodedPayload(row: StoredTimelineBlobRow, decoded: Uint8Array): Uint8Array {
  if (decoded.byteLength !== row.raw_bytes) {
    throw new TimelineBlobCorruptionError({
      hash: row.hash,
      reason: "byte_length_mismatch",
      expectedBytes: row.raw_bytes,
      actualBytes: decoded.byteLength,
      detail: `expected ${row.raw_bytes} bytes, got ${decoded.byteLength}`,
    });
  }
  const actualHash = hashBlobPayload(decoded);
  if (actualHash !== row.hash) {
    throw new TimelineBlobCorruptionError({
      hash: row.hash,
      reason: "hash_mismatch",
      detail: `expected SHA-256 ${row.hash}, got ${actualHash}`,
    });
  }
  return decoded;
}

function classifyDecompressError(
  row: StoredTimelineBlobRow,
  error: unknown,
): TimelineBlobCorruptionError {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "ERR_BUFFER_TOO_LARGE") {
    return new TimelineBlobCorruptionError({
      hash: row.hash,
      reason: "byte_length_mismatch",
      expectedBytes: row.raw_bytes,
      detail: `decompressed output exceeded ${row.raw_bytes} bytes`,
      cause: error,
    });
  }
  return new TimelineBlobCorruptionError({
    hash: row.hash,
    reason: "decompress_failed",
    detail: error instanceof Error ? error.message : String(error),
    cause: error,
  });
}

function buildDecompressOptions(plan: ValidatedDecodePlan): ZstdOptions {
  const options: ZstdOptions = {
    maxOutputLength: plan.rawBytes + 1,
  };
  if (plan.dictionary) options.dictionary = plan.dictionary;
  return options;
}

export function decodeTimelineBlob(
  row: StoredTimelineBlobRow,
  dictionaries: TimelineBlobDictionaryRegistry,
): Uint8Array {
  const plan = validateDecodePlan(row, dictionaries);
  if (plan.encoding === "raw") {
    return verifyDecodedPayload(row, row.payload);
  }
  let decoded: Uint8Array;
  try {
    decoded = zstdDecompressSync(row.payload, buildDecompressOptions(plan));
  } catch (error) {
    throw classifyDecompressError(row, error);
  }
  return verifyDecodedPayload(row, decoded);
}

export async function decodeTimelineBlobAsync(
  row: StoredTimelineBlobRow,
  dictionaries: TimelineBlobDictionaryRegistry,
): Promise<Uint8Array> {
  const plan = validateDecodePlan(row, dictionaries);
  if (plan.encoding === "raw") {
    return verifyDecodedPayload(row, row.payload);
  }
  let decoded: Uint8Array;
  try {
    decoded = await zstdDecompressAsync(row.payload, buildDecompressOptions(plan));
  } catch (error) {
    throw classifyDecompressError(row, error);
  }
  return verifyDecodedPayload(row, decoded);
}
