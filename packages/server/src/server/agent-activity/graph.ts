import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";

export interface AgentActivityNode {
  readonly id: string;
  readonly workspaceId: string | undefined;
  readonly parentAgentId: string | undefined;
  readonly background: boolean;
  readonly status: AgentLifecycleStatus;
  readonly pendingPermissionCount: number;
  readonly hasRunningBackgroundWork: boolean;
}

export interface ActivityFinishSubscription {
  readonly id: string;
  readonly callerAgentId: string;
  readonly childAgentId: string;
  readonly serverId?: string;
  readonly pending: boolean;
  readonly followingSince?: string;
  readonly dispatched?: boolean;
}

export interface PluginActivityEntrySnapshot {
  readonly pluginId: string;
  readonly id: string;
  readonly agentId: string;
  readonly state: "running" | "needs_input";
  readonly wakesAgent?: boolean;
  readonly countsAsRunning?: boolean;
  readonly hasStopHandler?: boolean;
}

export interface ActivityGraphInput {
  readonly nodes: ReadonlyMap<string, AgentActivityNode>;
  readonly runningProviderSubagents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly finishSubscriptions: readonly ActivityFinishSubscription[];
  readonly pluginEntriesByAgent?: ReadonlyMap<string, readonly PluginActivityEntrySnapshot[]>;
  readonly localServerId?: string;
}

type DelegatedTargetState = "running" | "needs_input";

interface PluginActivityFlags {
  readonly hasNeedsInput: boolean;
  readonly hasRunning: boolean;
}

export function sameAgentActivityNode(
  left: AgentActivityNode | undefined,
  right: AgentActivityNode | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.id === right.id &&
    left.workspaceId === right.workspaceId &&
    left.parentAgentId === right.parentAgentId &&
    left.background === right.background &&
    left.status === right.status &&
    left.pendingPermissionCount === right.pendingPermissionCount &&
    left.hasRunningBackgroundWork === right.hasRunningBackgroundWork
  );
}

function buildSameWorkspaceChildrenIndex(
  nodes: ReadonlyMap<string, AgentActivityNode>,
): Map<string, AgentActivityNode[]> {
  const childrenByParent = new Map<string, AgentActivityNode[]>();
  for (const node of nodes.values()) {
    if (node.background || node.parentAgentId === undefined || node.workspaceId === undefined) {
      continue;
    }
    const parent = nodes.get(node.parentAgentId);
    if (!parent || parent.workspaceId !== node.workspaceId) {
      continue;
    }
    let children = childrenByParent.get(parent.id);
    if (!children) {
      children = [];
      childrenByParent.set(parent.id, children);
    }
    children.push(node);
  }
  return childrenByParent;
}

function collectSameWorkspaceDescendantsWithIndex(
  agentId: string,
  nodes: ReadonlyMap<string, AgentActivityNode>,
  childrenByParent: ReadonlyMap<string, readonly AgentActivityNode[]>,
): Set<string> {
  const descendants = new Set<string>();
  const root = nodes.get(agentId);
  if (!root || root.workspaceId === undefined) {
    return descendants;
  }

  const visited = new Set<string>([agentId]);
  const queue: string[] = [agentId];
  for (let index = 0; index < queue.length; index += 1) {
    const currentId = queue[index]!;
    const children = childrenByParent.get(currentId);
    if (!children) {
      continue;
    }
    for (const child of children) {
      if (child.background || child.workspaceId !== root.workspaceId || visited.has(child.id)) {
        continue;
      }
      visited.add(child.id);
      descendants.add(child.id);
      queue.push(child.id);
    }
  }
  return descendants;
}

export function collectSameWorkspaceDescendantIds(
  agentId: string,
  nodes: ReadonlyMap<string, AgentActivityNode>,
): Set<string> {
  const root = nodes.get(agentId);
  if (!root || root.workspaceId === undefined) {
    return new Set<string>();
  }
  const childrenByParent = buildSameWorkspaceChildrenIndex(nodes);
  return collectSameWorkspaceDescendantsWithIndex(agentId, nodes, childrenByParent);
}

