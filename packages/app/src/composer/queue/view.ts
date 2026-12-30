import type { PaseoAgentQueueItem } from "@getpaseo/client";
import type { TFunction } from "i18next";
import type { AgentQueueSnapshot } from "@/agent-queue";

export interface QueueRowView {
  id: string;
  state: PaseoAgentQueueItem["state"];
  icon: "agent" | "change_request" | "notification" | null;
  /** Who or what queued the message. Null for the user's own messages. */
  label: string | null;
  preview: string;
  attachmentLabel: string | null;
  /** Names the provider the chat moves to when this message is sent. */
  switchLabel: string | null;
  canEdit: boolean;
  canReorder: boolean;
  disabled: boolean;
}

export interface QueueView {
  /** In send order: the first row goes next. */
  rows: QueueRowView[];
  /** True when at least one contiguous queued segment has two or more movable rows. */
  showDragHandles: boolean;
  notice: string | null;
}

interface PresentQueueContext {
  t: TFunction;
  /** The current title of an agent this app knows about. */
  agentTitle: (agentId: string, serverId?: string) => string | null;
  providerLabel: (provider: string) => string;
}

/** Counts movable (`queued && !busy`) items in each contiguous non-dispatching segment. */
function segmentMovableCounts(queue: AgentQueueSnapshot): number[] {
  const counts: number[] = [];
  let segmentIndex = 0;
  let currentCount = 0;
  const itemSegments: number[] = [];

  for (const item of queue.items) {
    if (item.state === "dispatching") {
      counts.push(currentCount);
      currentCount = 0;
      itemSegments.push(-1);
      segmentIndex += 1;
    } else {
      if (!queue.busy.has(item.id)) currentCount += 1;
      itemSegments.push(segmentIndex);
    }
  }
  counts.push(currentCount);
  return itemSegments.map((seg) => (seg < 0 ? 0 : counts[seg]!));
}

export function presentQueue(queue: AgentQueueSnapshot, context: PresentQueueContext): QueueView {
  const movableInSegment = segmentMovableCounts(queue);
  const rows = queue.items.map((item, index) => {
    const disabled = item.state === "dispatching" || queue.busy.has(item.id);
    const canReorder =
      queue.canReorder &&
      item.state === "queued" &&
      !queue.busy.has(item.id) &&
      movableInSegment[index]! >= 2;
    return {
      id: item.id,
      state: item.state,
      ...presentSender(item, context),
      attachmentLabel: item.attachments?.length
        ? context.t("composer.queue.attachmentCount", { count: item.attachments.length })
        : null,
      switchLabel: item.providerSwitch
        ? context.t("composer.queue.switchesTo", {
            provider: context.providerLabel(item.providerSwitch.provider),
          })
        : null,
      canEdit: item.sender.kind === "user",
      canReorder,
      disabled,
    };
  });
  return {
    rows,
    showDragHandles: rows.some((row) => row.canReorder),
    notice: queue.held && queue.items.length > 0 ? context.t("composer.queue.paused") : null,
  };
}

function presentSender(
  item: PaseoAgentQueueItem,
  { t, agentTitle }: PresentQueueContext,
): Pick<QueueRowView, "icon" | "label" | "preview"> {
  const { sender } = item;
  if (sender.kind === "user") {
    return { icon: null, label: null, preview: item.text };
  }
  if (sender.kind === "change_request_update") {
    const isMergeRequest = sender.url.includes("/merge_requests/");
    return {
      icon: "change_request",
      label: t("composer.queue.changeRequestUpdate", { context: isMergeRequest ? "mr" : "" }),
      preview: sender.url,
    };
  }
  if (sender.kind === "notification") {
    const preview = item.text.replace(/\s+/g, " ").trim();
    return {
      icon: "notification",
      label: sender.label || sender.source || t("composer.queue.notification"),
      preview,
    };
  }
  const title = agentTitle(sender.agentId, sender.serverId) || sender.title || sender.agentId;
  // Messages written for agents open with blank lines and markup. Run them together so the
  // two preview lines carry text.
  const preview = item.text.replace(/\s+/g, " ").trim();
  if (sender.kind === "agent_message") {
    return { icon: "agent", label: t("composer.queue.sentBy", { title }), preview };
  }
  return { icon: "agent", label: t(NOTIFICATION_KEYS[sender.event], { title }), preview };
}

const NOTIFICATION_KEYS = {
  finished: "composer.queue.agentFinished",
  errored: "composer.queue.agentErrored",
  "permission-required": "composer.queue.agentNeedsPermission",
  closed: "composer.queue.agentClosed",
} as const;
