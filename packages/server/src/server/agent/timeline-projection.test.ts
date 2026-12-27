import { selectProjectedTimelinePage } from "./test-utils/timeline-page-reference.js";
import { describe, expect, test } from "vitest";

import type { AgentTimelineRow } from "./agent-manager.js";
import {
  TimelineProjection,
  isAdaptiveVisibleTimelineRow,
  projectTimelineRows,
  selectTimelineWindowByProjectedLimit,
} from "./timeline-projection.js";
import { resolveTimelinePagePlan } from "./timeline/internal/fetch-page.js";

describe("projectTimelineRows", () => {
  test("merges adjacent assistant chunks in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Hel" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "lo" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "user_message", text: "next" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({
      type: "assistant_message",
      text: "Hello",
    });
    expect(projected[0]?.seqStart).toBe(1);
    expect(projected[0]?.seqEnd).toBe(2);
    expect(projected[0]?.sourceSeqRanges).toEqual([{ startSeq: 1, endSeq: 2 }]);
    expect(projected[0]?.collapsed).toContain("assistant_merge");
  });

  test("merges adjacent assistant chunks with the same message id in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Hel", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "lo", messageId: "msg-1" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(1);
    expect(projected[0]?.item).toEqual({
      type: "assistant_message",
      text: "Hello",
      messageId: "msg-1",
    });
  });

  test("keeps one assistant message whole when a steering user message lands mid-stream", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "user_message", text: "keep going" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected.map((entry) => entry.item)).toEqual([
      { type: "assistant_message", text: "with the uncommitted changes.", messageId: "msg-1" },
      { type: "user_message", text: "keep going" },
    ]);
  });

  test("keeps text written after a tool call below it when both share a message id", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Let me check.", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "completed",
          detail: { type: "unknown", input: null, output: null },
          error: null,
        },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "Found it.", messageId: "msg-1" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected.map((entry) => entry.item.type)).toEqual([
      "assistant_message",
      "tool_call",
      "assistant_message",
    ]);
  });

  test("keeps adjacent assistant chunks with different message ids separate in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "First answer.", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "Second answer.", messageId: "msg-2" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({
      type: "assistant_message",
      text: "First answer.",
      messageId: "msg-1",
    });
    expect(projected[1]?.item).toEqual({
      type: "assistant_message",
      text: "Second answer.",
      messageId: "msg-2",
    });
  });

  test("merges adjacent reasoning chunks in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "reasoning", text: "Step " },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "reasoning", text: "by step" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "done" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({ type: "reasoning", text: "Step by step" });
    expect(projected[0]?.collapsed).toContain("reasoning_merge");
  });

  test("collapses tool lifecycle by callId and reports exact source seq ranges", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          metadata: { intent: "Inspect files" },
          status: "running",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: null,
          },
        },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "working" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: { stdout: "/tmp" },
          },
        },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    const tool = projected[0];
    expect(tool?.item.type).toBe("tool_call");
    if (tool?.item.type === "tool_call") {
      expect(tool.item.status).toBe("completed");
      expect(tool.item.callId).toBe("call_1");
      expect(tool.item.metadata).toEqual({ intent: "Inspect files" });
    }
    expect(tool?.sourceSeqRanges).toEqual([
      { startSeq: 1, endSeq: 1 },
      { startSeq: 3, endSeq: 3 },
    ]);
    expect(tool?.collapsed).toContain("tool_lifecycle");
  });

  test("replaces plugin rows with the same identity across turns", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        turnId: "turn-1",
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "plugin",
          id: "review-1",
          pluginId: "review",
          kind: "review",
          version: 1,
          data: { status: "running" },
        },
      },
      {
        seq: 2,
        turnId: "turn-2",
        timestamp: "2026-02-13T00:00:00.100Z",
        item: {
          type: "plugin",
          id: "review-1",
          pluginId: "review",
          kind: "review",
          version: 1,
          data: { status: "complete" },
        },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(1);
    expect(projected[0]?.item).toEqual(rows[1]?.item);
    expect(projected[0]?.turnId).toBe("turn-2");
    expect(projected[0]?.sourceSeqRanges).toEqual([{ startSeq: 1, endSeq: 2 }]);
    expect(projected[0]?.collapsed).toContain("identity");
  });

  test("collapses cumulative user_message snapshots with the same messageId in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "user_message", text: "/goal", messageId: "user_message_chunk:168" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: {
          type: "user_message",
          text: "/goal LOOP\n\n1. Fix the bug",
          messageId: "user_message_chunk:168",
        },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "user_message", text: "follow-up", messageId: "user_message_chunk:169" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({
      type: "user_message",
      text: "/goal LOOP\n\n1. Fix the bug",
      messageId: "user_message_chunk:168",
    });
    expect(projected[0]?.seqStart).toBe(1);
    expect(projected[0]?.seqEnd).toBe(2);
    expect(projected[0]?.sourceSeqRanges).toEqual([{ startSeq: 1, endSeq: 2 }]);
    expect(projected[0]?.collapsed).toContain("identity");
    expect(projected[1]?.item).toEqual({
      type: "user_message",
      text: "follow-up",
      messageId: "user_message_chunk:169",
    });

    const page = selectProjectedTimelinePage({ rows, direction: "tail", limit: 10 });
    expect(page.entries.map((entry) => entry.item)).toEqual([
      {
        type: "user_message",
        text: "/goal LOOP\n\n1. Fix the bug",
        messageId: "user_message_chunk:168",
      },
      {
        type: "user_message",
        text: "follow-up",
        messageId: "user_message_chunk:169",
      },
    ]);
  });

  test("keeps user_message rows separate across turns or without messageId", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        turnId: "turn-1",
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "user_message", text: "first", messageId: "shared-id" },
      },
      {
        seq: 2,
        turnId: "turn-2",
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "user_message", text: "second", messageId: "shared-id" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "user_message", text: "anon 1" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.300Z",
        item: { type: "user_message", text: "anon 2" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected.map((entry) => entry.item)).toEqual([
      { type: "user_message", text: "first", messageId: "shared-id" },
      { type: "user_message", text: "second", messageId: "shared-id" },
      { type: "user_message", text: "anon 1" },
      { type: "user_message", text: "anon 2" },
    ]);
  });

  test("returns canonical rows unchanged in canonical mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 10,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "A" },
      },
      {
        seq: 11,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "B" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "canonical" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual(rows[0]?.item);
    expect(projected[1]?.item).toEqual(rows[1]?.item);
    expect(projected[0]?.collapsed).toEqual([]);
    expect(projected[1]?.collapsed).toEqual([]);
  });
});

