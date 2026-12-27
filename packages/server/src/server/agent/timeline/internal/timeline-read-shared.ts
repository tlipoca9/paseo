import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import { continuesAssistantMessage, readLastAssistantMessage } from "../../assistant-message.js";
import type {
  AgentTimelineFetchOptions,
  TimelineDeferredPayloadMeta,
  TimelinePayloadMode,
} from "../../agent-timeline-store-types.js";
import {
  coalesceTimelineRetirements,
  isAdaptiveVisibleTimelineRow,
  resolveAdaptiveWindowConfig,
  selectProjectedEntriesAfter,
  type AdaptiveWindowConfig,
  type ProjectedTimelinePageOptions,
  type ProjectedTimelineRow,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";
import type { AsyncReadQuery, ReadSql } from "../../../database/index.js";
import type { TimelineScope } from "./backend.js";
import type { TimelineBlobStore } from "./blob-store.js";
import { fetchTimelinePage, type TimelinePageSelectionResult } from "./fetch-page.js";
import {
  decodeStoredRow,
  isTextTimelineItemType,
  parseV3Skeleton,
  shouldHydrateStoredRow,
  type StoredRowRecord,
  type V3RowSkeleton,
} from "./timeline-v3-codec.js";

export const MAX_IN_CLAUSE_PARAMS = 500;

export const SCOPE_COLUMNS =
  "id, epoch, next_seq, min_seq, active_count, active_max_seq_end, retirement_count, rewind, " +
  "provider_switch, active_segment_start_seq, descriptor, child_retired";
export const ROW_COLUMNS =
  "seq_start, seq_end, identity, turn_id, item_type, client_message_id, row, " +
  "timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload";
export const SHAPE_COLUMNS = "seq_start, turn_id, turn_trigger, item_type";
export const ADAPTIVE_SCAN_COLUMNS = "seq_start, item_type, summary";
export const ACTIVE_ROW_FILTER = "scope_id = ? AND retired_by IS NULL";

export interface ScopeRecord {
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

export interface RowShape {
  seq_start: number;
  turn_id: string | null;
  turn_trigger: number;
  item_type: string;
}

export interface SourceRangeRecord {
  start_seq: number;
  end_seq: number;
  row_seq_start: number | null;
}

export interface RetirementRecord {
  seq: number;
  retire_from_seq: number;
}

export interface TextChunkRow {
  seq_start: number;
  text_json: string;
}

export interface AdaptiveScanRow {
  seq_start: number;
  item_type: string;
  summary: string | null;
}

export interface DecodeBatchOptions {
  mode: TimelinePayloadMode;
  expandedSeqStarts?: ReadonlySet<number>;
  hydrateToolNames?: ReadonlySet<string>;
}

export interface DecodedRowBatch {
  rows: ProjectedTimelineRow[];
  deferredPayloads: TimelineDeferredPayloadMeta[];
}

export interface RowBatchDecodePlan {
  hydrateFlags: boolean[];
  neededHashes: string[];
  neededTextSeqStarts: number[];
  skeletons: V3RowSkeleton[];
}

export function chunkNumbers(
  values: readonly number[],
  chunkSize = MAX_IN_CLAUSE_PARAMS,
): number[][] {
  const chunks: number[][] = [];
  for (let offset = 0; offset < values.length; offset += chunkSize) {
    chunks.push(values.slice(offset, offset + chunkSize));
  }
  return chunks;
}

export function continuesShape(previous: RowShape, next: RowShape): boolean {
  return continuesTimelineTurn(
    previous.turn_id ?? undefined,
    next.turn_id ?? undefined,
    next.turn_trigger === 1,
  );
}

export function collectNullRangeSeqs(
  ranges: readonly SourceRangeRecord[],
  startSeq: number,
  maxSeq: number,
): number[] {
  const seqs: number[] = [];
  for (const range of ranges) {
    if (range.end_seq < startSeq) continue;
    if (range.start_seq > maxSeq) break;
    if (range.row_seq_start === null) seqs.push(range.start_seq);
  }
  return seqs;
}

export function resolveDecodeBatchOptions(options: AgentTimelineFetchOptions): DecodeBatchOptions {
  return {
    mode: options.payloadMode ?? "full",
    expandedSeqStarts:
      options.expandedSeqStarts && options.expandedSeqStarts.length > 0
        ? new Set(options.expandedSeqStarts)
        : undefined,
    hydrateToolNames:
      options.hydrateToolNames && options.hydrateToolNames.size > 0
        ? options.hydrateToolNames
        : undefined,
  };
}

export function planRowBatchDecode(
  records: readonly StoredRowRecord[],
  options: DecodeBatchOptions,
): RowBatchDecodePlan {
  const hydrateFlags: boolean[] = [];
  const neededHashes: string[] = [];
  const neededTextSeqStarts: number[] = [];
  const skeletons: V3RowSkeleton[] = [];
  for (const record of records) {
    const skeleton = parseV3Skeleton(record);
    skeletons.push(skeleton);
    const isToolCall = record.item_type === "tool_call";
    const hydrate = shouldHydrateStoredRow({
      itemType: record.item_type,
      seqStart: record.seq_start,
      mode: options.mode,
      hasBlob: record.payload_blob_hash !== null,
      hasSpilledEnvelope: skeleton.sp === 1,
      toolStatus: isToolCall ? skeleton.s : undefined,
      toolName: isToolCall ? skeleton.n : undefined,
      hydrateToolNames: options.hydrateToolNames,
      expandedSeqStarts: options.expandedSeqStarts,
    });
    hydrateFlags.push(hydrate);
    if (!hydrate) continue;
    if (record.payload_blob_hash !== null) neededHashes.push(record.payload_blob_hash);
    if (
      isTextTimelineItemType(record.item_type) &&
      !(options.mode === "mobile_digest" && record.item_type === "reasoning") &&
      skeleton.hc === 1
    ) {
      neededTextSeqStarts.push(record.seq_start);
    }
  }
  return { hydrateFlags, neededHashes, neededTextSeqStarts, skeletons };
}

/** Pure synchronous batch decoder shared by sync and async SQLite runners. */
export function decodeRowBatch(
  records: readonly StoredRowRecord[],
  blobs: ReadonlyMap<string, Uint8Array> | undefined,
  textChunksBySeq: ReadonlyMap<number, readonly string[]> | undefined,
  optionsOrPlan: DecodeBatchOptions | RowBatchDecodePlan,
): DecodedRowBatch {
  if (records.length === 0) return { rows: [], deferredPayloads: [] };
  const plan =
    "hydrateFlags" in optionsOrPlan ? optionsOrPlan : planRowBatchDecode(records, optionsOrPlan);
  const rows: ProjectedTimelineRow[] = [];
  const deferredPayloads: TimelineDeferredPayloadMeta[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    const decoded = decodeStoredRow(record, {
      blobs,
      textChunks: textChunksBySeq?.get(record.seq_start),
      hydrate: plan.hydrateFlags[i]!,
      skeleton: plan.skeletons[i],
    });
    rows.push(decoded.row);
    if (decoded.deferred !== undefined) deferredPayloads.push(decoded.deferred);
  }
  return { rows, deferredPayloads };
}

export function buildAdaptiveScanQuery(
  scopeId: number,
  scanCap: number,
  atOrBefore = Number.MAX_SAFE_INTEGER,
): AsyncReadQuery {
  return {
    sql:
      `SELECT ${ADAPTIVE_SCAN_COLUMNS} FROM timeline_rows ` +
      `WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC LIMIT ?`,
    params: [scopeId, atOrBefore, scanCap],
  };
}

export function selectAdaptiveStartSeq(
  newestFirstRows: readonly AdaptiveScanRow[],
  config: Pick<AdaptiveWindowConfig, "baseLimit" | "targetVisible">,
): number | undefined {
  if (newestFirstRows.length === 0) return undefined;
  const baseStop = Math.min(config.baseLimit - 1, newestFirstRows.length - 1);
  let visibleCount = 0;
  for (let i = 0; i < newestFirstRows.length; i += 1) {
    const row = newestFirstRows[i]!;
    if (isAdaptiveVisibleTimelineRow(row.item_type, row.summary)) {
      visibleCount += 1;
    }
    if (i >= baseStop && visibleCount >= config.targetVisible) {
      return row.seq_start;
    }
  }
  return newestFirstRows[newestFirstRows.length - 1]!.seq_start;
}

export function groupTextChunkRows(rows: readonly TextChunkRow[]): Map<number, string[]> {
  const result = new Map<number, string[]>();
  for (const entry of rows) {
    let list = result.get(entry.seq_start);
    if (!list) {
      list = [];
      result.set(entry.seq_start, list);
    }
    list.push(JSON.parse(entry.text_json) as string);
  }
  return result;
}

export function buildScopeQuery(scope: TimelineScope): AsyncReadQuery {
  return scope.subagentId === undefined
    ? {
        sql: `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL`,
        params: [scope.agentId],
      }
    : {
        sql: `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?`,
        params: [scope.agentId, scope.subagentId],
      };
}

export function buildSelectRowsByAnchorsQueries(
  scopeId: number,
  anchors: readonly number[],
  activeOnly = false,
): AsyncReadQuery[] {
  if (anchors.length === 0) return [];
  const uniqueSorted = [...new Set(anchors)].sort((left, right) => left - right);
  const filter = activeOnly ? ACTIVE_ROW_FILTER : "scope_id = ?";
  return chunkNumbers(uniqueSorted).map((chunk) => ({
    sql: `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${filter} AND seq_start IN (${placeholders(chunk.length)}) ORDER BY seq_start`,
    params: [scopeId, ...chunk],
  }));
}

export function buildSelectTextChunksQueries(
  scopeId: number,
  seqStarts: readonly number[],
): AsyncReadQuery[] {
  if (seqStarts.length === 0) return [];
  return chunkNumbers(seqStarts).map((chunk) => ({
    sql: `SELECT seq_start, text_json FROM timeline_text WHERE scope_id = ? AND seq_start IN (${placeholders(chunk.length)}) ORDER BY seq_start, seq`,
    params: [scopeId, ...chunk],
  }));
}

export function buildSelectRetirementsBySeqQueries(
  scopeId: number,
  seqs: readonly number[],
): AsyncReadQuery[] {
  if (seqs.length === 0) return [];
  return chunkNumbers([...new Set(seqs)]).map((chunk) => ({
    sql: `SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq IN (${placeholders(chunk.length)})`,
    params: [scopeId, ...chunk],
  }));
}

export function buildFastTailBatchQueries(
  scopeId: number,
  limit: number,
  maxSeq: number,
): [AsyncReadQuery, AsyncReadQuery, AsyncReadQuery] {
  if (limit > 0) {
    const cte =
      "WITH target AS (" +
      `SELECT COALESCE((SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start DESC LIMIT 1 OFFSET ?), ` +
      `(SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start ASC LIMIT 1)) AS seq_start), ` +
      "win AS (" +
      `SELECT COALESCE((SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND span_start = 1 AND seq_start <= (SELECT seq_start FROM target) ORDER BY seq_start DESC LIMIT 1), ` +
      "(SELECT seq_start FROM target)) AS start_seq) ";
    const cteParams = [scopeId, limit - 1, scopeId, scopeId];
    return [
      {
        sql: `${cte}SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start >= (SELECT start_seq FROM win) ORDER BY seq_start`,
        params: [...cteParams, scopeId],
      },
      {
        sql: `${cte}SELECT 1 AS hit FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start < (SELECT start_seq FROM win) LIMIT 1`,
        params: [...cteParams, scopeId],
      },
      {
        sql: `${cte}SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq >= (SELECT start_seq FROM win) AND seq <= ? ORDER BY seq`,
        params: [...cteParams, scopeId, maxSeq],
      },
    ];
  }
  return [
    {
      sql: `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start`,
      params: [scopeId],
    },
    { sql: "SELECT 1 AS hit WHERE 0", params: [] },
    {
      sql:
        "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? " +
        `AND seq >= (SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start ASC LIMIT 1) ` +
        "AND seq <= ? ORDER BY seq",
      params: [scopeId, scopeId, maxSeq],
    },
  ];
}

export function buildRangePageBatchQueries(
  scopeId: number,
  fromSeq: number,
  beforeSeq: number | undefined,
  startSeq: number,
  endSeq: number,
): [AsyncReadQuery, AsyncReadQuery, AsyncReadQuery] {
  return [
    {
      sql: `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start >= ? AND seq_start < ? ORDER BY seq_start`,
      params: [scopeId, fromSeq, beforeSeq ?? Number.MAX_SAFE_INTEGER],
    },
    {
      sql: `SELECT 1 AS hit FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start >= ? AND seq_start < ? LIMIT 1`,
      params: [scopeId, Number.MIN_SAFE_INTEGER, startSeq],
    },
    {
      sql: "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
      params: [scopeId, startSeq, endSeq],
    },
  ];
}

export function buildEmptyPageSelection(
  input: ProjectedTimelinePageOptions,
): TimelinePageSelectionResult {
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

export function selectAfterEntriesAndDeferred(input: {
  decoded: DecodedRowBatch;
  covered: readonly TimelineSeqRange[];
  startSeq: number;
  maxSeq: number;
  limit: number;
}): {
  entries: ProjectedTimelineRow[];
  deferredPayloads: TimelineDeferredPayloadMeta[];
  endSeq: number | null;
} {
  const selected = selectProjectedEntriesAfter({
    entries: input.decoded.rows,
    covered: input.covered,
    startSeq: input.startSeq,
    maxSeq: input.maxSeq,
    limit: input.limit,
  });
  const entries = selected.entries.map((entry) => entry as ProjectedTimelineRow);
  const selectedSeqStarts = new Set(entries.map((entry) => entry.seqStart));
  return {
    entries,
    deferredPayloads: input.decoded.deferredPayloads.filter((meta) =>
      selectedSeqStarts.has(meta.seqStart),
    ),
    endSeq: selected.endSeq,
  };
}

/** Synchronous batch decode over `ReadSql` inside `DaemonDatabase.read()`. */
export function decodeRowBatchSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  records: readonly StoredRowRecord[],
  options: DecodeBatchOptions,
): DecodedRowBatch {
  if (records.length === 0) return { rows: [], deferredPayloads: [] };
  const plan = planRowBatchDecode(records, options);
  const blobs =
    plan.neededHashes.length > 0 ? blobStore.readMany(sql, plan.neededHashes) : undefined;
  let textChunksBySeq: Map<number, string[]> | undefined;
  if (plan.neededTextSeqStarts.length > 0) {
    const chunkRows: TextChunkRow[] = [];
    for (const query of buildSelectTextChunksQueries(scopeId, plan.neededTextSeqStarts)) {
      chunkRows.push(...sql.all<TextChunkRow>(query.sql, ...(query.params ?? [])));
    }
    textChunksBySeq = groupTextChunkRows(chunkRows);
  }
  return decodeRowBatch(records, blobs, textChunksBySeq, plan);
}

export function decodeSingleRowSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  record: StoredRowRecord,
): ProjectedTimelineRow {
  return decodeRowBatchSync(sql, blobStore, scopeId, [record], { mode: "full" }).rows[0]!;
}

/** Decodes a v3 text row's metadata with empty text so continuation folding skips text chunks. */
export function decodeTextRowWithoutTextSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  record: StoredRowRecord,
): ProjectedTimelineRow {
  const hasSpilledEnvelope = record.row.includes('"sp":1');
  const blobs =
    hasSpilledEnvelope && record.payload_blob_hash !== null
      ? blobStore.readMany(sql, [record.payload_blob_hash])
      : undefined;
  const decoded = decodeStoredRow(record, { blobs, hydrate: hasSpilledEnvelope }).row;
  return decoded.item.type === "assistant_message" || decoded.item.type === "reasoning"
    ? { ...decoded, item: { ...decoded.item, text: "" } }
    : decoded;
}

