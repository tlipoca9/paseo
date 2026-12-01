import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import {
  openDaemonDatabase,
  type DaemonDatabase,
  type SchemaModule,
} from "../../database/index.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import { SqliteTimelineBackend, timelineSchema } from "./internal/sqlite-backend.js";
import type { TimelineScope } from "./internal/backend.js";

const TS = "2026-11-25T10:00:00.000Z";
const MIB = 1024 * 1024;

function makeLegacyProjectedRow(
  seq: number,
  item: AgentTimelineItem,
  extra: Partial<ProjectedTimelineRow> = {},
): ProjectedTimelineRow {
  return {
    seq,
    seqStart: seq,
    seqEnd: seq,
    timestamp: TS,
    item,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
    ...extra,
  };
}

function loadNodeSqlite(): typeof import("node:sqlite") {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("node:sqlite unavailable");
  return sqlite;
}

/**
 * Builds a raw legacy v2 database with `auto_vacuum = NONE` (matching pre-v3 `paseo.db` files on
 * disk), inserting legacy inline `timeline_rows` JSON and `timeline_text` chunks directly.
 */
function createLegacyV2Database(
  file: string,
  populate: (conn: import("node:sqlite").DatabaseSync) => void,
): void {
  const v2Schema: SchemaModule = {
    name: "timeline",
    migrations: timelineSchema.migrations.slice(0, 2),
  };
  // Create with NONE auto_vacuum first to match real legacy databases.
  const sqlite = loadNodeSqlite();
  const raw = new sqlite.DatabaseSync(file);
  raw.exec("PRAGMA auto_vacuum = NONE; PRAGMA journal_mode = WAL;");
  raw.close();

  const db = openDaemonDatabase({
    path: file,
    modules: [v2Schema],
    logger: createTestLogger(),
  });
  db.close();

  const writer = new sqlite.DatabaseSync(file);
  writer.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;");
  try {
    populate(writer);
    writer.exec("COMMIT;");
  } catch (error) {
    if (writer.isTransaction) writer.exec("ROLLBACK;");
    throw error;
  } finally {
    writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    writer.close();
  }
}

function insertLegacyScope(
  conn: import("node:sqlite").DatabaseSync,
  input: {
    agentId: string;
    subagentId?: string | null;
    epoch: string;
    nextSeq: number;
    minSeq: number;
    activeCount: number;
    activeMaxSeqEnd: number;
    retirementCount?: number;
    activeSegmentStartSeq?: number;
  },
): number {
  const row = conn
    .prepare(
      "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
        "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .get(
      input.agentId,
      input.subagentId ?? null,
      input.epoch,
      input.nextSeq,
      input.minSeq,
      input.activeCount,
      input.activeMaxSeqEnd,
      input.retirementCount ?? 0,
      input.activeSegmentStartSeq ?? 0,
    ) as { id: number };
  return row.id;
}

function generateRealisticFileContent(seed: number, lines: number): string {
  const parts: string[] = [
    `// Module ${seed}: timeline storage benchmark fixture`,
    `import type { DaemonDatabase, ReadSql, WriteSql } from "./daemon-database.js";`,
    `export interface ScopeSnapshot_${seed} { scopeId: number; epoch: string; nextSeq: number; }`,
  ];
  for (let i = 0; i < lines; i += 1) {
    parts.push(
      `export function processTimelineBatch_${seed}_${i}(scopeId: number, seq: number): string {`,
      `  const key = \`scope:\${scopeId}:seq:\${seq}:item:${(seed + i) % 17}\`;`,
      `  if (seq <= 0) return "empty:" + key;`,
      `  return JSON.stringify({ ok: true, key, count: ${(seed * 31 + i) % 997}, status: "completed" });`,
      `}`,
    );
  }
  return parts.join("\n");
}

function generateRealisticDiff(seed: number, hunks: number): string {
  const parts: string[] = [
    `diff --git a/packages/server/src/module-${seed}.ts b/packages/server/src/module-${seed}.ts`,
    `index 1234567..89abcdef 100644`,
    `--- a/packages/server/src/module-${seed}.ts`,
    `+++ b/packages/server/src/module-${seed}.ts`,
  ];
  for (let h = 0; h < hunks; h += 1) {
    const startLine = h * 40 + 10;
    parts.push(
      `@@ -${startLine},6 +${startLine},8 @@ export function handleRequest_${seed}_${h}(ctx: RequestContext) {`,
      `   const scope = resolveTimelineScope(ctx.agentId, ctx.subagentId);`,
      `-  const rows = sql.all("SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ?", scope.id);`,
      `+  const rows = decodeRowBatch(sql, blobStore, scope.id, records, { mode: ctx.payloadMode });`,
      `+  if (rows.deferredPayloads.length > 0) recordDeferredMetrics(scope.id, rows.deferredPayloads.length);`,
      `   return finalizeTimelinePage(scope, rows, ctx.cursor, ${seed + h});`,
      ` }`,
    );
  }
  return parts.join("\n");
}