describe("selectTimelineWindowByProjectedLimit", () => {
  test("tail limit selects canonical rows for the latest projected entries", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Hel" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.010Z",
        item: { type: "assistant_message", text: "lo" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.020Z",
        item: { type: "user_message", text: "next" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.030Z",
        item: { type: "assistant_message", text: "Wor" },
      },
      {
        seq: 5,
        timestamp: "2026-02-13T00:00:00.040Z",
        item: { type: "assistant_message", text: "ld" },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "tail",
      limit: 1,
    });

    expect(selected.minSeq).toBe(4);
    expect(selected.maxSeq).toBe(5);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([4, 5]);
    expect(selected.projectedEntries).toHaveLength(1);
    expect(selected.projectedEntries[0]?.item).toEqual({
      type: "assistant_message",
      text: "World",
    });
  });

  test("after limit selects canonical rows for the earliest projected entries", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 10,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "A" },
      },
      {
        seq: 11,
        timestamp: "2026-02-13T00:00:00.010Z",
        item: { type: "assistant_message", text: "B" },
      },
      {
        seq: 12,
        timestamp: "2026-02-13T00:00:00.020Z",
        item: { type: "user_message", text: "u1" },
      },
      {
        seq: 13,
        timestamp: "2026-02-13T00:00:00.030Z",
        item: { type: "user_message", text: "u2" },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "after",
      limit: 2,
    });

    expect(selected.minSeq).toBe(10);
    expect(selected.maxSeq).toBe(12);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([10, 11, 12]);
    expect(selected.projectedEntries).toHaveLength(2);
  });

  test("uses max seqEnd across selected projected entries when tool lifecycle seqEnd is non-monotonic", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "running",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: null,
          },
        },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "working" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: { stdout: "/tmp" },
          },
        },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "tail",
      limit: 2,
    });

    expect(selected.projectedEntries).toHaveLength(2);
    expect(selected.minSeq).toBe(1);
    expect(selected.maxSeq).toBe(3);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([1, 2, 3]);
  });

  test("expands projected entries for overlapping seq ranges", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "running",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: null,
          },
        },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "work" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "ing" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.300Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: { stdout: "/tmp" },
          },
        },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "after",
      limit: 1,
    });

    expect(selected.minSeq).toBe(1);
    expect(selected.maxSeq).toBe(4);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(selected.projectedEntries).toHaveLength(2);
    expect(selected.projectedEntries.map((entry) => entry.item.type)).toEqual([
      "tool_call",
      "assistant_message",
    ]);
  });

  test("before direction selects the latest projected entries from the earlier window", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "a" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "b" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "user_message", text: "u1" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.300Z",
        item: { type: "user_message", text: "u2" },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "before",
      limit: 1,
    });

    expect(selected.minSeq).toBe(4);
    expect(selected.maxSeq).toBe(4);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([4]);
    expect(selected.projectedEntries).toHaveLength(1);
    expect(selected.projectedEntries[0]?.item).toEqual({
      type: "user_message",
      text: "u2",
    });
  });

  test("tail limit treats a repeated running tool call as one projected item", () => {
    const rows: AgentTimelineRow[] = [
      ...Array.from({ length: 6 }, (_, index) => ({
        seq: index + 1,
        timestamp: `2026-02-13T00:00:00.00${index}Z`,
        item: { type: "assistant_message" as const, text: `old ${index}` },
      })),
      ...Array.from({ length: 20 }, (_, index) => ({
        seq: index + 7,
        timestamp: `2026-02-13T00:00:01.0${index}Z`,
        item: {
          type: "tool_call" as const,
          callId: "call_1",
          name: "shell",
          status: "running" as const,
          error: null,
          detail: {
            type: "unknown" as const,
            input: { cmd: "sleep 10" },
            output: { progress: index },
          },
        },
      })),
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "tail",
      limit: 100,
    });

    const tools = selected.projectedEntries.filter((entry) => entry.item.type === "tool_call");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.collapsed).toContain("tool_lifecycle");
    expect(selected.projectedEntries).toHaveLength(2);
  });
});

