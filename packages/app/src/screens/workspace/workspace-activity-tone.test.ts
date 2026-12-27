import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import { PluginActivityStore, resolveWorkspacePluginActivity } from "@/plugins/activity-indicators";
import type { InstalledPlugin } from "@/plugins/types";
import { useSessionStore, type Agent, type SessionState } from "@/stores/session-store";
import {
  createWorkspaceServerPluginActivityToneSelector,
  resolveWorkspaceActivityDrawerTone,
  selectDrawerBackgroundWorkCount,
} from "@/screens/workspace/workspace-activity-tone";

function makeActivity(overrides: Partial<AgentActivitySummary> = {}): AgentActivitySummary {
  return {
    delegated: {
      running: 0,
      needsInput: 0,
      waitingCallbacks: 0,
      ...overrides.delegated,
    },
    plugins: {
      running: 0,
      needsInput: 0,
      ...overrides.plugins,
    },
    stoppableCount: overrides.stoppableCount ?? 0,
  };
}

function makeAgent(overrides: Partial<Agent> & { id: string }): Agent {
  const now = new Date("2026-08-16T10:00:00.000Z");
  return {
    serverId: "host-1",
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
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
    title: overrides.id,
    cwd: "/repo/ws",
    workspaceId: "ws-1",
    model: null,
    requiresAttention: false,
    attentionReason: null,
    archivedAt: null,
    background: false,
    parentAgentId: null,
    labels: {},
    ...overrides,
  };
}

function fakePlugin(serverId: string, id: string): InstalledPlugin {
  return {
    id,
    serverId,
    i18n: {
      resolve: (value: unknown) => (typeof value === "string" ? value : "Resolved"),
      subscribe: () => () => {},
    },
  } as unknown as InstalledPlugin;
}

function seedSession(serverId: string, agents: Agent[], agentDetails: Agent[] = []): void {
  useSessionStore.getState().initializeSession(serverId, null);
  useSessionStore.setState((state) => {
    const existing = state.sessions[serverId] as SessionState;
    return {
      sessions: {
        ...state.sessions,
        [serverId]: {
          ...existing,
          agents: new Map(agents.map((a) => [a.id, a])),
          agentDetails: new Map(agentDetails.map((a) => [a.id, a])),
        },
      },
    };
  });
}

afterEach(() => {
  useSessionStore.getState().clearSession("host-1");
});

describe("createWorkspaceServerPluginActivityToneSelector", () => {
  it("aggregates across visible non-archived agents and respects agents-over-details precedence", () => {
    const selector = createWorkspaceServerPluginActivityToneSelector({
      serverId: "host-1",
      workspaceId: "ws-1",
    });

    const runningAgent = makeAgent({
      id: "agent-a",
      workspaceId: "ws-1",
      activity: makeActivity({ plugins: { running: 1, needsInput: 0 } }),
    });
    const archivedNeedsInput = makeAgent({
      id: "agent-archived",
      workspaceId: "ws-1",
      archivedAt: new Date("2026-08-16T11:00:00.000Z"),
      activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
    });
    const backgroundNeedsInput = makeAgent({
      id: "agent-bg",
      workspaceId: "ws-1",
      background: true,
      activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
    });
    const otherWorkspace = makeAgent({
      id: "agent-other-ws",
      workspaceId: "ws-2",
      activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
    });
    const detailOnlyNeedsInput = makeAgent({
      id: "agent-detail",
      workspaceId: "ws-1",
      activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
    });
    const staleDetail = makeAgent({
      id: "agent-a",
      workspaceId: "ws-1",
      activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
    });

    const agents = new Map([
      [runningAgent.id, runningAgent],
      [archivedNeedsInput.id, archivedNeedsInput],
      [backgroundNeedsInput.id, backgroundNeedsInput],
      [otherWorkspace.id, otherWorkspace],
    ]);

    // Stale agentDetails entry for agent-a must not override session.agents.
    expect(
      selector({
        sessions: {
          "host-1": {
            agents,
            agentDetails: new Map([[staleDetail.id, staleDetail]]),
          },
        },
      }),
    ).toBe("running");

    // Detail-only agent not in session.agents still contributes to workspace tone.
    expect(
      selector({
        sessions: {
          "host-1": {
            agents,
            agentDetails: new Map([
              [staleDetail.id, staleDetail],
              [detailOnlyNeedsInput.id, detailOnlyNeedsInput],
            ]),
          },
        },
      }),
    ).toBe("attention");
  });

  it("returns idle when serverId or workspaceId is blank", () => {
    const emptyServer = createWorkspaceServerPluginActivityToneSelector({
      serverId: "",
      workspaceId: "ws-1",
    });
    const emptyWorkspace = createWorkspaceServerPluginActivityToneSelector({
      serverId: "host-1",
      workspaceId: "   ",
    });
    const agents = new Map([
      [
        "agent-a",
        makeAgent({
          id: "agent-a",
          workspaceId: "",
          activity: makeActivity({ plugins: { running: 1, needsInput: 0 } }),
        }),
      ],
    ]);

    expect(emptyServer({ sessions: { "": { agents } } })).toBe("idle");
    expect(emptyWorkspace({ sessions: { "host-1": { agents } } })).toBe("idle");
  });

  it("memoizes across unrelated session updates when agent map references stay unchanged", () => {
    const selector = createWorkspaceServerPluginActivityToneSelector({
      serverId: "host-1",
      workspaceId: "ws-1",
    });

    const agents = new Map([
      [
        "agent-a",
        makeAgent({
          id: "agent-a",
          workspaceId: "ws-1",
          activity: makeActivity({ plugins: { running: 1, needsInput: 0 } }),
        }),
      ],
    ]);
    const agentDetails = new Map<string, Agent>();
    const valuesSpy = vi.spyOn(agents, "values");

    expect(selector({ sessions: { "host-1": { agents, agentDetails } } })).toBe("running");
    expect(valuesSpy).toHaveBeenCalledTimes(1);

    // New session wrapper object (e.g. streaming timeline tick) with identical map references.
    expect(selector({ sessions: { "host-1": { agents, agentDetails } } })).toBe("running");
    expect(valuesSpy).toHaveBeenCalledTimes(1);
  });
});

