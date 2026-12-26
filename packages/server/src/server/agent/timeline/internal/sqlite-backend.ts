import { randomUUID } from "node:crypto";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import type { AgentMetric, AgentTimelineItem } from "../../agent-sdk-types.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../../agent-timeline-store-types.js";
import {
  TimelineProjection,
  foldTimelineRow,
  mergeAssistantEntries,
  projectionItemIdentity,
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
import { buildSourceRow } from "./source-row.js";
import { TimelineBlobStore, type TimelineBlobGcResult } from "./blob-store.js";
import { fetchTimelinePageAsyncFromSqlite, hydrateRowsAsyncFromSqlite } from "./timeline-async-read.js";
import {
  TimelineBlobGcCoordinator,
  UnsupportedLegacyTimelineSchemaError,
  createTimelineSchema,
  ensureAutoVacuumIncremental,
  insertV3Row,
  insertV3TextChunk,
  saveV3Row,
  stampV3TurnMetrics,
  type TimelineBlobGcCoordinatorOptions,
  type TimelineBlobGcRunOptions,
  type UnsupportedLegacyTimelineSchemaReason,
} from "./timeline-blob-gc.js";
import {
  ROW_COLUMNS,
  decodeRowBatchSync,
  decodeSingleRowSync,
  fetchTimelinePageSyncFromSql,
  findIdentityRowSync,
  findSteeredAssistantRowSync,
  findSubmittedPromptRecordSync,
  hydrateRowsSync,
  lastActiveTextRowSync,
  readActiveRowsSync,
  readLastAssistantMessageSync,
  readRowSync,
} from "./timeline-read-shared.js";
import type { StoredRowRecord } from "./timeline-v3-codec.js";

export {
  UnsupportedLegacyTimelineSchemaError,
  type TimelineBlobGcCoordinatorOptions,
  type TimelineBlobGcRunOptions,
  type UnsupportedLegacyTimelineSchemaReason,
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

/** The timeline store's schema in the daemon database. */
export const timelineSchema: SchemaModule = createTimelineSchema(SCHEMA_V1, SCHEMA_V2);

export interface SqliteTimelineBackendOptions extends TimelineBlobGcCoordinatorOptions {
  blobStore?: TimelineBlobStore;
}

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

const SCOPE_COLUMNS =
  "id, epoch, next_seq, min_seq, active_count, active_max_seq_end, retirement_count, rewind, " +
  "provider_switch, active_segment_start_seq, descriptor, child_retired";
const SHAPE_COLUMNS = "seq_start, turn_id, turn_trigger, item_type";
const ACTIVE = "scope_id = ? AND retired_by IS NULL";

type TextItemType = "assistant_message" | "reasoning";

function isTextItemType(type: string): type is TextItemType {
  return type === "assistant_message" || type === "reasoning";
}

/** Durable backend: history lives in the daemon database and survives restarts. */
export class SqliteTimelineBackend implements AgentTimelineBackend {
  private readonly database: DaemonDatabase;
  private readonly blobStore: TimelineBlobStore;
  private readonly blobGc: TimelineBlobGcCoordinator;

  constructor(database: DaemonDatabase, options: SqliteTimelineBackendOptions = {}) {
    ensureAutoVacuumIncremental(database);
    const blobStore =
      options.blobStore ??
      new TimelineBlobStore({ references: [{ table: "timeline_rows", column: "payload_blob_hash" }] });
    this.blobStore = blobStore;
    this.blobGc = new TimelineBlobGcCoordinator(database, blobStore, options);
    this.database = {
      read: (fn) => database.read((sql) => (sqlBlobStores.set(sql, blobStore), fn(sql))),
      write: (fn) => database.write((sql) => (sqlBlobStores.set(sql, blobStore), fn(sql))),
      readAsync: (q) => database.readAsync(q),
      readBatchAsync: (q) => database.readBatchAsync(q),
      vacuum: () => database.vacuum(),
      incrementalVacuum: (p) => database.incrementalVacuum(p),
      close: () => database.close(),
    };
  }

  create(scope: TimelineScope, seed: TimelineSeed): TimelineHead {
    return this.database.write((sql) => describe(createScope(sql, scope, seed)));
  }

  delete(scope: TimelineScope): void {
    const deleted = this.database.write((sql) =>
      scope.subagentId === undefined
        ? sql.run("DELETE FROM timeline_scopes WHERE agent_id = ?", scope.agentId).changes
        : sql.run(
            "DELETE FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?",
            scope.agentId,
            scope.subagentId,
          ).changes,
    );
    if (deleted > 0) this.blobGc.scheduleOrphanGc();
  }

  head(scope: TimelineScope): TimelineHead | null {
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? describe(record) : null;
    });
  }

  append(scope: TimelineScope, entries: readonly TimelineEntry[]): TimelineBackendAppendResult {
    return this.database.write((sql) => appendEntries(sql, requireScope(sql, scope), entries));
  }

  isRetired(scope: TimelineScope, entry: TimelineEntry): boolean {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      if (entry.turnId !== undefined && hasRetiredKey(sql, id, "turn", entry.turnId)) return true;
      const identity = timelineItemIdentity(entry.item);
      if (identity === null) return false;
      const projId = projectionItemIdentity(entry.item);
      if (projId !== null && findIdentityRow(sql, id, projId)) return false;
      return hasRetiredKey(sql, id, "identity", identity);
    });
  }

  promptRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const records = sql.all<StoredRowRecord>(
        `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND item_type = 'user_message' ORDER BY seq_start`,
        id,
      );
      return decodeRowBatchSync(sql, blobStoreFor(sql), id, records, { mode: "full" }).rows;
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
      foldSourceRow(sql, record, row);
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
      const retiredRows = readActiveRows(sql, record.id, { fromSeq: input.retireFromSeq });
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
      const record = findScope(sql, scope) ?? createScope(sql, scope, {});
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
      const row: ProjectedTimelineRow = {
        ...decodeSingleRowSync(sql, blobStoreFor(sql), id, record),
        providerMessageId,
        ...(options?.providerPromptText !== undefined
          ? { providerPromptText: options.providerPromptText }
          : {}),
      };
      saveRow(sql, id, row);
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
      return stampV3TurnMetrics(sql, blobStoreFor(sql), id, footer, metrics);
    });
  }

  findSubmittedPrompt(scope: TimelineScope, clientMessageId: string): AgentTimelineRow | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      return record ? decodeSingleRowSync(sql, blobStoreFor(sql), id, record) : null;
    });
  }

  fetch(scope: TimelineScope, options: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    return this.database.read((sql) =>
      fetchTimelinePageSyncFromSql(sql, blobStoreFor(sql), requireScope(sql, scope), options),
    );
  }

  fetchAsync(scope: TimelineScope, options: AgentTimelineFetchOptions): Promise<AgentTimelineFetchResult> {
    return fetchTimelinePageAsyncFromSqlite(this.database, this.blobStore, scope, options);
  }

  hydrateRows(scope: TimelineScope, seqStarts: readonly number[]): ProjectedTimelineRow[] {
    return this.database.read((sql) => hydrateRowsSync(sql, blobStoreFor(sql), requireScope(sql, scope).id, seqStarts));
  }

  hydrateRowsAsync(scope: TimelineScope, seqStarts: readonly number[]): Promise<ProjectedTimelineRow[]> {
    return hydrateRowsAsyncFromSqlite(this.database, this.blobStore, scope, seqStarts);
  }

  readRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => readActiveRows(sql, requireScope(sql, scope).id, {}));
  }

  lastItem(scope: TimelineScope): AgentTimelineItem | null {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      const last = lastSourceRange(sql, record.id);
      if (!last || last.end_seq !== record.next_seq - 1 || last.row_seq_start === null) return null;
      return readRow(sql, record.id, last.row_seq_start).item;
    });
  }

  lastAssistantMessage(scope: TimelineScope): string | null {
    return this.database.read((sql) =>
      readLastAssistantMessageSync(sql, blobStoreFor(sql), requireScope(sql, scope).id),
    );
  }

  gcOrphanBlobs(options: TimelineBlobGcRunOptions = {}): TimelineBlobGcResult {
    return this.blobGc.gcOrphanBlobs(options);
  }

  close(): Promise<void> {
    return this.blobGc.close();
  }

  /** Retired rows, oldest retirement first. Not part of the backend contract; tests read it. */
  retiredRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const records = sql.all<StoredRowRecord>(
        `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND retired_by IS NOT NULL ORDER BY retired_by, seq_start`,
        id,
      );
      return decodeRowBatchSync(sql, blobStoreFor(sql), id, records, { mode: "full" }).rows;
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
function createScope(sql: WriteSql, scope: TimelineScope, seed: TimelineSeed): ScopeRecord {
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
    insertRow(sql, record.id, row, {
      spanStart: record.active_max_seq_end < row.seqStart,
      identityLive: identity !== null && liveIdentityAt.get(identity) === row.seqStart,
    });
    if (isTextItemType(row.item.type)) insertText(sql, record.id, row.seqStart, row.seqStart, row);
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
function foldSourceRow(sql: WriteSql, record: ScopeRecord, row: AgentTimelineRow): void {
  const identity = projectionItemIdentity(row.item);
  const identityRecord = identity === null ? undefined : findIdentityRow(sql, record.id, identity);
  if (identityRecord) {
    const fold = foldTimelineRow({
      row,
      identityRow: decodeSingleRowSync(sql, blobStoreFor(sql), record.id, identityRecord),
      lastRow: undefined,
    });
    if (fold.kind === "identity") {
      saveRow(sql, record.id, fold.row);
      // Rows the longer coverage now reaches no longer start a span.
      sql.run(
        `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
          "AND seq_start > ? AND seq_start <= ?",
        record.id,
        fold.row.seqStart,
        fold.row.seqEnd,
      );
      coverSourceSeq(sql, record, row.seq, fold.row);
      return;
    }
  }
  const lastRow = isTextItemType(row.item.type) ? lastActiveTextRow(sql, record.id) : undefined;
  const fold = foldTimelineRow({ row, identityRow: undefined, lastRow });
  if (fold.kind === "adjacent") {
    // `lastRow` has no text, so the merged text is this chunk alone.
    insertText(sql, record.id, fold.row.seqStart, row.seq, fold.row);
    saveRow(sql, record.id, fold.row);
    coverSourceSeq(sql, record, row.seq, fold.row);
    return;
  }
  const steeredAssistant =
    fold.row.item.type === "assistant_message" && fold.row.item.messageId !== undefined
      ? findSteeredAssistantRow(sql, record.id, fold.row)
      : undefined;
  if (steeredAssistant) {
    const merged = mergeAssistantEntries(steeredAssistant, fold.row);
    const updated: ProjectedTimelineRow = { ...merged, seq: merged.seqEnd };
    // `steeredAssistant` has no text, so `updated` carries only the new chunk.
    insertText(sql, record.id, updated.seqStart, row.seq, updated);
    saveRow(sql, record.id, updated);
    sql.run(
      `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
        "AND seq_start > ? AND seq_start <= ?",
      record.id,
      updated.seqStart,
      updated.seqEnd,
    );
    coverSourceSeq(sql, record, row.seq, updated);
    return;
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
  insertRow(sql, record.id, fold.row, {
    spanStart: record.active_max_seq_end < fold.row.seqStart,
    identityLive: identity !== null,
  });
  if (isTextItemType(fold.row.item.type)) {
    insertText(sql, record.id, fold.row.seqStart, row.seq, fold.row);
  }
  record.active_count += 1;
  coverSourceSeq(sql, record, row.seq, fold.row);
}

/** Records that `seq` is covered by `row`, extending the last source range when contiguous. */
function coverSourceSeq(
  sql: WriteSql,
  record: ScopeRecord,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  sqlLastAnchors.set(sql, row.seqStart);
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

const sqlBlobStores = new WeakMap<ReadSql, TimelineBlobStore>();
const sqlLastAnchors = new WeakMap<WriteSql, number>();
const blobStoreFor = (sql: ReadSql): TimelineBlobStore => sqlBlobStores.get(sql)!;
const insertRow = (sql: WriteSql, scopeId: number, row: ProjectedTimelineRow, flags: { spanStart: boolean; identityLive: boolean }) =>
  insertV3Row(sql, blobStoreFor(sql), scopeId, row, flags);
const saveRow = (sql: WriteSql, scopeId: number, row: ProjectedTimelineRow) =>
  saveV3Row(sql, blobStoreFor(sql), scopeId, row);
const insertText = (sql: WriteSql, scopeId: number, seqStart: number, seq: number, row: ProjectedTimelineRow) =>
  insertV3TextChunk(sql, scopeId, seqStart, seq, row);
const readRow = (sql: ReadSql, scopeId: number, seqStart: number) =>
  readRowSync(sql, blobStoreFor(sql), scopeId, seqStart);
const readActiveRows = (sql: ReadSql, scopeId: number, range: { fromSeq?: number; beforeSeq?: number }) =>
  readActiveRowsSync(sql, blobStoreFor(sql), scopeId, range).rows;
const lastActiveTextRow = (sql: ReadSql, scopeId: number) =>
  lastActiveTextRowSync(sql, blobStoreFor(sql), scopeId);
const findSteeredAssistantRow = (sql: ReadSql, scopeId: number, entry: ProjectedTimelineRow) =>
  findSteeredAssistantRowSync(sql, blobStoreFor(sql), scopeId, entry);
const findIdentityRow = (sql: ReadSql, scopeId: number, identity: string) =>
  findIdentityRowSync(sql, scopeId, identity);
const findSubmittedPromptRecord = (sql: ReadSql, scopeId: number, clientMessageId: string) =>
  findSubmittedPromptRecordSync(sql, scopeId, clientMessageId);

function appendEntries(sql: WriteSql, record: ScopeRecord, entries: readonly TimelineEntry[]): TimelineBackendAppendResult {
  const timestamp = new Date().toISOString();
  const anchors: number[] = [];
  const rows = entries.map((entry) => {
    const row = buildSourceRow(entry, record.next_seq, timestamp);
    foldSourceRow(sql, record, row);
    anchors.push(sqlLastAnchors.get(sql)!);
    record.next_seq = row.seq + 1;
    if (record.min_seq === 0) record.min_seq = row.seq;
    return row;
  });
  saveScopeCounters(sql, record);
  return { rows, head: describe(record), anchors };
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