function mergeDelegatedTarget(
  targets: Map<string, DelegatedTargetState>,
  key: string,
  state: DelegatedTargetState,
): void {
  const existing = targets.get(key);
  if (existing === "needs_input") {
    return;
  }
  if (existing === undefined || state === "needs_input") {
    targets.set(key, state);
  }
}

function getPluginFlags(
  agentId: string,
  pluginEntriesByAgent?: ReadonlyMap<string, readonly PluginActivityEntrySnapshot[]>,
): PluginActivityFlags {
  const entries = pluginEntriesByAgent?.get(agentId);
  if (!entries || entries.length === 0) {
    return { hasNeedsInput: false, hasRunning: false };
  }
  let hasNeedsInput = false;
  let hasRunning = false;
  for (const entry of entries) {
    if (entry.state === "needs_input") {
      hasNeedsInput = true;
    } else if (entry.state === "running" && entry.countsAsRunning !== false) {
      hasRunning = true;
    }
    if (hasNeedsInput && hasRunning) {
      break;
    }
  }
  return { hasNeedsInput, hasRunning };
}

function classifyManagedDescendant(
  node: AgentActivityNode,
  pluginFlags: PluginActivityFlags,
): DelegatedTargetState | undefined {
  if (node.pendingPermissionCount > 0 || pluginFlags.hasNeedsInput) {
    return "needs_input";
  }
  if (node.status === "running" || node.hasRunningBackgroundWork || pluginFlags.hasRunning) {
    return "running";
  }
  return undefined;
}

function classifyLocalSubscriptionTarget(
  target: AgentActivityNode,
  pluginFlags: PluginActivityFlags,
  hasLiveProviderSubagents: boolean,
  pending: boolean,
  followingSince: string | undefined,
): DelegatedTargetState | undefined {
  if (target.pendingPermissionCount > 0 || pluginFlags.hasNeedsInput) {
    return "needs_input";
  }
  if (
    target.status === "running" ||
    target.hasRunningBackgroundWork ||
    pluginFlags.hasRunning ||
    hasLiveProviderSubagents ||
    pending ||
    Boolean(followingSince)
  ) {
    return "running";
  }
  return undefined;
}