function buildBenchmarkLongScopeRow(
  seq: number,
  fileContents: readonly string[],
  diffContents: readonly string[],
): ProjectedTimelineRow {
  const turnId = `t-${Math.floor((seq - 1) / 5)}`;
  const mod = seq % 5;
  if (mod === 1) {
    const text =
      seq <= 50
        ? `Prompt ${seq}\n${fileContents[seq % fileContents.length]}`
        : `Inspect module ${seq} and verify timeline performance.`;
    return makeLegacyProjectedRow(
      seq,
      { type: "user_message", text, messageId: `m-${seq}` },
      { turnId, provider: "claude" },
    );
  }
  if (mod === 2) {
    return makeLegacyProjectedRow(
      seq,
      {
        type: "tool_call",
        callId: `call-read-${seq}`,
        name: "read",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: `/repo/packages/server/src/file-${seq % 40}.ts`,
          content: fileContents[seq % fileContents.length]!,
        },
      },
      { turnId, provider: "claude" },
    );
  }
  if (mod === 3) {
    return makeLegacyProjectedRow(
      seq,
      {
        type: "tool_call",
        callId: `call-edit-${seq}`,
        name: "edit",
        status: "completed",
        error: null,
        detail: {
          type: "edit",
          filePath: `/repo/packages/server/src/file-${seq % 40}.ts`,
          unifiedDiff: diffContents[seq % diffContents.length]!,
        },
      },
      { turnId, provider: "claude" },
    );
  }
  if (mod === 4) {
    return makeLegacyProjectedRow(
      seq,
      { type: "reasoning", text: `Checking invariants for step ${seq}.` },
      { turnId, provider: "claude" },
    );
  }
  const replyText =
    seq % 25 === 0
      ? `Summary for turn ${turnId}:\n${diffContents[seq % diffContents.length]!.slice(0, 3500)}`
      : `Completed turn ${turnId} cleanly with all checks passing.`;
  return makeLegacyProjectedRow(
    seq,
    { type: "assistant_message", text: replyText },
    { turnId, provider: "claude" },
  );
}

function buildBenchmarkHistScopeRow(
  scopeIndex: number,
  seq: number,
  hugeHandoffPrompt: string,
  fileContents: readonly string[],
  diffContents: readonly string[],
): ProjectedTimelineRow {
  const turnId = `ht-${seq}`;
  if (seq === 1) {
    return makeLegacyProjectedRow(
      seq,
      { type: "user_message", text: hugeHandoffPrompt, messageId: `hm-${scopeIndex}-${seq}` },
      { turnId, provider: "codex" },
    );
  }
  if (seq % 2 === 0) {
    return makeLegacyProjectedRow(
      seq,
      {
        type: "tool_call",
        callId: `hc-${scopeIndex}-${seq}`,
        name: "shell",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: `git diff -- packages/server/src/mod-${(scopeIndex + seq) % 40}.ts`,
          output: `${diffContents[(scopeIndex + seq) % diffContents.length]}\n# run=${scopeIndex}-${seq}\n`,
          exitCode: 0,
        },
      },
      { turnId, provider: "codex" },
    );
  }
  return makeLegacyProjectedRow(
    seq,
    {
      type: "tool_call",
      callId: `hr-${scopeIndex}-${seq}`,
      name: "read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: `/repo/packages/server/src/file-${(scopeIndex + seq) % 40}.ts`,
        content: fileContents[(scopeIndex + seq) % fileContents.length]!,
      },
    },
    { turnId, provider: "codex" },
  );
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index]!;
}

