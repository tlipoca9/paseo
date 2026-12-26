import { isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import type { AgentMetric, AgentTimelineItem } from "../../agent-sdk-types.js";
import { projectionItemIdentity, type ProjectedTimelineRow } from "../../timeline-projection.js";
import {
  DatabaseClosedError,
  type DaemonDatabase,
  type ReadSql,
  type SchemaModule,
  type WriteSql,
} from "../../../database/index.js";
import {
  TIMELINE_BLOBS_TABLE_SQL,
  shouldExternalizePayload,
  type TimelineBlobGcResult,
  type TimelineBlobStore,
} from "./blob-store.js";
import { ROW_COLUMNS, decodeSingleRowSync } from "./timeline-read-shared.js";
import {
  encodeV3Row,
  extractRowSummary,
  hasV3TextChunks,
  isTextTimelineItemType,
  type EncodedV3Row,
  type StoredRowRecord,
} from "./timeline-v3-codec.js";

const STATE_PHASE_KEY = "legacy_migration_phase";
const STATE_TOUCHED_KEY = "legacy_migration_touched";

const DEFAULT_GC_DELAY_MS = 5_000;
const DEFAULT_GC_BATCH_LIMIT = 200;
const DEFAULT_GC_VACUUM_PAGES = 128;

export type UnsupportedLegacyTimelineSchemaReason =
  | "non_empty_legacy_schema"
  | "incomplete_legacy_migration"
  | "unmigrated_legacy_rows";

/**
 * Thrown during database migration or pre-commit schema validation when a database contains
 * pre-v3 timeline rows or an incomplete v2->v3 migration state.
 */
export class UnsupportedLegacyTimelineSchemaError extends Error {
  constructor(
    readonly reason: UnsupportedLegacyTimelineSchemaReason,
    detail: string,
  ) {
    super(
      `Unsupported legacy timeline database (${reason}): ${detail}. ` +
        "Migrate this database with an earlier Paseo release that includes the v2->v3 row migrator, " +
        "or remove the legacy database file before restarting.",
    );
    this.name = "UnsupportedLegacyTimelineSchemaError";
  }
}

export const SCHEMA_V3 = `
${TIMELINE_BLOBS_TABLE_SQL}
CREATE TABLE IF NOT EXISTS timeline_storage_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
ALTER TABLE timeline_rows ADD COLUMN timestamp TEXT;
ALTER TABLE timeline_rows ADD COLUMN summary TEXT;
ALTER TABLE timeline_rows ADD COLUMN payload_raw_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE timeline_rows ADD COLUMN payload_blob_hash TEXT;
ALTER TABLE timeline_rows ADD COLUMN inline_payload TEXT;
UPDATE timeline_rows SET identity = item_type || ':' || identity WHERE identity IS NOT NULL;
CREATE INDEX timeline_rows_payload_blob ON timeline_rows (payload_blob_hash)
  WHERE payload_blob_hash IS NOT NULL;
CREATE INDEX timeline_rows_legacy_migration ON timeline_rows (scope_id, seq_start)
  WHERE timestamp IS NULL;
`;

/**
 * Schema v3 migration: refuses non-empty pre-v3 databases before executing any DDL so the
 * surrounding migration transaction rolls back cleanly. Empty v1/v2 or fresh databases upgrade
 * and enter `'done'` when `auto_vacuum = INCREMENTAL (2)` or `'vacuum'` otherwise.
 */
export function migrateSchemaV3(sql: WriteSql): void {
  if (sql.get("SELECT 1 FROM timeline_rows LIMIT 1") !== undefined) {
    throw new UnsupportedLegacyTimelineSchemaError(
      "non_empty_legacy_schema",
      "found existing rows in pre-v3 timeline_rows before applying schema v3",
    );
  }
  sql.exec(SCHEMA_V3);
  const autoVacuum = sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")?.auto_vacuum ?? 0;
  const initialPhase = autoVacuum === 2 ? "done" : "vacuum";
  sql.run(
    "INSERT OR REPLACE INTO timeline_storage_state (key, value) VALUES (?, ?)",
    STATE_PHASE_KEY,
    initialPhase,
  );
}

/**
 * O(1) pre-commit schema validation hook for `timelineSchema.validate`.
 * Rejects incomplete/corrupt `legacy_migration_phase` or any row with `timestamp IS NULL`
 * via the covering partial index `timeline_rows_legacy_migration` before transaction commit.
 */
export function validateTimelineSchemaV3(sql: ReadSql): void {
  const phaseRow = sql.get<{ value: string }>(
    "SELECT value FROM timeline_storage_state WHERE key = ?",
    STATE_PHASE_KEY,
  );
  const phase = phaseRow?.value;
  if (phase !== "done" && phase !== "vacuum") {
    throw new UnsupportedLegacyTimelineSchemaError(
      "incomplete_legacy_migration",
      `expected legacy_migration_phase to be 'done' or 'vacuum', found ${
        phase === undefined ? "missing" : `'${phase}'`
      }`,
    );
  }
  if (sql.get("SELECT 1 FROM timeline_rows WHERE timestamp IS NULL LIMIT 1") !== undefined) {
    throw new UnsupportedLegacyTimelineSchemaError(
      "unmigrated_legacy_rows",
      "found timeline_rows entry with NULL timestamp",
    );
  }
}

/**
 * Completes one-time full `VACUUM` activation of `PRAGMA auto_vacuum = INCREMENTAL (2)` when an
 * empty or migrated v3 database opens in phase `'vacuum'` or with `auto_vacuum !== 2`.
 * Pure v3 databases (`phase === 'done'` and `auto_vacuum === 2`) return immediately with zero writes.
 */
export function ensureAutoVacuumIncremental(database: DaemonDatabase): boolean {
  const state = database.read((sql) => ({
    phase:
      sql.get<{ value: string }>(
        "SELECT value FROM timeline_storage_state WHERE key = ?",
        STATE_PHASE_KEY,
      )?.value ?? null,
    autoVacuum: sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")?.auto_vacuum ?? 0,
  }));
  if (state.phase === "done" && state.autoVacuum === 2) return false;
  if (state.phase !== "vacuum" && state.phase !== "done") {
    throw new UnsupportedLegacyTimelineSchemaError(
      "incomplete_legacy_migration",
      `expected legacy_migration_phase to be 'done' or 'vacuum', found ${
        state.phase === null ? "missing" : `'${state.phase}'`
      }`,
    );
  }
  database.vacuum();
  const verified = database.read(
    (sql) => sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")?.auto_vacuum ?? 0,
  );
  if (verified !== 2) {
    throw new Error(`Failed to activate PRAGMA auto_vacuum = INCREMENTAL (2); got ${verified}`);
  }
  database.write((sql) => {
    sql.run(
      "INSERT OR REPLACE INTO timeline_storage_state (key, value) VALUES (?, ?)",
      STATE_PHASE_KEY,
      "done",
    );
    sql.run("DELETE FROM timeline_storage_state WHERE key = ?", STATE_TOUCHED_KEY);
  });
  return true;
}

/** Builds the timeline `SchemaModule` (v1 + v2 + fail-closed v3 migration and pre-commit validator). */
export function createTimelineSchema(schemaV1: string, schemaV2: string): SchemaModule {
  return {
    name: "timeline",
    migrations: [
      { up: (sql) => sql.exec(schemaV1) },
      { breaking: true, up: (sql) => sql.exec(schemaV2) },
      { breaking: true, up: migrateSchemaV3 },
    ],
    validate: validateTimelineSchemaV3,
  };
}

function itemTextValue(item: AgentTimelineItem): string {
  return item.type === "assistant_message" || item.type === "reasoning" ? item.text : "";
}

function persistV3Payload(sql: WriteSql, blobStore: TimelineBlobStore, payloadJson: string | null) {
  if (payloadJson === null) {
    return { rawBytes: 0, blobHash: null as string | null, inline: null as string | null };
  }
  const stored = blobStore.put(sql, payloadJson);
  return stored.kind === "blob"
    ? { rawBytes: stored.rawBytes, blobHash: stored.hash, inline: null }
    : { rawBytes: stored.rawBytes, blobHash: null, inline: payloadJson };
}

function updateV3RowSql(
  sql: WriteSql,
  scopeId: number,
  row: ProjectedTimelineRow,
  encoded: EncodedV3Row,
  payload: { rawBytes: number; blobHash: string | null; inline: string | null },
  summary = encoded.summary,
  rawBytes = payload.rawBytes,
): void {
  sql.run(
    "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ?, " +
      "timestamp = ?, summary = ?, payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    row.seqEnd,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    encoded.skeletonJson,
    encoded.timestamp,
    summary,
    rawBytes,
    payload.blobHash,
    payload.inline,
    scopeId,
    row.seqStart,
  );
}

function sealV3TextRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  row: ProjectedTimelineRow,
  encoded = encodeV3Row(row),
): void {
  sql.run("DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?", scopeId, row.seqStart);
  updateV3RowSql(sql, scopeId, row, encoded, persistV3Payload(sql, blobStore, encoded.payloadJson));
}