describe("selectProjectedTimelinePage", () => {
  function toolRow(seq: number, status: "running" | "completed"): AgentTimelineRow {
    return {
      seq,
      timestamp: new Date(1000 + seq).toISOString(),
      item: {
        type: "tool_call",
        callId: "call_1",
        name: "shell",
        status,
        error: null,
        detail: {
          type: "unknown",
          input: { cmd: "sleep 10" },
          output: status === "completed" ? { stdout: "done" } : null,
        },
      },
    };
  }

  test("whole-turn pages extend past the soft target and keep prompt jumps whole", () => {
    const rows: AgentTimelineRow[] = Array.from({ length: 125 }, (_, index) => ({
      seq: index + 1,
      timestamp: new Date(1000 + index).toISOString(),
      turnId: ["short", "long", "latest"][Number(index >= 3) + Number(index >= 123)],
      item: {
        type: "tool_call",
        callId: `tool-${index}`,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
      },
    }));
    const tail = selectProjectedTimelinePage({
      rows,
      direction: "tail",
      limit: 40,
      wholeTurns: true,
    });
    expect(tail.entries.map((entry) => entry.seqStart)).toEqual(
      rows.slice(3).map((row) => row.seq),
    );
    expect(tail).toMatchObject({ startSeq: 4, endSeq: 125, hasOlder: true, hasNewer: false });
    const before = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 124,
      limit: 40,
      wholeTurns: true,
    });
    expect(before.entries.map((entry) => entry.seqStart)).toEqual(
      rows.slice(3, 123).map((row) => row.seq),
    );
    expect(before.endSeq).toBe(123);
    const older = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 4,
      limit: 40,
      wholeTurns: true,
    });
    expect(older.entries.map((entry) => entry.seqStart)).toEqual([1, 2, 3]);
    expect(older.hasOlder).toBe(false);
    const jump = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 70,
      limit: 40,
      wholeTurns: true,
    });
    expect(jump.entries.map((entry) => entry.seqStart)).toEqual(
      rows.slice(3, 123).map((row) => row.seq),
    );
    expect(jump).toMatchObject({ startSeq: 4, endSeq: 123, hasOlder: true, hasNewer: true });
    const nearPreviousPrompt = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 10,
      limit: 40,
      wholeTurns: true,
    });
    expect(nearPreviousPrompt).toMatchObject({ startSeq: 1, endSeq: 123 });
    expect(
      selectProjectedTimelinePage({ rows, direction: "tail", limit: 40 }).entries,
    ).toHaveLength(40);
  });

  test("whole-turn pages share short runs and use the same deterministic legacy triggers", () => {
    const rows: AgentTimelineRow[] = Array.from({ length: 24 }, (_, index) => ({
      seq: index + 1,
      timestamp: new Date(1000 + index).toISOString(),
      item:
        index % 2 === 0
          ? { type: "user_message", text: `prompt-${index}` }
          : { type: "assistant_message", text: `reply-${index}` },
    }));
    const page = selectProjectedTimelinePage({
      rows,
      direction: "tail",
      limit: 7,
      wholeTurns: true,
    });
    expect(page.entries.map((entry) => entry.seqStart)).toEqual([17, 18, 19, 20, 21, 22, 23, 24]);
    expect(
      selectProjectedTimelinePage({ rows, direction: "tail", limit: 0, wholeTurns: true }).entries,
    ).toHaveLength(24);
    rows.push({
      ...toolRow(25, "completed"),
      item: { ...toolRow(25, "completed").item, name: "heartbeat" } as AgentTimelineRow["item"],
    });
    rows.push({
      seq: 26,
      timestamp: new Date().toISOString(),
      item: { type: "assistant_message", text: "awake" },
    });
    expect(
      selectProjectedTimelinePage({
        rows,
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      }).entries.map((entry) => entry.seqStart),
    ).toEqual([25, 26]);
  });

  test("whole-turn tails close interleaved source coverage without changing forward catch-up", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: new Date(1).toISOString(),
        turnId: "first",
        item: { type: "user_message", text: "go" },
      },
      { ...toolRow(2, "running"), turnId: "first" },
      {
        seq: 3,
        timestamp: new Date(3).toISOString(),
        turnId: "second",
        item: { type: "user_message", text: "next" },
      },
      {
        seq: 4,
        timestamp: new Date(4).toISOString(),
        turnId: "second",
        item: { type: "assistant_message", text: "done" },
      },
      { ...toolRow(5, "completed"), turnId: "first" },
    ];
    expect(
      selectProjectedTimelinePage({ rows, direction: "tail", limit: 1, wholeTurns: true }),
    ).toMatchObject({
      startSeq: 1,
      endSeq: 5,
      hasOlder: false,
      hasNewer: false,
    });
    expect(
      selectProjectedTimelinePage({
        rows,
        direction: "after",
        cursorSeq: 2,
        limit: 1,
        wholeTurns: true,
      }),
    ).toEqual(selectProjectedTimelinePage({ rows, direction: "after", cursorSeq: 2, limit: 1 }));
  });

  test("tail page returns full projected items instead of tool lifecycle deltas", () => {
    const rows: AgentTimelineRow[] = [
      { seq: 1, timestamp: "2026-02-13T00:00:00.000Z", item: { type: "user_message", text: "go" } },
      ...Array.from({ length: 120 }, (_, index) => toolRow(index + 2, "running")),
    ];

    const page = selectProjectedTimelinePage({ rows, direction: "tail", limit: 100 });

    expect(page.entries.map((entry) => entry.item.type)).toEqual(["user_message", "tool_call"]);
    expect(page.entries[1]?.collapsed).toContain("tool_lifecycle");
    expect(page.entries[1]?.sourceSeqRanges).toEqual([{ startSeq: 2, endSeq: 121 }]);
    expect(page.startSeq).toBe(1);
    expect(page.endSeq).toBe(121);
    expect(page.hasNewer).toBe(false);
  });

  test("after page includes a full projected tool item when only its update is new", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(10, "running"),
      {
        seq: 11,
        timestamp: "2026-02-13T00:00:00.011Z",
        item: { type: "assistant_message", text: "working" },
      },
      toolRow(250, "completed"),
    ];

    const page = selectProjectedTimelinePage({
      rows,
      direction: "after",
      cursorSeq: 249,
      limit: 100,
    });

    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.item.type).toBe("tool_call");
    expect(page.entries[0]?.seqStart).toBe(10);
    expect(page.entries[0]?.seqEnd).toBe(250);
    expect(page.entries[0]?.sourceSeqRanges).toEqual([
      { startSeq: 10, endSeq: 10 },
      { startSeq: 250, endSeq: 250 },
    ]);
    expect(page.startSeq).toBe(250);
    expect(page.endSeq).toBe(250);
  });

  test("after page cursor advances only through contiguously covered seqs", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(1, "running"),
      ...Array.from({ length: 498 }, (_, index) => ({
        seq: index + 2,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `middle ${index + 2}` },
      })),
      toolRow(500, "completed"),
      ...Array.from({ length: 101 }, (_, index) => ({
        seq: index + 501,
        timestamp: new Date(3000 + index).toISOString(),
        item: { type: "user_message" as const, text: `later ${index + 501}` },
      })),
    ];

    const page = selectProjectedTimelinePage({
      rows,
      direction: "after",
      cursorSeq: 0,
      limit: 100,
    });

    expect(page.entries[0]?.item.type).toBe("tool_call");
    expect(
      page.entries.some((entry) => entry.item.type === "user_message" && entry.seqStart === 101),
    ).toBe(false);
    expect(page.endSeq).toBe(100);
    expect(page.hasNewer).toBe(true);
  });

  test("after limit counts projected entries while preserving their canonical sequence coverage", () => {
    const rows: AgentTimelineRow[] = [
      ...Array.from({ length: 200 }, (_, index) => ({
        seq: index + 1,
        timestamp: new Date(1000 + index).toISOString(),
        item: { type: "assistant_message" as const, text: "x" },
      })),
      ...Array.from({ length: 150 }, (_, index) => ({
        seq: index + 201,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `message ${index + 1}` },
      })),
    ];

    const page = selectProjectedTimelinePage({
      rows,
      direction: "after",
      cursorSeq: 0,
      limit: 100,
    });

    expect({
      entryCount: page.entries.length,
      firstEntry: page.entries[0],
      lastEntry: page.entries.at(-1),
      startSeq: page.startSeq,
      endSeq: page.endSeq,
      hasNewer: page.hasNewer,
    }).toEqual({
      entryCount: 100,
      firstEntry: {
        item: {
          type: "assistant_message",
          text: "x".repeat(200),
        },
        timestamp: new Date(1199).toISOString(),
        seqStart: 1,
        seqEnd: 200,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 200 }],
        collapsed: ["assistant_merge"],
      },
      lastEntry: {
        item: { type: "user_message", text: "message 99" },
        timestamp: new Date(2098).toISOString(),
        seqStart: 299,
        seqEnd: 299,
        sourceSeqRanges: [{ startSeq: 299, endSeq: 299 }],
        collapsed: [],
      },
      startSeq: 1,
      endSeq: 299,
      hasNewer: true,
    });
  });

  test("before limit counts projected entries without repeating a merged assistant", () => {
    const rows: AgentTimelineRow[] = [
      ...Array.from({ length: 80 }, (_, index) => ({
        seq: index + 1,
        timestamp: new Date(1000 + index).toISOString(),
        item: { type: "assistant_message" as const, text: "x" },
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        seq: index + 81,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `message ${index + 1}` },
      })),
    ];

    const newest = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 85,
      limit: 2,
    });
    const middle = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: newest.startSeq ?? 0,
      limit: 2,
    });
    const oldest = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: middle.startSeq ?? 0,
      limit: 2,
    });
    const exhausted = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: oldest.startSeq ?? 0,
      limit: 2,
    });

    const pageSummaries = [];
    for (const page of [newest, middle, oldest]) {
      pageSummaries.push({
        entryTypes: page.entries.map((entry) => entry.item.type),
        startSeq: page.startSeq,
        endSeq: page.endSeq,
        hasOlder: page.hasOlder,
      });
    }
    expect(pageSummaries).toEqual([
      { entryTypes: ["user_message", "user_message"], startSeq: 83, endSeq: 84, hasOlder: true },
      { entryTypes: ["user_message", "user_message"], startSeq: 81, endSeq: 82, hasOlder: true },
      { entryTypes: ["assistant_message"], startSeq: 1, endSeq: 80, hasOlder: false },
    ]);
    expect(exhausted.entries).toEqual([]);
  });

  test("before pages place a full wide tool on the page containing its projected anchor", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(1, "running"),
      ...Array.from({ length: 498 }, (_, index) => ({
        seq: index + 2,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `middle ${index + 2}` },
      })),
      toolRow(500, "completed"),
    ];

    const newestPage = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 500,
      limit: 100,
    });
    const anchoredPage = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 101,
      limit: 100,
    });

    expect(newestPage.entries).toHaveLength(100);
    expect(newestPage.entries.some((entry) => entry.item.type === "tool_call")).toBe(false);
    expect(newestPage.startSeq).toBe(400);
    expect(newestPage.endSeq).toBe(499);
    expect(newestPage.hasOlder).toBe(true);

    expect(anchoredPage.entries).toHaveLength(100);
    expect(anchoredPage.entries[0]?.item.type).toBe("tool_call");
    expect(anchoredPage.entries[0]?.seqStart).toBe(1);
    expect(anchoredPage.entries[0]?.seqEnd).toBe(500);
    expect(anchoredPage.startSeq).toBe(1);
    expect(anchoredPage.endSeq).toBe(100);
    expect(anchoredPage.hasOlder).toBe(false);
  });

  test("tail page includes a wide tool when its completion is the newest seq", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(1, "running"),
      ...Array.from({ length: 499 }, (_, index) => ({
        seq: index + 2,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `middle ${index + 2}` },
      })),
      toolRow(501, "completed"),
    ];

    const page = selectProjectedTimelinePage({ rows, direction: "tail", limit: 100 });

    expect(page.entries.some((entry) => entry.item.type === "tool_call")).toBe(true);
    expect(page.endSeq).toBe(501);
  });
});

