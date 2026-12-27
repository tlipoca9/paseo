import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import {
  openDaemonDatabase,
  type AsyncReadQuery,
  type DaemonDatabase,
} from "../../database/index.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../agent-timeline-store-types.js";
import { isAdaptiveVisibleTimelineRow } from "../timeline-projection.js";
import { AgentTimeline } from "./internal/agent-timeline.js";
import type { TimelineEntry, TimelineScope } from "./internal/backend.js";
import { TimelineBlobStore } from "./internal/blob-store.js";
import { MemoryTimelineBackend } from "./internal/memory-backend.js";
import { SqliteTimelineBackend, timelineSchema } from "./internal/sqlite-backend.js";
import {
  ACTIVE_ROW_FILTER,
  SHAPE_COLUMNS,
  buildAdaptiveScanQuery,
  buildFastTailBatchQueries,
  buildRangePageBatchQueries,
  buildSelectRetirementsBySeqQueries,
  buildSelectRowsByAnchorsQueries,
  buildSelectTextChunksQueries,
} from "./internal/timeline-read-shared.js";

const TS = "2026-12-10T10:00:00.000Z";

function entry(item: AgentTimelineItem, extra: Partial<TimelineEntry> = {}): TimelineEntry {
  return { item, timestamp: TS, ...extra };
}

class TrackingAsyncDatabase implements DaemonDatabase {
  readAsyncQueries: AsyncReadQuery[] = [];
  readBatchAsyncCalls: Array<readonly AsyncReadQuery[]> = [];

  constructor(private readonly inner: DaemonDatabase) {}

  reset(): void {
    this.readAsyncQueries = [];
    this.readBatchAsyncCalls = [];
  }

  allAsyncQueries(): AsyncReadQuery[] {
    return [...this.readAsyncQueries, ...this.readBatchAsyncCalls.flat()];
  }

  write<T>(fn: Parameters<DaemonDatabase["write"]>[0]): T {
    return this.inner.write(fn);
  }
  read<T>(fn: Parameters<DaemonDatabase["read"]>[0]): T {
    return this.inner.read(fn);
  }
  readAsync<T>(query: AsyncReadQuery): Promise<T[]> {
    this.readAsyncQueries.push(query);
    return this.inner.readAsync(query);
  }
  readBatchAsync<T extends readonly unknown[]>(queries: {
    readonly [K in keyof T]: AsyncReadQuery;
  }): Promise<{ [K in keyof T]: T[K][] }> {
    this.readBatchAsyncCalls.push(queries);
    return this.inner.readBatchAsync(queries);
  }
  vacuum(): void {
    this.inner.vacuum();
  }
  incrementalVacuum(pages?: number): void {
    this.inner.incrementalVacuum(pages);
  }
  close(): void {
    this.inner.close();
  }
}

