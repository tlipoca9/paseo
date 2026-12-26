import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import {
  DatabaseOpenError,
  openDaemonDatabase,
  type DaemonDatabase,
  type SchemaModule,
} from "../../database/index.js";
import { sessionRecallSchema } from "../../session-recall/index.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import type { TimelineScope } from "./internal/backend.js";
import {
  SqliteTimelineBackend,
  UnsupportedLegacyTimelineSchemaError,
  timelineSchema,
} from "./internal/sqlite-backend.js";
import { UnsupportedLegacyTimelineRowError } from "./internal/timeline-v3-codec.js";

const TS = "2026-12-10T10:00:00.000Z";

function loadNodeSqlite(): typeof import("node:sqlite") {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("node:sqlite unavailable");
  return sqlite;
}

function makeLegacyRow(seq: number, item: AgentTimelineItem): ProjectedTimelineRow {
  return {
    seq,
    seqStart: seq,
    seqEnd: seq,
    timestamp: TS,
    item,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
  };
}

function createPreV3Database(
  file: string,
  version: 1 | 2,
  populate?: (conn: import("node:sqlite").DatabaseSync) => void,
): void {
  const sqlite = loadNodeSqlite();
  const raw = new sqlite.DatabaseSync(file);
  raw.exec("PRAGMA auto_vacuum = NONE; PRAGMA journal_mode = WAL;");
  raw.close();

  const legacySchema: SchemaModule = {
    name: "timeline",
    migrations: timelineSchema.migrations.slice(0, version),
  };
  const db = openDaemonDatabase({
    path: file,
    modules: [legacySchema],
    logger: createTestLogger(),
  });
  db.close();

  if (populate) {
    const conn = new sqlite.DatabaseSync(file);
    try {
      conn.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;");
      populate(conn);
      conn.exec("COMMIT;");
    } finally {
      conn.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      conn.close();
    }
  }
}

function readSchemaVersions(file: string): Array<{
  module: string;
  version: number;
  min_reader_version: number;
}> {
  const sqlite = loadNodeSqlite();
  const conn = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    return conn
      .prepare("SELECT module, version, min_reader_version FROM schema_versions ORDER BY module")
      .all() as Array<{ module: string; version: number; min_reader_version: number }>;
  } finally {
    conn.close();
  }
}

function readTableNames(file: string): string[] {
  const sqlite = loadNodeSqlite();
  const conn = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    return (
      conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
  } finally {
    conn.close();
  }
}

