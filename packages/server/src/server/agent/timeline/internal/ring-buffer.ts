import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../../agent-timeline-store-types.js";
import { TimelineProjection } from "../../timeline-projection.js";
import { fetchTimelinePage } from "./fetch-page.js";

export const ACTIVE_TIMELINE_RING_CAPACITY = 64;

export interface TimelineRingFrame {
  seq: number;
  seqStart: number;
  row: AgentTimelineRow;
}

export interface TimelineRingMetadata {
  epoch: string;
  minSeq: number | null;
  retirementCount: number;
  activeSegmentStartSeq: number;
}

/**
 * Fixed-capacity circular buffer holding at most 64 recent committed frames for one active agent
 * session. FIFO-evicts the oldest frame on overflow, serves short reconnect catch-up reads from
 * memory, and drops every frame reference on `clear()`.
 */
export class ActiveTimelineRingBuffer {
  private readonly slots: Array<TimelineRingFrame | undefined>;
  private readonly capacity: number;
  private start = 0;
  private count = 0;
  private meta: TimelineRingMetadata | null = null;

  constructor(capacity = ACTIVE_TIMELINE_RING_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity <= 0 || capacity > ACTIVE_TIMELINE_RING_CAPACITY) {
      throw new RangeError(
        `ActiveTimelineRingBuffer capacity must be an integer in 1..${ACTIVE_TIMELINE_RING_CAPACITY}`,
      );
    }
    this.capacity = capacity;
    this.slots = Array.from<TimelineRingFrame | undefined>({ length: capacity });
  }

  get size(): number {
    return this.count;
  }

  get oldestSeq(): number | null {
    if (this.count === 0) return null;
    return this.slots[this.start]!.seq;
  }

  get newestSeq(): number | null {
    if (this.count === 0) return null;
    return this.slots[(this.start + this.count - 1) % this.capacity]!.seq;
  }

  /** Appends one committed frame, FIFO-evicting the oldest frame when at capacity. */
  push(frame: TimelineRingFrame, meta: TimelineRingMetadata): void {
    const prev = this.meta;
    const contiguous =
      prev !== null &&
      prev.epoch === meta.epoch &&
      prev.retirementCount === meta.retirementCount &&
      (this.count === 0 || frame.seq === this.newestSeq! + 1);

    let preservedMinSeq = meta.minSeq;
    if (!contiguous) {
      this.clear();
    } else if (preservedMinSeq === null && prev.minSeq !== null) {
      preservedMinSeq = prev.minSeq;
    }

    this.meta = {
      epoch: meta.epoch,
      minSeq: preservedMinSeq,
      retirementCount: meta.retirementCount,
      activeSegmentStartSeq: meta.activeSegmentStartSeq,
    };

    if (this.count < this.capacity) {
      this.slots[(this.start + this.count) % this.capacity] = frame;
      this.count += 1;
      return;
    }
    this.slots[this.start] = frame;
    this.start = (this.start + 1) % this.capacity;
  }

  /** Records the scope's `minSeq` learned from a backend fetch without adding frames. */
  learnMinSeq(epoch: string, minSeq: number): void {
    if (this.meta === null || this.meta.epoch !== epoch) return;
    if (this.meta.minSeq === null && minSeq > 0) {
      this.meta = { ...this.meta, minSeq };
    }
  }

  /** Returns buffered frames with `frame.seq > afterSeq` in ascending sequence order. */
  readAfter(afterSeq: number): TimelineRingFrame[] {
    if (this.count === 0) return [];
    const oldest = this.oldestSeq!;
    const newest = this.newestSeq!;
    if (afterSeq >= newest) return [];
    const offset = Math.max(0, afterSeq + 1 - oldest);
    const out: TimelineRingFrame[] = [];
    for (let i = offset; i < this.count; i += 1) {
      const frame = this.slots[(this.start + i) % this.capacity]!;
      out.push(frame);
    }
    return out;
  }

  /**
   * Attempts to answer a short `direction: "after"` reconnect catch-up purely from buffered frames.
   * Returns `null` whenever the request must fall back to SQLite (cursor older than ring lower
   * bound, frame folded onto an evicted anchor, stale/gap cursor, `wholeTurns`, or non-full mode).
   */
  tryFetchAfter(options: AgentTimelineFetchOptions): AgentTimelineFetchResult | null {
    const context = this.matchAfterContext(options);
    if (context === null) return null;
    const { meta, oldest, newest, startSeq } = context;
    const nextSeq = newest + 1;

    if (startSeq > newest) {
      return {
        epoch: meta.epoch,
        direction: "after",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: meta.minSeq, maxSeq: newest, nextSeq },
        hasOlder: startSeq > meta.minSeq,
        hasNewer: false,
        startSeq: null,
        endSeq: null,
        rows: [],
        retirements: [],
        retirementCount: meta.retirementCount,
        activeSegmentStartSeq: meta.activeSegmentStartSeq,
      };
    }

    if (startSeq < oldest) return null;

    const buffered = this.snapshotAll();
    const expectedAnchorBySeq = collectExpectedAnchors(buffered, startSeq, oldest);
    if (expectedAnchorBySeq === null) return null;

    const projection = new TimelineProjection(buffered.map((frame) => frame.row));
    const page = fetchTimelinePage({
      history: {
        epoch: meta.epoch,
        minSeq: meta.minSeq,
        nextSeq,
        retirementCount: meta.retirementCount,
        activeSegmentStartSeq: meta.activeSegmentStartSeq,
      },
      options,
      selectPage: (request) => projection.selectPage(request),
    });

    return verifyProjectedAnchors(page, startSeq, expectedAnchorBySeq) ? page : null;
  }

  private matchAfterContext(options: AgentTimelineFetchOptions): {
    meta: TimelineRingMetadata & { minSeq: number };
    oldest: number;
    newest: number;
    startSeq: number;
  } | null {
    if (this.meta === null || this.meta.minSeq === null || this.count === 0) return null;
    if (options.direction !== "after" || options.cursor === undefined) return null;
    if (options.wholeTurns || (options.payloadMode ?? "full") !== "full") return null;

    const { epoch, minSeq, retirementCount } = this.meta;
    if (options.cursor.epoch !== epoch) return null;
    if (
      options.cursor.retirementCount !== undefined &&
      options.cursor.retirementCount !== retirementCount
    ) {
      return null;
    }

    const oldest = this.oldestSeq!;
    const newest = this.newestSeq!;
    if (options.cursor.seq > newest) return null;
    if (minSeq > 0 && options.cursor.seq < minSeq - 1) return null;

    return {
      meta: { ...this.meta, minSeq },
      oldest,
      newest,
      startSeq: Math.max(minSeq, options.cursor.seq + 1),
    };
  }

  /** Drops every buffered frame reference so a closed or archived agent holds 0 frames. */
  clear(): void {
    this.slots.fill(undefined);
    this.start = 0;
    this.count = 0;
    this.meta = null;
  }

  private snapshotAll(): TimelineRingFrame[] {
    const frames: TimelineRingFrame[] = [];
    for (let i = 0; i < this.count; i += 1) {
      frames.push(this.slots[(this.start + i) % this.capacity]!);
    }
    return frames;
  }
}