export function insertV3Row(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  row: ProjectedTimelineRow,
  flags: { spanStart: boolean; identityLive: boolean },
): void {
  const prev = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (
    prev &&
    isTextTimelineItemType(prev.item_type) &&
    hasV3TextChunks(prev.row) &&
    shouldExternalizePayload(prev.payload_raw_bytes)
  ) {
    const hydrated = decodeSingleRowSync(sql, blobStore, scopeId, prev);
    const prevFull = encodeV3Row(hydrated);
    if (shouldExternalizePayload(prevFull.payloadBytes)) {
      sealV3TextRow(sql, blobStore, scopeId, hydrated, prevFull);
    }
  }
  const isText = isTextTimelineItemType(row.item.type);
  const full = encodeV3Row(row);
  const externalText = isText && shouldExternalizePayload(full.payloadBytes);
  const encoded =
    isText && !externalText ? encodeV3Row(row, { hasTextChunks: true, omitPayload: true }) : full;
  const payload = persistV3Payload(sql, blobStore, encoded.payloadJson);
  const rawBytes =
    isText && !externalText ? Buffer.byteLength(itemTextValue(row.item), "utf8") : payload.rawBytes;
  sql.run(
    "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
      "identity_live, turn_id, turn_trigger, item_type, client_message_id, row, " +
      "timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload) " +
      "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    scopeId,
    row.seqStart,
    row.seqEnd,
    flags.spanStart ? 1 : 0,
    projectionItemIdentity(row.item),
    flags.identityLive ? 1 : 0,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    row.item.type,
    row.item.type === "user_message" ? (row.item.clientMessageId ?? null) : null,
    encoded.skeletonJson,
    encoded.timestamp,
    encoded.summary,
    rawBytes,
    payload.blobHash,
    payload.inline,
  );
}

