import { describe, expect, it, vi } from "vitest";
import type { StreamItem } from "@/types/stream";
import type { TimelineItemTransform } from "./model";
import {
  groupAdjacentPluginItems,
  mergeGroupedPluginTailAndHead,
  projectPluginTimelineItems,
} from "./projection";

function thought(text: string, status: "loading" | "ready" = "loading"): StreamItem {
  return {
    kind: "thought",
    id: "thought-1",
    text,
    status,
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("plugin timeline projection", () => {
  it.each(["message", "finished", "errored", "permission-required", "closed"] as const)(
    "preserves immutable agent-message provenance for %s cards",
    (event) => {
      const agentMessage = {
        event,
        sender: { id: "remote::reviewer", title: "QA question-timing #7014/#7000/#6809" },
        text: "The original message, including **Markdown**.",
      };
      const source: StreamItem = {
        kind: "tool_call",
        id: "message-1",
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            callId: "delivery-1",
            name: "agent_message",
            status: "completed",
            error: null,
            detail: { type: "plain_text", text: agentMessage.text, icon: "bot" },
            agentMessage,
          },
        },
      };
      const inspect: TimelineItemTransform = ({ item }) => {
        expect(item.type).toBe("tool_call");
        if (item.type !== "tool_call") throw new Error("Expected a tool call");
        expect(item.agentMessage).toEqual(agentMessage);
        expect(item.agentMessage).not.toBe(agentMessage);
        expect(Object.isFrozen(item.agentMessage)).toBe(true);
        expect(Object.isFrozen(item.agentMessage?.sender)).toBe(true);
        return undefined;
      };
      expect(projectPluginTimelineItems([source], inspect)).toEqual([source]);
      expect(Object.isFrozen(agentMessage.sender)).toBe(false);
    },
  );

  it("passes tool-call metadata to timeline transformers", () => {
    const source: StreamItem = {
      kind: "tool_call",
      id: "tool-intent",
      timestamp: new Date(0),
      payload: {
        source: "agent",
        data: {
          provider: "omp",
          callId: "call-1",
          name: "bash",
          status: "running",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          metadata: { intent: "Inspect files" },
        },
      },
    };
    const seen: unknown[] = [];
    const transform: TimelineItemTransform = ({ item }) => {
      if (item.type === "tool_call") seen.push(item.metadata?.intent);
      return undefined;
    };

    projectPluginTimelineItems([source], transform);

    expect(seen).toEqual(["Inspect files"]);
  });

  it("keeps repeated plugin output IDs distinct across source messages", () => {
    const transform: TimelineItemTransform = ({ item }) => [
      {
        type: "plugin",
        id: "part-0",
        pluginId: "split",
        kind: "part",
        version: 1,
        data: { text: item.type === "assistant_message" ? item.text : "" },
      },
    ];
    const first: StreamItem = {
      kind: "assistant_message",
      id: "message-1",
      text: "Short",
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
    };
    const second: StreamItem = { ...first, id: "message-2", text: "A much longer reply" };
    const rows = projectPluginTimelineItems([first, second], transform);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    expect(rows).toMatchObject([
      { source: { id: "message-1" }, pluginItemId: "part-0", data: { text: "Short" } },
      {
        source: { id: "message-2" },
        pluginItemId: "part-0",
        data: { text: "A much longer reply" },
      },
    ]);
    const updated = projectPluginTimelineItems(
      [{ ...second, text: "Updated reply" }],
      transform,
      "streaming",
    );
    expect(updated[0].id).toBe(rows[1].id);
    const completed = projectPluginTimelineItems([{ ...second, text: "Final reply" }], transform);
    expect(completed[0].id).toBe(rows[1].id);
    const prepended = projectPluginTimelineItems(
      [{ ...first, id: "older-message" }, first, second],
      transform,
    );
    expect(prepended.slice(1).map((row) => row.id)).toEqual(rows.map((row) => row.id));
  });

  it("keeps source and output ID separators unambiguous", () => {
    const rows = projectPluginTimelineItems(
      [
        { ...thought("First"), id: "message/a" },
        { ...thought("Second"), id: "message" },
      ],
      ({ sourceId }) => [
        {
          type: "plugin",
          id: sourceId === "message/a" ? "b" : "a/b",
          pluginId: "split",
          kind: "part",
          version: 1,
          data: null,
        },
      ],
    );
    expect(rows[0].id).not.toBe(rows[1].id);
  });

  it("does not expose mutable tool detail from stream state", () => {
    const detail = { type: "read" as const, filePath: "/repo/original.ts" };
    const source: StreamItem = {
      kind: "tool_call",
      id: "tool-1",
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          callId: "call-1",
          name: "Read",
          status: "completed",
          error: null,
          detail,
        },
      },
    };
    const mutateDetail: TimelineItemTransform = ({ item }) => {
      if (item.type === "tool_call" && item.detail.type === "read") {
        item.detail.filePath = "/repo/mutated.ts";
      }
      return undefined;
    };

    expect(() => projectPluginTimelineItems([source], mutateDetail)).toThrow(TypeError);
    expect(detail.filePath).toBe("/repo/original.ts");
  });

  it("projects a streaming reasoning row from its first delta", () => {
    const transform: TimelineItemTransform = vi.fn(({ item, phase, sourceId }) => [
      {
        type: "plugin" as const,
        id: `${sourceId}/0`,
        pluginId: "inline-thinking",
        kind: "reasoning",
        version: 1,
        data: { text: item.type === "reasoning" ? item.text : "", phase },
      },
    ]);

    expect(projectPluginTimelineItems([thought("First")], transform)).toMatchObject([
      {
        kind: "plugin",
        source: { kind: "thought", id: "thought-1" },
        pluginItemId: "thought-1/0",
        data: { text: "First", phase: "streaming" },
      },
    ]);
  });

  it("memoizes projection on the source row reference", () => {
    const source = thought("Stable");
    const transform: TimelineItemTransform = vi.fn(() => undefined);
    projectPluginTimelineItems([source], transform);
    projectPluginTimelineItems([source], transform);

    expect(transform).toHaveBeenCalledOnce();
  });

  it("preserves whether a notification row came from an agent error or a notice", () => {
    const transform: TimelineItemTransform = vi.fn(() => undefined);
    const timestamp = new Date("2026-01-01T00:00:00.000Z");

    projectPluginTimelineItems(
      [
        {
          kind: "notification",
          sourceType: "error",
          id: "error-1",
          level: "error",
          message: "Agent failed",
          timestamp,
        },
        {
          kind: "notification",
          sourceType: "notification",
          id: "notice-1",
          level: "error",
          message: "Extension reported an error",
          timestamp,
        },
      ],
      transform,
    );

    expect(transform).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ item: { type: "error", message: "Agent failed" } }),
    );
    expect(transform).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        item: {
          type: "notification",
          level: "error",
          message: "Extension reported an error",
        },
      }),
    );
  });

  it("reprojects when streaming produces a new source row", () => {
    const transform: TimelineItemTransform = vi.fn(() => undefined);
    projectPluginTimelineItems([thought("First")], transform);
    projectPluginTimelineItems([thought("First second")], transform);

    expect(transform).toHaveBeenCalledTimes(2);
  });

  it("filters and explodes source rows", () => {
    const source = thought("Split", "ready");
    const exploded = projectPluginTimelineItems([source], ({ sourceId }) => [
      {
        type: "plugin",
        id: `${sourceId}/left`,
        pluginId: "split",
        kind: "part",
        version: 1,
        data: { side: "left" },
      },
      {
        type: "plugin",
        id: `${sourceId}/right`,
        pluginId: "split",
        kind: "part",
        version: 1,
        data: { side: "right" },
      },
    ]);
    const filtered = projectPluginTimelineItems([source], () => []);

    expect(exploded).toMatchObject([
      { source: { id: "thought-1" }, pluginItemId: "thought-1/left" },
      { source: { id: "thought-1" }, pluginItemId: "thought-1/right" },
    ]);
    expect(new Set(exploded.map((item) => item.id)).size).toBe(2);
    expect(filtered).toEqual([]);
  });

  it("groups consecutive plugin items declaring matching __paseoGroup descriptors", () => {
    const t1 = new Date("2026-01-01T00:00:01.000Z");
    const t2 = new Date("2026-01-01T00:00:02.000Z");
    const t3 = new Date("2026-01-01T00:00:03.000Z");
    const makeSource = (id: string, name: string, timestamp: Date): StreamItem => ({
      kind: "tool_call",
      id,
      timestamp,
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: id,
          name,
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      },
    });
    const makeTool = (id: string, name: string, timestamp: Date): StreamItem => ({
      kind: "plugin",
      id: `beautiful-chat/${id}/0`,
      source: makeSource(id, name, timestamp),
      timestamp,
      pluginId: "beautiful-chat",
      pluginItemId: `${id}/0`,
      itemKind: "omp-tool-call",
      version: 1,
      data: {
        name,
        status: "completed",
        __paseoGroup: { kind: "omp-activity-group", version: 1, key: "activity" },
      },
    });
    const userMsg: StreamItem = {
      kind: "user_message",
      id: "u1",
      text: "hello",
      timestamp: t2,
    };

    const grouped = groupAdjacentPluginItems([
      makeTool("tool-1", "read_file", t1),
      makeTool("tool-2", "run_command", t2),
      userMsg,
      makeTool("tool-3", "edit_file", t3),
    ]);

    expect(grouped.items).toHaveLength(3);
    expect(grouped.items[0]).toMatchObject({
      kind: "plugin",
      id: "beautiful-chat/group:tool-1",
      source: { id: "tool-1", kind: "tool_call" },
      itemKind: "omp-activity-group",
      data: {
        groupKey: "activity",
        isTail: false,
        entries: [
          {
            sourceId: "tool-1",
            kind: "omp-tool-call",
            data: { name: "read_file", status: "completed" },
          },
          {
            sourceId: "tool-2",
            kind: "omp-tool-call",
            data: { name: "run_command", status: "completed" },
          },
        ],
      },
    });
    expect(grouped.items[1]).toBe(userMsg);
    expect(grouped.items[2]).toMatchObject({
      id: "beautiful-chat/group:tool-3",
      data: { isTail: true },
    });
    expect(grouped.hostIdByMemberId.get("tool-2")).toBe("beautiful-chat/group:tool-1");
  });

  it("merges streaming head items into a matching trailing grouped tail item", () => {
    const t1 = new Date("2026-01-01T00:00:01.000Z");
    const t2 = new Date("2026-01-01T00:00:02.000Z");
    const makeSource = (
      id: string,
      name: string,
      status: "completed" | "running",
      timestamp: Date,
    ): StreamItem => ({
      kind: "tool_call",
      id,
      timestamp,
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: id,
          name,
          status,
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      },
    });
    const tail = groupAdjacentPluginItems([
      {
        kind: "plugin",
        id: "beautiful-chat/tool-1/0",
        source: makeSource("tool-1", "read_file", "completed", t1),
        timestamp: t1,
        pluginId: "beautiful-chat",
        pluginItemId: "tool-1/0",
        itemKind: "omp-tool-call",
        version: 1,
        data: {
          name: "read_file",
          status: "completed",
          __paseoGroup: { kind: "omp-activity-group", version: 1, key: "activity" },
        },
      },
    ]).items;
    const head: StreamItem[] = [
      {
        kind: "plugin",
        id: "beautiful-chat/tool-2/0",
        source: makeSource("tool-2", "run_command", "running", t2),
        timestamp: t2,
        pluginId: "beautiful-chat",
        pluginItemId: "tool-2/0",
        itemKind: "omp-tool-call",
        version: 1,
        data: {
          name: "run_command",
          status: "running",
          __paseoGroup: { kind: "omp-activity-group", version: 1, key: "activity" },
        },
      },
    ];

    const merged = mergeGroupedPluginTailAndHead({ tail, head });
    expect(merged.head).toHaveLength(0);
    expect(merged.tail).toHaveLength(1);
    expect(merged.tail[0]).toMatchObject({
      id: "beautiful-chat/group:tool-1",
      data: {
        isTail: true,
        entries: [
          { sourceId: "tool-1", data: { name: "read_file" } },
          { sourceId: "tool-2", data: { name: "run_command", status: "running" } },
        ],
      },
    });
  });

  it("records endedAt when a group is sealed by a same-turn item, and omits it across user turns", () => {
    const t1 = new Date("2026-01-01T00:00:01.000Z");
    const t2 = new Date("2026-01-01T00:00:15.000Z");
    const t3 = new Date("2026-01-01T00:00:20.000Z");
    const tNextHour = new Date("2026-01-01T01:00:00.000Z");

    const makeTool = (id: string, timestamp: Date, turnId?: string): StreamItem => ({
      kind: "plugin",
      id: `lumen/${id}/0`,
      source: {
        kind: "tool_call",
        id,
        timestamp,
        ...(turnId ? { turnId } : {}),
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            callId: id,
            name: "read_file",
            status: "completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
          },
        },
      },
      timestamp,
      ...(turnId ? { turnId } : {}),
      pluginId: "lumen",
      pluginItemId: `${id}/0`,
      itemKind: "lumen-tool-call",
      version: 1,
      data: {
        name: "read_file",
        status: "completed",
        __paseoGroup: { kind: "lumen-step-trail", version: 1, key: "step-trail" },
      },
    });

    const assistantReply: StreamItem = {
      kind: "assistant_message",
      id: "a1",
      text: "Done.",
      timestamp: t2,
      turnId: "turn-1",
    };
    const nextUserMsg: StreamItem = {
      kind: "user_message",
      id: "u2",
      text: "Next question an hour later",
      timestamp: tNextHour,
      turnId: "turn-2",
    };

    const grouped = groupAdjacentPluginItems([
      makeTool("tool-1", t1, "turn-1"),
      assistantReply,
      makeTool("tool-2", t3, "turn-1"),
      nextUserMsg,
    ]);

    expect(grouped.items[0]).toMatchObject({
      id: "lumen/group:tool-1",
      data: { isTail: false, endedAt: t2.getTime() },
    });
    expect((grouped.items[2] as Extract<StreamItem, { kind: "plugin" }>).data).not.toHaveProperty(
      "endedAt",
    );

    // Sealing a trailing tail group when a same-turn assistant reply arrives in head
    const openTail = groupAdjacentPluginItems([makeTool("tool-3", t1, "turn-1")]).items;
    const sealed = mergeGroupedPluginTailAndHead({ tail: openTail, head: [assistantReply] });
    expect(sealed.tail[0]).toMatchObject({
      id: "lumen/group:tool-3",
      data: { isTail: false, endedAt: t2.getTime() },
    });
  });

  it("keeps the replaced reply on every card it was split into", () => {
    const source: StreamItem = {
      kind: "assistant_message",
      id: "assistant-1",
      messageId: "provider-msg-1",
      timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
      turnId: "turn-1",
      text: 'Summary\n\n```ui\nCard("Hi", [])\n```',
      timestamp: new Date("2026-01-01T00:00:02.000Z"),
    };
    const split: TimelineItemTransform = ({ sourceId }) => [
      {
        type: "plugin",
        id: `${sourceId}/text`,
        pluginId: "genui",
        kind: "genui-text",
        version: 1,
        data: { part: "text" },
      },
      {
        type: "plugin",
        id: `${sourceId}/card`,
        pluginId: "genui",
        kind: "genui-block",
        version: 1,
        data: { part: "card" },
      },
    ];
    const projected = projectPluginTimelineItems([source], split);

    expect(projected).toMatchObject([
      {
        kind: "plugin",
        pluginItemId: "assistant-1/text",
        timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
        turnId: "turn-1",
      },
      {
        kind: "plugin",
        pluginItemId: "assistant-1/card",
        timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
        turnId: "turn-1",
      },
    ]);
    expect(projected.map((item) => item.kind === "plugin" && item.source)).toEqual([
      source,
      source,
    ]);
  });
});
