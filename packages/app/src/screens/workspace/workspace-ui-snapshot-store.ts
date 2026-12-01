export const WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES = 64;
export const WORKSPACE_UI_SNAPSHOT_MAX_BYTES = 16 * 1024;
export const WORKSPACE_UI_SNAPSHOT_TTL_MS = 30 * 60 * 1000;

export interface StreamScrollAnchorSnapshot {
  scrollTop: number;
  followOutput: boolean;
  readingRowId: string | null;
}

export interface AgentExpansionSnapshot {
  expandedToolCallIds: string[];
  collapsedToolCallIds: string[];
  expandedToolCallGroupIds: string[];
  expandedTurnHostIds: string[];
  expandedInlineToolCallIds: string[];
}

export interface WorkspaceUiSnapshot {
  focusedPaneId: string | null;
  focusedTabId: string | null;
  scrollAnchors: Record<string, StreamScrollAnchorSnapshot>;
  expansions: Record<string, AgentExpansionSnapshot>;
  draftTexts?: Record<string, string>;
}

export type WorkspaceUiSnapshotSaveResult =
  | { ok: true; byteSize: number; trimmed: boolean }
  | { ok: false; reason: "size-limit"; byteSize: number };

export interface WorkspaceUiSnapshotStoreStats {
  count: number;
  totalBytes: number;
  maxEntries: number;
  maxBytesPerEntry: number;
}

