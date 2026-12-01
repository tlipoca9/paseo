import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  TimelineDeferredPayloadMeta,
  TimelinePayloadMode,
} from "../../agent-timeline-store-types.js";
import {
  selectProjectedEntriesAfter,
  type ProjectedTimelinePageOptions,
  type ProjectedTimelineRow,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";
import type { AsyncReadQuery, DaemonDatabase } from "../../../database/index.js";
import { UnknownTimelineError, type TimelineScope } from "./backend.js";
import { TIMELINE_BLOB_INLINE_THRESHOLD_BYTES, type TimelineBlobStore } from "./blob-store.js";
import { fetchTimelinePageAsync, type TimelinePageSelectionResult } from "./fetch-page.js";
import {
  decodeStoredRow,
  hasV3TextChunks,
  isTextTimelineItemType,
  isV3RowSkeletonJson,
  shouldHydrateStoredRow,
  type StoredRowRecord,
} from "./row-codec.js";

const MAX_IN_CLAUSE_PARAMS = 500;
const ASYNC_WALK_CHUNK_SIZE = 64;

const SCOPE_COLUMNS =
  "id, epoch, next_seq, min_seq, active_count, active_max_seq_end, retirement_count, rewind, " +
  "provider_switch, active_segment_start_seq, descriptor, child_retired";
const ROW_COLUMNS =
  "seq_start, seq_end, identity, turn_id, item_type, client_message_id, row, " +
  "timestamp, summary, payload_raw_bytes, payload_blob_hash, inline_payload";
const SHAPE_COLUMNS = "seq_start, turn_id, turn_trigger, item_type";
const ACTIVE = "scope_id = ? AND retired_by IS NULL";

interface AsyncScopeRecord {
  id: number;
  epoch: string;
  next_seq: number;
  min_seq: number;
  active_count: number;
  active_max_seq_end: number;
  retirement_count: number;
  active_segment_start_seq: number;
}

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

interface DecodeBatchOptions {
  mode: TimelinePayloadMode;
  expandedSeqStarts?: ReadonlySet<number>;
}

interface DecodedRowBatch {
  rows: ProjectedTimelineRow[];
  deferredPayloads: TimelineDeferredPayloadMeta[];
}

function buildScopeQuery(scope: TimelineScope): AsyncReadQuery {
  if (scope.subagentId === undefined) {
    return {
      sql: `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL`,
      params: [scope.agentId],
    };
  }
  return {
    sql: `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?`,
    params: [scope.agentId, scope.subagentId],
  };
}

async function requireScopeAsync(
  database: DaemonDatabase,
  scope: TimelineScope,
): Promise<AsyncScopeRecord> {
  const rows = await database.readAsync<AsyncScopeRecord>(buildScopeQuery(scope));
  const record = rows[0];
  if (!record) throw new UnknownTimelineError(scope);
  return record;
}

function chunkNumbers(values: readonly number[]): number[][] {
  const chunks: number[][] = [];
  for (let offset = 0; offset < values.length; offset += MAX_IN_CLAUSE_PARAMS) {
    chunks.push(values.slice(offset, offset + MAX_IN_CLAUSE_PARAMS));
  }
  return chunks;
}

function recordHasExternalizedOrLargeLegacyPayload(record: StoredRowRecord): boolean {
  if (record.payload_blob_hash !== null) return true;
  if (!isV3RowSkeletonJson(record.row)) {
    return Buffer.byteLength(record.row, "utf8") > TIMELINE_BLOB_INLINE_THRESHOLD_BYTES;
  }
  return false;
}

async function selectTextChunksBatchAsync(
  database: DaemonDatabase,
  scopeId: number,
  seqStarts: readonly number[],
): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();
  if (seqStarts.length === 0) return result;
  const queries: AsyncReadQuery[] = chunkNumbers(seqStarts).map((chunk) => {
    const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
    return {
      sql:
        `SELECT seq_start, text_json FROM timeline_text WHERE scope_id = ? ` +
        `AND seq_start IN (${placeholders}) ORDER BY seq_start, seq`,
      params: [scopeId, ...chunk],
    };
  });
  const batches =
    await database.readBatchAsync<Array<{ seq_start: number; text_json: string }>>(queries);
  for (const batch of batches) {
    for (const entry of batch) {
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

async function decodeRowBatchAsync(
  database: DaemonDatabase,
  blobStore: TimelineBlobStore,
  scopeId: number,
  records: readonly StoredRowRecord[],
  options: DecodeBatchOptions,
): Promise<DecodedRowBatch> {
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

  const [blobs, textChunksBySeq] = await Promise.all([
    neededHashes.length > 0
      ? blobStore.readManyAsync(database, neededHashes)
      : Promise.resolve(undefined),
    neededTextSeqStarts.length > 0
      ? selectTextChunksBatchAsync(database, scopeId, neededTextSeqStarts)
      : Promise.resolve(undefined),
  ]);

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

/**
 * Hydrates active rows for the requested `seqStart` anchors off the main event loop via the
 * `DaemonDatabase` read pool and `TimelineBlobStore.readManyAsync`.
 */
export async function hydrateRowsAsyncFromSqlite(
  database: DaemonDatabase,
  blobStore: TimelineBlobStore,
  scope: TimelineScope,
  seqStarts: readonly number[],
): Promise<ProjectedTimelineRow[]> {
  const scopeRecord = await requireScopeAsync(database, scope);
  if (seqStarts.length === 0) return [];
  const uniqueSorted = [...new Set(seqStarts)].sort((left, right) => left - right);
  const queries: AsyncReadQuery[] = chunkNumbers(uniqueSorted).map((chunk) => {
    const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
    return {
      sql:
        `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ` +
        `AND seq_start IN (${placeholders}) ORDER BY seq_start`,
      params: [scopeRecord.id, ...chunk],
    };
  });
  const batches = await database.readBatchAsync<StoredRowRecord[]>(queries);
  const records: StoredRowRecord[] = [];
  for (const batch of batches) {
    for (const record of batch) records.push(record);
  }
  const decoded = await decodeRowBatchAsync(database, blobStore, scopeRecord.id, records, {
    mode: "full",
  });
  return decoded.rows.map((row) =>
    Object.assign(row, { item: limitAgentTimelineItemContent(row.item) }),
  );
}

/**
 * Executes timeline page selection and externalized blob decompression off the main event loop.
 */
export async function fetchTimelinePageAsyncFromSqlite(
  database: DaemonDatabase,
  blobStore: TimelineBlobStore,
  scope: TimelineScope,
  options: AgentTimelineFetchOptions,
): Promise<AgentTimelineFetchResult> {
  const record = await requireScopeAsync(database, scope);
  const decodeOptions: DecodeBatchOptions = {
    mode: options.payloadMode ?? "full",
    expandedSeqStarts:
      options.expandedSeqStarts && options.expandedSeqStarts.length > 0
        ? new Set(options.expandedSeqStarts)
        : undefined,
  };
  return fetchTimelinePageAsync({
    history: {
      epoch: record.epoch,
      minSeq: record.min_seq,
      nextSeq: record.next_seq,
      retirementCount: record.retirement_count,
      activeSegmentStartSeq: record.active_segment_start_seq,
    },
    options,
    selectPage: (page) =>
      new AsyncStoredPageSelection(database, blobStore, record, decodeOptions).select(page),
  });
}

function collectNullRangeSeqs(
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

function continuesShape(previous: RowShape, next: RowShape): boolean {
  return continuesTimelineTurn(
    previous.turn_id ?? undefined,
    next.turn_id ?? undefined,
    next.turn_trigger === 1,
  );
}

class AsyncStoredPageSelection {
  private readonly scopeId: number;

  constructor(
    private readonly database: DaemonDatabase,
    private readonly blobStore: TimelineBlobStore,
    private readonly record: AsyncScopeRecord,
    private readonly decodeOptions: DecodeBatchOptions,
  ) {
    this.scopeId = record.id;
  }

  async select(input: ProjectedTimelinePageOptions): Promise<TimelinePageSelectionResult> {
    const hasRows = this.record.active_count > 0;
    if (!hasRows) {
      const lastRanges = await this.database.readAsync<SourceRangeRecord>({
        sql:
          "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
          "WHERE scope_id = ? ORDER BY start_seq DESC LIMIT 1",
        params: [this.scopeId],
      });
      if (lastRanges.length > 0) {
        if (input.direction === "after") return this.selectAfter(input);
        if (input.direction === "tail") {
          return {
            entries: [],
            startSeq: input.bounds.minSeq,
            endSeq: input.bounds.maxSeq,
            hasOlder: false,
            hasNewer: false,
            retirements: await this.retirementsInSpan(input.bounds.minSeq, input.bounds.maxSeq),
          };
        }
      }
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

  private async selectTail(
    input: ProjectedTimelinePageOptions,
  ): Promise<TimelinePageSelectionResult> {
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    if (!input.wholeTurns) {
      return this.selectFastTail(input, limit);
    }
    const requested =
      (limit > 0 ? await this.nthActiveFromEnd(limit) : undefined) ?? (await this.firstActive());
    const covered = await this.spanStartAtOrBefore(requested);
    const start = await this.wholeTurnWindowStart(covered);
    return this.buildRangePage(start, undefined, start, input.bounds.maxSeq, false);
  }

  private async selectFastTail(
    input: ProjectedTimelinePageOptions,
    limit: number,
  ): Promise<TimelinePageSelectionResult> {
    let rowsQuery: AsyncReadQuery;
    let olderQuery: AsyncReadQuery;
    let retirementsQuery: AsyncReadQuery;

    if (limit > 0) {
      const cte =
        "WITH target AS (" +
        "SELECT COALESCE(" +
        "(SELECT seq_start FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start DESC LIMIT 1 OFFSET ?), " +
        "(SELECT seq_start FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start ASC LIMIT 1)" +
        ") AS seq_start), " +
        "win AS (" +
        "SELECT COALESCE(" +
        "(SELECT seq_start FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL AND span_start = 1 AND seq_start <= (SELECT seq_start FROM target) ORDER BY seq_start DESC LIMIT 1), " +
        "(SELECT seq_start FROM target)" +
        ") AS start_seq) ";
      const cteParams = [this.scopeId, limit - 1, this.scopeId, this.scopeId];
      rowsQuery = {
        sql:
          cte +
          `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ` +
          "AND seq_start >= (SELECT start_seq FROM win) ORDER BY seq_start",
        params: [...cteParams, this.scopeId],
      };
      olderQuery = {
        sql:
          cte +
          "SELECT 1 AS hit FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL " +
          "AND seq_start < (SELECT start_seq FROM win) LIMIT 1",
        params: [...cteParams, this.scopeId],
      };
      retirementsQuery = {
        sql:
          cte +
          "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? " +
          "AND seq >= (SELECT start_seq FROM win) AND seq <= ? ORDER BY seq",
        params: [...cteParams, this.scopeId, input.bounds.maxSeq],
      };
    } else {
      rowsQuery = {
        sql: `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start`,
        params: [this.scopeId],
      };
      olderQuery = {
        sql: "SELECT 1 AS hit WHERE 0",
        params: [],
      };
      retirementsQuery = {
        sql:
          "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? " +
          "AND seq >= (SELECT seq_start FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start ASC LIMIT 1) " +
          "AND seq <= ? ORDER BY seq",
        params: [this.scopeId, this.scopeId, input.bounds.maxSeq],
      };
    }

    const [records, olderHits, rawRetirements] = await this.database.readBatchAsync<
      [StoredRowRecord, { hit: number }, RetirementRecord]
    >([rowsQuery, olderQuery, retirementsQuery]);

    const start = records[0]!.seq_start;
    const decoded = await decodeRowBatchAsync(
      this.database,
      this.blobStore,
      this.scopeId,
      records,
      this.decodeOptions,
    );
    const retirements = await this.coalesce(
      rawRetirements.map((item) => ({ seq: item.seq, retireFromSeq: item.retire_from_seq })),
    );
    return {
      entries: decoded.rows,
      deferredPayloads: decoded.deferredPayloads,
      startSeq: start,
      endSeq: input.bounds.maxSeq,
      hasOlder: olderHits.length > 0,
      hasNewer: false,
      retirements,
    };
  }

  private async selectAfter(
    input: ProjectedTimelinePageOptions,
  ): Promise<TimelinePageSelectionResult> {
    const startSeq = Math.max(
      input.bounds.minSeq,
      (input.cursorSeq ?? input.bounds.minSeq - 1) + 1,
    );
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const scanned = await this.scanAfterRanges(startSeq, input.bounds.maxSeq, limit);
    const retirementMap = await this.loadRetirementsBySeq(scanned.retirementSeqs);
    const retirements: TimelineRetirement[] = [];
    for (const seq of scanned.retirementSeqs) {
      const retirement = retirementMap.get(seq);
      if (retirement) retirements.push(retirement);
    }

    const sortedAnchors = [...scanned.anchors].sort((left, right) => left - right);
    const records = await this.selectRowsByAnchors(sortedAnchors);
    const decoded = await decodeRowBatchAsync(
      this.database,
      this.blobStore,
      this.scopeId,
      records,
      this.decodeOptions,
    );

    const selected = selectProjectedEntriesAfter({
      entries: decoded.rows,
      covered: scanned.covered,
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
          : await this.coalesce(retirements.filter((retirement) => retirement.seq <= endSeq)),
    };
  }

  private async scanAfterRanges(
    startSeq: number,
    maxSeq: number,
    limit: number,
  ): Promise<{
    anchors: Set<number>;
    covered: TimelineSeqRange[];
    retirementSeqs: number[];
  }> {
    const anchors = new Set<number>();
    const covered: TimelineSeqRange[] = [];
    const retirementSeqs: number[] = [];

    const firstRows = await this.database.readAsync<{ start_seq: number }>({
      sql:
        "SELECT start_seq FROM timeline_source_ranges WHERE scope_id = ? AND start_seq <= ? " +
        "ORDER BY start_seq DESC LIMIT 1",
      params: [this.scopeId, startSeq],
    });
    let nextStart = firstRows[0]?.start_seq ?? Number.MIN_SAFE_INTEGER;
    const chunkLimit = limit > 0 ? Math.max(limit * 2, ASYNC_WALK_CHUNK_SIZE) : 512;

    let done = false;
    while (!done) {
      const ranges = await this.database.readAsync<SourceRangeRecord>({
        sql:
          "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
          "WHERE scope_id = ? AND start_seq >= ? ORDER BY start_seq LIMIT ?",
        params: [this.scopeId, nextStart, chunkLimit],
      });
      if (ranges.length === 0) break;

      const nullRangeSeqs = collectNullRangeSeqs(ranges, startSeq, maxSeq);
      const retirementBySeq = await this.loadRetirementsBySeq(nullRangeSeqs);

      for (const range of ranges) {
        if (range.end_seq < startSeq) continue;
        if (range.start_seq > maxSeq) {
          done = true;
          break;
        }
        if (range.row_seq_start !== null) {
          anchors.add(range.row_seq_start);
        } else {
          covered.push({ startSeq: Math.max(range.start_seq, startSeq), endSeq: range.end_seq });
          if (retirementBySeq.has(range.start_seq)) {
            retirementSeqs.push(range.start_seq);
          }
        }
        if (limit > 0 && anchors.size + retirementSeqs.length >= limit) {
          done = true;
          break;
        }
      }

      if (ranges.length < chunkLimit) break;
      nextStart = ranges[ranges.length - 1].start_seq + 1;
    }

    return { anchors, covered, retirementSeqs };
  }

  private async selectBefore(
    input: ProjectedTimelinePageOptions,
  ): Promise<TimelinePageSelectionResult> {
    const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
    const [lastInPageRows, afterRows] = await this.database.readBatchAsync<[RowShape, RowShape]>([
      {
        sql:
          `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
          "ORDER BY seq_start DESC LIMIT 1",
        params: [this.scopeId, endSeq],
      },
      {
        sql:
          `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? ` +
          "ORDER BY seq_start LIMIT 1",
        params: [this.scopeId, endSeq],
      },
    ]);
    const lastInPage = lastInPageRows[0];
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
    const requested =
      (limit > 0 ? await this.nthActiveFromEnd(limit, endSeq) : undefined) ??
      (await this.firstActive());
    const start = input.wholeTurns ? await this.wholeTurnWindowStart(requested) : requested;

    let after: RowShape | undefined = afterRows[0];
    if (input.wholeTurns && after) {
      after = await this.extendWholeTurnRight(lastInPage, endSeq);
    }

    let selectedEnd = endSeq;
    if (input.wholeTurns) {
      selectedEnd = after ? after.seq_start - 1 : input.bounds.maxSeq;
    }
    return this.buildRangePage(
      start,
      after?.seq_start,
      start,
      selectedEnd,
      selectedEnd < input.bounds.maxSeq,
    );
  }

  private async buildRangePage(
    fromSeq: number,
    beforeSeq: number | undefined,
    startSeq: number,
    endSeq: number,
    hasNewer: boolean,
  ): Promise<TimelinePageSelectionResult> {
    const [records, olderHits, rawRetirements] = await this.database.readBatchAsync<
      [StoredRowRecord, { hit: number }, RetirementRecord]
    >([
      {
        sql:
          `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND seq_start >= ? AND seq_start < ? ORDER BY seq_start",
        params: [this.scopeId, fromSeq, beforeSeq ?? Number.MAX_SAFE_INTEGER],
      },
      {
        sql:
          `SELECT 1 AS hit FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND seq_start >= ? AND seq_start < ? LIMIT 1",
        params: [this.scopeId, Number.MIN_SAFE_INTEGER, startSeq],
      },
      {
        sql:
          "SELECT seq, retire_from_seq FROM timeline_retirements " +
          "WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
        params: [this.scopeId, startSeq, endSeq],
      },
    ]);

    const decoded = await decodeRowBatchAsync(
      this.database,
      this.blobStore,
      this.scopeId,
      records,
      this.decodeOptions,
    );
    const retirements = await this.coalesce(
      rawRetirements.map((item) => ({ seq: item.seq, retireFromSeq: item.retire_from_seq })),
    );
    return {
      entries: decoded.rows,
      deferredPayloads: decoded.deferredPayloads,
      startSeq,
      endSeq,
      hasOlder: olderHits.length > 0,
      hasNewer,
      retirements,
    };
  }

  private async extendWholeTurnRight(
    lastInPage: RowShape,
    endSeq: number,
  ): Promise<RowShape | undefined> {
    let previous = lastInPage;
    let cursor = endSeq;
    for (;;) {
      const chunk = await this.database.readAsync<RowShape>({
        sql:
          `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? ` +
          "ORDER BY seq_start LIMIT ?",
        params: [this.scopeId, cursor, ASYNC_WALK_CHUNK_SIZE],
      });
      if (chunk.length === 0) return undefined;
      for (const row of chunk) {
        if (!continuesShape(previous, row)) return row;
        previous = row;
      }
      if (chunk.length < ASYNC_WALK_CHUNK_SIZE) return undefined;
      cursor = chunk[chunk.length - 1].seq_start;
    }
  }

  private async wholeTurnWindowStart(requested: number): Promise<number> {
    let start = requested;
    for (;;) {
      let next = await this.shape(start);
      let cursor = start;
      let stopped = false;
      while (!stopped) {
        const chunk = await this.database.readAsync<RowShape>({
          sql:
            `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start < ? ` +
            "ORDER BY seq_start DESC LIMIT ?",
          params: [this.scopeId, cursor, ASYNC_WALK_CHUNK_SIZE],
        });
        if (chunk.length === 0) break;
        for (const row of chunk) {
          if (!continuesShape(row, next)) {
            stopped = true;
            break;
          }
          start = row.seq_start;
          next = row;
        }
        if (chunk.length < ASYNC_WALK_CHUNK_SIZE) break;
        cursor = chunk[chunk.length - 1].seq_start;
      }
      const covered = await this.spanStartAtOrBefore(start);
      if (covered === start) return start;
      start = covered;
    }
  }

  private async shape(seqStart: number): Promise<RowShape> {
    const rows = await this.database.readAsync<RowShape>({
      sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
      params: [this.scopeId, seqStart],
    });
    return rows[0]!;
  }

  private async firstActive(): Promise<number> {
    const rows = await this.database.readAsync<{ seq_start: number }>({
      sql: `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start LIMIT 1`,
      params: [this.scopeId],
    });
    return rows[0]!.seq_start;
  }

  private async nthActiveFromEnd(
    n: number,
    atOrBefore = Number.MAX_SAFE_INTEGER,
  ): Promise<number | undefined> {
    const rows = await this.database.readAsync<{ seq_start: number }>({
      sql:
        `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
        "ORDER BY seq_start DESC LIMIT 1 OFFSET ?",
      params: [this.scopeId, atOrBefore, n - 1],
    });
    return rows[0]?.seq_start;
  }

  private async spanStartAtOrBefore(seqStart: number): Promise<number> {
    const rows = await this.database.readAsync<{ seq_start: number }>({
      sql:
        `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
        "AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1",
      params: [this.scopeId, seqStart],
    });
    return rows[0]!.seq_start;
  }

  private async selectRowsByAnchors(anchors: readonly number[]): Promise<StoredRowRecord[]> {
    if (anchors.length === 0) return [];
    const queries: AsyncReadQuery[] = chunkNumbers(anchors).map((chunk) => {
      const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
      return {
        sql:
          `SELECT ${ROW_COLUMNS} FROM timeline_rows WHERE scope_id = ? ` +
          `AND seq_start IN (${placeholders}) ORDER BY seq_start`,
        params: [this.scopeId, ...chunk],
      };
    });
    const batches = await this.database.readBatchAsync<StoredRowRecord[]>(queries);
    const records: StoredRowRecord[] = [];
    for (const batch of batches) {
      for (const record of batch) records.push(record);
    }
    return records;
  }

  private async loadRetirementsBySeq(
    seqs: readonly number[],
  ): Promise<Map<number, TimelineRetirement>> {
    const result = new Map<number, TimelineRetirement>();
    if (seqs.length === 0) return result;
    const unique = [...new Set(seqs)];
    const queries: AsyncReadQuery[] = chunkNumbers(unique).map((chunk) => {
      const placeholders = Array.from({ length: chunk.length }, () => "?").join(", ");
      return {
        sql:
          "SELECT seq, retire_from_seq FROM timeline_retirements " +
          `WHERE scope_id = ? AND seq IN (${placeholders})`,
        params: [this.scopeId, ...chunk],
      };
    });
    const batches = await this.database.readBatchAsync<RetirementRecord[]>(queries);
    for (const batch of batches) {
      for (const record of batch) {
        result.set(record.seq, { seq: record.seq, retireFromSeq: record.retire_from_seq });
      }
    }
    return result;
  }

  private async retirementsInSpan(startSeq: number, endSeq: number): Promise<TimelineRetirement[]> {
    const records = await this.database.readAsync<RetirementRecord>({
      sql:
        "SELECT seq, retire_from_seq FROM timeline_retirements " +
        "WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
      params: [this.scopeId, startSeq, endSeq],
    });
    return this.coalesce(
      records.map((record) => ({ seq: record.seq, retireFromSeq: record.retire_from_seq })),
    );
  }

  private async coalesce(
    retirements: readonly TimelineRetirement[],
  ): Promise<TimelineRetirement[]> {
    if (retirements.length <= 1) return retirements.map((item) => ({ ...item }));
    const coalesced: TimelineRetirement[] = [];
    for (const retirement of retirements) {
      const previous = coalesced.at(-1);
      if (previous) {
        const hits = await this.database.readAsync<{ hit: number }>({
          sql:
            `SELECT 1 AS hit FROM timeline_rows WHERE ${ACTIVE} ` +
            "AND seq_start >= ? AND seq_start < ? LIMIT 1",
          params: [this.scopeId, previous.seq, retirement.retireFromSeq],
        });
        if (hits.length === 0) {
          coalesced[coalesced.length - 1] = {
            seq: retirement.seq,
            retireFromSeq: Math.min(previous.retireFromSeq, retirement.retireFromSeq),
          };
          continue;
        }
      }
      coalesced.push({ ...retirement });
    }
    return coalesced;
  }
}
