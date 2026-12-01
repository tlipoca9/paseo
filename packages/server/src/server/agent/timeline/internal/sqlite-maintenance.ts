import { performance } from "node:perf_hooks";
import { projectionItemIdentity, type ProjectedTimelineRow } from "../../timeline-projection.js";
import {
  DatabaseClosedError,
  type DaemonDatabase,
  type ReadSql,
  type WriteSql,
} from "../../../database/index.js";
import {
  TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
  shouldExternalizePayload,
  type TimelineBlobGcResult,
  type TimelineBlobStore,
} from "./blob-store.js";
import {
  decodeStoredRow,
  encodeV3Row,
  isTextTimelineItemType,
  type StoredRowRecord,
} from "./row-codec.js";

export type LegacyMigrationPhase = "rows" | "text" | "vacuum" | "done";

export interface LegacyMigrationStepOptions {
  batchLimit?: number;
  timeBudgetMs?: number;
}

export interface LegacyMigrationStepResult {
  phase: LegacyMigrationPhase;
  migratedRows: number;
  compactedTextRows: number;
  vacuumed: boolean;
  done: boolean;
}

export interface LegacyMigrationRunOptions extends LegacyMigrationStepOptions {
  yieldMs?: number;
}

export interface LegacyMigrationRunResult {
  migratedRows: number;
  compactedTextRows: number;
  vacuumed: boolean;
  batches: number;
}

export interface TimelineBlobGcRunOptions {
  limit?: number;
  vacuumPages?: number;
}

export interface TimelineMaintenanceOptions {
  autoMigrate?: boolean;
  migrationBatchLimit?: number;
  migrationTimeBudgetMs?: number;
  migrationYieldMs?: number;
  autoGc?: boolean;
  gcDelayMs?: number;
  gcBatchLimit?: number;
  gcVacuumPages?: number;
}

const STATE_PHASE_KEY = "legacy_migration_phase";
const STATE_TOUCHED_KEY = "legacy_migration_touched";

const DEFAULT_MIGRATION_BATCH_LIMIT = 50;
const DEFAULT_MIGRATION_TIME_BUDGET_MS = 15;
const DEFAULT_MIGRATION_YIELD_MS = 25;
const DEFAULT_GC_DELAY_MS = 5_000;
const DEFAULT_GC_BATCH_LIMIT = 200;
const DEFAULT_GC_VACUUM_PAGES = 128;

const LEGACY_ROW_COLUMNS =
  "scope_id, seq_start, seq_end, identity, turn_id, item_type, client_message_id, row, " +
  "timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload";

interface ScopedStoredRowRecord extends StoredRowRecord {
  scope_id: number;
}

function readState(sql: ReadSql, key: string): string | null {
  const row = sql.get<{ value: string }>(
    "SELECT value FROM timeline_storage_state WHERE key = ?",
    key,
  );
  return row?.value ?? null;
}

function writeState(sql: WriteSql, key: string, value: string): void {
  sql.run("INSERT OR REPLACE INTO timeline_storage_state (key, value) VALUES (?, ?)", key, value);
}

function parsePhase(raw: string | null): LegacyMigrationPhase {
  if (raw === "rows" || raw === "text" || raw === "vacuum" || raw === "done") return raw;
  return "done";
}

function readLegacyPhase(sql: ReadSql): LegacyMigrationPhase {
  return parsePhase(readState(sql, STATE_PHASE_KEY));
}

function readRowTextChunks(sql: ReadSql, scopeId: number, seqStart: number): string[] {
  return sql
    .all<{ text_json: string }>(
      "SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq",
      scopeId,
      seqStart,
    )
    .map((entry) => JSON.parse(entry.text_json) as string);
}

function storePayload(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  payloadJson: string | null,
): { payloadRawBytes: number; payloadBlobHash: string | null; inlinePayload: string | null } {
  if (payloadJson === null) {
    return { payloadRawBytes: 0, payloadBlobHash: null, inlinePayload: null };
  }
  const stored = blobStore.put(sql, payloadJson);
  if (stored.kind === "blob") {
    return {
      payloadRawBytes: stored.rawBytes,
      payloadBlobHash: stored.hash,
      inlinePayload: null,
    };
  }
  return {
    payloadRawBytes: stored.rawBytes,
    payloadBlobHash: null,
    inlinePayload: payloadJson,
  };
}

function migrateOneLegacyRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  record: ScopedStoredRowRecord,
): void {
  const textChunks = isTextTimelineItemType(record.item_type)
    ? readRowTextChunks(sql, record.scope_id, record.seq_start)
    : undefined;
  const legacyRow = decodeStoredRow(record, { textChunks, hydrate: true }).row;

  if (isTextTimelineItemType(legacyRow.item.type)) {
    const encodedFull = encodeV3Row(legacyRow, { hasTextChunks: false, omitPayload: false });
    const payload = storePayload(sql, blobStore, encodedFull.payloadJson);
    sql.run(
      "DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?",
      record.scope_id,
      record.seq_start,
    );
    sql.run(
      "UPDATE timeline_rows SET row = ?, timestamp = ?, summary = ?, payload_raw_bytes = ?, " +
        "payload_blob_hash = ?, inline_payload = ? WHERE scope_id = ? AND seq_start = ?",
      encodedFull.skeletonJson,
      encodedFull.timestamp,
      encodedFull.summary,
      payload.payloadRawBytes,
      payload.payloadBlobHash,
      payload.inlinePayload,
      record.scope_id,
      record.seq_start,
    );
    return;
  }

  const encoded = encodeV3Row(legacyRow);
  const payload = storePayload(sql, blobStore, encoded.payloadJson);
  const identity = projectionItemIdentity(legacyRow.item);
  sql.run(
    "UPDATE timeline_rows SET identity = ?, row = ?, timestamp = ?, summary = ?, " +
      "payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    identity,
    encoded.skeletonJson,
    encoded.timestamp,
    encoded.summary,
    payload.payloadRawBytes,
    payload.payloadBlobHash,
    payload.inlinePayload,
    record.scope_id,
    record.seq_start,
  );
}

function compactOneTextRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  seqStart: number,
): boolean {
  const record = sql.get<ScopedStoredRowRecord>(
    `SELECT ${LEGACY_ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
    scopeId,
    seqStart,
  );
  if (!record || !isTextTimelineItemType(record.item_type)) {
    sql.run("DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?", scopeId, seqStart);
    return false;
  }
  const chunks = readRowTextChunks(sql, scopeId, seqStart);
  const blobs =
    record.payload_blob_hash !== null
      ? blobStore.readMany(sql, [record.payload_blob_hash])
      : undefined;
  const hydrated: ProjectedTimelineRow = decodeStoredRow(record, {
    blobs,
    textChunks: chunks,
    hydrate: true,
  }).row;
  const encodedFull = encodeV3Row(hydrated, { hasTextChunks: false, omitPayload: false });
  if (!shouldExternalizePayload(encodedFull.payloadBytes)) return false;

  const payload = storePayload(sql, blobStore, encodedFull.payloadJson);
  sql.run("DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?", scopeId, seqStart);
  sql.run(
    "UPDATE timeline_rows SET row = ?, timestamp = ?, summary = ?, payload_raw_bytes = ?, " +
      "payload_blob_hash = ?, inline_payload = ? WHERE scope_id = ? AND seq_start = ?",
    encodedFull.skeletonJson,
    encodedFull.timestamp,
    encodedFull.summary,
    payload.payloadRawBytes,
    payload.payloadBlobHash,
    payload.inlinePayload,
    scopeId,
    seqStart,
  );
  return true;
}

/**
 * Coordinates throttled background legacy row migration, one-time `VACUUM` activation of
 * `auto_vacuum = INCREMENTAL`, and low-priority orphan blob GC for `SqliteTimelineBackend`.
 */
export class TimelineMaintenanceCoordinator {
  private readonly batchLimit: number;
  private readonly timeBudgetMs: number;
  private readonly yieldMs: number;
  private readonly autoGc: boolean;
  private readonly gcDelayMs: number;
  private readonly gcBatchLimit: number;
  private readonly gcVacuumPages: number;
  private migrationPromise: Promise<void> | null = null;
  private migrationTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeMigrationSleep: (() => void) | null = null;
  private gcTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly database: DaemonDatabase,
    private readonly blobStore: TimelineBlobStore,
    options: TimelineMaintenanceOptions = {},
  ) {
    this.batchLimit = options.migrationBatchLimit ?? DEFAULT_MIGRATION_BATCH_LIMIT;
    this.timeBudgetMs = options.migrationTimeBudgetMs ?? DEFAULT_MIGRATION_TIME_BUDGET_MS;
    this.yieldMs = options.migrationYieldMs ?? DEFAULT_MIGRATION_YIELD_MS;
    this.autoGc = options.autoGc ?? true;
    this.gcDelayMs = options.gcDelayMs ?? DEFAULT_GC_DELAY_MS;
    this.gcBatchLimit = options.gcBatchLimit ?? DEFAULT_GC_BATCH_LIMIT;
    this.gcVacuumPages = options.gcVacuumPages ?? DEFAULT_GC_VACUUM_PAGES;

    if (options.autoMigrate !== false && this.hasPendingLegacyMigration()) {
      this.startBackgroundMigration();
    }
  }

  hasPendingLegacyMigration(): boolean {
    return this.database.read((sql) => readLegacyPhase(sql) !== "done");
  }

  migrateLegacyStep(options: LegacyMigrationStepOptions = {}): LegacyMigrationStepResult {
    const batchLimit = options.batchLimit ?? this.batchLimit;
    const timeBudgetMs = options.timeBudgetMs ?? this.timeBudgetMs;
    const phase = this.database.read((sql) => readLegacyPhase(sql));

    if (phase === "done") {
      return { phase: "done", migratedRows: 0, compactedTextRows: 0, vacuumed: false, done: true };
    }

    if (phase === "vacuum") {
      this.database.vacuum();
      this.database.write((sql) => {
        writeState(sql, STATE_PHASE_KEY, "done");
        sql.run("DELETE FROM timeline_storage_state WHERE key = ?", STATE_TOUCHED_KEY);
      });
      return { phase: "done", migratedRows: 0, compactedTextRows: 0, vacuumed: true, done: true };
    }

    if (phase === "rows") {
      return this.database.write((sql) => {
        const candidates = sql.all<ScopedStoredRowRecord>(
          `SELECT ${LEGACY_ROW_COLUMNS} FROM timeline_rows WHERE timestamp IS NULL ` +
            "ORDER BY scope_id, seq_start LIMIT ?",
          batchLimit,
        );
        let migratedRows = 0;
        const started = performance.now();
        for (const candidate of candidates) {
          if (migratedRows > 0 && performance.now() - started >= timeBudgetMs) break;
          migrateOneLegacyRow(sql, this.blobStore, candidate);
          migratedRows += 1;
        }
        if (migratedRows > 0) {
          writeState(sql, STATE_TOUCHED_KEY, "1");
        }
        const moreRows =
          sql.get("SELECT 1 FROM timeline_rows WHERE timestamp IS NULL LIMIT 1") !== undefined;
        const nextPhase: LegacyMigrationPhase = moreRows ? "rows" : "text";
        if (nextPhase !== "rows") {
          writeState(sql, STATE_PHASE_KEY, nextPhase);
        }
        return {
          phase: nextPhase,
          migratedRows,
          compactedTextRows: 0,
          vacuumed: false,
          done: false,
        };
      });
    }

    // phase === "text"
    return this.database.write((sql) => {
      const groups = sql.all<{ scope_id: number; seq_start: number }>(
        "SELECT scope_id, seq_start FROM timeline_text " +
          "GROUP BY scope_id, seq_start HAVING SUM(length(text_json)) > ? " +
          "ORDER BY scope_id, seq_start LIMIT ?",
        TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
        batchLimit,
      );
      let compactedTextRows = 0;
      const started = performance.now();
      for (const group of groups) {
        if (compactedTextRows > 0 && performance.now() - started >= timeBudgetMs) break;
        if (compactOneTextRow(sql, this.blobStore, group.scope_id, group.seq_start)) {
          compactedTextRows += 1;
        }
      }
      if (compactedTextRows > 0) {
        writeState(sql, STATE_TOUCHED_KEY, "1");
      }
      const moreText =
        groups.length === batchLimit &&
        sql.get(
          "SELECT 1 FROM timeline_text GROUP BY scope_id, seq_start " +
            "HAVING SUM(length(text_json)) > ? LIMIT 1",
          TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
        ) !== undefined;
      if (moreText) {
        return {
          phase: "text",
          migratedRows: 0,
          compactedTextRows,
          vacuumed: false,
          done: false,
        };
      }
      const autoVacuumRow = sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum");
      const touched = readState(sql, STATE_TOUCHED_KEY) === "1";
      const needsVacuum = touched || (autoVacuumRow?.auto_vacuum ?? 0) !== 2;
      const nextPhase: LegacyMigrationPhase = needsVacuum ? "vacuum" : "done";
      writeState(sql, STATE_PHASE_KEY, nextPhase);
      if (nextPhase === "done") {
        sql.run("DELETE FROM timeline_storage_state WHERE key = ?", STATE_TOUCHED_KEY);
      }
      return {
        phase: nextPhase,
        migratedRows: 0,
        compactedTextRows,
        vacuumed: false,
        done: nextPhase === "done",
      };
    });
  }

  async runLegacyMigration(
    options: LegacyMigrationRunOptions = {},
  ): Promise<LegacyMigrationRunResult> {
    const yieldMs = options.yieldMs ?? this.yieldMs;
    let migratedRows = 0;
    let compactedTextRows = 0;
    let vacuumed = false;
    let batches = 0;

    while (!this.stopped) {
      const step = this.migrateLegacyStep(options);
      if (step.migratedRows === 0 && step.compactedTextRows === 0 && !step.vacuumed && step.done) {
        break;
      }
      batches += 1;
      migratedRows += step.migratedRows;
      compactedTextRows += step.compactedTextRows;
      vacuumed = vacuumed || step.vacuumed;
      if (step.done) break;
      await this.sleepUnref(yieldMs);
    }

    return { migratedRows, compactedTextRows, vacuumed, batches };
  }

  waitForLegacyMigration(): Promise<void> {
    return this.migrationPromise ?? Promise.resolve();
  }

  gcOrphanBlobs(options: TimelineBlobGcRunOptions = {}): TimelineBlobGcResult {
    const limit = options.limit ?? this.gcBatchLimit;
    const result = this.database.write((sql) => this.blobStore.gcOrphans(sql, { limit }));
    if (result.deleted > 0) {
      this.database.incrementalVacuum(options.vacuumPages ?? this.gcVacuumPages);
    }
    return result;
  }

  scheduleOrphanGc(): void {
    if (!this.autoGc || this.stopped || this.gcTimer !== null) return;
    this.gcTimer = setTimeout(() => {
      this.gcTimer = null;
      if (this.stopped) return;
      try {
        const result = this.gcOrphanBlobs();
        if (result.deleted >= this.gcBatchLimit) {
          this.scheduleOrphanGc();
        }
      } catch (error) {
        if (error instanceof DatabaseClosedError) {
          this.stopped = true;
          return;
        }
        throw error;
      }
    }, this.gcDelayMs);
    this.gcTimer.unref();
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.gcTimer !== null) {
      clearTimeout(this.gcTimer);
      this.gcTimer = null;
    }
    if (this.migrationTimer !== null) {
      clearTimeout(this.migrationTimer);
      this.migrationTimer = null;
    }
    if (this.wakeMigrationSleep !== null) {
      const wake = this.wakeMigrationSleep;
      this.wakeMigrationSleep = null;
      wake();
    }
    if (this.migrationPromise !== null) {
      await this.migrationPromise;
    }
  }

  private startBackgroundMigration(): void {
    if (this.migrationPromise !== null || this.stopped) return;
    this.migrationPromise = (async () => {
      try {
        await this.sleepUnref(this.yieldMs);
        if (this.stopped) return;
        await this.runLegacyMigration({
          batchLimit: this.batchLimit,
          timeBudgetMs: this.timeBudgetMs,
          yieldMs: this.yieldMs,
        });
      } catch (error) {
        if (error instanceof DatabaseClosedError) {
          this.stopped = true;
          return;
        }
        throw error;
      } finally {
        this.migrationPromise = null;
      }
    })();
  }

  private sleepUnref(delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.stopped) {
        resolve();
        return;
      }
      this.wakeMigrationSleep = resolve;
      this.migrationTimer = setTimeout(() => {
        this.migrationTimer = null;
        this.wakeMigrationSleep = null;
        resolve();
      }, delayMs);
      this.migrationTimer.unref();
    });
  }
}
