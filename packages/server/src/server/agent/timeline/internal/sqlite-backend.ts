import { randomUUID } from "node:crypto";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
import { continuesTimelineTurn, isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import type { AgentMetric, AgentTimelineItem } from "../../agent-sdk-types.js";
import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  TimelineDeferredPayloadMeta,
  TimelinePayloadMode,
} from "../../agent-timeline-store-types.js";
import { continuesAssistantMessage, readLastAssistantMessage } from "../../assistant-message.js";
import {
  TimelineProjection,
  coalesceTimelineRetirements,
  foldTimelineRow,
  mergeAssistantEntries,
  projectionItemIdentity,
  selectProjectedEntriesAfter,
  type ProjectedTimelinePageOptions,
  type ProjectedTimelineRow,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";
import type { ProviderSubagentDescriptor } from "../../provider-subagents/store.js";
import type { DaemonDatabase, ReadSql, SchemaModule, WriteSql } from "../../../database/index.js";
import type {
  AgentTimelineBackend,
  RetiredChildSelector,
  TimelineBackendAppendResult,
  TimelineBackendCommitProviderSwitchResult,
  TimelineBackendRetireResult,
  TimelineChild,
  TimelineEntry,
  TimelineHead,
  TimelineProviderSwitchIntent,
  TimelineRewindIntent,
  TimelineScope,
  TimelineSeed,
} from "./backend.js";
import { UnknownTimelineError } from "./backend.js";
import {
  TIMELINE_BLOBS_TABLE_SQL,
  TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
  TimelineBlobStore,
  shouldExternalizePayload,
  type TimelineBlobGcResult,
} from "./blob-store.js";
import { fetchTimelinePage, type TimelinePageSelectionResult } from "./fetch-page.js";
import {
  decodeStoredRow,
  encodeV3Row,
  extractRowSummary,
  hasV3TextChunks,
  isTextTimelineItemType,
  isV3RowSkeletonJson,
  shouldHydrateStoredRow,
  type StoredRowRecord,
} from "./row-codec.js";
import { buildSourceRow } from "./source-row.js";
import {
  fetchTimelinePageAsyncFromSqlite,
  hydrateRowsAsyncFromSqlite,
} from "./sqlite-async-read.js";
import {
  TimelineMaintenanceCoordinator,
  type LegacyMigrationPhase,
  type LegacyMigrationRunOptions,
  type LegacyMigrationRunResult,
  type LegacyMigrationStepOptions,
  type LegacyMigrationStepResult,
  type TimelineBlobGcRunOptions,
  type TimelineMaintenanceOptions,
} from "./sqlite-maintenance.js";

export type {
  LegacyMigrationPhase,
  LegacyMigrationRunOptions,
  LegacyMigrationRunResult,
  LegacyMigrationStepOptions,
  LegacyMigrationStepResult,
  TimelineBlobGcRunOptions,
  TimelineMaintenanceOptions,
};

/**
 * Tables of the timeline store. `timeline_rows` holds projected rows: `row` is the row's JSON,
 * with the text of streamed assistant and reasoning rows kept in `timeline_text` instead, one
 * chunk per source row, so a streamed chunk never rewrites the message. A chunk is stored as a JSON
 * string: node:sqlite reads a TEXT value only up to its first NUL, and a chunk can end inside a
 * surrogate pair, which UTF-8 cannot hold. `retired_by` is the seq of
 * the retirement that took the row out of the conversation. `span_start` marks rows that start a
 * source-coverage span (no earlier active row's `seq_end` reaches them). `identity_live` marks the
 * row an item identity's next update merges into. `timeline_source_ranges` maps every source seq
 * to its active row, or to none for retired rows and retirements. `timeline_retired_keys` holds the
 * turn ids and tool call ids late output is dropped for.
 */
const SCHEMA_V1 = `
CREATE TABLE timeline_scopes (
  id INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL,
  subagent_id TEXT,
  epoch TEXT NOT NULL,
  next_seq INTEGER NOT NULL,
  min_seq INTEGER NOT NULL,
  active_count INTEGER NOT NULL,
  active_max_seq_end INTEGER NOT NULL,
  retirement_count INTEGER NOT NULL,
  rewind TEXT,
  descriptor TEXT,
  child_retired INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX timeline_scopes_root ON timeline_scopes (agent_id) WHERE subagent_id IS NULL;
CREATE UNIQUE INDEX timeline_scopes_child ON timeline_scopes (agent_id, subagent_id)
  WHERE subagent_id IS NOT NULL;

CREATE TABLE timeline_rows (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq_start INTEGER NOT NULL,
  seq_end INTEGER NOT NULL,
  retired_by INTEGER,
  span_start INTEGER NOT NULL,
  identity TEXT,
  identity_live INTEGER NOT NULL,
  turn_id TEXT,
  turn_trigger INTEGER NOT NULL,
  item_type TEXT NOT NULL,
  client_message_id TEXT,
  row TEXT NOT NULL,
  PRIMARY KEY (scope_id, seq_start)
);
CREATE INDEX timeline_rows_active ON timeline_rows (scope_id, seq_start) WHERE retired_by IS NULL;
CREATE INDEX timeline_rows_span ON timeline_rows (scope_id, seq_start)
  WHERE retired_by IS NULL AND span_start = 1;
CREATE INDEX timeline_rows_identity ON timeline_rows (scope_id, identity) WHERE identity_live = 1;
CREATE INDEX timeline_rows_turn ON timeline_rows (scope_id, turn_id, seq_start)
  WHERE retired_by IS NULL AND turn_id IS NOT NULL;
CREATE INDEX timeline_rows_type ON timeline_rows (scope_id, item_type, seq_start)
  WHERE retired_by IS NULL;
CREATE INDEX timeline_rows_client_message ON timeline_rows (scope_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE INDEX timeline_rows_retired ON timeline_rows (scope_id, retired_by, seq_start)
  WHERE retired_by IS NOT NULL;

CREATE TABLE timeline_text (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq_start INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  text_json TEXT NOT NULL,
  PRIMARY KEY (scope_id, seq_start, seq)
);

CREATE TABLE timeline_source_ranges (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  start_seq INTEGER NOT NULL,
  end_seq INTEGER NOT NULL,
  row_seq_start INTEGER,
  PRIMARY KEY (scope_id, start_seq)
);

CREATE TABLE timeline_retirements (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  retire_from_seq INTEGER NOT NULL,
  PRIMARY KEY (scope_id, seq)
);

CREATE TABLE timeline_retired_keys (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (scope_id, kind, key)
);
`;

const SCHEMA_V2 = `
ALTER TABLE timeline_scopes ADD COLUMN provider_switch TEXT;
ALTER TABLE timeline_scopes ADD COLUMN active_segment_start_seq INTEGER NOT NULL DEFAULT 0;
`;

const SCHEMA_V3 = `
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

function migrateSchemaV3(sql: WriteSql): void {
  sql.exec(SCHEMA_V3);
  const hasLegacyRows = sql.get("SELECT 1 FROM timeline_rows LIMIT 1") !== undefined;
  const autoVacuumRow = sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum");
  const needsVacuum = (autoVacuumRow?.auto_vacuum ?? 0) !== 2;
  let initialPhase = "done";
  if (hasLegacyRows) {
    initialPhase = "rows";
  } else if (needsVacuum) {
    initialPhase = "vacuum";
  }
  sql.run(
    "INSERT OR REPLACE INTO timeline_storage_state (key, value) VALUES ('legacy_migration_phase', ?)",
    initialPhase,
  );
}

/** The timeline store's schema in the daemon database. */
export const timelineSchema: SchemaModule = {
  name: "timeline",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { breaking: true, up: (sql) => sql.exec(SCHEMA_V2) },
    { breaking: true, up: migrateSchemaV3 },
  ],
};

export interface SqliteTimelineBackendOptions extends TimelineMaintenanceOptions {
  blobStore?: TimelineBlobStore;
}

const MAX_IN_CLAUSE_PARAMS = 500;

interface ScopeRecord {
  id: number;
  epoch: string;
  next_seq: number;
  min_seq: number;
  active_count: number;
  active_max_seq_end: number;
  retirement_count: number;
  rewind: string | null;
  provider_switch: string | null;
  active_segment_start_seq: number;
  descriptor: string | null;
  child_retired: number;
}

/** The columns turn and message boundaries are decided on, without the row's payload. */
interface RowShape {
  seq_start: number;
  turn_id: string | null;
  turn_trigger: number;
  item_type: string;
}

interface SourceRangeRecord {
  start_seq: number;
  end_seq: number;
  row_seq_start: number | null;
}

interface RetirementRecord {
  seq: number;
  retire_from_seq: number;
}

interface TextRowCandidate {
  row: ProjectedTimelineRow;
  record: StoredRowRecord;
}

interface DecodedRowBatch {
  rows: ProjectedTimelineRow[];
  deferredPayloads: TimelineDeferredPayloadMeta[];
}

const SCOPE_COLUMNS =
  "id, epoch, next_seq, min_seq, active_count, active_max_seq_end, retirement_count, rewind, " +
  "provider_switch, active_segment_start_seq, descriptor, child_retired";
const ROW_COLUMNS =
  "seq_start, seq_end, identity, turn_id, item_type, client_message_id, row, " +
  "timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload";
const SHAPE_COLUMNS = "seq_start, turn_id, turn_trigger, item_type";
const ACTIVE = "scope_id = ? AND retired_by IS NULL";

/** Durable backend: history lives in the daemon database and survives restarts. */
export class SqliteTimelineBackend implements AgentTimelineBackend {
  private readonly blobStore: TimelineBlobStore;
  private readonly maintenance: TimelineMaintenanceCoordinator;

  constructor(
    private readonly database: DaemonDatabase,
    options: SqliteTimelineBackendOptions = {},
  ) {
    this.blobStore =
      options.blobStore ??
      new TimelineBlobStore({
        references: [{ table: "timeline_rows", column: "payload_blob_hash" }],
      });
    this.maintenance = new TimelineMaintenanceCoordinator(database, this.blobStore, options);
  }

  create(scope: TimelineScope, seed: TimelineSeed): TimelineHead {
    return this.database.write((sql) => describe(createScope(sql, this.blobStore, scope, seed)));
  }

  delete(scope: TimelineScope): void {
    const deleted = this.database.write((sql) => {
      if (scope.subagentId === undefined) {
        return sql.run("DELETE FROM timeline_scopes WHERE agent_id = ?", scope.agentId).changes;
      }
      return sql.run(
        "DELETE FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?",
        scope.agentId,
        scope.subagentId,
      ).changes;
    });
    if (deleted > 0) {
      this.maintenance.scheduleOrphanGc();
    }
  }

  head(scope: TimelineScope): TimelineHead | null {
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? describe(record) : null;
    });
  }

  append(scope: TimelineScope, entries: readonly TimelineEntry[]): TimelineBackendAppendResult {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const timestamp = new Date().toISOString();
      const anchors: number[] = [];
      const rows = entries.map((entry) => {
        const row = buildSourceRow(entry, record.next_seq, timestamp);
        anchors.push(foldSourceRow(sql, this.blobStore, record, row));
        record.next_seq = row.seq + 1;
        if (record.min_seq === 0) record.min_seq = row.seq;
        return row;
      });
      saveScopeCounters(sql, record);
      // The rows are built for this call, so the caller can own them.
      return { rows, head: describe(record), anchors };
    });
  }

  isRetired(scope: TimelineScope, entry: TimelineEntry): boolean {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      if (entry.turnId !== undefined && hasRetiredKey(sql, id, "turn", entry.turnId)) return true;
      const identity = timelineItemIdentity(entry.item);
      if (identity === null) return false;
      const projectionIdentity = projectionItemIdentity(entry.item);
      if (projectionIdentity !== null && findIdentityRow(sql, id, projectionIdentity)) return false;
      return hasRetiredKey(sql, id, "identity", identity);
    });
  }

  promptRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const records = sql.all<StoredRowRecord>(
        `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND item_type = 'user_message' ORDER BY seq_start",
        id,
      );
      return decodeRowBatch(sql, this.blobStore, id, records, { mode: "full" }).rows;
    });
  }

  setRewind(scope: TimelineScope, rewind: TimelineRewindIntent | null): TimelineHead {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      record.rewind = rewind ? JSON.stringify(rewind) : null;
      sql.run("UPDATE timeline_scopes SET rewind = ? WHERE id = ?", record.rewind, record.id);
      return describe(record);
    });
  }

  setProviderSwitch(
    scope: TimelineScope,
    providerSwitch: TimelineProviderSwitchIntent | null,
  ): TimelineHead {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      record.provider_switch = providerSwitch ? JSON.stringify(providerSwitch) : null;
      sql.run(
        "UPDATE timeline_scopes SET provider_switch = ? WHERE id = ?",
        record.provider_switch,
        record.id,
      );
      return describe(record);
    });
  }

  commitProviderSwitch(
    scope: TimelineScope,
    input: {
      markerEntry: TimelineEntry;
      nextIntent: TimelineProviderSwitchIntent | null;
    },
  ): TimelineBackendCommitProviderSwitchResult {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const timestamp = new Date().toISOString();
      const row = buildSourceRow(input.markerEntry, record.next_seq, timestamp);
      foldSourceRow(sql, this.blobStore, record, row);
      record.next_seq = row.seq + 1;
      if (record.min_seq === 0) record.min_seq = row.seq;
      record.provider_switch = input.nextIntent
        ? JSON.stringify({ ...input.nextIntent, markerSeq: row.seq })
        : null;
      saveScopeCounters(sql, record);
      sql.run(
        "UPDATE timeline_scopes SET provider_switch = ? WHERE id = ?",
        record.provider_switch,
        record.id,
      );
      return { row, head: describe(record) };
    });
  }

  retire(
    scope: TimelineScope,
    input: { retireFromSeq: number; selectChildren: RetiredChildSelector },
  ): TimelineBackendRetireResult {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const retirement: TimelineRetirement = {
        seq: record.next_seq,
        retireFromSeq: input.retireFromSeq,
      };
      const retiredRows = readActiveRows(sql, this.blobStore, record.id, {
        fromSeq: input.retireFromSeq,
      });
      sql.run(
        "UPDATE timeline_rows SET retired_by = ?, identity_live = 0 " +
          `WHERE ${ACTIVE} AND seq_start >= ?`,
        retirement.seq,
        record.id,
        input.retireFromSeq,
      );
      for (const row of retiredRows) {
        if (row.item.type === "tool_call") {
          addRetiredKey(sql, record.id, "identity", row.item.callId);
        }
        if (
          row.turnId !== undefined &&
          !hasActiveTurn(sql, record.id, row.turnId, record.active_segment_start_seq)
        ) {
          addRetiredKey(sql, record.id, "turn", row.turnId);
        }
      }
      // Ranges of the retired rows stay covered, without a row. They start at or after their row.
      sql.run(
        "UPDATE timeline_source_ranges SET row_seq_start = NULL " +
          "WHERE scope_id = ? AND start_seq >= ? AND row_seq_start >= ?",
        record.id,
        input.retireFromSeq,
        input.retireFromSeq,
      );
      sql.run(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) " +
          "VALUES (?, ?, ?, NULL)",
        record.id,
        retirement.seq,
        retirement.seq,
      );
      sql.run(
        "INSERT INTO timeline_retirements (scope_id, seq, retire_from_seq) VALUES (?, ?, ?)",
        record.id,
        retirement.seq,
        retirement.retireFromSeq,
      );
      const retiredChildIds = [
        ...input.selectChildren(retiredRows, listChildren(sql, scope.agentId)),
      ];
      for (const subagentId of retiredChildIds) {
        sql.run(
          "UPDATE timeline_scopes SET child_retired = 1 WHERE agent_id = ? AND subagent_id = ?",
          scope.agentId,
          subagentId,
        );
      }
      record.next_seq = retirement.seq + 1;
      if (record.min_seq === 0) record.min_seq = retirement.seq;
      record.retirement_count += 1;
      record.active_count -= retiredRows.length;
      record.active_max_seq_end = activeMaxSeqEnd(sql, record.id);
      record.rewind = null;
      saveScopeCounters(sql, record);
      sql.run("UPDATE timeline_scopes SET rewind = NULL WHERE id = ?", record.id);
      return { retirement, retiredRows, retiredChildIds, head: describe(record) };
    });
  }

  children(agentId: string): TimelineChild[] {
    return this.database.read((sql) => listChildren(sql, agentId));
  }

  child(scope: TimelineScope): TimelineChild | null {
    if (scope.subagentId === undefined) return null;
    const subagentId = scope.subagentId;
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? toChild(subagentId, record) : null;
    });
  }

  setChild(scope: TimelineScope, descriptor: ProviderSubagentDescriptor): void {
    this.database.write((sql) => {
      const record = findScope(sql, scope) ?? createScope(sql, this.blobStore, scope, {});
      sql.run(
        "UPDATE timeline_scopes SET descriptor = ? WHERE id = ?",
        JSON.stringify(descriptor),
        record.id,
      );
    });
  }

  attachProviderMessageId(
    scope: TimelineScope,
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): AgentTimelineRow | null {
    return this.database.write((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      if (!record) return null;
      const decoded = decodeSingleRow(sql, this.blobStore, id, record);
      const row: ProjectedTimelineRow = {
        ...decoded,
        providerMessageId,
        ...(options?.providerPromptText !== undefined
          ? { providerPromptText: options.providerPromptText }
          : {}),
      };
      saveFullRow(sql, this.blobStore, id, row);
      return row;
    });
  }

  stampTurnMetrics(
    scope: TimelineScope,
    metrics: AgentMetric[],
    options?: { turnId?: string },
  ): ProjectedTimelineRow | null {
    return this.database.write((sql) => {
      const { id, active_segment_start_seq } = requireScope(sql, scope);
      const footer = turnFooterSeq(sql, id, options?.turnId, active_segment_start_seq);
      if (footer === null) return null;
      const record = sql.get<StoredRowRecord>(
        `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
        id,
        footer,
      )!;
      const hydrated = decodeSingleRow(sql, this.blobStore, id, record);
      const updated: ProjectedTimelineRow = { ...hydrated, turnMetrics: metrics };
      if (isTextTimelineItemType(updated.item.type)) {
        saveTextRow(sql, this.blobStore, id, updated, record);
      } else {
        saveFullRow(sql, this.blobStore, id, updated);
      }
      return updated;
    });
  }

  findSubmittedPrompt(scope: TimelineScope, clientMessageId: string): AgentTimelineRow | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      return record ? decodeSingleRow(sql, this.blobStore, id, record) : null;
    });
  }

  fetch(scope: TimelineScope, options: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      const decodeOptions = {
        mode: options.payloadMode ?? "full",
        expandedSeqStarts:
          options.expandedSeqStarts && options.expandedSeqStarts.length > 0
            ? new Set(options.expandedSeqStarts)
            : undefined,
      };
      return fetchTimelinePage({
        history: {
          epoch: record.epoch,
          minSeq: record.min_seq,
          nextSeq: record.next_seq,
          retirementCount: record.retirement_count,
          activeSegmentStartSeq: record.active_segment_start_seq,
        },
        options,
        selectPage: (page) =>
          new StoredPageSelection(sql, this.blobStore, record, decodeOptions).select(page),
      });
    });
  }

  fetchAsync(
    scope: TimelineScope,
    options: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    return fetchTimelinePageAsyncFromSqlite(this.database, this.blobStore, scope, options);
  }

  hydrateRows(scope: TimelineScope, seqStarts: readonly number[]): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      if (seqStarts.length === 0) return [];
      const uniqueSorted = [...new Set(seqStarts)].sort((left, right) => left - right);
      const records: StoredRowRecord[] = [];
      for (let offset = 0; offset < uniqueSorted.length; offset += MAX_IN_CLAUSE_PARAMS) {
        const chunk = uniqueSorted.slice(offset, offset + MAX_IN_CLAUSE_PARAMS);
        const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
        const batch = sql.all<StoredRowRecord>(
          `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ` +
            `AND seq_start IN (${placeholders}) ORDER BY seq_start`,
          id,
          ...chunk,
        );
        for (const record of batch) records.push(record);
      }
      return decodeRowBatch(sql, this.blobStore, id, records, { mode: "full" }).rows.map((row) =>
        Object.assign(row, { item: limitAgentTimelineItemContent(row.item) }),
      );
    });
  }

  hydrateRowsAsync(
    scope: TimelineScope,
    seqStarts: readonly number[],
  ): Promise<ProjectedTimelineRow[]> {
    return hydrateRowsAsyncFromSqlite(this.database, this.blobStore, scope, seqStarts);
  }

  readRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) =>
      readActiveRows(sql, this.blobStore, requireScope(sql, scope).id, {}),
    );
  }

  lastItem(scope: TimelineScope): AgentTimelineItem | null {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      const last = lastSourceRange(sql, record.id);
      if (!last || last.end_seq !== record.next_seq - 1 || last.row_seq_start === null) return null;
      return readRow(sql, this.blobStore, record.id, last.row_seq_start).item;
    });
  }

  lastAssistantMessage(scope: TimelineScope): string | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const last = sql.get<{ seq_start: number }>(
        `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND item_type = 'assistant_message' ORDER BY seq_start DESC LIMIT 1",
        id,
      );
      if (!last) return null;
      const blobStore = this.blobStore;
      const records = sql.iterate<StoredRowRecord>(
        `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND seq_start <= ? ORDER BY seq_start DESC",
        id,
        last.seq_start,
      );
      function* newestFirst() {
        for (const record of records) {
          if (record.item_type !== "assistant_message" && record.item_type !== "notification")
            break;
          yield decodeSingleRow(sql, blobStore, id, record);
        }
      }
      return readLastAssistantMessage(newestFirst(), (row) => itemText(row.item));
    });
  }

  hasPendingLegacyMigration(): boolean {
    return this.maintenance.hasPendingLegacyMigration();
  }

  migrateLegacyStep(options: LegacyMigrationStepOptions = {}): LegacyMigrationStepResult {
    return this.maintenance.migrateLegacyStep(options);
  }

  runLegacyMigration(options: LegacyMigrationRunOptions = {}): Promise<LegacyMigrationRunResult> {
    return this.maintenance.runLegacyMigration(options);
  }

  waitForLegacyMigration(): Promise<void> {
    return this.maintenance.waitForLegacyMigration();
  }

  /**
   * Deletes up to `limit` unreferenced blobs from `timeline_blobs` and incrementally returns freed
   * pages to the OS without blocking scope deletes.
   */
  gcOrphanBlobs(options: TimelineBlobGcRunOptions = {}): TimelineBlobGcResult {
    return this.maintenance.gcOrphanBlobs(options);
  }

  close(): Promise<void> {
    return this.maintenance.close();
  }

  /** Retired rows, oldest retirement first. Not part of the backend contract; tests read it. */
  retiredRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const records = sql.all<StoredRowRecord>(
        `SELECT ${ROW_COLUMNS} FROM timeline_rows ` +
          "WHERE scope_id = ? AND retired_by IS NOT NULL ORDER BY retired_by, seq_start",
        id,
      );
      return decodeRowBatch(sql, this.blobStore, id, records, { mode: "full" }).rows;
    });
  }
}

function describe(record: ScopeRecord): TimelineHead {
  return {
    epoch: record.epoch,
    seq: record.next_seq - 1,
    size: record.active_count,
    retirementCount: record.retirement_count,
    activeSegmentStartSeq: record.active_segment_start_seq,
    rewind: record.rewind ? (JSON.parse(record.rewind) as TimelineRewindIntent) : null,
    providerSwitch: record.provider_switch
      ? (JSON.parse(record.provider_switch) as TimelineProviderSwitchIntent)
      : null,
  };
}

function toChild(subagentId: string, record: ScopeRecord): TimelineChild {
  return {
    subagentId,
    descriptor: record.descriptor
      ? (JSON.parse(record.descriptor) as ProviderSubagentDescriptor)
      : null,
    retired: record.child_retired === 1,
  };
}

function findScope(sql: ReadSql, scope: TimelineScope): ScopeRecord | undefined {
  return scope.subagentId === undefined
    ? sql.get<ScopeRecord>(
        `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL`,
        scope.agentId,
      )
    : sql.get<ScopeRecord>(
        `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?`,
        scope.agentId,
        scope.subagentId,
      );
}

function requireScope(sql: ReadSql, scope: TimelineScope): ScopeRecord {
  const record = findScope(sql, scope);
  if (!record) throw new UnknownTimelineError(scope);
  return record;
}

function listChildren(sql: ReadSql, agentId: string): TimelineChild[] {
  return sql
    .all<ScopeRecord & { subagent_id: string }>(
      `SELECT ${SCOPE_COLUMNS}, subagent_id FROM timeline_scopes ` +
        "WHERE agent_id = ? AND subagent_id IS NOT NULL",
      agentId,
    )
    .map((record) => toChild(record.subagent_id, record));
}

/** Replaces the scope's history, leaving a root's children as they are. */
function createScope(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scope: TimelineScope,
  seed: TimelineSeed,
): ScopeRecord {
  const existing = findScope(sql, scope);
  if (existing) sql.run("DELETE FROM timeline_scopes WHERE id = ?", existing.id);
  const timestamp = seed.timestamp ?? new Date().toISOString();
  const startSeq = seed.nextSeq ?? 1;
  const sourceRows = seed.rows?.length
    ? seed.rows.map((row) => ({ ...row }))
    : (seed.entries ?? []).map((entry, index) =>
        buildSourceRow(entry, startSeq + index, timestamp),
      );
  const nextSeq = sourceRows.reduce((next, row) => Math.max(next, row.seq + 1), startSeq);
  // A seed is already in memory; projecting it there reuses the projection's seeding rules.
  const projection = new TimelineProjection(sourceRows);
  const rows = projection.getRows();
  const activeSegmentStartSeq = projection.getActiveSegmentStartSeq();
  const record: ScopeRecord = {
    id: 0,
    epoch: seed.epoch ?? randomUUID(),
    next_seq: nextSeq,
    min_seq: rows[0]?.seqStart ?? 0,
    active_count: rows.length,
    active_max_seq_end: 0,
    retirement_count: 0,
    rewind: null,
    provider_switch: null,
    active_segment_start_seq: activeSegmentStartSeq,
    descriptor: null,
    child_retired: 0,
  };
  record.id = sql.get<{ id: number }>(
    "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
      "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
      "VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?) RETURNING id",
    scope.agentId,
    scope.subagentId ?? null,
    record.epoch,
    record.next_seq,
    record.min_seq,
    record.active_count,
    record.active_segment_start_seq,
  )!.id;
  const liveIdentityAt = new Map<string, number>();
  for (const row of rows) {
    const identity = projectionItemIdentity(row.item);
    if (identity !== null) {
      if (row.item.type === "tool_call" && row.seqStart <= activeSegmentStartSeq) continue;
      liveIdentityAt.set(identity, row.seqStart);
    }
  }
  const ranges: (TimelineSeqRange & { rowSeqStart: number })[] = [];
  for (const row of rows) {
    const identity = projectionItemIdentity(row.item);
    insertNewRow(sql, blobStore, record.id, row, row.seqStart, {
      spanStart: record.active_max_seq_end < row.seqStart,
      identityLive: identity !== null && liveIdentityAt.get(identity) === row.seqStart,
    });
    record.active_max_seq_end = Math.max(record.active_max_seq_end, row.seqEnd);
    for (const range of row.sourceSeqRanges) ranges.push({ ...range, rowSeqStart: row.seqStart });
  }
  ranges.sort((left, right) => left.startSeq - right.startSeq);
  for (const range of ranges) {
    insertSourceRange(sql, record.id, range.startSeq, range.endSeq, range.rowSeqStart);
  }
  saveScopeCounters(sql, record);
  return record;
}

/** Folds one source row into the stored projection, mirroring `TimelineProjection.append`. */
function foldSourceRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  record: ScopeRecord,
  row: AgentTimelineRow,
): number {
  const identity = projectionItemIdentity(row.item);
  const identityRecord = identity === null ? undefined : findIdentityRow(sql, record.id, identity);
  if (identityRecord) {
    const fold = foldTimelineRow({
      row,
      identityRow: decodeSingleRow(sql, blobStore, record.id, identityRecord),
      lastRow: undefined,
    });
    if (fold.kind === "identity") {
      saveFullRow(sql, blobStore, record.id, fold.row);
      // Rows the longer coverage now reaches no longer start a span.
      sql.run(
        `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
          "AND seq_start > ? AND seq_start <= ?",
        record.id,
        fold.row.seqStart,
        fold.row.seqEnd,
      );
      coverSourceSeq(sql, record, row.seq, fold.row);
      return fold.row.seqStart;
    }
  }
  const lastCandidate = lastActiveRowCandidate(sql, blobStore, record.id);
  const lastTextRow =
    isTextTimelineItemType(row.item.type) &&
    lastCandidate !== undefined &&
    isTextTimelineItemType(lastCandidate.record.item_type)
      ? lastCandidate
      : undefined;
  const fold = foldTimelineRow({ row, identityRow: undefined, lastRow: lastTextRow?.row });
  if (fold.kind === "adjacent" && lastTextRow !== undefined) {
    // `lastTextRow.row` has empty text, so `fold.row` carries only this new chunk.
    insertText(sql, record.id, fold.row.seqStart, row.seq, fold.row);
    updateStreamedTextMetadata(sql, blobStore, record.id, fold.row, lastTextRow.record);
    coverSourceSeq(sql, record, row.seq, fold.row);
    return fold.row.seqStart;
  }
  const steeredAssistant =
    fold.row.item.type === "assistant_message" && fold.row.item.messageId !== undefined
      ? findSteeredAssistantRow(sql, blobStore, record.id, fold.row)
      : undefined;
  if (steeredAssistant) {
    const merged = mergeAssistantEntries(steeredAssistant.row, fold.row);
    const updated: ProjectedTimelineRow = { ...merged, seq: merged.seqEnd };
    // `steeredAssistant.row` has empty text, so `updated` carries only the new chunk.
    insertText(sql, record.id, updated.seqStart, row.seq, updated);
    updateStreamedTextMetadata(sql, blobStore, record.id, updated, steeredAssistant.record);
    sql.run(
      `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
        "AND seq_start > ? AND seq_start <= ?",
      record.id,
      updated.seqStart,
      updated.seqEnd,
    );
    coverSourceSeq(sql, record, row.seq, updated);
    return updated.seqStart;
  }
  if (lastCandidate !== undefined) {
    maybeSealStreamedTextRow(sql, blobStore, record.id, lastCandidate.record);
  }
  if (fold.row.item.type === "provider_switch") {
    record.active_segment_start_seq = fold.row.seqStart;
    sql.run(
      "UPDATE timeline_rows SET identity_live = 0 " +
        "WHERE scope_id = ? AND identity_live = 1 AND item_type = 'tool_call'",
      record.id,
    );
    sql.run("DELETE FROM timeline_retired_keys WHERE scope_id = ?", record.id);
  }
  if (identity !== null) {
    sql.run(
      "UPDATE timeline_rows SET identity_live = 0 " +
        "WHERE scope_id = ? AND identity = ? AND identity_live = 1",
      record.id,
      identity,
    );
  }
  insertNewRow(sql, blobStore, record.id, fold.row, row.seq, {
    spanStart: record.active_max_seq_end < fold.row.seqStart,
    identityLive: identity !== null,
  });
  record.active_count += 1;
  coverSourceSeq(sql, record, row.seq, fold.row);
  return fold.row.seqStart;
}

/** Records that `seq` is covered by `row`, extending the last source range when contiguous. */
function coverSourceSeq(
  sql: WriteSql,
  record: ScopeRecord,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  record.active_max_seq_end = Math.max(record.active_max_seq_end, row.seqEnd);
  const last = lastSourceRange(sql, record.id);
  if (last && last.row_seq_start === row.seqStart && last.end_seq + 1 === seq) {
    sql.run(
      "UPDATE timeline_source_ranges SET end_seq = ? WHERE scope_id = ? AND start_seq = ?",
      seq,
      record.id,
      last.start_seq,
    );
    return;
  }
  insertSourceRange(sql, record.id, seq, seq, row.seqStart);
}

function lastSourceRange(sql: ReadSql, scopeId: number): SourceRangeRecord | undefined {
  return sql.get<SourceRangeRecord>(
    "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
      "WHERE scope_id = ? ORDER BY start_seq DESC LIMIT 1",
    scopeId,
  );
}

function insertSourceRange(
  sql: WriteSql,
  scopeId: number,
  startSeq: number,
  endSeq: number,
  rowSeqStart: number | null,
): void {
  sql.run(
    "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) " +
      "VALUES (?, ?, ?, ?)",
    scopeId,
    startSeq,
    endSeq,
    rowSeqStart,
  );
}

function saveScopeCounters(sql: WriteSql, record: ScopeRecord): void {
  sql.run(
    "UPDATE timeline_scopes SET next_seq = ?, min_seq = ?, active_count = ?, " +
      "active_max_seq_end = ?, retirement_count = ?, active_segment_start_seq = ? WHERE id = ?",
    record.next_seq,
    record.min_seq,
    record.active_count,
    record.active_max_seq_end,
    record.retirement_count,
    record.active_segment_start_seq,
    record.id,
  );
}

/** The highest `seq_end` of the active rows: the end of the last span. */
function activeMaxSeqEnd(sql: ReadSql, scopeId: number): number {
  const lastSpan = sql.get<{ seq_start: number }>(
    `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
      "ORDER BY seq_start DESC LIMIT 1",
    scopeId,
  );
  if (!lastSpan) return 0;
  return sql.get<{ max: number }>(
    `SELECT MAX(seq_end) AS max FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ?`,
    scopeId,
    lastSpan.seq_start,
  )!.max;
}

function itemText(item: AgentTimelineItem): string {
  return item.type === "assistant_message" || item.type === "reasoning" ? item.text : "";
}

interface StoredPayloadColumns {
  payloadRawBytes: number;
  payloadBlobHash: string | null;
  inlinePayload: string | null;
}

function persistPayload(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  payloadJson: string | null,
): StoredPayloadColumns {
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

function insertNewRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  row: ProjectedTimelineRow,
  sourceSeq: number,
  flags: { spanStart: boolean; identityLive: boolean },
): void {
  if (isTextTimelineItemType(row.item.type)) {
    const encodedFull = encodeV3Row(row, { hasTextChunks: false, omitPayload: false });
    if (shouldExternalizePayload(encodedFull.payloadBytes)) {
      const payload = persistPayload(sql, blobStore, encodedFull.payloadJson);
      insertEncodedRow(
        sql,
        scopeId,
        row,
        flags,
        encodedFull.skeletonJson,
        encodedFull.timestamp,
        encodedFull.summary,
        payload,
      );
      return;
    }
    const encodedChunked = encodeV3Row(row, { hasTextChunks: true, omitPayload: true });
    const textBytes = Buffer.byteLength(itemText(row.item), "utf8");
    const envPayload = persistPayload(sql, blobStore, encodedChunked.payloadJson);
    insertEncodedRow(
      sql,
      scopeId,
      row,
      flags,
      encodedChunked.skeletonJson,
      encodedChunked.timestamp,
      encodedChunked.summary,
      {
        payloadRawBytes: textBytes,
        payloadBlobHash: envPayload.payloadBlobHash,
        inlinePayload: envPayload.inlinePayload,
      },
    );
    insertText(sql, scopeId, row.seqStart, sourceSeq, row);
    return;
  }

  const encoded = encodeV3Row(row);
  const payload = persistPayload(sql, blobStore, encoded.payloadJson);
  insertEncodedRow(
    sql,
    scopeId,
    row,
    flags,
    encoded.skeletonJson,
    encoded.timestamp,
    encoded.summary,
    payload,
  );
}

function insertEncodedRow(
  sql: WriteSql,
  scopeId: number,
  row: ProjectedTimelineRow,
  flags: { spanStart: boolean; identityLive: boolean },
  skeletonJson: string,
  timestamp: string,
  summary: string,
  payload: StoredPayloadColumns,
): void {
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
    skeletonJson,
    timestamp,
    summary,
    payload.payloadRawBytes,
    payload.payloadBlobHash,
    payload.inlinePayload,
  );
}

