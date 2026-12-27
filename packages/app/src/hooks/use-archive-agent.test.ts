import { seedSessionHosts } from "@/test/seed-session";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/stores/session-store";
import { useSessionStore } from "@/stores/session-store";
import {
  agentHistoryQueryKey,
  allAgentHistoryQueryKey,
  allAgentHistoryQueryRootKey,
} from "./agent-history-query-key";
import {
  applyArchivedAgentCloseResults,
  archiveAgent,
  invalidateArchivedAgentQueries,
  isAgentArchiving,
  removeAgentFromListPayload,
  restoreAgentArchivedAtInHistoryPayload,
  restoreAgentInListPayload,
  selectPendingArchiveAgentIds,
  setAgentArchiving,
} from "./use-archive-agent";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    serverId: "server-a",
    id: "agent-1",
    provider: "codex",
    status: "running",
    createdAt: new Date("2026-04-01T03:00:00.000Z"),
    updatedAt: new Date("2026-04-01T03:00:00.000Z"),
    lastUserMessageAt: null,
    lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Agent 1",
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
    ...overrides,
    turn: overrides.turn ?? { phase: "idle", cancellationRequestId: null },
  };
}

describe("useArchiveAgent", () => {
  afterEach(() => seedSessionHosts([]));
  beforeEach(() => {
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts(["server-a"]);
  });

  it("tracks pending archive state in shared react-query cache", () => {
    const queryClient = new QueryClient();

    expect(
      isAgentArchiving({
        queryClient,
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(false);

    setAgentArchiving({
      queryClient,
      serverId: "server-a",
      agentId: "agent-1",
      isArchiving: true,
    });

    expect(
      isAgentArchiving({
        queryClient,
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(true);
    expect(
      isAgentArchiving({
        queryClient,
        serverId: "server-a",
        agentId: "agent-2",
      }),
    ).toBe(false);

    setAgentArchiving({
      queryClient,
      serverId: "server-a",
      agentId: "agent-1",
      isArchiving: false,
    });

    expect(
      isAgentArchiving({
        queryClient,
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(false);
  });

  it("selects pending archive ids for a single server", () => {
    const pendingIds = selectPendingArchiveAgentIds(
      {
        "server-a:agent-1": true,
        "server-a:agent-2": true,
        "server-b:agent-3": true,
      },
      "server-a",
    );

    expect(Array.from(pendingIds)).toEqual(["agent-1", "agent-2"]);
  });

  it("removes an archived agent from cached list payloads", () => {
    const payload = {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
      pageInfo: { hasMore: false },
    };

    const next = removeAgentFromListPayload(payload, "agent-1");

    expect(next.entries).toEqual([{ agent: { id: "agent-2" } }]);
    expect(next.pageInfo).toEqual({ hasMore: false });
  });

  it("applies archived agent close results to session state and cached lists", async () => {
    const queryClient = new QueryClient();
    useSessionStore.getState().initializeSession("server-a", {} as DaemonClient);
    useSessionStore.getState().setAgents("server-a", new Map([["agent-1", makeAgent()]]));
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
    });
    queryClient.setQueryData(["allAgents", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
    });
    queryClient.setQueryData(agentHistoryQueryKey("server-a"), {
      pages: [
        {
          agents: [
            { id: "agent-1", archivedAt: null },
            { id: "agent-2", archivedAt: null },
          ],
        },
      ],
      pageParams: [null],
    });
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a", "server-b"]), {
      pages: [
        {
          agents: [
            { id: "agent-1", serverId: "server-a", archivedAt: null },
            { id: "agent-1", serverId: "server-b", archivedAt: null },
          ],
        },
      ],
      pageParams: [null],
    });

    applyArchivedAgentCloseResults({
      queryClient,
      serverId: "server-a",
      results: [{ agentId: "agent-1", archivedAt: "2026-04-01T04:00:00.000Z" }],
    });

    expect(
      useSessionStore
        .getState()
        .sessions["server-a"]?.agents.get("agent-1")
        ?.archivedAt?.toISOString(),
    ).toBe("2026-04-01T04:00:00.000Z");
    expect(queryClient.getQueryData(["sidebarAgentsList", "server-a"])).toEqual({
      entries: [{ agent: { id: "agent-2" } }],
    });
    expect(queryClient.getQueryData(["allAgents", "server-a"])).toEqual({
      entries: [{ agent: { id: "agent-2" } }],
    });
    expect(queryClient.getQueryData(agentHistoryQueryKey("server-a"))).toEqual({
      pages: [
        {
          agents: [
            { id: "agent-1", archivedAt: new Date("2026-04-01T04:00:00.000Z") },
            { id: "agent-2", archivedAt: null },
          ],
        },
      ],
      pageParams: [null],
    });
    expect(
      queryClient.getQueryState(allAgentHistoryQueryKey(["server-a", "server-b"]))?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryData(allAgentHistoryQueryKey(["server-a", "server-b"]))).toEqual({
      pages: [
        {
          agents: [
            {
              id: "agent-1",
              serverId: "server-a",
              archivedAt: new Date("2026-04-01T04:00:00.000Z"),
            },
            { id: "agent-1", serverId: "server-b", archivedAt: null },
          ],
        },
      ],
      pageParams: [null],
    });
  });

  it("can apply archived agent close results without invalidating cached lists", () => {
    const queryClient = new QueryClient();
    useSessionStore.getState().initializeSession("server-a", {} as DaemonClient);
    useSessionStore.getState().setAgents("server-a", new Map([["agent-1", makeAgent()]]));
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
    });
    queryClient.setQueryData(["allAgents", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
    });
    queryClient.setQueryData(agentHistoryQueryKey("server-a"), {
      pages: [
        {
          agents: [{ id: "agent-1", archivedAt: null }],
        },
      ],
      pageParams: [null],
    });
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a"]), {
      pages: [{ agents: [{ id: "agent-1", serverId: "server-a", archivedAt: null }] }],
      pageParams: [null],
    });

    applyArchivedAgentCloseResults({
      queryClient,
      serverId: "server-a",
      results: [{ agentId: "agent-1", archivedAt: "2026-04-01T04:00:00.000Z" }],
      invalidateQueries: false,
    });

    expect(queryClient.getQueryState(["sidebarAgentsList", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["allAgents", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(agentHistoryQueryKey("server-a"))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(allAgentHistoryQueryKey(["server-a"]))?.isInvalidated).toBe(
      false,
    );
    expect(queryClient.getQueryData(agentHistoryQueryKey("server-a"))).toEqual({
      pages: [
        {
          agents: [{ id: "agent-1", archivedAt: new Date("2026-04-01T04:00:00.000Z") }],
        },
      ],
      pageParams: [null],
    });
    expect(queryClient.getQueryData(allAgentHistoryQueryKey(["server-a"]))).toEqual({
      pages: [
        {
          agents: [
            {
              id: "agent-1",
              serverId: "server-a",
              archivedAt: new Date("2026-04-01T04:00:00.000Z"),
            },
          ],
        },
      ],
      pageParams: [null],
    });
  });

  it("archiveAgent with invalidateQueries: false clears pending state on success and error without invalidating queries", async () => {
    const queryClient = new QueryClient();
    const archiveAgentMock = vi
      .fn<(agentId: string) => Promise<{ archivedAt: string }>>()
      .mockResolvedValueOnce({ archivedAt: "2026-04-01T05:00:00.000Z" })
      .mockRejectedValueOnce(new Error("archive failed"));
    useSessionStore.getState().updateSessionClient("server-a", {
      archiveAgent: archiveAgentMock,
    } as unknown as DaemonClient);
    useSessionStore.getState().setAgents(
      "server-a",
      new Map([
        ["agent-1", makeAgent({ id: "agent-1" })],
        ["agent-2", makeAgent({ id: "agent-2", title: "Agent 2" })],
      ]),
    );
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
    });
    queryClient.setQueryData(["allAgents", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }, { agent: { id: "agent-2" } }],
    });
    queryClient.setQueryData(agentHistoryQueryKey("server-a"), {
      pages: [
        {
          agents: [
            { id: "agent-1", archivedAt: null },
            { id: "agent-2", archivedAt: null },
          ],
        },
      ],
      pageParams: [null],
    });
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a"]), {
      pages: [
        {
          agents: [
            { id: "agent-1", serverId: "server-a", archivedAt: null },
            { id: "agent-2", serverId: "server-a", archivedAt: null },
          ],
        },
      ],
      pageParams: [null],
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    await archiveAgent(
      queryClient,
      { serverId: "server-a", agentId: "agent-1" },
      { invalidateQueries: false },
    );

    expect(isAgentArchiving({ queryClient, serverId: "server-a", agentId: "agent-1" })).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(["sidebarAgentsList", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["allAgents", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(agentHistoryQueryKey("server-a"))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(allAgentHistoryQueryKey(["server-a"]))?.isInvalidated).toBe(
      false,
    );

    await expect(
      archiveAgent(
        queryClient,
        { serverId: "server-a", agentId: "agent-2" },
        { invalidateQueries: false },
      ),
    ).rejects.toThrow("archive failed");

    expect(isAgentArchiving({ queryClient, serverId: "server-a", agentId: "agent-2" })).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(["sidebarAgentsList", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["allAgents", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(agentHistoryQueryKey("server-a"))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(allAgentHistoryQueryKey(["server-a"]))?.isInvalidated).toBe(
      false,
    );
  });

  it("archiveAgent defaults to invalidating all 4 agent queries", async () => {
    const queryClient = new QueryClient();
    const archiveAgentMock = vi
      .fn<(agentId: string) => Promise<{ archivedAt: string }>>()
      .mockResolvedValue({ archivedAt: "2026-04-01T05:00:00.000Z" });
    useSessionStore.getState().updateSessionClient("server-a", {
      archiveAgent: archiveAgentMock,
    } as unknown as DaemonClient);
    useSessionStore
      .getState()
      .setAgents("server-a", new Map([["agent-1", makeAgent({ id: "agent-1" })]]));
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }],
    });
    queryClient.setQueryData(["allAgents", "server-a"], {
      entries: [{ agent: { id: "agent-1" } }],
    });
    queryClient.setQueryData(agentHistoryQueryKey("server-a"), {
      pages: [{ agents: [{ id: "agent-1", archivedAt: null }] }],
      pageParams: [null],
    });
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a"]), {
      pages: [{ agents: [{ id: "agent-1", serverId: "server-a", archivedAt: null }] }],
      pageParams: [null],
    });

    await archiveAgent(queryClient, { serverId: "server-a", agentId: "agent-1" });

    expect(isAgentArchiving({ queryClient, serverId: "server-a", agentId: "agent-1" })).toBe(false);
    expect(queryClient.getQueryState(["sidebarAgentsList", "server-a"])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["allAgents", "server-a"])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(agentHistoryQueryKey("server-a"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(allAgentHistoryQueryKey(["server-a"]))?.isInvalidated).toBe(
      true,
    );
  });

  it("invalidateArchivedAgentQueries returns early for empty serverIds without invalidating anything", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], { entries: [] });
    queryClient.setQueryData(["allAgents", "server-a"], { entries: [] });
    queryClient.setQueryData(agentHistoryQueryKey("server-a"), { pages: [], pageParams: [] });
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a"]), { pages: [], pageParams: [] });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    invalidateArchivedAgentQueries(queryClient, []);
    invalidateArchivedAgentQueries(queryClient, new Set<string>());
    invalidateArchivedAgentQueries(queryClient, ["", "   "]);

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(["sidebarAgentsList", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["allAgents", "server-a"])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(agentHistoryQueryKey("server-a"))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(allAgentHistoryQueryKey(["server-a"]))?.isInvalidated).toBe(
      false,
    );
  });

  it("invalidateArchivedAgentQueries deduplicates serverIds and invalidates allAgentHistory once", () => {
    const queryClient = new QueryClient();
    for (const serverId of ["server-a", "server-b"]) {
      queryClient.setQueryData(["sidebarAgentsList", serverId], { entries: [] });
      queryClient.setQueryData(["allAgents", serverId], { entries: [] });
      queryClient.setQueryData(agentHistoryQueryKey(serverId), { pages: [], pageParams: [] });
    }
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a", "server-b"]), {
      pages: [],
      pageParams: [],
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    invalidateArchivedAgentQueries(queryClient, ["server-a", "server-a", "server-b", ""]);

    expect(invalidateSpy).toHaveBeenCalledTimes(7);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sidebarAgentsList", "server-a"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["allAgents", "server-a"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: agentHistoryQueryKey("server-a") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sidebarAgentsList", "server-b"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["allAgents", "server-b"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: agentHistoryQueryKey("server-b") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: allAgentHistoryQueryRootKey() });

    for (const serverId of ["server-a", "server-b"]) {
      expect(queryClient.getQueryState(["sidebarAgentsList", serverId])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(["allAgents", serverId])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(agentHistoryQueryKey(serverId))?.isInvalidated).toBe(true);
    }
    expect(
      queryClient.getQueryState(allAgentHistoryQueryKey(["server-a", "server-b"]))?.isInvalidated,
    ).toBe(true);
  });

  function setupConcurrentArchiveHarness(queryClient: QueryClient, agentIds: string[]) {
    const deferred = new Map(
      agentIds.map((id) => {
        let resolve!: (value: { archivedAt: string }) => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<{ archivedAt: string }>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return [id, { promise, resolve, reject }] as const;
      }),
    );

    const archiveAgentMock = vi.fn((agentId: string) => {
      const entry = deferred.get(agentId);
      if (!entry) throw new Error(`Unexpected agentId: ${agentId}`);
      return entry.promise;
    });

    useSessionStore.getState().updateSessionClient("server-a", {
      archiveAgent: archiveAgentMock,
    } as unknown as DaemonClient);
    useSessionStore
      .getState()
      .setAgents("server-a", new Map(agentIds.map((id) => [id, makeAgent({ id, title: id })])));

    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: agentIds.map((id) => ({ agent: { id } })),
      pageInfo: { hasMore: false },
    });
    queryClient.setQueryData(["allAgents", "server-a"], {
      entries: agentIds.map((id) => ({ agent: { id } })),
    });

    return { deferred };
  }

  it("rolls back only the failed agent on concurrent partial failure when captured index exceeds shrunk list length", async () => {
    const queryClient = new QueryClient();
    const agentIds = ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6"];
    const { deferred } = setupConcurrentArchiveHarness(queryClient, agentIds);

    queryClient.setQueryData(agentHistoryQueryKey("server-a"), {
      pages: [
        {
          agents: agentIds.map((id) => ({ id, archivedAt: null })),
        },
      ],
      pageParams: [null],
    });
    const otherServerArchivedAt = new Date("2026-03-15T00:00:00.000Z");
    queryClient.setQueryData(allAgentHistoryQueryKey(["server-a", "server-b"]), {
      pages: [
        {
          agents: [
            ...agentIds.map((id) => ({ id, serverId: "server-a", archivedAt: null })),
            { id: "agent-6", serverId: "server-b", archivedAt: otherServerArchivedAt },
          ],
        },
      ],
      pageParams: [null],
    });

    // Start agent-6 first so its onMutate captures index 5 before agent-1..agent-5 shrink the list to 0
    const startOrder = ["agent-6", "agent-1", "agent-2", "agent-3", "agent-4", "agent-5"];
    const promises = startOrder.map((agentId) =>
      archiveAgent(queryClient, { serverId: "server-a", agentId }, { invalidateQueries: false }),
    );

    // All 6 optimistically removed from list caches
    expect(queryClient.getQueryData(["sidebarAgentsList", "server-a"])).toEqual({
      entries: [],
      pageInfo: { hasMore: false },
    });
    expect(queryClient.getQueryData(["allAgents", "server-a"])).toEqual({
      entries: [],
    });

    // Resolve agent-1..agent-5, reject agent-6 (whose captured index 5 exceeds shrunk length 0)
    const settledAt = "2026-04-01T06:00:00.000Z";
    const succeededIds = agentIds.slice(0, 5);
    for (const id of succeededIds) {
      deferred.get(id)!.resolve({ archivedAt: settledAt });
    }
    deferred.get("agent-6")!.reject(new Error("agent-6 failed"));

    const results = await Promise.allSettled(promises);
    expect(results[0]?.status).toBe("rejected");
    expect(results.slice(1).every((r) => r.status === "fulfilled")).toBe(true);

    // Session store: agent-1..agent-5 stay archived, ONLY agent-6 restored to archivedAt: null
    const storedAgents = useSessionStore.getState().sessions["server-a"]!.agents;
    expect(succeededIds.map((id) => storedAgents.get(id)?.archivedAt?.toISOString())).toEqual(
      succeededIds.map(() => settledAt),
    );
    expect(storedAgents.get("agent-6")?.archivedAt).toBeNull();

    // Cached lists: ONLY agent-6 restored at clamped index 0, no sibling resurrection
    expect(queryClient.getQueryData(["sidebarAgentsList", "server-a"])).toEqual({
      entries: [{ agent: { id: "agent-6" } }],
      pageInfo: { hasMore: false },
    });
    expect(queryClient.getQueryData(["allAgents", "server-a"])).toEqual({
      entries: [{ agent: { id: "agent-6" } }],
    });

    // agentHistory: agent-1..agent-5 remain archived, ONLY agent-6 restored to null
    const serverHistoryAgents = queryClient.getQueryData<{
      pages: Array<{ agents: Array<{ id: string; archivedAt: Date | null }> }>;
    }>(agentHistoryQueryKey("server-a"))!.pages[0]!.agents;
    for (const id of succeededIds) {
      expect(serverHistoryAgents.find((a) => a.id === id)?.archivedAt).toBeInstanceOf(Date);
    }
    expect(serverHistoryAgents.find((a) => a.id === "agent-6")?.archivedAt).toBeNull();

    // allAgentHistory: agent-6 on server-a restored to null, server-b's agent-6 untouched
    const allHistoryAgents = queryClient.getQueryData<{
      pages: Array<{
        agents: Array<{ id: string; serverId?: string | null; archivedAt: Date | null }>;
      }>;
    }>(allAgentHistoryQueryKey(["server-a", "server-b"]))!.pages[0]!.agents;
    for (const id of succeededIds) {
      expect(
        allHistoryAgents.find((a) => a.id === id && a.serverId === "server-a")?.archivedAt,
      ).toBeInstanceOf(Date);
    }
    expect(
      allHistoryAgents.find((a) => a.id === "agent-6" && a.serverId === "server-a")?.archivedAt,
    ).toBeNull();
    expect(
      allHistoryAgents.find((a) => a.id === "agent-6" && a.serverId === "server-b")?.archivedAt,
    ).toEqual(otherServerArchivedAt);
  });

  it("clamps mid-list restoration index and skips restoration when agent is already present in list on error", async () => {
    const queryClient = new QueryClient();
    const agentIds = ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6"];
    const { deferred } = setupConcurrentArchiveHarness(queryClient, agentIds);
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: agentIds.map((id) => ({ agent: { id } })),
    });

    // Start in reverse order so each captures its original index (agent-6: 5, agent-5: 4, agent-4: 3, agent-2: 1)
    // Leaving agent-1 and agent-3 in the list
    const targets = ["agent-6", "agent-5", "agent-4", "agent-2"];
    const promises = targets.map((agentId) =>
      archiveAgent(queryClient, { serverId: "server-a", agentId }, { invalidateQueries: false }),
    );

    // Simulate a background refetch re-adding agent-5 before its mutation rejects
    queryClient.setQueryData(["sidebarAgentsList", "server-a"], {
      entries: [
        { agent: { id: "agent-1" } },
        { agent: { id: "agent-3" } },
        { agent: { id: "agent-5", refreshed: true } },
      ],
    });

    // Wait for all mutationFn calls to subscribe to their deferred promises
    await Promise.resolve();

    // agent-4 succeeds; reject agent-2 (captured index 1 -> mid-list), then agent-5 (already present -> no-op in sidebar,
    // captured index 4 clamped to 3 in allAgents), then agent-6 (captured index 5 -> clamped to end)
    deferred.get("agent-4")?.resolve({ archivedAt: "2026-04-01T06:00:00.000Z" });
    deferred.get("agent-2")?.reject(new Error("agent-2 failed"));
    await promises[3]?.catch(() => undefined);
    deferred.get("agent-5")?.reject(new Error("agent-5 failed"));
    await promises[1]?.catch(() => undefined);
    deferred.get("agent-6")?.reject(new Error("agent-6 failed"));

    const results = await Promise.allSettled(promises);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled", "rejected"]);

    // sidebarAgentsList: agent-2 restored mid-list at index 1, agent-5 preserved without duplication,
    // agent-6 restored at clamped end index, agent-4 stays removed
    expect(queryClient.getQueryData(["sidebarAgentsList", "server-a"])).toEqual({
      entries: [
        { agent: { id: "agent-1" } },
        { agent: { id: "agent-2" } },
        { agent: { id: "agent-3" } },
        { agent: { id: "agent-5", refreshed: true } },
        { agent: { id: "agent-6" } },
      ],
    });

    // allAgents: agent-2 at index 1, agent-5 and agent-6 clamped at end, agent-4 stays removed
    expect(queryClient.getQueryData(["allAgents", "server-a"])).toEqual({
      entries: [
        { agent: { id: "agent-1" } },
        { agent: { id: "agent-2" } },
        { agent: { id: "agent-3" } },
        { agent: { id: "agent-5" } },
        { agent: { id: "agent-6" } },
      ],
    });

    // Direct helper no-op checks
    expect(
      restoreAgentInListPayload(undefined, "agent-1", {
        index: 0,
        entry: { agent: { id: "agent-1" } },
      }),
    ).toBeUndefined();
    expect(
      restoreAgentArchivedAtInHistoryPayload(undefined, {
        serverId: "server-a",
        agentId: "agent-1",
        prevArchivedAt: null,
      }),
    ).toBeUndefined();
  });
});