function collectExpectedAnchors(
  buffered: readonly TimelineRingFrame[],
  startSeq: number,
  oldest: number,
): Map<number, number> | null {
  const expected = new Map<number, number>();
  for (const frame of buffered) {
    if (frame.seq < startSeq) continue;
    if (frame.seqStart < oldest) return null;
    expected.set(frame.seq, frame.seqStart);
  }
  return expected;
}

function verifyProjectedAnchors(
  page: AgentTimelineFetchResult,
  startSeq: number,
  expectedAnchorBySeq: ReadonlyMap<number, number>,
): boolean {
  const endSeq = page.endSeq;
  if (endSeq === null) return true;
  const coveredSeqs = new Map<number, number>();
  for (const row of page.rows) {
    for (const range of row.sourceSeqRanges) {
      const from = Math.max(range.startSeq, startSeq);
      const to = Math.min(range.endSeq, endSeq);
      for (let seq = from; seq <= to; seq += 1) {
        coveredSeqs.set(seq, row.seqStart);
      }
    }
  }
  for (let seq = startSeq; seq <= endSeq; seq += 1) {
    const expected = expectedAnchorBySeq.get(seq);
    if (expected === undefined) return false;
    if (coveredSeqs.get(seq) !== expected) return false;
  }
  return true;
}
