import { describe, expect, it } from "vitest";
import {
  createWorkspaceUiSnapshotStore,
  WORKSPACE_UI_SNAPSHOT_MAX_BYTES,
  WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES,
  WORKSPACE_UI_SNAPSHOT_TTL_MS,
  type WorkspaceUiSnapshot,
} from "@/screens/workspace/workspace-ui-snapshot-store";

function makeSnapshot(overrides: Partial<WorkspaceUiSnapshot> = {}): WorkspaceUiSnapshot {
  return {
    focusedPaneId: "pane-1",
    focusedTabId: "tab-1",
    scrollAnchors: {
      "agent-1": {
        scrollTop: 420,
        followOutput: false,
        readingRowId: "row-42",
      },
    },
    expansions: {
      "agent-1": {
        expandedToolCallIds: ["call-1"],
        collapsedToolCallIds: [],
        expandedToolCallGroupIds: ["group-1"],
        expandedTurnHostIds: ["turn-2"],
        expandedInlineToolCallIds: ["inline-3"],
      },
    },
    ...overrides,
  };
}

describe("WorkspaceUiSnapshotStore", () => {
  it("saves and restores lightweight UI snapshots with defensive cloning", () => {
    let now = 1_000;
    const store = createWorkspaceUiSnapshotStore({ now: () => now });
    const saved = makeSnapshot({ draftTexts: { "draft-1": "hello draft" } });

    const outcome = store.save("server:ws-1", saved);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.trimmed).toBe(false);
      expect(outcome.byteSize).toBeLessThanOrEqual(WORKSPACE_UI_SNAPSHOT_MAX_BYTES);
    }

    // Mutating the input must not corrupt stored state.
    saved.scrollAnchors["agent-1"]!.scrollTop = 9999;

    const restored = store.restore("server:ws-1");
    expect(restored).toEqual({
      focusedPaneId: "pane-1",
      focusedTabId: "tab-1",
      scrollAnchors: {
        "agent-1": { scrollTop: 420, followOutput: false, readingRowId: "row-42" },
      },
      expansions: {
        "agent-1": {
          expandedToolCallIds: ["call-1"],
          collapsedToolCallIds: [],
          expandedToolCallGroupIds: ["group-1"],
          expandedTurnHostIds: ["turn-2"],
          expandedInlineToolCallIds: ["inline-3"],
        },
      },
      draftTexts: { "draft-1": "hello draft" },
    });

    // Mutating restored output must not corrupt stored state either.
    restored!.expansions["agent-1"]!.expandedToolCallIds.push("mutated");
    expect(store.restore("server:ws-1")?.expansions["agent-1"]?.expandedToolCallIds).toEqual([
      "call-1",
    ]);
  });

  it("enforces the 64-entry LRU cap and refreshes recency on restore", () => {
    let now = 0;
    const store = createWorkspaceUiSnapshotStore({ now: () => ++now });

    for (let index = 0; index < WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES; index += 1) {
      store.save(`server:ws-${index}`, makeSnapshot({ focusedTabId: `tab-${index}` }));
    }
    expect(store.size()).toBe(WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES);

    // Touch ws-0 so ws-1 becomes the least recently used entry.
    expect(store.restore("server:ws-0")?.focusedTabId).toBe("tab-0");

    store.save("server:ws-new", makeSnapshot({ focusedTabId: "tab-new" }));
    expect(store.size()).toBe(WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES);
    expect(store.restore("server:ws-1")).toBeNull();
    expect(store.restore("server:ws-0")?.focusedTabId).toBe("tab-0");
    expect(store.restore("server:ws-new")?.focusedTabId).toBe("tab-new");
  });

  it("bounds oversized snapshots to the 16 KB per-entry cap while preserving scroll and focus state", () => {
    const store = createWorkspaceUiSnapshotStore();
    const hugeExpansionIds = Array.from({ length: 1_500 }, (_, index) => `tool-call-id-${index}`);
    const oversized = makeSnapshot({
      expansions: {
        "agent-1": {
          expandedToolCallIds: hugeExpansionIds,
          collapsedToolCallIds: [],
          expandedToolCallGroupIds: [],
          expandedTurnHostIds: [],
          expandedInlineToolCallIds: [],
        },
      },
      draftTexts: { "draft-1": "x".repeat(20_000) },
    });

    const result = store.save("server:ws-large", oversized);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.trimmed).toBe(true);
      expect(result.byteSize).toBeLessThanOrEqual(WORKSPACE_UI_SNAPSHOT_MAX_BYTES);
    }

    const restored = store.restore("server:ws-large");
    expect(restored?.scrollAnchors["agent-1"]).toEqual({
      scrollTop: 420,
      followOutput: false,
      readingRowId: "row-42",
    });
    expect(restored?.focusedPaneId).toBe("pane-1");
    expect(store.getStats().totalBytes).toBeLessThanOrEqual(WORKSPACE_UI_SNAPSHOT_MAX_BYTES);
  });

  it("rejects untrimmable snapshots whose minimal core exceeds 16 KB", () => {
    const store = createWorkspaceUiSnapshotStore();
    const untrimmable = makeSnapshot({
      focusedPaneId: "p".repeat(WORKSPACE_UI_SNAPSHOT_MAX_BYTES + 1_024),
    });

    const result = store.save("server:ws-too-big", untrimmable);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("size-limit");
      expect(result.byteSize).toBeGreaterThan(WORKSPACE_UI_SNAPSHOT_MAX_BYTES);
    }
    expect(store.restore("server:ws-too-big")).toBeNull();
  });

  it("expires snapshots past TTL on restore and via pruneExpired", () => {
    let now = 10_000;
    const store = createWorkspaceUiSnapshotStore({ now: () => now });

    store.save("server:ws-a", makeSnapshot());
    now += 5_000;
    store.save("server:ws-b", makeSnapshot());

    now = 10_000 + WORKSPACE_UI_SNAPSHOT_TTL_MS;
    expect(store.restore("server:ws-a")).toBeNull();
    expect(store.restore("server:ws-b")).not.toBeNull();

    now += WORKSPACE_UI_SNAPSHOT_TTL_MS;
    expect(store.pruneExpired()).toBe(1);
    expect(store.size()).toBe(0);
  });

  it("merges partial updates atomically and restores within the 16ms frame budget", () => {
    const store = createWorkspaceUiSnapshotStore();
    for (let index = 0; index < WORKSPACE_UI_SNAPSHOT_MAX_ENTRIES; index += 1) {
      store.save(`server:ws-${index}`, makeSnapshot({ focusedTabId: `tab-${index}` }));
    }

    store.update("server:ws-0", (current) => ({
      ...current,
      scrollAnchors: {
        ...current.scrollAnchors,
        "agent-2": { scrollTop: 880, followOutput: false, readingRowId: "row-88" },
      },
    }));

    const startMs = performance.now();
    const restored = store.restore("server:ws-0");
    const elapsedMs = performance.now() - startMs;

    expect(restored?.scrollAnchors["agent-2"]).toEqual({
      scrollTop: 880,
      followOutput: false,
      readingRowId: "row-88",
    });
    expect(restored?.focusedTabId).toBe("tab-0");
    expect(elapsedMs).toBeLessThan(16);
  });
});
