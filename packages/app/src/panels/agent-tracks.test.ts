import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import { createStopAgentActivityController, selectStoppableActivityCount } from "@/agent-activity";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import { useSessionStore, type Agent, type SessionState } from "@/stores/session-store";

function makeActivity(stoppableCount: number): AgentActivitySummary {
  return {
    delegated: {
      running: stoppableCount,
      needsInput: 0,
      waitingCallbacks: stoppableCount,
    },
    plugins: {
      running: 0,
      needsInput: 0,
    },
    stoppableCount,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = new Date("2026-12-27T00:00:00.000Z");
  return {
    serverId: "srv-1",
    id: "agent-parent",
    provider: "claude",
    status: "idle",
    turn: TURN_LIVENESS_IDLE,
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    lastActivityAt: now,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Parent agent",
    cwd: "/tmp/ws",
    workspaceId: "ws-1",
    model: null,
    parentAgentId: null,
    labels: {},
    ...overrides,
  };
}

function readStoppableCount(serverId: string, agentId: string): number {
  return selectStoppableActivityCount(useSessionStore.getState().sessions, serverId, agentId);
}

function setTestSession(serverId: string, partial: Partial<SessionState>) {
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [serverId]: {
        agents: new Map(),
        agentDetails: new Map(),
        serverInfo: {
          serverId,
          hostname: "localhost",
          version: "1.0.0",
          features: { agentActivityStop: true },
        },
        ...partial,
      } as unknown as SessionState,
    },
  }));
}

describe("AgentTracks scoped stop integration", () => {
  afterEach(() => {
    useSessionStore.setState({ sessions: {} });
  });

  it("reads agent from agents map or agentDetails fallback and gates on serverInfo.features.agentActivityStop", () => {
    const parent = makeAgent({
      id: "agent-parent",
      status: "idle",
      turn: TURN_LIVENESS_IDLE,
      activity: makeActivity(2),
    });

    setTestSession("srv-1", {
      agents: new Map(),
      agentDetails: new Map([["agent-parent", parent]]),
      serverInfo: {
        serverId: "srv-1",
        hostname: "localhost",
        version: "1.0.0",
        features: { agentActivityStop: true },
      },
    });
    expect(readStoppableCount("srv-1", "agent-parent")).toBe(2);

    // Feature disabled on older host -> hidden.
    setTestSession("srv-1", {
      agents: new Map([["agent-parent", parent]]),
      serverInfo: {
        serverId: "srv-1",
        hostname: "localhost",
        version: "1.0.0",
        features: { agentActivityStop: false },
      },
    });
    expect(readStoppableCount("srv-1", "agent-parent")).toBe(0);
  });

  it("hides automatically when stoppableCount reaches 0 or the parent starts its own turn", () => {
    const parent = makeAgent({
      id: "agent-parent",
      status: "idle",
      turn: TURN_LIVENESS_IDLE,
      activity: makeActivity(1),
    });

    setTestSession("srv-1", {
      agents: new Map([["agent-parent", parent]]),
    });
    expect(readStoppableCount("srv-1", "agent-parent")).toBe(1);

    // Parent starts own turn -> Composer Stop owns cancellation, track control hides.
    setTestSession("srv-1", {
      agents: new Map([
        [
          "agent-parent",
          {
            ...parent,
            turn: {
              phase: "open",
              turnId: "turn-1",
              startedAt: new Date(),
              cancellationRequestId: null,
            },
          },
        ],
      ]),
    });
    expect(readStoppableCount("srv-1", "agent-parent")).toBe(0);

    // Parent returns idle and stoppableCount clears -> stays hidden.
    setTestSession("srv-1", {
      agents: new Map([
        [
          "agent-parent",
          {
            ...parent,
            status: "idle",
            turn: TURN_LIVENESS_IDLE,
            activity: makeActivity(0),
          },
        ],
      ]),
    });
    expect(readStoppableCount("srv-1", "agent-parent")).toBe(0);
  });

  it("invokes session client.stopAgentActivity({ agentId, scope: 'all' }) and reports partial failures", async () => {
    const stopAgentActivity = vi
      .fn()
      .mockResolvedValueOnce({ agentId: "agent-parent", stoppedCount: 2, failedCount: 0 })
      .mockResolvedValueOnce({ agentId: "agent-parent", stoppedCount: 1, failedCount: 1 });
    const reportError = vi.fn();

    setTestSession("srv-1", {
      agents: new Map([
        [
          "agent-parent",
          makeAgent({
            id: "agent-parent",
            status: "idle",
            turn: TURN_LIVENESS_IDLE,
            activity: makeActivity(2),
          }),
        ],
      ]),
      client: { stopAgentActivity } as unknown as SessionState["client"],
    });

    const controller = createStopAgentActivityController("agent-parent", {
      getClient: () => useSessionStore.getState().sessions["srv-1"]?.client,
      reportError,
    });

    const ok = await controller.stop({ scope: "all" });
    expect(ok).toEqual({
      status: "stopped",
      agentId: "agent-parent",
      stoppedCount: 2,
      failedCount: 0,
    });
    expect(stopAgentActivity).toHaveBeenCalledWith({
      agentId: "agent-parent",
      scope: "all",
    });
    expect(reportError).not.toHaveBeenCalled();

    const partial = await controller.stop({ scope: "all" });
    expect(partial.status).toBe("partial_failure");
    expect(reportError).toHaveBeenCalledWith("Stopped 1, but 1 could not be stopped.");
    controller.dispose();
  });
});
