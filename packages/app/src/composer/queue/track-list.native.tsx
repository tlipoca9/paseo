import { useCallback, useMemo, type ReactElement } from "react";
import { View } from "react-native";
import * as Haptics from "expo-haptics";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { GripVertical } from "lucide-react-native";
import {
  DraggableList,
  DraggableListHandle,
  type DraggableRenderItemInfo,
} from "@/components/draggable-list";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { ScrollView } from "@/components/ui/scroll-view";
import { ICON_SIZE } from "@/styles/theme";
import {
  QUEUE_MAX_HEIGHT,
  QUEUE_MAX_HEIGHT_COMPACT,
  QueueRowContent,
  type QueueTrackListProps,
} from "./queue-row";
import type { QueueRowView } from "./view";

const ThemedGripVertical = withUnistyles(GripVertical);

function keyExtractor(row: QueueRowView): string {
  return row.id;
}

/**
 * Native queue list.
 *
 * Replaces the outer ScrollView with `DraggableList` when reordering is active and dispatching
 * anchors (if any) form a leading prefix rendered in `ListHeaderComponent`, so immovable rows can
 * never be visually displaced or crossed and VirtualizedList is never nested in a ScrollView.
 */
export function QueueTrackList({
  rows,
  showDragHandles,
  isCompact,
  onEdit,
  onCancel,
  onSendNow,
  onReorder,
}: QueueTrackListProps): ReactElement {
  const { t } = useTranslation();

  const { leadingDispatching, movableTail, useNativeDrag } = useMemo(() => {
    const firstNonDispatching = rows.findIndex((row) => row.state !== "dispatching");
    const splitAt = firstNonDispatching < 0 ? rows.length : firstNonDispatching;
    const leading = rows.slice(0, splitAt);
    const tail = rows.slice(splitAt);
    const hasInterleavedDispatching = tail.some((row) => row.state === "dispatching");
    const hasNonMovableTail = tail.some((row) => !row.canReorder);
    return {
      leadingDispatching: leading,
      movableTail: tail,
      useNativeDrag:
        showDragHandles && !hasInterleavedDispatching && !hasNonMovableTail && tail.length >= 2,
    };
  }, [rows, showDragHandles]);

  const handleDragEnd = useCallback(
    (reordered: QueueRowView[]) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      onReorder([...leadingDispatching.map((row) => row.id), ...reordered.map((row) => row.id)]);
    },
    [leadingDispatching, onReorder],
  );

  const renderDraggableItem = useCallback(
    ({ item, isActive }: DraggableRenderItemInfo<QueueRowView>) => (
      <View style={[styles.nativeItemSlot, isActive && styles.nativeItemActive]}>
        <QueueRowContent
          row={item}
          showDragHandles
          isDragging={isActive}
          dragHandle={
            <DraggableListHandle
              accessibilityLabel={t("composer.queue.reorder")}
              style={[styles.nativeHandle, isCompact && styles.nativeHandleCompact]}
              testID={`queue-drag-handle-${item.id}`}
            >
              <ThemedGripVertical size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            </DraggableListHandle>
          }
          onEdit={onEdit}
          onCancel={onCancel}
          onSendNow={onSendNow}
        />
      </View>
    ),
    [isCompact, onCancel, onEdit, onSendNow, t],
  );

  const listHeader = useMemo(() => {
    if (leadingDispatching.length === 0) return null;
    return (
      <View style={styles.nativeHeader}>
        {leadingDispatching.map((row) => (
          <QueueRowContent
            key={row.id}
            row={row}
            showDragHandles
            onEdit={onEdit}
            onCancel={onCancel}
            onSendNow={onSendNow}
          />
        ))}
      </View>
    );
  }, [leadingDispatching, onCancel, onEdit, onSendNow]);

  if (!useNativeDrag) {
    return (
      <View style={[styles.rowsFrame, isCompact && styles.rowsFrameCompact]}>
        <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled>
          <View style={styles.rows} role="list" aria-label={t("composer.queue.title")}>
            {rows.map((row) => (
              <QueueRowContent
                key={row.id}
                row={row}
                showDragHandles={false}
                onEdit={onEdit}
                onCancel={onCancel}
                onSendNow={onSendNow}
              />
            ))}
          </View>
        </ScrollView>
      </View>
    );
  }

  return (
    <View
      style={[styles.rowsFrame, isCompact && styles.rowsFrameCompact]}
      role="list"
      aria-label={t("composer.queue.title")}
    >
      <DraggableList
        data={movableTail}
        keyExtractor={keyExtractor}
        renderItem={renderDraggableItem}
        onDragEnd={handleDragEnd}
        useDragHandle
        ListHeaderComponent={listHeader}
        containerStyle={styles.nativeListContainer}
        style={[styles.nativeList, isCompact && styles.nativeListCompact]}
        contentContainerStyle={styles.nativeContent}
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  rowsFrame: {
    flexShrink: 1,
    minHeight: 0,
    maxHeight: QUEUE_MAX_HEIGHT,
  },
  rowsFrameCompact: {
    maxHeight: QUEUE_MAX_HEIGHT_COMPACT,
  },
  rows: {
    gap: theme.spacing[2],
  },
  nativeListContainer: {
    flexGrow: 0,
    flexShrink: 1,
  },
  nativeList: {
    maxHeight: QUEUE_MAX_HEIGHT,
  },
  nativeListCompact: {
    maxHeight: QUEUE_MAX_HEIGHT_COMPACT,
  },
  nativeContent: {
    paddingVertical: 2,
  },
  nativeHeader: {
    gap: theme.spacing[2],
    marginBottom: theme.spacing[2],
  },
  nativeItemSlot: {
    marginBottom: theme.spacing[2],
  },
  nativeItemActive: {
    transform: [{ scale: 1.015 }],
    shadowColor: "#000000",
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.24,
    shadowRadius: 16,
    elevation: 6,
  },
  nativeHandle: {
    width: 24,
    alignSelf: "stretch",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  nativeHandleCompact: {
    width: 32,
  },
}));
