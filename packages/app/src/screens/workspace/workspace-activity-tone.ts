import { useMemo } from "react";
import type { PluginActivityTone } from "@getpaseo/plugin/client";
import {
  deriveWorkspaceServerPluginActivityTone,
  mergeWorkspaceActivityTone,
} from "@/agent-activity";
import { useWorkspacePluginActivity } from "@/plugins/activity-indicators";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

type WorkspaceServerPluginActivityAgent = Pick<
  Agent,
  "id" | "workspaceId" | "archivedAt" | "background" | "activity" | "backgroundWork"
>;

interface WorkspaceServerPluginActivitySession {
  agents: ReadonlyMap<string, WorkspaceServerPluginActivityAgent>;
  agentDetails?: ReadonlyMap<string, WorkspaceServerPluginActivityAgent>;
}

interface WorkspaceServerPluginActivityState {
  sessions: Record<string, WorkspaceServerPluginActivitySession | undefined>;
}

function* detailOnlyAgents(
  agents: ReadonlyMap<string, WorkspaceServerPluginActivityAgent> | undefined,
  agentDetails: ReadonlyMap<string, WorkspaceServerPluginActivityAgent>,
): Iterable<WorkspaceServerPluginActivityAgent> {
  for (const agent of agentDetails.values()) {
    if (agents?.has(agent.id)) continue;
    yield agent;
  }
}

/**
 * Memoized session-store selector aggregating server-published `agent.activity.plugins` across
 * all visible non-archived agents in `workspaceId` (with `session.agents` taking precedence over
 * `session.agentDetails`). Returns a primitive tone and rescans only when agent maps change.
 */
export function createWorkspaceServerPluginActivityToneSelector(input: {
  serverId: string;
  workspaceId: string | null | undefined;
}): (state: WorkspaceServerPluginActivityState) => "idle" | "running" | "attention" {
  const targetWorkspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  if (!input.serverId || !targetWorkspaceId) {
    return () => "idle";
  }

  let previousAgents: WorkspaceServerPluginActivitySession["agents"] | undefined;
  let previousAgentDetails: WorkspaceServerPluginActivitySession["agentDetails"] | undefined;
  let previousTone: "idle" | "running" | "attention" = "idle";
  let initialized = false;

  return (state) => {
    const session = state.sessions[input.serverId];
    const agents = session?.agents;
    const agentDetails = session?.agentDetails;
    if (initialized && agents === previousAgents && agentDetails === previousAgentDetails) {
      return previousTone;
    }

    previousAgents = agents;
    previousAgentDetails = agentDetails;
    initialized = true;

    if (!agents && !agentDetails) {
      previousTone = "idle";
      return previousTone;
    }

    const fromAgents = agents
      ? deriveWorkspaceServerPluginActivityTone(agents.values(), targetWorkspaceId)
      : "idle";
    if (fromAgents === "attention" || !agentDetails || agentDetails.size === 0) {
      previousTone = fromAgents;
      return previousTone;
    }

    const fromDetails = deriveWorkspaceServerPluginActivityTone(
      detailOnlyAgents(agents, agentDetails),
      targetWorkspaceId,
    );
    if (fromDetails === "attention") {
      previousTone = "attention";
    } else if (fromAgents === "running" || fromDetails === "running") {
      previousTone = "running";
    } else {
      previousTone = "idle";
    }
    return previousTone;
  };
}

export function selectDrawerBackgroundWorkCount(
  state: WorkspaceServerPluginActivityState,
  input: { serverId: string; drawerAgentId: string | null },
): number {
  if (!input.serverId || !input.drawerAgentId) return 0;
  const session = state.sessions[input.serverId];
  const agent =
    session?.agents.get(input.drawerAgentId) ?? session?.agentDetails?.get(input.drawerAgentId);
  return agent?.backgroundWork?.count ?? 0;
}

export function resolveWorkspaceActivityDrawerTone(input: {
  serverPluginActivityTone: "idle" | "running" | "attention";
  clientPluginActivityTone: PluginActivityTone;
  drawerBackgroundWorkCount: number;
}): PluginActivityTone {
  return mergeWorkspaceActivityTone(
    input.serverPluginActivityTone,
    input.clientPluginActivityTone,
    input.drawerBackgroundWorkCount > 0 ? "running" : "idle",
  );
}

/**
 * Resolves the workspace `>_` toggle tone by merging:
 * 1. Workspace-wide server plugin activity across all visible non-archived agents (tab-independent)
 * 2. Legacy client-only plugin activity indicators (`client.addActivityIndicator`)
 * 3. Active drawer agent's provider-local background work count
 */
export function useWorkspaceActivityDrawerTone(input: {
  serverId: string;
  workspaceId: string;
  drawerAgentId: string | null;
}): PluginActivityTone {
  const { serverId, workspaceId, drawerAgentId } = input;
  const selectServerPluginActivityTone = useMemo(
    () => createWorkspaceServerPluginActivityToneSelector({ serverId, workspaceId }),
    [serverId, workspaceId],
  );
  const serverPluginActivityTone = useSessionStore(selectServerPluginActivityTone);
  const drawerBackgroundWorkCount = useSessionStore((state) =>
    selectDrawerBackgroundWorkCount(state, { serverId, drawerAgentId }),
  );
  const workspacePluginActivity = useWorkspacePluginActivity(serverId, workspaceId, drawerAgentId);

  return resolveWorkspaceActivityDrawerTone({
    serverPluginActivityTone,
    clientPluginActivityTone: workspacePluginActivity.tone,
    drawerBackgroundWorkCount,
  });
}
