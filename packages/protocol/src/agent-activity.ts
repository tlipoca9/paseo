import { z } from "zod";

export const AgentDelegatedActivitySchema = z.object({
  /** Deduplicated active delegated units (managed subtree, provider subagents, remote callbacks). */
  running: z.number().int().nonnegative(),
  /** Deduplicated local delegated agents currently blocked on pending permissions. */
  needsInput: z.number().int().nonnegative(),
  /** Active undelivered finishSubscriptions awaiting callbacks for this agent. */
  waitingCallbacks: z.number().int().nonnegative(),
});

export type AgentDelegatedActivity = z.infer<typeof AgentDelegatedActivitySchema>;

export const AgentPluginActivitySchema = z.object({
  /** Active server-registered plugin work items with state === "running" and countsAsRunning !== false. */
  running: z.number().int().nonnegative(),
  /** Active server-registered plugin work items with state === "needs_input". */
  needsInput: z.number().int().nonnegative(),
});

export type AgentPluginActivity = z.infer<typeof AgentPluginActivitySchema>;

export const AgentActivitySummarySchema = z.object({
  delegated: AgentDelegatedActivitySchema,
  plugins: AgentPluginActivitySchema,
  /**
   * Synchronously observable active items stoppable via `agent.activity.stop.request`:
   * running same-WS managed descendants + pending same-WS finishSubscriptions +
   * active plugin items with `hasStopHandler === true`.
   */
  stoppableCount: z.number().int().nonnegative(),
});

export type AgentActivitySummary = z.infer<typeof AgentActivitySummarySchema>;

export function hasActiveDelegatedWork(activity?: AgentActivitySummary | null): boolean {
  if (!activity) return false;
  return (
    activity.delegated.running > 0 ||
    activity.delegated.waitingCallbacks > 0 ||
    activity.delegated.needsInput > 0
  );
}

export function hasActivePluginWork(activity?: AgentActivitySummary | null): boolean {
  if (!activity) return false;
  return activity.plugins.running > 0 || activity.plugins.needsInput > 0;
}

export function hasActiveActivity(activity?: AgentActivitySummary | null): boolean {
  return hasActiveDelegatedWork(activity) || hasActivePluginWork(activity);
}

export function hasActivityNeedsInput(activity?: AgentActivitySummary | null): boolean {
  if (!activity) return false;
  return activity.delegated.needsInput > 0 || activity.plugins.needsInput > 0;
}

export function sameAgentActivitySummary(
  left: AgentActivitySummary | null | undefined,
  right: AgentActivitySummary | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return !left && !right;
  return (
    left.delegated.running === right.delegated.running &&
    left.delegated.needsInput === right.delegated.needsInput &&
    left.delegated.waitingCallbacks === right.delegated.waitingCallbacks &&
    left.plugins.running === right.plugins.running &&
    left.plugins.needsInput === right.plugins.needsInput &&
    left.stoppableCount === right.stoppableCount
  );
}
