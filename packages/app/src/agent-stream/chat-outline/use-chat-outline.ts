import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { AgentTimelinePromptIndexPayload } from "@getpaseo/client/internal/daemon-client";
import { isWeb } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  clearTimelineJump,
  publishActiveTimelinePromptSeq,
  usePendingTimelineJump,
} from "@/stores/timeline-jump-intent-store";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import type { StreamItem } from "@/types/stream";
import type { NearBottom } from "../near-bottom";
import type { StreamViewportHandle } from "../strategy";
import {
  createActivePromptPublisher,
  resolveActivePromptSeq,
  shouldAcceptPromptIndexEpoch,
  type ActivePromptSource,
  type ChatOutlinePrompt,
} from "./model";

const NO_PROMPTS: ChatOutlinePrompt[] = [];
const NO_STREAM_ITEMS: StreamItem[] = [];

interface PendingPromptJump {
  requestId: number;
  seq: number;
  fetchSettled: boolean;
  hasScrolled: boolean;
}

interface PinnedPromptJump {
  seq: number;
  bottomClamped: boolean;
}

export interface UseChatOutlineInput {
  agentId: string;
  serverId: string;
  timelineEpoch: string | null;
  tail: StreamItem[];
  head: StreamItem[] | undefined;
  enabled: boolean;
  viewportRef: RefObject<StreamViewportHandle | null>;
  onJumpError: () => void;
  // Message ids of the history the viewport has mounted. Live head messages are always mounted.
  mountedHistoryMessageIds?: ReadonlySet<string>;
  revealLoadedMessage?: (messageId: string) => boolean;
  // External bottom-proximity state so reading at the live end highlights the latest turn
  // even when that turn is shorter than the viewport.
  nearBottom?: NearBottom;
  isTimelineDetached?: boolean;
}

export interface ChatOutline {
  prompts: ChatOutlinePrompt[];
  activePrompt: ActivePromptSource;
  jumpToPrompt: (seq: number) => void;
  reportReadingPosition: (seq: number | null) => void;
}

function latestPromptSeqIn(items: StreamItem[], timelineEpoch: string | null): number {
  let latest = -1;
  for (const item of items) {
    if (item.kind === "user_message" && item.timelineCursor?.epoch === timelineEpoch) {
      latest = Math.max(latest, item.timelineCursor.seq);
    }
  }
  return latest;
}

function findLoadedItem(
  tail: StreamItem[],
  head: StreamItem[],
  predicate: (item: StreamItem) => boolean,
): StreamItem | undefined {
  return tail.find(predicate) ?? head.find(predicate);
}

