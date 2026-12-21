import { memo, useMemo } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { SessionRecallMatchSource } from "@getpaseo/protocol/messages";
import { HighlightedText } from "@/components/ui/highlighted-text";
import { findHighlightRanges } from "@/components/ui/highlighted-text-segments";
import type { CommandCenterResult } from "./results";

const MATCH_SOURCE_LABEL_KEY: Record<SessionRecallMatchSource, string> = {
  timeline: "shell.commandCenter.matchSourceTimeline",
  om_reflection: "shell.commandCenter.matchSourceReflection",
  om_observation: "shell.commandCenter.matchSourceObservation",
  topic: "shell.commandCenter.matchSourceTopic",
};

const MAX_VISIBLE_TOPICS = 5;

export interface CommandCenterMemoryPreviewPaneProps {
  result: CommandCenterResult | null;
  query: string;
  recallLoading: boolean;
}

export const CommandCenterMemoryPreviewPane = memo(function CommandCenterMemoryPreviewPane({
  result,
  query,
  recallLoading,
}: CommandCenterMemoryPreviewPaneProps) {
  const { t } = useTranslation();
  const workspace = result?.kind === "workspace" ? result : null;
  const recall = workspace?.recall ?? null;
  const snippetRanges = useMemo(
    () => (recall?.snippet ? findHighlightRanges(query, recall.snippet) : []),
    [query, recall?.snippet],
  );
  const recentTopics = useMemo(
    () => (recall ? recall.topics.slice(-MAX_VISIBLE_TOPICS) : []),
    [recall],
  );

  if (!workspace) {
    return (
      <View style={styles.pane} testID="command-center-memory-preview">
        <View style={styles.emptyState}>
          <Text style={styles.emptyText} testID="command-center-preview-empty">
            {recallLoading
              ? t("shell.commandCenter.searchingMemory")
              : t("shell.commandCenter.previewEmpty")}
          </Text>
        </View>
      </View>
    );
  }

  const hasRecap = Boolean(recall?.recap?.trim());
  const hasSnippet = Boolean(recall?.snippet?.trim());
  const hasTopics = recentTopics.length > 0;
  const hasJumpSeq = recall?.matchSeq !== null && recall?.matchSeq !== undefined;

  return (
    <View style={styles.pane} testID="command-center-memory-preview">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.headerBlock}>
          <View style={styles.titleRow}>
            <Text style={styles.title} numberOfLines={2} testID="command-center-preview-title">
              {workspace.title}
            </Text>
            {recall ? (
              <View style={styles.sourceBadge} testID="command-center-preview-source">
                <Text style={styles.sourceBadgeText}>
                  {t(MATCH_SOURCE_LABEL_KEY[recall.matchSource])}
                </Text>
              </View>
            ) : null}
          </View>
          {workspace.subtitle ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {workspace.subtitle}
            </Text>
          ) : null}
        </View>

        {hasRecap ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t("shell.commandCenter.previewRecap")}</Text>
            <Text style={styles.recapText} testID="command-center-preview-recap">
              {recall!.recap}
            </Text>
          </View>
        ) : null}

        {hasSnippet ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t("shell.commandCenter.previewMatch")}</Text>
            <View style={styles.snippetCard}>
              <HighlightedText
                text={recall!.snippet}
                ranges={snippetRanges}
                style={styles.snippetText}
                testID="command-center-preview-snippet"
              />
            </View>
          </View>
        ) : null}

        {hasTopics ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t("shell.commandCenter.previewTopics")}</Text>
            <View style={styles.topicList} testID="command-center-preview-topics">
              {recentTopics.map((topic) => (
                <View key={`${topic.seq}:${topic.title}`} style={styles.topicPill}>
                  <Text style={styles.topicPillText} numberOfLines={1}>
                    {topic.title}
                  </Text>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {!hasRecap && !hasSnippet && !hasTopics ? (
          <Text style={styles.quietHint} testID="command-center-preview-empty">
            {recallLoading
              ? t("shell.commandCenter.searchingMemory")
              : t("shell.commandCenter.previewEmpty")}
          </Text>
        ) : null}
      </ScrollView>

      {hasJumpSeq ? (
        <View style={styles.footer} testID="command-center-preview-jump-hint">
          <Text style={styles.footerText}>{t("shell.commandCenter.previewJumpHint")}</Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  pane: {
    width: 320,
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    justifyContent: "space-between",
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: theme.spacing[4],
    gap: theme.spacing[4],
  },
  headerBlock: {
    gap: theme.spacing[1],
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    lineHeight: 20,
  },
  sourceBadge: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  sourceBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
  },
  subtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
  },
  section: {
    gap: theme.spacing[1.5],
  },
  sectionLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 16,
  },
  recapText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
  },
  snippetCard: {
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  snippetText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: 19,
  },
  topicList: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1.5],
  },
  topicPill: {
    maxWidth: "100%",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  topicPillText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
  },
  quietHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  emptyText: {
    textAlign: "center",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
  },
  footer: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  footerText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
  },
}));