function explainDetails(database: DaemonDatabase, query: AsyncReadQuery): string[] {
  return database.read((sql) =>
    sql
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`, ...(query.params ?? []))
      .map((row) => row.detail),
  );
}

describe("Gate P-1: SQLite query plan invariants and file-backed async pool parity", () => {
  it("verifies per-physical-table EXPLAIN QUERY PLAN uses partial/PK indexes with zero timeline_rows table scans", () => {
    const file = nextTestDatabasePath();
    const database = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    try {
      const backend = new SqliteTimelineBackend(database);
      const scope: TimelineScope = { agentId: "eqp-agent" };
      backend.create(scope, { epoch: "ep-eqp" });
      backend.append(scope, [
        entry({ type: "user_message", text: "prompt", messageId: "m1" }, { turnId: "t1" }),
        entry({ type: "assistant_message", text: "chunk 1 " }, { turnId: "t1" }),
        entry({ type: "assistant_message", text: "chunk 2" }, { turnId: "t1" }),
      ]);

      // 1. Startup pre-commit check uses covering partial index timeline_rows_legacy_migration.
      const startupDetails = explainDetails(database, {
        sql: "SELECT 1 FROM timeline_rows WHERE timestamp IS NULL LIMIT 1",
      });
      expect(
        startupDetails.some((detail) =>
          /(?:SEARCH|SCAN) timeline_rows USING COVERING INDEX timeline_rows_legacy_migration/.test(
            detail,
          ),
        ),
      ).toBe(true);

      // 2. All timeline read queries hit only indexed lookups on timeline_rows (zero full table scan).
      const readQueries: AsyncReadQuery[] = [
        ...buildFastTailBatchQueries(1, 50, 100),
        ...buildFastTailBatchQueries(1, 0, 100),
        ...buildRangePageBatchQueries(1, 1, 50, 1, 50),
        buildAdaptiveScanQuery(1, 400, Number.MAX_SAFE_INTEGER),
        buildAdaptiveScanQuery(1, 400, 50),
        ...buildSelectRowsByAnchorsQueries(1, [1, 2, 3], true),
        ...buildSelectRowsByAnchorsQueries(1, [1, 2, 3], false),
        ...buildSelectTextChunksQueries(1, [2]),
        ...buildSelectRetirementsBySeqQueries(1, [4]),
        {
          sql: `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND span_start = 1 AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1`,
          params: [1, 50],
        },
        {
          sql: `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE_ROW_FILTER} AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1`,
          params: [1, 50],
        },
      ];

      const allowedPhysicalIndexes =
        /(?:timeline_rows_active|timeline_rows_span|sqlite_autoindex_timeline_rows_1)/;
      for (const query of readQueries) {
        const details = explainDetails(database, query);
        const timelineRowSteps = details.filter((detail) => /\btimeline_rows\b/.test(detail));
        for (const step of timelineRowSteps) {
          expect(step).not.toMatch(/^SCAN timeline_rows(?! USING COVERING INDEX)/);
          expect(step).toMatch(allowedPhysicalIndexes);
        }
      }
    } finally {
      database.close();
    }
  });

  it("matches sync and file-backed SqliteReadPool async reads across all modes, rewinds, merges, and >500-blob chunked budgets", async () => {
    const file = nextTestDatabasePath();
    const rawDb = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const trackedDb = new TrackingAsyncDatabase(rawDb);
    const backend = new SqliteTimelineBackend(trackedDb);
    const timeline = new AgentTimeline(backend);
    const scope: TimelineScope = { agentId: "parity-agent" };

    try {
      await timeline.create(scope, { epoch: "ep-parity" });

      // Turn 1: prompt, externalized tool calls (including update merge), streamed assistant text.
      await timeline.append(scope, [
        entry(
          { type: "user_message", text: `Prompt 1 ${"p".repeat(2600)}`, messageId: "m1" },
          { turnId: "t1" },
        ),
        entry(
          {
            type: "tool_call",
            callId: "c1",
            name: "shell",
            status: "running",
            error: null,
            detail: { type: "shell", command: "npm test", output: "running..." },
          },
          { turnId: "t1" },
        ),
        entry(
          {
            type: "tool_call",
            callId: "c1",
            name: "shell",
            status: "completed",
            error: null,
            detail: {
              type: "shell",
              command: "npm test",
              output: "pass\n".repeat(700),
              exitCode: 0,
            },
          },
          { turnId: "t1" },
        ),
        entry({ type: "assistant_message", text: "Stream part 1. " }, { turnId: "t1" }),
        entry({ type: "assistant_message", text: "Stream part 2." }, { turnId: "t1" }),
      ]);

      // Turn 2: to be retired via rewind so retirements & coalescing are exercised.
      await timeline.append(scope, [
        entry(
          { type: "user_message", text: "Turn 2 to rewind", messageId: "m2" },
          { turnId: "t2" },
        ),
        entry(
          {
            type: "tool_call",
            callId: "c2",
            name: "read",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "/a.ts", content: "const a = 1;\n".repeat(300) },
          },
          { turnId: "t2" },
        ),
      ]);
      const headBeforeRetire = backend.head(scope)!;
      backend.retire(scope, { retireFromSeq: 6, selectChildren: () => [] });

      // Turn 3: active post-rewind turn with another externalized tool + streamed reasoning + reply.
      await timeline.append(scope, [
        entry({ type: "user_message", text: "Turn 3 active", messageId: "m3" }, { turnId: "t3" }),
        entry({ type: "reasoning", text: "Think A " }, { turnId: "t3" }),
        entry({ type: "reasoning", text: "Think B" }, { turnId: "t3" }),
        entry(
          {
            type: "tool_call",
            callId: "c3",
            name: "edit",
            status: "completed",
            error: null,
            detail: {
              type: "edit",
              filePath: "/b.ts",
              unifiedDiff: "+line\n".repeat(600),
            },
          },
          { turnId: "t3" },
        ),
        entry({ type: "assistant_message", text: `Done ${"x".repeat(2500)}` }, { turnId: "t3" }),
      ]);
      expect(headBeforeRetire.seq).toBeGreaterThan(0);

      const syncFetchSpy = vi.spyOn(backend, "fetch");
      const currentHead = backend.head(scope)!;
      const cases: AgentTimelineFetchOptions[] = [
        { direction: "tail", limit: 20, payloadMode: "full" },
        { direction: "tail", limit: 20, payloadMode: "expanded" },
        { direction: "tail", limit: 20, payloadMode: "expanded", expandedSeqStarts: [2] },
        { direction: "tail", limit: 20, payloadMode: "skeleton" },
        { direction: "tail", limit: 2, wholeTurns: true, payloadMode: "expanded" },
        {
          direction: "before",
          limit: 3,
          cursor: {
            epoch: currentHead.epoch,
            seq: 11,
            retirementCount: currentHead.retirementCount,
          },
          payloadMode: "expanded",
        },
        {
          direction: "before",
          limit: 2,
          wholeTurns: true,
          cursor: {
            epoch: currentHead.epoch,
            seq: 11,
            retirementCount: currentHead.retirementCount,
          },
          payloadMode: "full",
        },
        {
          direction: "after",
          limit: 4,
          cursor: {
            epoch: currentHead.epoch,
            seq: 1,
            retirementCount: currentHead.retirementCount,
          },
          payloadMode: "expanded",
        },
        {
          direction: "after",
          limit: 20,
          cursor: {
            epoch: currentHead.epoch,
            seq: 1,
            retirementCount: currentHead.retirementCount,
          },
          payloadMode: "skeleton",
        },
      ];

      for (const options of cases) {
        trackedDb.reset();
        syncFetchSpy.mockClear();

        // Execute off-thread path through AgentTimeline.fetch (uses backend.fetchAsync, NOT sync fetch).
        const asyncPage = await timeline.fetch(scope, options);
        expect(syncFetchSpy).not.toHaveBeenCalled();
        expect(trackedDb.readBatchAsyncCalls.length).toBeGreaterThan(0);

        const syncPage = backend.fetch(scope, options);
        expect(asyncPage).toEqual(syncPage);
      }

      // Single-batch <= 500 budget check on full page.
      trackedDb.reset();
      const singleBatchFull = await backend.fetchAsync(scope, {
        direction: "tail",
        limit: 20,
        payloadMode: "full",
      });
      const blobQueriesSmall = trackedDb
        .allAsyncQueries()
        .filter((q) => q.sql.includes("FROM timeline_blobs"));
      const textQueriesSmall = trackedDb
        .allAsyncQueries()
        .filter((q) => q.sql.includes("FROM timeline_text"));
      expect(blobQueriesSmall.length).toBeLessThanOrEqual(1);
      expect(textQueriesSmall.length).toBeLessThanOrEqual(1);
      expect(singleBatchFull.rows.length).toBeGreaterThan(0);

      // HydrateRows sync === async parity.
      const hydratedSync = backend.hydrateRows(scope, [12, 2, 999]);
      const hydratedAsync = await backend.hydrateRowsAsync(scope, [12, 2, 999]);
      expect(hydratedAsync).toEqual(hydratedSync);

      // > 500 unique blobs + > 500 text-chunked rows budget test (`limit: 0`).
      const bulkScope: TimelineScope = { agentId: "bulk-520-agent" };
      backend.create(bulkScope, { epoch: "ep-bulk" });
      const uniqueBlobCount = 520;
      const textRowCount = 520;
      const bulkEntries: TimelineEntry[] = [];
      for (let i = 0; i < uniqueBlobCount; i += 1) {
        bulkEntries.push(
          entry({
            type: "tool_call",
            callId: `bulk-call-${i}`,
            name: "read",
            status: "completed",
            error: null,
            detail: {
              type: "read",
              filePath: `/repo/file-${i}.ts`,
              content: `// unique-${i}\n${"export const v = 1;\n".repeat(140)}`,
            },
          }),
        );
        // Interleave short text rows so each stays as its own unmerged timeline_text row.
        bulkEntries.push(entry({ type: "assistant_message", text: `short reply #${i}` }));
      }
      backend.append(bulkScope, bulkEntries);

      trackedDb.reset();
      syncFetchSpy.mockClear();
      const bulkAsync = await backend.fetchAsync(bulkScope, {
        direction: "tail",
        limit: 0,
        payloadMode: "full",
      });
      expect(syncFetchSpy).not.toHaveBeenCalled();
      expect(bulkAsync.rows).toHaveLength(uniqueBlobCount + textRowCount);
      expect(bulkAsync).toEqual(
        backend.fetch(bulkScope, { direction: "tail", limit: 0, payloadMode: "full" }),
      );

      const blobQueriesBulk = trackedDb
        .allAsyncQueries()
        .filter((q) => q.sql.includes("FROM timeline_blobs"));
      const textQueriesBulk = trackedDb
        .allAsyncQueries()
        .filter((q) => q.sql.includes("FROM timeline_text"));
      expect(blobQueriesBulk.length).toBe(Math.ceil(uniqueBlobCount / 500));
      expect(textQueriesBulk.length).toBe(Math.ceil(textRowCount / 500));
    } finally {
      await timeline.close();
      rawDb.close();
    }
  });
});

