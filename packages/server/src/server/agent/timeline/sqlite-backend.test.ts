import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../agent-timeline-store-types.js";
import type { ProviderSubagentDescriptor } from "../provider-subagents/store.js";
import {
  DatabaseSchemaTooNewError,
  openDaemonDatabase,
  type AsyncReadQuery,
  type DaemonDatabase,
  type ReadSql,
  type SchemaModule,
  type WriteSql,
} from "../../database/index.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { MemoryTimelineBackend } from "./internal/memory-backend.js";
import { SqliteTimelineBackend, timelineSchema } from "./internal/sqlite-backend.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import { DeferredTimelineBackend, openTestTimelineDatabase } from "./testing.js";
import {
  AgentTimeline,
  TimelineClosedError,
  type TimelineEntry,
  type TimelineScope,
} from "./index.js";

const scope: TimelineScope = { agentId: "agent" };
const TIMESTAMP = "2026-11-25T10:00:00.000Z";

function entry(item: AgentTimelineItem, fields: Omit<TimelineEntry, "item"> = {}): TimelineEntry {
  return { item, timestamp: TIMESTAMP, ...fields };
}

function tool(callId: string, status: "running" | "completed", label = callId): AgentTimelineItem {
  return {
    type: "tool_call",
    callId,
    name: "shell",
    status,
    error: null,
    detail: { type: "plain_text", label },
  };
}

function descriptor(id: string, toolCallId: string | null): ProviderSubagentDescriptor {
  return {
    id,
    parentAgentId: "agent",
    parentSubagentId: null,
    provider: "claude",
    title: null,
    description: null,
    status: "running",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    toolCallId,
    cwd: null,
    subtitle: null,
  };
}

function seededRandom(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x1_0000_0000) * bound);
  };
}

/** Every row of every timeline table, to compare stored state before and after a failed write. */
function dumpTables(database: DaemonDatabase): Record<string, unknown[]> {
  return database.read((sql) => {
    const tables = sql
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'timeline_%' ORDER BY name",
      )
      .map((table) => table.name);
    return Object.fromEntries(tables.map((table) => [table, sql.all(`SELECT * FROM ${table}`)]));
  });
}

/** Counts the rows the backend's queries return, to prove a read touches a bounded slice. */
class CountingDatabase implements DaemonDatabase {
  rowsRead = 0;

  constructor(private readonly inner: DaemonDatabase) {}

  write<T>(fn: (sql: WriteSql) => T): T {
    return this.inner.write((sql) => fn({ ...this.counting(sql), run: sql.run, exec: sql.exec }));
  }

  read<T>(fn: (sql: ReadSql) => T): T {
    return this.inner.read((sql) => fn(this.counting(sql)));
  }

  async readAsync<T>(query: AsyncReadQuery): Promise<T[]> {
    const rows = await this.inner.readAsync<T>(query);
    this.rowsRead += rows.length;
    return rows;
  }

