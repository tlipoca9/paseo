import type { AsyncReadQuery, DaemonDatabase, ReadSql, WriteSql } from "../../../database/index.js";
import {
  DEFAULT_ZSTD_COMPRESSION_LEVEL,
  TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
  TimelineBlobCorruptionError,
  TimelineBlobUnknownDictionaryError,
  decodeTimelineBlob,
  decodeTimelineBlobAsync,
  encodeTimelineBlob,
  hashBlobPayload,
  parseTimelineBlobEncoding,
  shouldExternalizePayload,
  type StoredTimelineBlobRow,
  type TimelineBlobCorruptionReason,
  type TimelineBlobEncoding,
} from "./blob-codec.js";
import {
  loadBundledTimelineBlobDictionaries,
  type TimelineBlobDictionaryRegistry,
} from "./blob-dictionary.js";

export {
  DEFAULT_ZSTD_COMPRESSION_LEVEL,
  TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
  TimelineBlobCorruptionError,
  TimelineBlobUnknownDictionaryError,
  hashBlobPayload,
  shouldExternalizePayload,
  type TimelineBlobCorruptionReason,
  type TimelineBlobEncoding,
};

export const TIMELINE_BLOBS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS timeline_blobs (
  hash TEXT PRIMARY KEY,
  encoding TEXT NOT NULL,
  dict_version INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL,
  payload BLOB NOT NULL
);
`;

const MAX_IN_CLAUSE_HASHES = 500;
const SQL_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface TimelineBlobReferenceColumn {
  table: string;
  column: string;
}

export interface TimelineBlobStoreOptions {
  dictionaries?: TimelineBlobDictionaryRegistry;
  references?: readonly TimelineBlobReferenceColumn[];
  inlineThresholdBytes?: number;
  compressionLevel?: number;
}

export interface InlineTimelinePayload {
  kind: "inline";
  rawBytes: number;
  payload: Uint8Array;
}

export interface StoredTimelineBlobRef {
  kind: "blob";
  hash: string;
  encoding: TimelineBlobEncoding;
  dictVersion: number;
  rawBytes: number;
  storedBytes: number;
  deduplicated: boolean;
}

export type TimelineBlobPutResult = InlineTimelinePayload | StoredTimelineBlobRef;

export interface TimelineBlobGcOptions {
  limit: number;
}

export interface TimelineBlobGcResult {
  deleted: number;
}

interface ExistingBlobMeta {
  encoding: string;
  dict_version: number;
  raw_bytes: number;
  stored_bytes: number;
}

const SELECT_EXISTING_META_SQL =
  "SELECT encoding, dict_version, raw_bytes, length(payload) AS stored_bytes " +
  "FROM timeline_blobs WHERE hash = ?";

const INSERT_BLOB_SQL =
  "INSERT OR IGNORE INTO timeline_blobs (hash, encoding, dict_version, raw_bytes, payload) " +
  "VALUES (?, ?, ?, ?, ?)";

const SELECT_BLOB_SQL =
  "SELECT hash, encoding, dict_version, raw_bytes, payload FROM timeline_blobs WHERE hash = ?";

const DELETE_BLOB_SQL = "DELETE FROM timeline_blobs WHERE hash = ?";

/**
 * Content-addressed Zstd-compressed blob store backed by `timeline_blobs`. Payloads at or below
 * the inline threshold bypass storage completely; larger payloads are SHA-256 deduplicated,
 * dictionary-compressed with raw fallback, integrity-checked on read, and safe-GC'd when orphaned.
 */
export class TimelineBlobStore {
  private readonly dictionaries: TimelineBlobDictionaryRegistry;
  private readonly references: readonly TimelineBlobReferenceColumn[];
  private readonly inlineThresholdBytes: number;
  private readonly compressionLevel: number;
  private readonly selectOrphansSql: string | null;
  private gcCursor: string | null = null;

  constructor(options: TimelineBlobStoreOptions = {}) {
    this.dictionaries = options.dictionaries ?? loadBundledTimelineBlobDictionaries();
    this.references = validateReferenceColumns(options.references ?? []);
    this.inlineThresholdBytes =
      options.inlineThresholdBytes ?? TIMELINE_BLOB_INLINE_THRESHOLD_BYTES;
    this.compressionLevel = options.compressionLevel ?? DEFAULT_ZSTD_COMPRESSION_LEVEL;
    this.selectOrphansSql =
      this.references.length > 0 ? buildSelectOrphansSql(this.references) : null;
  }

  /**
   * Stores payloads strictly larger than the inline threshold in `timeline_blobs`, deduplicating
   * by SHA-256 before compressing. Payloads at or below the threshold stay inline.
   */
  put(sql: WriteSql, payload: Uint8Array | string): TimelineBlobPutResult {
    const bytes = normalizePayload(payload);
    if (!shouldExternalizePayload(bytes.byteLength, this.inlineThresholdBytes)) {
      return {
        kind: "inline",
        rawBytes: bytes.byteLength,
        payload: bytes,
      };
    }

    const hash = hashBlobPayload(bytes);
    const existing = sql.get<ExistingBlobMeta>(SELECT_EXISTING_META_SQL, hash);
    if (existing) {
      const encoding = parseTimelineBlobEncoding(existing.encoding);
      if (encoding === null) {
        throw new TimelineBlobCorruptionError({
          hash,
          reason: "unknown_encoding",
          detail: `unsupported encoding '${existing.encoding}'`,
        });
      }
      return {
        kind: "blob",
        hash,
        encoding,
        dictVersion: existing.dict_version,
        rawBytes: existing.raw_bytes,
        storedBytes: existing.stored_bytes,
        deduplicated: true,
      };
    }

    const encoded = encodeTimelineBlob(bytes, {
      dictionaries: this.dictionaries,
      compressionLevel: this.compressionLevel,
    });
    sql.run(
      INSERT_BLOB_SQL,
      encoded.hash,
      encoded.encoding,
      encoded.dictVersion,
      encoded.rawBytes,
      encoded.payload,
    );
    return {
      kind: "blob",
      hash: encoded.hash,
      encoding: encoded.encoding,
      dictVersion: encoded.dictVersion,
      rawBytes: encoded.rawBytes,
      storedBytes: encoded.payload.byteLength,
      deduplicated: false,
    };
  }

  read(sql: ReadSql, hash: string): Uint8Array | null {
    const row = sql.get<StoredTimelineBlobRow>(SELECT_BLOB_SQL, hash);
    if (!row) return null;
    return decodeTimelineBlob(row, this.dictionaries);
  }

  readMany(sql: ReadSql, hashes: readonly string[]): Map<string, Uint8Array> {
    const unique = deduplicateHashes(hashes);
    const result = new Map<string, Uint8Array>();
    if (unique.length === 0) return result;

    for (const chunk of chunkHashes(unique)) {
      const rows = sql.all<StoredTimelineBlobRow>(selectBlobsInClause(chunk.length), ...chunk);
      for (const row of rows) {
        result.set(row.hash, decodeTimelineBlob(row, this.dictionaries));
      }
    }
    return result;
  }

  async readAsync(database: DaemonDatabase, hash: string): Promise<Uint8Array | null> {
    const rows = await database.readAsync<StoredTimelineBlobRow>({
      sql: SELECT_BLOB_SQL,
      params: [hash],
    });
    const row = rows[0];
    if (!row) return null;
    return decodeTimelineBlobAsync(row, this.dictionaries);
  }

  async readManyAsync(
    database: DaemonDatabase,
    hashes: readonly string[],
  ): Promise<Map<string, Uint8Array>> {
    const unique = deduplicateHashes(hashes);
    const result = new Map<string, Uint8Array>();
    if (unique.length === 0) return result;

    const queries: AsyncReadQuery[] = chunkHashes(unique).map((chunk) => ({
      sql: selectBlobsInClause(chunk.length),
      params: chunk,
    }));
    const batches = await database.readBatchAsync<StoredTimelineBlobRow[]>(queries);
    const rows: StoredTimelineBlobRow[] = [];
    for (const batch of batches) {
      for (const row of batch) rows.push(row);
    }

    const decoded = await Promise.all(
      rows.map(async (row) => ({
        hash: row.hash,
        bytes: await decodeTimelineBlobAsync(row, this.dictionaries),
      })),
    );
    for (const entry of decoded) {
      result.set(entry.hash, entry.bytes);
    }
    return result;
  }

  /**
   * Deletes up to `options.limit` blobs not referenced by any configured table/column, advancing an
   * internal hash cursor across batches and wrapping to catch orphans behind the cursor.
   */
  gcOrphans(sql: WriteSql, options: TimelineBlobGcOptions): TimelineBlobGcResult {
    if (this.selectOrphansSql === null) {
      throw new Error("Cannot garbage-collect timeline blobs without configured reference columns");
    }
    if (!Number.isInteger(options.limit) || options.limit <= 0) {
      throw new RangeError("gcOrphans limit must be a positive integer");
    }

    const candidates = sql
      .all<{ hash: string }>(this.selectOrphansSql, this.gcCursor, this.gcCursor, options.limit)
      .map((row) => row.hash);

    if (candidates.length < options.limit && this.gcCursor !== null) {
      const remaining = options.limit - candidates.length;
      const seen = new Set(candidates);
      const wrappedRows = sql.all<{ hash: string }>(this.selectOrphansSql, null, null, remaining);
      for (const row of wrappedRows) {
        if (!seen.has(row.hash)) {
          seen.add(row.hash);
          candidates.push(row.hash);
        }
      }
      if (candidates.length === options.limit) {
        this.gcCursor = candidates[candidates.length - 1];
      } else {
        this.gcCursor = null;
      }
    } else if (candidates.length === options.limit) {
      this.gcCursor = candidates[candidates.length - 1];
    } else {
      this.gcCursor = null;
    }

    let deleted = 0;
    for (const hash of candidates) {
      deleted += sql.run(DELETE_BLOB_SQL, hash).changes;
    }
    return { deleted };
  }
}

function normalizePayload(payload: Uint8Array | string): Uint8Array {
  return typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
}

function deduplicateHashes(hashes: readonly string[]): string[] {
  if (hashes.length <= 1) return [...hashes];
  return [...new Set(hashes)];
}

function chunkHashes(hashes: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let offset = 0; offset < hashes.length; offset += MAX_IN_CLAUSE_HASHES) {
    chunks.push(hashes.slice(offset, offset + MAX_IN_CLAUSE_HASHES));
  }
  return chunks;
}

function selectBlobsInClause(count: number): string {
  const placeholders = Array.from({ length: count }, () => "?").join(", ");
  return (
    "SELECT hash, encoding, dict_version, raw_bytes, payload " +
    `FROM timeline_blobs WHERE hash IN (${placeholders})`
  );
}

function buildSelectOrphansSql(references: readonly TimelineBlobReferenceColumn[]): string {
  const clauses = references.map(
    (ref, index) =>
      `NOT EXISTS (SELECT 1 FROM ${ref.table} r${index} WHERE r${index}.${ref.column} = b.hash)`,
  );
  return (
    "SELECT b.hash FROM timeline_blobs b " +
    `WHERE (? IS NULL OR b.hash > ?) AND ${clauses.join(" AND ")} ` +
    "ORDER BY b.hash LIMIT ?"
  );
}

function validateReferenceColumns(
  columns: readonly TimelineBlobReferenceColumn[],
): readonly TimelineBlobReferenceColumn[] {
  return columns.map((ref) => {
    if (!SQL_IDENTIFIER_PATTERN.test(ref.table)) {
      throw new RangeError(`Invalid SQL table identifier: '${ref.table}'`);
    }
    if (!SQL_IDENTIFIER_PATTERN.test(ref.column)) {
      throw new RangeError(`Invalid SQL column identifier: '${ref.column}'`);
    }
    return { table: ref.table, column: ref.column };
  });
}
