// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  requestTimelineJump,
  useTimelineJumpIntentStore,
} from "@/stores/timeline-jump-intent-store";
import type { StreamViewportHandle } from "../strategy";
import { useChatOutline } from "./use-chat-outline";

const runtime = vi.hoisted(() => ({
  listAgentTimelinePrompts: vi.fn(),
  fetchAgentTimeline: vi.fn(),
  subscribeAgentTimeline: vi.fn(() => {
    throw new Error("The outline must reuse the viewed timeline");
  }),
}));

vi.mock("@/constants/platform", () => ({ isWeb: true }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getClient: () => runtime,
    fetchAgentTimeline: runtime.fetchAgentTimeline,
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("useChatOutline", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    runtime.listAgentTimelinePrompts.mockReset();
    runtime.fetchAgentTimeline.mockReset();
    runtime.subscribeAgentTimeline.mockClear();
    useTimelineJumpIntentStore.getState().reset();
  });

  it("waits for a served timeline before requesting its prompt index", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({ epoch: "epoch-1", prompts: [] });
    const viewportRef = createRef<StreamViewportHandle>();
    const { rerender } = renderHook(
      ({ agentId, timelineEpoch }) =>
        useChatOutline({
          agentId,
          serverId: "server-1",
          timelineEpoch,
          tail: [],
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { agentId: "draft_msg_1", timelineEpoch: null as string | null } },
    );

    expect(runtime.listAgentTimelinePrompts).not.toHaveBeenCalled();

    rerender({ agentId: "agent-1", timelineEpoch: "epoch-1" });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1));
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledWith("agent-1");
  });

  it("drops a late prompt index after the authoritative timeline epoch changes", async () => {
    const first = deferred<{ epoch: string; prompts: [] }>();
    const second = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    runtime.listAgentTimelinePrompts
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const viewportRef = createRef<StreamViewportHandle>();
    const { result, rerender } = renderHook(
      ({ timelineEpoch }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch,
          tail: [],
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { timelineEpoch: "epoch-1" } },
    );
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1));

    rerender({ timelineEpoch: "epoch-2" });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(2));
    await act(async () => first.resolve({ epoch: "epoch-1", prompts: [] }));
    expect(result.current.prompts).toEqual([]);

    await act(async () =>
      second.resolve({
        epoch: "epoch-2",
        prompts: [{ seq: 2, timestamp: new Date(2).toISOString(), preview: "current prompt" }],
      }),
    );
    await waitFor(() => {
      expect(result.current.prompts).toHaveLength(1);
    });
    expect(result.current.prompts[0]?.seq).toBe(2);
  });

  it("refreshes from viewed user messages without another stream and keeps the newest index", async () => {
    const older = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    const newer = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    runtime.listAgentTimelinePrompts
      .mockResolvedValueOnce({ epoch: "epoch-1", prompts: [] })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const viewportRef = createRef<StreamViewportHandle>();
    const { result, rerender } = renderHook(
      ({ tail }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { tail: [] as import("@/types/stream").StreamItem[] } },
    );
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1));
    const loadedPrompt = (seq: number): import("@/types/stream").StreamItem => ({
      id: `prompt-${seq}`,
      kind: "user_message",
      text: "live prompt",
      timestamp: new Date(seq),
      timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq },
    });
    rerender({ tail: [loadedPrompt(2)] });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(2));
    rerender({ tail: [loadedPrompt(2), loadedPrompt(3)] });
    await waitFor(() => expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(3));
    await act(async () =>
      newer.resolve({
        epoch: "epoch-1",
        prompts: [{ seq: 3, timestamp: new Date(3).toISOString(), preview: "newer" }],
      }),
    );
    await act(async () =>
      older.resolve({
        epoch: "epoch-1",
        prompts: [{ seq: 2, timestamp: new Date(2).toISOString(), preview: "older" }],
      }),
    );

    expect(result.current.prompts.map((prompt) => prompt.seq)).toEqual([3]);
    expect(runtime.subscribeAgentTimeline).not.toHaveBeenCalled();
  });

  it("refreshes after reconnect catch-up and visibility changes without reacting to assistant chunks", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "Unloaded prompt" }],
    });
    const viewportRef = createRef<StreamViewportHandle>();
    const { result, rerender } = renderHook(
      ({ enabled, head, timelineEpoch }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          tail: [],
          head,
          timelineEpoch,
          enabled,
          viewportRef,
          mountedHistoryMessageIds: new Set(),
          onJumpError: vi.fn(),
        }),
      {
        initialProps: {
          enabled: true,
          head: [] as import("@/types/stream").StreamItem[],
          timelineEpoch: "epoch-1",
        },
      },
    );
    await waitFor(() => expect(result.current.prompts[0]?.preview).toBe("Unloaded prompt"));
    rerender({
      enabled: true,
      head: [
        {
          id: "assistant",
          kind: "assistant_message",
          text: "chunk",
          timestamp: new Date(),
          timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
        },
      ],
      timelineEpoch: "epoch-1",
    });
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(1);
    rerender({ enabled: false, head: [], timelineEpoch: "epoch-1" });
    expect(result.current.prompts).toEqual([]);
    // The viewed model publishes the catch-up from the reconnected transport.
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-2",
      prompts: [{ seq: 1, timestamp: new Date(2).toISOString(), preview: "Replaced conversation" }],
    });
    rerender({
      enabled: true,
      head: [
        {
          id: "reconnected-user",
          kind: "user_message",
          text: "Replaced conversation",
          timestamp: new Date(2),
          timelineCursor: { epoch: "epoch-2", seq: 1, anchorSeq: 1 },
        },
      ],
      timelineEpoch: "epoch-2",
    });
    await waitFor(() => expect(result.current.prompts[0]?.preview).toBe("Replaced conversation"));
    expect(runtime.listAgentTimelinePrompts).toHaveBeenCalledTimes(2);
    expect(runtime.subscribeAgentTimeline).not.toHaveBeenCalled();
  });

  it("reports a failed unloaded prompt jump", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    runtime.fetchAgentTimeline.mockRejectedValue(new Error("disconnected"));
    const onJumpError = vi.fn();
    const viewportRef = createRef<StreamViewportHandle>();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError,
      }),
    );
    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => result.current.jumpToPrompt(1));

    await waitFor(() => expect(onJumpError).toHaveBeenCalledOnce());
  });

  it("reveals an already-loaded older prompt before scrolling to it", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    const scrollToMessage = vi.fn();
    const revealLoadedMessage = vi.fn(() => true);
    const viewport: StreamViewportHandle = {
      scrollToBottom: vi.fn(),
      prepareForViewportChange: vi.fn(),
      holdRow: vi.fn(),
      scrollToMessage,
    };
    const viewportRef = { current: viewport };
    const tail = [
      {
        id: "older-prompt",
        kind: "user_message" as const,
        text: "prompt",
        timestamp: new Date(1),
        timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
      },
    ];
    const { result, rerender } = renderHook(
      ({ mountedHistoryMessageIds }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
          mountedHistoryMessageIds,
          revealLoadedMessage,
        }),
      { initialProps: { mountedHistoryMessageIds: new Set<string>() } },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => result.current.jumpToPrompt(1));
    expect(revealLoadedMessage).toHaveBeenCalledWith("older-prompt");
    expect(scrollToMessage).not.toHaveBeenCalled();

    rerender({ mountedHistoryMessageIds: new Set(["older-prompt"]) });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("older-prompt"));
  });

  it("reveals a fetched prompt that lands outside the mounted history window", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 1, timestamp: new Date(1).toISOString(), preview: "prompt" }],
    });
    const fetch = deferred<void>();
    runtime.fetchAgentTimeline.mockReturnValue(fetch.promise);
    const scrollToMessage = vi.fn();
    const revealLoadedMessage = vi.fn(() => true);
    const viewportRef = {
      current: {
        scrollToBottom: vi.fn(),
        prepareForViewportChange: vi.fn(),
        holdRow: vi.fn(),
        scrollToMessage,
      },
    };
    const fetchedPrompt = {
      id: "fetched-prompt",
      kind: "user_message" as const,
      text: "prompt",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    };
    const { result, rerender } = renderHook(
      ({ tail, mountedHistoryMessageIds }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch: "epoch-1",
          tail,
          head: [],
          enabled: true,
          viewportRef,
          onJumpError: vi.fn(),
          mountedHistoryMessageIds,
          revealLoadedMessage,
        }),
      {
        initialProps: {
          tail: [] as (typeof fetchedPrompt)[],
          mountedHistoryMessageIds: new Set<string>(),
        },
      },
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    act(() => result.current.jumpToPrompt(1));
    await waitFor(() => expect(runtime.fetchAgentTimeline).toHaveBeenCalledOnce());

    rerender({ tail: [fetchedPrompt], mountedHistoryMessageIds: new Set<string>() });
    await waitFor(() => expect(revealLoadedMessage).toHaveBeenCalledWith(fetchedPrompt.id));
    expect(scrollToMessage).not.toHaveBeenCalled();

    rerender({ tail: [fetchedPrompt], mountedHistoryMessageIds: new Set([fetchedPrompt.id]) });
    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledOnce());
    expect(scrollToMessage).toHaveBeenCalledWith(fetchedPrompt.id);
    await act(async () => fetch.resolve());
  });

  it("jumps directly to a loaded prompt in the live head", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 2, timestamp: new Date(2).toISOString(), preview: "prompt" }],
    });
    const scrollToMessage = vi.fn();
    const viewport: StreamViewportHandle = {
      scrollToBottom: vi.fn(),
      prepareForViewportChange: vi.fn(),
      holdRow: vi.fn(),
      scrollToMessage,
    };
    const livePrompt = {
      id: "live-prompt",
      kind: "user_message" as const,
      text: "prompt",
      timestamp: new Date(2),
      timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
    };
    const revealLoadedMessage = vi.fn();
    revealLoadedMessage.mockReturnValue(false);
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [livePrompt],
        enabled: true,
        viewportRef: { current: viewport },
        onJumpError: vi.fn(),
        mountedHistoryMessageIds: new Set<string>(),
        revealLoadedMessage,
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(1));
    await act(async () => result.current.jumpToPrompt(2));
    expect(scrollToMessage).toHaveBeenCalledWith("live-prompt");
  });

  it("highlights the latest prompt while at the live bottom even when viewport top is in an earlier turn", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "Turn 1" },
        { seq: 5, timestamp: new Date(5).toISOString(), preview: "Turn 2" },
        { seq: 10, timestamp: new Date(10).toISOString(), preview: "Turn 3" },
      ],
    });
    let atBottom = true;
    const listeners = new Set<() => void>();
    const nearBottom = {
      get: () => atBottom,
      set: (next: boolean) => {
        if (next === atBottom) return;
        atBottom = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const viewportRef = createRef<StreamViewportHandle>();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
        nearBottom,
        isTimelineDetached: false,
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(3));
    // Viewport top sits inside Turn 2 (seq 7), while the user is reading at the bottom.
    act(() => result.current.reportReadingPosition(7));
    expect(result.current.activePrompt.getActiveSeq()).toBe(10);

    // Scrolling up off the bottom immediately switches to Turn 2.
    act(() => {
      nearBottom.set(false);
      result.current.reportReadingPosition(7);
    });
    expect(result.current.activePrompt.getActiveSeq()).toBe(5);

    // Returning to the bottom highlights Turn 3 again.
    act(() => nearBottom.set(true));
    expect(result.current.activePrompt.getActiveSeq()).toBe(10);
  });

  it("keeps a bottom-clamped jumped prompt highlighted until the reader scrolls off the bottom", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "Turn 1" },
        { seq: 5, timestamp: new Date(5).toISOString(), preview: "Turn 2" },
        { seq: 10, timestamp: new Date(10).toISOString(), preview: "Turn 3" },
      ],
    });
    let atBottom = true;
    const listeners = new Set<() => void>();
    const nearBottom = {
      get: () => atBottom,
      set: (next: boolean) => {
        if (next === atBottom) return;
        atBottom = next;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const scrollToMessage = vi.fn();
    const viewportRef = {
      current: {
        scrollToBottom: vi.fn(),
        prepareForViewportChange: vi.fn(),
        holdRow: vi.fn(),
        scrollToMessage,
      },
    };
    const turn2 = {
      id: "prompt-5",
      kind: "user_message" as const,
      text: "Turn 2",
      timestamp: new Date(5),
      timelineCursor: { epoch: "epoch-1", seq: 5, anchorSeq: 5 },
    };
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [turn2],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
        nearBottom,
        isTimelineDetached: false,
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(3));
    act(() => {
      result.current.jumpToPrompt(5);
      // Scroll clamps at maxScrollTop so viewport top stays inside Turn 1 (seq 3).
      result.current.reportReadingPosition(3);
    });
    expect(result.current.activePrompt.getActiveSeq()).toBe(5);

    // Once the reader scrolls up off the bottom, tracking resumes from the reading line.
    act(() => {
      nearBottom.set(false);
      result.current.reportReadingPosition(2);
    });
    expect(result.current.activePrompt.getActiveSeq()).toBe(1);
  });

  it("consumes a pending timeline jump once the prompt index is ready and clears the intent", async () => {
    const promptIndex = deferred<{
      epoch: string;
      prompts: Array<{ seq: number; timestamp: string; preview: string }>;
    }>();
    runtime.listAgentTimelinePrompts.mockReturnValue(promptIndex.promise);
    runtime.fetchAgentTimeline.mockResolvedValue(undefined);
    requestTimelineJump({
      serverId: "server-1",
      agentId: "agent-1",
      seq: 7,
    });

    const viewportRef = createRef<StreamViewportHandle>();
    renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );

    // Still waiting for index: jump intent must remain pending.
    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["server-1:agent-1"]).toBeDefined();

    await act(async () => {
      promptIndex.resolve({
        epoch: "epoch-1",
        prompts: [{ seq: 7, timestamp: new Date(7).toISOString(), preview: "Billing fix" }],
      });
    });

    await waitFor(() => expect(runtime.fetchAgentTimeline).toHaveBeenCalledOnce());
    expect(runtime.fetchAgentTimeline).toHaveBeenCalledWith(
      "server-1",
      "agent-1",
      expect.objectContaining({
        direction: "before",
        cursor: expect.objectContaining({ epoch: "epoch-1" }),
      }),
    );
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["server-1:agent-1"]).toBeUndefined();
  });

  it("waits to consume a pending timeline jump until enabled and timelineEpoch is ready", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [{ seq: 4, timestamp: new Date(4).toISOString(), preview: "Turn 4" }],
    });
    runtime.fetchAgentTimeline.mockResolvedValue(undefined);
    requestTimelineJump({ serverId: "server-1", agentId: "agent-1", seq: 4 });

    const viewportRef = createRef<StreamViewportHandle>();
    const { rerender } = renderHook(
      ({ enabled, timelineEpoch }) =>
        useChatOutline({
          agentId: "agent-1",
          serverId: "server-1",
          timelineEpoch,
          tail: [],
          head: [],
          enabled,
          viewportRef,
          onJumpError: vi.fn(),
        }),
      { initialProps: { enabled: false, timelineEpoch: null as string | null } },
    );

    expect(runtime.fetchAgentTimeline).not.toHaveBeenCalled();
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["server-1:agent-1"]?.seq).toBe(4);

    rerender({ enabled: true, timelineEpoch: "epoch-1" });
    await waitFor(() => expect(runtime.fetchAgentTimeline).toHaveBeenCalledOnce());
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["server-1:agent-1"]).toBeUndefined();
  });

  it("mirrors activePrompt updates to the timeline jump intent store", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "Turn 1" },
        { seq: 5, timestamp: new Date(5).toISOString(), preview: "Turn 2" },
      ],
    });
    const viewportRef = createRef<StreamViewportHandle>();
    const { result } = renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.prompts).toHaveLength(2));
    act(() => result.current.reportReadingPosition(6));
    expect(useTimelineJumpIntentStore.getState().activePromptSeqByAgent["server-1:agent-1"]).toBe(
      5,
    );

    act(() => result.current.reportReadingPosition(2));
    expect(useTimelineJumpIntentStore.getState().activePromptSeqByAgent["server-1:agent-1"]).toBe(
      1,
    );
  });

  it("resolves a non-exact recall jump seq (e.g. assistant or memory seq) to its enclosing turn prompt", async () => {
    runtime.listAgentTimelinePrompts.mockResolvedValue({
      epoch: "epoch-1",
      prompts: [
        { seq: 1, timestamp: new Date(1).toISOString(), preview: "Turn 1" },
        { seq: 10, timestamp: new Date(10).toISOString(), preview: "Turn 2" },
        { seq: 20, timestamp: new Date(20).toISOString(), preview: "Turn 3" },
      ],
    });
    const scrollToMessage = vi.fn();
    const viewportRef = {
      current: {
        scrollToBottom: vi.fn(),
        prepareForViewportChange: vi.fn(),
        holdRow: vi.fn(),
        scrollToMessage,
      },
    };
    const turn2 = {
      id: "prompt-10",
      kind: "user_message" as const,
      text: "Turn 2",
      timestamp: new Date(10),
      timelineCursor: { epoch: "epoch-1", seq: 10, anchorSeq: 10 },
    };

    requestTimelineJump({
      serverId: "server-1",
      agentId: "agent-1",
      seq: 15,
    });

    renderHook(() =>
      useChatOutline({
        agentId: "agent-1",
        serverId: "server-1",
        timelineEpoch: "epoch-1",
        tail: [turn2],
        head: [],
        enabled: true,
        viewportRef,
        onJumpError: vi.fn(),
      }),
    );

    await waitFor(() => expect(scrollToMessage).toHaveBeenCalledWith("prompt-10"));
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["server-1:agent-1"]).toBeUndefined();
  });
});