  async readBatchAsync<T extends readonly unknown[]>(queries: {
    readonly [K in keyof T]: AsyncReadQuery;
  }): Promise<{ [K in keyof T]: T[K][] }> {
    const batches = await this.inner.readBatchAsync<T>(queries);
    for (const rows of batches) this.rowsRead += rows.length;
    return batches;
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

  private counting(sql: ReadSql): ReadSql {
    return {
      get: (query, ...params) => {
        const row = sql.get(query, ...params);
        if (row !== undefined) this.rowsRead += 1;
        return row as never;
      },
      all: (query, ...params) => {
        const rows = sql.all(query, ...params);
        this.rowsRead += rows.length;
        return rows as never;
      },
      iterate: <T>(query: string, ...params: Parameters<ReadSql["get"]>[1][]) => {
        const rows = sql.iterate<T>(query, ...params);
        const count = () => (this.rowsRead += 1);
        return {
          *[Symbol.iterator]() {
            for (const row of rows) {
              count();
              yield row;
            }
          },
        };
      },
    };
  }
}

describe("SQLite timeline backend against the memory backend", () => {
  it("stores the same history and serves the same pages on seeded randomized timelines", () => {
    const random = seededRandom(0x5eed_0001);
    const memory = new MemoryTimelineBackend();
    const sqlite = new SqliteTimelineBackend(openTestTimelineDatabase());
    const backends = [memory, sqlite] as const;
    for (let scenario = 0; scenario < 40; scenario++) {
      const scenarioScope: TimelineScope = { agentId: `agent-${scenario}` };
      const seededScope: TimelineScope = { agentId: `seeded-${scenario}` };
      for (const backend of backends) backend.create(scenarioScope, { epoch: "e" });
      let turn = 0;
      for (let step = 0; step < 120; step++) {
        const roll = random(20);
        const identity = String(random(6));
        const text = `${scenario}-${step}`;
        if (roll === 0) {
          const prompts = memory.promptRows(scenarioScope);
          if (prompts.length > 0) {
            const retireFromSeq = prompts[random(prompts.length)].seqStart;
            const results = backends.map((backend) =>
              backend.retire(scenarioScope, { retireFromSeq, selectChildren: () => [] }),
            );
            expect(results[1]).toEqual(results[0]);
          }
          continue;
        }
        if (roll === 1) {
          const turnId = random(2) === 0 ? String(turn) : undefined;
          const metrics = [{ name: "tokens", value: step }] as never;
          const results = backends.map((backend) =>
            backend.stampTurnMetrics(
              scenarioScope,
              metrics,
              turnId === undefined ? {} : { turnId },
            ),
          );
          expect(results[1]).toEqual(results[0]);
          continue;
        }
        if (roll === 2) {
          const clientMessageId = `client-${random(step + 1)}`;
          const results = backends.map((backend) =>
            backend.attachProviderMessageId(scenarioScope, clientMessageId, `provider-${step}`),
          );
          expect(results[1]).toEqual(results[0]);
          continue;
        }
        if (random(8) === 0) turn += 1;
        const items: AgentTimelineItem[] = [
          { type: "user_message", text, messageId: `m-${step}`, clientMessageId: `client-${step}` },
          { type: "user_message", text, messageId: `m-${step}` },
          { type: "assistant_message", text },
          { type: "assistant_message", text, messageId: identity },
          { type: "reasoning", text },
          tool(identity, random(2) === 0 ? "running" : "completed", text),
          {
            type: "plugin",
            id: identity,
            pluginId: "test",
            kind: "state",
            version: 1,
            data: { text },
          },
        ];
        const next = entry(items[random(items.length)], { turnId: String(turn) });
        const retired = backends.map((backend) => backend.isRetired(scenarioScope, next));
        expect(retired[1]).toBe(retired[0]);
        const results = backends.map((backend) => backend.append(scenarioScope, [next]));
        expect(results[1]).toEqual(results[0]);
      }
      expectSameHistory(memory, sqlite, scenarioScope);
      // Seeding from projected rows, as an import does, keeps both in step too.
      const rows = memory.readRows(scenarioScope);
      for (const backend of backends) backend.create(seededScope, { rows, epoch: "e" });
      expectSameHistory(memory, sqlite, seededScope);
    }
  });
});

function expectSameHistory(
  memory: MemoryTimelineBackend,
  sqlite: SqliteTimelineBackend,
  target: TimelineScope = scope,
): void {
  expect(sqlite.head(target)).toEqual(memory.head(target));
  expect(sqlite.readRows(target)).toEqual(memory.readRows(target));
  expect(sqlite.retiredRows(target)).toEqual(memory.retiredRows(target));
  expect(sqlite.promptRows(target)).toEqual(memory.promptRows(target));
  expect(sqlite.lastItem(target)).toEqual(memory.lastItem(target));
  expect(sqlite.lastAssistantMessage(target)).toEqual(memory.lastAssistantMessage(target));
  const maxSeq = memory.head(target)!.seq;
  for (const direction of ["tail", "before", "after"] as const) {
    for (const wholeTurns of [false, true]) {
      for (const limit of [0, 1, 3, 10]) {
        for (const cursorSeq of [0, 1, Math.floor(maxSeq / 3), Math.floor(maxSeq / 2), maxSeq]) {
          const options: AgentTimelineFetchOptions = {
            direction,
            wholeTurns,
            limit,
            cursor: { epoch: "e", seq: cursorSeq },
          };
          expect({ options, page: sqlite.fetch(target, options) }).toEqual({
            options,
            page: memory.fetch(target, options),
          });
        }
      }
    }
  }
}

describe("SQLite timeline durability", () => {
  it("keeps rows, turns, metrics, provider ids, rewinds, and children across a restart", async () => {
    const file = nextTestDatabasePath();
    let database = openTestTimelineDatabase(file);
    let timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    await timeline.create(scope, { epoch: "e" });
    await timeline.ingest(
      scope,
      entry(
        { type: "user_message", text: "first", messageId: "m1", clientMessageId: "c1" },
        { turnId: "t1" },
      ),
    );
    await timeline.attachProviderMessageId(scope, "c1", "p1");
    await timeline.append(scope, [
      entry({ type: "assistant_message", text: "Hel" }, { turnId: "t1" }),
      entry({ type: "assistant_message", text: "lo" }, { turnId: "t1" }),
      entry(tool("spawn", "running"), { turnId: "t1" }),
    ]);
    await timeline.stampTurnMetrics(scope, [{ name: "tokens", value: 3 }] as never, {
      turnId: "t1",
    });
    await timeline.append(scope, [
      entry({ type: "user_message", text: "second", messageId: "m2" }, { turnId: "t2" }),
      entry({ type: "assistant_message", text: "Done" }, { turnId: "t2" }),
    ]);
    const child: TimelineScope = { agentId: "agent", subagentId: "child" };
    await timeline.recordChild(child, () => descriptor("child", "spawn"));
    await timeline.recordChildEntries(child, [entry({ type: "assistant_message", text: "kid" })]);
    const intent = await timeline.beginRewind(scope, "m1");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    const rowsBefore = await timeline.readRows(scope);
    const headBefore = await timeline.describe(scope);
    await timeline.close();
    database.close();

    database = openTestTimelineDatabase(file);
    timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    expect(await timeline.describe(scope)).toEqual(headBefore);
    expect(headBefore?.rewind).toMatchObject({ id: intent.id, cut: { kind: "at_target" } });
    const rowsAfter = await timeline.readRows(scope);
    expect(rowsAfter).toEqual(rowsBefore);
    expect(rowsAfter.map((row) => row.turnId)).toEqual(["t1", "t1", "t1", "t2", "t2"]);
    expect(rowsAfter[0].providerMessageId).toBe("p1");
    expect(rowsAfter[1]).toMatchObject({
      item: { text: "Hello" },
      turnMetrics: [{ name: "tokens", value: 3 }],
    });
    // Turn ids survive, so a whole-turns tail still stops at the last turn (#10030).
    const lastTurn = await timeline.fetch(scope, { direction: "tail", limit: 1, wholeTurns: true });
    expect(lastTurn.rows.map((row) => row.turnId)).toEqual(["t2", "t2"]);
    expect(await timeline.listChildren("agent")).toEqual([
      { subagentId: "child", descriptor: descriptor("child", "spawn"), retired: false },
    ]);
    expect((await timeline.readRows(child)).map((row) => row.item)).toEqual([
      { type: "assistant_message", text: "kid" },
    ]);

    // The rewind opened before the restart completes after it.
    const completion = await timeline.completeRewind(scope, intent.id);
    expect(completion).toMatchObject({ kind: "retired", retiredChildIds: ["child"] });
    await timeline.close();
    database.close();

    database = openTestTimelineDatabase(file);
    const backend = new SqliteTimelineBackend(database);
    timeline = new AgentTimeline(backend);
    expect(await timeline.readRows(scope)).toEqual([]);
    expect(backend.retiredRows(scope)).toEqual(rowsBefore);
    expect(await timeline.describe(scope)).toMatchObject({ retirementCount: 1, rewind: null });
    expect(await timeline.listChildren("agent")).toMatchObject([
      { subagentId: "child", retired: true },
    ]);
    // Late output of a retired tool call is still dropped.
    expect(await timeline.ingest(scope, entry(tool("spawn", "completed")))).toEqual({
      kind: "dropped",
    });
    const tail = await timeline.fetch(scope, { direction: "tail" });
    expect(tail.retirements).toEqual([{ seq: 7, retireFromSeq: 1 }]);
    await timeline.close();
    database.close();
  });

  it("finishes queued writes on close, then refuses new ones", async () => {
    const file = nextTestDatabasePath();
    let database = openTestTimelineDatabase(file);
    const timeline = new AgentTimeline(
      new DeferredTimelineBackend(new SqliteTimelineBackend(database)),
    );
    await timeline.create(scope, { epoch: "e" });
    const writes = ["a", "b", "c"].map((text) =>
      timeline.append(scope, [entry({ type: "user_message", text })]),
    );
    await timeline.close();
    await expect(
      timeline.append(scope, [entry({ type: "user_message", text: "late" })]),
    ).rejects.toBeInstanceOf(TimelineClosedError);
    // Nothing is left to wait for, so code that orders itself behind the timeline still runs.
    await expect(timeline.settled(scope)).resolves.toBeUndefined();
    await Promise.all(writes);
    database.close();

    database = openTestTimelineDatabase(file);
    const rows = new SqliteTimelineBackend(database).readRows(scope);
    expect(rows.map((row) => row.item)).toMatchObject([
      { text: "a" },
      { text: "b" },
      { text: "c" },
    ]);
    database.close();
  });
});

describe("SQLite timeline write failures", () => {
  function failOn(database: DaemonDatabase, table: string): void {
    database.write((sql) =>
      sql.exec(
        `CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} ` +
          "BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      ),
    );
  }

  it("leaves no part of a failed append", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    backend.append(scope, [entry({ type: "user_message", text: "kept" })]);
    const before = dumpTables(database);
    failOn(database, "timeline_text");
    // The prompt is written before the reply's text fails.
    expect(() =>
      backend.append(scope, [
        entry({ type: "user_message", text: "lost" }),
        entry({ type: "assistant_message", text: "lost" }),
      ]),
    ).toThrow(/disk full/);
    expect(dumpTables(database)).toEqual(before);
    expect(backend.head(scope)).toMatchObject({ seq: 1, size: 1 });
    database.close();
  });

  it("leaves no part of a failed retirement", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    backend.append(scope, [
      entry({ type: "user_message", text: "one", messageId: "m1" }, { turnId: "t1" }),
      entry(tool("call", "running"), { turnId: "t1" }),
    ]);
    backend.setChild({ agentId: "agent", subagentId: "child" }, descriptor("child", "call"));
    backend.setRewind(scope, { id: "r", messageId: "m1", targetSeq: 1 });
    const before = dumpTables(database);
    failOn(database, "timeline_retirements");
    // Rows, keys, ranges, and the child are written before the retirement fails.
    expect(() =>
      backend.retire(scope, { retireFromSeq: 1, selectChildren: () => ["child"] }),
    ).toThrow(/disk full/);
    expect(dumpTables(database)).toEqual(before);
    expect(backend.isRetired(scope, entry(tool("call", "completed")))).toBe(false);
    database.close();
  });
});

