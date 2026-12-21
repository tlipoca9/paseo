import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type {
  AgentTimelinePromptIndexPayload,
  GetSessionRecapPayload,
} from "@getpaseo/client/internal/daemon-client";
import { ChevronDown } from "lucide-react-native";
import { ScreenTitle } from "@/components/headers/screen-title";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isWeb } from "@/constants/platform";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  requestTimelineJump,
  useActiveTimelinePromptSeq,
} from "@/stores/timeline-jump-intent-store";
import type { Theme } from "@/styles/theme";
import {
  buildConversationChapters,
  resolveActiveChapterSeq,
  type ConversationChapter,
  type ConversationChapterPrompt,
  type ConversationChapterTopic,
} from "./conversation-chapters-model";

const ThemedChevronDown = withUnistyles(ChevronDown);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface ConversationChaptersClient {
  getSessionRecap: (options?: {
    agentId?: string;
    workspaceId?: string;
  }) => Promise<Pick<GetSessionRecapPayload, "topics">>;
  listAgentTimelinePrompts: (
    agentId: string,
  ) => Promise<Pick<AgentTimelinePromptIndexPayload, "prompts">>;
}

export interface ConversationChaptersDropdownProps {
  title: string;
  serverId: string | null | undefined;
  agentId: string | null | undefined;
  workspaceId?: string | null;
  /** Desktop Web eligibility gate; when false, renders plain ScreenTitle with zero extra chrome. */
  enabled?: boolean;
  /** Optional daemon client override (defaults to host runtime client for serverId). */
  client?: ConversationChaptersClient | null;
}

interface ChaptersFetchState {
  key: string | null;
  topics: readonly ConversationChapterTopic[];
  prompts: readonly ConversationChapterPrompt[];
}

const EMPTY_FETCH_STATE: ChaptersFetchState = {
  key: null,
  topics: [],
  prompts: [],
};

function ChapterLeadingDot({
  kind,
  active,
}: {
  kind: ConversationChapter["kind"];
  active: boolean;
}) {
  return (
    <View style={styles.dotSlot}>
      <View
        style={[
          styles.dot,
          kind === "topic" ? styles.dotTopic : styles.dotPrompt,
          active ? styles.dotActive : null,
        ]}
      />
    </View>
  );
}

/**
 * Desktop workspace header title wrapped with an on-demand Chapters popover for
 * multi-turn or multi-topic agent conversations.
 *
 * When the focused tab is not an agent, or the conversation has fewer than 2
 * chapters, renders the plain static `<ScreenTitle>` with zero extra chrome.
 */