export function saveV3Row(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  row: ProjectedTimelineRow,
): void {
  if (!isTextTimelineItemType(row.item.type)) {
    const encoded = encodeV3Row(row);
    updateV3RowSql(sql, scopeId, row, encoded, persistV3Payload(sql, blobStore, encoded.payloadJson));
    return;
  }
  const previous = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
    scopeId,
    row.seqStart,
  )!;
  const encoded = encodeV3Row(row, { hasTextChunks: true, omitPayload: true });
  let payload = {
    rawBytes: previous.payload_raw_bytes + Buffer.byteLength(itemTextValue(row.item), "utf8"),
    blobHash: previous.payload_blob_hash,
    inline: previous.inline_payload,
  };
  if (encoded.payloadJson !== null) {
    if (payload.blobHash !== null || payload.inline !== null) {
      const hydrated = decodeSingleRowSync(sql, blobStore, scopeId, previous);
      sealV3TextRow(sql, blobStore, scopeId, {
        ...row,
        item: { ...row.item, text: itemTextValue(hydrated.item) } as AgentTimelineItem,
      });
      return;
    }
    const storedEnv = persistV3Payload(sql, blobStore, encoded.payloadJson);
    payload = { ...payload, blobHash: storedEnv.blobHash, inline: storedEnv.inline };
  }
  const summary =
    previous.summary && previous.summary.length > 0 ? previous.summary : extractRowSummary(row.item);
  updateV3RowSql(sql, scopeId, row, encoded, payload, summary, payload.rawBytes);
}

