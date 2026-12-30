import type { ActivityFinishSubscription, AgentActivityNode } from "./graph.js";

export interface AttentionGateDeps {
  getNode(agentId: string): AgentActivityNode | undefined;
  isArchived(agentId: string): boolean;
  listFinishSubscriptions(): readonly ActivityFinishSubscription[];
  isFinishSubscriptionsRecovering(): boolean;
  hasRunningProviderSubagents(agentId: string): boolean;
  hasPendingWakeup(agentId: string): boolean;
  hasPluginWakingWork(agentId: string): boolean;
  hasInFlightRun(agentId: string): boolean;
  hasPendingMessages(agentId: string): boolean;
  isMessagesHeld(agentId: string): boolean;
  raiseDeferredFinishAttention(agentId: string): void;
  localServerId?: string;
}

export interface AttentionGate {
  /** Live evaluation of whether any attached work is expected to wake this agent. */
  hasWakingWork(agentId: string): boolean;
  /**
   * Called synchronously when an agent transitions `running -> idle`, before the
   * `requiresAttention` early-return branch in `AgentManager.checkAndSetAttention`.
   * Returns true to suppress premature `finished` attention and remember a deferred finish.
   */
  shouldSuppressFinishAttention(agentId: string): boolean;
  /**
   * Called synchronously when a delegated agent raises a `permission` attention event.
   * Returns true when the user should be notified directly (cross-workspace child,
   * unmonitored child, or every monitoring caller is archived, missing, or in error).
   */
  shouldBroadcastDelegatedPermission(agentId: string): boolean;
  /** Clears any pending deferred finish (turn start, Stop, explicit clear, archive, remove). */
  clearDeferredFinish(agentId: string): void;
  /** True when the agent currently has a suppressed finish waiting to drain. */
  hasDeferredFinish(agentId: string): boolean;
  /** True when any agent currently has a suppressed finish waiting to drain. */
  hasAnyDeferredFinish(): boolean;
  /**
   * Drains deferred finishes whose waking work has settled without starting a run,
   * queueing a follow-up message, or entering a Stop-held queue.
   */
  drainDeferredFinishes(): void;
  /** Drops all in-memory deferred finish state (called on coordinator shutdown). */
  clearAll(): void;
}

export function createAttentionGate(deps: AttentionGateDeps): AttentionGate {
  const deferredFinishAgents = new Set<string>();

  function hasWakingWork(agentId: string): boolean {
    if (deps.isFinishSubscriptionsRecovering()) {
      return true;
    }

    for (const sub of deps.listFinishSubscriptions()) {
      if (sub.callerAgentId === agentId && sub.dispatched !== true) {
        return true;
      }
    }

    if (deps.hasRunningProviderSubagents(agentId)) {
      return true;
    }

    if (deps.hasPendingWakeup(agentId)) {
      return true;
    }

    if (deps.hasPluginWakingWork(agentId)) {
      return true;
    }

    if (deps.hasPendingMessages(agentId)) {
      return true;
    }

    return false;
  }

  function shouldSuppressFinishAttention(agentId: string): boolean {
    if (deps.isArchived(agentId)) {
      deferredFinishAgents.delete(agentId);
      return false;
    }

    if (!hasWakingWork(agentId)) {
      return false;
    }

    deferredFinishAgents.add(agentId);
    return true;
  }

  function shouldBroadcastDelegatedPermission(agentId: string): boolean {
    if (deps.isArchived(agentId)) {
      return false;
    }

    const child = deps.getNode(agentId);
    if (child?.parentAgentId) {
      const parent = deps.getNode(child.parentAgentId);
      if (parent && child.workspaceId !== parent.workspaceId) {
        return true;
      }
    }

    const activeWatchers = deps.listFinishSubscriptions().filter(
      (sub) =>
        sub.dispatched !== true &&
        !sub.pending &&
        sub.childAgentId === agentId &&
        (sub.serverId === undefined || sub.serverId === deps.localServerId),
    );
    if (activeWatchers.length === 0) {
      return true;
    }

    const hasHealthyWatcher = activeWatchers.some((sub) => {
      if (deps.isArchived(sub.callerAgentId)) {
        return false;
      }
      const caller = deps.getNode(sub.callerAgentId);
      if (!caller) {
        return false;
      }
      return caller.status !== "error";
    });

    return !hasHealthyWatcher;
  }

  function clearDeferredFinish(agentId: string): void {
    deferredFinishAgents.delete(agentId);
  }

  function hasDeferredFinish(agentId: string): boolean {
    return deferredFinishAgents.has(agentId);
  }

  function hasAnyDeferredFinish(): boolean {
    return deferredFinishAgents.size > 0;
  }

  function drainDeferredFinishes(): void {
    if (deferredFinishAgents.size === 0) {
      return;
    }

    for (const agentId of Array.from(deferredFinishAgents)) {
      if (deps.isArchived(agentId)) {
        deferredFinishAgents.delete(agentId);
        continue;
      }
      if (hasWakingWork(agentId)) {
        continue;
      }
      if (
        deps.hasInFlightRun(agentId) ||
        deps.hasPendingMessages(agentId) ||
        deps.isMessagesHeld(agentId)
      ) {
        continue;
      }
      const node = deps.getNode(agentId);
      if (node && (node.status === "running" || node.status === "error")) {
        deferredFinishAgents.delete(agentId);
        continue;
      }

      deferredFinishAgents.delete(agentId);
      deps.raiseDeferredFinishAttention(agentId);
    }
  }

  function clearAll(): void {
    deferredFinishAgents.clear();
  }

  return {
    hasWakingWork,
    shouldSuppressFinishAttention,
    shouldBroadcastDelegatedPermission,
    clearDeferredFinish,
    hasDeferredFinish,
    hasAnyDeferredFinish,
    drainDeferredFinishes,
    clearAll,
  };
}
