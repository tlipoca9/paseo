import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { createStoredAgentTimeline, timelineSchema } from "../agent/timeline/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { createSqliteMemoryLedgerReader } from "./memory-ledger-reader.js";
import { SessionRecallIndex } from "./session-recall-index.js";
import { sessionRecallSchema } from "./session-recall-schema.js";

const logger = pino({ level: "silent" });

function createTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "paseo-recall-index-"));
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
      `INSERT INTO om_reflections (
        agent_id, id, seq, content, supporting_obs_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "ref-1",
      10,
      "决定采用 SQLite FTS5 trigram 实现本地会话记忆检索，并保留降级兼容。",
      '["obs-1"]',
      25,
      "2026-12-20T12:00:00.000Z",
    );

    db.prepare(
      `INSERT INTO om_observations (
        agent_id, id, seq, content, timestamp, relevance, source_entry_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "obs-1",
      5,
      "部署流水线需要检查 build:desktop 产物大小",
      "2026-12-20T11:30:00.000Z",
      "high",
      "[]",
      12,
      "2026-12-20T11:30:00.000Z",
    );

    db.prepare(
      `INSERT INTO om_observations (
        agent_id, id, seq, content, timestamp, relevance, source_entry_ids_json, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "obs-dropped",
      6,
      "绝不应被检索到的已丢弃观察记录 XYZ_DROPPED",
      "2026-12-20T11:35:00.000Z",
      "low",
      "[]",
      12,
      "2026-12-20T11:35:00.000Z",
    );

    db.prepare(
      `INSERT INTO om_drops (agent_id, observation_id, seq, reason, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("agent-1", "obs-dropped", 7, "obsolete", "2026-12-20T11:36:00.000Z");
  } finally {
    db.close();
  }
}