/** Rewrites an existing non-streamed row's skeleton and payload (inline or externalized). */
function saveFullRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  row: ProjectedTimelineRow,
): void {
  const encoded = encodeV3Row(row);
  const payload = persistPayload(sql, blobStore, encoded.payloadJson);
  sql.run(
    "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ?, " +
      "timestamp = ?, summary = ?, payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    row.seqEnd,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    encoded.skeletonJson,
    encoded.timestamp,
    encoded.summary,
    payload.payloadRawBytes,
    payload.payloadBlobHash,
    payload.inlinePayload,
    scopeId,
    row.seqStart,
  );
}

/**
 * Updates metadata of a streamed text row without rewriting earlier chunks or overwriting any
 * previously externalized base text blob.
 */
function updateStreamedTextMetadata(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  chunkRow: ProjectedTimelineRow,
  previous: StoredRowRecord,
): void {
  const chunkText = itemText(chunkRow.item);
  const addedBytes = Buffer.byteLength(chunkText, "utf8");
  const totalBytes = previous.payload_raw_bytes + addedBytes;
  const encoded = encodeV3Row(chunkRow, { hasTextChunks: true, omitPayload: true });
  const summary =
    previous.summary !== null && previous.summary.length > 0
      ? previous.summary
      : extractRowSummary(chunkRow.item);

  let payloadBlobHash = previous.payload_blob_hash;
  let inlinePayload = previous.inline_payload;
  if (encoded.payloadJson !== null) {
    // Spilled envelope fields appeared on update; merge with existing payload if present.
    if (payloadBlobHash !== null || inlinePayload !== null) {
      const hydrated = decodeSingleRow(sql, blobStore, scopeId, previous);
      const mergedRow: ProjectedTimelineRow = {
        ...chunkRow,
        item: { ...chunkRow.item, text: itemText(hydrated.item) } as AgentTimelineItem,
      };
      const fullEncoded = encodeV3Row(mergedRow, { hasTextChunks: false, omitPayload: false });
      const stored = persistPayload(sql, blobStore, fullEncoded.payloadJson);
      sql.run(
        "DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?",
        scopeId,
        chunkRow.seqStart,
      );
      sql.run(
        "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ?, " +
          "timestamp = ?, summary = ?, payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
          "WHERE scope_id = ? AND seq_start = ?",
        chunkRow.seqEnd,
        chunkRow.turnId ?? null,
        isTimelineTurnTrigger(chunkRow.item) ? 1 : 0,
        fullEncoded.skeletonJson,
        fullEncoded.timestamp,
        fullEncoded.summary,
        stored.payloadRawBytes,
        stored.payloadBlobHash,
        stored.inlinePayload,
        scopeId,
        chunkRow.seqStart,
      );
      return;
    }
    const storedEnv = persistPayload(sql, blobStore, encoded.payloadJson);
    payloadBlobHash = storedEnv.payloadBlobHash;
    inlinePayload = storedEnv.inlinePayload;
  }

  sql.run(
    "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ?, " +
      "timestamp = ?, summary = ?, payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    chunkRow.seqEnd,
    chunkRow.turnId ?? null,
    isTimelineTurnTrigger(chunkRow.item) ? 1 : 0,
    encoded.skeletonJson,
    encoded.timestamp,
    summary,
    totalBytes,
    payloadBlobHash,
    inlinePayload,
    scopeId,
    chunkRow.seqStart,
  );
}

