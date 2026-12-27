import { describe, expect, it } from "vitest";
import {
  type ActivityFinishSubscription,
  type ActivityGraphInput,
  type AgentActivityNode,
  type PluginActivityEntrySnapshot,
  collectSameWorkspaceDescendantIds,
  computeAllSummaries,
  sameAgentActivityNode,
} from "./graph.js";

function makeNode(
  id: string,
  overrides: Partial<Omit<AgentActivityNode, "id">> = {},
): AgentActivityNode {
  return {
    id,
    workspaceId: "ws-1",
    parentAgentId: undefined,
    background: false,
    status: "idle",
    pendingPermissionCount: 0,
    hasRunningBackgroundWork: false,
    ...overrides,
  };
}

function makeNodes(...list: AgentActivityNode[]): Map<string, AgentActivityNode> {
  return new Map(list.map((node) => [node.id, node]));
}

function makeSub(
  callerAgentId: string,
  childAgentId: string,
  overrides: Partial<Omit<ActivityFinishSubscription, "callerAgentId" | "childAgentId">> = {},
): ActivityFinishSubscription {
  return {
    id: overrides.id ?? `sub-${callerAgentId}-${childAgentId}`,
    callerAgentId,
    childAgentId,
    pending: false,
    ...overrides,
  };
}

function makePluginEntry(
  agentId: string,
  id: string,
  overrides: Partial<Omit<PluginActivityEntrySnapshot, "agentId" | "id">> = {},
): PluginActivityEntrySnapshot {
  return {
    pluginId: "test-plugin",
    id,
    agentId,
    state: "running",
    ...overrides,
  };
}

function compute(overrides: Partial<ActivityGraphInput> = {}) {
  return computeAllSummaries({
    nodes: overrides.nodes ?? new Map(),
    runningProviderSubagents: overrides.runningProviderSubagents ?? new Map(),
    finishSubscriptions: overrides.finishSubscriptions ?? [],
    pluginEntriesByAgent: overrides.pluginEntriesByAgent,
    localServerId: overrides.localServerId,
  });
}

