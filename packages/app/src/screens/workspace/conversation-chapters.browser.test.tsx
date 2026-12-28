import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  publishActiveTimelinePromptSeq,
  useTimelineJumpIntentStore,
} from "@/stores/timeline-jump-intent-store";
import {
  ConversationChaptersDropdown,
  type ConversationChaptersClient,
} from "./conversation-chapters";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const WIDE_HEADER_ROW_STYLE = {
  width: 800,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  overflow: "hidden" as const,
};
const NARROW_HEADER_ROW_STYLE = {
  width: 200,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  overflow: "hidden" as const,
};
const SHRINK_HEADER_GROUP_STYLE = {
  minWidth: 0,
  overflow: "hidden" as const,
  flexShrink: 1,
  flexGrow: 0,
  flexDirection: "row" as const,
  alignItems: "center" as const,
};

const host = document.createElement("div");
host.style.position = "relative";
host.style.width = "1000px";
host.style.height = "720px";
host.style.padding = "24px";
document.body.appendChild(host);
const root = createRoot(host);

afterEach(async () => {
  useTimelineJumpIntentStore.getState().reset();
  await act(async () => root.render(null));
});

function createStubClient(input: {
  topics?: Array<{
    seq: number;
    title: string;
    source?: "provisional" | "living" | "manual";
    createdAt: string;
  }>;
  prompts?: Array<{ seq: number; timestamp: string; preview: string }>;
}): ConversationChaptersClient {
  return {
    getSessionRecap: vi.fn(async () => ({ topics: input.topics ?? [] })),
    listAgentTimelinePrompts: vi.fn(async () => ({ prompts: input.prompts ?? [] })),
  };
}

