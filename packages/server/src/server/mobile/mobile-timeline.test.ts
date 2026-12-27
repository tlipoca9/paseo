import { describe, expect, it } from "vitest";
import type { AgentMetric, AgentTimelineItem } from "../agent/agent-sdk-types.js";
import {
  compactMobileTimelineEntriesWithState,
  isMobileCompactableItem,
  LIVE_STATUS_BANNER_TOOLS,
  MobileLiveStreamCompactor,
  stitchMobileHistoryGroup,
  type MobileTimelineEntryShape,
} from "./mobile-timeline.js";

function makeEntry(
  seq: number,
  item: AgentTimelineItem,
  overrides?: Partial<Omit<MobileTimelineEntryShape, "item" | "seqStart" | "seqEnd">>,
): MobileTimelineEntryShape {
  const sec = String(seq % 60).padStart(2, "0");
  const min = String(Math.floor(seq / 60)).padStart(2, "0");
  return {
    item,
    turnId: "turn-1",
    timestamp: `2026-12-27T04:${min}:${sec}.000Z`,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    ...overrides,
  };
}

describe("isMobileCompactableItem", () => {
  it("compacts reasoning and regular tool_calls, but never assistant_message or running live status banners", () => {
    expect(isMobileCompactableItem({ type: "reasoning", text: "Thinking..." })).toBe(true);
    expect(
      isMobileCompactableItem({
        type: "tool_call",
        callId: "c1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test" },
      }),
    ).toBe(true);

    // Assistant messages (including blank/whitespace) are never compactable.
    expect(isMobileCompactableItem({ type: "assistant_message", text: "Hello" })).toBe(false);
    expect(isMobileCompactableItem({ type: "assistant_message", text: "" })).toBe(false);
    expect(isMobileCompactableItem({ type: "assistant_message", text: "   \n\t  " })).toBe(false);

    // Other non-process items.
    expect(isMobileCompactableItem({ type: "user_message", text: "Hi" })).toBe(false);
    expect(isMobileCompactableItem({ type: "error", message: "boom" })).toBe(false);
    expect(
      isMobileCompactableItem({ type: "notification", level: "info", message: "notice" }),
    ).toBe(false);

    // Active live status banners stay uncompacted while running, but compact once completed/failed.
    for (const bannerTool of LIVE_STATUS_BANNER_TOOLS) {
      expect(
        isMobileCompactableItem({
          type: "tool_call",
          callId: `banner-${bannerTool}`,
          name: bannerTool,
          status: "running",
          error: null,
          detail: { type: "plain_text", label: "Waiting..." },
        }),
      ).toBe(false);
      expect(
        isMobileCompactableItem({
          type: "tool_call",
          callId: `banner-done-${bannerTool}`,
          name: bannerTool,
          status: "completed",
          error: null,
          detail: { type: "plain_text", label: "Done" },
        }),
      ).toBe(true);
    }
  });
});