describe("SQLite timeline legacy v1/v2 migration and SLO verification", () => {
  it("reads legacy v2 inline rows in dual mode before migration and migrates idempotently across restarts without losing data", async () => {
    const file = nextTestDatabasePath();
    const rootScope: TimelineScope = { agentId: "legacy-agent" };
    const childScope: TimelineScope = { agentId: "legacy-agent", subagentId: "child-1" };

    const hugeLegacyPrompt = `Legacy 536KB prompt\0\ud83d\ude00\n${generateRealisticFileContent(1, 2200)}`;
    const repeatedToolDetail = {
      type: "edit" as const,
      filePath: "/repo/packages/server/src/sqlite-backend.ts",
      unifiedDiff: generateRealisticDiff(7, 40),
    };
    const streamedChunks = [
      "Stream start\0",
      "\ud83d",
      "\ude00 ",
      ...Array.from({ length: 8 }, (_, i) => `Paragraph ${i}: ${generateRealisticDiff(i, 4)}\n`),
    ];
    const expectedRootRows: ProjectedTimelineRow[] = [
      makeLegacyProjectedRow(
        1,
        {
          type: "user_message",
          text: hugeLegacyPrompt,
          messageId: "m1",
          clientMessageId: "c1",
        },
        {
          turnId: "t1",
          provider: "claude",
          providerPromptText: `<handoff>\n${generateRealisticDiff(2, 20)}\n</handoff>`,
        },
      ),
      makeLegacyProjectedRow(
        2,
        {
          type: "tool_call",
          callId: "call-a",
          name: "edit",
          status: "completed",
          error: null,
          detail: repeatedToolDetail,
        },
        { turnId: "t1", provider: "claude" },
      ),
      makeLegacyProjectedRow(
        3,
        {
          type: "tool_call",
          callId: "call-b",
          name: "edit",
          status: "completed",
          error: null,
          detail: repeatedToolDetail,
        },
        { turnId: "t1", provider: "claude" },
      ),
      makeLegacyProjectedRow(
        4,
        { type: "assistant_message", text: streamedChunks.join("") },
        {
          seqStart: 4,
          seqEnd: 4 + streamedChunks.length - 1,
          seq: 4 + streamedChunks.length - 1,
          turnId: "t1",
          provider: "claude",
          sourceSeqRanges: [{ startSeq: 4, endSeq: 4 + streamedChunks.length - 1 }],
          collapsed: ["assistant_merge"],
        },
      ),
      makeLegacyProjectedRow(
        15,
        {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: "claude-sonnet-4-6",
          toModel: "gpt-5.4",
          fromSessionId: "s1",
          toSessionId: "s2",
          context: { includedItems: 4, truncated: false, charCount: 400, budgetChars: 100_000 },
        },
        { provider: "codex" },
      ),
    ];
    const retiredLegacyRow = makeLegacyProjectedRow(
      16,
      {
        type: "tool_call",
        callId: "call-retired",
        name: "read",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "/repo/README.md",
          content: generateRealisticFileContent(9, 60),
        },
      },
      { turnId: "t2", provider: "codex" },
    );
    const childLegacyRow = makeLegacyProjectedRow(
      1,
      {
        type: "tool_call",
        callId: "child-call",
        name: "shell",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "npm test",
          output: generateRealisticDiff(11, 25),
          exitCode: 0,
        },
      },
      { turnId: "ct1", provider: "claude" },
    );

    createLegacyV2Database(file, (conn) => {
      const rootId = insertLegacyScope(conn, {
        agentId: rootScope.agentId,
        epoch: "ep-legacy",
        nextSeq: 18,
        minSeq: 1,
        activeCount: expectedRootRows.length,
        activeMaxSeqEnd: 15,
        retirementCount: 1,
        activeSegmentStartSeq: 15,
      });
      const insertRowStmt = conn.prepare(
        "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
          "identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
          "VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertTextStmt = conn.prepare(
        "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
      );
      const insertRangeStmt = conn.prepare(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) VALUES (?, ?, ?, ?)",
      );

      for (const row of expectedRootRows) {
        const storedJson =
          row.item.type === "assistant_message"
            ? JSON.stringify({ ...row, item: { ...row.item, text: "" } })
            : JSON.stringify(row);
        const legacyIdentity = row.item.type === "tool_call" ? row.item.callId : null;
        insertRowStmt.run(
          rootId,
          row.seqStart,
          row.seqEnd,
          null,
          legacyIdentity,
          legacyIdentity !== null ? 1 : 0,
          row.turnId ?? null,
          row.item.type === "user_message" ? 1 : 0,
          row.item.type,
          row.item.type === "user_message" ? (row.item.clientMessageId ?? null) : null,
          storedJson,
        );
        if (row.item.type === "assistant_message") {
          for (let idx = 0; idx < streamedChunks.length; idx += 1) {
            insertTextStmt.run(
              rootId,
              row.seqStart,
              row.seqStart + idx,
              JSON.stringify(streamedChunks[idx]!),
            );
          }
        }
        insertRangeStmt.run(rootId, row.seqStart, row.seqEnd, row.seqStart);
      }

      insertRowStmt.run(
        rootId,
        retiredLegacyRow.seqStart,
        retiredLegacyRow.seqEnd,
        17,
        "call-retired",
        0,
        "t2",
        0,
        "tool_call",
        null,
        JSON.stringify(retiredLegacyRow),
      );
      insertRangeStmt.run(rootId, 16, 16, null);
      insertRangeStmt.run(rootId, 17, 17, null);
      conn
        .prepare(
          "INSERT INTO timeline_retirements (scope_id, seq, retire_from_seq) VALUES (?, 17, 16)",
        )
        .run(rootId);

      const childId = insertLegacyScope(conn, {
        agentId: childScope.agentId,
        subagentId: childScope.subagentId,
        epoch: "ep-child",
        nextSeq: 2,
        minSeq: 1,
        activeCount: 1,
        activeMaxSeqEnd: 1,
      });
      insertRowStmt.run(
        childId,
        1,
        1,
        null,
        "child-call",
        1,
        "ct1",
        0,
        "tool_call",
        null,
        JSON.stringify(childLegacyRow),
      );
      insertRangeStmt.run(childId, 1, 1, 1);
    });

    // Open with v3 schema WITHOUT auto-migration: dual-mode reads must work immediately
    let db = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    let backend = new SqliteTimelineBackend(db, { autoMigrate: false });
    expect(backend.hasPendingLegacyMigration()).toBe(true);
    expect(backend.readRows(rootScope)).toEqual(expectedRootRows);
    expect(backend.retiredRows(rootScope)).toEqual([retiredLegacyRow]);
    expect(backend.readRows(childScope)).toEqual([childLegacyRow]);

    // Migrate only 2 rows, then simulate a daemon restart mid-migration
    const partial = backend.migrateLegacyStep({ batchLimit: 2, timeBudgetMs: 1_000 });
    expect(partial.done).toBe(false);
    expect(partial.migratedRows).toBe(2);
    expect(backend.readRows(rootScope)).toEqual(expectedRootRows);
    await backend.close();
    db.close();

    // Reopen after restart — partial state still reads identically and resumes cleanly via autoMigrate
    db = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    backend = new SqliteTimelineBackend(db, {
      autoMigrate: true,
      migrationBatchLimit: 2,
      migrationYieldMs: 1,
    });
    expect(backend.hasPendingLegacyMigration()).toBe(true);
    await backend.waitForLegacyMigration();
    expect(backend.hasPendingLegacyMigration()).toBe(false);

    // Re-running migration is a strict idempotent no-op
    const rerun = await backend.runLegacyMigration();
    expect(rerun).toEqual({
      migratedRows: 0,
      compactedTextRows: 0,
      vacuumed: false,
      batches: 0,
    });

    // Row-for-row byte-exact preservation after full migration + VACUUM
    expect(backend.readRows(rootScope)).toEqual(expectedRootRows);
    expect(backend.retiredRows(rootScope)).toEqual([retiredLegacyRow]);
    expect(backend.readRows(childScope)).toEqual([childLegacyRow]);

    // auto_vacuum = INCREMENTAL (2) is now active
    const autoVacuum = db.read(
      (sql) => sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")!.auto_vacuum,
    );
    expect(autoVacuum).toBe(2);

    // Repeated edit tool payloads deduplicated into a single blob
    const distinctToolHashes = db.read((sql) =>
      sql.all<{ payload_blob_hash: string }>(
        "SELECT DISTINCT payload_blob_hash FROM timeline_rows WHERE seq_start IN (2, 3) AND item_type = 'tool_call'",
      ),
    );
    expect(distinctToolHashes).toHaveLength(1);
    expect(distinctToolHashes[0]!.payload_blob_hash).not.toBeNull();

    // Streamed assistant_message > 2 KB was compacted out of timeline_text
    const remainingTextRows = db.read(
      (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM timeline_text")!.count,
    );
    expect(remainingTextRows).toBe(0);

    await backend.close();
    db.close();
  });

  it("shrinks a realistic ~55 MB legacy inline database to < 12 MB with < 300 B skeletons and tail-page p99 < 1 ms", async () => {
    const file = nextTestDatabasePath();
    const longScope: TimelineScope = { agentId: "agent-long" };

    // Pre-build a pool of realistic payloads modeled on ~/.paseo/paseo.db:
    // ~3,200 large tool calls (file reads, diffs, shell outputs, ~25% repeated),
    // ~60 large prompts up to ~300-536 KB, ~2,500 short rows & streamed text.
    const fileContents = Array.from({ length: 40 }, (_, i) => generateRealisticFileContent(i, 70));
    const diffContents = Array.from({ length: 40 }, (_, i) => generateRealisticDiff(i, 28));
    const hugeHandoffPrompt = generateRealisticFileContent(99, 2100); // ~520 KB

    let expectedLongTailRows: ProjectedTimelineRow[] = [];

    createLegacyV2Database(file, (conn) => {
      const insertRowStmt = conn.prepare(
        "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
          "identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
          "VALUES (?, ?, ?, NULL, 1, ?, ?, ?, ?, ?, NULL, ?)",
      );
      const insertTextStmt = conn.prepare(
        "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
      );
      const insertRangeStmt = conn.prepare(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) VALUES (?, ?, ?, ?)",
      );

      // Scope 0: 2,500-row active session for the tail-page read p99 SLO benchmark
      const longScopeRowCount = 2_500;
      const longScopeId = insertLegacyScope(conn, {
        agentId: longScope.agentId,
        epoch: "ep-long",
        nextSeq: longScopeRowCount + 1,
        minSeq: 1,
        activeCount: longScopeRowCount,
        activeMaxSeqEnd: longScopeRowCount,
      });

      const tailCapture: ProjectedTimelineRow[] = [];
      for (let seq = 1; seq <= longScopeRowCount; seq += 1) {
        const row = buildBenchmarkLongScopeRow(seq, fileContents, diffContents);
        const isText = row.item.type === "assistant_message" || row.item.type === "reasoning";
        const storedJson = isText
          ? JSON.stringify({ ...row, item: { ...row.item, text: "" } })
          : JSON.stringify(row);
        const identity = row.item.type === "tool_call" ? row.item.callId : null;
        insertRowStmt.run(
          longScopeId,
          seq,
          seq,
          identity,
          identity !== null ? 1 : 0,
          row.turnId ?? null,
          row.item.type === "user_message" ? 1 : 0,
          row.item.type,
          storedJson,
        );
        if (row.item.type === "assistant_message" || row.item.type === "reasoning") {
          insertTextStmt.run(longScopeId, seq, seq, JSON.stringify(row.item.text));
        }
        insertRangeStmt.run(longScopeId, seq, seq, seq);
        if (seq > longScopeRowCount - 20) tailCapture.push(row);
      }
      expectedLongTailRows = tailCapture;

      // Additional 20 historical scopes to push legacy DB size cleanly past 55 MB
      for (let s = 0; s < 20; s += 1) {
        const rowsInScope = 140;
        const scopeId = insertLegacyScope(conn, {
          agentId: `hist-agent-${s}`,
          epoch: `ep-hist-${s}`,
          nextSeq: rowsInScope + 1,
          minSeq: 1,
          activeCount: rowsInScope,
          activeMaxSeqEnd: rowsInScope,
        });
        for (let seq = 1; seq <= rowsInScope; seq += 1) {
          const row = buildBenchmarkHistScopeRow(
            s,
            seq,
            hugeHandoffPrompt,
            fileContents,
            diffContents,
          );
          const identity = row.item.type === "tool_call" ? row.item.callId : null;
          insertRowStmt.run(
            scopeId,
            seq,
            seq,
            identity,
            identity !== null ? 1 : 0,
            row.turnId ?? null,
            row.item.type === "user_message" ? 1 : 0,
            row.item.type,
            JSON.stringify(row),
          );
          insertRangeStmt.run(scopeId, seq, seq, seq);
        }
      }
    });

    const beforeBytes = statSync(file).size;
    expect(beforeBytes).toBeGreaterThanOrEqual(52 * MIB);

    const db: DaemonDatabase = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const backend = new SqliteTimelineBackend(db, { autoMigrate: false });

    const migrationResult = await backend.runLegacyMigration({
      batchLimit: 100,
      timeBudgetMs: 25,
      yieldMs: 0,
    });
    expect(migrationResult.migratedRows).toBeGreaterThan(5000);
    expect(migrationResult.vacuumed).toBe(true);

    const afterBytes = statSync(file).size;
    expect(afterBytes).toBeLessThan(12 * MIB);

    // Every externalized row stays strictly < 300 bytes in timeline_rows
    const maxExternalizedBytes = db.read(
      (sql) =>
        sql.get<{ max_bytes: number }>(
          "SELECT MAX(length(CAST(row AS BLOB)) + length(CAST(COALESCE(timestamp, '') AS BLOB)) + " +
            "length(CAST(COALESCE(summary, '') AS BLOB)) + " +
            "length(CAST(COALESCE(payload_blob_hash, '') AS BLOB)) + " +
            "length(CAST(COALESCE(identity, '') AS BLOB)) + " +
            "length(CAST(COALESCE(turn_id, '') AS BLOB)) + " +
            "length(CAST(item_type AS BLOB))) AS max_bytes " +
            "FROM timeline_rows WHERE payload_blob_hash IS NOT NULL",
        )!.max_bytes,
    );
    expect(maxExternalizedBytes).toBeLessThan(300);

    // Exact data fidelity on the 2,500-row scope's tail
    const tailPage = backend.fetch(longScope, { direction: "tail", limit: 20 });
    expect(tailPage.rows).toEqual(expectedLongTailRows);

    // Measure tail-page read latency across 200 iterations (expanded first-screen + full)
    // Warm up prepared statements & OS page cache first
    for (let i = 0; i < 10; i += 1) {
      backend.fetch(longScope, { direction: "tail", limit: 20, payloadMode: "expanded" });
      backend.fetch(longScope, { direction: "tail", limit: 20, payloadMode: "full" });
    }

    const expandedSamplesMs: number[] = [];
    const fullSamplesMs: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const t0 = performance.now();
      const page = backend.fetch(longScope, {
        direction: "tail",
        limit: 20,
        payloadMode: "expanded",
      });
      expandedSamplesMs.push(performance.now() - t0);
      expect(page.rows).toHaveLength(20);

      const t1 = performance.now();
      const full = backend.fetch(longScope, { direction: "tail", limit: 20, payloadMode: "full" });
      fullSamplesMs.push(performance.now() - t1);
      expect(full.rows).toHaveLength(20);
    }

    const expandedP99 = percentile(expandedSamplesMs, 99);
    const fullP50 = percentile(fullSamplesMs, 50);
    expect(expandedP99).toBeLessThan(1.0);
    expect(fullP50).toBeLessThan(1.0);

    await backend.close();
    db.close();
  });

  it("upgrades a legacy v1 inline database directly to v3 without losing data", async () => {
    const file = nextTestDatabasePath();
    const v1Schema: SchemaModule = {
      name: "timeline",
      migrations: timelineSchema.migrations.slice(0, 1),
    };
    const dbV1 = openDaemonDatabase({
      path: file,
      modules: [v1Schema],
      logger: createTestLogger(),
    });
    const legacyRow = makeLegacyProjectedRow(
      1,
      {
        type: "tool_call",
        callId: "v1-call",
        name: "read",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: "/repo/v1.ts",
          content: generateRealisticFileContent(3, 50),
        },
      },
      { turnId: "t1", provider: "claude" },
    );
    dbV1.write((sql) => {
      const scopeId = sql.get<{ id: number }>(
        "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
          "active_count, active_max_seq_end, retirement_count) " +
          "VALUES ('v1-agent', NULL, 'ep-v1', 2, 1, 1, 1, 0) RETURNING id",
      )!.id;
      sql.run(
        "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
          "identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
          "VALUES (?, 1, 1, NULL, 1, 'v1-call', 1, 't1', 0, 'tool_call', NULL, ?)",
        scopeId,
        JSON.stringify(legacyRow),
      );
      sql.run(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) VALUES (?, 1, 1, 1)",
        scopeId,
      );
    });
    dbV1.close();

    const dbV3 = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const backend = new SqliteTimelineBackend(dbV3, { autoMigrate: false });
    const v1Scope: TimelineScope = { agentId: "v1-agent" };
    // Dual-mode read works before background migration runs
    expect(backend.readRows(v1Scope)).toEqual([legacyRow]);

    const result = await backend.runLegacyMigration({ yieldMs: 0 });
    expect(result.migratedRows).toBe(1);
    expect(result.vacuumed).toBe(true);
    expect(backend.readRows(v1Scope)).toEqual([legacyRow]);

    const blobHash = dbV3.read(
      (sql) =>
        sql.get<{ payload_blob_hash: string | null }>(
          "SELECT payload_blob_hash FROM timeline_rows WHERE seq_start = 1",
        )!.payload_blob_hash,
    );
    expect(blobHash).not.toBeNull();

    await backend.close();
    dbV3.close();
  });
});