describe("Gate P-1: Atomic startup validation matrix, full-VACUUM recovery, and blob GC", () => {
  it("opens a fresh database at timeline 3/3 with auto_vacuum=2 and zero writes on backend construction", async () => {
    const file = nextTestDatabasePath();
    const db = openDaemonDatabase({
      path: file,
      modules: [timelineSchema, sessionRecallSchema],
      logger: createTestLogger(),
    });
    const writeSpy = vi.spyOn(db, "write");
    const vacuumSpy = vi.spyOn(db, "vacuum");
    try {
      expect(readSchemaVersions(file)).toContainEqual({
        module: "timeline",
        version: 3,
        min_reader_version: 3,
      });
      expect(
        db.read((sql) => ({
          phase: sql.get<{ value: string }>(
            "SELECT value FROM timeline_storage_state WHERE key = 'legacy_migration_phase'",
          )?.value,
          autoVacuum: sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")?.auto_vacuum,
        })),
      ).toEqual({ phase: "done", autoVacuum: 2 });

      const backend = new SqliteTimelineBackend(db);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(vacuumSpy).not.toHaveBeenCalled();
      await backend.close();
    } finally {
      db.close();
    }
  });

  it("upgrades an empty v2 database with auto_vacuum=0 by running full VACUUM, verifying auto_vacuum=2, and marking done", async () => {
    const file = nextTestDatabasePath();
    createPreV3Database(file, 2, (conn) => {
      // Empty scope with zero timeline_rows is allowed to upgrade.
      conn.exec(
        "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
          "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
          "VALUES ('empty-agent', NULL, 'ep-empty', 1, 0, 0, 0, 0, 0)",
      );
    });

    const db = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    try {
      // Before backend opens, migration left phase='vacuum' because auto_vacuum was 0.
      expect(
        db.read((sql) => ({
          phase: sql.get<{ value: string }>(
            "SELECT value FROM timeline_storage_state WHERE key = 'legacy_migration_phase'",
          )?.value,
          autoVacuum: sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")?.auto_vacuum,
        })),
      ).toEqual({ phase: "vacuum", autoVacuum: 0 });

      // Simulate stale legacy_migration_touched marker to verify cleanup.
      db.write((sql) =>
        sql.run(
          "INSERT OR REPLACE INTO timeline_storage_state (key, value) VALUES ('legacy_migration_touched', '1')",
        ),
      );

      const vacuumSpy = vi.spyOn(db, "vacuum");
      const backend = new SqliteTimelineBackend(db);
      expect(vacuumSpy).toHaveBeenCalledTimes(1);

      expect(
        db.read((sql) => ({
          phase: sql.get<{ value: string }>(
            "SELECT value FROM timeline_storage_state WHERE key = 'legacy_migration_phase'",
          )?.value,
          touched: sql.get<{ value: string }>(
            "SELECT value FROM timeline_storage_state WHERE key = 'legacy_migration_touched'",
          ),
          autoVacuum: sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")?.auto_vacuum,
        })),
      ).toEqual({ phase: "done", touched: undefined, autoVacuum: 2 });

      await backend.close();
    } finally {
      db.close();
    }
  });

  it("refuses a non-empty v2 database before any DDL, rolling back timeline and pending session-recall atomically", () => {
    const file = nextTestDatabasePath();
    createPreV3Database(file, 2, (conn) => {
      const scopeId = (
        conn
          .prepare(
            "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
              "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
              "VALUES ('legacy-agent', NULL, 'ep-v2', 2, 1, 1, 1, 0, 0) RETURNING id",
          )
          .get() as { id: number }
      ).id;
      const legacyRow = makeLegacyRow(1, {
        type: "tool_call",
        callId: "call-1",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "ls", output: "ok" },
      });
      conn
        .prepare(
          "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
            "identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
            "VALUES (?, 1, 1, NULL, 1, 'call-1', 1, 't1', 0, 'tool_call', NULL, ?)",
        )
        .run(scopeId, JSON.stringify(legacyRow));
    });

    let thrown: unknown;
    try {
      openDaemonDatabase({
        path: file,
        modules: [sessionRecallSchema, timelineSchema],
        logger: createTestLogger(),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DatabaseOpenError);
    const cause = (thrown as DatabaseOpenError).cause;
    expect(cause).toBeInstanceOf(UnsupportedLegacyTimelineSchemaError);
    expect((cause as UnsupportedLegacyTimelineSchemaError).reason).toBe("non_empty_legacy_schema");

    // Both timeline (still v2) and session_recall (never migrated) are completely untouched.
    expect(readSchemaVersions(file)).toEqual([
      { module: "timeline", version: 2, min_reader_version: 2 },
    ]);
    const tables = readTableNames(file);
    expect(tables).not.toContain("timeline_blobs");
    expect(tables).not.toContain("timeline_storage_state");
    expect(tables).not.toContain("session_recall_docs");

    const sqlite = loadNodeSqlite();
    const probe = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      // Identity was NOT rewritten to 'tool_call:call-1'.
      expect(probe.prepare("SELECT identity FROM timeline_rows").all()).toEqual([
        { identity: "call-1" },
      ]);
    } finally {
      probe.close();
    }
  });

  it.each([
    { label: "phase='rows'", phase: "rows" },
    { label: "phase='text'", phase: "text" },
    { label: "unknown phase", phase: "corrupt_phase" },
    { label: "missing phase row", phase: null },
  ])(
    "fails closed before commit for v3 database with $label and rolls back pending session-recall",
    ({ phase }) => {
      const file = nextTestDatabasePath();
      const db = openDaemonDatabase({
        path: file,
        modules: [timelineSchema],
        logger: createTestLogger(),
      });
      db.write((sql) => {
        if (phase === null) {
          sql.run("DELETE FROM timeline_storage_state WHERE key = 'legacy_migration_phase'");
        } else {
          sql.run(
            "INSERT OR REPLACE INTO timeline_storage_state (key, value) VALUES ('legacy_migration_phase', ?)",
            phase,
          );
        }
      });
      db.close();

      let thrown: unknown;
      try {
        openDaemonDatabase({
          path: file,
          modules: [sessionRecallSchema, timelineSchema],
          logger: createTestLogger(),
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(DatabaseOpenError);
      const cause = (thrown as DatabaseOpenError).cause;
      expect(cause).toBeInstanceOf(UnsupportedLegacyTimelineSchemaError);
      expect((cause as UnsupportedLegacyTimelineSchemaError).reason).toBe(
        "incomplete_legacy_migration",
      );
      expect(readSchemaVersions(file)).toEqual([
        { module: "timeline", version: 3, min_reader_version: 3 },
      ]);
      expect(readTableNames(file)).not.toContain("session_recall_docs");
    },
  );

  it.each([
    { label: "active root row", subagentId: null, retiredBy: null },
    { label: "retired root row", subagentId: null, retiredBy: 9 },
    { label: "child scope row", subagentId: "child-1", retiredBy: null },
  ])(
    "fails closed before commit when v3 database contains a NULL-timestamp $label and rolls back session-recall",
    ({ subagentId, retiredBy }) => {
      const file = nextTestDatabasePath();
      const db = openDaemonDatabase({
        path: file,
        modules: [timelineSchema],
        logger: createTestLogger(),
      });
      db.write((sql) => {
        const scopeId = sql.get<{ id: number }>(
          "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
            "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
            "VALUES ('mixed-agent', ?, 'ep-mixed', 2, 1, 1, 1, 0, 0) RETURNING id",
          subagentId,
        )!.id;
        sql.run(
          "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
            "identity_live, turn_id, turn_trigger, item_type, client_message_id, row, timestamp) " +
            "VALUES (?, 1, 1, ?, 1, NULL, 0, NULL, 0, 'assistant_message', NULL, '{}', NULL)",
          scopeId,
          retiredBy,
        );
      });
      db.close();

      let thrown: unknown;
      try {
        openDaemonDatabase({
          path: file,
          modules: [sessionRecallSchema, timelineSchema],
          logger: createTestLogger(),
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(DatabaseOpenError);
      const cause = (thrown as DatabaseOpenError).cause;
      expect(cause).toBeInstanceOf(UnsupportedLegacyTimelineSchemaError);
      expect((cause as UnsupportedLegacyTimelineSchemaError).reason).toBe("unmigrated_legacy_rows");
      expect(readSchemaVersions(file)).toEqual([
        { module: "timeline", version: 3, min_reader_version: 3 },
      ]);
      expect(readTableNames(file)).not.toContain("session_recall_docs");
    },
  );

  it.each(['{"v":2}', '{"v":"3"}'])(
    "throws UnsupportedLegacyTimelineRowError at decode time (sync & async) for corrupt row JSON %s",
    async (badRowJson) => {
      const file = nextTestDatabasePath();
      const db: DaemonDatabase = openDaemonDatabase({
        path: file,
        modules: [timelineSchema],
        logger: createTestLogger(),
      });
      const backend = new SqliteTimelineBackend(db);
      const scope: TimelineScope = { agentId: "corrupt-agent" };
      try {
        backend.create(scope, { epoch: "ep-corrupt" });
        backend.append(scope, [{ item: { type: "assistant_message", text: "ok" }, timestamp: TS }]);
        db.write((sql) => {
          sql.run("UPDATE timeline_rows SET row = ?", badRowJson);
        });
        expect(() => backend.fetch(scope, { direction: "tail", limit: 10 })).toThrow(
          UnsupportedLegacyTimelineRowError,
        );
        await expect(backend.fetchAsync(scope, { direction: "tail", limit: 10 })).rejects.toThrow(
          UnsupportedLegacyTimelineRowError,
        );
      } finally {
        await backend.close();
        db.close();
      }
    },
  );

  it("reclaims orphan blobs and runs incrementalVacuum without touching live or retired blobs", async () => {
    const file = nextTestDatabasePath();
    const db = openDaemonDatabase({
      path: file,
      modules: [timelineSchema],
      logger: createTestLogger(),
    });
    const backend = new SqliteTimelineBackend(db, { autoGc: false });
    const scopeA: TimelineScope = { agentId: "gc-a" };
    const scopeB: TimelineScope = { agentId: "gc-b" };
    try {
      backend.create(scopeA, { epoch: "ea" });
      backend.create(scopeB, { epoch: "eb" });
      backend.append(scopeA, [
        {
          item: {
            type: "tool_call",
            callId: "c1",
            name: "read",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "/x.ts", content: "x".repeat(4000) },
          },
          timestamp: TS,
        },
      ]);
      backend.append(scopeB, [
        {
          item: {
            type: "tool_call",
            callId: "c2",
            name: "read",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "/y.ts", content: "y".repeat(4000) },
          },
          timestamp: TS,
        },
      ]);

      const incVacSpy = vi.spyOn(db, "incrementalVacuum");
      expect(backend.gcOrphanBlobs({ limit: 50 })).toEqual({ deleted: 0 });
      expect(incVacSpy).not.toHaveBeenCalled();

      backend.delete(scopeA);
      expect(backend.gcOrphanBlobs({ limit: 50, vacuumPages: 32 })).toEqual({ deleted: 1 });
      expect(incVacSpy).toHaveBeenCalledWith(32);

      const remaining = db.read(
        (sql) => sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM timeline_blobs")!.n,
      );
      expect(remaining).toBe(1);
    } finally {
      await backend.close();
      db.close();
    }
  });
});