describe("compactMobileTimelineEntriesWithState", () => {
  it("omits reasoning excerpts, builds concise progress labels and detail text, and keeps payload compact", () => {
    const hugeSecretReasoning = "SUPER_SECRET_THOUGHT_EXCERPT\n" + "x".repeat(50_000);
    const entries: MobileTimelineEntryShape[] = [
      makeEntry(1, { type: "user_message", text: "Fix the bug" }),
      makeEntry(
        2,
        { type: "reasoning", text: hugeSecretReasoning },
        { timestamp: "2026-12-27T04:00:00.000Z" },
      ),
      makeEntry(
        3,
        {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "npm test",
            cwd: "/repo",
            output: "x".repeat(50_000),
            exitCode: 0,
          },
        },
        { timestamp: "2026-12-27T04:00:08.000Z" },
      ),
      makeEntry(
        4,
        {
          type: "tool_call",
          callId: "c2",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/repo/src/provider.ts", content: "y".repeat(50_000) },
        },
        { timestamp: "2026-12-27T04:00:12.000Z" },
      ),
      makeEntry(5, { type: "assistant_message", text: "Fixed and verified." }),
    ];

    const compacted = compactMobileTimelineEntriesWithState(entries).entries;
    expect(compacted).toHaveLength(3);
    expect(compacted[0]!.item.type).toBe("user_message");
    expect(compacted[2]!.item.type).toBe("assistant_message");

    const groupEntry = compacted[1]!;
    expect(groupEntry.seqStart).toBe(2);
    expect(groupEntry.seqEnd).toBe(4);
    expect(groupEntry.item.type).toBe("tool_call");
    if (groupEntry.item.type === "tool_call") {
      expect(groupEntry.item.name).toBe("mobile_steps");
      expect(groupEntry.item.status).toBe("completed");
      expect(groupEntry.item.detail.type).toBe("plain_text");
      if (groupEntry.item.detail.type === "plain_text") {
        expect(groupEntry.item.detail.label).toBe("2 steps · 12s");
        expect(groupEntry.item.detail.label!.length).toBeLessThanOrEqual(80);
        expect(groupEntry.item.detail.text).toBe("• $ npm test (exit 0)\n• Read provider.ts");
        expect(groupEntry.item.detail.text).not.toContain("SUPER_SECRET_THOUGHT_EXCERPT");
        expect(groupEntry.item.detail.text).not.toContain("[thought]");
        expect(groupEntry.item.detail.text!.length).toBeLessThanOrEqual(600);
      }
      expect(JSON.stringify(groupEntry.item).length).toBeLessThan(300);
    }
  });

  it("formats pure-thinking groups with zero detail.text and Thought/Thinking labels", () => {
    const completedPureThinking = compactMobileTimelineEntriesWithState([
      makeEntry(
        1,
        { type: "reasoning", text: "Deep internal chain of thought" },
        { timestamp: "2026-12-27T04:00:00.000Z" },
      ),
      makeEntry(
        2,
        { type: "reasoning", text: "More internal thinking" },
        { timestamp: "2026-12-27T04:01:24.000Z" },
      ),
    ]);
    expect(completedPureThinking.entries).toHaveLength(1);
    expect(completedPureThinking.tailGroup).toBeNull();
    const item = completedPureThinking.entries[0]!.item;
    expect(item.type).toBe("tool_call");
    if (item.type === "tool_call" && item.detail.type === "plain_text") {
      expect(item.status).toBe("completed");
      expect(item.detail.label).toBe("Thought · 1m 24s");
      expect(item.detail.text).toBeUndefined();
    }

    const runningPureThinking = compactMobileTimelineEntriesWithState(
      [
        makeEntry(
          1,
          { type: "reasoning", text: "Still thinking" },
          { timestamp: "2026-12-27T04:00:00.000Z" },
        ),
      ],
      { agentIsRunning: true },
    );
    expect(runningPureThinking.tailGroup).not.toBeNull();
    expect(runningPureThinking.tailGroup?.hasThinking).toBe(true);
    expect(runningPureThinking.tailGroup?.steps).toEqual([]);
    const runningItem = runningPureThinking.entries[0]!.item;
    if (runningItem.type === "tool_call" && runningItem.detail.type === "plain_text") {
      expect(runningItem.status).toBe("running");
      expect(runningItem.detail.label).toBe("Thinking");
      expect(runningItem.detail.text).toBeUndefined();
    }
  });

  it("keeps ALL failed tool lines plus at most 5 recent non-failed tool lines within <= 600 chars", () => {
    const longError = "E".repeat(120);
    const entries: MobileTimelineEntryShape[] = [
      makeEntry(
        1,
        {
          type: "tool_call",
          callId: "fail-1",
          name: "shell",
          status: "failed",
          error: { message: longError },
          detail: { type: "shell", command: "npm run lint", exitCode: 1 },
        },
        { timestamp: "2026-12-27T04:00:00.000Z" },
      ),
    ];

    for (let i = 2; i <= 9; i += 1) {
      entries.push(
        makeEntry(
          i,
          {
            type: "tool_call",
            callId: `ok-${i}`,
            name: "read",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: `/repo/src/file-${i}.ts` },
          },
          { timestamp: `2026-12-27T04:00:0${i}.000Z` },
        ),
      );
    }

    entries.push(
      makeEntry(
        10,
        {
          type: "tool_call",
          callId: "fail-2",
          name: "edit",
          status: "failed",
          error: "Permission denied",
          detail: { type: "edit", filePath: "/repo/src/locked.ts" },
        },
        { timestamp: "2026-12-27T04:00:15.000Z" },
      ),
    );

    const compacted = compactMobileTimelineEntriesWithState(entries).entries;
    expect(compacted).toHaveLength(1);
    const item = compacted[0]!.item;
    expect(item.type).toBe("tool_call");
    if (item.type === "tool_call" && item.detail.type === "plain_text") {
      expect(item.detail.label).toBe("10 steps · 2 failed · 15s");
      expect(item.detail.label!.length).toBeLessThanOrEqual(80);
      const text = item.detail.text!;
      expect(text.length).toBeLessThanOrEqual(600);
      const lines = text.split("\n");
      // 8 non-failed steps -> 3 omitted, 5 most recent kept + 2 failed = 8 lines including prefix.
      expect(lines[0]).toBe("… 3 earlier steps");
      expect(lines[1]).toContain("$ npm run lint (exit 1) (failed: ");
      expect(lines[1]).toContain("…)");
      // Error brief inside failed line is capped at 80 chars.
      expect(lines[1]).not.toContain("E".repeat(85));
      // Oldest 3 non-failed steps (file-2, file-3, file-4) are omitted; file-5..file-9 kept in order.
      expect(text).not.toContain("file-2.ts");
      expect(text).not.toContain("file-3.ts");
      expect(text).not.toContain("file-4.ts");
      expect(text).toContain("Read file-5.ts");
      expect(text).toContain("Read file-9.ts");
      expect(lines[lines.length - 1]).toBe("• Edit locked.ts (failed: Permission denied)");
    }
  });

  it("caps detail.text cleanly at <= 600 chars even with many long failed tool lines", () => {
    const entries: MobileTimelineEntryShape[] = [];
    for (let i = 1; i <= 12; i += 1) {
      entries.push(
        makeEntry(i, {
          type: "tool_call",
          callId: `f-${i}`,
          name: "shell",
          status: "failed",
          error: `Detailed failure message number ${i} ${"z".repeat(70)}`,
          detail: {
            type: "shell",
            command: `very-long-command-name-${i}-${"a".repeat(60)}`,
            exitCode: 1,
          },
        }),
      );
    }

    const compacted = compactMobileTimelineEntriesWithState(entries).entries;
    const item = compacted[0]!.item;
    if (item.type === "tool_call" && item.detail.type === "plain_text") {
      expect(item.detail.text!.length).toBeLessThanOrEqual(600);
      expect(item.detail.text!.endsWith("…")).toBe(true);
    }
  });

  it("splits consecutive compactable history entries across turnId boundaries", () => {
    const entries: MobileTimelineEntryShape[] = [
      makeEntry(1, { type: "reasoning", text: "Turn 1 thinking" }, { turnId: "turn-1" }),
      makeEntry(
        2,
        {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/repo/a.ts" },
        },
        { turnId: "turn-1" },
      ),
      makeEntry(3, { type: "reasoning", text: "Turn 2 thinking" }, { turnId: "turn-2" }),
      makeEntry(
        4,
        {
          type: "tool_call",
          callId: "c2",
          name: "edit",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/repo/b.ts" },
        },
        { turnId: "turn-2" },
      ),
    ];

    const compacted = compactMobileTimelineEntriesWithState(entries, { agentIsRunning: true });
    expect(compacted.entries).toHaveLength(2);
    expect(compacted.entries[0]!.turnId).toBe("turn-1");
    expect(compacted.entries[1]!.turnId).toBe("turn-2");
    if (
      compacted.entries[0]!.item.type === "tool_call" &&
      compacted.entries[1]!.item.type === "tool_call"
    ) {
      expect(compacted.entries[0]!.item.callId).toBe("mobile-group:1");
      expect(compacted.entries[0]!.item.status).toBe("completed");
      expect(compacted.entries[1]!.item.callId).toBe("mobile-group:3");
      expect(compacted.entries[1]!.item.status).toBe("running");
    }
    expect(compacted.tailGroup?.groupId).toBe("mobile-group:3");
    expect(compacted.tailGroup?.turnId).toBe("turn-2");
  });

  it("preserves the last non-empty turnMetrics across compacted entries", () => {
    const metrics1: AgentMetric[] = [{ label: "Tokens", value: "1.2k" }];
    const metrics2: AgentMetric[] = [
      { label: "Tokens", value: "3.4k" },
      { label: "Cost", value: "$0.02" },
    ];
    const entries: MobileTimelineEntryShape[] = [
      makeEntry(1, { type: "reasoning", text: "Step 1" }, { turnMetrics: metrics1 }),
      makeEntry(
        2,
        {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/repo/a.ts" },
        },
        { turnMetrics: metrics2 },
      ),
      makeEntry(
        3,
        {
          type: "tool_call",
          callId: "c2",
          name: "write",
          status: "completed",
          error: null,
          detail: { type: "write", filePath: "/repo/b.ts" },
        },
        { turnMetrics: [] },
      ),
    ];

    const compacted = compactMobileTimelineEntriesWithState(entries).entries;
    expect(compacted).toHaveLength(1);
    expect(compacted[0]!.turnMetrics).toEqual(metrics2);
  });

  it("never drops standalone blank/whitespace assistant_message entries in history", () => {
    const singleBlank = compactMobileTimelineEntriesWithState([
      makeEntry(5, { type: "assistant_message", text: "   \n  " }),
    ]);
    expect(singleBlank.entries).toHaveLength(1);
    expect(singleBlank.entries[0]!.item).toEqual({ type: "assistant_message", text: "   \n  " });
    expect(singleBlank.tailGroup).toBeNull();

    const emptyText = compactMobileTimelineEntriesWithState([
      makeEntry(6, { type: "assistant_message", text: "" }),
    ]);
    expect(emptyText.entries).toHaveLength(1);
    expect(emptyText.entries[0]!.item).toEqual({ type: "assistant_message", text: "" });
  });

  it("only populates tailGroup when the trailing group is emitted as running (monotonic completed -> running ratchet)", () => {
    const completedHistory: MobileTimelineEntryShape[] = [
      makeEntry(1, { type: "user_message", text: "Run checks" }),
      makeEntry(2, {
        type: "tool_call",
        callId: "c1",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm test", exitCode: 0 },
      }),
    ];

    // agentIsRunning = false (default) -> emitted completed -> tailGroup MUST be null.
    const idleResult = compactMobileTimelineEntriesWithState(completedHistory, {
      agentIsRunning: false,
    });
    expect(idleResult.tailGroup).toBeNull();
    if (idleResult.entries[1]!.item.type === "tool_call") {
      expect(idleResult.entries[1]!.item.status).toBe("completed");
    }

    // agentIsRunning = true -> emitted running -> tailGroup IS populated for live seeding.
    const runningResult = compactMobileTimelineEntriesWithState(completedHistory, {
      agentIsRunning: true,
    });
    expect(runningResult.tailGroup).not.toBeNull();
    expect(runningResult.tailGroup?.groupId).toBe("mobile-group:2");
    if (runningResult.entries[1]!.item.type === "tool_call") {
      expect(runningResult.entries[1]!.item.status).toBe("running");
      if (runningResult.entries[1]!.item.detail.type === "plain_text") {
        expect(runningResult.entries[1]!.item.detail.label).toBe("1 step · $ npm test (exit 0)");
      }
    }

    // Stale running tool_call when agentIsRunning = false (idle/stopped agent) settles to
    // completed and emits tailGroup = null so no orphaned spinner remains.
    const idleRunningToolResult = compactMobileTimelineEntriesWithState(
      [
        makeEntry(2, {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm test" },
        }),
      ],
      { agentIsRunning: false },
    );
    expect(idleRunningToolResult.tailGroup).toBeNull();
    if (idleRunningToolResult.entries[0]!.item.type === "tool_call") {
      expect(idleRunningToolResult.entries[0]!.item.status).toBe("completed");
      if (idleRunningToolResult.entries[0]!.item.detail.type === "plain_text") {
        expect(idleRunningToolResult.entries[0]!.item.detail.text).not.toContain("(running)");
      }
    }
  });

  it("settles non-trailing running tools in history across banners, errors, blank assistant messages, and turnId splits", () => {
    const entries: MobileTimelineEntryShape[] = [
      makeEntry(1, {
        type: "tool_call",
        callId: "t1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test" },
      }),
      makeEntry(2, {
        type: "tool_call",
        callId: "retry-1",
        name: "codex_retry",
        status: "running",
        error: null,
        detail: { type: "plain_text", label: "Retrying" },
      }),
      makeEntry(3, {
        type: "tool_call",
        callId: "t2",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm run build" },
      }),
      makeEntry(4, { type: "error", message: "Upstream error" }),
      makeEntry(
        5,
        {
          type: "tool_call",
          callId: "t3",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm run lint" },
        },
        { turnId: "turn-2" },
      ),
      makeEntry(6, { type: "assistant_message", text: "   \n" }, { turnId: "turn-2" }),
    ];

    const compacted = compactMobileTimelineEntriesWithState(entries, { agentIsRunning: true });
    expect(compacted.tailGroup).toBeNull();
    const mobileStepCards = compacted.entries.filter(
      (entry) => entry.item.type === "tool_call" && entry.item.name === "mobile_steps",
    );
    expect(mobileStepCards).toHaveLength(3);
    for (const card of mobileStepCards) {
      if (card.item.type === "tool_call") {
        expect(card.item.status).toBe("completed");
        if (card.item.detail.type === "plain_text") {
          expect(card.item.detail.text).not.toContain("(running)");
        }
      }
    }
  });

  it("keeps running codex_retry and antigravity_quota_wait banners outside compacted groups", () => {
    const entries: MobileTimelineEntryShape[] = [
      makeEntry(1, { type: "reasoning", text: "Checking..." }),
      makeEntry(2, {
        type: "tool_call",
        callId: "retry-1",
        name: "codex_retry",
        status: "running",
        error: null,
        detail: { type: "plain_text", label: "Reconnecting... (at capacity)" },
      }),
      makeEntry(3, {
        type: "tool_call",
        callId: "quota-1",
        name: "antigravity_quota_wait",
        status: "running",
        error: null,
        detail: { type: "plain_text", label: "Quota reset in 30s" },
      }),
    ];

    const compacted = compactMobileTimelineEntriesWithState(entries).entries;
    expect(compacted).toHaveLength(3);
    expect(compacted[1]!.item.type === "tool_call" && compacted[1]!.item.name).toBe("codex_retry");
    expect(compacted[2]!.item.type === "tool_call" && compacted[2]!.item.name).toBe(
      "antigravity_quota_wait",
    );
  });
});