/** Updates a text row (e.g. `stampTurnMetrics`), compacting chunks into a blob if > 2 KB. */
function saveTextRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  hydratedRow: ProjectedTimelineRow,
  previous: StoredRowRecord,
): void {
  const fullEncoded = encodeV3Row(hydratedRow, { hasTextChunks: false, omitPayload: false });
  if (shouldExternalizePayload(fullEncoded.payloadBytes) || !hasV3TextChunks(previous.row)) {
    const payload = persistPayload(sql, blobStore, fullEncoded.payloadJson);
    sql.run(
      "DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?",
      scopeId,
      hydratedRow.seqStart,
    );
    sql.run(
      "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ?, " +
        "timestamp = ?, summary = ?, payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
        "WHERE scope_id = ? AND seq_start = ?",
      hydratedRow.seqEnd,
      hydratedRow.turnId ?? null,
      isTimelineTurnTrigger(hydratedRow.item) ? 1 : 0,
      fullEncoded.skeletonJson,
      fullEncoded.timestamp,
      fullEncoded.summary,
      payload.payloadRawBytes,
      payload.payloadBlobHash,
      payload.inlinePayload,
      scopeId,
      hydratedRow.seqStart,
    );
    return;
  }

  const chunkedEncoded = encodeV3Row(hydratedRow, { hasTextChunks: true, omitPayload: true });
  const envPayload = persistPayload(sql, blobStore, chunkedEncoded.payloadJson);
  sql.run(
    "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ?, " +
      "timestamp = ?, summary = ?, payload_raw_bytes = ?, payload_blob_hash = ?, inline_payload = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    hydratedRow.seqEnd,
    hydratedRow.turnId ?? null,
    isTimelineTurnTrigger(hydratedRow.item) ? 1 : 0,
    chunkedEncoded.skeletonJson,
    chunkedEncoded.timestamp,
    chunkedEncoded.summary,
    Buffer.byteLength(itemText(hydratedRow.item), "utf8"),
    envPayload.payloadBlobHash,
    envPayload.inlinePayload,
    scopeId,
    hydratedRow.seqStart,
  );
}

