// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import type { SessionRecallHit } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandCenterWorkspaceResult } from "./results";
import {
  mergeSessionRecallWithWorkspaces,
  SESSION_RECALL_DEBOUNCE_MS,
  shouldSearchSessionRecall,
  useSessionRecallSearch,
  type HostSessionRecallHit,
} from "./session-recall";

const hostRuntime = vi.hoisted(() => ({
  clients: new Map<string, { searchSessionRecall: ReturnType<typeof vi.fn> }>(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getClient: (serverId: string) => hostRuntime.clients.get(serverId) ?? null,
  }),
}));

function makeWorkspace(
  id: string,
  options: { serverId?: string; title?: string; archived?: boolean } = {},
): CommandCenterWorkspaceResult {
  const serverId = options.serverId ?? "host-1";
  return {
    kind: "workspace",
    id: `workspace:${serverId}:${id}`,
    serverId,
    workspaceId: id,
    title: options.title ?? id,
    subtitle: "project · main",
    project: { viewKey: "project", name: "project", iconDataUri: null },
    changeRequestNumber: null,
    activityAt: new Date("2026-12-20T10:00:00.000Z"),
    agents: [],
    matchedAgent: null,
    archived: options.archived ?? false,
    background: false,
    run: vi.fn(),
    openAgent: vi.fn(),
  };
}