export function ConversationChaptersDropdown({
  title,
  serverId,
  agentId,
  workspaceId,
  enabled = true,
  client: injectedClient,
}: ConversationChaptersDropdownProps) {
  const { t } = useTranslation();
  const isEligible = isWeb && enabled && Boolean(serverId && agentId);
  const agentKey = isEligible ? `${serverId}:${agentId}` : null;

  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [fetchState, setFetchState] = useState<ChaptersFetchState>(EMPTY_FETCH_STATE);
  const requestSeqRef = useRef(0);
  const lastRefreshedActiveSeqRef = useRef<number | null>(null);

  const activePromptSeq = useActiveTimelinePromptSeq(
    isEligible ? serverId : null,
    isEligible ? agentId : null,
  );

  const refreshChapters = useCallback(() => {
    if (!isEligible || !serverId || !agentId || !agentKey) {
      setFetchState(EMPTY_FETCH_STATE);
      return;
    }
    const resolvedClient: ConversationChaptersClient | null =
      injectedClient !== undefined ? injectedClient : getHostRuntimeStore().getClient(serverId);
    if (!resolvedClient) {
      setFetchState(EMPTY_FETCH_STATE);
      return;
    }

    const requestSeq = ++requestSeqRef.current;
    void Promise.allSettled([
      resolvedClient.getSessionRecap({
        agentId,
        ...(workspaceId ? { workspaceId } : {}),
      }),
      resolvedClient.listAgentTimelinePrompts(agentId),
    ]).then(([recapResult, promptsResult]) => {
      if (requestSeq !== requestSeqRef.current) return;
      const topics =
        recapResult.status === "fulfilled" && Array.isArray(recapResult.value?.topics)
          ? recapResult.value.topics
          : [];
      const prompts =
        promptsResult.status === "fulfilled" && Array.isArray(promptsResult.value?.prompts)
          ? promptsResult.value.prompts
          : [];
      setFetchState({ key: agentKey, topics, prompts });
    });
  }, [agentId, agentKey, injectedClient, isEligible, serverId, workspaceId]);

  // Reset immediately when switching away from an agent or switching agents.
  useEffect(() => {
    requestSeqRef.current += 1;
    lastRefreshedActiveSeqRef.current = null;
    setOpen(false);
    setFetchState(EMPTY_FETCH_STATE);
  }, [agentKey]);

  // Fetch chapters on mount / agent change / title update (e.g. Living Title update).
  useEffect(() => {
    if (!isEligible) return;
    refreshChapters();
  }, [isEligible, refreshChapters, title]);

  const formatUntitledTurn = useCallback(
    (index: number) => t("workspace.chapters.untitledTurn", { index }),
    [t],
  );

  const chapters = useMemo(() => {
    if (!agentKey || fetchState.key !== agentKey) {
      return [];
    }
    return buildConversationChapters({
      topics: fetchState.topics,
      prompts: fetchState.prompts,
      formatUntitledTurn,
    });
  }, [agentKey, fetchState, formatUntitledTurn]);

  // If the active reading position advances past known chapters (e.g. a new turn arrives),
  // refresh silently at most once per activePromptSeq so a failed or lagging fetch cannot loop.
  useEffect(() => {
    if (!isEligible || activePromptSeq === null) return;
    if (lastRefreshedActiveSeqRef.current === activePromptSeq) return;
    const maxKnownSeq = chapters.length > 0 ? chapters[chapters.length - 1]!.seq : -1;
    if (activePromptSeq > maxKnownSeq) {
      lastRefreshedActiveSeqRef.current = activePromptSeq;
      refreshChapters();
    }
  }, [activePromptSeq, chapters, isEligible, refreshChapters]);

  const activeChapterSeq = useMemo(
    () => resolveActiveChapterSeq(chapters, activePromptSeq),
    [activePromptSeq, chapters],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (nextOpen) {
        refreshChapters();
      }
    },
    [refreshChapters],
  );

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const handleSelectChapter = useCallback(
    (seq: number) => {
      if (!serverId || !agentId) return;
      requestTimelineJump({ serverId, agentId, seq });
    },
    [agentId, serverId],
  );

  const triggerStyle = useCallback(
    ({ hovered, pressed, open: isMenuOpen }: { hovered: boolean; pressed: boolean; open: boolean }) =>
      [
        styles.trigger,
        hovered || focused || isMenuOpen ? styles.triggerHovered : null,
        pressed ? styles.triggerPressed : null,
      ] as ViewStyle[],
    [focused],
  );

  if (!isEligible || chapters.length < 2) {
    return <ScreenTitle testID="workspace-header-title">{title}</ScreenTitle>;
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger
        testID="workspace-header-chapters-trigger"
        accessibilityRole="button"
        accessibilityLabel={t("workspace.chapters.triggerLabel")}
        onFocus={handleFocus}
        onBlur={handleBlur}
        style={triggerStyle}
      >
        {({ hovered, open: isMenuOpen }) => (
          <>
            <ScreenTitle testID="workspace-header-title">{title}</ScreenTitle>
            <View
              testID="workspace-header-chapters-chevron"
              style={[
                styles.chevron,
                hovered || focused || isMenuOpen ? styles.chevronVisible : styles.chevronResting,
                isMenuOpen ? styles.chevronOpen : null,
              ]}
            >
              <ThemedChevronDown size={14} strokeWidth={1.75} uniProps={mutedIconMapping} />
            </View>
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        width={300}
        maxHeight={360}
        testID="workspace-header-chapters-menu"
      >
        <DropdownMenuLabel testID="workspace-header-chapters-heading">
          {t("workspace.chapters.heading")}
        </DropdownMenuLabel>
        {chapters.map((chapter) => {
          const isActive = activeChapterSeq === chapter.seq;
          return (
            <DropdownMenuItem
              key={chapter.id}
              testID={`workspace-header-chapter-item-${chapter.seq}`}
              selected={isActive}
              leading={<ChapterLeadingDot kind={chapter.kind} active={isActive} />}
              trailing={
                isActive ? (
                  <Text
                    testID={`workspace-header-chapter-current-${chapter.seq}`}
                    style={styles.currentBadge}
                    numberOfLines={1}
                  >
                    {t("workspace.chapters.current")}
                  </Text>
                ) : null
              }
              onSelect={() => handleSelectChapter(chapter.seq)}
            >
              {chapter.title}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    maxWidth: "100%",
    gap: theme.spacing[1],
    marginLeft: -theme.spacing[1.5],
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.md,
    ...(isWeb
      ? {
          cursor: "pointer" as const,
          transitionProperty: "background-color",
          transitionDuration: "120ms",
          transitionTimingFunction: "ease-out",
        }
      : {}),
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surface3,
  },
  chevron: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    ...(isWeb
      ? {
          transitionProperty: "opacity, transform",
          transitionDuration: "140ms",
          transitionTimingFunction: "ease-out",
        }
      : {}),
  },
  chevronResting: {
    opacity: 0.4,
  },
  chevronVisible: {
    opacity: 0.9,
  },
  chevronOpen: {
    transform: [{ rotate: "180deg" }],
  },
  dotSlot: {
    width: 14,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    borderRadius: 999,
  },
  dotTopic: {
    width: 6,
    height: 6,
    backgroundColor: theme.colors.foregroundMuted,
  },
  dotPrompt: {
    width: 4,
    height: 4,
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  dotActive: {
    width: 6,
    height: 6,
    backgroundColor: theme.colors.accent,
  },
  currentBadge: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