function assertNoForbiddenBlobOrReasoningReads(
  blobReadCalls: ReadonlyArray<readonly [unknown, readonly string[]]>,
  forbiddenBlobHashes: ReadonlySet<string>,
  trackedDb: TrackingAsyncDatabase,
  reasoningSeqStarts: ReadonlySet<number>,
): void {
  for (const call of blobReadCalls) {
    for (const hash of call[1]) {
      expect(forbiddenBlobHashes.has(hash)).toBe(false);
    }
  }
  const textQueries = trackedDb
    .allAsyncQueries()
    .filter((q) => q.sql.includes("FROM timeline_text"));
  for (const q of textQueries) {
    const queriedSeqs = (q.params ?? []).slice(1) as number[];
    for (const seqStart of queriedSeqs) {
      expect(reasoningSeqStarts.has(seqStart)).toBe(false);
    }
  }
}

describe("mobile_digest zero-blob hydration and adaptive window parity", () => {
  it("hydrates selectively with zero completed tool blob reads and zero reasoning text reads across SQLite sync, async, and memory", async () => {
    const file = nextTestDatabasePath();
    const rawDb = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const trackedDb = new TrackingAsyncDatabase(rawDb);
    const blobStore = new TimelineBlobStore({
      references: [{ table: "timeline_rows", column: "payload_blob_hash" }],
    });
    const sqlite = new SqliteTimelineBackend(trackedDb, { blobStore });
    const memory = new MemoryTimelineBackend();
    const scope: TimelineScope = { agentId: "digest-parity" };

    try {
      const hydrateToolNames = new Set(["live_banner_tool"]);
      const seedEntries: TimelineEntry[] = [
        entry(
          { type: "user_message", text: `User prompt ${"u".repeat(1200)}`, messageId: "u1" },
          { turnId: "t1" },
        ),
        // Non-spilled chunked reasoning (stored in timeline_text)
        entry({ type: "reasoning", text: "Deep thought chunk 1. " }, { turnId: "t1" }),
        entry({ type: "reasoning", text: "Deep thought chunk 2." }, { turnId: "t1" }),
        // Completed non-spilled tool_call with large externalized blob (must NOT read blob!)
        entry(
          {
            type: "tool_call",
            callId: "completed-big",
            name: "shell",
            status: "completed",
            error: null,
            detail: {
              type: "shell",
              command: "cat huge.log",
              output: "log-line\n".repeat(600),
              exitCode: 0,
            },
          },
          { turnId: "t1" },
        ),
        // Completed tool_call whose name IS in hydrateToolNames (must NOT hydrate when completed!)
        entry(
          {
            type: "tool_call",
            callId: "banner-done",
            name: "live_banner_tool",
            status: "completed",
            error: null,
            detail: { type: "plain_text", label: "Retried", text: "done-payload ".repeat(200) },
          },
          { turnId: "t1" },
        ),
        // Running tool_call NOT in hydrateToolNames (must NOT read blob!)
        entry(
          {
            type: "tool_call",
            callId: "running-other",
            name: "read",
            status: "running",
            error: null,
            detail: {
              type: "read",
              filePath: "/repo/big.ts",
              content: "const x = 1;\n".repeat(400),
            },
          },
          { turnId: "t1" },
        ),
        // Running tool_call IN hydrateToolNames (MUST hydrate!)
        entry(
          {
            type: "tool_call",
            callId: "banner-running",
            name: "live_banner_tool",
            status: "running",
            error: null,
            detail: {
              type: "plain_text",
              label: "Waiting on quota",
              text: "retry in 15s ".repeat(100),
            },
            metadata: { attempt: 2 },
          },
          { turnId: "t1" },
        ),
        // Failed tool_call with externalized blob + structured error (MUST hydrate exact error!)
        entry(
          {
            type: "tool_call",
            callId: "failed-big",
            name: "edit",
            status: "failed",
            error: { message: "ENOENT: missing target", code: 42 },
            detail: {
              type: "edit",
              filePath: "/repo/missing.ts",
              unifiedDiff: "+diff\n".repeat(400),
            },
          },
          { turnId: "t1" },
        ),
        // Non-spilled large sealed reasoning (externalized blob, must NOT read blob!)
        entry(
          { type: "reasoning", text: `Long sealed thought ${"r".repeat(2500)}` },
          { turnId: "t1" },
        ),
        // Visible non-process items (all MUST hydrate in full)
        entry({ type: "assistant_message", text: "Chunked reply A. " }, { turnId: "t1" }),
        entry({ type: "assistant_message", text: "Chunked reply B." }, { turnId: "t1" }),
        entry(
          { type: "notification", level: "warning", message: `Notice ${"n".repeat(500)}` },
          { turnId: "t1" },
        ),
        entry({ type: "error", message: `Err ${"e".repeat(500)}` }, { turnId: "t1" }),
        entry(
          { type: "todo", items: [{ id: "1", text: "Ship it", status: "in_progress" }] },
          { turnId: "t1" },
        ),
        entry(
          {
            type: "plugin",
            id: "p1",
            pluginId: "demo",
            kind: "card",
            version: 1,
            data: { big: "d".repeat(1200) },
          },
          { turnId: "t1" },
        ),
      ];

      sqlite.create(scope, { epoch: "ep-digest", entries: seedEntries });
      memory.create(scope, { epoch: "ep-digest", entries: seedEntries });

      // Look up blob hashes for the completed/unhydrated rows to assert they are NEVER requested.
      const rowMeta = rawDb.read((sql) =>
        sql.all<{
          seq_start: number;
          item_type: string;
          identity: string | null;
          payload_blob_hash: string | null;
        }>(
          "SELECT seq_start, item_type, identity, payload_blob_hash FROM timeline_rows ORDER BY seq_start",
        ),
      );
      const forbiddenBlobHashes = new Set(
        rowMeta
          .filter(
            (r) =>
              r.payload_blob_hash !== null &&
              (r.identity === "tool_call:completed-big" ||
                r.identity === "tool_call:banner-done" ||
                r.identity === "tool_call:running-other" ||
                r.item_type === "reasoning"),
          )
          .map((r) => r.payload_blob_hash!),
      );
      const reasoningSeqStarts = new Set(
        rowMeta.filter((r) => r.item_type === "reasoning").map((r) => r.seq_start),
      );
      expect(forbiddenBlobHashes.size).toBe(4);
      expect(reasoningSeqStarts.size).toBe(2);

      const readManySyncSpy = vi.spyOn(blobStore, "readMany");
      const readManyAsyncSpy = vi.spyOn(blobStore, "readManyAsync");

      const options: AgentTimelineFetchOptions = {
        direction: "tail",
        limit: 50,
        payloadMode: "mobile_digest",
        hydrateToolNames,
      };

      trackedDb.reset();
      const syncResult = sqlite.fetch(scope, options);
      const asyncResult = await sqlite.fetchAsync(scope, options);
      const memResult = memory.fetch(scope, options);

      // Sync and async SQLite must be byte-for-byte equal.
      expect(asyncResult).toEqual(syncResult);

      // Memory backend matches SQLite on page boundaries and hydrated/skeleton item structure.
      expect(memResult.startSeq).toBe(syncResult.startSeq);
      expect(memResult.endSeq).toBe(syncResult.endSeq);
      expect(memResult.hasOlder).toBe(syncResult.hasOlder);
      expect(memResult.hasNewer).toBe(syncResult.hasNewer);
      expect(memResult.rows.map((r) => r.seqStart)).toEqual(syncResult.rows.map((r) => r.seqStart));
      for (let i = 0; i < syncResult.rows.length; i += 1) {
        const sqlRow = syncResult.rows[i]!;
        const memRow = memResult.rows[i]!;
        expect(memRow.item.type).toBe(sqlRow.item.type);
        if (sqlRow.item.type !== "reasoning") {
          expect(memRow.item).toEqual(sqlRow.item);
        }
      }

      // Assert 0 forbidden blob hashes and 0 reasoning timeline_text reads in sync & async paths!
      assertNoForbiddenBlobOrReasoningReads(
        [...readManySyncSpy.mock.calls, ...readManyAsyncSpy.mock.calls],
        forbiddenBlobHashes,
        trackedDb,
        reasoningSeqStarts,
      );

      // Spot-check exact item hydration outcomes.
      const byCallId = (callId: string) =>
        syncResult.rows.find((r) => r.item.type === "tool_call" && r.item.callId === callId)?.item;

      const completedTool = byCallId("completed-big");
      expect(
        completedTool?.type === "tool_call" &&
          completedTool.detail.type === "shell" &&
          completedTool.detail.output,
      ).toBeUndefined();

      const bannerDone = byCallId("banner-done");
      expect(
        bannerDone?.type === "tool_call" &&
          bannerDone.detail.type === "plain_text" &&
          bannerDone.detail.text,
      ).toBeUndefined();

      const runningOther = byCallId("running-other");
      expect(
        runningOther?.type === "tool_call" &&
          runningOther.detail.type === "read" &&
          runningOther.detail.content,
      ).toBeUndefined();

      const bannerRunning = byCallId("banner-running");
      expect(bannerRunning).toMatchObject({
        type: "tool_call",
        callId: "banner-running",
        status: "running",
        metadata: { attempt: 2 },
        detail: {
          type: "plain_text",
          label: "Waiting on quota",
          text: "retry in 15s ".repeat(100),
        },
      });

      const failedTool = byCallId("failed-big");
      expect(failedTool).toMatchObject({
        type: "tool_call",
        callId: "failed-big",
        status: "failed",
        error: { message: "ENOENT: missing target", code: 42 },
      });

      const assistantRow = syncResult.rows.find((r) => r.item.type === "assistant_message");
      expect(assistantRow?.item).toEqual({
        type: "assistant_message",
        text: "Chunked reply A. Chunked reply B.",
      });
      const pluginRow = syncResult.rows.find((r) => r.item.type === "plugin");
      expect(pluginRow?.item).toMatchObject({ type: "plugin", data: { big: "d".repeat(1200) } });
    } finally {
      await sqlite.close();
      rawDb.close();
    }
  });

  it("preserves exact sourceSeqRanges, turnMetrics, collapsed, and provider on sp:1 spilled rows while reading 0 reasoning timeline_text chunks", async () => {
    const file = nextTestDatabasePath();
    const rawDb = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const trackedDb = new TrackingAsyncDatabase(rawDb);
    const sqlite = new SqliteTimelineBackend(trackedDb);
    const scope: TimelineScope = { agentId: "spilled-digest" };

    try {
      const longProvider = "custom-long-provider-name-exceeding-24-bytes" as never;
      const manyMetrics = Array.from({ length: 12 }, (_, i) => ({
        label: `Metric ${i}`,
        value: `Val-${"x".repeat(16)}-${i}`,
      }));

      // Create a spilled tool_call (many sourceSeqRanges + turnMetrics + long provider)
      // AND a spilled chunked reasoning row (hc: 1 + sp: 1 via turnMetrics + long provider).
      sqlite.create(scope, { epoch: "ep-spill" });
      sqlite.append(scope, [
        entry({ type: "user_message", text: "start" }, { turnId: "t1", provider: longProvider }),
      ]);
      // Interleave tool updates across 20 steps so sourceSeqRanges has 20 disjoint ranges (forces sp: 1).
      for (let i = 0; i < 20; i += 1) {
        sqlite.append(scope, [
          entry(
            {
              type: "tool_call",
              callId: "spilled-tool",
              name: "shell",
              status: i === 19 ? "completed" : "running",
              error: null,
              detail: { type: "shell", command: "make build", output: `step-${i}\n`.repeat(40) },
            },
            { turnId: "t1", provider: longProvider },
          ),
          entry({ type: "notification", level: "info", message: `tick ${i}` }, { turnId: "t1" }),
        ]);
      }
      sqlite.stampTurnMetrics(scope, manyMetrics, { turnId: "t1" });

      // Turn 2: small chunked reasoning row with spilled envelope (long provider + large turnMetrics).
      sqlite.append(scope, [
        entry({ type: "user_message", text: "second" }, { turnId: "t2", provider: longProvider }),
        entry(
          { type: "reasoning", text: "short think A " },
          { turnId: "t2", provider: longProvider },
        ),
        entry(
          { type: "reasoning", text: "short think B" },
          { turnId: "t2", provider: longProvider },
        ),
      ]);
      // Force sp: 1 on the chunked reasoning row by updating its stored row with spilled turnMetrics + hc: 1.
      // Use direct v3 encoding via a spilled reasoning row seeded into a second scope AND verify chunked hc:1 + sp:1.
      const reasoningSeq = rawDb.read(
        (sql) =>
          sql.get<{ seq_start: number }>(
            "SELECT seq_start FROM timeline_rows WHERE item_type = 'reasoning' ORDER BY seq_start DESC LIMIT 1",
          )!.seq_start,
      );
      const spilledReasoningRanges = Array.from({ length: 10 }, (_, i) => ({
        startSeq: reasoningSeq + i * 2,
        endSeq: reasoningSeq + i * 2,
      }));
      rawDb.write((sql) => {
        sql.run(
          "UPDATE timeline_rows SET row = ?, inline_payload = ?, payload_blob_hash = NULL WHERE seq_start = ?",
          JSON.stringify({ v: 3, hc: 1, sp: 1 }),
          JSON.stringify({
            env: {
              provider: longProvider,
              sourceSeqRanges: spilledReasoningRanges,
              collapsed: ["reasoning_merge"],
              turnMetrics: manyMetrics,
            },
          }),
          reasoningSeq,
        );
      });

      // Verify preconditions: tool row has sp:1 and reasoning row has hc:1 + sp:1 + timeline_text chunks.
      const spilledRows = rawDb.read((sql) =>
        sql.all<{ seq_start: number; item_type: string; row: string }>(
          "SELECT seq_start, item_type, row FROM timeline_rows WHERE row LIKE '%\"sp\":1%' ORDER BY seq_start",
        ),
      );
      expect(spilledRows.map((r) => r.item_type)).toEqual(["tool_call", "reasoning"]);
      const textCountForReasoning = rawDb.read(
        (sql) =>
          sql.get<{ c: number }>(
            "SELECT COUNT(*) AS c FROM timeline_text WHERE seq_start = ?",
            reasoningSeq,
          )!.c,
      );
      expect(textCountForReasoning).toBe(2);

      const fullSync = sqlite.fetch(scope, { direction: "tail", limit: 100, payloadMode: "full" });
      trackedDb.reset();
      const digestSync = sqlite.fetch(scope, {
        direction: "tail",
        limit: 100,
        payloadMode: "mobile_digest",
      });
      const digestAsync = await sqlite.fetchAsync(scope, {
        direction: "tail",
        limit: 100,
        payloadMode: "mobile_digest",
      });

      expect(digestAsync).toEqual(digestSync);

      // Zero timeline_text reads for the spilled reasoning row!
      const textQueries = trackedDb
        .allAsyncQueries()
        .filter((q) => q.sql.includes("FROM timeline_text"));
      expect(textQueries).toHaveLength(0);

      // Spilled tool_call preserves exact sourceSeqRanges, turnMetrics, collapsed, provider.
      const fullTool = fullSync.rows.find((r) => r.item.type === "tool_call")!;
      const digestTool = digestSync.rows.find((r) => r.item.type === "tool_call")!;
      expect(digestTool.sourceSeqRanges).toEqual(fullTool.sourceSeqRanges);
      expect(digestTool.sourceSeqRanges.length).toBe(20);
      expect(digestTool.collapsed).toEqual(["tool_lifecycle"]);
      expect(digestTool.provider).toBe(longProvider);

      // Spilled reasoning preserves exact sourceSeqRanges, turnMetrics, collapsed, provider with 0 text reads.
      const digestReasoning = digestSync.rows.find((r) => r.seqStart === reasoningSeq)!;
      expect(digestReasoning.sourceSeqRanges).toEqual(spilledReasoningRanges);
      expect(digestReasoning.turnMetrics).toEqual(manyMetrics);
      expect(digestReasoning.collapsed).toEqual(["reasoning_merge"]);
      expect(digestReasoning.provider).toBe(longProvider);
      expect(digestReasoning.item).toEqual({ type: "reasoning", text: "" });
    } finally {
      await sqlite.close();
      rawDb.close();
    }
  });

  it("matches SQLite sync, SQLite async, and MemoryTimelineBackend across adaptive windowing scenarios", async () => {
    const file = nextTestDatabasePath();
    const rawDb = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const sqlite = new SqliteTimelineBackend(rawDb);
    const memory = new MemoryTimelineBackend();
    const scope: TimelineScope = { agentId: "adaptive-parity" };

    try {
      const entries: TimelineEntry[] = [];
      for (let turn = 1; turn <= 5; turn += 1) {
        const turnId = `t-${turn}`;
        entries.push(entry({ type: "user_message", text: `Prompt ${turn}` }, { turnId }));
        // Put a wide running->completed tool call in turn 2 spanning across visible message to test spanStartAtOrBefore.
        if (turn === 2) {
          entries.push(
            entry(
              {
                type: "tool_call",
                callId: "wide-span-tool",
                name: "shell",
                status: "running",
                error: null,
                detail: { type: "shell", command: "long-job" },
              },
              { turnId },
            ),
          );
        }
        for (let i = 1; i <= 12; i += 1) {
          entries.push(entry({ type: "reasoning", text: `r-${turn}-${i}` }, { turnId }));
          entries.push(
            entry(
              {
                type: "tool_call",
                callId: `c-${turn}-${i}`,
                name: "shell",
                status: "completed",
                error: null,
                detail: { type: "shell", command: `cmd ${turn}-${i}` },
              },
              { turnId },
            ),
          );
        }
        // Blank assistant message (excluded from visible count) + real visible reply.
        entries.push(
          entry(
            { type: "assistant_message", text: "   \n ", messageId: `blank-${turn}` },
            { turnId },
          ),
        );
        entries.push(
          entry(
            { type: "assistant_message", text: `Answer ${turn}`, messageId: `ans-${turn}` },
            { turnId },
          ),
        );
        if (turn === 2) {
          entries.push(
            entry(
              {
                type: "tool_call",
                callId: "wide-span-tool",
                name: "shell",
                status: "completed",
                error: null,
                detail: { type: "shell", command: "long-job", exitCode: 0 },
              },
              { turnId },
            ),
          );
        }
      }

      sqlite.create(scope, { epoch: "ep-adapt", entries });
      memory.create(scope, { epoch: "ep-adapt", entries });
      const head = sqlite.head(scope)!;

      const checkParity = async (options: AgentTimelineFetchOptions) => {
        const syncPage = sqlite.fetch(scope, options);
        const asyncPage = await sqlite.fetchAsync(scope, options);
        const memPage = memory.fetch(scope, options);
        expect(asyncPage).toEqual(syncPage);
        expect(memPage.startSeq).toBe(syncPage.startSeq);
        expect(memPage.endSeq).toBe(syncPage.endSeq);
        expect(memPage.hasOlder).toBe(syncPage.hasOlder);
        expect(memPage.hasNewer).toBe(syncPage.hasNewer);
        expect(memPage.reset).toBe(syncPage.reset);
        expect(memPage.rows).toEqual(syncPage.rows);
        return syncPage;
      };

      // 1. Tail adaptive expansion returns 8 visible messages in 1 call (wholeTurns=false and wholeTurns=true).
      const tailFalse = await checkParity({
        direction: "tail",
        limit: 40,
        wholeTurns: false,
        targetVisibleMessages: 8,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });
      const visibleCount = tailFalse.rows.filter((r) =>
        isAdaptiveVisibleTimelineRow(
          r.item.type,
          r.item.type === "assistant_message" ? r.item.text : undefined,
        ),
      ).length;
      expect(visibleCount).toBe(8);
      expect(tailFalse.hasOlder).toBe(true);

      // Tail with wholeTurns=true
      await checkParity({
        direction: "tail",
        limit: 40,
        wholeTurns: true,
        targetVisibleMessages: 8,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });

      // Tail landing inside turn 2's wide-span-tool MUST pull in spanStartAtOrBefore for wholeTurns=false too!
      const tailSpan = await checkParity({
        direction: "tail",
        limit: 20,
        wholeTurns: false,
        targetVisibleMessages: 7,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });
      expect(
        tailSpan.rows.some(
          (r) => r.item.type === "tool_call" && r.item.callId === "wide-span-tool",
        ),
      ).toBe(true);

      // 2. limit: 0 stays unlimited fetch-all.
      const allPage = await checkParity({
        direction: "tail",
        limit: 0,
        targetVisibleMessages: 8,
        maxRawRows: 50,
        payloadMode: "mobile_digest",
      });
      expect(allPage.rows).toHaveLength(sqlite.readRows(scope).length);
      expect(allPage.hasOlder).toBe(false);

      // 3. Normal "after" ignores adaptive windowing.
      const normalAfter = await checkParity({
        direction: "after",
        cursor: { epoch: head.epoch, seq: 1 },
        limit: 10,
        targetVisibleMessages: 8,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });
      expect(normalAfter.reset).toBe(false);
      expect(normalAfter.rows).toHaveLength(10);

      // 4. Reset "after" (stale epoch) resolves to "tail" and DOES expand!
      const resetAfter = await checkParity({
        direction: "after",
        cursor: { epoch: "stale-epoch", seq: 1 },
        limit: 40,
        targetVisibleMessages: 8,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });
      expect(resetAfter.reset).toBe(true);
      expect(resetAfter.rows).toEqual(tailFalse.rows);

      // 5. "before" with wholeTurns=false preserves exact cursor splicing (endSeq === cursor.seq - 1).
      const beforeCursor = tailFalse.startSeq!;
      const beforePage = await checkParity({
        direction: "before",
        cursor: { epoch: head.epoch, seq: beforeCursor },
        limit: 10,
        wholeTurns: false,
        targetVisibleMessages: 2,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });
      expect(beforePage.endSeq).toBe(beforeCursor - 1);
      expect(beforePage.rows.length).toBeGreaterThan(10);

      // 6. "before" with wholeTurns=true also matches across all 3 backends.
      await checkParity({
        direction: "before",
        cursor: { epoch: head.epoch, seq: beforeCursor },
        limit: 10,
        wholeTurns: true,
        targetVisibleMessages: 2,
        maxRawRows: 400,
        payloadMode: "mobile_digest",
      });
    } finally {
      await sqlite.close();
      rawDb.close();
    }
  });
});