describe("ConversationChaptersDropdown", () => {
  it("renders a plain static title with zero extra chrome for single-turn or non-agent views", async () => {
    const singleTurnClient = createStubClient({
      prompts: [
        { seq: 1, timestamp: "2026-12-20T10:00:00.000Z", preview: "Just one opening prompt" },
      ],
      topics: [
        { seq: 1, title: "Opening task", source: "living", createdAt: "2026-12-20T10:00:05.000Z" },
      ],
    });

    await act(async () => {
      root.render(
        <View style={{ width: 420 }}>
          <ConversationChaptersDropdown
            title="Opening task"
            serverId="host-1"
            agentId="agent-1"
            workspaceId="ws-1"
            client={singleTurnClient}
          />
        </View>,
      );
    });

    await expect
      .poll(() => singleTurnClient.listAgentTimelinePrompts)
      .toHaveBeenCalledWith("agent-1");
    expect(host.querySelector('[data-testid="workspace-header-title"]')?.textContent).toBe(
      "Opening task",
    );
    expect(host.querySelector('[data-testid="workspace-header-chapters-trigger"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-header-chapters-chevron"]')).toBeNull();

    // Non-agent view (focused tab is terminal/file/etc.) also stays completely chrome-free.
    const multiChapterClient = createStubClient({
      prompts: [
        { seq: 1, timestamp: "2026-12-20T10:00:00.000Z", preview: "First turn" },
        { seq: 8, timestamp: "2026-12-20T10:08:00.000Z", preview: "Second turn" },
      ],
    });

    await act(async () => {
      root.render(
        <View style={{ width: 420 }}>
          <ConversationChaptersDropdown
            title="Terminal"
            serverId="host-1"
            agentId={null}
            workspaceId="ws-1"
            client={multiChapterClient}
          />
        </View>,
      );
    });

    expect(host.querySelector('[data-testid="workspace-header-title"]')?.textContent).toBe(
      "Terminal",
    );
    expect(host.querySelector('[data-testid="workspace-header-chapters-trigger"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-header-chapters-chevron"]')).toBeNull();
    expect(multiChapterClient.listAgentTimelinePrompts).not.toHaveBeenCalled();
  });

  it("opens the Chapters popover, marks the active reading chapter, and triggers a timeline jump on select", async () => {
    const client = createStubClient({
      prompts: [
        {
          seq: 2,
          timestamp: "2026-12-20T10:00:00.000Z",
          preview: "curl https://api.internal/health",
        },
        {
          seq: 12,
          timestamp: "2026-12-20T10:12:00.000Z",
          preview: "Switch to fixing the sidebar hover card",
        },
        {
          seq: 24,
          timestamp: "2026-12-20T10:24:00.000Z",
          preview: "Add browser tests for chapters",
        },
      ],
      topics: [
        {
          seq: 2,
          title: "Investigate health endpoint",
          source: "living",
          createdAt: "2026-12-20T10:01:00.000Z",
        },
        {
          seq: 12,
          title: "Sidebar hover card fix",
          source: "manual",
          createdAt: "2026-12-20T10:13:00.000Z",
        },
      ],
    });

    await act(async () => {
      publishActiveTimelinePromptSeq("host-1", "agent-1", 15);
      root.render(
        <View style={{ width: 420 }}>
          <ConversationChaptersDropdown
            title="Sidebar hover card fix"
            serverId="host-1"
            agentId="agent-1"
            workspaceId="ws-1"
            client={client}
          />
        </View>,
      );
    });

    // Trigger and quiet chevron appear once >= 2 chapters load.
    await expect
      .poll(() => host.querySelector('[data-testid="workspace-header-chapters-trigger"]'))
      .not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-header-chapters-chevron"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-header-title"]')?.textContent).toBe(
      "Sidebar hover card fix",
    );

    // Click the header title trigger to open the anchored Chapters popover.
    const trigger = host.querySelector<HTMLElement>(
      '[data-testid="workspace-header-chapters-trigger"]',
    )!;
    await act(async () => {
      trigger.click();
    });

    await expect
      .poll(() => document.querySelector('[data-testid="workspace-header-chapters-menu"]'))
      .not.toBeNull();

    const item2 = document.querySelector<HTMLElement>(
      '[data-testid="workspace-header-chapter-item-2"]',
    );
    const item12 = document.querySelector<HTMLElement>(
      '[data-testid="workspace-header-chapter-item-12"]',
    );
    const item24 = document.querySelector<HTMLElement>(
      '[data-testid="workspace-header-chapter-item-24"]',
    );
    expect(item2?.textContent).toContain("Investigate health endpoint");
    expect(item12?.textContent).toContain("Sidebar hover card fix");
    expect(item24?.textContent).toContain("Add browser tests for chapters");

    // Active reading position (seq 15) highlights chapter 12, not 2 or 24.
    expect(
      document.querySelector('[data-testid="workspace-header-chapter-current-12"]'),
    ).not.toBeNull();
    expect(document.querySelector('[data-testid="workspace-header-chapter-current-2"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="workspace-header-chapter-current-24"]'),
    ).toBeNull();

    // Updating the active reading position moves the highlight dynamically to chapter 24.
    await act(async () => {
      publishActiveTimelinePromptSeq("host-1", "agent-1", 24);
    });
    expect(
      document.querySelector('[data-testid="workspace-header-chapter-current-24"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="workspace-header-chapter-current-12"]'),
    ).toBeNull();

    // Selecting chapter 2 emits a timeline jump intent and closes the popover.
    await act(async () => {
      item2!.click();
    });

    const pendingJump = useTimelineJumpIntentStore.getState().pendingByAgent["host-1:agent-1"];
    expect(pendingJump).toMatchObject({
      serverId: "host-1",
      agentId: "agent-1",
      seq: 2,
    });

    await expect
      .poll(() => document.querySelector('[data-testid="workspace-header-chapters-menu"]'))
      .toBeNull();
  });

  it("refreshes at most once per activePromptSeq even when chapter RPCs fail or lag behind", async () => {
    const failingClient: ConversationChaptersClient = {
      getSessionRecap: vi.fn(async () => {
        throw new Error("recap unavailable");
      }),
      listAgentTimelinePrompts: vi.fn(async () => ({
        prompts: [{ seq: 1, timestamp: "2026-12-20T10:00:00.000Z", preview: "First turn" }],
      })),
    };

    publishActiveTimelinePromptSeq("host-1", "agent-lag", 10);

    await act(async () => {
      root.render(
        <View style={{ width: 420 }}>
          <ConversationChaptersDropdown
            title="Lagging session"
            serverId="host-1"
            agentId="agent-lag"
            workspaceId="ws-1"
            client={failingClient}
          />
        </View>,
      );
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    // Mount fetch + at most one silent refresh for activePromptSeq=10 (never unbounded).
    expect(failingClient.listAgentTimelinePrompts).toHaveBeenCalledTimes(2);
  });

  it("does not truncate short titles like 'Bot' inside a shrink-wrapped desktop header group, while still clamping long titles", async () => {
    const client = createStubClient({
      prompts: [
        { seq: 1, timestamp: "2026-12-20T10:00:00.000Z", preview: "First turn" },
        { seq: 2, timestamp: "2026-12-20T10:02:00.000Z", preview: "Second turn" },
      ],
      topics: [
        { seq: 1, title: "First", source: "living", createdAt: "2026-12-20T10:00:05.000Z" },
        { seq: 2, title: "Second", source: "living", createdAt: "2026-12-20T10:02:05.000Z" },
      ],
    });

    await act(async () => {
      root.render(
        <View style={WIDE_HEADER_ROW_STYLE}>
          <View style={SHRINK_HEADER_GROUP_STYLE}>
            <ConversationChaptersDropdown
              title="Bot"
              serverId="host-1"
              agentId="agent-short"
              workspaceId="ws-bot"
              client={client}
            />
          </View>
        </View>,
      );
    });

    await expect
      .poll(() => host.querySelector('[data-testid="workspace-header-chapters-trigger"]'))
      .not.toBeNull();

    const shortTitle = host.querySelector<HTMLElement>('[data-testid="workspace-header-title"]')!;
    const shortTrigger = host.querySelector<HTMLElement>(
      '[data-testid="workspace-header-chapters-trigger"]',
    )!;
    // Regression guard: negative marginLeft shrinks the parent fit-content headerTitleTextGroup
    // below the trigger's own width, causing maxWidth: "100%" to truncate short titles like "Bot".
    expect(getComputedStyle(shortTrigger).marginLeft).toBe("0px");
    expect(shortTitle.scrollWidth).toBeLessThanOrEqual(shortTitle.clientWidth);
    expect(shortTrigger.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      shortTrigger.parentElement!.getBoundingClientRect().left,
    );

    // Long title in a narrow 200px header still shrinks cleanly without overflowing its group.
    await act(async () => {
      root.render(
        <View style={NARROW_HEADER_ROW_STYLE}>
          <View style={SHRINK_HEADER_GROUP_STYLE}>
            <ConversationChaptersDropdown
              title="A very long workspace title that must ellipsize inside a narrow desktop header"
              serverId="host-1"
              agentId="agent-long"
              workspaceId="ws-long"
              client={client}
            />
          </View>
        </View>,
      );
    });

    await expect
      .poll(() => host.querySelector('[data-testid="workspace-header-chapters-trigger"]'))
      .not.toBeNull();
    const longTrigger = host.querySelector<HTMLElement>(
      '[data-testid="workspace-header-chapters-trigger"]',
    )!;
    expect(longTrigger.getBoundingClientRect().width).toBeLessThanOrEqual(200);
  });
});