/**
 * Compacts a completed streamed text row into `timeline_blobs` once its accumulated chunks exceed
 * the inline threshold, freeing its per-chunk rows in `timeline_text`.
 */
function maybeSealStreamedTextRow(
  sql: WriteSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  record: StoredRowRecord,
): void {
  if (!isTextTimelineItemType(record.item_type)) return;
  if (!hasV3TextChunks(record.row)) return;
  if (!shouldExternalizePayload(record.payload_raw_bytes)) return;
  const hydrated = decodeSingleRow(sql, blobStore, scopeId, record);
  const fullEncoded = encodeV3Row(hydrated, { hasTextChunks: false, omitPayload: false });
  if (!shouldExternalizePayload(fullEncoded.payloadBytes)) return;
  const payload = persistPayload(sql, blobStore, fullEncoded.payloadJson);
  sql.run(
    "DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ?",
    scopeId,
    record.seq_start,
  );
  sql.run(
    "UPDATE timeline_rows SET row = ?, timestamp = ?, summary = ?, payload_raw_bytes = ?, " +
      "payload_blob_hash = ?, inline_payload = ? WHERE scope_id = ? AND seq_start = ?",
    fullEncoded.skeletonJson,
    fullEncoded.timestamp,
    fullEncoded.summary,
    payload.payloadRawBytes,
    payload.payloadBlobHash,
    payload.inlinePayload,
    scopeId,
    record.seq_start,
  );
}

