import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "../../agent-timeline-store-types.js";
import {
  resolveAdaptiveWindowConfig,
  type AdaptiveWindowConfig,
  type ProjectedTimelinePageOptions,
  type ProjectedTimelineRow,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";
import type { DaemonDatabase } from "../../../database/index.js";
import { UnknownTimelineError, type TimelineScope } from "./backend.js";
import type { TimelineBlobStore } from "./blob-store.js";
import { fetchTimelinePageAsync, type TimelinePageSelectionResult } from "./fetch-page.js";
import {
  ACTIVE_ROW_FILTER,
  SHAPE_COLUMNS,
  buildAdaptiveScanQuery,
  buildEmptyPageSelection,
  buildFastTailBatchQueries,
  buildRangePageBatchQueries,
  buildScopeQuery,
  buildSelectRetirementsBySeqQueries,
  buildSelectRowsByAnchorsQueries,
  buildSelectTextChunksQueries,
  collectNullRangeSeqs,
  continuesShape,
  decodeRowBatch,
  groupTextChunkRows,
  planRowBatchDecode,
  resolveDecodeBatchOptions,
  selectAdaptiveStartSeq,
  selectAfterEntriesAndDeferred,
  type AdaptiveScanRow,
  type DecodeBatchOptions,
  type DecodedRowBatch,
  type RetirementRecord,
  type RowShape,
  type ScopeRecord,
  type SourceRangeRecord,
  type TextChunkRow,
} from "./timeline-read-shared.js";
import type { StoredRowRecord } from "./timeline-v3-codec.js";

const ASYNC_WALK_CHUNK_SIZE = 64;

async function requireScopeAsync(
  database: DaemonDatabase,
  scope: TimelineScope,
): Promise<ScopeRecord> {
  const rows = await database.readAsync<ScopeRecord>(buildScopeQuery(scope));
  const record = rows[0];
  if (!record) throw new UnknownTimelineError(scope);
  return record;
}

async function selectTextChunksBatchAsync(
  database: DaemonDatabase,
  scopeId: number,
  seqStarts: readonly number[],
): Promise<Map<number, string[]>> {
  const queries = buildSelectTextChunksQueries(scopeId, seqStarts);
  if (queries.length === 0) return new Map();
  const batches = await database.readBatchAsync<TextChunkRow[]>(queries);
  return groupTextChunkRows(batches.flat());
}

async function decodeRowBatchAsync(
  database: DaemonDatabase,
  blobStore: TimelineBlobStore,
  scopeId: number,
  records: readonly StoredRowRecord[],
  options: DecodeBatchOptions,
): Promise<DecodedRowBatch> {
  if (records.length === 0) return { rows: [], deferredPayloads: [] };
  const plan = planRowBatchDecode(records, options);
  const [blobs, textChunksBySeq] = await Promise.all([
    plan.neededHashes.length > 0
      ? blobStore.readManyAsync(database, plan.neededHashes)
      : Promise.resolve(undefined),
    plan.neededTextSeqStarts.length > 0
      ? selectTextChunksBatchAsync(database, scopeId, plan.neededTextSeqStarts)
      : Promise.resolve(undefined),
  ]);
  return decodeRowBatch(records, blobs, textChunksBySeq, plan);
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
  const queries = buildSelectRowsByAnchorsQueries(scopeRecord.id, seqStarts, true);
  if (queries.length === 0) return [];
  const batches = await database.readBatchAsync<StoredRowRecord[]>(queries);
  const decoded = await decodeRowBatchAsync(database, blobStore, scopeRecord.id, batches.flat(), {
    mode: "full",
  });
  return decoded.rows.map((row) =>
    Object.assign(row, { item: limitAgentTimelineItemContent(row.item) }),
  );
}

/** Executes timeline page selection and externalized blob decompression off the main event loop. */
export async function fetchTimelinePageAsyncFromSqlite(
  database: DaemonDatabase,
  blobStore: TimelineBlobStore,
  scope: TimelineScope,
  options: AgentTimelineFetchOptions,
): Promise<AgentTimelineFetchResult> {
  const record = await requireScopeAsync(database, scope);
  const decodeOptions = resolveDecodeBatchOptions(options);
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

class AsyncStoredPageSelection {
  private readonly scopeId: number;

  constructor(
    private readonly database: DaemonDatabase,
    private readonly blobStore: TimelineBlobStore,
    private readonly record: ScopeRecord,
    private readonly decodeOptions: DecodeBatchOptions,
  ) {
    this.scopeId = record.id;
  }

  async select(input: ProjectedTimelinePageOptions): Promise<TimelinePageSelectionResult> {
    if (this.record.active_count === 0) {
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
      return buildEmptyPageSelection(input);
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
    const adaptive = resolveAdaptiveWindowConfig(input);
    if (!input.wholeTurns && adaptive === null) {
      const [records, olderHits, rawRetirements] = await this.database.readBatchAsync<
        [StoredRowRecord, { hit: number }, RetirementRecord]
      >(buildFastTailBatchQueries(this.scopeId, limit, input.bounds.maxSeq));
      return this.finalizePageBatch(records, olderHits.length > 0, false, rawRetirements, {
        startSeq: records[0]!.seq_start,
        endSeq: input.bounds.maxSeq,
      });
    }
    const requested =
      adaptive !== null
        ? ((await this.adaptiveActiveStartSeq(adaptive)) ?? (await this.firstActive()))
        : ((limit > 0 ? await this.nthActiveFromEnd(limit) : undefined) ??
          (await this.firstActive()));
    const covered = await this.spanStartAtOrBefore(requested);
    const start = input.wholeTurns ? await this.wholeTurnWindowStart(covered) : covered;
    return this.buildRangePage(start, undefined, start, input.bounds.maxSeq, false);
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

    const rowQueries = buildSelectRowsByAnchorsQueries(this.scopeId, [...scanned.anchors]);
    const records =
      rowQueries.length > 0
        ? (await this.database.readBatchAsync<StoredRowRecord[]>(rowQueries)).flat()
        : [];
    const decoded = await decodeRowBatchAsync(
      this.database,
      this.blobStore,
      this.scopeId,
      records,
      this.decodeOptions,
    );
    const selected = selectAfterEntriesAndDeferred({
      decoded,
      covered: scanned.covered,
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
          : await this.coalesce(retirements.filter((r) => r.seq <= selected.endSeq!)),
    };
  }

  private async scanAfterRanges(startSeq: number, maxSeq: number, limit: number) {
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

    for (;;) {
      const ranges = await this.database.readAsync<SourceRangeRecord>({
        sql:
          "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
          "WHERE scope_id = ? AND start_seq >= ? ORDER BY start_seq LIMIT ?",
        params: [this.scopeId, nextStart, chunkLimit],
      });
      if (ranges.length === 0) break;
      const retirementBySeq = await this.loadRetirementsBySeq(
        collectNullRangeSeqs(ranges, startSeq, maxSeq),
      );
      let done = false;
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
          if (retirementBySeq.has(range.start_seq)) retirementSeqs.push(range.start_seq);
        }
        if (limit > 0 && anchors.size + retirementSeqs.length >= limit) {
          done = true;
          break;
        }
      }
      if (done || ranges.length < chunkLimit) break;
      nextStart = ranges[ranges.length - 1]!.start_seq + 1;
    }
    return { anchors, covered, retirementSeqs };
  }

  private async selectBefore(
    input: ProjectedTimelinePageOptions,
  ): Promise<TimelinePageSelectionResult> {
    const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
    const [lastInPageRows, afterRows] = await this.database.readBatchAsync<[RowShape, RowShape]>([
      {
        sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1`,
        params: [this.scopeId, endSeq],
      },
      {
        sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start > ? ORDER BY seq_start LIMIT 1`,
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
    const adaptive = resolveAdaptiveWindowConfig(input);
    const requested =
      adaptive !== null
        ? ((await this.adaptiveActiveStartSeq(adaptive, endSeq)) ?? (await this.firstActive()))
        : ((limit > 0 ? await this.nthActiveFromEnd(limit, endSeq) : undefined) ??
          (await this.firstActive()));
    const start = input.wholeTurns ? await this.wholeTurnWindowStart(requested) : requested;
    const after =
      input.wholeTurns && afterRows[0]
        ? await this.extendWholeTurnRight(lastInPage, endSeq)
        : afterRows[0];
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
    >(buildRangePageBatchQueries(this.scopeId, fromSeq, beforeSeq, startSeq, endSeq));
    return this.finalizePageBatch(records, olderHits.length > 0, hasNewer, rawRetirements, {
      startSeq,
      endSeq,
    });
  }

  private async finalizePageBatch(
    records: readonly StoredRowRecord[],
    hasOlder: boolean,
    hasNewer: boolean,
    rawRetirements: readonly RetirementRecord[],
    span: { startSeq: number; endSeq: number },
  ): Promise<TimelinePageSelectionResult> {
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
      startSeq: span.startSeq,
      endSeq: span.endSeq,
      hasOlder,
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
        sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start > ? ORDER BY seq_start LIMIT ?`,
        params: [this.scopeId, cursor, ASYNC_WALK_CHUNK_SIZE],
      });
      if (chunk.length === 0) return undefined;
      for (const row of chunk) {
        if (!continuesShape(previous, row)) return row;
        previous = row;
      }
      if (chunk.length < ASYNC_WALK_CHUNK_SIZE) return undefined;
      cursor = chunk[chunk.length - 1]!.seq_start;
    }
  }

  private async wholeTurnWindowStart(requested: number): Promise<number> {
    let start = requested;
    for (;;) {
      let next = (
        await this.database.readAsync<RowShape>({
          sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE scope_id = ? AND seq_start = ?`,
          params: [this.scopeId, start],
        })
      )[0]!;
      let cursor = start;
      let stopped = false;
      while (!stopped) {
        const chunk = await this.database.readAsync<RowShape>({
          sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start < ? ORDER BY seq_start DESC LIMIT ?`,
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
        cursor = chunk[chunk.length - 1]!.seq_start;
      }
      const covered = await this.spanStartAtOrBefore(start);
      if (covered === start) return start;
      start = covered;
    }
  }

  private async firstActive(): Promise<number> {
    const rows = await this.database.readAsync<{ seq_start: number }>({
      sql: `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} ORDER BY seq_start LIMIT 1`,
      params: [this.scopeId],
    });
    return rows[0]!.seq_start;
  }

  private async nthActiveFromEnd(
    n: number,
    atOrBefore = Number.MAX_SAFE_INTEGER,
  ): Promise<number | undefined> {
    const rows = await this.database.readAsync<{ seq_start: number }>({
      sql: `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1 OFFSET ?`,
      params: [this.scopeId, atOrBefore, n - 1],
    });
    return rows[0]?.seq_start;
  }

  private async adaptiveActiveStartSeq(
    config: AdaptiveWindowConfig,
    atOrBefore = Number.MAX_SAFE_INTEGER,
  ): Promise<number | undefined> {
    const scanned = await this.database.readAsync<AdaptiveScanRow>(
      buildAdaptiveScanQuery(this.scopeId, config.scanCap, atOrBefore),
    );
    return selectAdaptiveStartSeq(scanned, config);
  }

  private async spanStartAtOrBefore(seqStart: number): Promise<number> {
    const rows = await this.database.readAsync<{ seq_start: number }>({
      sql: `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND span_start = 1 AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1`,
      params: [this.scopeId, seqStart],
    });
    return rows[0]!.seq_start;
  }

  private async loadRetirementsBySeq(
    seqs: readonly number[],
  ): Promise<Map<number, TimelineRetirement>> {
    const result = new Map<number, TimelineRetirement>();
    const queries = buildSelectRetirementsBySeqQueries(this.scopeId, seqs);
    if (queries.length === 0) return result;
    const batches = await this.database.readBatchAsync<RetirementRecord[]>(queries);
    for (const record of batches.flat()) {
      result.set(record.seq, { seq: record.seq, retireFromSeq: record.retire_from_seq });
    }
    return result;
  }

  private async retirementsInSpan(startSeq: number, endSeq: number): Promise<TimelineRetirement[]> {
    const records = await this.database.readAsync<RetirementRecord>({
      sql: "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
      params: [this.scopeId, startSeq, endSeq],
    });
    return this.coalesce(records.map((r) => ({ seq: r.seq, retireFromSeq: r.retire_from_seq })));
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
          sql: `SELECT 1 AS hit FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start >= ? AND seq_start < ? LIMIT 1`,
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