describe("stitchMobileHistoryGroup", () => {
  it("stitches only when tailGroup is non-null, turnId matches, and leading constraint holds", () => {
    const page = compactMobileTimelineEntriesWithState(
      [
        makeEntry(
          10,
          {
            type: "tool_call",
            callId: "c1",
            name: "read",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "/repo/a.ts" },
          },
          { turnId: "turn-1" },
        ),
      ],
      { agentIsRunning: true },
    );

    // Same turnId + leading tail group -> stitches onto previousGroup.groupId.
    const stitched = stitchMobileHistoryGroup(
      page.entries,
      page,
      { groupId: "mobile-live:5", turnId: "turn-1" },
      false,
    );
    expect(stitched.tailGroup?.groupId).toBe("mobile-live:5");
    if (stitched.entries[0]!.item.type === "tool_call") {
      expect(stitched.entries[0]!.item.callId).toBe("mobile-live:5");
    }

    // Different turnId -> does NOT stitch.
    const differentTurn = stitchMobileHistoryGroup(
      page.entries,
      page,
      { groupId: "mobile-live:5", turnId: "turn-0" },
      true,
    );
    expect(differentTurn.tailGroup?.groupId).toBe("mobile-group:10");

    // Undefined turnId -> does NOT stitch.
    const missingTurn = stitchMobileHistoryGroup(
      page.entries,
      page,
      { groupId: "mobile-live:5" },
      true,
    );
    expect(missingTurn.tailGroup?.groupId).toBe("mobile-group:10");

    // Completed history (tailGroup === null) -> never stitches.
    const completedPage = compactMobileTimelineEntriesWithState(
      [
        makeEntry(
          10,
          {
            type: "tool_call",
            callId: "c1",
            name: "read",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "/repo/a.ts" },
          },
          { turnId: "turn-1" },
        ),
      ],
      { agentIsRunning: false },
    );
    const unstitchedCompleted = stitchMobileHistoryGroup(
      completedPage.entries,
      completedPage,
      { groupId: "mobile-live:5", turnId: "turn-1" },
      true,
    );
    expect(unstitchedCompleted.tailGroup).toBeNull();
    if (unstitchedCompleted.entries[0]!.item.type === "tool_call") {
      expect(unstitchedCompleted.entries[0]!.item.callId).toBe("mobile-group:10");
    }
  });
});