describe("adaptive visible-message windowing", () => {
  function buildHeavyToolRows(): AgentTimelineRow[] {
    const rows: AgentTimelineRow[] = [];
    let seq = 1;
    for (let turn = 1; turn <= 5; turn += 1) {
      const turnId = `t-${turn}`;
      rows.push({
        seq: seq++,
        turnId,
        timestamp: new Date(1000 + seq).toISOString(),
        item: { type: "user_message", text: `Prompt ${turn}` },
      });
      // 24 process rows per turn (12 reasoning + 12 completed tool calls = 120 total across 5 turns)
      for (let step = 1; step <= 12; step += 1) {
        rows.push({
          seq: seq++,
          turnId,
          timestamp: new Date(1000 + seq).toISOString(),
          item: { type: "reasoning", text: `Thinking ${turn}.${step}` },
        });
        rows.push({
          seq: seq++,
          turnId,
          timestamp: new Date(1000 + seq).toISOString(),
          item: {
            type: "tool_call",
            callId: `call-${turn}-${step}`,
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: `echo ${turn}-${step}` },
          },
        });
      }
      // Blank/whitespace assistant_message must NOT count as a visible message.
      rows.push({
        seq: seq++,
        turnId,
        timestamp: new Date(1000 + seq).toISOString(),
        item: { type: "assistant_message", text: "   \n\t  ", messageId: `blank-${turn}` },
      });
      rows.push({
        seq: seq++,
        turnId,
        timestamp: new Date(1000 + seq).toISOString(),
        item: { type: "assistant_message", text: `Reply ${turn}`, messageId: `reply-${turn}` },
      });
    }
    return rows;
  }

  test("tail expands past base limit to collect targetVisibleMessages ignoring tool/reasoning/blank assistant rows", () => {
    const rows = buildHeavyToolRows();
    const projection = new TimelineProjection(rows);
    const bounds = { minSeq: 1, maxSeq: rows[rows.length - 1]!.seq };

    const fixedTail = projection.selectPage({ direction: "tail", bounds, limit: 40 });
    const fixedVisible = fixedTail.entries.filter((e) =>
      isAdaptiveVisibleTimelineRow(
        e.item.type,
        e.item.type === "assistant_message" ? e.item.text : undefined,
      ),
    );
    expect(fixedVisible.length).toBeLessThan(8);

    const adaptiveTail = projection.selectPage({
      direction: "tail",
      bounds,
      limit: 40,
      targetVisibleMessages: 8,
      maxRawRows: 400,
    });
    const adaptiveVisible = adaptiveTail.entries.filter((e) =>
      isAdaptiveVisibleTimelineRow(
        e.item.type,
        e.item.type === "assistant_message" ? e.item.text : undefined,
      ),
    );
    expect(adaptiveVisible).toHaveLength(8);
    expect(adaptiveTail.hasOlder).toBe(true);
    expect(adaptiveTail.hasNewer).toBe(false);

    // maxRawRows caps the scan when targetVisibleMessages cannot be satisfied within cap.
    const cappedTail = projection.selectPage({
      direction: "tail",
      bounds,
      limit: 20,
      targetVisibleMessages: 8,
      maxRawRows: 50,
    });
    expect(cappedTail.entries).toHaveLength(50);

    // limit: 0 stays unlimited even if targetVisibleMessages is present.
    const allTail = projection.selectPage({
      direction: "tail",
      bounds,
      limit: 0,
      targetVisibleMessages: 8,
      maxRawRows: 50,
    });
    expect(allTail.entries).toHaveLength(projection.size);
  });

  test("tail preserves spanStart coverage for both wholeTurns modes and before preserves splicing", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        turnId: "t1",
        timestamp: "2026-02-13T00:00:01.000Z",
        item: { type: "user_message", text: "u1" },
      },
      {
        seq: 2,
        turnId: "t1",
        timestamp: "2026-02-13T00:00:02.000Z",
        item: {
          type: "tool_call",
          callId: "wide-call",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "sleep 1" },
        },
      },
      {
        seq: 3,
        turnId: "t1",
        timestamp: "2026-02-13T00:00:03.000Z",
        item: { type: "assistant_message", text: "mid" },
      },
      {
        seq: 4,
        turnId: "t1",
        timestamp: "2026-02-13T00:00:04.000Z",
        item: { type: "reasoning", text: "r1" },
      },
      {
        seq: 5,
        turnId: "t1",
        timestamp: "2026-02-13T00:00:05.000Z",
        item: {
          type: "tool_call",
          callId: "wide-call",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "sleep 1", exitCode: 0 },
        },
      },
      {
        seq: 6,
        turnId: "t2",
        timestamp: "2026-02-13T00:00:06.000Z",
        item: { type: "user_message", text: "u2" },
      },
      {
        seq: 7,
        turnId: "t2",
        timestamp: "2026-02-13T00:00:07.000Z",
        item: { type: "reasoning", text: "r2" },
      },
      {
        seq: 8,
        turnId: "t2",
        timestamp: "2026-02-13T00:00:08.000Z",
        item: { type: "assistant_message", text: "a2" },
      },
    ];
    const projection = new TimelineProjection(rows);
    const bounds = { minSeq: 1, maxSeq: 8 };

    // Target 3 visible messages stops at seq 3 ("mid"), which sits inside wide-call's span [2..5].
    // selectTail with wholeTurns=false MUST expand to span start (seq 2).
    const tailNoWholeTurns = projection.selectPage({
      direction: "tail",
      bounds,
      limit: 2,
      wholeTurns: false,
      targetVisibleMessages: 3,
      maxRawRows: 400,
    });
    expect(tailNoWholeTurns.startSeq).toBe(2);
    expect(tailNoWholeTurns.entries[0]?.seqStart).toBe(2);

    // selectTail with wholeTurns=true expands further to turn trigger seq 1 ("u1").
    const tailWholeTurns = projection.selectPage({
      direction: "tail",
      bounds,
      limit: 2,
      wholeTurns: true,
      targetVisibleMessages: 3,
      maxRawRows: 400,
    });
    expect(tailWholeTurns.startSeq).toBe(1);

    // selectBefore with wholeTurns=false MUST keep exact endSeq === cursorSeq - 1 for splicing.
    const beforePage = projection.selectPage({
      direction: "before",
      bounds,
      cursorSeq: 6,
      limit: 1,
      wholeTurns: false,
      targetVisibleMessages: 2,
      maxRawRows: 400,
    });
    expect(beforePage.endSeq).toBe(5);
    expect(beforePage.startSeq).toBe(1);
  });

  test("resolveTimelinePagePlan forwards adaptive options only on resolved tail/before with limit > 0", () => {
    const history = {
      epoch: "ep-1",
      minSeq: 10,
      nextSeq: 101,
      retirementCount: 0,
      activeSegmentStartSeq: 0,
    };

    // tail + limit > 0 -> forwarded
    const tailPlan = resolveTimelinePagePlan(history, {
      direction: "tail",
      limit: 40,
      targetVisibleMessages: 8,
      maxRawRows: 400,
    });
    expect(tailPlan.pageOptions.targetVisibleMessages).toBe(8);
    expect(tailPlan.pageOptions.maxRawRows).toBe(400);

    // limit: 0 -> NOT forwarded (fetch-all preserved)
    const fetchAllPlan = resolveTimelinePagePlan(history, {
      direction: "tail",
      limit: 0,
      targetVisibleMessages: 8,
      maxRawRows: 400,
    });
    expect(fetchAllPlan.pageOptions.targetVisibleMessages).toBeUndefined();
    expect(fetchAllPlan.pageOptions.maxRawRows).toBeUndefined();

    // normal after -> NOT forwarded
    const afterPlan = resolveTimelinePagePlan(history, {
      direction: "after",
      cursor: { epoch: "ep-1", seq: 50 },
      limit: 40,
      targetVisibleMessages: 8,
      maxRawRows: 400,
    });
    expect(afterPlan.reset).toBe(false);
    expect(afterPlan.pageOptions.direction).toBe("after");
    expect(afterPlan.pageOptions.targetVisibleMessages).toBeUndefined();
    expect(afterPlan.pageOptions.maxRawRows).toBeUndefined();

    // reset after (stale/gap) -> resolves to tail -> forwarded!
    const resetAfterPlan = resolveTimelinePagePlan(history, {
      direction: "after",
      cursor: { epoch: "stale-ep", seq: 50 },
      limit: 40,
      targetVisibleMessages: 8,
      maxRawRows: 400,
    });
    expect(resetAfterPlan.reset).toBe(true);
    expect(resetAfterPlan.pageOptions.direction).toBe("tail");
    expect(resetAfterPlan.pageOptions.targetVisibleMessages).toBe(8);
    expect(resetAfterPlan.pageOptions.maxRawRows).toBe(400);

    // before + limit > 0 -> forwarded
    const beforePlan = resolveTimelinePagePlan(history, {
      direction: "before",
      cursor: { epoch: "ep-1", seq: 50 },
      limit: 40,
      targetVisibleMessages: 8,
      maxRawRows: 250,
    });
    expect(beforePlan.pageOptions.direction).toBe("before");
    expect(beforePlan.pageOptions.targetVisibleMessages).toBe(8);
    expect(beforePlan.pageOptions.maxRawRows).toBe(250);
  });
});