describe("SQLite timeline reads", () => {
  function longHistory(): { database: CountingDatabase; backend: SqliteTimelineBackend } {
    const database = new CountingDatabase(openTestTimelineDatabase());
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    for (let batch = 0; batch < 50; batch++) {
      const entries: TimelineEntry[] = [];
      for (let index = 0; index < 10; index++) {
        const turnId = `t${batch * 10 + index}`;
        entries.push(
          entry({ type: "user_message", text: turnId, messageId: turnId }, { turnId }),
          entry(tool(`${turnId}-call`, "completed"), { turnId }),
          entry({ type: "assistant_message", text: "a" }, { turnId }),
          entry({ type: "assistant_message", text: "b" }, { turnId }),
        );
      }
      backend.append(scope, entries);
    }
    return { database, backend };
  }

  it("reads a bounded slice of a long history for a page", () => {
    const { database, backend } = longHistory();
    expect(backend.head(scope)).toMatchObject({ seq: 2000, size: 1500 });
    const pages: AgentTimelineFetchOptions[] = [
      { direction: "tail", limit: 20 },
      { direction: "tail", limit: 20, wholeTurns: true },
      { direction: "before", limit: 20, cursor: { epoch: "e", seq: 1000 } },
      { direction: "before", limit: 20, cursor: { epoch: "e", seq: 1000 }, wholeTurns: true },
      { direction: "after", limit: 20, cursor: { epoch: "e", seq: 1000 } },
    ];
    for (const options of pages) {
      database.rowsRead = 0;
      expect(backend.fetch(scope, options).rows.length).toBeGreaterThanOrEqual(20);
      expect(database.rowsRead, JSON.stringify(options)).toBeLessThan(150);
    }
    // The chat outline lists every prompt; it reads none of the 1,000 other rows.
    database.rowsRead = 0;
    expect(backend.promptRows(scope)).toHaveLength(500);
    expect(database.rowsRead).toBeLessThanOrEqual(501);
    for (const read of [
      () => backend.head(scope),
      () => backend.lastItem(scope),
      () => backend.lastAssistantMessage(scope),
      () => backend.isRetired(scope, entry(tool("t3-call", "completed"))),
      () => backend.findSubmittedPrompt(scope, "absent"),
      () => backend.stampTurnMetrics(scope, [], { turnId: "t499" }),
    ]) {
      database.rowsRead = 0;
      read();
      expect(database.rowsRead).toBeLessThan(20);
    }
    database.close();
  });

  it("writes a streamed chunk without rewriting the message's earlier text", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    const storedRowSize = () =>
      database.read(
        (sql) => sql.get<{ size: number }>("SELECT length(row) AS size FROM timeline_rows")!.size,
      );
    for (let chunk = 0; chunk < 100; chunk++) {
      backend.append(scope, [entry({ type: "assistant_message", text: "x".repeat(1000) })]);
    }
    // The row holds only its metadata; the 100,000 characters of text are chunks beside it.
    expect(storedRowSize()).toBeLessThan(300);
    expect(backend.lastAssistantMessage(scope)).toHaveLength(100_000);
    database.close();
  });

  it("reads back streamed text exactly, including a NUL and a pair split across chunks", () => {
    const file = nextTestDatabasePath();
    const chunks = ["before\0after ", "\ud83d", "\ude00 end"];
    const writer = openTestTimelineDatabase(file);
    const written = new SqliteTimelineBackend(writer);
    written.create(scope, { epoch: "e" });
    for (const text of chunks) {
      written.append(scope, [entry({ type: "assistant_message", text })]);
    }
    writer.close();

    const reopened = new SqliteTimelineBackend(openTestTimelineDatabase(file));
    expect(reopened.readRows(scope).map((row) => row.item)).toEqual([
      { type: "assistant_message", text: chunks.join("") },
    ]);
  });

  it("reads the chat outline's prompts and cursor without a tool's interleaved rows", async () => {
    const database = new CountingDatabase(openTestTimelineDatabase());
    const timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    await timeline.create(scope, { epoch: "e" });
    // The tool row spans everything between its start and its update, so a one-row tail page
    // covers all 200 tool rows in between.
    const entries: TimelineEntry[] = [
      entry({ type: "user_message", text: "run it", messageId: "p1" }),
      entry(tool("long", "running")),
    ];
    for (let index = 0; index < 200; index++) entries.push(entry(tool(`t${index}`, "completed")));
    entries.push(entry(tool("long", "completed")));
    await timeline.append(scope, entries);

    database.rowsRead = 0;
    const outline = await timeline.readPrompts(scope);
    expect(outline.head).toMatchObject({ epoch: "e", retirementCount: 0 });
    expect(outline.rows.map((row) => row.item)).toEqual([entries[0]!.item]);
    expect(database.rowsRead).toBeLessThan(5);
    await timeline.close();
    database.close();
  });
});