describe("MobileLiveStreamCompactor", () => {
  it("never drops sequenced compactable updates (zero-gap invariant), while allowing unsequenced dedup", () => {
    let clock = 10_000;
    const compactor = new MobileLiveStreamCompactor({ now: () => clock });

    const first = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "sh-1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test", output: "line 1" },
      },
      10,
      "turn-1",
    );
    expect(first.action).toBe("emit");

    // Identical compact summary WITH numeric seq MUST still emit to keep seq contiguous.
    const secondSequenced = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "sh-1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test", output: "line 1\nline 2" },
      },
      11,
      "turn-1",
    );
    expect(secondSequenced.action).toBe("emit");
    if (secondSequenced.action === "emit" && secondSequenced.item.type === "tool_call") {
      expect(secondSequenced.item.callId).toBe("mobile-live:10");
      expect(secondSequenced.turnId).toBe("turn-1");
    }

    // Identical compact summary WITHOUT seq MAY drop.
    const unsequencedDup = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "sh-1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test", output: "line 1\nline 2\nline 3" },
      },
      undefined,
      "turn-1",
    );
    expect(unsequencedDup.action).toBe("drop");

    // Repeated sequenced reasoning chunks never drop either.
    const reasoning1 = compactor.transformTimelineItem(
      "agent-1",
      { type: "reasoning", text: "chunk 1" },
      12,
      "turn-1",
    );
    const reasoning2 = compactor.transformTimelineItem(
      "agent-1",
      { type: "reasoning", text: "chunk 2" },
      13,
      "turn-1",
    );
    expect(reasoning1.action).toBe("emit");
    expect(reasoning2.action).toBe("emit");

    clock += 12_500;
    const settled = compactor.settleAgent("agent-1");
    expect(settled).not.toBeNull();
    expect(settled?.turnId).toBe("turn-1");
    expect(settled?.item.status).toBe("completed");
    if (settled?.item.detail.type === "plain_text") {
      expect(settled.item.detail.label).toBe("1 step · 12s");
      expect(settled.item.detail.text).toBe("• $ npm test");
    }
  });

  it("formats live elapsed time and truncates long running tool headlines to <= 80 chars", () => {
    let clock = 1_000;
    const compactor = new MobileLiveStreamCompactor({ now: () => clock });

    const think1 = compactor.transformTimelineItem(
      "agent-1",
      { type: "reasoning", text: "Hidden thought" },
      1,
      "turn-1",
    );
    expect(think1.action).toBe("emit");
    if (
      think1.action === "emit" &&
      think1.item.type === "tool_call" &&
      think1.item.detail.type === "plain_text"
    ) {
      expect(think1.item.detail.label).toBe("Thinking");
      expect(think1.item.detail.text).toBeUndefined();
    }

    clock += 4_200;
    const think2 = compactor.transformTimelineItem(
      "agent-1",
      { type: "reasoning", text: "More hidden thought" },
      2,
      "turn-1",
    );
    expect(think2.action).toBe("emit");
    if (
      think2.action === "emit" &&
      think2.item.type === "tool_call" &&
      think2.item.detail.type === "plain_text"
    ) {
      expect(think2.item.detail.label).toBe("Thinking · 4s");
      expect(think2.item.detail.text).toBeUndefined();
    }

    clock += 80_000; // total elapsed = 84.2s = 1m 24s
    const longShell = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "c1",
        name: "shell",
        status: "running",
        error: null,
        detail: {
          type: "shell",
          command:
            "npm run very-long-command-script-name-with-many-flags --workspace=@getpaseo/server --verbose",
        },
      },
      3,
      "turn-1",
    );
    expect(longShell.action).toBe("emit");
    if (
      longShell.action === "emit" &&
      longShell.item.type === "tool_call" &&
      longShell.item.detail.type === "plain_text"
    ) {
      expect(longShell.item.detail.label).toMatch(/^1 step · 1m 24s · \$ npm run /);
      expect(longShell.item.detail.label!.length).toBeLessThanOrEqual(80);
      expect(longShell.item.detail.label!.endsWith("…")).toBe(true);
    }
  });

  it("freezes group.turnId on creation and settles old group with oldGroup.turnId when turnId changes", () => {
    let clock = 5_000;
    const compactor = new MobileLiveStreamCompactor({ now: () => clock });

    const t1 = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "c1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test" },
      },
      10,
      "turn-1",
    );
    expect(t1.action).toBe("emit");
    expect(compactor.activeGroup("agent-1")).toEqual({
      groupId: "mobile-live:10",
      turnId: "turn-1",
    });

    clock += 3_000;
    // New compactable item arrives under turn-2 without an intervening assistant message.
    const t2 = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "c2",
        name: "read",
        status: "running",
        error: null,
        detail: { type: "read", filePath: "/repo/index.ts" },
      },
      11,
      "turn-2",
    );

    expect(t2.action).toBe("emit");
    if (t2.action === "emit") {
      // Old group settled carrying oldGroup.turnId ("turn-1") and old callId.
      expect(t2.settledBefore).toBeDefined();
      expect(t2.settledBefore?.turnId).toBe("turn-1");
      expect(t2.settledBefore?.item.callId).toBe("mobile-live:10");
      expect(t2.settledBefore?.item.status).toBe("completed");

      // New group carries frozen turn-2 and brand-new callId.
      expect(t2.turnId).toBe("turn-2");
      expect(t2.item.type).toBe("tool_call");
      if (t2.item.type === "tool_call") {
        expect(t2.item.callId).toBe("mobile-live:11");
        expect(t2.item.status).toBe("running");
      }
    }
    expect(compactor.activeGroup("agent-1")).toEqual({
      groupId: "mobile-live:11",
      turnId: "turn-2",
    });

    // Also verifies undefined -> defined turnId never mutates the old group's turnId.
    const untyped = compactor.transformTimelineItem(
      "agent-2",
      { type: "reasoning", text: "No turnId yet" },
      20,
      undefined,
    );
    expect(untyped.action).toBe("emit");
    expect(compactor.activeGroup("agent-2")).toEqual({ groupId: "mobile-live:20" });

    const typed = compactor.transformTimelineItem(
      "agent-2",
      { type: "reasoning", text: "Now with turnId" },
      21,
      "turn-3",
    );
    expect(typed.action).toBe("emit");
    if (typed.action === "emit") {
      expect(typed.settledBefore?.turnId).toBeUndefined();
      expect(typed.settledBefore?.item.callId).toBe("mobile-live:20");
      expect(typed.turnId).toBe("turn-3");
      if (typed.item.type === "tool_call") {
        expect(typed.item.callId).toBe("mobile-live:21");
      }
    }
  });

  it("passes blank/whitespace assistant_message through untouched without closing or creating a group", () => {
    const compactor = new MobileLiveStreamCompactor({ now: () => 1_000 });

    // Without an active group: does NOT fabricate a mobile_steps card and does NOT drop.
    const standaloneBlank = compactor.transformTimelineItem(
      "agent-1",
      { type: "assistant_message", text: "   \n " },
      1,
      "turn-1",
    );
    expect(standaloneBlank).toEqual({
      action: "emit",
      item: { type: "assistant_message", text: "   \n " },
    });
    expect(compactor.activeGroup("agent-1")).toBeNull();

    // With an active group: passes through untouched and keeps the active group open!
    const step = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "c1",
        name: "read",
        status: "running",
        error: null,
        detail: { type: "read", filePath: "/repo/a.ts" },
      },
      2,
      "turn-1",
    );
    expect(step.action).toBe("emit");

    const midGroupBlank = compactor.transformTimelineItem(
      "agent-1",
      { type: "assistant_message", text: "  " },
      3,
      "turn-1",
    );
    expect(midGroupBlank).toEqual({
      action: "emit",
      item: { type: "assistant_message", text: "  " },
    });
    expect(compactor.activeGroup("agent-1")).toEqual({
      groupId: "mobile-live:2",
      turnId: "turn-1",
    });

    // Next compactable item still reuses the same groupId.
    const stepDone = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "c1",
        name: "read",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "/repo/a.ts" },
      },
      4,
      "turn-1",
    );
    expect(stepDone.action).toBe("emit");
    if (stepDone.action === "emit" && stepDone.item.type === "tool_call") {
      expect(stepDone.item.callId).toBe("mobile-live:2");
    }
  });

  it("settles active running tools with frozen group.turnId at non-compactable boundaries so no card is orphaned", () => {
    let clock = 1_000;
    const compactor = new MobileLiveStreamCompactor({ now: () => clock });

    // A running tool interrupted by assistant narration MUST settle the closing group to
    // completed before deleting server tracking; otherwise the unmodified official App would
    // leave the card stuck spinning forever even after turn_completed/turn_failed.
    compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "bg-1",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "python backfill.py" },
      },
      10,
      "turn-1",
    );
    clock += 5_000;
    const narration = compactor.transformTimelineItem(
      "agent-1",
      { type: "assistant_message", text: "Backfill started." },
      11,
      "turn-1",
    );
    expect(narration.action).toBe("emit");
    if (narration.action === "emit") {
      expect(narration.settledBefore).toBeDefined();
      expect(narration.settledBefore?.turnId).toBe("turn-1");
      expect(narration.settledBefore?.item.callId).toBe("mobile-live:10");
      expect(narration.settledBefore?.item.status).toBe("completed");
      expect(narration.item).toEqual({ type: "assistant_message", text: "Backfill started." });
    }
    expect(compactor.activeGroup("agent-1")).toBeNull();
    expect(compactor.settleAgent("agent-1")).toBeNull();

    // Same guarantee when interrupted by a live status banner (codex_retry) or stream error.
    compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "cmd-2",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test" },
      },
      12,
      "turn-1",
    );
    clock += 2_000;
    const retryBanner = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "retry-1",
        name: "codex_retry",
        status: "running",
        error: null,
        detail: { type: "plain_text", label: "Retrying in 3s" },
      },
      13,
      "turn-1",
    );
    expect(retryBanner.action).toBe("emit");
    if (retryBanner.action === "emit") {
      expect(retryBanner.settledBefore?.turnId).toBe("turn-1");
      expect(retryBanner.settledBefore?.item.callId).toBe("mobile-live:12");
      expect(retryBanner.settledBefore?.item.status).toBe("completed");
    }

    compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "cmd-3",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm run build" },
      },
      14,
      "turn-1",
    );
    clock += 1_500;
    const streamErr = compactor.transformTimelineItem(
      "agent-1",
      { type: "error", message: "Upstream disconnected" },
      15,
      "turn-1",
    );
    expect(streamErr.action).toBe("emit");
    if (streamErr.action === "emit") {
      expect(streamErr.settledBefore?.turnId).toBe("turn-1");
      expect(streamErr.settledBefore?.item.callId).toBe("mobile-live:14");
      expect(streamErr.settledBefore?.item.status).toBe("completed");
    }
    expect(compactor.activeGroup("agent-1")).toBeNull();

    // Completed step in a running group settles cleanly on assistant reply with frozen group.turnId.
    compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "edit-1",
        name: "edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/repo/config.ts" },
      },
      12,
      "turn-1",
    );
    clock += 2_000;
    const reply = compactor.transformTimelineItem(
      "agent-1",
      { type: "assistant_message", text: "Done." },
      13,
      "turn-2", // even if the boundary item had a different turnId, settledBefore keeps group.turnId!
    );
    expect(reply.action).toBe("emit");
    if (reply.action === "emit") {
      expect(reply.settledBefore).toBeDefined();
      expect(reply.settledBefore?.turnId).toBe("turn-1");
      expect(reply.settledBefore?.item.callId).toBe("mobile-live:12");
      expect(reply.settledBefore?.item.status).toBe("completed");
      if (reply.settledBefore?.item.detail.type === "plain_text") {
        expect(reply.settledBefore.item.detail.label).toBe("1 step · 2s");
      }
    }
  });

  it("emits running LIVE_STATUS_BANNER_TOOLS uncompacted while settling completed prior group", () => {
    const compactor = new MobileLiveStreamCompactor({ now: () => 1_000 });
    compactor.transformTimelineItem(
      "agent-1",
      { type: "reasoning", text: "Thinking before retry" },
      1,
      "turn-1",
    );

    const retryBanner: AgentTimelineItem = {
      type: "tool_call",
      callId: "retry-1",
      name: "codex_retry",
      status: "running",
      error: null,
      detail: { type: "plain_text", label: "Retrying in 5s" },
    };
    const res = compactor.transformTimelineItem("agent-1", retryBanner, 2, "turn-1");
    expect(res.action).toBe("emit");
    if (res.action === "emit") {
      expect(res.item).toEqual(retryBanner);
      expect(res.settledBefore?.turnId).toBe("turn-1");
      expect(res.settledBefore?.item.status).toBe("completed");
      if (res.settledBefore?.item.detail.type === "plain_text") {
        expect(res.settledBefore.item.detail.label).toBe("Thought");
      }
    }
    expect(compactor.activeGroup("agent-1")).toBeNull();
  });

  it("seeds from running history tailGroup and resets/clears cleanly", () => {
    const startMs = Date.parse("2026-12-27T04:00:00.000Z");
    let clock = startMs + 7_000;
    const history = compactMobileTimelineEntriesWithState(
      [
        makeEntry(
          2,
          {
            type: "tool_call",
            callId: "c1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "npm test", exitCode: 0 },
          },
          { timestamp: "2026-12-27T04:00:00.000Z", turnId: "turn-1" },
        ),
      ],
      { agentIsRunning: true },
    );

    const compactor = new MobileLiveStreamCompactor({ now: () => clock });
    compactor.seedTailGroup("agent-1", history.tailGroup);
    expect(compactor.activeGroup("agent-1")).toEqual({
      groupId: "mobile-group:2",
      turnId: "turn-1",
    });

    const liveNext = compactor.transformTimelineItem(
      "agent-1",
      {
        type: "tool_call",
        callId: "c2",
        name: "read",
        status: "running",
        error: null,
        detail: { type: "read", filePath: "/repo/a.ts" },
      },
      3,
      "turn-1",
    );
    expect(liveNext.action).toBe("emit");
    if (liveNext.action === "emit" && liveNext.item.type === "tool_call") {
      expect(liveNext.item.callId).toBe("mobile-group:2");
      expect(liveNext.turnId).toBe("turn-1");
      if (liveNext.item.detail.type === "plain_text") {
        expect(liveNext.item.detail.label).toBe("2 steps · 7s · Read a.ts");
      }
    }

    // Seeding null deletes active group.
    compactor.seedTailGroup("agent-1", null);
    expect(compactor.activeGroup("agent-1")).toBeNull();

    // resetAgent & clear.
    compactor.seedTailGroup("agent-1", history.tailGroup);
    compactor.seedTailGroup("agent-2", history.tailGroup);
    compactor.resetAgent("agent-1");
    expect(compactor.activeGroup("agent-1")).toBeNull();
    expect(compactor.activeGroup("agent-2")).not.toBeNull();
    compactor.clear();
    expect(compactor.activeGroup("agent-2")).toBeNull();
  });

  it("handles missing or out-of-order history timestamps without bogus elapsed durations", () => {
    const missingFirstTs = compactMobileTimelineEntriesWithState([
      makeEntry(1, { type: "reasoning", text: "a" }, { timestamp: "" }),
      makeEntry(
        2,
        {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/repo/a.ts" },
        },
        { timestamp: "2026-12-27T04:00:10.000Z" },
      ),
    ]).entries;
    const item1 = missingFirstTs[0]!.item;
    if (item1.type === "tool_call" && item1.detail.type === "plain_text") {
      expect(item1.detail.label).toBe("1 step");
    }

    const skewedTs = compactMobileTimelineEntriesWithState([
      makeEntry(1, { type: "reasoning", text: "a" }, { timestamp: "2026-12-27T04:00:20.000Z" }),
      makeEntry(2, { type: "reasoning", text: "b" }, { timestamp: "2026-12-27T04:00:10.000Z" }),
    ]).entries;
    const item2 = skewedTs[0]!.item;
    if (item2.type === "tool_call" && item2.detail.type === "plain_text") {
      expect(item2.detail.label).toBe("Thought");
    }
  });
});
