import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  defaultAnimateLayoutChanges,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
  type AnimateLayoutChanges,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { computeAnchoredDropOrder } from "@getpaseo/protocol/agent-queue-reorder";
import { GripVertical } from "lucide-react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { MOTION_EASINGS, useMotionProfile } from "@/styles/motion";
import { ICON_SIZE } from "@/styles/theme";
import {
  QUEUE_MAX_HEIGHT,
  QUEUE_MAX_HEIGHT_COMPACT,
  QueueRowContent,
  type QueueRowHandlers,
  type QueueTrackListProps,
} from "./queue-row";
import type { QueueRowView } from "./view";

const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

const DND_MODIFIERS: Modifier[] = [restrictToVerticalAxis];
const MOUSE_ACTIVATION = { distance: 5 };
const TOUCH_ACTIVATION = { delay: 160, tolerance: 6 };
const SILK_SORT_TRANSITION = { duration: 200, easing: MOTION_EASINGS.silk };
const DROP_SETTLE_DURATION_MS = 180;
const LIFT_SCALE = 1.015;

const animateQueueLayoutChanges: AnimateLayoutChanges = (args) => defaultAnimateLayoutChanges(args);

interface PendingSettle {
  id: string;
  top: number;
  fromScale: number;
}

function isInsideActionControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-queue-action="true"]') !== null;
}

function SortableQueueRow({
  row,
  showDragHandles,
  isCompact,
  reducedMotion,
  registerNode,
  onEdit,
  onCancel,
  onSendNow,
}: QueueRowHandlers & {
  row: QueueRowView;
  showDragHandles: boolean;
  isCompact: boolean;
  reducedMotion: boolean;
  registerNode: (id: string, node: HTMLElement | null) => void;
}): ReactElement {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: row.id,
    disabled: !row.canReorder,
    transition: reducedMotion ? null : SILK_SORT_TRANSITION,
    animateLayoutChanges: animateQueueLayoutChanges,
  });

  const handleNodeRef = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node);
      registerNode(row.id, node);
    },
    [registerNode, row.id, setNodeRef],
  );

  // Split dnd-kit listeners cleanly by input modality so dragging works from either the grip
  // handle or the non-button card body with mouse (zero double-firing), while touch-scrolling on
  // the row body stays unobstructed and keyboard reordering lives strictly on the grip button.
  const mouseDownListener = listeners?.onMouseDown as
    | ((event: ReactMouseEvent<HTMLDivElement>) => void)
    | undefined;
  const touchStartListener = listeners?.onTouchStart as
    | ((event: ReactTouchEvent<HTMLButtonElement>) => void)
    | undefined;
  const keyDownListener = listeners?.onKeyDown as
    | ((event: ReactKeyboardEvent<HTMLButtonElement>) => void)
    | undefined;

  const handleRowMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!row.canReorder || isInsideActionControl(event.target)) return;
      mouseDownListener?.(event);
    },
    [mouseDownListener, row.canReorder],
  );

  // Keep variable-height rows from stretching when lifted over differently sized siblings.
  const baseTransform = CSS.Transform.toString(
    transform && isDragging ? { ...transform, scaleX: 1, scaleY: 1 } : transform,
  );
  const scaleTransform = isDragging && !reducedMotion ? `scale(${LIFT_SCALE})` : "";
  const combinedTransform = [baseTransform, scaleTransform].filter(Boolean).join(" ");

  const wrapperStyle = useMemo<CSSProperties>(
    () => ({
      transform: combinedTransform || undefined,
      transition: reducedMotion ? undefined : transition,
      position: "relative",
      zIndex: isDragging ? 20 : 1,
    }),
    [combinedTransform, isDragging, reducedMotion, transition],
  );

  const gripHandle = row.canReorder ? (
    <button
      ref={setActivatorNodeRef}
      type="button"
      className={isCompact ? "paseo-queue-grip paseo-queue-grip--compact" : "paseo-queue-grip"}
      aria-label={t("composer.queue.reorder")}
      aria-describedby={attributes["aria-describedby"]}
      aria-pressed={isDragging}
      data-testid={`queue-drag-handle-${row.id}`}
      onTouchStart={touchStartListener}
      onKeyDown={keyDownListener}
    >
      <GripVertical size={ICON_SIZE.xs} aria-hidden />
    </button>
  ) : undefined;

  return (
    <div
      ref={handleNodeRef}
      role="listitem"
      className="paseo-queue-row"
      data-movable={row.canReorder ? "true" : undefined}
      data-dragging={isDragging ? "true" : undefined}
      style={wrapperStyle}
      onMouseDown={row.canReorder ? handleRowMouseDown : undefined}
    >
      <QueueRowContent
        row={row}
        showDragHandles={showDragHandles}
        isDragging={isDragging}
        dragHandle={gripHandle}
        omitListItemRole
        onEdit={onEdit}
        onCancel={onCancel}
        onSendNow={onSendNow}
      />
    </div>
  );
}