export function computeAllSummaries(
  input: ActivityGraphInput,
): Map<string, AgentActivitySummary> {
  const summaries = new Map<string, AgentActivitySummary>();
  if (input.nodes.size === 0) {
    return summaries;
  }

  const childrenByParent = buildSameWorkspaceChildrenIndex(input.nodes);

  const activeSubsByCaller = new Map<string, ActivityFinishSubscription[]>();
  for (const sub of input.finishSubscriptions) {
    if (sub.dispatched === true) {
      continue;
    }
    let list = activeSubsByCaller.get(sub.callerAgentId);
    if (!list) {
      list = [];
      activeSubsByCaller.set(sub.callerAgentId, list);
    }
    list.push(sub);
  }

  const pluginFlagsCache = new Map<string, PluginActivityFlags>();
  const resolvePluginFlags = (agentId: string): PluginActivityFlags => {
    let flags = pluginFlagsCache.get(agentId);
    if (!flags) {
      flags = getPluginFlags(agentId, input.pluginEntriesByAgent);
      pluginFlagsCache.set(agentId, flags);
    }
    return flags;
  };

  for (const agent of input.nodes.values()) {
    if (agent.background) {
      continue;
    }

    const delegatedTargets = new Map<string, DelegatedTargetState>();
    const stoppableSameWsDescendantIds = new Set<string>();
    const sameWsDescendantIds = collectSameWorkspaceDescendantsWithIndex(
      agent.id,
      input.nodes,
      childrenByParent,
    );

    const recordProviderSubagents = (ownerId: string): void => {
      const subagentIds = input.runningProviderSubagents.get(ownerId);
      if (!subagentIds) {
        return;
      }
      for (const subId of subagentIds) {
        mergeDelegatedTarget(delegatedTargets, `provider:${ownerId}:${subId}`, "running");
      }
    };

    recordProviderSubagents(agent.id);

    for (const descendantId of sameWsDescendantIds) {
      const descendant = input.nodes.get(descendantId);
      if (!descendant) {
        continue;
      }
      const state = classifyManagedDescendant(descendant, resolvePluginFlags(descendant.id));
      if (state !== undefined) {
        mergeDelegatedTarget(delegatedTargets, `managed:local:${descendant.id}`, state);
      }
      if (descendant.status === "running") {
        stoppableSameWsDescendantIds.add(descendant.id);
      }
      recordProviderSubagents(descendant.id);
    }

    let waitingCallbacks = 0;
    const processSubscriptionsForCaller = (callerId: string): void => {
      const subs = activeSubsByCaller.get(callerId);
      if (!subs) {
        return;
      }
      const isDirectCaller = callerId === agent.id;
      for (const sub of subs) {
        if (isDirectCaller) {
          waitingCallbacks += 1;
        }
        const isRemote = sub.serverId !== undefined && sub.serverId !== input.localServerId;
        if (isRemote) {
          mergeDelegatedTarget(
            delegatedTargets,
            `managed:${sub.serverId}:${sub.childAgentId}`,
            "running",
          );
          continue;
        }

        const target = input.nodes.get(sub.childAgentId);
        if (!target || target.id === agent.id) {
          continue;
        }
        const isSameWsDescendant = sameWsDescendantIds.has(target.id);
        const providerSubagents = input.runningProviderSubagents.get(target.id);
        // Same-WS descendants already record each live provider subagent individually above;
        // only fall back to provider-subagent presence for targets outside the same-WS subtree.
        const hasUnrecordedProviderSubagents =
          !isSameWsDescendant && Boolean(providerSubagents && providerSubagents.size > 0);
        const state = classifyLocalSubscriptionTarget(
          target,
          resolvePluginFlags(target.id),
          hasUnrecordedProviderSubagents,
          sub.pending,
          sub.followingSince,
        );
        if (state !== undefined) {
          mergeDelegatedTarget(delegatedTargets, `managed:local:${target.id}`, state);
        }
        if (sub.pending && isSameWsDescendant) {
          stoppableSameWsDescendantIds.add(target.id);
        }
      }
    };

    processSubscriptionsForCaller(agent.id);
    for (const descendantId of sameWsDescendantIds) {
      processSubscriptionsForCaller(descendantId);
    }

    let delegatedRunning = 0;
    let delegatedNeedsInput = 0;
    for (const state of delegatedTargets.values()) {
      if (state === "needs_input") {
        delegatedNeedsInput += 1;
      } else {
        delegatedRunning += 1;
      }
    }

    let pluginRunning = 0;
    let pluginNeedsInput = 0;
    let pluginStoppableCount = 0;
    const ownPluginEntries = input.pluginEntriesByAgent?.get(agent.id);
    if (ownPluginEntries) {
      for (const entry of ownPluginEntries) {
        if (entry.state === "needs_input") {
          pluginNeedsInput += 1;
        } else if (entry.state === "running" && entry.countsAsRunning !== false) {
          pluginRunning += 1;
        }
        if (entry.hasStopHandler === true) {
          pluginStoppableCount += 1;
        }
      }
    }

    const stoppableCount = stoppableSameWsDescendantIds.size + pluginStoppableCount;

    if (
      delegatedRunning === 0 &&
      delegatedNeedsInput === 0 &&
      waitingCallbacks === 0 &&
      pluginRunning === 0 &&
      pluginNeedsInput === 0 &&
      stoppableCount === 0
    ) {
      continue;
    }

    summaries.set(agent.id, {
      delegated: {
        running: delegatedRunning,
        needsInput: delegatedNeedsInput,
        waitingCallbacks,
      },
      plugins: {
        running: pluginRunning,
        needsInput: pluginNeedsInput,
      },
      stoppableCount,
    });
  }

  return summaries;
}