describe("workspace activity drawer tone across tab switches", () => {
  it("preserves workspace >_ running and attention tones when switching between tabs in the same workspace", () => {
    const agentA = makeAgent({
      id: "agent-a",
      workspaceId: "ws-1",
      activity: makeActivity({ plugins: { running: 1, needsInput: 0 } }),
    });
    const agentB = makeAgent({
      id: "agent-b",
      workspaceId: "ws-1",
      activity: undefined,
    });
    seedSession("host-1", [agentA, agentB]);

    const clientStore = new PluginActivityStore();
    const selectServerTone = createWorkspaceServerPluginActivityToneSelector({
      serverId: "host-1",
      workspaceId: "ws-1",
    });

    const readToneForTab = (drawerAgentId: string | null) => {
      const state = useSessionStore.getState();
      return resolveWorkspaceActivityDrawerTone({
        serverPluginActivityTone: selectServerTone(state),
        clientPluginActivityTone: resolveWorkspacePluginActivity(
          clientStore.getSnapshot(),
          "host-1",
          "ws-1",
          drawerAgentId,
        ).tone,
        drawerBackgroundWorkCount: selectDrawerBackgroundWorkCount(state, {
          serverId: "host-1",
          drawerAgentId,
        }),
      });
    };

    // Active tab = Agent A (owns server plugin task)
    expect(readToneForTab("agent-a")).toBe("running");
    // Switch to Agent B (idle tab in same workspace): >_ indicator must stay visible
    expect(readToneForTab("agent-b")).toBe("running");
    // Switch to non-agent tab (e.g. Terminal / Diff where drawerAgentId is null): still visible
    expect(readToneForTab(null)).toBe("running");

    // Mutating an agent in another workspace leaves the selector tone unchanged (no re-render)
    let toneTransitions = 0;
    let lastTone = selectServerTone(useSessionStore.getState());
    const unsubscribe = useSessionStore.subscribe((state) => {
      const nextTone = selectServerTone(state);
      if (nextTone !== lastTone) {
        lastTone = nextTone;
        toneTransitions += 1;
      }
    });

    try {
      useSessionStore.setState((state) => {
        const session = state.sessions["host-1"]!;
        const nextAgents = new Map(session.agents);
        nextAgents.set(
          "agent-other-ws",
          makeAgent({
            id: "agent-other-ws",
            workspaceId: "ws-2",
            activity: makeActivity({ plugins: { running: 0, needsInput: 2 } }),
          }),
        );
        return {
          sessions: {
            ...state.sessions,
            "host-1": { ...session, agents: nextAgents },
          },
        };
      });
      expect(toneTransitions).toBe(0);
      expect(readToneForTab("agent-b")).toBe("running");

      // Elevate Agent A to server plugin needsInput while user is viewing Agent B or Terminal tab
      useSessionStore.setState((state) => {
        const session = state.sessions["host-1"]!;
        const nextAgents = new Map(session.agents);
        nextAgents.set(
          "agent-a",
          makeAgent({
            id: "agent-a",
            workspaceId: "ws-1",
            activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
          }),
        );
        return {
          sessions: {
            ...state.sessions,
            "host-1": { ...session, agents: nextAgents },
          },
        };
      });
      expect(toneTransitions).toBe(1);
      expect(readToneForTab("agent-b")).toBe("attention");
      expect(readToneForTab(null)).toBe("attention");
      expect(readToneForTab("agent-a")).toBe("attention");
    } finally {
      unsubscribe();
    }
  });

  it("merges server plugin tone, legacy client plugin indicators, and drawerBackgroundWorkCount by urgency", () => {
    const agentA = makeAgent({
      id: "agent-a",
      workspaceId: "ws-1",
      backgroundWork: { count: 1 },
    });
    const agentB = makeAgent({
      id: "agent-b",
      workspaceId: "ws-1",
    });
    seedSession("host-1", [agentA, agentB]);

    const clientStore = new PluginActivityStore();
    const bgPlugin = fakePlugin("host-1", "paseo-bg-shell");
    const selectServerTone = createWorkspaceServerPluginActivityToneSelector({
      serverId: "host-1",
      workspaceId: "ws-1",
    });

    const readToneForTab = (drawerAgentId: string | null) => {
      const state = useSessionStore.getState();
      return resolveWorkspaceActivityDrawerTone({
        serverPluginActivityTone: selectServerTone(state),
        clientPluginActivityTone: resolveWorkspacePluginActivity(
          clientStore.getSnapshot(),
          "host-1",
          "ws-1",
          drawerAgentId,
        ).tone,
        drawerBackgroundWorkCount: selectDrawerBackgroundWorkCount(state, {
          serverId: "host-1",
          drawerAgentId,
        }),
      });
    };

    // drawerBackgroundWorkCount > 0 lights running on agent-a, idle on agent-b
    expect(readToneForTab("agent-a")).toBe("running");
    expect(readToneForTab("agent-b")).toBe("idle");

    // Legacy client danger indicator outranks server attention and running
    const dangerReg = clientStore.add(bgPlugin, {
      id: "recent-fail",
      workspaceId: "ws-1",
      tone: "danger",
      label: "Task failed",
    });
    useSessionStore.setState((state) => {
      const session = state.sessions["host-1"]!;
      const nextAgents = new Map(session.agents);
      nextAgents.set(
        "agent-a",
        makeAgent({
          id: "agent-a",
          workspaceId: "ws-1",
          backgroundWork: { count: 1 },
          activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
        }),
      );
      return {
        sessions: {
          ...state.sessions,
          "host-1": { ...session, agents: nextAgents },
        },
      };
    });
    expect(readToneForTab("agent-a")).toBe("danger");
    expect(readToneForTab("agent-b")).toBe("danger");

    // Removing legacy danger falls back to server attention across both tabs
    dangerReg.remove();
    expect(readToneForTab("agent-a")).toBe("attention");
    expect(readToneForTab("agent-b")).toBe("attention");

    // Agent-scoped legacy client running does not downgrade server attention, and clearing
    // server activity + backgroundWork returns cleanly to idle
    useSessionStore.setState((state) => {
      const session = state.sessions["host-1"]!;
      const nextAgents = new Map(session.agents);
      nextAgents.set(
        "agent-a",
        makeAgent({
          id: "agent-a",
          workspaceId: "ws-1",
          backgroundWork: undefined,
          activity: undefined,
        }),
      );
      return {
        sessions: {
          ...state.sessions,
          "host-1": { ...session, agents: nextAgents },
        },
      };
    });
    expect(readToneForTab("agent-a")).toBe("idle");
    expect(readToneForTab("agent-b")).toBe("idle");
  });
});
