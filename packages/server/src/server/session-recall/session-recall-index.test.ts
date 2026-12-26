import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createStoredAgentTimeline, timelineSchema } from "../agent/timeline/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { SessionRecallIndex } from "./session-recall-index.js";
import { sessionRecallSchema } from "./session-recall-schema.js";

const logger = pino({ level: "silent" });

function createTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "paseo-recall-index-"));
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

  function setup() {
    const dir = createTempDir();
    dirs.push(dir);
    const db = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [timelineSchema, sessionRecallSchema],
      logger,
    });
    dbs.push(db);
    const timeline = createStoredAgentTimeline(db);
    const index = new SessionRecallIndex({
      database: db,
      timeline,
      logger,
    });
    return { dir, db, timeline, index };
  }

  test("indexes timeline messages and supports Chinese (>=3 and 2-char) and English search", async () => {
    const { timeline, index } = setup();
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

    expect(index.search({ query: "主题修复", workspaceIds: ["ws-1"] })).toMatchObject([
      { matchSource: "title", snippet: "UI 主题修复" },
    ]);
    expect(index.search({ query: "主题修复", workspaceIds: ["ws-2"] })).toEqual([]);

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

    await expect(index.searchSessions({ query: "日志", workspaceIds: ["ws-1"] })).resolves.toEqual([
      {
        agentId: "agent-a",
        workspaceId: "ws-1",
        matchSource: "timeline",
        recap: null,
        snippet: "帮我排查暗色主题切换后的日志高亮问题",
        updatedAt: zh2[0]!.updatedAt,
      },
    ]);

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

  test("lists recent recaps once per agent, newest first, intersecting workspace filters", () => {
    const { index } = setup();
    for (const [i, workspaceId] of ["a", "b", "a", "c"].entries()) {
      index.setRecap({
        agentId: String(i),
        workspaceId,
        recap: "summary",
        updatedAt: `2026-12-0${i + 1}`,
      });
    }
    index.setRecap({ agentId: "0", recap: "latest", updatedAt: "2026-12-05" });
    expect(index.search({ limit: 2 }).map((hit) => hit.agentId)).toEqual(["0", "3"]);
    const scoped = index.search({ query: "  ", workspaceIds: ["a", "b"] });
    expect(scoped.map((hit) => hit.agentId)).toEqual(["0", "2", "1"]);
    expect(scoped[0]).toMatchObject({
      matchSource: "recent",
      recap: "latest",
      updatedAt: "2026-12-05",
    });
    expect(index.search({ workspaceId: "b", workspaceIds: ["a"] })).toEqual([]);
    expect(index.search({ workspaceIds: [] })).toEqual([]);
  });

  test("searches recap-only sessions with short CJK, case folding and literal LIKE characters", () => {
    const { index } = setup();
    index.setRecap({ agentId: "one", workspaceId: "a", recap: "部署 SQLite 100% _测试" });
    index.setRecap({ agentId: "two", workspaceId: "b", recap: "SQLite" });
    for (const query of ["部署", "测", "sqlite 部署", "%", "_"]) {
      expect(index.search({ query })).toMatchObject([
        { agentId: "one", matchSource: "recap", snippet: "部署 SQLite 100% _测试" },
      ]);
    }
    expect(index.search({ query: "sqlite", workspaceIds: ["b"] })).toMatchObject([
      { agentId: "two" },
    ]);
  });

  test("omits the legacy watermark on a fresh database", () => {
    const { db } = setup();
    expect(db.read((sql) => sql.all("PRAGMA table_info(session_recall_state)"))).not.toContainEqual(
      expect.objectContaining({ name: "last_indexed_om_seq" }),
    );
  });

  test("reopens legacy state and retires only obsolete FTS documents on first backfill", async () => {
    const { dir, db, index, timeline } = setup();
    index.setRecap({ agentId: "kept", recap: "retained recap" });
    index.recordTopic({ agentId: "kept", seq: 1, title: "retained chapter", source: "manual" });
    db.write((sql) =>
      sql.exec(`
      ALTER TABLE session_recall_state ADD COLUMN last_indexed_om_seq INTEGER NOT NULL DEFAULT 0;
      UPDATE session_recall_state SET last_indexed_om_seq=47;
      INSERT INTO session_recall_fts(agent_id,source_kind,content) VALUES
        ('kept','om_observation','retired'), ('kept','om_reflection','retired');`),
    );
    index.dispose();
    await timeline.close();
    dbs.pop()!.close();
    const database = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [timelineSchema, sessionRecallSchema],
      logger,
    });
    dbs.push(database);
    const reopened = new SessionRecallIndex({
      database,
      timeline: createStoredAgentTimeline(database),
      logger,
    });
    const readSpy = vi.spyOn(database, "read");
    const writeSpy = vi.spyOn(database, "write");
    const backfill = reopened.backfillBatch();
    // Backfill yields before touching SQLite so daemon cold startup never blocks on FTS scans.
    expect(readSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    await backfill;
    expect(database.read((sql) => sql.all("SELECT source_kind FROM session_recall_fts"))).toEqual([
      { source_kind: "topic" },
    ]);
    expect(reopened.search({ query: "chapter" })).toMatchObject([
      { agentId: "kept", recap: "retained recap" },
    ]);
    reopened.setRecap({ agentId: "kept", recap: "updated" });
    reopened.setRecap({ agentId: "new", recap: "new" });
    expect(
      database.read((sql) =>
        sql.all("SELECT last_indexed_om_seq AS seq FROM session_recall_state ORDER BY agent_id"),
      ),
    ).toEqual([{ seq: 0 }, { seq: 0 }]);

    // Reopening a second time must skip FTS deletion writes because legacy watermarks are cleared.
    writeSpy.mockClear();
    const reopenedAgain = new SessionRecallIndex({
      database,
      timeline: createStoredAgentTimeline(database),
      logger,
    });
    await reopenedAgain.backfillBatch();
    expect(writeSpy).not.toHaveBeenCalled();
    reopenedAgain.dispose();
  });

  test("re-indexes manually renamed sessions even when timeline sequence is unchanged", async () => {
    const { timeline, index } = setup();
    await timeline.create({ agentId: "agent-rename" }, {});
    await timeline.append({ agentId: "agent-rename" }, [
      { item: { type: "user_message", text: "部署检查脚本说明" } },
    ]);

    await index.indexAgent("agent-rename", { workspaceId: "ws-r", title: "初始标题" });
    expect(index.search({ query: "初始标题" })).toHaveLength(1);

    // Rename without appending new timeline items.
    await index.indexAgent("agent-rename", { workspaceId: "ws-r", title: "手动改名后的会话" });
    expect(index.search({ query: "初始标题" })).toEqual([]);
    expect(index.search({ query: "手动改名" })).toMatchObject([
      { agentId: "agent-rename", matchSource: "title", snippet: "手动改名后的会话" },
    ]);
    // Mixed title + content query continues to match on the same timeline document.
    expect(index.search({ query: "手动改名 部署检查" })).toMatchObject([
      { agentId: "agent-rename", matchSource: "timeline" },
    ]);
    await expect(
      index.searchSessions({ query: "手动改名", workspaceIds: ["ws-r"] }),
    ).resolves.toMatchObject([{ agentId: "agent-rename", matchSource: "title" }]);

    // Session with no timeline messages yet is still searchable by title after rename.
    await index.indexAgent("agent-empty", { workspaceId: "ws-r", title: "空白重命名会话" });
    await expect(index.searchSessions({ query: "空白重命名" })).resolves.toMatchObject([
      { agentId: "agent-empty", matchSource: "title", snippet: "空白重命名会话" },
    ]);

    // Backfill recovers persisted renames on already-indexed sessions after restart.
    const recovered = await index.backfillBatch({
      resolveContext: (id) =>
        id === "agent-rename"
          ? { workspaceId: "ws-r", title: "重启恢复的新标题" }
          : { workspaceId: "ws-r", title: "空白重命名会话" },
    });
    expect(recovered).toEqual({ indexedAgents: 1, remainingAgents: 0 });
    expect(index.search({ query: "手动改名" })).toEqual([]);
    expect(index.search({ query: "重启恢复" })).toMatchObject([
      { agentId: "agent-rename", matchSource: "title", snippet: "重启恢复的新标题" },
    ]);
    // Second backfill sees matching indexed_title and performs zero work.
    await expect(
      index.backfillBatch({
        resolveContext: (id) =>
          id === "agent-rename"
            ? { workspaceId: "ws-r", title: "重启恢复的新标题" }
            : { workspaceId: "ws-r", title: "空白重命名会话" },
      }),
    ).resolves.toEqual({ indexedAgents: 0, remainingAgents: 0 });

    await timeline.close();
  });

  test("preserves superseded topic stages in search and recap", async () => {
    const { timeline, index } = setup();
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
    const { timeline, index } = setup();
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

  test("replaces the indexed prefix when an assistant row grows across batches", async () => {
    const { db, timeline, index } = setup();
    const scope = { agentId: "streamed" };
    await timeline.create(scope, {});
    for (const text of ["first", "second"]) {
      await timeline.append(scope, [{ item: { type: "assistant_message", text } }]);
      await index.indexAgent(scope.agentId);
    }
    expect(db.read((sql) => sql.all("SELECT seq, content FROM session_recall_fts"))).toEqual([
      { seq: 1, content: "firstsecond" },
    ]);
    await timeline.close();
  });

  test("retires rewound messages without losing earlier or replacement turns", async () => {
    const { timeline, index } = setup();
    const scope = { agentId: "rewound" };
    await timeline.create(scope, { epoch: "e" });
    const prompt = (messageId: string) => ({
      item: { type: "user_message" as const, text: messageId, messageId },
      turnId: messageId,
    });
    await timeline.append(scope, [prompt("retained"), prompt("discarded")]);
    await index.indexAgent(scope.agentId);
    expect(index.search({ query: "discarded" })).toHaveLength(1);
    const intent = await timeline.beginRewind(scope, "discarded");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await timeline.completeRewind(scope, intent.id);
    await index.backfillBatch();
    expect(index.search({ query: "discarded" })).toEqual([]);
    await timeline.append(scope, [prompt("replacement")]);
    await index.indexAgent(scope.agentId);
    for (const query of ["retained", "replacement"])
      expect(index.search({ query })).toHaveLength(1);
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
          return { rows: [], hasNewer: false, endSeq: null, retirements: [] };
        }
        return {
          rows: [nextRow],
          endSeq: nextRow.seqEnd,
          retirements: [],
          hasNewer: nextRow.seqEnd < totalRows,
        };
      },
    };

    const index = new SessionRecallIndex({
      database: db,
      timeline: stubTimeline as unknown as ConstructorParameters<
        typeof SessionRecallIndex
      >[0]["timeline"],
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