export function useChatOutline({
  agentId,
  serverId,
  timelineEpoch,
  tail,
  head,
  enabled,
  viewportRef,
  onJumpError,
  mountedHistoryMessageIds,
  revealLoadedMessage,
  nearBottom,
  isTimelineDetached = false,
}: UseChatOutlineInput): ChatOutline {
  const [index, setIndex] = useState<AgentTimelinePromptIndexPayload | null>(null);
  const [pendingJump, setPendingJump] = useState<PendingPromptJump | null>(null);
  const [activePrompt] = useState(createActivePromptPublisher);
  const pendingTimelineJump = usePendingTimelineJump(serverId, agentId);
  const readingSeqRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<PendingPromptJump | null>(null);
  pendingJumpRef.current = pendingJump;
  const pinnedJumpRef = useRef<PinnedPromptJump | null>(null);
  const previousLatestPromptSeqRef = useRef<number>(-1);
  const nextJumpRequestIdRef = useRef(0);
  const nextIndexRequestIdRef = useRef(0);
  // A disabled outline (every native viewport) must not pay for the timeline per delta.
  const loadedTail = enabled ? tail : NO_STREAM_ITEMS;
  const loadedHead = enabled ? (head ?? NO_STREAM_ITEMS) : NO_STREAM_ITEMS;
  const prompts = enabled ? (index?.prompts ?? NO_PROMPTS) : NO_PROMPTS;

  // The viewed timeline already owns live delivery and reconnect catch-up. Its complete
  // loaded items (including rows outside the mounted window) invalidate the prompt index.
  // Only the head changes per streamed delta, so the tail's contribution is memoized.
  const tailPromptSeq = useMemo(
    () => latestPromptSeqIn(loadedTail, timelineEpoch),
    [loadedTail, timelineEpoch],
  );
  const latestPromptSeq = Math.max(tailPromptSeq, latestPromptSeqIn(loadedHead, timelineEpoch));

  useEffect(() => setIndex(null), [agentId, enabled, serverId, timelineEpoch]);

  // Only a timeline the daemon has served can be indexed. A draft's optimistic stream has no
  // epoch, and its id names no agent the daemon knows.
  useEffect(() => {
    if (!isWeb || !enabled || timelineEpoch === null) {
      setIndex(null);
      return;
    }
    const client = getHostRuntimeStore().getClient(serverId);
    if (!client) return;
    let active = true;
    const refresh = () => {
      const requestId = ++nextIndexRequestIdRef.current;
      void client
        .listAgentTimelinePrompts(agentId)
        .then((payload) => {
          if (
            active &&
            requestId === nextIndexRequestIdRef.current &&
            shouldAcceptPromptIndexEpoch(timelineEpoch, payload.epoch)
          ) {
            setIndex(payload);
          }
          return undefined;
        })
        .catch(() => undefined);
    };
    refresh();
    return () => {
      active = false;
    };
  }, [agentId, enabled, serverId, timelineEpoch, latestPromptSeq]);

  const publishActivePromptSeq = useStableEvent((seq: number | null) => {
    activePrompt.publish(seq);
    publishActiveTimelinePromptSeq(serverId, agentId, seq);
  });

  // The transcript resolves display rows (including Markdown blocks and plugin cards) to
  // timeline positions. The outline uses the complete index, including unloaded prompts.
  const publishActivePrompt = useStableEvent(() => {
    const isAtLiveBottom = !isTimelineDetached && nearBottom?.get() === true;
    const pinned = pinnedJumpRef.current;
    if (pinned !== null) {
      if (prompts.some((prompt) => prompt.seq === pinned.seq)) {
        publishActivePromptSeq(pinned.seq);
        return;
      }
      if (prompts.length > 0) {
        pinnedJumpRef.current = null;
      }
    }
    if (isAtLiveBottom && prompts.length > 0) {
      publishActivePromptSeq(prompts.at(-1)!.seq);
      return;
    }
    publishActivePromptSeq(resolveActivePromptSeq(prompts, readingSeqRef.current));
  });

  const reportReadingPosition = useStableEvent((seq: number | null) => {
    readingSeqRef.current = seq;
    const pinned = pinnedJumpRef.current;
    if (pinned !== null) {
      const resolved = resolveActivePromptSeq(prompts, seq);
      const isAtLiveBottom = !isTimelineDetached && nearBottom?.get() === true;
      if (resolved === pinned.seq) {
        pinnedJumpRef.current = null;
      } else if (isAtLiveBottom) {
        // Jumping to a prompt near the bottom clamps scrollTop at maxScrollTop, leaving
        // the viewport top inside an earlier turn. Keep the clicked prompt highlighted
        // until the reader scrolls back off the bottom.
        pinned.bottomClamped = true;
      } else if (pendingJumpRef.current === null) {
        pinnedJumpRef.current = null;
      }
    }
    publishActivePrompt();
  });

  useEffect(() => {
    if (!nearBottom) return;
    return nearBottom.subscribe(() => {
      const isAtLiveBottom = !isTimelineDetached && nearBottom.get();
      const pinned = pinnedJumpRef.current;
      if (pinned !== null) {
        if (isAtLiveBottom) {
          pinned.bottomClamped = true;
        } else if (pinned.bottomClamped) {
          pinnedJumpRef.current = null;
        }
      }
      publishActivePrompt();
    });
  }, [isTimelineDetached, nearBottom, publishActivePrompt]);

  useEffect(() => {
    nextJumpRequestIdRef.current += 1;
    setPendingJump(null);
    readingSeqRef.current = null;
    pinnedJumpRef.current = null;
    previousLatestPromptSeqRef.current = -1;
    publishActivePromptSeq(null);
  }, [agentId, publishActivePromptSeq, serverId, timelineEpoch]);

  // Clear any bottom-clamped jump pin when a brand-new user prompt arrives so the rail
  // advances to the new turn at the bottom of the transcript.
  useEffect(() => {
    const previous = previousLatestPromptSeqRef.current;
    previousLatestPromptSeqRef.current = latestPromptSeq;
    if (previous >= 0 && latestPromptSeq > previous) {
      pinnedJumpRef.current = null;
    }
  }, [latestPromptSeq]);

  // The transcript reports its reading position long before the index arrives, and a reader
  // who never scrolls would otherwise sit on an unmarked rail.
  useEffect(() => {
    publishActivePrompt();
  }, [isTimelineDetached, prompts, publishActivePrompt]);

  useEffect(() => {
    if (pendingJump === null) return;
    const target = findLoadedItem(
      loadedTail,
      loadedHead,
      (item) => item.timelineCursor?.seq === pendingJump.seq,
    );
    if (target) {
      if (pendingJump.hasScrolled) return;
      const isMounted =
        mountedHistoryMessageIds === undefined ||
        mountedHistoryMessageIds.has(target.id) ||
        loadedHead.includes(target);
      if (!isMounted) {
        revealLoadedMessage?.(target.id);
        return;
      }
      viewportRef.current?.scrollToMessage?.(target.id);
      setPendingJump((current) => {
        if (current?.requestId !== pendingJump.requestId) return current;
        return { ...current, hasScrolled: true };
      });
      return;
    }
    if (pendingJump.fetchSettled) setPendingJump(null);
  }, [
    loadedHead,
    loadedTail,
    mountedHistoryMessageIds,
    pendingJump,
    revealLoadedMessage,
    viewportRef,
  ]);

  const jumpToPrompt = useStableEvent((seq: number) => {
    nextJumpRequestIdRef.current += 1;
    setPendingJump(null);
    pinnedJumpRef.current = { seq, bottomClamped: false };
    publishActivePrompt();
    const loaded = findLoadedItem(
      loadedTail,
      loadedHead,
      (item) => item.timelineCursor?.seq === seq,
    );
    if (loaded) {
      if (revealLoadedMessage?.(loaded.id)) {
        const requestId = nextJumpRequestIdRef.current;
        setPendingJump({ requestId, seq, fetchSettled: true, hasScrolled: false });
        return;
      }
      viewportRef.current?.scrollToMessage?.(loaded.id);
      return;
    }
    if (!index) {
      pinnedJumpRef.current = null;
      publishActivePrompt();
      return;
    }
    const requestId = nextJumpRequestIdRef.current;
    setPendingJump({ requestId, seq, fetchSettled: false, hasScrolled: false });
    void getHostRuntimeStore()
      .fetchAgentTimeline(serverId, agentId, planTimelinePromptJump({ epoch: index.epoch, seq }))
      .catch((error: unknown) => {
        console.warn("Failed to load a Chat outline window", error);
        pinnedJumpRef.current = null;
        publishActivePrompt();
        onJumpError();
      })
      .finally(() => {
        setPendingJump((current) => {
          if (current?.requestId !== requestId) return current;
          return { ...current, fetchSettled: true };
        });
      });
  });

  useEffect(() => {
    if (!pendingTimelineJump || !enabled || timelineEpoch === null || index === null) {
      return;
    }
    clearTimelineJump(serverId, agentId, pendingTimelineJump.requestId);
    const hasExactItem =
      prompts.some((prompt) => prompt.seq === pendingTimelineJump.seq) ||
      Boolean(
        findLoadedItem(
          loadedTail,
          loadedHead,
          (item) => item.timelineCursor?.seq === pendingTimelineJump.seq,
        ),
      );
    const targetSeq = hasExactItem
      ? pendingTimelineJump.seq
      : (resolveActivePromptSeq(prompts, pendingTimelineJump.seq) ??
        prompts[0]?.seq ??
        pendingTimelineJump.seq);
    jumpToPrompt(targetSeq);
  }, [
    agentId,
    enabled,
    index,
    jumpToPrompt,
    loadedHead,
    loadedTail,
    pendingTimelineJump,
    prompts,
    serverId,
    timelineEpoch,
  ]);

  return { prompts, activePrompt, jumpToPrompt, reportReadingPosition };
}
