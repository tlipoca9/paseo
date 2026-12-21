import { describe, expect, it } from "vitest";
import {
  buildConversationChapters,
  resolveActiveChapterSeq,
} from "./conversation-chapters-model";

describe("buildConversationChapters", () => {
  it("returns an empty list when both topics and prompts are empty or null", () => {
    expect(buildConversationChapters({})).toEqual([]);
    expect(buildConversationChapters({ topics: null, prompts: null })).toEqual([]);
    expect(buildConversationChapters({ topics: [], prompts: [] })).toEqual([]);
  });

  it("maps raw prompts to ordered chapters with trimmed single-line titles and untitled fallback", () => {
    const chapters = buildConversationChapters({
      prompts: [
        {
          seq: 12,
          timestamp: "2026-12-20T10:12:00.000Z",
          preview: "   \n   ",
        },
        {
          seq: 2,
          timestamp: "2026-12-20T10:02:00.000Z",
          preview: "  Fix   the\nlogin redirect   bug  ",
        },
      ],
      formatUntitledTurn: (index) => `Turn ${index}`,
    });

    expect(chapters).toEqual([
      {
        id: "prompt:2",
        seq: 2,
        title: "Fix the login redirect bug",
        kind: "prompt",
        timestamp: "2026-12-20T10:02:00.000Z",
      },
      {
        id: "prompt:12",
        seq: 12,
        title: "Turn 2",
        kind: "prompt",
        timestamp: "2026-12-20T10:12:00.000Z",
      },
    ]);
  });

  it("truncates overly long raw prompt previews cleanly with an ellipsis", () => {
    const longPrompt =
      "Investigate why the production background worker keeps retrying webhook deliveries after receiving a 429 response from upstream";
    const chapters = buildConversationChapters({
      prompts: [
        {
          seq: 1,
          timestamp: "2026-12-20T10:00:00.000Z",
          preview: longPrompt,
        },
      ],
    });

    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.title.length).toBeLessThanOrEqual(72);
    expect(chapters[0]?.title.endsWith("…")).toBe(true);
  });

  it("prefers Living Title and manual topic labels over raw prompts at or near the same seq", () => {
    const chapters = buildConversationChapters({
      prompts: [
        { seq: 1, timestamp: "2026-12-20T10:00:00.000Z", preview: "curl https://example.com/api | jq ." },
        { seq: 8, timestamp: "2026-12-20T10:08:00.000Z", preview: "Now let's switch to fixing the sidebar layout" },
        { seq: 15, timestamp: "2026-12-20T10:15:00.000Z", preview: "Can you add unit tests for the new hook?" },
      ],
      topics: [
        { seq: 1, title: "Raw provisional title", source: "provisional", createdAt: "2026-12-20T10:00:01.000Z" },
        { seq: 2, title: "Debug API response payload", source: "living", createdAt: "2026-12-20T10:01:00.000Z" },
        { seq: 8, title: "Sidebar layout fix", source: "living", createdAt: "2026-12-20T10:09:00.000Z" },
        { seq: 8, title: "Custom Sidebar Polish", source: "manual", createdAt: "2026-12-20T10:10:00.000Z" },
      ],
    });

    expect(chapters).toEqual([
      {
        id: "topic:1",
        seq: 1,
        title: "Debug API response payload",
        kind: "topic",
        timestamp: "2026-12-20T10:00:00.000Z",
      },
      {
        id: "topic:8",
        seq: 8,
        title: "Custom Sidebar Polish",
        kind: "topic",
        timestamp: "2026-12-20T10:08:00.000Z",
      },
      {
        id: "prompt:15",
        seq: 15,
        title: "Can you add unit tests for the new hook?",
        kind: "prompt",
        timestamp: "2026-12-20T10:15:00.000Z",
      },
    ]);
  });

  it("attaches a topic recorded at seq 0 to the opening prompt when close, and preserves standalone topics", () => {
    const chapters = buildConversationChapters({
      prompts: [
        { seq: 1, timestamp: "2026-12-20T10:00:00.000Z", preview: "Initial prompt" },
      ],
      topics: [
        { seq: 0, title: "Opening investigation", source: "living", createdAt: "2026-12-20T10:00:05.000Z" },
        { seq: 20, title: "Follow-up deployment plan", source: "living", createdAt: "2026-12-20T10:20:00.000Z" },
      ],
    });

    expect(chapters).toEqual([
      {
        id: "topic:1",
        seq: 1,
        title: "Opening investigation",
        kind: "topic",
        timestamp: "2026-12-20T10:00:00.000Z",
      },
      {
        id: "topic:20",
        seq: 20,
        title: "Follow-up deployment plan",
        kind: "topic",
        timestamp: "2026-12-20T10:20:00.000Z",
      },
    ]);
  });

  it("supports topics-only conversations when prompt index is empty", () => {
    const chapters = buildConversationChapters({
      topics: [
        { seq: 10, title: "Stage Two", source: "living", createdAt: "2026-12-20T10:10:00.000Z" },
        { seq: 2, title: "Stage One", source: "living", createdAt: "2026-12-20T10:02:00.000Z" },
        { seq: 2, title: "  ", source: "manual", createdAt: "2026-12-20T10:03:00.000Z" },
      ],
      prompts: [],
    });

    expect(chapters).toEqual([
      {
        id: "topic:2",
        seq: 2,
        title: "Stage One",
        kind: "topic",
        timestamp: "2026-12-20T10:02:00.000Z",
      },
      {
        id: "topic:10",
        seq: 10,
        title: "Stage Two",
        kind: "topic",
        timestamp: "2026-12-20T10:10:00.000Z",
      },
    ]);
  });
});

describe("resolveActiveChapterSeq", () => {
  const chapters = buildConversationChapters({
    prompts: [
      { seq: 2, timestamp: "2026-12-20T10:00:00.000Z", preview: "First" },
      { seq: 10, timestamp: "2026-12-20T10:10:00.000Z", preview: "Second" },
      { seq: 25, timestamp: "2026-12-20T10:25:00.000Z", preview: "Third" },
    ],
  });

  it("returns null when activePromptSeq is null or chapters is empty", () => {
    expect(resolveActiveChapterSeq(chapters, null)).toBeNull();
    expect(resolveActiveChapterSeq([], 10)).toBeNull();
  });

  it("returns the exact chapter seq when activePromptSeq matches a chapter", () => {
    expect(resolveActiveChapterSeq(chapters, 2)).toBe(2);
    expect(resolveActiveChapterSeq(chapters, 10)).toBe(10);
    expect(resolveActiveChapterSeq(chapters, 25)).toBe(25);
  });

  it("returns the latest chapter at or before activePromptSeq", () => {
    expect(resolveActiveChapterSeq(chapters, 1)).toBeNull();
    expect(resolveActiveChapterSeq(chapters, 9)).toBe(2);
    expect(resolveActiveChapterSeq(chapters, 18)).toBe(10);
    expect(resolveActiveChapterSeq(chapters, 99)).toBe(25);
  });
});
