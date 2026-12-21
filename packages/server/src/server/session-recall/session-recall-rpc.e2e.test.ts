import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "paseo-recall-e2e-"));
}

describe("daemon E2E - session recall RPCs", () => {
  let ctx: DaemonTestContext;
  let cwd: string;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
    cwd = tmpCwd();
  });

  afterEach(async () => {
    await ctx.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  });

  test("searchSessionRecall and getSessionRecap work end-to-end over DaemonClient", async () => {
    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd,
      title: "FTS5 记忆检索测试",
    });

    await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "user_message",
      text: "请帮我实现本地 SQLite 主题与日志检索功能",
    });
    await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "已完成 FTS5 trigram 索引以及 2 字中文降级查询。",
    });

    ctx.daemon.daemon.sessionRecallIndex.recordTopic({
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      seq: 1,
      title: "本地检索设计",
      source: "living",
    });
    ctx.daemon.daemon.sessionRecallIndex.setRecap({
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      recap: "实现了 FTS5 trigram 会话记忆检索并验证通过。",
    });

    // Search with 2-char Chinese fallback
    const zh2 = await ctx.client.searchSessionRecall({ query: "日志" });
    expect(zh2.hits).toHaveLength(1);
    expect(zh2.hits[0]?.agentId).toBe(agent.id);
    expect(zh2.hits[0]?.title).toBe("FTS5 记忆检索测试");
    expect(zh2.hits[0]?.recap).toBe("实现了 FTS5 trigram 会话记忆检索并验证通过。");
    expect(zh2.hits[0]?.topics.map((t) => t.title)).toEqual(["本地检索设计"]);

    // Search with >= 3-char English FTS5 trigram
    const en = await ctx.client.searchSessionRecall({ query: "trigram" });
    expect(en.hits).toHaveLength(1);
    expect(en.hits[0]?.agentId).toBe(agent.id);
    expect(en.hits[0]?.matchSeq).toBe(2);

    // Fetch recap by agentId and by workspaceId
    const recapByAgent = await ctx.client.getSessionRecap({ agentId: agent.id });
    expect(recapByAgent.agentId).toBe(agent.id);
    expect(recapByAgent.title).toBe("FTS5 记忆检索测试");
    expect(recapByAgent.recap).toBe("实现了 FTS5 trigram 会话记忆检索并验证通过。");
    expect(recapByAgent.topics).toHaveLength(1);

    if (agent.workspaceId) {
      const recapByWorkspace = await ctx.client.getSessionRecap({
        workspaceId: agent.workspaceId,
      });
      expect(recapByWorkspace.agentId).toBe(agent.id);
      expect(recapByWorkspace.recap).toBe("实现了 FTS5 trigram 会话记忆检索并验证通过。");
    }
  });
});
