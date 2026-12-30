import { useCallback, type ReactElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  ArrowRightLeft,
  ArrowUp,
  Bell,
  Bot,
  GitPullRequest,
  Paperclip,
  Pencil,
  X,
} from "lucide-react-native";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { COMPOSER_PADDING_HORIZONTAL } from "@/composer/input/toolbar-rails";
import { ICON_SIZE } from "@/styles/theme";
import type { QueueRowView } from "./view";

const ThemedArrowRightLeft = withUnistyles(ArrowRightLeft);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedBell = withUnistyles(Bell);
const ThemedBot = withUnistyles(Bot);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedPencil = withUnistyles(Pencil);
const ThemedX = withUnistyles(X);

/** A few rows and the top of the next, so a longer queue reads as scrollable. */
export const QUEUE_MAX_HEIGHT = 240;
/** Keep ~2 rows readable on phones without crowding the conversation or composer. */
export const QUEUE_MAX_HEIGHT_COMPACT = 140;

export interface QueueRowHandlers {
  onEdit: (messageId: string) => void;
  onCancel: (messageId: string) => void;
  onSendNow: (messageId: string) => void;
}

export interface QueueTrackListProps extends QueueRowHandlers {
  rows: readonly QueueRowView[];
  showDragHandles: boolean;
  isCompact: boolean;
  onReorder: (orderedIds: readonly string[]) => void;
}

/** An icon beside text that truncates keeps its size; the text gives up the width. */
export function QueueLineIcon({ children }: { children: ReactNode }): ReactElement {
  return <View style={styles.lineIcon}>{children}</View>;
}

const ACTION_DATASET = { queueAction: "true" } as const;

export function QueueRowContent({
  row,
  showDragHandles,
  isDragging = false,
  dragHandle,
  omitListItemRole = false,
  onEdit,
  onCancel,
  onSendNow,
}: QueueRowHandlers & {
  row: QueueRowView;
  showDragHandles: boolean;
  isDragging?: boolean;
  dragHandle?: ReactNode;
  /** Web sortable wrappers own `role="listitem"` so keyboard/AT order tracks the wrapper node. */
  omitListItemRole?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const iconSize = paneContentToolbarIconSize(isCompact);
  const handleEdit = useCallback(() => onEdit(row.id), [onEdit, row.id]);
  const handleCancel = useCallback(() => onCancel(row.id), [onCancel, row.id]);
  const handleSendNow = useCallback(() => onSendNow(row.id), [onSendNow, row.id]);

  return (
    <View
      style={[
        styles.row,
        showDragHandles && styles.rowWithHandle,
        isDragging && styles.rowDragging,
      ]}
      role={omitListItemRole ? undefined : "listitem"}
    >
      {showDragHandles
        ? (dragHandle ?? (
            <View style={[styles.handleSpacer, isCompact && styles.handleSpacerCompact]} />
          ))
        : null}
      <View style={styles.body}>
        {row.label ? (
          <View style={styles.meta}>
            <QueueLineIcon>
              {row.icon === "change_request" ? (
                <ThemedGitPullRequest size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
              ) : row.icon === "notification" ? (
                <ThemedBell size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
              ) : (
                <ThemedBot size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
              )}
            </QueueLineIcon>
            <Text style={styles.metaText} numberOfLines={1}>
              {row.label}
            </Text>
          </View>
        ) : null}
        {row.preview ? (
          <Text style={styles.preview} numberOfLines={2} ellipsizeMode="tail">
            {row.preview}
          </Text>
        ) : null}
        {row.attachmentLabel ? (
          <View style={styles.meta}>
            <QueueLineIcon>
              <ThemedPaperclip size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            </QueueLineIcon>
            <Text style={styles.metaText}>{row.attachmentLabel}</Text>
          </View>
        ) : null}
        {row.switchLabel ? (
          <View style={styles.meta}>
            <QueueLineIcon>
              <ThemedArrowRightLeft size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            </QueueLineIcon>
            <Text style={styles.metaText} numberOfLines={1}>
              {row.switchLabel}
            </Text>
          </View>
        ) : null}
      </View>
      <View style={styles.actions} dataSet={ACTION_DATASET}>
        {row.canEdit ? (
          <ToolbarButton
            label={t("composer.queue.edit")}
            tooltipSide="top"
            compact={isCompact}
            disabled={row.disabled}
            onPress={handleEdit}
          >
            <ThemedPencil size={iconSize} uniProps={mutedIconColorMapping} />
          </ToolbarButton>
        ) : null}
        <ToolbarButton
          label={t("composer.queue.sendNow")}
          tooltipSide="top"
          compact={isCompact}
          disabled={row.disabled}
          onPress={handleSendNow}
        >
          <ThemedArrowUp size={iconSize} uniProps={mutedIconColorMapping} />
        </ToolbarButton>
        <ToolbarButton
          label={t("composer.queue.cancel")}
          tooltipSide="top"
          compact={isCompact}
          disabled={row.disabled}
          onPress={handleCancel}
        >
          <ThemedX size={iconSize} uniProps={mutedIconColorMapping} />
        </ToolbarButton>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: COMPOSER_PADDING_HORIZONTAL,
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  rowWithHandle: {
    paddingLeft: theme.spacing[1],
  },
  rowDragging: {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.colors.borderAccent,
  },
  handleSpacer: {
    width: 24,
    flexShrink: 0,
  },
  handleSpacerCompact: {
    width: 32,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  meta: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  lineIcon: {
    flexShrink: 0,
  },
  metaText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  preview: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
}));