export function readRowsByAnchorsSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  anchors: readonly number[],
  options: DecodeBatchOptions = { mode: "full" },
  activeOnly = false,
): DecodedRowBatch {
  const records: StoredRowRecord[] = [];
  for (const query of buildSelectRowsByAnchorsQueries(scopeId, anchors, activeOnly)) {
    records.push(...sql.all<StoredRowRecord>(query.sql, ...(query.params ?? [])));
  }
  return decodeRowBatchSync(sql, blobStore, scopeId, records, options);
}

export function readActiveRowsSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  range: { fromSeq?: number; beforeSeq?: number },
  options: DecodeBatchOptions = { mode: "full" },
): DecodedRowBatch {
  const records = sql.all<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ` +
      "AND seq_start >= ? AND seq_start < ? ORDER BY seq_start",
    scopeId,
    range.fromSeq ?? Number.MIN_SAFE_INTEGER,
    range.beforeSeq ?? Number.MAX_SAFE_INTEGER,
  );
  return decodeRowBatchSync(sql, blobStore, scopeId, records, options);
}

export function hydrateRowsSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  seqStarts: readonly number[],
): ProjectedTimelineRow[] {
  if (seqStarts.length === 0) return [];
  return readRowsByAnchorsSync(sql, blobStore, scopeId, seqStarts, { mode: "full" }, true).rows.map(
    (row) => Object.assign(row, { item: limitAgentTimelineItemContent(row.item) }),
  );
}

export function readRowSync(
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
  return decodeSingleRowSync(sql, blobStore, scopeId, record);
}

export function lastActiveTextRowSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
): ProjectedTimelineRow | undefined {
  const record = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  return record && isTextTimelineItemType(record.item_type)
    ? decodeTextRowWithoutTextSync(sql, blobStore, record)
    : undefined;
}

export function findSteeredAssistantRowSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
  entry: ProjectedTimelineRow,
): ProjectedTimelineRow | undefined {
  const candidate = sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND item_type != 'user_message' ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (!candidate || candidate.item_type !== "assistant_message") return undefined;
  const coverage = sql.get<{ max_end: number }>(
    `SELECT MAX(seq_end) AS max_end FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start >= ?`,
    scopeId,
    candidate.seq_start,
  );
  if (!coverage || coverage.max_end + 1 !== entry.seqStart) return undefined;
  const previous = decodeTextRowWithoutTextSync(sql, blobStore, candidate);
  return continuesAssistantMessage(previous, entry) ? previous : undefined;
}

export function findIdentityRowSync(
  sql: ReadSql,
  scopeId: number,
  identity: string,
): StoredRowRecord | undefined {
  return sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND identity = ? AND identity_live = 1`,
    scopeId,
    identity,
  );
}