describe("agent-activity/graph", () => {
  describe("empty and idle graphs", () => {
    it("returns an empty map for an empty graph", () => {
      const summaries = compute();
      expect(summaries.size).toBe(0);
    });

    it("omits all-zero summaries for idle, initializing, error, and closed nodes", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("a-idle", { status: "idle" }),
          makeNode("a-init", { parentAgentId: "a-idle", status: "initializing" }),
          makeNode("a-err", { parentAgentId: "a-idle", status: "error" }),
          makeNode("a-closed", { parentAgentId: "a-idle", status: "closed" }),
        ),
      });
      expect(summaries.size).toBe(0);
      expect(summaries.get("a-idle")).toBeUndefined();
    });

    it("counts error descendants only when they have active permissions or background work", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent"),
          makeNode("err-plain", { parentAgentId: "parent", status: "error" }),
          makeNode("err-perm", {
            parentAgentId: "parent",
            status: "error",
            pendingPermissionCount: 1,
          }),
          makeNode("err-bg", {
            parentAgentId: "parent",
            status: "error",
            hasRunningBackgroundWork: true,
          }),
        ),
      });

      expect(summaries.get("parent")).toEqual({
        delegated: { running: 1, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
    });
  });

  describe("same-workspace multi-level propagation", () => {
    it("propagates 1-level, 2-level, and 3-level descendants including running, background work, and needs_input", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("root"),
          makeNode("l1-running", { parentAgentId: "root", status: "running" }),
          makeNode("l1-idle", { parentAgentId: "root", status: "idle" }),
          makeNode("l2-bg", {
            parentAgentId: "l1-idle",
            status: "idle",
            hasRunningBackgroundWork: true,
          }),
          makeNode("l3-perm", {
            parentAgentId: "l2-bg",
            status: "running",
            pendingPermissionCount: 2,
          }),
        ),
      });

      expect(summaries.get("root")).toEqual({
        delegated: { running: 2, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 2, // l1-running + l3-perm
      });
      expect(summaries.get("l1-idle")).toEqual({
        delegated: { running: 1, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1, // l3-perm
      });
      expect(summaries.get("l2-bg")).toEqual({
        delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1, // l3-perm
      });
      expect(summaries.get("l1-running")).toBeUndefined();
      expect(summaries.get("l3-perm")).toBeUndefined();
    });
  });

  describe("cycle safety", () => {
    it("handles self-loops without infinite recursion", () => {
      const summaries = compute({
        nodes: makeNodes(makeNode("self", { parentAgentId: "self", status: "running" })),
      });
      expect(summaries.size).toBe(0);
    });

    it("handles 2-cycles (A <-> B) deterministically", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("a", { parentAgentId: "b", status: "running" }),
          makeNode("b", { parentAgentId: "a", status: "idle", pendingPermissionCount: 1 }),
        ),
      });

      expect(summaries.get("a")).toEqual({
        delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("b")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      });
    });

    it("handles 3-cycles (A -> B -> C -> A) deterministically", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("a", { parentAgentId: "c", status: "running" }),
          makeNode("b", { parentAgentId: "a", status: "idle" }),
          makeNode("c", { parentAgentId: "b", status: "idle", hasRunningBackgroundWork: true }),
        ),
      });

      expect(summaries.get("a")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("b")).toEqual({
        delegated: { running: 2, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      });
      expect(summaries.get("c")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      });
    });
  });

  describe("deduplication", () => {
    it("deduplicates a child reachable via both parentAgentId and finishSubscriptions, prioritizes needs_input over running, and avoids double-counting stoppableCount", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent"),
          makeNode("child-run", { parentAgentId: "parent", status: "running" }),
          makeNode("child-perm", {
            parentAgentId: "parent",
            status: "running",
            pendingPermissionCount: 1,
          }),
          makeNode("child-pending-idle", { parentAgentId: "parent", status: "idle" }),
        ),
        finishSubscriptions: [
          makeSub("parent", "child-run", { pending: true }),
          makeSub("parent", "child-perm", { pending: true }),
          makeSub("parent", "child-pending-idle", {
            pending: true,
            followingSince: "2026-01-01T00:00:00.000Z",
          }),
        ],
      });

      expect(summaries.get("parent")).toEqual({
        delegated: {
          running: 2, // child-run + child-pending-idle (followingSince)
          needsInput: 1, // child-perm (not double-counted as running)
          waitingCallbacks: 3,
        },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 3, // child-run + child-perm + child-pending-idle (no double-count)
      });
    });

    it("classifies a 3-level nested pending same-WS finishSubscription without followingSince as running symmetrically with stoppableCount", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("root", { workspaceId: "ws-1", status: "idle" }),
          makeNode("child", { workspaceId: "ws-1", parentAgentId: "root", status: "idle" }),
          makeNode("grandchild", { workspaceId: "ws-1", parentAgentId: "child", status: "idle" }),
        ),
        finishSubscriptions: [makeSub("child", "grandchild", { pending: true })],
      });

      expect(summaries.get("child")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      });
      expect(summaries.get("root")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      });
    });
  });

  describe("cross-workspace children and finishSubscriptions", () => {
    it("does not propagate cross-workspace children without a finishSubscription", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent", { workspaceId: "ws-1" }),
          makeNode("cross-child", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "running",
            pendingPermissionCount: 1,
          }),
        ),
      });

      expect(summaries.size).toBe(0);
    });

    it("propagates cross-workspace children with undelivered finishSubscriptions (including followingSince and needs_input) without incrementing parent stoppableCount", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent", { workspaceId: "ws-1" }),
          makeNode("cross-follow", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "idle",
          }),
          makeNode("cross-perm", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "running",
            pendingPermissionCount: 1,
          }),
          makeNode("cross-provider", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "idle",
          }),
        ),
        runningProviderSubagents: new Map([["cross-provider", new Set(["prov-1"])]]),
        finishSubscriptions: [
          makeSub("parent", "cross-follow", {
            pending: true,
            followingSince: "2026-01-01T00:00:00.000Z",
          }),
          makeSub("parent", "cross-perm", { pending: true }),
          makeSub("parent", "cross-provider", { pending: false }),
        ],
      });

      expect(summaries.get("parent")).toEqual({
        delegated: {
          running: 2, // cross-follow + cross-provider
          needsInput: 1, // cross-perm
          waitingCallbacks: 3,
        },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0, // cross-WS targets are never counted in parent stoppableCount
      });
    });

    it("propagates transitive finishSubscriptions from an idle same-WS child to cross-WS and remote grandchildren", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent", { workspaceId: "ws-1" }),
          makeNode("child", { workspaceId: "ws-1", parentAgentId: "parent", status: "idle" }),
          makeNode("cross-grandchild", {
            workspaceId: "ws-2",
            parentAgentId: "child",
            status: "running",
          }),
        ),
        finishSubscriptions: [
          makeSub("child", "cross-grandchild", { pending: false }),
          makeSub("child", "remote-grandchild", { serverId: "remote-host-1", pending: false }),
        ],
        localServerId: "local-host",
      });

      expect(summaries.get("child")).toEqual({
        delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("parent")).toEqual({
        delegated: { running: 2, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
    });
  });

  describe("remote-host and dispatched finishSubscriptions", () => {
    it("counts remote host finishSubscriptions as running + waitingCallbacks and treats localServerId as local", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent", { workspaceId: "ws-1" }),
          makeNode("local-child", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "idle",
            pendingPermissionCount: 1,
          }),
        ),
        finishSubscriptions: [
          makeSub("parent", "remote-agent", { serverId: "srv-remote" }),
          makeSub("parent", "local-child", { serverId: "srv-local" }),
        ],
        localServerId: "srv-local",
      });

      expect(summaries.get("parent")).toEqual({
        delegated: {
          running: 1, // remote-agent
          needsInput: 1, // local-child resolved locally
          waitingCallbacks: 2,
        },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
    });

    it("completely ignores finishSubscriptions with dispatched: true", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent", { workspaceId: "ws-1" }),
          makeNode("cross-child", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "running",
          }),
        ),
        finishSubscriptions: [
          makeSub("parent", "cross-child", { dispatched: true, pending: true }),
          makeSub("parent", "remote-child", { serverId: "srv-remote", dispatched: true }),
        ],
        localServerId: "srv-local",
      });

      expect(summaries.size).toBe(0);
    });
  });

  describe("provider subagents", () => {
    it("counts and deduplicates provider subagents on both the parent and same-WS descendants", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent"),
          makeNode("child", { parentAgentId: "parent", status: "idle" }),
          makeNode("cross-child", {
            workspaceId: "ws-2",
            parentAgentId: "parent",
            status: "idle",
          }),
        ),
        runningProviderSubagents: new Map([
          ["parent", new Set(["p-sub-1", "p-sub-2"])],
          ["child", new Set(["c-sub-1"])],
          ["cross-child", new Set(["x-sub-1"])],
        ]),
      });

      expect(summaries.get("parent")).toEqual({
        delegated: { running: 3, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("child")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("cross-child")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
    });
  });

  describe("dormant parent", () => {
    it("computes summaries for a closed (dormant) parent with running children or callbacks", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("dormant-parent", { status: "closed" }),
          makeNode("child", { parentAgentId: "dormant-parent", status: "running" }),
        ),
        finishSubscriptions: [makeSub("dormant-parent", "child", { pending: false })],
      });

      expect(summaries.get("dormant-parent")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      });
    });
  });

  describe("background isolation and caller exception", () => {
    it("never publishes summaries for background nodes and skips them in same-WS BFS", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent"),
          makeNode("bg-helper", {
            parentAgentId: "parent",
            background: true,
            status: "running",
          }),
          makeNode("under-bg", {
            parentAgentId: "bg-helper",
            background: false,
            status: "running",
          }),
        ),
      });

      expect(summaries.get("parent")).toBeUndefined();
      expect(summaries.get("bg-helper")).toBeUndefined();
    });

    it("applies the caller exception when a visible parent holds an undelivered finishSubscription to a background helper", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent"),
          makeNode("bg-helper", {
            parentAgentId: "parent",
            background: true,
            status: "running",
          }),
        ),
        finishSubscriptions: [makeSub("parent", "bg-helper", { pending: true })],
      });

      expect(summaries.get("parent")).toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("bg-helper")).toBeUndefined();
    });
  });

  describe("plugin entries", () => {
    it("counts own plugin entries respecting countsAsRunning, needs_input, and hasStopHandler", () => {
      const summaries = compute({
        nodes: makeNodes(makeNode("agent")),
        pluginEntriesByAgent: new Map([
          [
            "agent",
            [
              makePluginEntry("agent", "run-1", { state: "running", hasStopHandler: true }),
              makePluginEntry("agent", "run-silent", {
                state: "running",
                countsAsRunning: false,
                hasStopHandler: true,
              }),
              makePluginEntry("agent", "need-1", { state: "needs_input", hasStopHandler: false }),
            ],
          ],
        ]),
      });

      expect(summaries.get("agent")).toEqual({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 1 },
        stoppableCount: 2,
      });
    });

    it("bubbles descendant plugin activity into ancestor delegated counts", () => {
      const summaries = compute({
        nodes: makeNodes(
          makeNode("parent"),
          makeNode("child-run-plugin", { parentAgentId: "parent", status: "idle" }),
          makeNode("child-need-plugin", { parentAgentId: "parent", status: "idle" }),
          makeNode("child-silent-plugin", { parentAgentId: "parent", status: "idle" }),
        ),
        pluginEntriesByAgent: new Map([
          [
            "child-run-plugin",
            [makePluginEntry("child-run-plugin", "p1", { state: "running" })],
          ],
          [
            "child-need-plugin",
            [
              makePluginEntry("child-need-plugin", "p2", { state: "running" }),
              makePluginEntry("child-need-plugin", "p3", { state: "needs_input" }),
            ],
          ],
          [
            "child-silent-plugin",
            [
              makePluginEntry("child-silent-plugin", "p4", {
                state: "running",
                countsAsRunning: false,
              }),
            ],
          ],
        ]),
      });

      expect(summaries.get("parent")).toEqual({
        delegated: { running: 1, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      });
      expect(summaries.get("child-silent-plugin")).toBeUndefined();
    });
  });

  describe("collectSameWorkspaceDescendantIds and sameAgentActivityNode", () => {
    it("collects same-WS non-background descendants and handles missing root, undefined workspaceId, cross-WS, background, and cycles", () => {
      const nodes = makeNodes(
        makeNode("root", { workspaceId: "ws-1" }),
        makeNode("c1", { workspaceId: "ws-1", parentAgentId: "root" }),
        makeNode("g1", { workspaceId: "ws-1", parentAgentId: "c1" }),
        makeNode("bg", { workspaceId: "ws-1", parentAgentId: "root", background: true }),
        makeNode("under-bg", { workspaceId: "ws-1", parentAgentId: "bg" }),
        makeNode("cross", { workspaceId: "ws-2", parentAgentId: "root" }),
        makeNode("no-ws", { workspaceId: undefined }),
        makeNode("no-ws-child", { workspaceId: undefined, parentAgentId: "no-ws" }),
        makeNode("cyc-a", { workspaceId: "ws-3", parentAgentId: "cyc-b" }),
        makeNode("cyc-b", { workspaceId: "ws-3", parentAgentId: "cyc-a" }),
      );

      expect(collectSameWorkspaceDescendantIds("missing", nodes)).toEqual(new Set());
      expect(collectSameWorkspaceDescendantIds("no-ws", nodes)).toEqual(new Set());
      expect(collectSameWorkspaceDescendantIds("root", nodes)).toEqual(new Set(["c1", "g1"]));
      expect(collectSameWorkspaceDescendantIds("cyc-a", nodes)).toEqual(new Set(["cyc-b"]));
    });

    it("compares AgentActivityNode instances across all fields and undefined edges", () => {
      const base = makeNode("a");
      expect(sameAgentActivityNode(undefined, undefined)).toBe(true);
      expect(sameAgentActivityNode(base, undefined)).toBe(false);
      expect(sameAgentActivityNode(undefined, base)).toBe(false);
      expect(sameAgentActivityNode(base, base)).toBe(true);
      expect(sameAgentActivityNode(base, makeNode("a"))).toBe(true);
      expect(sameAgentActivityNode(base, makeNode("b"))).toBe(false);
      expect(sameAgentActivityNode(base, makeNode("a", { workspaceId: "ws-2" }))).toBe(false);
      expect(sameAgentActivityNode(base, makeNode("a", { parentAgentId: "p" }))).toBe(false);
      expect(sameAgentActivityNode(base, makeNode("a", { background: true }))).toBe(false);
      expect(sameAgentActivityNode(base, makeNode("a", { status: "running" }))).toBe(false);
      expect(sameAgentActivityNode(base, makeNode("a", { pendingPermissionCount: 1 }))).toBe(false);
      expect(
        sameAgentActivityNode(base, makeNode("a", { hasRunningBackgroundWork: true })),
      ).toBe(false);
    });
  });

  it("does not double-count an idle same-WS child with running provider subagents and an active finishSubscription", () => {
    const nodes = makeNodes(
      makeNode("parent", { status: "idle" }),
      makeNode("child", { parentAgentId: "parent", status: "idle" }),
      makeNode("cross-ws-child", { workspaceId: "ws-2", parentAgentId: "parent", status: "idle" }),
    );

    const summaries = computeAllSummaries({
      nodes,
      runningProviderSubagents: new Map([
        ["child", new Set(["prov-1"])],
        ["cross-ws-child", new Set(["prov-2"])],
      ]),
      finishSubscriptions: [
        makeSub("parent", "child", { id: "sub-same-ws" }),
        makeSub("parent", "cross-ws-child", { id: "sub-cross-ws" }),
      ],
    });

    // Same-WS child contributes 1 via provider:child:prov-1 (not duplicated by managed:local:child);
    // cross-WS child contributes 1 via managed:local:cross-ws-child (its provider subagents are outside same-WS BFS).
    expect(summaries.get("parent")).toEqual({
      delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 0,
    });
  });
});
