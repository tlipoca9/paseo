import { useCallback, useReducer, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronDown } from "lucide-react-native";
import { ScreenTitle } from "@/components/headers/screen-title";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { isWeb } from "@/constants/platform";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  requestTimelineJump,
  useActiveTimelinePromptSeq,
} from "@/stores/timeline-jump-intent-store";

import {
  buildConversationChapters,
  resolveActiveChapterSeq,
  type ConversationChapter,
  type Prompt,
  type Topic,
} from "./conversation-chapters-model";

const ThemedChevronDown = withUnistyles(ChevronDown);

export interface ConversationChaptersClient {
  getSessionRecap(input: { agentId: string; workspaceId?: string }): Promise<{ topics: Topic[] }>;
  listAgentTimelinePrompts(agentId: string): Promise<{ prompts: Prompt[] }>;
}

export interface ConversationChaptersDropdownProps {
  title: string;
  serverId: string | null | undefined;
  agentId: string | null | undefined;
  workspaceId?: string | null;
  enabled?: boolean;
  client?: ConversationChaptersClient | null;
}

export function ConversationChaptersDropdown(props: ConversationChaptersDropdownProps) {
  const { enabled, serverId, agentId, title } = props;
  if (!isWeb || enabled === false || !serverId || !agentId)
    return <ScreenTitle testID="workspace-header-title">{title}</ScreenTitle>;
  const key = JSON.stringify([serverId, agentId]);
  return <ChapterMenu key={key} {...props} serverId={serverId} agentId={agentId} />;
}

type MenuProps = ConversationChaptersDropdownProps & { serverId: string; agentId: string };
function ChapterMenu({ title, serverId, agentId, workspaceId, client }: MenuProps) {
  const { t } = useTranslation();
  const [chapters, setChapters] = useState<ConversationChapter[]>([]);
  const [revision, refresh] = useReducer((n) => n + 1, 0);
  const onOpenChange = useCallback((open: boolean) => {
    if (open) refresh();
  }, []);
  const position = useActiveTimelinePromptSeq(serverId, agentId);
  const lastRefresh = useRef<number | null>(null);
  const latest = chapters.at(-1)?.seq ?? -1;

  useEffect(() => {
    const source = client === undefined ? getHostRuntimeStore().getClient(serverId) : client;
    if (!source) {
      setChapters([]);
      return;
    }
    let cancelled = false;
    void Promise.allSettled([
      source.getSessionRecap({ agentId, ...(workspaceId ? { workspaceId } : {}) }),
      source.listAgentTimelinePrompts(agentId),
    ]).then(([recap, index]) => {
      if (cancelled) return;
      return setChapters(
        buildConversationChapters({
          topics: recap.status === "fulfilled" ? recap.value.topics : [],
          prompts: index.status === "fulfilled" ? index.value.prompts : [],
          formatUntitledTurn: (turn) => t("workspace.chapters.untitledTurn", { index: turn }),
        }),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [serverId, agentId, workspaceId, client, revision, title, t]);

  useEffect(() => {
    if (position === null || position === lastRefresh.current || position <= latest) return;
    lastRefresh.current = position;
    refresh();
  }, [position, latest]);

  const heading = <ScreenTitle testID="workspace-header-title">{title}</ScreenTitle>;
  if (chapters.length < 2) return heading;
  const current = resolveActiveChapterSeq(chapters, position);
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        testID="workspace-header-chapters-trigger"
        accessibilityRole="button"
        accessibilityLabel={t("workspace.chapters.triggerLabel")}
        style={triggerStyle}
      >
        {({ open }) => (
          <>
            {heading}
            <View
              testID="workspace-header-chapters-chevron"
              style={[styles.chevron, open && styles.rotated]}
            >
              <ThemedChevronDown size={14} uniProps={mutedIconColorMapping} />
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
        {chapters.map(({ seq, id, title: label, kind }) => {
          const active = current === seq;
          const leading = (
            <View style={[styles.dot, kind === "topic" && styles.topic, active && styles.active]} />
          );
          const trailing = active ? (
            <Text testID={`workspace-header-chapter-current-${seq}`} style={styles.badge}>
              {t("workspace.chapters.current")}
            </Text>
          ) : null;
          const item = {
            leading,
            trailing,
            selected: active,
            onSelect: () => requestTimelineJump({ serverId, agentId, seq }),
          };
          const testID = `workspace-header-chapter-item-${seq}`;
          return (
            <DropdownMenuItem key={id} testID={testID} {...item}>
              {label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function triggerStyle(state: Record<"hovered" | "open" | "pressed", boolean>) {
  const { hovered, open, pressed } = state;
  return [styles.trigger, hovered || open ? styles.hover : {}, pressed ? styles.pressed : {}];
}
const styles = StyleSheet.create((theme) => ({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[0.5],
    borderRadius: theme.borderRadius.md,
  },
  chevron: { flexShrink: 0 },
  hover: { backgroundColor: theme.colors.surfaceHover },
  pressed: { backgroundColor: theme.colors.surfaceActive },
  rotated: { transform: [{ rotate: "180deg" }] },
  dot: { width: 4, height: 4, borderRadius: 3, backgroundColor: theme.colors.foregroundExtraMuted },
  topic: { width: 6, height: 6, backgroundColor: theme.colors.foregroundMuted },
  active: { backgroundColor: theme.colors.accent },
  badge: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
