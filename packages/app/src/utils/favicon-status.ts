import {
  deriveAgentStateBucket,
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { memoizeOnSessionMaps } from "./memoize-on-session-maps";

export type FaviconStatus = "none" | "running" | "attention";

interface FaviconAgentSession {
  agents: ReadonlyMap<string, Agent>;
  workspaces: ReadonlyMap<string, Pick<WorkspaceDescriptor, "background">>;
}

interface FaviconAgentSource {
  sessions: Record<string, FaviconAgentSession | undefined>;
}

/**
 * The favicon is the only always-mounted consumer of the whole agent directory, so derive its
 * three states here instead of building the aggregated agent list: the list allocates a
 * projection per agent, deep-compares it and sorts every agent on the host on each update.
 */
export interface FaviconStatusOptions {
  /** Count agents in background workspaces too, as the sidebar shows them while Show background is on. */
  showBackground?: boolean;
}

export function deriveFaviconStatus(
  state: FaviconAgentSource,
  options: FaviconStatusOptions = {},
): FaviconStatus {
  let highestPriority = getWorkspaceStateBucketPriority("done");
  let highestBucket: WorkspaceStateBucket = "done";
  for (const session of Object.values(state.sessions)) {
    if (!session) continue;
    for (const agent of session.agents.values()) {
      if (agent.background || agent.archivedAt) continue;
      if (!options.showBackground && isInBackgroundWorkspace(agent, session)) continue;
      const bucket = deriveAgentStateBucket({
        status: agent.status,
        backgroundWork: agent.backgroundWork,
        activity: agent.activity,
        pendingPermissionCount: agent.pendingPermissions.length,
        requiresAttention: agent.requiresAttention,
        attentionReason: agent.attentionReason,
      });
      const priority = getWorkspaceStateBucketPriority(bucket);
      if (priority < highestPriority) {
        highestPriority = priority;
        highestBucket = bucket;
        if (highestPriority === 0) {
          return "attention";
        }
      }
    }
  }
  switch (highestBucket) {
    case "needs_input":
    case "failed":
    case "attention":
      return "attention";
    case "running":
      return "running";
    case "done":
      return "none";
  }
}

function isInBackgroundWorkspace(agent: Agent, session: FaviconAgentSession): boolean {
  return agent.workspaceId ? session.workspaces.get(agent.workspaceId)?.background === true : false;
}

/** A session-store selector for the favicon status that rescans only when an agent or workspace map changes. */
export function createFaviconStatusSelector(
  options: FaviconStatusOptions = {},
): (state: FaviconAgentSource) => FaviconStatus {
  return memoizeOnSessionMaps<FaviconAgentSession, FaviconAgentSource, FaviconStatus>(
    (session) => [session.agents, session.workspaces],
    (state) => deriveFaviconStatus(state, options),
  );
}