export function findSubmittedPromptRecordSync(
  sql: ReadSql,
  scopeId: number,
  clientMessageId: string,
): StoredRowRecord | undefined {
  return sql.get<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND client_message_id = ? AND retired_by IS NULL ORDER BY seq_start LIMIT 1`,
    scopeId,
    clientMessageId,
  );
}

export function readLastAssistantMessageSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  scopeId: number,
): string | null {
  const last = sql.get<{ seq_start: number }>(
    `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND item_type = 'assistant_message' ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (!last) return null;
  const records = sql.iterate<StoredRowRecord>(
    `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC`,
    scopeId,
    last.seq_start,
  );
  function* newestFirst() {
    for (const record of records) {
      if (record.item_type !== "assistant_message" && record.item_type !== "notification") break;
      yield decodeSingleRowSync(sql, blobStore, scopeId, record);
    }
  }
  return readLastAssistantMessage(newestFirst(), (row) =>
    row.item.type === "assistant_message" || row.item.type === "reasoning" ? row.item.text : "",
  );
}

/** Executes synchronous `fetch()` over a single `DaemonDatabase.read()` snapshot. */
export function fetchTimelinePageSyncFromSql(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  record: ScopeRecord,
  options: AgentTimelineFetchOptions,
) {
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
      selectTimelinePageSync(sql, blobStore, record, page, resolveDecodeBatchOptions(options)),
  });
}

