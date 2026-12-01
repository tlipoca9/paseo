import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";
import type { AsyncReadQuery, DaemonDatabase, ReadSql, WriteSql } from "../../database/index.js";
import { ACTIVE_TIMELINE_RING_CAPACITY, ActiveTimelineRingBuffer } from "./internal/ring-buffer.js";
import { SqliteTimelineBackend } from "./internal/sqlite-backend.js";
import { openTestTimelineDatabase } from "./testing.js";
import { AgentTimeline, type TimelineEntry, type TimelineScope } from "./index.js";

const TS = "2026-12-01T12:00:00.000Z";
const scope: TimelineScope = { agentId: "active-agent" };

function sourceRow(seq: number, item: AgentTimelineItem, turnId?: string): AgentTimelineRow {
  return {
    seq,
    timestamp: TS,
    item,
    ...(turnId !== undefined ? { turnId } : {}),
  };
}

function entry(item: AgentTimelineItem, fields: Omit<TimelineEntry, "item"> = {}): TimelineEntry {
  return { item, timestamp: TS, ...fields };
}

class ReadCountingDatabase implements DaemonDatabase {
  readCalls = 0;

  constructor(private readonly inner: DaemonDatabase) {}

  write<T>(fn: (sql: WriteSql) => T): T {
    return this.inner.write(fn);
  }

  read<T>(fn: (sql: ReadSql) => T): T {
    this.readCalls += 1;
    return this.inner.read(fn);
  }

  readAsync<T>(query: AsyncReadQuery): Promise<T[]> {
    this.readCalls += 1;
    return this.inner.readAsync<T>(query);
  }

