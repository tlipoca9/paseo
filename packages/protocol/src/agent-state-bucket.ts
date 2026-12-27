import { hasActivityNeedsInput, type AgentActivitySummary } from "./agent-activity.js";
import type { AgentLifecycleStatus } from "./agent-lifecycle.js";
import type { AgentBackgroundWorkSummary, WorkspaceStateBucket } from "./messages.js";

export type { WorkspaceStateBucket };
export type AgentAttentionReason = "finished" | "error" | "permission" | null | undefined;

export interface AgentStateBucketInput {
  status: AgentLifecycleStatus;
  pendingPermissionCount?: number;
  requiresAttention?: boolean;
  attentionReason?: AgentAttentionReason;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  activity?: AgentActivitySummary | null;
}

export function hasNeedsInput(input: {
  pendingPermissionCount?: number;
  attentionReason?: AgentAttentionReason;
  activity?: AgentActivitySummary | null;
}): boolean {
  return (
    (input.pendingPermissionCount ?? 0) > 0 ||
    input.attentionReason === "permission" ||
    hasActivityNeedsInput(input.activity)
  );
}

export function isAgentRunning(input: {
  status: AgentLifecycleStatus | null | undefined;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  activity?: AgentActivitySummary | null;
}): boolean {
  const { status, backgroundWork, activity } = input;
  return (
    status === "running" ||
    (backgroundWork?.runningCount ?? backgroundWork?.count ?? 0) > 0 ||
    (activity?.delegated.running ?? 0) > 0 ||
    (activity?.delegated.waitingCallbacks ?? 0) > 0 ||
    (activity?.plugins.running ?? 0) > 0
  );
}

export function isOwnTurnRunning(input: {
  status?: AgentLifecycleStatus | null;
  isTurnActive?: boolean | null;
}): boolean {
  return input.isTurnActive === true || input.status === "running";
}

const WORKSPACE_STATE_BUCKET_PRIORITY = {
  needs_input: 0,
  failed: 1,
  running: 2,
  attention: 3,
  done: 4,
} as const satisfies Record<WorkspaceStateBucket, number>;

// An error is a notification like a finish: once the user has seen it, the agent stops showing as
// failed even though its lifecycle stays "error" until the next turn starts.
function hasUnreadError(input: AgentStateBucketInput): boolean {
  return input.requiresAttention === true && input.attentionReason === "error";
}

export function deriveAgentStateBucket(input: AgentStateBucketInput): WorkspaceStateBucket {
  if (hasNeedsInput(input)) {
    return "needs_input";
  }
  if (hasUnreadError(input)) {
    return "failed";
  }
  if (isAgentRunning(input)) {
    return "running";
  }
  if (input.requiresAttention) {
    return "attention";
  }
  return "done";
}

export function getWorkspaceStateBucketPriority(bucket: WorkspaceStateBucket): number {
  return WORKSPACE_STATE_BUCKET_PRIORITY[bucket];
}

export function getAgentStatusPriority(input: AgentStateBucketInput): number {
  if (hasNeedsInput(input)) {
    return 0;
  }
  if (hasUnreadError(input)) {
    return 1;
  }
  if (isAgentRunning(input)) {
    return 2;
  }
  if (input.status === "initializing") {
    return 3;
  }
  return 4;
}