function insertText(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  sql.run(
    "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
    scopeId,
    seqStart,
    seq,
    JSON.stringify(itemText(row.item)),
  );
}

function selectTextChunksBatch(
  sql: ReadSql,
  scopeId: number,
  seqStarts: readonly number[],
): Map<number, string[]> {
  const result = new Map<number, string[]>();
  if (seqStarts.length === 0) return result;
  for (let offset = 0; offset < seqStarts.length; offset += MAX_IN_CLAUSE_PARAMS) {
    const chunk = seqStarts.slice(offset, offset + MAX_IN_CLAUSE_PARAMS);
    const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
    const rows = sql.all<{ seq_start: number; text_json: string }>(
      `SELECT seq_start, text_json FROM timeline_text WHERE scope_id = ? ` +
        `AND seq_start IN (${placeholders}) ORDER BY seq_start, seq`,
      scopeId,
      ...chunk,
    );
    for (const entry of rows) {
      let list = result.get(entry.seq_start);
      if (!list) {
        list = [];
        result.set(entry.seq_start, list);
      }
      list.push(JSON.parse(entry.text_json) as string);
    }
  }
  return result;
}

function recordHasExternalizedOrLargeLegacyPayload(record: StoredRowRecord): boolean {
  if (record.payload_blob_hash !== null) return true;
  if (!isV3RowSkeletonJson(record.row)) {
    return Buffer.byteLength(record.row, "utf8") > TIMELINE_BLOB_INLINE_THRESHOLD_BYTES;
  }
  return false;
}