/** Synchronous page selection runner over a single `DaemonDatabase.read()` snapshot. */
export function selectTimelinePageSync(
  sql: ReadSql,
  blobStore: TimelineBlobStore,
  record: ScopeRecord,
  input: ProjectedTimelinePageOptions,
  decodeOptions: DecodeBatchOptions,
): TimelinePageSelectionResult {
  const scopeId = record.id;
  const hasAnchorIn = (startSeq: number, endSeq: number) =>
    sql.get(
      `SELECT 1 FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start >= ? AND seq_start < ? LIMIT 1`,
      scopeId,
      startSeq,
      endSeq,
    ) !== undefined;
  const retirementsInSpan = (startSeq: number, endSeq: number): TimelineRetirement[] => {
    if (record.retirement_count === 0) return [];
    const raw = sql
      .all<RetirementRecord>(
        "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
        scopeId,
        startSeq,
        endSeq,
      )
      .map((r) => ({ seq: r.seq, retireFromSeq: r.retire_from_seq }));
    return coalesceTimelineRetirements(raw, hasAnchorIn);
  };
  const firstActive = () =>
    sql.get<{ seq_start: number }>(
      `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start LIMIT 1`,
      scopeId,
    )!.seq_start;
  const nthActiveFromEnd = (n: number, atOrBefore = Number.MAX_SAFE_INTEGER) =>
    sql.get<{ seq_start: number }>(
      `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1 OFFSET ?`,
      scopeId,
      atOrBefore,
      n - 1,
    )?.seq_start;
  const adaptiveActiveStartSeq = (
    config: AdaptiveWindowConfig,
    atOrBefore = Number.MAX_SAFE_INTEGER,
  ) => {
    const query = buildAdaptiveScanQuery(scopeId, config.scanCap, atOrBefore);
    const scanned = sql.all<AdaptiveScanRow>(query.sql, ...(query.params ?? []));
    return selectAdaptiveStartSeq(scanned, config);
  };
  const spanStartAtOrBefore = (seqStart: number) =>
    sql.get<{ seq_start: number }>(
      `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND span_start = 1 AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1`,
      scopeId,
      seqStart,
    )!.seq_start;
  const wholeTurnStart = (requested: number) => {
    let start = requested;
    for (;;) {
      let next = sql.get<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
        scopeId,
        start,
      )!;
      for (const row of sql.iterate<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start < ? ORDER BY seq_start DESC`,
        scopeId,
        start,
      )) {
        if (!continuesShape(row, next)) break;
        start = row.seq_start;
        next = row;
      }
      const covered = spanStartAtOrBefore(start);
      if (covered === start) return start;
      start = covered;
    }
  };
  const selectAfter = (): TimelinePageSelectionResult => {
    const startSeq = Math.max(
      input.bounds.minSeq,
      (input.cursorSeq ?? input.bounds.minSeq - 1) + 1,
    );
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const anchors = new Set<number>();
    const covered: TimelineSeqRange[] = [];
    const retirements: TimelineRetirement[] = [];
    const first =
      sql.get<{ start_seq: number }>(
        "SELECT start_seq FROM timeline_source_ranges WHERE scope_id = ? AND start_seq <= ? ORDER BY start_seq DESC LIMIT 1",
        scopeId,
        startSeq,
      )?.start_seq ?? Number.MIN_SAFE_INTEGER;
    for (const range of sql.iterate<SourceRangeRecord>(
      "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges WHERE scope_id = ? AND start_seq >= ? ORDER BY start_seq",
      scopeId,
      first,
    )) {
      if (range.end_seq < startSeq) continue;
      if (range.start_seq > input.bounds.maxSeq) break;
      if (range.row_seq_start !== null) {
        anchors.add(range.row_seq_start);
      } else {
        covered.push({ startSeq: Math.max(range.start_seq, startSeq), endSeq: range.end_seq });
        const r = sql.get<RetirementRecord>(
          "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq = ?",
          scopeId,
          range.start_seq,
        );
        if (r) retirements.push({ seq: r.seq, retireFromSeq: r.retire_from_seq });
      }
      if (limit > 0 && anchors.size + retirements.length >= limit) break;
    }
    const decoded = readRowsByAnchorsSync(sql, blobStore, scopeId, [...anchors], decodeOptions);
    const selected = selectAfterEntriesAndDeferred({
      decoded,
      covered,
      startSeq,
      maxSeq: input.bounds.maxSeq,
      limit,
    });
    return {
      entries: selected.entries,
      deferredPayloads: selected.deferredPayloads,
      startSeq: selected.endSeq === null ? null : startSeq,
      endSeq: selected.endSeq,
      hasOlder: startSeq > input.bounds.minSeq,
      hasNewer: selected.endSeq !== null && selected.endSeq < input.bounds.maxSeq,
      retirements:
        selected.endSeq === null
          ? []
          : coalesceTimelineRetirements(
              retirements.filter((r) => r.seq <= selected.endSeq!),
              hasAnchorIn,
            ),
    };
  };

  const selectTail = (): TimelinePageSelectionResult => {
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const adaptive = resolveAdaptiveWindowConfig(input);
    const requested =
      adaptive !== null
        ? (adaptiveActiveStartSeq(adaptive) ?? firstActive())
        : (limit > 0 && nthActiveFromEnd(limit)) || firstActive();
    const covered = spanStartAtOrBefore(requested);
    const start = input.wholeTurns ? wholeTurnStart(covered) : covered;
    const decoded = readActiveRowsSync(sql, blobStore, scopeId, { fromSeq: start }, decodeOptions);
    return {
      entries: decoded.rows,
      deferredPayloads: decoded.deferredPayloads,
      startSeq: start,
      endSeq: input.bounds.maxSeq,
      hasOlder: hasAnchorIn(Number.MIN_SAFE_INTEGER, start),
      hasNewer: false,
      retirements: retirementsInSpan(start, input.bounds.maxSeq),
    };
  };

  const selectBefore = (): TimelinePageSelectionResult => {
    const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
    const lastInPage = sql.get<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1`,
      scopeId,
      endSeq,
    );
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
    const adaptive = resolveAdaptiveWindowConfig(input);
    const requested =
      adaptive !== null
        ? (adaptiveActiveStartSeq(adaptive, endSeq) ?? firstActive())
        : (limit > 0 && nthActiveFromEnd(limit, endSeq)) || firstActive();
    const start = input.wholeTurns ? wholeTurnStart(requested) : requested;
    let after = sql.get<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start > ? ORDER BY seq_start LIMIT 1`,
      scopeId,
      endSeq,
    );
    if (input.wholeTurns && after) {
      let previous = lastInPage;
      after = undefined;
      for (const row of sql.iterate<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start > ? ORDER BY seq_start`,
        scopeId,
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
    const decoded = readActiveRowsSync(
      sql,
      blobStore,
      scopeId,
      { fromSeq: start, beforeSeq: after?.seq_start },
      decodeOptions,
    );
    return {
      entries: decoded.rows,
      deferredPayloads: decoded.deferredPayloads,
      startSeq: start,
      endSeq: selectedEnd,
      hasOlder: hasAnchorIn(Number.MIN_SAFE_INTEGER, start),
      hasNewer: selectedEnd < input.bounds.maxSeq,
      retirements: retirementsInSpan(start, selectedEnd),
    };
  };

  if (record.active_count === 0) {
    const hasRange =
      sql.get("SELECT 1 FROM timeline_source_ranges WHERE scope_id = ? LIMIT 1", scopeId) !==
      undefined;
    if (hasRange) {
      if (input.direction === "after") return selectAfter();
      if (input.direction === "tail") {
        return {
          entries: [],
          startSeq: input.bounds.minSeq,
          endSeq: input.bounds.maxSeq,
          hasOlder: false,
          hasNewer: false,
          retirements: retirementsInSpan(input.bounds.minSeq, input.bounds.maxSeq),
        };
      }
    }
    return buildEmptyPageSelection(input);
  }
  if (input.direction === "after") return selectAfter();
  if (input.direction === "tail") return selectTail();
  return selectBefore();
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}
