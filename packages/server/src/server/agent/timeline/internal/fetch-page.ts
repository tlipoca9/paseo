import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchDirection,
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineWindow,
  TimelineDeferredPayloadMeta,
} from "../../agent-timeline-store-types.js";
import type {
  ProjectedTimelinePageOptions,
  ProjectedTimelinePageSelection,
} from "../../timeline-projection.js";

const DEFAULT_TIMELINE_FETCH_LIMIT = 200;

export interface TimelinePageHistory {
  epoch: string;
  /** 0 before any commit. */
  minSeq: number;
  nextSeq: number;
  retirementCount: number;
  activeSegmentStartSeq: number;
}

export interface TimelinePageSelectionResult extends ProjectedTimelinePageSelection {
  deferredPayloads?: TimelineDeferredPayloadMeta[];
}

export interface TimelinePagePlan {
  history: TimelinePageHistory;
  direction: AgentTimelineFetchDirection;
  reset: boolean;
  staleCursor: boolean;
  gap: boolean;
  window: AgentTimelineWindow;
  pageOptions: ProjectedTimelinePageOptions;
}

export function resolveTimelinePagePlan(
  history: TimelinePageHistory,
  options: AgentTimelineFetchOptions,
): TimelinePagePlan {
  const direction = options.direction ?? "tail";
  const cursor = options.cursor;
  const hasRows = history.minSeq !== 0;
  const window: AgentTimelineWindow = {
    minSeq: history.minSeq,
    maxSeq: history.nextSeq - 1,
    nextSeq: history.nextSeq,
  };
  const staleCursor =
    cursor !== undefined &&
    (cursor.epoch !== history.epoch ||
      (cursor.retirementCount !== undefined && cursor.retirementCount !== history.retirementCount));
  // An after cursor is a gap when history it needs was dropped, or when it is ahead of the
  // history (lost commits, a restored database): left alone, the client would drop new rows.
  const gap =
    !staleCursor &&
    direction === "after" &&
    cursor !== undefined &&
    ((hasRows && cursor.seq < history.minSeq - 1) || cursor.seq > window.maxSeq);
  const reset = staleCursor || gap;
  const resolvedDirection = reset ? "tail" : direction;
  const resolvedLimit = options.limit ?? DEFAULT_TIMELINE_FETCH_LIMIT;
  const targetVisibleMessages =
    options.targetVisibleMessages !== undefined
      ? Math.max(0, Math.floor(options.targetVisibleMessages))
      : 0;
  const enableAdaptiveWindow =
    (resolvedDirection === "tail" || resolvedDirection === "before") &&
    Math.max(0, Math.floor(resolvedLimit)) > 0 &&
    targetVisibleMessages > 0;
  return {
    history,
    direction,
    reset,
    staleCursor,
    gap,
    window,
    pageOptions: {
      bounds: window,
      direction: resolvedDirection,
      cursorSeq: cursor?.seq,
      limit: resolvedLimit,
      wholeTurns: options.wholeTurns,
      ...(enableAdaptiveWindow
        ? {
            targetVisibleMessages,
            ...(options.maxRawRows !== undefined ? { maxRawRows: options.maxRawRows } : {}),
          }
        : {}),
    },
  };
}

export function finalizeTimelinePageResult(
  plan: TimelinePagePlan,
  page: TimelinePageSelectionResult,
): AgentTimelineFetchResult {
  const result: AgentTimelineFetchResult = {
    epoch: plan.history.epoch,
    direction: plan.direction,
    reset: plan.reset,
    staleCursor: plan.staleCursor,
    gap: plan.gap,
    window: plan.window,
    hasOlder: page.hasOlder,
    hasNewer: page.hasNewer,
    startSeq: page.startSeq,
    endSeq: page.endSeq,
    // Stored rows are already within budget; this bounds assistant and reasoning merges.
    rows: page.entries.map((entry) =>
      Object.assign({ seq: entry.seqEnd }, entry, {
        item: limitAgentTimelineItemContent(entry.item),
      }),
    ),
    retirements: page.retirements,
    retirementCount: plan.history.retirementCount,
    activeSegmentStartSeq: plan.history.activeSegmentStartSeq,
  };
  if (page.deferredPayloads && page.deferredPayloads.length > 0) {
    result.deferredPayloads = page.deferredPayloads;
  }
  return result;
}

/**
 * The fetch contract every backend shares: cursor validation, gap and stale-cursor resets, and the
 * served item budget. `selectPage` is the backend's projected page selection.
 */
export function fetchTimelinePage(input: {
  history: TimelinePageHistory;
  options: AgentTimelineFetchOptions;
  selectPage: (options: ProjectedTimelinePageOptions) => TimelinePageSelectionResult;
}): AgentTimelineFetchResult {
  const plan = resolveTimelinePagePlan(input.history, input.options);
  const page = input.selectPage(plan.pageOptions);
  return finalizeTimelinePageResult(plan, page);
}

export async function fetchTimelinePageAsync(input: {
  history: TimelinePageHistory;
  options: AgentTimelineFetchOptions;
  selectPage: (options: ProjectedTimelinePageOptions) => Promise<TimelinePageSelectionResult>;
}): Promise<AgentTimelineFetchResult> {
  const plan = resolveTimelinePagePlan(input.history, input.options);
  const page = await input.selectPage(plan.pageOptions);
  return finalizeTimelinePageResult(plan, page);
}