function decodeRowBatch(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  records: readonly StoredRowRecord[],
  options: { mode: TimelinePayloadMode; expandedSeqStarts?: ReadonlySet<number> },
): DecodedRowBatch {
  if (records.length === 0) return { rows: [], deferredPayloads: [] };

  const hydrateFlags = records.map((record) =>
    shouldHydrateStoredRow({
      itemType: record.item_type,
      seqStart: record.seq_start,
      mode: options.mode,
      hasBlob: recordHasExternalizedOrLargeLegacyPayload(record),
      expandedSeqStarts: options.expandedSeqStarts,
    }),
  );

  const neededHashes: string[] = [];
  const neededTextSeqStarts: number[] = [];
  for (let i = 0; i < records.length; i += 1) {
    if (!hydrateFlags[i]) continue;
    const record = records[i];
    if (record.payload_blob_hash !== null) {
      neededHashes.push(record.payload_blob_hash);
    }
    if (isTextTimelineItemType(record.item_type) && hasV3TextChunks(record.row)) {
      neededTextSeqStarts.push(record.seq_start);
    }
  }

  const blobs = neededHashes.length > 0 ? blobStore.readMany(sql, neededHashes) : undefined;
  const textChunksBySeq =
    neededTextSeqStarts.length > 0
      ? selectTextChunksBatch(sql, scopeId, neededTextSeqStarts)
      : undefined;

  const rows: ProjectedTimelineRow[] = [];
  const deferredPayloads: TimelineDeferredPayloadMeta[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const decoded = decodeStoredRow(record, {
      blobs,
      textChunks: textChunksBySeq?.get(record.seq_start),
      hydrate: hydrateFlags[i],
    });
    rows.push(decoded.row);
    if (decoded.deferred !== undefined) {
      deferredPayloads.push(decoded.deferred);
    }
  }
  return { rows, deferredPayloads };
}

function decodeSingleRow(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  record: StoredRowRecord,
): ProjectedTimelineRow {
  return decodeRowBatch(sql, blobStore, scopeId, [record], { mode: "full" }).rows[0]!;
}

/**
 * Decodes a text row's metadata envelope with empty text (`item.text = ""`) so `foldTimelineRow`
 * can decide continuation without reading all prior chunks from `timeline_text`.
 */
function decodeTextRowWithoutText(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  record: StoredRowRecord,
): ProjectedTimelineRow {
  if (!isV3RowSkeletonJson(record.row)) {
    const legacy = JSON.parse(record.row) as ProjectedTimelineRow;
    if (legacy.item.type === "assistant_message" || legacy.item.type === "reasoning") {
      return { ...legacy, item: { ...legacy.item, text: "" } };
    }
    return legacy;
  }
  const hasSpilledEnvelope = record.row.includes('"sp":1');
  if (hasSpilledEnvelope) {
    const blobs =
      record.payload_blob_hash !== null
        ? blobStore.readMany(sql, [record.payload_blob_hash])
        : undefined;
    const decoded = decodeStoredRow(record, { blobs, hydrate: true }).row;
    if (decoded.item.type === "assistant_message" || decoded.item.type === "reasoning") {
      return { ...decoded, item: { ...decoded.item, text: "" } };
    }
    return decoded;
  }
  const skeleton = decodeStoredRow(record, { hydrate: false }).row;
  if (skeleton.item.type === "assistant_message" || skeleton.item.type === "reasoning") {
    return { ...skeleton, item: { ...skeleton.item, text: "" } };
  }
  return skeleton;
}

function readRow(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  seqStart: number,
): ProjectedTimelineRow {
  const record = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
    scopeId,
    seqStart,
  )!;
  return decodeSingleRow(sql, blobStore, scopeId, record);
}

function readRowsByAnchors(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  anchors: readonly number[],
  options: { mode: TimelinePayloadMode; expandedSeqStarts?: ReadonlySet<number> } = {
    mode: "full",
  },
): DecodedRowBatch {
  if (anchors.length === 0) return { rows: [], deferredPayloads: [] };
  const sorted = [...anchors].sort((left, right) => left - right);
  const records: StoredRowRecord[] = [];
  for (let offset = 0; offset < sorted.length; offset += MAX_IN_CLAUSE_PARAMS) {
    const chunk = sorted.slice(offset, offset + MAX_IN_CLAUSE_PARAMS);
    const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
    const batch = sql.all<StoredRowRecord>(
      `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? ` +
        `AND seq_start IN (${placeholders}) ORDER BY seq_start`,
      scopeId,
      ...chunk,
    );
    for (const record of batch) records.push(record);
  }
  return decodeRowBatch(sql, blobStore, scopeId, records, options);
}