describe("SQLite timeline v3 cold/hot blob storage", () => {
  function externalizedRowBytes(database: DaemonDatabase): Array<{
    seq_start: number;
    row_bytes: number;
    total_text_bytes: number;
    payload_blob_hash: string | null;
    inline_payload: string | null;
  }> {
    return database.read((sql) =>
      sql.all(
        "SELECT seq_start, length(CAST(row AS BLOB)) AS row_bytes, " +
          "length(CAST(row AS BLOB)) + length(CAST(COALESCE(timestamp, '') AS BLOB)) + " +
          "length(CAST(COALESCE(summary, '') AS BLOB)) + " +
          "length(CAST(COALESCE(payload_blob_hash, '') AS BLOB)) + " +
          "length(CAST(COALESCE(inline_payload, '') AS BLOB)) + " +
          "length(CAST(COALESCE(identity, '') AS BLOB)) + " +
          "length(CAST(COALESCE(turn_id, '') AS BLOB)) + " +
          "length(CAST(item_type AS BLOB)) AS total_text_bytes, " +
          "payload_blob_hash, inline_payload " +
          "FROM timeline_rows ORDER BY seq_start",
      ),
    );
  }

  it("externalizes payloads > 2048 B with < 300 B skeleton rows, deduplicates by SHA-256, and keeps <= 2048 B inline", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });

    const repeatedOutput = "PASS packages/server/src/server/agent/timeline.test.ts\n".repeat(120);
    const largeToolDetail = {
      type: "shell" as const,
      command: "npx vitest run",
      output: repeatedOutput,
      exitCode: 0,
    };
    const largePromptText = `Prompt body\0\ud83d\ude00 ${"context line\n".repeat(300)}`;
    const largeHandoff = `<handoff>\0${"handoff detail\n".repeat(300)}</handoff>`;

    backend.append(scope, [
      entry({ type: "user_message", text: "short prompt", messageId: "u-short" }, { turnId: "t1" }),
      entry(
        {
          type: "tool_call",
          callId: "call-1",
          name: "shell",
          status: "completed",
          error: null,
          detail: largeToolDetail,
        },
        { turnId: "t1" },
      ),
      entry(
        {
          type: "tool_call",
          callId: "call-2",
          name: "shell",
          status: "completed",
          error: null,
          detail: largeToolDetail,
        },
        { turnId: "t1" },
      ),
      entry(
        {
          type: "user_message",
          text: largePromptText,
          messageId: "u-big",
          clientMessageId: "c-big",
        },
        { turnId: "t2", providerPromptText: largeHandoff },
      ),
    ]);

    const rows = externalizedRowBytes(database);
    expect(rows).toHaveLength(4);

    // Row 1 (short prompt <= 2048 B): stays inline, no blob
    expect(rows[0]!.payload_blob_hash).toBeNull();
    expect(rows[0]!.inline_payload).not.toBeNull();

    // Rows 2, 3, 4 (> 2048 B): externalized, inline_payload NULL, strictly < 300 B in timeline_rows
    for (const row of rows.slice(1)) {
      expect(row.payload_blob_hash).not.toBeNull();
      expect(row.inline_payload).toBeNull();
      expect(row.row_bytes).toBeLessThan(150);
      expect(row.total_text_bytes).toBeLessThan(300);
    }

    // Identical tool payloads deduplicated to the exact same SHA-256 hash
    expect(rows[1]!.payload_blob_hash).toBe(rows[2]!.payload_blob_hash);
    const blobCount = database.read(
      (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM timeline_blobs")!.count,
    );
    expect(blobCount).toBe(2);

    // Full read round-trips every field including providerPromptText and NUL/surrogates
    const readBack = backend.readRows(scope);
    expect(readBack[1]!.item).toMatchObject({ callId: "call-1", detail: largeToolDetail });
    expect(readBack[2]!.item).toMatchObject({ callId: "call-2", detail: largeToolDetail });
    expect(readBack[3]!.item).toMatchObject({ type: "user_message", text: largePromptText });
    expect(readBack[3]!.providerPromptText).toBe(largeHandoff);
    database.close();
  });

  it("compacts streamed text chunks exceeding 2 KB into timeline_blobs while preserving NUL and split surrogates", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });

    const chunks = [
      "prefix\0",
      "\ud83d",
      "\ude00 ",
      ...Array.from({ length: 10 }, (_, i) => `chunk-${i} ${"x".repeat(400)}\n`),
    ];
    for (const chunk of chunks) {
      backend.append(scope, [entry({ type: "assistant_message", text: chunk }, { turnId: "t1" })]);
    }
    // Appending a non-continuing row seals the completed streamed message into timeline_blobs
    backend.append(scope, [entry({ type: "user_message", text: "next" }, { turnId: "t2" })]);

    const remainingTextChunks = database.read(
      (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM timeline_text")!.count,
    );
    expect(remainingTextChunks).toBe(0);

    const rows = externalizedRowBytes(database);
    expect(rows[0]!.payload_blob_hash).not.toBeNull();
    expect(rows[0]!.total_text_bytes).toBeLessThan(300);

    const readBack = backend.readRows(scope);
    expect(readBack[0]!.item).toEqual({
      type: "assistant_message",
      text: chunks.join(""),
    });
    database.close();
  });

  it("protects retired and shared blobs during gcOrphanBlobs and cleans up blobs from deleted root and child scopes", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    const otherScope: TimelineScope = { agentId: "survivor" };
    const childScope: TimelineScope = { agentId: "agent", subagentId: "child-1" };

    backend.create(scope, { epoch: "e1" });
    backend.create(otherScope, { epoch: "e2" });
    backend.create(childScope, { epoch: "ec" });

    const sharedOutput = "shared output line\n".repeat(250);
    const uniqueRootOutput = "unique root output\n".repeat(250);
    const uniqueChildOutput = "unique child output\n".repeat(250);
    const retiredOutput = "retired turn output\n".repeat(250);

    backend.append(scope, [
      entry({ type: "user_message", text: "turn 1", messageId: "m1" }, { turnId: "t1" }),
      entry(
        {
          type: "tool_call",
          callId: "c-shared",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "shared", output: sharedOutput, exitCode: 0 },
        },
        { turnId: "t1" },
      ),
      entry(
        {
          type: "tool_call",
          callId: "c-unique",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "unique", output: uniqueRootOutput, exitCode: 0 },
        },
        { turnId: "t1" },
      ),
      entry({ type: "user_message", text: "turn 2", messageId: "m2" }, { turnId: "t2" }),
      entry(
        {
          type: "tool_call",
          callId: "c-retire",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "retire", output: retiredOutput, exitCode: 0 },
        },
        { turnId: "t2" },
      ),
    ]);
    backend.append(otherScope, [
      entry(
        {
          type: "tool_call",
          callId: "c-other",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "shared", output: sharedOutput, exitCode: 0 },
        },
        { turnId: "o1" },
      ),
    ]);
    backend.append(childScope, [
      entry(
        {
          type: "tool_call",
          callId: "c-child",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "child", output: uniqueChildOutput, exitCode: 0 },
        },
        { turnId: "ch1" },
      ),
    ]);

    const blobCount = () =>
      database.read(
        (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM timeline_blobs")!.count,
      );
    expect(blobCount()).toBe(4);

    // Retiring turn 2 keeps its blob referenced in timeline_rows; GC must not delete it.
    backend.retire(scope, { retireFromSeq: 4, selectChildren: () => [] });
    expect(backend.gcOrphanBlobs({ limit: 100 })).toEqual({ deleted: 0 });
    expect(blobCount()).toBe(4);
    expect(backend.retiredRows(scope)[1]!.item).toMatchObject({
      callId: "c-retire",
      detail: { output: retiredOutput },
    });

    // Deleting root cascades to child scope; GC deletes uniqueRoot, retired, and uniqueChild blobs,
    // while keeping sharedOutput referenced by survivor.
    backend.delete(scope);
    expect(backend.gcOrphanBlobs({ limit: 100 })).toEqual({ deleted: 3 });
    expect(blobCount()).toBe(1);
    expect(backend.readRows(otherScope)[0]!.item).toMatchObject({
      callId: "c-other",
      detail: { output: sharedOutput },
    });
    database.close();
  });

  it("refuses downgrade from schema v3 to v2 reader", () => {
    const file = nextTestDatabasePath();
    const dbV3 = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    dbV3.close();

    const v2Schema: SchemaModule = {
      name: "timeline",
      migrations: timelineSchema.migrations.slice(0, 2),
    };
    expect(() =>
      openDaemonDatabase({ path: file, modules: [v2Schema], logger: createTestLogger() }),
    ).toThrow(DatabaseSchemaTooNewError);
  });

  it("supports skeleton and expanded fetch modes with zero blob reads for collapsed tools and batch hydration via hydrateRows/hydrateRowsAsync", async () => {
    const rawDb = openTestTimelineDatabase();
    const database = new CountingDatabase(rawDb);
    const backend = new SqliteTimelineBackend(database);
    const timeline = new AgentTimeline(backend);
    await timeline.create(scope, { epoch: "e" });

    const bigPrompt = `User question ${"detail ".repeat(400)}`;
    const bigToolOutput1 = "stdout line 1\n".repeat(300);
    const bigToolOutput2 = "stdout line 2\n".repeat(300);
    const bigReply = `Assistant answer ${"markdown ".repeat(400)}`;

    await timeline.append(scope, [
      entry({ type: "user_message", text: bigPrompt, messageId: "m1" }, { turnId: "t1" }),
      entry(
        {
          type: "tool_call",
          callId: "c-short",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "echo hi", output: "hi", exitCode: 0 },
        },
        { turnId: "t1" },
      ),
      entry(
        {
          type: "tool_call",
          callId: "c-big-1",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "npm test", output: bigToolOutput1, exitCode: 0 },
        },
        { turnId: "t1" },
      ),
      entry(
        {
          type: "tool_call",
          callId: "c-big-2",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "git diff", output: bigToolOutput2, exitCode: 0 },
        },
        { turnId: "t1" },
      ),
      entry({ type: "assistant_message", text: bigReply }, { turnId: "t1" }),
    ]);

    // Default fetch ("full") has no deferredPayloads and returns complete content
    const fullPage = backend.fetch(scope, { direction: "tail", limit: 20 });
    expect(fullPage.deferredPayloads).toBeUndefined();
    expect(fullPage.rows).toHaveLength(5);

    // Skeleton mode reads 0 blobs
    database.rowsRead = 0;
    const skeletonPage = backend.fetch(scope, {
      direction: "tail",
      limit: 20,
      payloadMode: "skeleton",
    });
    const skeletonReads = database.rowsRead;
    expect(skeletonPage.rows).toHaveLength(5);
    expect(skeletonPage.deferredPayloads?.map((d) => d.seqStart)).toEqual([1, 2, 3, 4, 5]);
    expect(skeletonPage.rows[2]!.item).toMatchObject({
      type: "tool_call",
      callId: "c-big-1",
      detail: { type: "shell" },
    });
    expect(
      "output" in (skeletonPage.rows[2]!.item as { detail: Record<string, unknown> }).detail,
    ).toBe(false);

    // Expanded mode hydrates messages + inline short tool + explicitly requested seqStart 3,
    // leaving only collapsed externalized tool seqStart 4 deferred.
    database.rowsRead = 0;
    const expandedPage = backend.fetch(scope, {
      direction: "tail",
      limit: 20,
      payloadMode: "expanded",
      expandedSeqStarts: [3],
    });
    expect(expandedPage.deferredPayloads?.map((d) => d.seqStart)).toEqual([4]);
    expect(expandedPage.rows[0]!.item).toEqual({
      type: "user_message",
      text: bigPrompt,
      messageId: "m1",
    });
    expect(expandedPage.rows[1]!.item).toMatchObject({
      callId: "c-short",
      detail: { output: "hi" },
    });
    expect(expandedPage.rows[2]!.item).toMatchObject({
      callId: "c-big-1",
      detail: { output: bigToolOutput1 },
    });
    expect(expandedPage.rows[4]!.item).toEqual({
      type: "assistant_message",
      text: bigReply,
    });
    // Skeleton read strictly fewer rows than expanded because expanded hydrated 3 blobs
    expect(skeletonReads).toBeLessThan(database.rowsRead);

    // Batch hydrate on demand (sync + async off-thread + via AgentTimeline)
    const hydratedSync = backend.hydrateRows(scope, [4, 3, 999]);
    expect(hydratedSync).toEqual([fullPage.rows[2], fullPage.rows[3]]);

    const hydratedAsync = await backend.hydrateRowsAsync(scope, [4, 3, 999]);
    expect(hydratedAsync).toEqual(hydratedSync);

    const hydratedViaTimeline = await timeline.hydrateRows(scope, [4]);
    expect(hydratedViaTimeline).toEqual([fullPage.rows[3]]);

    // Off-thread fetchAsync matches synchronous fetch across directions and modes
    for (const options of [
      { direction: "tail", limit: 20 } as AgentTimelineFetchOptions,
      { direction: "tail", limit: 2, wholeTurns: true } as AgentTimelineFetchOptions,
      {
        direction: "tail",
        limit: 20,
        payloadMode: "expanded",
        expandedSeqStarts: [3],
      } as AgentTimelineFetchOptions,
      { direction: "tail", limit: 20, payloadMode: "skeleton" } as AgentTimelineFetchOptions,
      {
        direction: "before",
        limit: 2,
        cursor: { epoch: "e", seq: 4 },
      } as AgentTimelineFetchOptions,
      { direction: "after", limit: 3, cursor: { epoch: "e", seq: 1 } } as AgentTimelineFetchOptions,
    ]) {
      expect(await backend.fetchAsync(scope, options)).toEqual(backend.fetch(scope, options));
    }

    await timeline.close();
    rawDb.close();
  });
});