function makeHit(overrides: Partial<SessionRecallHit> = {}): SessionRecallHit {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    title: "Billing retry fix",
    workspaceName: "billing",
    projectName: "payments",
    matchSource: "timeline",
    snippet: "Fixed idempotency key for billing retry loop",
    matchSeq: 12,
    recap: "Resolved duplicate invoice charges during retries.",
    topics: [
      {
        seq: 1,
        title: "Investigate retry bug",
        source: "living",
        createdAt: "2026-12-20T09:00:00.000Z",
      },
    ],
    updatedAt: "2026-12-20T10:00:00.000Z",
    archived: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("shouldSearchSessionRecall", () => {
  it("requires at least 2 non-whitespace characters", () => {
    expect(shouldSearchSessionRecall("")).toBe(false);
    expect(shouldSearchSessionRecall("   ")).toBe(false);
    expect(shouldSearchSessionRecall("a")).toBe(false);
    expect(shouldSearchSessionRecall(" a ")).toBe(false);
    expect(shouldSearchSessionRecall("ab")).toBe(true);
    expect(shouldSearchSessionRecall("a b")).toBe(true);
    expect(shouldSearchSessionRecall("计费")).toBe(true);
  });
});

describe("mergeSessionRecallWithWorkspaces", () => {
  it("enriches already-ranked workspaces without duplicating workspace IDs", () => {
    const ws1 = makeWorkspace("ws-1", { title: "Billing workspace" });
    const ws2 = makeWorkspace("ws-2", { title: "Auth workspace" });
    const openRecallAgent = vi.fn();

    const recallHits: HostSessionRecallHit[] = [
      {
        serverId: "host-1",
        serverName: "Mac",
        hit: makeHit({ agentId: "agent-1", workspaceId: "ws-1", matchSeq: 12 }),
      },
      // Second hit for the same workspace should be deduplicated.
      {
        serverId: "host-1",
        serverName: "Mac",
        hit: makeHit({
          agentId: "agent-2",
          workspaceId: "ws-1",
          matchSeq: 20,
          snippet: "Older duplicate hit",
        }),
      },
      // Deep-recall hit for ws-2 (not in rankedWorkspaces, but present in allWorkspaces).
      {
        serverId: "host-1",
        serverName: "Mac",
        hit: makeHit({
          agentId: "agent-auth",
          workspaceId: "ws-2",
          title: "OAuth callback",
          matchSource: "om_reflection",
          snippet: "Discussed token rotation policy",
          matchSeq: 8,
        }),
      },
    ];

    const merged = mergeSessionRecallWithWorkspaces({
      rankedWorkspaces: [ws1],
      allWorkspaces: [ws1, ws2],
      recallHits,
      showHost: false,
      openRecallAgent,
    });

    expect(merged.enrichedWorkspaces).toHaveLength(1);
    expect(merged.enrichedWorkspaces[0].id).toBe("workspace:host-1:ws-1");
    expect(merged.enrichedWorkspaces[0].recall?.matchSeq).toBe(12);
    expect(merged.enrichedWorkspaces[0].recall?.snippet).toBe(
      "Fixed idempotency key for billing retry loop",
    );

    // ws-1 must NOT appear again in deepRecallRows; ws-2 appears once using its workspace metadata.
    expect(merged.deepRecallRows).toHaveLength(1);
    expect(merged.deepRecallRows[0].id).toBe("workspace:host-1:ws-2");
    expect(merged.deepRecallRows[0].title).toBe("Auth workspace");
    expect(merged.deepRecallRows[0].recall?.matchSource).toBe("om_reflection");

    // Running an enriched row with matchSeq invokes openRecallAgent with jump metadata.
    merged.enrichedWorkspaces[0].run();
    expect(openRecallAgent).toHaveBeenCalledWith({
      serverId: "host-1",
      agentId: "agent-1",
      workspaceId: "ws-1",
      archived: false,
      matchSeq: 12,
    });

    merged.deepRecallRows[0].run();
    expect(openRecallAgent).toHaveBeenCalledWith({
      serverId: "host-1",
      agentId: "agent-auth",
      workspaceId: "ws-2",
      archived: false,
      matchSeq: 8,
    });
  });

  it("synthesizes deep-recall rows for archived or standalone sessions not in local workspace rows", () => {
    const openRecallAgent = vi.fn();
    const merged = mergeSessionRecallWithWorkspaces({
      rankedWorkspaces: [],
      allWorkspaces: [],
      recallHits: [
        {
          serverId: "host-2",
          serverName: "Linux",
          hit: makeHit({
            agentId: "agent-orphan",
            workspaceId: null,
            title: "Standalone debug session",
            workspaceName: null,
            projectName: "infra",
            matchSeq: 3,
            archived: true,
          }),
        },
      ],
      showHost: true,
      openRecallAgent,
    });

    expect(merged.deepRecallRows).toHaveLength(1);
    expect(merged.deepRecallRows[0].id).toBe("recall:host-2:agent-orphan");
    expect(merged.deepRecallRows[0].title).toBe("Standalone debug session");
    expect(merged.deepRecallRows[0].subtitle).toBe("Linux · infra");
    expect(merged.deepRecallRows[0].archived).toBe(true);
    merged.deepRecallRows[0].run();
    expect(openRecallAgent).toHaveBeenCalledWith({
      serverId: "host-2",
      agentId: "agent-orphan",
      workspaceId: null,
      archived: true,
      matchSeq: 3,
    });
  });
});

describe("useSessionRecallSearch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hostRuntime.clients.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("debounces by 160ms, skips < 2 char queries, and drops stale out-of-order responses", async () => {
    const first = deferred<{ requestId: string; hits: SessionRecallHit[] }>();
    const second = deferred<{ requestId: string; hits: SessionRecallHit[] }>();
    const searchSessionRecall = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    hostRuntime.clients.set("host-1", { searchSessionRecall });

    const hosts = [{ serverId: "host-1", label: "Mac" }];
    const { result, rerender } = renderHook(
      ({ query }) => useSessionRecallSearch({ enabled: true, query, hosts }),
      { initialProps: { query: "b" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(SESSION_RECALL_DEBOUNCE_MS + 50);
    });
    expect(searchSessionRecall).not.toHaveBeenCalled();
    expect(result.current.hits).toEqual([]);

    // Query 1: "bi" -> fires after 160ms
    rerender({ query: "bi" });
    await act(async () => {
      vi.advanceTimersByTime(SESSION_RECALL_DEBOUNCE_MS - 10);
    });
    expect(searchSessionRecall).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(10);
    });
    expect(searchSessionRecall).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(true);

    // Query 2: "billing" -> fires after another 160ms
    rerender({ query: "billing" });
    await act(async () => {
      vi.advanceTimersByTime(SESSION_RECALL_DEBOUNCE_MS);
    });
    expect(searchSessionRecall).toHaveBeenCalledTimes(2);

    // Newer response resolves first
    await act(async () => {
      second.resolve({
        requestId: "req-2",
        hits: [makeHit({ agentId: "agent-new", workspaceId: "ws-new", title: "Billing v2" })],
      });
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.hits.map((entry) => entry.hit.agentId)).toEqual(["agent-new"]);

    // Older response resolves late -> must be ignored!
    await act(async () => {
      first.resolve({
        requestId: "req-1",
        hits: [makeHit({ agentId: "agent-old", workspaceId: "ws-old", title: "Stale" })],
      });
    });
    expect(result.current.hits.map((entry) => entry.hit.agentId)).toEqual(["agent-new"]);
  });
});