/** Active rows anchored in `[fromSeq, beforeSeq)`, in display order. */
function readActiveRows(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  range: { fromSeq?: number; beforeSeq?: number },
): ProjectedTimelineRow[] {
  return readActiveRowsWithOptions(sql, blobStore, scopeId, range, { mode: "full" }).rows;
}

function readActiveRowsWithOptions(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  range: { fromSeq?: number; beforeSeq?: number },
  options: { mode: TimelinePayloadMode; expandedSeqStarts?: ReadonlySet<number> },
): DecodedRowBatch {
  const records = sql.all<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ` +
      "AND seq_start >= ? AND seq_start < ? ORDER BY seq_start",
    scopeId,
    range.fromSeq ?? Number.MIN_SAFE_INTEGER,
    range.beforeSeq ?? Number.MAX_SAFE_INTEGER,
  );
  return decodeRowBatch(sql, blobStore, scopeId, records, options);
}

/** The last active row if present, decoding text rows without their text chunks. */
function lastActiveRowCandidate(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
): TextRowCandidate | undefined {
  const record = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (!record) return undefined;
  if (!isTextTimelineItemType(record.item_type)) {
    return { row: decodeStoredRow(record, { hydrate: false }).row, record };
  }
  return { row: decodeTextRowWithoutText(sql, blobStore, record), record };
}

/**
 * Finds an active assistant message immediately preceding a trailing run of `user_message` rows
 * recorded mid-stream (as a steer is), mirroring `assistantContinuationIndex` in
 * `TimelineProjection`.
 */
function findSteeredAssistantRow(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  entry: ProjectedTimelineRow,
): TextRowCandidate | undefined {
  const candidate = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND item_type != 'user_message' ` +
      "ORDER BY seq_start DESC LIMIT 1",
    scopeId,
  );
  if (!candidate || candidate.item_type !== "assistant_message") return undefined;
  const coverage = sql.get<{ max_end: number }>(
    `SELECT MAX(seq_end) AS max_end FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ?`,
    scopeId,
    candidate.seq_start,
  );
  if (!coverage || coverage.max_end + 1 !== entry.seqStart) return undefined;
  const previous = decodeTextRowWithoutText(sql, blobStore, candidate);
  return continuesAssistantMessage(previous, entry)
    ? { row: previous, record: candidate }
    : undefined;
}

function findIdentityRow(
  sql: ReadSql,
  scopeId: number,
  identity: string,
): StoredRowRecord | undefined {
  return sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows ` +
      "WHERE scope_id = ? AND identity = ? AND identity_live = 1",
    scopeId,
    identity,
  );
}

function findSubmittedPromptRecord(
  sql: ReadSql,
  scopeId: number,
  clientMessageId: string,
): StoredRowRecord | undefined {
  return sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows ` +
      "WHERE scope_id = ? AND client_message_id = ? AND retired_by IS NULL " +
      "ORDER BY seq_start LIMIT 1",
    scopeId,
    clientMessageId,
  );
}

function hasActiveTurn(
  sql: ReadSql,
  scopeId: number,
  turnId: string,
  activeSegmentStartSeq: number,
): boolean {
  return (
    sql.get(
      `SELECT 1 FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? AND turn_id = ? LIMIT 1`,
      scopeId,
      activeSegmentStartSeq,
      turnId,
    ) !== undefined
  );
}

function hasRetiredKey(sql: ReadSql, scopeId: number, kind: string, key: string): boolean {
  return (
    sql.get(
      "SELECT 1 FROM timeline_retired_keys WHERE scope_id = ? AND kind = ? AND key = ?",
      scopeId,
      kind,
      key,
    ) !== undefined
  );
}

function addRetiredKey(sql: WriteSql, scopeId: number, kind: string, key: string): void {
  sql.run(
    "INSERT OR IGNORE INTO timeline_retired_keys (scope_id, kind, key) VALUES (?, ?, ?)",
    scopeId,
    kind,
    key,
  );
}

function continuesShape(previous: RowShape, next: RowShape): boolean {
  return continuesTimelineTurn(
    previous.turn_id ?? undefined,
    next.turn_id ?? undefined,
    next.turn_trigger === 1,
  );
}

/**
 * The row a completed turn's metrics go on: the turn's last assistant message, else its last row
 * when that row is a tool call. Mirrors `TimelineProjection.stampTurnMetrics`.
 */
