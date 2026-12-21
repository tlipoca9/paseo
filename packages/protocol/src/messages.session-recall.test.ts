import { describe, expect, test } from "vitest";
import {
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

describe("session recall protocol messages", () => {
  test("parses search_session_recall_request and search_session_recall_response", () => {
    const request = SessionInboundMessageSchema.parse({
      type: "search_session_recall_request",
      requestId: "req-recall-1",
      query: "主题切换",
      limit: 20,
      includeArchived: true,
      workspaceId: "ws-1",
    });
    const response = SessionOutboundMessageSchema.parse({
      type: "search_session_recall_response",
      payload: {
        requestId: "req-recall-1",
        hits: [
          {
            agentId: "agent-1",
            workspaceId: "ws-1",
            title: "Warm Studio 主题重构",
            workspaceName: "paseo",
            projectName: "paseo",
            matchSource: "timeline",
            snippet: "讨论了主题切换与字体回退策略",
            matchSeq: 12,
            recap: "完成了主题 Token 对齐并验证了暗色模式。",
            topics: [
              {
                seq: 1,
                title: "Warm Studio 主题重构",
                source: "living",
                createdAt: "2026-12-20T10:00:00.000Z",
              },
            ],
            updatedAt: "2026-12-20T10:05:00.000Z",
            archived: false,
          },
        ],
      },
    });

    expect(request.type).toBe("search_session_recall_request");
    expect(response.type).toBe("search_session_recall_response");
  });

  test("parses get_session_recap_request and get_session_recap_response", () => {
    const request = SessionInboundMessageSchema.parse({
      type: "get_session_recap_request",
      requestId: "req-recap-1",
      workspaceId: "ws-1",
      agentId: "agent-1",
    });
    const response = SessionOutboundMessageSchema.parse({
      type: "get_session_recap_response",
      payload: {
        requestId: "req-recap-1",
        agentId: "agent-1",
        workspaceId: "ws-1",
        title: "FTS5 Recall Index",
        recap: "Implemented local FTS5 trigram recall index and OM reader.",
        topics: [
          {
            seq: 1,
            title: "FTS5 Recall Index",
            createdAt: "2026-12-20T10:00:00.000Z",
          },
        ],
        latestActivityAt: "2026-12-20T10:15:00.000Z",
      },
    });

    expect(request.type).toBe("get_session_recap_request");
    expect(response.type).toBe("get_session_recap_response");
  });
});