describe("SessionRecallIndex", () => {
  const dirs: string[] = [];
  const dbs: DaemonDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setup(options?: { withOmLedger?: boolean }) {
    const dir = createTempDir();
    dirs.push(dir);
    const db = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [timelineSchema, sessionRecallSchema],
      logger,
    });
    dbs.push(db);
    const timeline = createStoredAgentTimeline(db);
    const omPath = path.join(dir, "om-ledger.sqlite");
    if (options?.withOmLedger) {
      createOmLedgerFixture(omPath);
    }
    const memoryLedgerReader = createSqliteMemoryLedgerReader({ dbPath: omPath });
    const index = new SessionRecallIndex({
      database: db,
      timeline,
      memoryLedgerReader,
      logger,
    });
    return { dir, db, timeline, index };
  }

  test("indexes timeline messages and supports Chinese (>=3 and 2-char) and English search", async () => {
    const { timeline, index } = setup({ withOmLedger: false });
    await timeline.create({ agentId: "agent-a" }, {});
    await timeline.append({ agentId: "agent-a" }, [
      { item: { type: "user_message", text: "帮我排查暗色主题切换后的日志高亮问题" } },
      {
        item: {
          type: "assistant_message",
          text: "已经定位到 CSS.highlights 在 Paper Light 下对比度不足的问题。",
        },
      },
    ]);

    await index.indexAgent("agent-a", { workspaceId: "ws-1", title: "UI 主题修复" });

    // >= 3-char Chinese FTS5 trigram query
    const zh3 = index.search({ query: "主题切换" });
    expect(zh3).toHaveLength(1);
    expect(zh3[0]!.agentId).toBe("agent-a");
    expect(zh3[0]!.workspaceId).toBe("ws-1");
    expect(zh3[0]!.matchSource).toBe("timeline");
    expect(zh3[0]!.matchSeq).toBe(1);
    expect(zh3[0]!.snippet).toContain("主题切换");

    // 2-char Chinese fallback LIKE query
    const zh2 = index.search({ query: "日志" });
    expect(zh2).toHaveLength(1);
    expect(zh2[0]!.agentId).toBe("agent-a");
    expect(zh2[0]!.snippet).toContain("日志");

    // Case-insensitive English FTS5 query
    const en = index.search({ query: "css.highlights" });
    expect(en).toHaveLength(1);
    expect(en[0]!.agentId).toBe("agent-a");
    expect(en[0]!.matchSeq).toBe(2);

    // Mixed >=3 and <3 token query (matches title + content on same doc)
    const mixed = index.search({ query: "主题 Paper" });
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.agentId).toBe("agent-a");
    expect(mixed[0]!.matchSeq).toBe(2);

    const mixedNoMatch = index.search({ query: "主题 NonExistentToken" });
    expect(mixedNoMatch).toHaveLength(0);

    await timeline.close();
  });

  test("ingests OM reflections and active observations, excluding dropped observations", async () => {
    const { timeline, index } = setup({ withOmLedger: true });
    await timeline.create({ agentId: "agent-1" }, {});
    await timeline.append({ agentId: "agent-1" }, [
      { item: { type: "user_message", text: "讨论一下会话搜索方案" } },
    ]);

    await index.indexAgent("agent-1", { workspaceId: "ws-om", title: "搜索方案" });

    const reflectionHits = index.search({ query: "trigram" });
    expect(reflectionHits).toHaveLength(1);
    expect(reflectionHits[0]!.agentId).toBe("agent-1");
    expect(reflectionHits[0]!.matchSource).toBe("om_reflection");

    const obsHits = index.search({ query: "build:desktop" });
    expect(obsHits).toHaveLength(1);
    expect(obsHits[0]!.matchSource).toBe("om_observation");

    const droppedHits = index.search({ query: "XYZ_DROPPED" });
    expect(droppedHits).toHaveLength(0);

    // Recap falls back to latest OM reflection when explicit recap_summary is unset
    const recap = await index.getRecap("agent-1");
    expect(recap.recap).toContain("FTS5 trigram");

    await timeline.close();
  });

  test("preserves superseded topic stages in search and recap", async () => {
    const { timeline, index } = setup({ withOmLedger: false });
    await timeline.create({ agentId: "agent-t" }, {});
    await timeline.append({ agentId: "agent-t" }, [
      { item: { type: "user_message", text: "第一步先处理数据库迁移" } },
    ]);

    await index.indexAgent("agent-t", { workspaceId: "ws-t", title: "数据库迁移" });
    index.recordTopic({
      agentId: "agent-t",
      workspaceId: "ws-t",
      seq: 1,
      title: "SQLite 迁移脚本",
      source: "living",
      createdAt: "2026-12-20T09:00:00.000Z",
    });
    index.recordTopic({
      agentId: "agent-t",
      workspaceId: "ws-t",
      seq: 5,
      title: "前端侧边栏重构",
      source: "living",
      createdAt: "2026-12-20T10:00:00.000Z",
    });
    index.setRecap({
      agentId: "agent-t",
      workspaceId: "ws-t",
      recap: "先完成了 SQLite 迁移脚本，随后转向侧边栏分组重构。",
      updatedAt: "2026-12-20T10:05:00.000Z",
    });

    const oldTopicHits = index.search({ query: "迁移脚本" });
    expect(oldTopicHits).toHaveLength(1);
    expect(oldTopicHits[0]!.matchSource).toBe("topic");
    expect(oldTopicHits[0]!.matchSeq).toBe(1);
    expect(oldTopicHits[0]!.topics.map((t) => t.title)).toEqual([
      "SQLite 迁移脚本",
      "前端侧边栏重构",
    ]);

    const recap = await index.getRecap("agent-t");
    expect(recap.recap).toBe("先完成了 SQLite 迁移脚本，随后转向侧边栏分组重构。");
    expect(recap.topics).toHaveLength(2);

    await timeline.close();
  });

  test("backfills unindexed agents in bounded batches and filters by workspaceId", async () => {
    const { timeline, index } = setup({ withOmLedger: false });
    for (const [agentId, text] of [
      ["agent-1", "Alpha token needle"],
      ["agent-2", "Beta token needle"],
      ["agent-3", "Gamma token needle"],
    ] as const) {
      await timeline.create({ agentId }, {});
      await timeline.append({ agentId }, [{ item: { type: "user_message", text } }]);
    }

    const firstBatch = await index.backfillBatch({
      limit: 2,
      resolveContext: (agentId) => ({
        workspaceId: agentId === "agent-1" ? "ws-alpha" : "ws-other",
      }),
    });
    expect(firstBatch.indexedAgents).toBe(2);
    expect(firstBatch.remainingAgents).toBe(1);

    const secondBatch = await index.backfillBatch({
      limit: 2,
      resolveContext: (agentId) => ({
        workspaceId: agentId === "agent-1" ? "ws-alpha" : "ws-other",
      }),
    });
    expect(secondBatch.indexedAgents).toBe(1);
    expect(secondBatch.remainingAgents).toBe(0);

    const allHits = index.search({ query: "needle" });
    expect(allHits).toHaveLength(3);

    const scopedHits = index.search({ query: "needle", workspaceId: "ws-alpha" });
    expect(scopedHits).toHaveLength(1);
    expect(scopedHits[0]!.agentId).toBe("agent-1");

    await timeline.close();
  });

  test("preserves incremental watermark when timeline pagination hits per-run page cap", async () => {
    const db = openDaemonDatabase({
      path: ":memory:",
      modules: [sessionRecallSchema],
      logger,
    });

    // Simulate a 27-page timeline (1 row per page, > MAX_TIMELINE_PAGES_PER_INDEX=25).
    const totalRows = 27;
    const allRows = Array.from({ length: totalRows }, (_, i) => {
      const seq = i + 1;
      return {
        seqStart: seq,
        seqEnd: seq,
        timestamp: new Date(Date.UTC(2026, 11, 20, 10, 0, seq)).toISOString(),
        item: {
          type: "user_message" as const,
          text: seq === totalRows ? "tail-marker-page-27" : `message-${seq}`,
        },
      };
    });

    const stubTimeline = {
      describe: async () => ({ epoch: "e1", seq: totalRows }),
      fetch: async (
        _scope: { agentId: string },
        options: { cursor?: { seq: number }; limit?: number },
      ) => {
        const afterSeq = options.cursor?.seq ?? 0;
        const nextRow = allRows.find((r) => r.seqStart > afterSeq);
        if (!nextRow) {
          return { rows: [], hasNewer: false };
        }
        return {
          rows: [nextRow],
          hasNewer: nextRow.seqEnd < totalRows,
        };
      },
    };

    const index = new SessionRecallIndex({
      database: db,
      timeline: stubTimeline as unknown as ConstructorParameters<
        typeof SessionRecallIndex
      >[0]["timeline"],
      memoryLedgerReader: {
        readAgentMemories: () => ({ reflections: [], observations: [], maxSeq: 0 }),
      },
      logger,
    });

    try {
      // First run indexes 25 pages; watermark must NOT jump to head.seq (27).
      await index.indexAgent("agent-long", { workspaceId: "ws-long" });
      expect(index.getState("agent-long")?.lastIndexedTimelineSeq).toBe(25);
      expect(index.search({ query: "tail-marker-page-27" })).toHaveLength(0);

      // Second run resumes cleanly from seq 25 and indexes pages 26 and 27.
      await index.indexAgent("agent-long", { workspaceId: "ws-long" });
      expect(index.getState("agent-long")?.lastIndexedTimelineSeq).toBe(27);
      const tailHits = index.search({ query: "tail-marker-page-27" });
      expect(tailHits).toHaveLength(1);
      expect(tailHits[0]!.matchSeq).toBe(27);
    } finally {
      index.dispose();
      db.close();
    }
  });
});