function turnFooterSeq(
  sql: ReadSql,
  scopeId: number,
  turnId: string | undefined,
  activeSegmentStartSeq: number,
): number | null {
  const tail = sql.get<RowShape>(
    `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (!tail) return null;
  let last: RowShape | undefined = tail;
  if (turnId !== undefined) {
    last =
      sql.get<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? AND turn_id = ? ` +
          "ORDER BY seq_start DESC LIMIT 1",
        scopeId,
        activeSegmentStartSeq,
        turnId,
      ) ?? (tail.seq_start > activeSegmentStartSeq && tail.turn_id === null ? tail : undefined);
  }
  if (!last) return null;
  let next: RowShape | undefined;
  for (const row of sql.iterate<RowShape>(
    `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
      "ORDER BY seq_start DESC",
    scopeId,
    last.seq_start,
  )) {
    if (next && !continuesShape(row, next)) break;
    if (row.item_type === "assistant_message") return row.seq_start;
    next = row;
  }
  return last.item_type === "tool_call" ? last.seq_start : null;
}

/**
 * Page selection over the stored projection. It mirrors `TimelineProjection.selectPage` with
 * row anchors in place of row indexes, and reads only the rows the page returns plus the bounded
 * walks the page rules need.
 */
class StoredPageSelection {
  private readonly scopeId: number;

  constructor(
    private readonly sql: ReadSql,
    private readonly blobStore: TimelineBlobStore,
    private readonly record: ScopeRecord,
    private readonly decodeOptions: {
      mode: TimelinePayloadMode;
      expandedSeqStarts?: ReadonlySet<number>;
    } = { mode: "full" },
  ) {
    this.scopeId = record.id;
  }

  select(input: ProjectedTimelinePageOptions): TimelinePageSelectionResult {
    const hasRows = this.record.active_count > 0;
    if (!hasRows && lastSourceRange(this.sql, this.scopeId)) {
      // Every row is retired. Forward pages still advance; a tail covers the whole window.
      if (input.direction === "after") return this.selectAfter(input);
      if (input.direction === "tail") {
        return {
          entries: [],
          startSeq: input.bounds.minSeq,
          endSeq: input.bounds.maxSeq,
          hasOlder: false,
          hasNewer: false,
          retirements: this.retirementsInSpan(input.bounds.minSeq, input.bounds.maxSeq),
        };
      }
    }
    if (!hasRows) {
      const cursor =
        input.cursorSeq ??
        (input.direction === "before" ? input.bounds.maxSeq + 1 : input.bounds.minSeq - 1);
      return {
        entries: [],
        startSeq: null,
        endSeq: null,
        hasOlder:
          input.direction === "after"
            ? cursor >= input.bounds.minSeq
            : input.direction === "before" && cursor > input.bounds.minSeq,
        hasNewer:
          input.direction === "after"
            ? cursor < input.bounds.maxSeq
            : input.direction === "before" && cursor <= input.bounds.maxSeq,
        retirements: [],
      };
    }
    switch (input.direction) {
      case "tail":
        return this.selectTail(input);
      case "after":
        return this.selectAfter(input);
      case "before":
        return this.selectBefore(input);
    }
  }

  private selectTail(input: ProjectedTimelinePageOptions): TimelinePageSelectionResult {
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const requested = (limit > 0 && this.nthActiveFromEnd(limit)) || this.firstActive();
    const covered = this.spanStartAtOrBefore(requested);
    const start = input.wholeTurns ? this.wholeTurnWindowStart(covered) : covered;
    const decoded = readActiveRowsWithOptions(
      this.sql,
      this.blobStore,
      this.scopeId,
      { fromSeq: start },
      this.decodeOptions,
    );
    return {
      entries: decoded.rows,
      deferredPayloads: decoded.deferredPayloads,
      startSeq: start,
      endSeq: input.bounds.maxSeq,
      hasOlder: this.hasActiveAnchorIn(Number.MIN_SAFE_INTEGER, start),
      hasNewer: false,
      retirements: this.retirementsInSpan(start, input.bounds.maxSeq),
    };
  }

  private selectAfter(input: ProjectedTimelinePageOptions): TimelinePageSelectionResult {
    const startSeq = Math.max(
      input.bounds.minSeq,
      (input.cursorSeq ?? input.bounds.minSeq - 1) + 1,
    );
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const anchors = new Set<number>();
    const covered: TimelineSeqRange[] = [];
    const retirements: TimelineRetirement[] = [];
    // Ranges are disjoint and ordered: start from the one that may contain `startSeq`.
    const first =
      this.sql.get<{ start_seq: number }>(
        "SELECT start_seq FROM timeline_source_ranges WHERE scope_id = ? AND start_seq <= ? " +
          "ORDER BY start_seq DESC LIMIT 1",
        this.scopeId,
        startSeq,
      )?.start_seq ?? Number.MIN_SAFE_INTEGER;
    for (const range of this.sql.iterate<SourceRangeRecord>(
      "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
        "WHERE scope_id = ? AND start_seq >= ? ORDER BY start_seq",
      this.scopeId,
      first,
    )) {
      if (range.end_seq < startSeq) continue;
      if (range.start_seq > input.bounds.maxSeq) break;
      if (range.row_seq_start !== null) {
        anchors.add(range.row_seq_start);
      } else {
        covered.push({ startSeq: Math.max(range.start_seq, startSeq), endSeq: range.end_seq });
        const retirement = this.sql.get<RetirementRecord>(
          "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq = ?",
          this.scopeId,
          range.start_seq,
        );
        if (retirement) {
          retirements.push({ seq: retirement.seq, retireFromSeq: retirement.retire_from_seq });
        }
      }
      // Each retirement counts toward the limit, so a page stays bounded however many it crosses.
      if (limit > 0 && anchors.size + retirements.length >= limit) break;
    }
    const decoded = readRowsByAnchors(
      this.sql,
      this.blobStore,
      this.scopeId,
      [...anchors],
      this.decodeOptions,
    );
    const selected = selectProjectedEntriesAfter({
      entries: decoded.rows,
      covered,
      startSeq,
      maxSeq: input.bounds.maxSeq,
      limit,
    });
    const endSeq = selected.endSeq;
    const selectedEntries = selected.entries.map((entry) => entry as ProjectedTimelineRow);
    const selectedSeqStarts = new Set(selectedEntries.map((entry) => entry.seqStart));
    const filteredDeferred = decoded.deferredPayloads.filter((meta) =>
      selectedSeqStarts.has(meta.seqStart),
    );
    return {
      entries: selectedEntries,
      deferredPayloads: filteredDeferred,
      startSeq: endSeq === null ? null : startSeq,
      endSeq,
      hasOlder: startSeq > input.bounds.minSeq,
      hasNewer: endSeq !== null && endSeq < input.bounds.maxSeq,
      retirements:
        endSeq === null
          ? []
          : this.coalesce(retirements.filter((retirement) => retirement.seq <= endSeq)),
    };
  }

  private selectBefore(input: ProjectedTimelinePageOptions): TimelinePageSelectionResult {
    const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
    const lastInPage = this.sql.get<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
        "ORDER BY seq_start DESC LIMIT 1",
      this.scopeId,
      endSeq,
    );
    // No active row starts by `endSeq`, as when a rewind retired everything before the cursor.
    if (endSeq < input.bounds.minSeq || !lastInPage) {
      return {
        entries: [],
        startSeq: null,
        endSeq: null,
        hasOlder: false,
        hasNewer: true,
        retirements: [],
      };
    }
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const requested = (limit > 0 && this.nthActiveFromEnd(limit, endSeq)) || this.firstActive();
    const start = input.wholeTurns ? this.wholeTurnWindowStart(requested) : requested;
    // The first active row after the page; undefined when the page reaches the end.
    let after = this.sql.get<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? ` +
        "ORDER BY seq_start LIMIT 1",
      this.scopeId,
      endSeq,
    );
    if (input.wholeTurns && after) {
      // Choose the window before extending the right edge, so a prompt jump cannot lose its
      // target when the next turn is arbitrarily large.
      let previous = lastInPage;
      after = undefined;
      for (const row of this.sql.iterate<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? ` +
          "ORDER BY seq_start",
        this.scopeId,
        endSeq,
      )) {
        if (!continuesShape(previous, row)) {
          after = row;
          break;
        }
        previous = row;
      }
    }
    let selectedEnd = endSeq;
    if (input.wholeTurns) {
      selectedEnd = after ? after.seq_start - 1 : input.bounds.maxSeq;
    }
    const decoded = readActiveRowsWithOptions(
      this.sql,
      this.blobStore,
      this.scopeId,
      { fromSeq: start, beforeSeq: after?.seq_start },
      this.decodeOptions,
    );
    return {
      entries: decoded.rows,
      deferredPayloads: decoded.deferredPayloads,
      startSeq: start,
      endSeq: selectedEnd,
      hasOlder: this.hasActiveAnchorIn(Number.MIN_SAFE_INTEGER, start),
      hasNewer: selectedEnd < input.bounds.maxSeq,
      retirements: this.retirementsInSpan(start, selectedEnd),
    };
  }

  /** Extends a window start back to whole turns and whole coverage spans. */
  private wholeTurnWindowStart(requested: number): number {
    let start = requested;
    for (;;) {
      let next = this.shape(start);
      for (const row of this.sql.iterate<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start < ? ` +
          "ORDER BY seq_start DESC",
        this.scopeId,
        start,
      )) {
        if (!continuesShape(row, next)) break;
        start = row.seq_start;
        next = row;
      }
      // Source coverage can pull in an earlier tool and therefore its entire run.
      const covered = this.spanStartAtOrBefore(start);
      if (covered === start) return start;
      start = covered;
    }
  }

  private shape(seqStart: number): RowShape {
    return this.sql.get<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
      this.scopeId,
      seqStart,
    )!;
  }

  private firstActive(): number {
    return this.sql.get<{ seq_start: number }>(
      `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start LIMIT 1`,
      this.scopeId,
    )!.seq_start;
  }

  /** The anchor of the `n`th active row from the end, among rows anchored at or before `atOrBefore`. */
  private nthActiveFromEnd(n: number, atOrBefore = Number.MAX_SAFE_INTEGER): number | undefined {
    return this.sql.get<{ seq_start: number }>(
      `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
        "ORDER BY seq_start DESC LIMIT 1 OFFSET ?",
      this.scopeId,
      atOrBefore,
      n - 1,
    )?.seq_start;
  }

  private spanStartAtOrBefore(seqStart: number): number {
    return this.sql.get<{ seq_start: number }>(
      `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
        "AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1",
      this.scopeId,
      seqStart,
    )!.seq_start;
  }

  private hasActiveAnchorIn(startSeq: number, endSeq: number): boolean {
    return (
      this.sql.get(
        `SELECT 1 FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ? AND seq_start < ? LIMIT 1`,
        this.scopeId,
        startSeq,
        endSeq,
      ) !== undefined
    );
  }

  private retirementsInSpan(startSeq: number, endSeq: number): TimelineRetirement[] {
    if (this.record.retirement_count === 0) return [];
    return this.coalesce(
      this.sql
        .all<RetirementRecord>(
          "SELECT seq, retire_from_seq FROM timeline_retirements " +
            "WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
          this.scopeId,
          startSeq,
          endSeq,
        )
        .map((record) => ({ seq: record.seq, retireFromSeq: record.retire_from_seq })),
    );
  }

  private coalesce(retirements: readonly TimelineRetirement[]): TimelineRetirement[] {
    return coalesceTimelineRetirements(retirements, (startSeq, endSeq) =>
      this.hasActiveAnchorIn(startSeq, endSeq),
    );
  }
}
