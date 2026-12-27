export interface ReorderableQueueEntry {
  readonly id: string;
  readonly seq: number;
  readonly state: "queued" | "dispatching";
}

export type QueueReorderPlanResult<T extends ReorderableQueueEntry> =
  | { status: "reordered"; items: T[]; changed: boolean }
  | { status: "not_found" }
  | { status: "already_dispatching" };

/** Validates caller-supplied reorder IDs: non-empty list of unique non-empty strings. */
export function assertValidOrderedQueueIds(orderedIds: readonly string[]): void {
  if (orderedIds.length === 0) {
    throw new Error("orderedIds must be non-empty");
  }
  const seen = new Set<string>();
  for (const id of orderedIds) {
    if (!id) {
      throw new Error("Queued message id must be non-empty");
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate queued message id in reorder: ${id}`);
    }
    seen.add(id);
  }
}

/**
 * Anchored-segment reorder planner shared by the daemon store, optimistic client overlays, and UI.
 *
 * Every `dispatching` item acts as an immovable anchor partitioning `queued` items into contiguous
 * segments `S_0, D_0, S_1, D_1, ..., S_m`. Reordering may permute queued items within any segment
 * `S_k`, reusing that segment's existing sorted `seq` slots without touching `dispatching` items
 * or growing `next_seq`. Any attempt to permute dispatching anchors or move a queued item across a
 * dispatching anchor fails with `already_dispatching`.
 */
export function planQueueReorder<T extends ReorderableQueueEntry>(
  currentAscending: readonly T[],
  orderedIds: readonly string[],
): QueueReorderPlanResult<T> {
  assertValidOrderedQueueIds(orderedIds);

  const rankById = new Map<string, number>();
  const segments: T[][] = [[]];
  const anchors: T[] = [];
  for (const item of currentAscending) {
    if (item.state === "dispatching") {
      rankById.set(item.id, anchors.length * 2 + 1);
      anchors.push(item);
      segments.push([]);
    } else {
      rankById.set(item.id, anchors.length * 2);
      segments[anchors.length]!.push(item);
    }
  }

  const positionById = new Map<string, number>();
  let presentCount = 0;
  let maxRankSeen = -1;
  for (let index = 0; index < orderedIds.length; index += 1) {
    const id = orderedIds[index]!;
    const rank = rankById.get(id);
    if (rank === undefined) continue;
    presentCount += 1;
    if (rank < maxRankSeen) {
      return { status: "already_dispatching" };
    }
    maxRankSeen = rank;
    positionById.set(id, index);
  }

  if (presentCount === 0) {
    return { status: "not_found" };
  }

  const nextItems: T[] = [];
  let changed = false;

  for (let segIndex = 0; segIndex < segments.length; segIndex += 1) {
    const segment = segments[segIndex]!;
    if (segment.length > 0) {
      const slots = segment.map((item) => item.seq);
      const listed: T[] = [];
      const unlisted: T[] = [];
      for (const item of segment) {
        if (positionById.has(item.id)) listed.push(item);
        else unlisted.push(item);
      }
      listed.sort((left, right) => positionById.get(left.id)! - positionById.get(right.id)!);
      const arranged = [...listed, ...unlisted];
      for (let index = 0; index < arranged.length; index += 1) {
        const item = arranged[index]!;
        const targetSeq = slots[index]!;
        if (item.seq !== targetSeq) {
          changed = true;
          nextItems.push({ ...item, seq: targetSeq });
        } else {
          nextItems.push({ ...item });
        }
      }
    }
    if (segIndex < anchors.length) {
      nextItems.push({ ...anchors[segIndex]! });
    }
  }

  return { status: "reordered", items: nextItems, changed };
}

/**
 * Checks whether the authoritative queue reflects the relative order requested in `orderedIds`
 * within every contiguous `queued` segment (tolerating concurrent enqueues and withdrawals).
 */
export function isQueueReorderSettled(
  authoritativeAscending: readonly ReorderableQueueEntry[],
  orderedIds: readonly string[],
): boolean {
  const positionById = new Map<string, number>();
  for (let index = 0; index < orderedIds.length; index += 1) {
    positionById.set(orderedIds[index]!, index);
  }
  let lastPosInSegment = -1;
  for (const item of authoritativeAscending) {
    if (item.state === "dispatching") {
      lastPosInSegment = -1;
      continue;
    }
    const pos = positionById.get(item.id);
    if (pos === undefined) continue;
    if (pos < lastPosInSegment) return false;
    lastPosInSegment = pos;
  }
  return true;
}

/**
 * Computes the next full ID order when moving `activeId` onto `overId`, or returns `null` when
 * either row is missing, equal, dispatching, or separated by a dispatching anchor.
 */
export function computeAnchoredDropOrder(
  items: readonly Pick<ReorderableQueueEntry, "id" | "state">[],
  activeId: string,
  overId: string | null | undefined,
): string[] | null {
  if (!overId || activeId === overId) return null;
  let activeIndex = -1;
  let overIndex = -1;
  let activeSegment = -1;
  let overSegment = -1;
  let segment = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.state === "dispatching") {
      if (item.id === activeId || item.id === overId) return null;
      segment += 1;
      continue;
    }
    if (item.id === activeId) {
      activeIndex = index;
      activeSegment = segment;
    }
    if (item.id === overId) {
      overIndex = index;
      overSegment = segment;
    }
  }

  if (activeIndex < 0 || overIndex < 0 || activeSegment !== overSegment) {
    return null;
  }

  const next = items.map((item) => item.id);
  const [moved] = next.splice(activeIndex, 1);
  next.splice(overIndex, 0, moved!);
  return next;
}
