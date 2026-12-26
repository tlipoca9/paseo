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
import { AgentTimeline } from "./internal/agent-timeline.js";
import type { TimelineEntry, TimelineScope } from "./internal/backend.js";
import { SqliteTimelineBackend, timelineSchema } from "./internal/sqlite-backend.js";
import {
  ACTIVE_ROW_FILTER,
  SHAPE_COLUMNS,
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
            detail: { type: "shell", command: "npm test", output: "pass\n".repeat(700), exitCode: 0 },
          },
          { turnId: "t1" },
        ),
        entry({ type: "assistant_message", text: "Stream part 1. " }, { turnId: "t1" }),
        entry({ type: "assistant_message", text: "Stream part 2." }, { turnId: "t1" }),
      ]);

      // Turn 2: to be retired via rewind so retirements & coalescing are exercised.
      await timeline.append(scope, [
        entry({ type: "user_message", text: "Turn 2 to rewind", messageId: "m2" }, { turnId: "t2" }),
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
          cursor: { epoch: currentHead.epoch, seq: 11, retirementCount: currentHead.retirementCount },
          payloadMode: "expanded",
        },
        {
          direction: "before",
          limit: 2,
          wholeTurns: true,
          cursor: { epoch: currentHead.epoch, seq: 11, retirementCount: currentHead.retirementCount },
          payloadMode: "full",
        },
        {
          direction: "after",
          limit: 4,
          cursor: { epoch: currentHead.epoch, seq: 1, retirementCount: currentHead.retirementCount },
          payloadMode: "expanded",
        },
        {
          direction: "after",
          limit: 20,
          cursor: { epoch: currentHead.epoch, seq: 1, retirementCount: currentHead.retirementCount },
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