  readBatchAsync<T extends readonly unknown[]>(queries: {
    readonly [K in keyof T]: AsyncReadQuery;
  }): Promise<{ [K in keyof T]: T[K][] }> {
    this.readCalls += 1;
    return this.inner.readBatchAsync<T>(queries);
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

describe("ActiveTimelineRingBuffer", () => {
  it("bounds resident frames strictly to 64 across 10,000 appends using FIFO eviction", () => {
    const ring = new ActiveTimelineRingBuffer();
    const meta = {
      epoch: "ep-1",
      minSeq: 1,
      retirementCount: 0,
      activeSegmentStartSeq: 0,
    };

    for (let seq = 1; seq <= 10_000; seq += 1) {
      ring.push(
        {
          seq,
          seqStart: seq,
          row: sourceRow(seq, { type: "user_message", text: `msg-${seq}` }),
        },
        meta,
      );
      expect(ring.size).toBeLessThanOrEqual(ACTIVE_TIMELINE_RING_CAPACITY);
    }

    expect(ring.size).toBe(64);
    expect(ring.oldestSeq).toBe(9_937);
    expect(ring.newestSeq).toBe(10_000);
    expect(ring.readAfter(9_996).map((frame) => frame.seq)).toEqual([9_997, 9_998, 9_999, 10_000]);

    ring.clear();
    expect(ring.size).toBe(0);
    expect(ring.oldestSeq).toBeNull();
    expect(ring.newestSeq).toBeNull();
    expect(ring.readAfter(0)).toEqual([]);
  });

  it("serves short after catch-up from memory and returns null when cursor predates lower bound or folds across boundary", () => {
    const ring = new ActiveTimelineRingBuffer();
    const meta = {
      epoch: "ep-1",
      minSeq: 1,
      retirementCount: 0,
      activeSegmentStartSeq: 0,
    };

    for (let seq = 1; seq <= 100; seq += 1) {
      ring.push(
        {
          seq,
          seqStart: seq,
          row: sourceRow(seq, { type: "user_message", text: `m-${seq}` }),
        },
        meta,
      );
    }

    // Cursor within ring window [37..100] hits memory directly
    const hit = ring.tryFetchAfter({
      direction: "after",
      cursor: { epoch: "ep-1", seq: 95 },
      limit: 20,
    });
    expect(hit).not.toBeNull();
    expect(hit?.rows.map((row) => row.seqStart)).toEqual([96, 97, 98, 99, 100]);
    expect(hit?.startSeq).toBe(96);
    expect(hit?.endSeq).toBe(100);
    expect(hit?.hasOlder).toBe(true);
    expect(hit?.hasNewer).toBe(false);

    // Caught-up cursor at head returns empty result from memory
    const caughtUp = ring.tryFetchAfter({
      direction: "after",
      cursor: { epoch: "ep-1", seq: 100 },
      limit: 20,
    });
    expect(caughtUp).not.toBeNull();
    expect(caughtUp?.rows).toEqual([]);
    expect(caughtUp?.startSeq).toBeNull();

    // Cursor older than ring lower bound (36 -> startSeq 37 is covered, 35 -> startSeq 36 misses)
    expect(
      ring.tryFetchAfter({
        direction: "after",
        cursor: { epoch: "ep-1", seq: 35 },
        limit: 20,
      }),
    ).toBeNull();

    // Frame folding onto an anchor evicted before oldestSeq causes a clean miss -> SQLite fallback
    ring.push(
      {
        seq: 101,
        seqStart: 10,
        row: sourceRow(101, {
          type: "tool_call",
          callId: "old-call",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "plain_text", label: "done" },
        }),
      },
      meta,
    );
    expect(
      ring.tryFetchAfter({
        direction: "after",
        cursor: { epoch: "ep-1", seq: 99 },
        limit: 20,
      }),
    ).toBeNull();
  });
});

describe("AgentTimeline ActiveTimelineRingBuffer integration", () => {
  it("bounds active agent memory to 64 frames, serves short catch-up without SQLite reads, falls back for old cursors, and holds 0 frames once released", async () => {
    const rawDb = openTestTimelineDatabase();
    const countingDb = new ReadCountingDatabase(rawDb);
    const backend = new SqliteTimelineBackend(countingDb);
    const timeline = new AgentTimeline(backend);

    await timeline.create(scope, { epoch: "e" });

    // Append 10,000 frames in batches
    const batchSize = 250;
    for (let batch = 0; batch < 40; batch += 1) {
      const entries: TimelineEntry[] = [];
      for (let i = 0; i < batchSize; i += 1) {
        const idx = batch * batchSize + i + 1;
        entries.push(entry({ type: "user_message", text: `frame-${idx}` }));
      }
      await timeline.append(scope, entries);
    }

    expect(timeline.activeFrameCount(scope)).toBe(64);
    expect(timeline.readRecentFrames(scope, 9_997).map((frame) => frame.seq)).toEqual([
      9_998, 9_999, 10_000,
    ]);

    // Short catch-up hits ActiveTimelineRingBuffer with ZERO database reads
    countingDb.readCalls = 0;
    const fastCatchUp = await timeline.fetch(scope, {
      direction: "after",
      cursor: { epoch: "e", seq: 9_990 },
      limit: 20,
    });
    expect(countingDb.readCalls).toBe(0);
    expect(fastCatchUp.rows).toHaveLength(10);
    expect(fastCatchUp.rows[0]!.seqStart).toBe(9_991);
    expect(fastCatchUp.rows[9]!.seqStart).toBe(10_000);
    expect(fastCatchUp).toEqual(
      backend.fetch(scope, {
        direction: "after",
        cursor: { epoch: "e", seq: 9_990 },
        limit: 20,
      }),
    );

    // Cursor predating ring lower bound automatically falls back to SQLite
    countingDb.readCalls = 0;
    const coldCatchUp = await timeline.fetch(scope, {
      direction: "after",
      cursor: { epoch: "e", seq: 9_900 },
      limit: 10,
    });
    expect(countingDb.readCalls).toBeGreaterThan(0);
    expect(coldCatchUp.rows).toHaveLength(10);
    expect(coldCatchUp.rows[0]!.seqStart).toBe(9_901);

    // Releasing active buffer (agent close/archive) drops resident frames to 0 while preserving disk history
    timeline.releaseActiveBuffer(scope.agentId);
    expect(timeline.activeFrameCount(scope)).toBe(0);

    // Historical reads on a closed/archived agent do NOT repopulate the active ring buffer
    const archivedTail = await timeline.fetch(scope, { direction: "tail", limit: 5 });
    expect(archivedTail.rows).toHaveLength(5);
    expect(timeline.activeFrameCount(scope)).toBe(0);

    await timeline.close();
    rawDb.close();
  });

  it("falls back cleanly to SQLite when a live update folds onto a tool_call evicted from the 64-frame ring", async () => {
    const rawDb = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(rawDb);
    const timeline = new AgentTimeline(backend);
    await timeline.create(scope, { epoch: "e" });

    // Tool call anchored at seq 1 (will be evicted once 70 more rows arrive)
    await timeline.append(scope, [
      entry(
        {
          type: "tool_call",
          callId: "long-tool",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "sleep 10" },
          metadata: { started: true },
        },
        { turnId: "t1" },
      ),
    ]);
    await timeline.append(
      scope,
      Array.from({ length: 70 }, (_, i) =>
        entry({ type: "user_message", text: `filler-${i}` }, { turnId: "t1" }),
      ),
    );
    // Late completion updates seqStart=1 at seq=72
    await timeline.append(scope, [
      entry(
        {
          type: "tool_call",
          callId: "long-tool",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "sleep 10", output: "done", exitCode: 0 },
        },
        { turnId: "t1" },
      ),
    ]);

    const after = await timeline.fetch(scope, {
      direction: "after",
      cursor: { epoch: "e", seq: 70 },
      limit: 10,
    });
    expect(after).toEqual(
      backend.fetch(scope, {
        direction: "after",
        cursor: { epoch: "e", seq: 70 },
        limit: 10,
      }),
    );
    expect(after.rows.find((row) => row.seqStart === 1)?.item).toMatchObject({
      type: "tool_call",
      callId: "long-tool",
      status: "completed",
      metadata: { started: true },
    });

    await timeline.close();
    rawDb.close();
  });
});