export function saveV3TextRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  row: ProjectedTimelineRow,
  previous: StoredRowRecord,
): void {
  const full = encodeV3Row(row);
  if (shouldExternalizePayload(full.payloadBytes) || !hasV3TextChunks(previous.row)) {
    sealV3TextRow(sql, blobStore, scopeId, row, full);
    return;
  }
  const chunked = encodeV3Row(row, { hasTextChunks: true, omitPayload: true });
  updateV3RowSql(
    sql,
    scopeId,
    row,
    chunked,
    persistV3Payload(sql, blobStore, chunked.payloadJson),
    chunked.summary,
    Buffer.byteLength(itemTextValue(row.item), "utf8"),
  );
}

export function stampV3TurnMetrics(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  footerSeq: number,
  metrics: AgentMetric[],
): ProjectedTimelineRow {
  const record = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
    scopeId,
    footerSeq,
  )!;
  const row: ProjectedTimelineRow = {
    ...decodeSingleRowSync(sql, blobStore, scopeId, record),
    turnMetrics: metrics,
  };
  if (isTextTimelineItemType(row.item.type)) saveV3TextRow(sql, blobStore, scopeId, row, record);
  else saveV3Row(sql, blobStore, scopeId, row);
  return row;
}

export function insertV3TextChunk(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  if (seq === seqStart) {
    const existing = sql.get<{ row: string }>(
      "SELECT row FROM timeline_rows WHERE scope_id = ? AND seq_start = ?",
      scopeId,
      seqStart,
    );
    if (existing && !hasV3TextChunks(existing.row)) return;
  }
  sql.run(
    "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
    scopeId,
    seqStart,
    seq,
    JSON.stringify(itemTextValue(row.item)),
  );
}

export interface TimelineBlobGcRunOptions {
  limit?: number;
  vacuumPages?: number;
}

export interface TimelineBlobGcCoordinatorOptions {
  autoGc?: boolean;
  gcDelayMs?: number;
  gcBatchLimit?: number;
  gcVacuumPages?: number;
}

/** Coordinates low-priority orphan `timeline_blobs` garbage collection and incremental vacuum. */
export class TimelineBlobGcCoordinator {
  private readonly autoGc: boolean;
  private readonly gcDelayMs: number;
  private readonly gcBatchLimit: number;
  private readonly gcVacuumPages: number;
  private gcTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly database: DaemonDatabase,
    private readonly blobStore: TimelineBlobStore,
    options: TimelineBlobGcCoordinatorOptions = {},
  ) {
    this.autoGc = options.autoGc ?? true;
    this.gcDelayMs = options.gcDelayMs ?? DEFAULT_GC_DELAY_MS;
    this.gcBatchLimit = options.gcBatchLimit ?? DEFAULT_GC_BATCH_LIMIT;
    this.gcVacuumPages = options.gcVacuumPages ?? DEFAULT_GC_VACUUM_PAGES;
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

  close(): Promise<void> {
    this.stopped = true;
    if (this.gcTimer !== null) {
      clearTimeout(this.gcTimer);
      this.gcTimer = null;
    }
    return Promise.resolve();
  }
}
