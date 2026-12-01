import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  openDaemonDatabase,
  type DaemonDatabase,
  type SchemaModule,
} from "../../database/index.js";
import {
  DEFAULT_TIMELINE_BLOB_DICT_VERSION,
  TIMELINE_BLOB_DICT_BYTES,
  TIMELINE_BLOB_DICT_MAGIC,
  TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
  TIMELINE_BLOBS_TABLE_SQL,
  TimelineBlobCorruptionError,
  TimelineBlobStore,
  TimelineBlobUnknownDictionaryError,
  createTimelineBlobDictionaryRegistry,
  loadBundledTimelineBlobDictionaries,
  type TimelineBlobCorruptionReason,
} from "./index.js";
import { selectEncodedBlob } from "./internal/blob-codec.js";

const blobTestSchema: SchemaModule = {
  name: "blob_test",
  migrations: [
    {
      up: (sql) => {
        sql.exec(TIMELINE_BLOBS_TABLE_SQL);
        sql.exec(
          "CREATE TABLE test_rows (id INTEGER PRIMARY KEY, payload_hash TEXT);" +
            "CREATE TABLE test_extra_refs (id INTEGER PRIMARY KEY, blob_hash TEXT);",
        );
      },
    },
  ],
};

function makeCompressiblePayload(exactBytes: number): Uint8Array {
  if (exactBytes === 0) return new Uint8Array(0);
  const chunk = Buffer.from(
    '{"type":"tool_call","status":"completed","detail":{"type":"shell","command":"npm test","output":"PASS src/server/agent/timeline/blob-store.test.ts\\n"}}\n',
    "utf8",
  );
  const out = Buffer.allocUnsafe(exactBytes);
  for (let offset = 0; offset < exactBytes; offset += chunk.length) {
    chunk.copy(out, offset, 0, Math.min(chunk.length, exactBytes - offset));
  }
  return out;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Deterministic incompressible bytes (SHA-256 counter stream) so random-fallback tests never flake. */
function makeIncompressibleBytes(exactBytes: number): Uint8Array {
  const out = Buffer.allocUnsafe(exactBytes);
  let counter = 0;
  for (let offset = 0; offset < exactBytes; offset += 32) {
    const block = createHash("sha256").update(`entropy-${counter++}`).digest();
    block.copy(out, offset, 0, Math.min(32, exactBytes - offset));
  }
  return out;
}

function expectBytesEqual(actual: Uint8Array | null | undefined, expected: Uint8Array): void {
  expect(actual).toBeInstanceOf(Uint8Array);
  expect(Buffer.compare(Buffer.from(actual!), expected)).toBe(0);
}

describe("bundled Zstd timeline dictionary", () => {
  it("loads the immutable 64 KiB v1 Zstd dictionary with valid header and dictID", () => {
    const registry = loadBundledTimelineBlobDictionaries();
    expect(registry.activeVersion).toBe(DEFAULT_TIMELINE_BLOB_DICT_VERSION);
    expect(registry.versions()).toEqual([1]);

    const dict = registry.get(1);
    expect(dict).toBeInstanceOf(Uint8Array);
    expect(dict!.byteLength).toBe(TIMELINE_BLOB_DICT_BYTES);
    const view = new DataView(dict!.buffer, dict!.byteOffset, dict!.byteLength);
    expect(view.getUint32(0, true)).toBe(TIMELINE_BLOB_DICT_MAGIC);
    expect(view.getUint32(4, true)).toBe(1);
    expect(registry.get(0)).toBeUndefined();
    expect(registry.get(2)).toBeUndefined();
  });

  it("supports append-only multi-version registries while validating activeVersion", () => {
    const v1 = loadBundledTimelineBlobDictionaries().get(1)!;
    const v2 = new Uint8Array(v1);
    const registry = createTimelineBlobDictionaryRegistry({
      activeVersion: 2,
      dictionaries: new Map([
        [1, v1],
        [2, v2],
      ]),
    });
    expect(registry.activeVersion).toBe(2);
    expect(registry.versions()).toEqual([1, 2]);
    expect(registry.get(1)).toBe(v1);
    expect(registry.get(2)).toBe(v2);

    expect(() =>
      createTimelineBlobDictionaryRegistry({
        activeVersion: 3,
        dictionaries: new Map([[1, v1]]),
      }),
    ).toThrow(/active dictionary version 3/i);
  });
});

describe("TimelineBlobStore", () => {
  let directory: string;
  let database: DaemonDatabase;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "paseo-blob-store-"));
    database = openDaemonDatabase({
      path: path.join(directory, "paseo.db"),
      modules: [blobTestSchema],
      logger: createTestLogger(),
    });
  });

  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function blobRowCount(): number {
    return database.read(
      (sql) => sql.get<{ n: number }>("SELECT count(*) AS n FROM timeline_blobs")!.n,
    );
  }

  it.each([
    { label: "0 B", size: 0 },
    { label: "2,048 B (exact threshold)", size: TIMELINE_BLOB_INLINE_THRESHOLD_BYTES },
  ])("keeps payload inline without touching timeline_blobs: $label", ({ size }) => {
    const store = new TimelineBlobStore();
    const payload = makeCompressiblePayload(size);

    const putResult = database.write((sql) => store.put(sql, payload));

    expect(putResult.kind).toBe("inline");
    expect(putResult.rawBytes).toBe(size);
    expectBytesEqual(putResult.kind === "inline" ? putResult.payload : null, payload);
    expect(blobRowCount()).toBe(0);
  });

  it.each([
    { label: "2,049 B (1 byte above threshold)", size: TIMELINE_BLOB_INLINE_THRESHOLD_BYTES + 1 },
    { label: "536 KB (largest historical row)", size: 536 * 1024 },
  ])("externalizes and round-trips compressed payload: $label", async ({ size }) => {
    const store = new TimelineBlobStore();
    const payload = makeCompressiblePayload(size);

    const putResult = database.write((sql) => store.put(sql, payload));

    expect(putResult).toMatchObject({
      kind: "blob",
      hash: sha256Hex(payload),
      encoding: "zstd_dict",
      dictVersion: 1,
      rawBytes: size,
      deduplicated: false,
    });
    const storedHash = sha256Hex(payload);
    expect(putResult.kind === "blob" && putResult.storedBytes < size).toBe(true);
    expect(blobRowCount()).toBe(1);

    const readSync = database.read((sql) => store.read(sql, storedHash));
    expectBytesEqual(readSync, payload);

    const batchSync = database.read((sql) => store.readMany(sql, [storedHash, "absent"]));
    expect([...batchSync.keys()]).toEqual([storedHash]);
    expectBytesEqual(batchSync.get(storedHash), payload);

    const readAsync = await store.readAsync(database, storedHash);
    expectBytesEqual(readAsync, payload);

    const batchAsync = await store.readManyAsync(database, [storedHash, "absent"]);
    expect([...batchAsync.keys()]).toEqual([storedHash]);
    expectBytesEqual(batchAsync.get(storedHash), payload);
  });

  it("deduplicates identical > 2 KB payloads by SHA-256", async () => {
    const store = new TimelineBlobStore();
    const text = "repeated tool output line with file path packages/server/src/index.ts\n".repeat(
      60,
    );
    const bytes = Buffer.from(text, "utf8");

    const first = database.write((sql) => store.put(sql, bytes));
    const second = database.write((sql) => store.put(sql, text));

    expect(first).toMatchObject({
      kind: "blob",
      hash: sha256Hex(bytes),
      encoding: "zstd_dict",
      dictVersion: 1,
      rawBytes: bytes.byteLength,
      deduplicated: false,
    });
    expect(second).toMatchObject({
      kind: "blob",
      hash: sha256Hex(bytes),
      encoding: "zstd_dict",
      dictVersion: 1,
      rawBytes: bytes.byteLength,
      deduplicated: true,
    });
    expect(blobRowCount()).toBe(1);
    expectBytesEqual(await store.readAsync(database, sha256Hex(bytes)), bytes);
  });

  it("falls back to raw uncompressed storage when compression does not shrink random bytes", async () => {
    const store = new TimelineBlobStore();
    const randomPayload = makeIncompressibleBytes(4096);

    const putResult = database.write((sql) => store.put(sql, randomPayload));

    expect(putResult).toEqual({
      kind: "blob",
      hash: sha256Hex(randomPayload),
      encoding: "raw",
      dictVersion: 0,
      rawBytes: 4096,
      storedBytes: 4096,
      deduplicated: false,
    });
    expectBytesEqual(
      database.read((sql) => store.read(sql, sha256Hex(randomPayload))),
      randomPayload,
    );
    expectBytesEqual(await store.readAsync(database, sha256Hex(randomPayload)), randomPayload);
  });

  it.each([
    {
      label: "compressed smaller than raw keeps zstd_dict",
      rawLen: 100,
      compLen: 60,
      compressedEncoding: "zstd_dict" as const,
      dictVersion: 1,
      expectedEncoding: "zstd_dict" as const,
      expectedDictVersion: 1,
      expectedPayloadLen: 60,
    },
    {
      label: "compressed equal to raw falls back to raw",
      rawLen: 100,
      compLen: 100,
      compressedEncoding: "zstd_dict" as const,
      dictVersion: 1,
      expectedEncoding: "raw" as const,
      expectedDictVersion: 0,
      expectedPayloadLen: 100,
    },
    {
      label: "compressed larger than raw falls back to raw",
      rawLen: 100,
      compLen: 112,
      compressedEncoding: "zstd" as const,
      dictVersion: 0,
      expectedEncoding: "raw" as const,
      expectedDictVersion: 0,
      expectedPayloadLen: 100,
    },
  ])(
    "selectEncodedBlob decision: $label",
    ({
      rawLen,
      compLen,
      compressedEncoding,
      dictVersion,
      expectedEncoding,
      expectedDictVersion,
      expectedPayloadLen,
    }) => {
      const selected = selectEncodedBlob({
        raw: new Uint8Array(rawLen),
        compressed: new Uint8Array(compLen),
        compressedEncoding,
        dictVersion,
      });
      expect(selected.encoding).toBe(expectedEncoding);
      expect(selected.dictVersion).toBe(expectedDictVersion);
      expect(selected.rawBytes).toBe(rawLen);
      expect(selected.payload.byteLength).toBe(expectedPayloadLen);
    },
  );

  it("supports dictionary-less zstd encoding (dict_version = 0)", async () => {
    const noDictRegistry = createTimelineBlobDictionaryRegistry({
      activeVersion: 0,
      dictionaries: new Map(),
    });
    const store = new TimelineBlobStore({ dictionaries: noDictRegistry });
    const payload = makeCompressiblePayload(4096);

    const putResult = database.write((sql) => store.put(sql, payload));

    expect(putResult).toMatchObject({
      kind: "blob",
      hash: sha256Hex(payload),
      encoding: "zstd",
      dictVersion: 0,
      rawBytes: 4096,
      deduplicated: false,
    });
    expectBytesEqual(
      database.read((sql) => store.read(sql, sha256Hex(payload))),
      payload,
    );
    expectBytesEqual(await store.readAsync(database, sha256Hex(payload)), payload);
  });

  it("preserves NUL bytes and split surrogate JSON strings and returns null for missing hashes", async () => {
    const store = new TimelineBlobStore();
    const binaryWithNul = Buffer.from(
      JSON.stringify({
        prefix: "a\u0000b",
        surrogates: ["\\ud83d", "\\ude00"],
        body: "line with \u0000 null\n".repeat(160),
      }),
      "utf8",
    );
    const putResult = database.write((sql) => store.put(sql, binaryWithNul));
    expect(putResult.kind).toBe("blob");

    const restored = await store.readAsync(database, sha256Hex(binaryWithNul));
    expectBytesEqual(restored, binaryWithNul);

    expect(database.read((sql) => store.read(sql, "0".repeat(64)))).toBeNull();
    expect(await store.readAsync(database, "0".repeat(64))).toBeNull();
    expect(database.read((sql) => store.readMany(sql, [])).size).toBe(0);
    expect((await store.readManyAsync(database, [])).size).toBe(0);
  });

  it.each<{
    label: string;
    corrupt: (hash: string) => void;
    expectedReason: TimelineBlobCorruptionReason;
  }>([
    {
      label: "corrupted zstd frame bytes",
      corrupt: (hash) => {
        database.write((sql) =>
          sql.run(
            "UPDATE timeline_blobs SET payload = ? WHERE hash = ?",
            new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]),
            hash,
          ),
        );
      },
      expectedReason: "decompress_failed",
    },
    {
      label: "raw_bytes smaller than actual decompressed size",
      corrupt: (hash) => {
        database.write((sql) =>
          sql.run("UPDATE timeline_blobs SET raw_bytes = raw_bytes - 100 WHERE hash = ?", hash),
        );
      },
      expectedReason: "byte_length_mismatch",
    },
    {
      label: "raw_bytes larger than actual decompressed size",
      corrupt: (hash) => {
        database.write((sql) =>
          sql.run("UPDATE timeline_blobs SET raw_bytes = raw_bytes + 100 WHERE hash = ?", hash),
        );
      },
      expectedReason: "byte_length_mismatch",
    },
    {
      label: "unknown encoding",
      corrupt: (hash) => {
        database.write((sql) =>
          sql.run("UPDATE timeline_blobs SET encoding = 'lz4' WHERE hash = ?", hash),
        );
      },
      expectedReason: "unknown_encoding",
    },
    {
      label: "non-zero dict_version on zstd without dictionary",
      corrupt: (hash) => {
        database.write((sql) =>
          sql.run(
            "UPDATE timeline_blobs SET encoding = 'zstd', dict_version = 1 WHERE hash = ?",
            hash,
          ),
        );
      },
      expectedReason: "invalid_dict_version",
    },
    {
      label: "negative raw_bytes",
      corrupt: (hash) => {
        database.write((sql) =>
          sql.run("UPDATE timeline_blobs SET raw_bytes = -1 WHERE hash = ?", hash),
        );
      },
      expectedReason: "invalid_raw_bytes",
    },
  ])(
    "rejects corrupted blob on sync and async reads: $label",
    async ({ corrupt, expectedReason }) => {
      const store = new TimelineBlobStore();
      const payload = makeCompressiblePayload(4096);
      const hash = sha256Hex(payload);
      database.write((sql) => store.put(sql, payload));

      corrupt(hash);

      let syncError: unknown;
      try {
        database.read((sql) => store.read(sql, hash));
      } catch (error) {
        syncError = error;
      }
      expect(syncError).toBeInstanceOf(TimelineBlobCorruptionError);
      expect(syncError).toMatchObject({ hash, reason: expectedReason });

      let asyncError: unknown;
      try {
        await store.readAsync(database, hash);
      } catch (error) {
        asyncError = error;
      }
      expect(asyncError).toBeInstanceOf(TimelineBlobCorruptionError);
      expect(asyncError).toMatchObject({ hash, reason: expectedReason });
    },
  );

  it("rejects bit-flipped and truncated raw uncompressed blobs", async () => {
    const store = new TimelineBlobStore();
    const raw = makeIncompressibleBytes(4096);
    const hash = sha256Hex(raw);
    database.write((sql) => store.put(sql, raw));

    const flipped = new Uint8Array(raw);
    flipped[10] ^= 0xff;
    database.write((sql) =>
      sql.run("UPDATE timeline_blobs SET payload = ? WHERE hash = ?", flipped, hash),
    );
    function readFlippedSync(): Uint8Array | null {
      return database.read((sql) => store.read(sql, hash));
    }
    expect(readFlippedSync).toThrow(TimelineBlobCorruptionError);
    await expect(store.readAsync(database, hash)).rejects.toMatchObject({
      hash,
      reason: "hash_mismatch",
    });

    database.write((sql) =>
      sql.run("UPDATE timeline_blobs SET payload = ? WHERE hash = ?", raw.subarray(0, 4000), hash),
    );
    await expect(store.readAsync(database, hash)).rejects.toMatchObject({
      hash,
      reason: "byte_length_mismatch",
      expectedBytes: 4096,
      actualBytes: 4000,
    });
  });

  it("throws TimelineBlobUnknownDictionaryError when dict_version is not registered", async () => {
    const store = new TimelineBlobStore();
    const payload = makeCompressiblePayload(4096);
    const hash = sha256Hex(payload);
    database.write((sql) => store.put(sql, payload));

    database.write((sql) =>
      sql.run("UPDATE timeline_blobs SET dict_version = 99 WHERE hash = ?", hash),
    );

    let syncError: unknown;
    try {
      database.read((sql) => store.read(sql, hash));
    } catch (error) {
      syncError = error;
    }
    expect(syncError).toBeInstanceOf(TimelineBlobUnknownDictionaryError);
    expect(syncError).toMatchObject({ hash, dictVersion: 99 });

    await expect(store.readAsync(database, hash)).rejects.toMatchObject({
      name: "TimelineBlobUnknownDictionaryError",
      hash,
      dictVersion: 99,
    });
  });

  it("keeps historical v1 blobs readable when a registry appends a newer active dictionary version", async () => {
    const v1Dict = loadBundledTimelineBlobDictionaries().get(1)!;
    const storeV1 = new TimelineBlobStore();
    const payloadV1 = makeCompressiblePayload(4096);
    const hashV1 = sha256Hex(payloadV1);
    database.write((sql) => storeV1.put(sql, payloadV1));

    const v2Dict = Buffer.from(
      '{"type":"assistant_message","text":"## Upgraded v2 dictionary sample payload"}\n'.repeat(
        100,
      ),
      "utf8",
    );
    const upgradedRegistry = createTimelineBlobDictionaryRegistry({
      activeVersion: 2,
      dictionaries: new Map<number, Uint8Array>([
        [1, v1Dict],
        [2, v2Dict],
      ]),
    });
    const storeV2 = new TimelineBlobStore({ dictionaries: upgradedRegistry });

    const payloadV2 = Buffer.from(
      '{"type":"assistant_message","text":"## Upgraded v2 dictionary sample payload variant"}\n'.repeat(
        60,
      ),
      "utf8",
    );
    const putV2 = database.write((sql) => storeV2.put(sql, payloadV2));
    expect(putV2).toMatchObject({
      kind: "blob",
      encoding: "zstd_dict",
      dictVersion: 2,
    });

    expectBytesEqual(
      database.read((sql) => storeV2.read(sql, hashV1)),
      payloadV1,
    );
    expectBytesEqual(await storeV2.readAsync(database, sha256Hex(payloadV2)), payloadV2);
  });

  it("never deletes a shared blob while any row in any referencing table still points to it", () => {
    const store = new TimelineBlobStore({
      references: [
        { table: "test_rows", column: "payload_hash" },
        { table: "test_extra_refs", column: "blob_hash" },
      ],
    });
    const shared = makeCompressiblePayload(3500);
    const hash = sha256Hex(shared);

    database.write((sql) => {
      store.put(sql, shared);
      sql.run("INSERT INTO test_rows (id, payload_hash) VALUES (1, ?), (2, ?)", hash, hash);
      sql.run("INSERT INTO test_extra_refs (id, blob_hash) VALUES (1, ?)", hash);
    });

    database.write((sql) => sql.run("DELETE FROM test_rows WHERE id = 1"));
    expect(database.write((sql) => store.gcOrphans(sql, { limit: 10 }))).toEqual({ deleted: 0 });
    expectBytesEqual(
      database.read((sql) => store.read(sql, hash)),
      shared,
    );

    database.write((sql) => sql.run("DELETE FROM test_rows WHERE id = 2"));
    expect(database.write((sql) => store.gcOrphans(sql, { limit: 10 }))).toEqual({ deleted: 0 });
    expectBytesEqual(
      database.read((sql) => store.read(sql, hash)),
      shared,
    );

    database.write((sql) => sql.run("DELETE FROM test_extra_refs WHERE id = 1"));
    expect(database.write((sql) => store.gcOrphans(sql, { limit: 10 }))).toEqual({ deleted: 1 });
    expect(database.read((sql) => store.read(sql, hash))).toBeNull();
    expect(blobRowCount()).toBe(0);
  });

  it("deletes unreferenced blobs in bounded batches and wraps its cursor to catch earlier orphans", () => {
    const store = new TimelineBlobStore({
      references: [{ table: "test_rows", column: "payload_hash" }],
    });

    const hashes: string[] = [];
    database.write((sql) => {
      for (let i = 0; i < 15; i++) {
        const payload = Buffer.from(`unique-blob-${i}-` + "payload-chunk-".repeat(250), "utf8");
        const stored = store.put(sql, payload);
        if (stored.kind === "blob") hashes.push(stored.hash);
      }
      hashes.sort();
      // Keep the first 5 sorted hashes referenced; the remaining 10 are orphaned.
      for (let i = 0; i < 5; i++) {
        sql.run("INSERT INTO test_rows (id, payload_hash) VALUES (?, ?)", i + 1, hashes[i]);
      }
    });

    const deletedCounts: number[] = [];
    for (let step = 0; step < 5; step++) {
      deletedCounts.push(database.write((sql) => store.gcOrphans(sql, { limit: 3 })).deleted);
    }
    expect(deletedCounts).toEqual([3, 3, 3, 1, 0]);
    expect(blobRowCount()).toBe(5);

    // Every still-referenced blob remains readable.
    const liveMap = database.read((sql) => store.readMany(sql, hashes.slice(0, 5)));
    expect(liveMap.size).toBe(5);

    // Deleting two early references (alphabetically before previous cursor) is caught on wrap.
    database.write((sql) => sql.run("DELETE FROM test_rows WHERE id IN (1, 2)"));
    expect(database.write((sql) => store.gcOrphans(sql, { limit: 10 }))).toEqual({ deleted: 2 });
    expect(blobRowCount()).toBe(3);
  });

  it("refuses unsafe gcOrphans calls and invalid SQL reference identifiers", () => {
    expect(
      () => new TimelineBlobStore({ references: [{ table: "bad; DROP TABLE x", column: "hash" }] }),
    ).toThrow(/Invalid SQL table identifier/);
    expect(
      () => new TimelineBlobStore({ references: [{ table: "test_rows", column: "1bad" }] }),
    ).toThrow(/Invalid SQL column identifier/);

    const storeWithoutRefs = new TimelineBlobStore();
    function gcWithoutRefs(): void {
      database.write((sql) => storeWithoutRefs.gcOrphans(sql, { limit: 10 }));
    }
    expect(gcWithoutRefs).toThrow(/reference columns/i);

    const store = new TimelineBlobStore({
      references: [{ table: "test_rows", column: "payload_hash" }],
    });
    function gcWithLimit(limit: number): void {
      database.write((sql) => store.gcOrphans(sql, { limit }));
    }
    expect(() => gcWithLimit(0)).toThrow(/positive integer/);
    expect(() => gcWithLimit(-2)).toThrow(/positive integer/);
  });
});
