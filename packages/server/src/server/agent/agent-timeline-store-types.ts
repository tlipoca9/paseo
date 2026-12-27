import type { ProjectedTimelineRow, TimelineRetirement } from "./timeline-projection.js";
import type { AgentMetric, AgentProvider, AgentTimelineItem } from "./agent-sdk-types.js";

export interface AgentTimelineRow {
  seq: number;
  timestamp: string;
  item: AgentTimelineItem;
  /** The provider that wrote the row; an agent's history can span providers. */
  readonly provider?: AgentProvider;
  readonly turnId?: string;
  readonly providerMessageId?: string;
  /**
   * Daemon-internal provider-facing prompt text (e.g. including rendered attachments/handoff).
   * Used for reload reconciliation; never emitted over the wire.
   */
  readonly providerPromptText?: string;
  /** True when a submitted prompt was rejected before the provider accepted any turn; never emitted over the wire. */
  readonly rejected?: boolean;
  /** Metrics of the turn this row carries the footer for. */
  readonly turnMetrics?: AgentMetric[];
}

export interface AgentTimelineCursor {
  epoch: string;
  seq: number;
  /**
   * For a reader that cannot apply retirements: the retirement count its view reflects. The
   * cursor is stale once another retirement has happened.
   */
  retirementCount?: number;
}

export type AgentTimelineFetchDirection = "tail" | "before" | "after";

/**
 * Controls how externalized row payloads are loaded during `fetch`:
 * - `full` (default): hydrate every returned row's full payload.
 * - `expanded`: hydrate default-expanded item types and `expandedSeqStarts`, leaving large
 *   collapsed rows (`tool_call`, `plugin`) as lightweight skeletons until hydrated on demand.
 * - `skeleton`: return lightweight skeletons without decompressing externalized blobs, except for
 *   any anchors listed in `expandedSeqStarts`.
 * - `mobile_digest`: server-internal lightweight digest mode that hydrates user-visible items,
 *   spilled envelopes, failed tool calls, and running tool calls matching `hydrateToolNames`,
 *   leaving other tool calls and reasoning as skeletons without decompressing blobs or reading
 *   reasoning text chunks.
 */
export type TimelinePayloadMode = "full" | "expanded" | "skeleton" | "mobile_digest";

export interface TimelineDeferredPayloadMeta {
  seqStart: number;
  rawBytes: number;
  blobHash: string | null;
  summary: string | null;
}

export interface AgentTimelineFetchOptions {
  wholeTurns?: boolean;
  direction?: AgentTimelineFetchDirection;
  cursor?: AgentTimelineCursor;
  /**
   * Number of projected items to return.
   * - undefined: store default
   * - 0: all rows in the selected window
   */
  limit?: number;
  payloadMode?: TimelinePayloadMode;
  /** Row `seqStart` anchors to force-hydrate when `payloadMode` is `"expanded"` or `"skeleton"`. */
  expandedSeqStarts?: readonly number[];
  /** Tool names to hydrate while `status === "running"` in `"mobile_digest"` mode. */
  hydrateToolNames?: ReadonlySet<string>;
  /**
   * Minimum number of visible messages to collect on `"tail"` or `"before"` pages when `limit > 0`,
   * expanding older past `limit` up to `maxRawRows`.
   */
  targetVisibleMessages?: number;
  /** Maximum active rows scanned when expanding a page for `targetVisibleMessages` (default 400). */
  maxRawRows?: number;
}

export interface AgentTimelineWindow {
  minSeq: number;
  maxSeq: number;
  nextSeq: number;
}

export interface AgentTimelineFetchResult {
  epoch: string;
  direction: AgentTimelineFetchDirection;
  reset: boolean;
  staleCursor: boolean;
  gap: boolean;
  window: AgentTimelineWindow;
  hasOlder: boolean;
  hasNewer: boolean;
  startSeq: number | null;
  endSeq: number | null;
  rows: ProjectedTimelineRow[];
  /** Retirements whose seq lies in the page's span. A client applies them before the rows. */
  retirements: TimelineRetirement[];
  /** Retirements of this history so far. */
  retirementCount: number;
  /** Seq of the latest active provider_switch marker, or 0 if never switched. */
  activeSegmentStartSeq: number;
  /**
   * Present only when `payloadMode` is `"expanded"` or `"skeleton"` and at least one returned row
   * has an unhydrated payload that callers can fetch on demand via `hydrateRows`.
   */
  deferredPayloads?: TimelineDeferredPayloadMeta[];
}
