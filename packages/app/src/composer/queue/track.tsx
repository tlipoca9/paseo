import { useCallback, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { Pause } from "lucide-react-native";
import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { useAgentQueue } from "@/agent-queue";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { SendBehavior } from "@/composer/input/state";
import { COMPOSER_PADDING_HORIZONTAL } from "@/composer/input/toolbar-rails";
import { useSessionStore } from "@/stores/session-store";
import { ICON_SIZE } from "@/styles/theme";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  reorderQueuedMessages,
  sendQueuedMessageNow,
  type RestoredQueuedMessage,
} from "./actions";
import { QueueLineIcon } from "./queue-row";
import { QueueTrackList } from "./track-list";
import { presentQueue } from "./view";

const ThemedPause = withUnistyles(Pause);

interface ComposerQueueTrackProps {
  serverId: string;
  agentId: string;
  /** The user's send behavior setting. Send now interrupts only when it is `interrupt`; otherwise it steers. */
  sendBehavior: SendBehavior;
  providerLabel: (provider: string) => string;
  onRestore: (message: RestoredQueuedMessage) => void;
  onAlreadySending: () => void;
  onError: (error: unknown) => void;
}

/** The messages the host holds for this agent, in the order it will send them. */
export function ComposerQueueTrack({
  serverId,
  agentId,
  sendBehavior,
  providerLabel,
  onRestore,
  onAlreadySending,
  onError,
}: ComposerQueueTrackProps): ReactElement | null {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { model, queue } = useAgentQueue(serverId, agentId);
  const titles = useSessionStore(useShallow(selectSenderTitles(queue.items, serverId)));
  const view = useMemo(
    () =>
      presentQueue(queue, {
        t,
        agentTitle: (senderId) => titles[senderId] ?? null,
        providerLabel,
      }),
    [providerLabel, queue, t, titles],
  );

  const handleEdit = useCallback(
    (messageId: string) => {
      editQueuedMessage({
        model,
        messageId,
        restore: onRestore,
        alreadySending: onAlreadySending,
      }).catch(onError);
    },
    [model, onRestore, onAlreadySending, onError],
  );
  const handleCancel = useCallback(
    (messageId: string) => {
      cancelQueuedMessage({ model, messageId, alreadySending: onAlreadySending }).catch(onError);
    },
    [model, onAlreadySending, onError],
  );
  const handleSendNow = useCallback(
    (messageId: string) => {
      sendQueuedMessageNow({ model, messageId, sendBehavior }).catch(onError);
    },
    [model, sendBehavior, onError],
  );
  const handleReorder = useCallback(
    (orderedIds: readonly string[]) => {
      reorderQueuedMessages({ model, orderedIds, alreadySending: onAlreadySending }).catch(onError);
    },
    [model, onAlreadySending, onError],
  );

  const failedToLoad = queue.status === "error";
  if (view.rows.length === 0 && !failedToLoad) return null;

  return (
    <View style={styles.track}>
      {failedToLoad ? (
        <View style={styles.status}>
          <Text style={styles.muted}>{t("composer.queue.loadFailed")}</Text>
          <Button variant="ghost" size="sm" onPress={model.retry}>
            {t("composer.queue.retry")}
          </Button>
        </View>
      ) : null}
      {view.notice ? (
        <View style={styles.status}>
          <QueueLineIcon>
            <ThemedPause size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
          </QueueLineIcon>
          <Text style={styles.muted}>{view.notice}</Text>
        </View>
      ) : null}
      <QueueTrackList
        rows={view.rows}
        showDragHandles={view.showDragHandles}
        isCompact={isCompact}
        onEdit={handleEdit}
        onCancel={handleCancel}
        onSendNow={handleSendNow}
        onReorder={handleReorder}
      />
    </View>
  );
}

function selectSenderTitles(items: readonly PaseoAgentQueueItem[], hostId: string) {
  return (state: ReturnType<typeof useSessionStore.getState>): Record<string, string> => {
    const titles: Record<string, string> = {};
    for (const { sender } of items) {
      if (sender.kind !== "agent_message" && sender.kind !== "agent_notification") continue;
      const session = state.sessions[sender.serverId ?? hostId];
      const agent =
        session?.agents.get(sender.agentId) ?? session?.agentDetails.get(sender.agentId);
      if (agent?.title) titles[sender.agentId] = agent.title;
    }
    return titles;
  };
}

const styles = StyleSheet.create((theme) => ({
  // The composer's height is capped. When it runs out, the queue gives up height and its rows
  // scroll before the message input shrinks.
  track: {
    flexShrink: 1000,
    minHeight: 0,
    gap: theme.spacing[2],
  },
  // Rows put their text on the composer's text rail: the same border, then the same padding.
  // The status line carries a clear border to land there too.
  status: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: COMPOSER_PADDING_HORIZONTAL,
    borderLeftWidth: theme.borderWidth[1],
    borderColor: "transparent",
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