/**
 * Tactile web/desktop queue list.
 *
 * Uses `AgentQueueCollection`'s synchronous optimistic overlay as the single source of truth for
 * row order, avoiding stale dropped-order caches while giving lifted cards a silk FLIP settle.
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
  const motion = useMotionProfile();
  const [activeId, setActiveId] = useState<string | null>(null);
  const rowNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const pendingSettleRef = useRef<PendingSettle | null>(null);

  const registerNode = useCallback((id: string, node: HTMLElement | null) => {
    if (node) rowNodesRef.current.set(id, node);
    else rowNodesRef.current.delete(id);
  }, []);

  // Lock grabbing cursor and suppress accidental text selection across the viewport during drag.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    if (activeId !== null) {
      root.dataset.paseoQueueDragging = "true";
      return () => {
        delete root.dataset.paseoQueueDragging;
      };
    }
    delete root.dataset.paseoQueueDragging;
  }, [activeId]);

  // Smoothly land the dropped/cancelled card from its release coordinates into its settled slot.
  useLayoutEffect(() => {
    const pending = pendingSettleRef.current;
    if (!pending || activeId !== null) return;
    pendingSettleRef.current = null;
    if (motion.reduced) return;

    const node = rowNodesRef.current.get(pending.id);
    if (!node || typeof node.animate !== "function") return;
    if (typeof node.getAnimations === "function") {
      for (const animation of node.getAnimations()) animation.finish();
    }
    const nextTop = node.getBoundingClientRect().top;
    const dy = pending.top - nextTop;
    if (Math.abs(dy) <= 0.5 && pending.fromScale === 1) return;
    node.animate(
      [
        { transform: `translate3d(0, ${dy}px, 0) scale(${pending.fromScale})` },
        { transform: "translate3d(0, 0, 0) scale(1)" },
      ],
      { duration: DROP_SETTLE_DURATION_MS, easing: MOTION_EASINGS.silk },
    );
  }, [activeId, motion.reduced, rows]);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: MOUSE_ACTIVATION }),
    useSensor(TouchSensor, { activationConstraint: TOUCH_ACTIVATION }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const ids = useMemo(() => rows.map((row) => row.id), [rows]);

  const recordPendingSettle = useCallback(
    (id: string) => {
      if (motion.reduced) return;
      const node = rowNodesRef.current.get(id);
      if (!node) return;
      pendingSettleRef.current = {
        id,
        top: node.getBoundingClientRect().top,
        fromScale: LIFT_SCALE,
      };
    },
    [motion.reduced],
  );

  const handleDragStart = useCallback((event: DragStartEvent) => {
    pendingSettleRef.current = null;
    setActiveId(String(event.active.id));
  }, []);

  const handleDragCancel = useCallback(
    (event: DragCancelEvent) => {
      recordPendingSettle(String(event.active.id));
      setActiveId(null);
    },
    [recordPendingSettle],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const movedId = String(event.active.id);
      const overId = event.over ? String(event.over.id) : null;
      recordPendingSettle(movedId);
      setActiveId(null);

      const nextOrder = computeAnchoredDropOrder(rows, movedId, overId);
      if (!nextOrder) return;
      onReorder(nextOrder);
    },
    [onReorder, recordPendingSettle, rows],
  );

  const announcements = useMemo<Announcements>(
    () => ({
      onDragStart: ({ active }) => {
        const position = ids.indexOf(String(active.id)) + 1;
        return t("composer.queue.dragPickedUp", { position, total: ids.length });
      },
      onDragOver: ({ active, over }) => {
        if (!over) return undefined;
        const nextOrder = computeAnchoredDropOrder(rows, String(active.id), String(over.id));
        if (!nextOrder) return undefined;
        const position = nextOrder.indexOf(String(active.id)) + 1;
        if (position <= 0) return undefined;
        return t("composer.queue.dragMoved", { position, total: nextOrder.length });
      },
      onDragEnd: ({ active, over }) => {
        const nextOrder = computeAnchoredDropOrder(
          rows,
          String(active.id),
          over ? String(over.id) : null,
        );
        if (!nextOrder) return t("composer.queue.dragCancelled");
        const position = nextOrder.indexOf(String(active.id)) + 1;
        return t("composer.queue.dragDropped", { position, total: nextOrder.length });
      },
      onDragCancel: () => t("composer.queue.dragCancelled"),
    }),
    [ids, rows, t],
  );

  return (
    <View style={[styles.rowsFrame, isCompact && styles.rowsFrameCompact]}>
      <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled>
        {showDragHandles ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={DND_MODIFIERS}
            accessibility={{ announcements }}
            onDragStart={handleDragStart}
            onDragCancel={handleDragCancel}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={ids} strategy={verticalListSortingStrategy}>
              <View style={styles.rows} role="list" aria-label={t("composer.queue.title")}>
                {rows.map((row) => (
                  <SortableQueueRow
                    key={row.id}
                    row={row}
                    showDragHandles={showDragHandles}
                    isCompact={isCompact}
                    reducedMotion={motion.reduced}
                    registerNode={registerNode}
                    onEdit={onEdit}
                    onCancel={onCancel}
                    onSendNow={onSendNow}
                  />
                ))}
              </View>
            </SortableContext>
          </DndContext>
        ) : (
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
        )}
      </ScrollView>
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
    paddingVertical: 2,
  },
}));