export interface CreateWorkspaceUiSnapshotStoreOptions {
  maxEntries?: number;
  maxBytesPerEntry?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface WorkspaceUiSnapshotStore {
  save(
    workspaceKey: string,
    snapshot: WorkspaceUiSnapshot,
    nowMs?: number,
  ): WorkspaceUiSnapshotSaveResult;
  update(
    workspaceKey: string,
    updater: (current: WorkspaceUiSnapshot) => WorkspaceUiSnapshot,
    nowMs?: number,
  ): WorkspaceUiSnapshotSaveResult;
  restore(workspaceKey: string, nowMs?: number): WorkspaceUiSnapshot | null;
  delete(workspaceKey: string): boolean;
  pruneExpired(nowMs?: number): number;
  clear(): void;
  size(): number;
  getStats(): WorkspaceUiSnapshotStoreStats;
}

interface StoredSnapshotEntry {
  snapshot: WorkspaceUiSnapshot;
  byteSize: number;
  savedAtMs: number;
}

type FitResult =
  | { ok: true; snapshot: WorkspaceUiSnapshot; byteSize: number; trimmed: boolean }
  | { ok: false; reason: "size-limit"; byteSize: number };

const UTF8_ENCODER = new TextEncoder();

export function createEmptyWorkspaceUiSnapshot(): WorkspaceUiSnapshot {
  return {
    focusedPaneId: null,
    focusedTabId: null,
    scrollAnchors: {},
    expansions: {},
  };
}

function cloneExpansionSnapshot(source: AgentExpansionSnapshot): AgentExpansionSnapshot {
  return {
    expandedToolCallIds: [...source.expandedToolCallIds],
    collapsedToolCallIds: [...source.collapsedToolCallIds],
    expandedToolCallGroupIds: [...source.expandedToolCallGroupIds],
    expandedTurnHostIds: [...source.expandedTurnHostIds],
    expandedInlineToolCallIds: [...source.expandedInlineToolCallIds],
  };
}

function cloneWorkspaceUiSnapshot(source: WorkspaceUiSnapshot): WorkspaceUiSnapshot {
  const scrollAnchors: Record<string, StreamScrollAnchorSnapshot> = {};
  for (const [agentId, anchor] of Object.entries(source.scrollAnchors)) {
    scrollAnchors[agentId] = {
      scrollTop: anchor.scrollTop,
      followOutput: anchor.followOutput,
      readingRowId: anchor.readingRowId,
    };
  }

  const expansions: Record<string, AgentExpansionSnapshot> = {};
  for (const [agentId, expansion] of Object.entries(source.expansions)) {
    expansions[agentId] = cloneExpansionSnapshot(expansion);
  }

  const clone: WorkspaceUiSnapshot = {
    focusedPaneId: source.focusedPaneId,
    focusedTabId: source.focusedTabId,
    scrollAnchors,
    expansions,
  };

  if (source.draftTexts !== undefined) {
    clone.draftTexts = { ...source.draftTexts };
  }

  return clone;
}

function measureSnapshotBytes(snapshot: WorkspaceUiSnapshot): number {
  return UTF8_ENCODER.encode(JSON.stringify(snapshot)).byteLength;
}

function capTail(values: readonly string[], limit: number): string[] {
  if (values.length <= limit) {
    return [...values];
  }
  return values.slice(values.length - limit);
}

function capExpansions(
  expansions: Record<string, AgentExpansionSnapshot>,
  perArrayLimit: number,
): Record<string, AgentExpansionSnapshot> {
  if (perArrayLimit <= 0) {
    return {};
  }
  const next: Record<string, AgentExpansionSnapshot> = {};
  for (const [agentId, expansion] of Object.entries(expansions)) {
    next[agentId] = {
      expandedToolCallIds: capTail(expansion.expandedToolCallIds, perArrayLimit),
      collapsedToolCallIds: capTail(expansion.collapsedToolCallIds, perArrayLimit),
      expandedToolCallGroupIds: capTail(expansion.expandedToolCallGroupIds, perArrayLimit),
      expandedTurnHostIds: capTail(expansion.expandedTurnHostIds, perArrayLimit),
      expandedInlineToolCallIds: capTail(expansion.expandedInlineToolCallIds, perArrayLimit),
    };
  }
  return next;
}

function fitSnapshotToByteLimit(
  snapshot: WorkspaceUiSnapshot,
  maxBytesPerEntry: number,
): FitResult {
  let candidate = cloneWorkspaceUiSnapshot(snapshot);
  let byteSize = measureSnapshotBytes(candidate);
  if (byteSize <= maxBytesPerEntry) {
    return { ok: true, snapshot: candidate, byteSize, trimmed: false };
  }

  if (candidate.draftTexts !== undefined) {
    candidate = {
      focusedPaneId: candidate.focusedPaneId,
      focusedTabId: candidate.focusedTabId,
      scrollAnchors: candidate.scrollAnchors,
      expansions: candidate.expansions,
    };
    byteSize = measureSnapshotBytes(candidate);
    if (byteSize <= maxBytesPerEntry) {
      return { ok: true, snapshot: candidate, byteSize, trimmed: true };
    }
  }

  const expansionCaps = [32, 8, 0];
  for (const cap of expansionCaps) {
    candidate = {
      ...candidate,
      expansions: capExpansions(candidate.expansions, cap),
    };
    byteSize = measureSnapshotBytes(candidate);
    if (byteSize <= maxBytesPerEntry) {
      return { ok: true, snapshot: candidate, byteSize, trimmed: true };
    }
  }

  const anchorEntries = Object.entries(candidate.scrollAnchors);
  if (anchorEntries.length > 4) {
    const trimmedAnchors: Record<string, StreamScrollAnchorSnapshot> = {};
    for (const [agentId, anchor] of anchorEntries.slice(anchorEntries.length - 4)) {
      trimmedAnchors[agentId] = anchor;
    }
    candidate = {
      ...candidate,
      scrollAnchors: trimmedAnchors,
    };
    byteSize = measureSnapshotBytes(candidate);
    if (byteSize <= maxBytesPerEntry) {
      return { ok: true, snapshot: candidate, byteSize, trimmed: true };
    }
  }

  return { ok: false, reason: "size-limit", byteSize };
}

export function createWorkspaceUiSnapshotStore(
  options: CreateWorkspaceUiSnapshotStoreOptions = {},
): WorkspaceUiSnapshotStore {
  const maxEntries = Math.max(1, options.maxEntries ?? WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES);
  const maxBytesPerEntry = Math.max(
    64,
    options.maxBytesPerEntry ?? WORKSPACE_UI_SNAPSHOT_MAX_BYTES,
  );
  const ttlMs = options.ttlMs ?? WORKSPACE_UI_SNAPSHOT_TTL_MS;
  const now = options.now ?? (() => Date.now());

  const entries = new Map<string, StoredSnapshotEntry>();
  let totalBytes = 0;

  function removeEntry(workspaceKey: string): boolean {
    const existing = entries.get(workspaceKey);
    if (!existing) {
      return false;
    }
    entries.delete(workspaceKey);
    totalBytes -= existing.byteSize;
    return true;
  }

  function isExpired(entry: StoredSnapshotEntry, nowMs: number): boolean {
    return nowMs - entry.savedAtMs >= ttlMs;
  }

  function save(
    workspaceKey: string,
    snapshot: WorkspaceUiSnapshot,
    nowMs: number = now(),
  ): WorkspaceUiSnapshotSaveResult {
    const fitted = fitSnapshotToByteLimit(snapshot, maxBytesPerEntry);
    if (!fitted.ok) {
      return fitted;
    }

    removeEntry(workspaceKey);
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      removeEntry(oldestKey);
    }

    entries.set(workspaceKey, {
      snapshot: fitted.snapshot,
      byteSize: fitted.byteSize,
      savedAtMs: nowMs,
    });
    totalBytes += fitted.byteSize;

    return {
      ok: true,
      byteSize: fitted.byteSize,
      trimmed: fitted.trimmed,
    };
  }

  function restore(workspaceKey: string, nowMs: number = now()): WorkspaceUiSnapshot | null {
    const existing = entries.get(workspaceKey);
    if (!existing) {
      return null;
    }
    if (isExpired(existing, nowMs)) {
      removeEntry(workspaceKey);
      return null;
    }

    // Refresh LRU order on access.
    entries.delete(workspaceKey);
    entries.set(workspaceKey, existing);
    return cloneWorkspaceUiSnapshot(existing.snapshot);
  }

  return {
    save,
    update(workspaceKey, updater, nowMs = now()) {
      const current = restore(workspaceKey, nowMs) ?? createEmptyWorkspaceUiSnapshot();
      return save(workspaceKey, updater(current), nowMs);
    },
    restore,
    delete: removeEntry,
    pruneExpired(nowMs = now()) {
      let prunedCount = 0;
      for (const [workspaceKey, entry] of Array.from(entries.entries())) {
        if (isExpired(entry, nowMs)) {
          removeEntry(workspaceKey);
          prunedCount += 1;
        }
      }
      return prunedCount;
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    },
    size() {
      return entries.size;
    },
    getStats() {
      return {
        count: entries.size,
        totalBytes,
        maxEntries,
        maxBytesPerEntry,
      };
    },
  };
}

export const workspaceUiSnapshotStore = createWorkspaceUiSnapshotStore();
