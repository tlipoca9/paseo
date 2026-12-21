import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createSqliteMemoryLedgerReader,
  defaultMemoryLedgerPath,
} from "./memory-ledger-reader.js";

function createTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "paseo-om-reader-"));
}

function createOmLedgerFixture(dbPath: string): void {
  const sqlite = process.getBuiltinModule("node:sqlite")!;
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE om_observations (
        agent_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        relevance TEXT NOT NULL,
        source_entry_ids_json TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, id)
      );
      CREATE TABLE om_reflections (
        agent_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        content TEXT NOT NULL,
        supporting_obs_ids_json TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, id)
      );
      CREATE TABLE om_drops (
        agent_id TEXT NOT NULL,
        observation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, observation_id)
      );
    `);

    db.prepare(
      `INSERT INTO om_observations (
        agent_id, id, seq, content, timestamp, relevance, source_entry_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "obs-1",
      10,
      "用户偏好在暗色模式下使用 Warm Studio 主题",
      "2026-12-20T10:00:00.000Z",
      "high",
      '["entry-1"]',
      12,
      "2026-12-20T10:00:00.000Z",
    );
    db.prepare(
      `INSERT INTO om_observations (
        agent_id, id, seq, content, timestamp, relevance, source_entry_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "obs-2-dropped",
      15,
      "已经废弃的旧方案日志",
      "2026-12-20T10:05:00.000Z",
      "low",
      '["entry-2"]',
      8,
      "2026-12-20T10:05:00.000Z",
    );
    db.prepare(
      `INSERT INTO om_drops (agent_id, observation_id, seq, reason, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("agent-1", "obs-2-dropped", 16, "superseded", "2026-12-20T10:06:00.000Z");

    db.prepare(
      `INSERT INTO om_reflections (
        agent_id, id, seq, content, supporting_obs_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "ref-1",
      20,
      "会话最终敲定了 FTS5 trigram 索引方案，支持中英文子串搜索。",
      '["obs-1"]',
      20,
      "2026-12-20T10:10:00.000Z",
    );
  } finally {
    db.close();
  }
}

describe("MemoryLedgerReader", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  test("resolves PASEO_OM_DB_PATH override when set", () => {
    const resolved = defaultMemoryLedgerPath({
      PASEO_OM_DB_PATH: "  /custom/path/ledger.sqlite  ",
    });
    expect(resolved).toBe("/custom/path/ledger.sqlite");
  });

  test("degrades silently when ledger file is missing", () => {
    const dir = createTempDir();
    dirs.push(dir);
    const reader = createSqliteMemoryLedgerReader({
      dbPath: path.join(dir, "does-not-exist.sqlite"),
    });

    expect(reader.readAgentMemories("agent-1")).toEqual({
      reflections: [],
      observations: [],
      maxSeq: 0,
    });
    expect(reader.listAgentIds()).toEqual([]);
  });

  test("degrades silently when ledger file is corrupt or unreadable", () => {
    const dir = createTempDir();
    dirs.push(dir);
    const corruptPath = path.join(dir, "corrupt.sqlite");
    writeFileSync(corruptPath, "not a sqlite database");
    const reader = createSqliteMemoryLedgerReader({ dbPath: corruptPath });

    expect(reader.readAgentMemories("agent-1")).toEqual({
      reflections: [],
      observations: [],
      maxSeq: 0,
    });
  });

  test("reads reflections and active (non-dropped) observations read-only", () => {
    const dir = createTempDir();
    dirs.push(dir);
    const dbPath = path.join(dir, "ledger.sqlite");
    createOmLedgerFixture(dbPath);

    const reader = createSqliteMemoryLedgerReader({ dbPath });
    expect(reader.listAgentIds()).toEqual(["agent-1"]);

    const result = reader.readAgentMemories("agent-1");
    expect(result.reflections).toEqual([
      {
        id: "ref-1",
        agentId: "agent-1",
        seq: 20,
        content: "会话最终敲定了 FTS5 trigram 索引方案，支持中英文子串搜索。",
        createdAt: "2026-12-20T10:10:00.000Z",
      },
    ]);
    expect(result.observations).toEqual([
      {
        id: "obs-1",
        agentId: "agent-1",
        seq: 10,
        content: "用户偏好在暗色模式下使用 Warm Studio 主题",
        relevance: "high",
        createdAt: "2026-12-20T10:00:00.000Z",
      },
    ]);
    expect(result.maxSeq).toBe(20);
  });
});
