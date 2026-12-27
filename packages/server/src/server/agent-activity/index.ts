import type { Logger } from "pino";
import {
  hasActivityNeedsInput,
  sameAgentActivitySummary,
  type AgentActivitySummary,
} from "@getpaseo/protocol/agent-activity";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import type { AgentManagerEvent, ManagedAgent, SubscribeOptions } from "../agent/agent-manager.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import type { FinishSubscriptionSnapshot } from "../agent/finish-subscriptions/index.js";
import { createAttentionGate } from "./attention-gate.js";
import {
  collectSameWorkspaceDescendantIds,
  computeAllSummaries,
  sameAgentActivityNode,
  type ActivityFinishSubscription,
  type AgentActivityNode,
  type PluginActivityEntrySnapshot,
} from "./graph.js";
import { PluginActivityRegistry } from "./plugin-registry.js";

export {
  createAttentionGate,
  type AttentionGate,
  type AttentionGateDeps,
} from "./attention-gate.js";
export {
  collectSameWorkspaceDescendantIds,
  computeAllSummaries,
  sameAgentActivityNode,
  type ActivityFinishSubscription,
  type AgentActivityNode,
  type PluginActivityEntrySnapshot,
} from "./graph.js";
export {
  MAX_PLUGIN_ACTIVITIES_PER_PLUGIN,
  MAX_PLUGIN_ACTIVITY_ID_CHARS,
  MAX_PLUGIN_ACTIVITY_LABEL_CHARS,
  MAX_RETIRED_PLUGIN_INSTANCES,
  PLUGIN_ACTIVITY_ID_PATTERN,
  PluginActivityRegistry,
  type PluginActivityChangeEvent,
  type PluginActivityHostPort,
  type PluginActivityRecord,
  type PluginActivityRegistryOptions,
  type PluginActivityState,
  type WirePluginActivityEntry,
} from "./plugin-registry.js";
export {
  createStopCoordinator,
  type StopActivityInput,
  type StopActivityResult,
  type StopCoordinator,
  type StopCoordinatorDeps,
} from "./stop-coordinator.js";

export interface AgentActivityChangeEvent {
  /** Agent IDs whose AgentActivitySummary changed value (diffed by sameAgentActivitySummary). */
  readonly changedAgentIds: readonly string[];
  /** Workspace IDs whose aggregate status or activity timestamp may have changed. */
  readonly affectedWorkspaceIds: readonly string[];
}

export interface WorkspaceActivityTimestampEntry {
  readonly bucket: "needs_input" | "running";
  readonly changedAtIso: string;
}

export interface AgentActivityHooks {
  /** Called by AgentManager.checkAndSetAttention on running -> idle (before requiresAttention early-return). */
  shouldSuppressFinishAttention(agentId: string): boolean;
  /** Called by AgentManager.broadcastAgentAttention when reason === "permission" on a delegated agent. */
  shouldBroadcastDelegatedPermission(agentId: string): boolean;
  /** Called by AgentManager on turn_started, cancelAgentRun, turn_canceled, and clearAgentAttention. */
  clearDeferredFinish(agentId: string): void;
  /**
   * Called synchronously BEFORE state dispatch:
   * - true inside AgentManager.persistArchivedRecord (covers both live and dormant archive)
   * - false inside AgentManager.unarchiveSnapshotUnlocked
   */
  onArchiveStateChanged(agentId: string, archived: boolean): void;
}

/**
 * Lightweight read-only plugin activity source consumed by AgentActivityCoordinator.
 * Allows plugin activity registries to integrate cleanly without coupling this spine.
 */
export interface PluginActivityReadSource {
  getAgentEntries(agentId: string): readonly PluginActivityEntrySnapshot[];
  listAllEntriesByAgent(): ReadonlyMap<string, readonly PluginActivityEntrySnapshot[]>;
  hasWakingWork(agentId: string): boolean;
  clearAgentEverywhere?(agentId: string): void;
  subscribe(listener: () => void): () => void;
}

export interface AgentActivityCoordinatorDeps {
  agentManager: {
    subscribe(callback: (event: AgentManagerEvent) => void, options?: SubscribeOptions): () => void;
    getAgentBackgroundWorkSummary(agentId: string): AgentBackgroundWorkSummary | undefined;
    getRunningProviderSubagentIds?(parentAgentId: string): ReadonlySet<string> | undefined;
    listAgents?(): ManagedAgent[];
    hasInFlightRun?(agentId: string): boolean;
    hasPendingWakeup?(agentId: string): boolean;
    raiseDeferredFinishAttention?(agentId: string): void;
  };
  finishSubscriptions?: {
    list(): FinishSubscriptionSnapshot[];
    subscribe(listener: (items: FinishSubscriptionSnapshot[]) => void): () => void;
    isRecovering?(): boolean;
  };
  agentMessages?: () =>
    | {
        hasPending(recipientId: string, options?: { includeNotifications?: boolean }): boolean;
        isHeld(recipientId: string): boolean;
        onChange?(listener: (recipientId: string) => void): () => void;
      }
    | undefined;
  pluginRegistry?: PluginActivityRegistry;
  pluginActivitySource?: PluginActivityReadSource;
  localServerId?: string;
  logger: Pick<Logger, "error" | "warn" | "debug" | "trace">;
  now?: () => string;
}

export interface AgentActivityCoordinator {
  /** Seeds active nodes and archivedAgentIds synchronously from pre-loaded persisted records and attaches listeners. */
  start(initialRecords: readonly StoredAgentRecord[]): void;
  /** Detaches listeners and cancels pending microtask flushes (called in bootstrap shutdown). */
  close(): void;

  /** O(1) read of the current memoized summary for any live or dormant agent. */
  getSummary(agentId: string): AgentActivitySummary | undefined;
  /** Returns IDs of all active non-archived, non-background same-workspace managed descendants. */
  getSameWorkspaceDescendantIds(agentId: string): ReadonlySet<string>;
  /** Bucket-typed activity transition timestamps for WorkspaceDirectory cold-start statusEnteredAt. */
  getWorkspaceActivityTimestamps(workspaceId: string): readonly WorkspaceActivityTimestampEntry[];
  /** True when agent has active plugin work with wakesAgent === true. */
  hasPluginWakingWork(agentId: string): boolean;
  /** Clears any deferred finish recorded for the agent (consumed by StopCoordinator and lifecycle hooks). */
  clearDeferredFinish(agentId: string): void;
  /** Re-evaluates deferred finish drain when an agent's message queue changes after late binding. */
  notifyAgentMessagesChanged(agentId: string): void;

  /** Narrow lifecycle hooks injected into AgentManager (zero circular dependency). */
  readonly hooks: AgentActivityHooks;
  /** Server plugin activity registry late-bound into PluginRuntime before pluginRuntime.start(). */
  readonly pluginRegistry: PluginActivityRegistry;
  /** Subscribes to plugin activity changes with affected agent IDs (for FinishObservation rechecks). */
  subscribePluginWakingChanges(
    listener: (affectedAgentIds: readonly string[]) => void,
  ): () => void;

  /** Subscribe to coalesced, value-diffed summary changes across all agents and workspaces. */
  subscribe(listener: (event: AgentActivityChangeEvent) => void): () => void;
  /** Alias for subscribe(listener). */
  subscribeAll(listener: (event: AgentActivityChangeEvent) => void): () => void;
  /** Subscribe to coalesced, value-diffed summary changes for a single agent. */
  subscribeAgent(
    agentId: string,
    listener: (summary: AgentActivitySummary | undefined) => void,
  ): () => void;

  /** Active subscriber count across all-agent and per-agent listeners. */
  readonly listenerCount: number;
}

function hasRunningBackgroundWork(summary: AgentBackgroundWorkSummary | undefined): boolean {
  return (summary?.runningCount ?? summary?.count ?? 0) > 0;
}

function hasRunningActivity(summary: AgentActivitySummary): boolean {
  return (
    summary.delegated.running > 0 ||
    summary.delegated.waitingCallbacks > 0 ||
    summary.plugins.running > 0
  );
}

function createPluginActivityReadSourceFromRegistry(
  registry: PluginActivityRegistry,
): PluginActivityReadSource {
  return {
    getAgentEntries(agentId) {
      return registry.listEntriesForAgent(agentId);
    },
    listAllEntriesByAgent() {
      const byAgent = new Map<string, PluginActivityEntrySnapshot[]>();
      for (const record of registry.listAllEntries()) {
        let list = byAgent.get(record.agentId);
        if (!list) {
          list = [];
          byAgent.set(record.agentId, list);
        }
        list.push(record);
      }
      return byAgent;
    },
    hasWakingWork(agentId) {
      return registry.hasWakingWork(agentId);
    },
    clearAgentEverywhere(agentId) {
      registry.clearAgentEverywhere(agentId);
    },
    subscribe(listener) {
      return registry.onChange(() => listener());
    },
  };
}

export function createAgentActivityCoordinator(
  deps: AgentActivityCoordinatorDeps,
): AgentActivityCoordinator {
  const {
    agentManager,
    finishSubscriptions,
    agentMessages,
    pluginActivitySource,
    localServerId,
    logger,
    now = () => new Date().toISOString(),
  } = deps;
  const pluginRegistry = deps.pluginRegistry ?? new PluginActivityRegistry({ logger });
  const resolvedPluginSource: PluginActivityReadSource =
    pluginActivitySource ?? createPluginActivityReadSourceFromRegistry(pluginRegistry);

  const activeNodes = new Map<string, AgentActivityNode>();
  const archivedAgentIds = new Set<string>();
  const lastKnownWorkspaceByAgentId = new Map<string, string>();
  const fallbackRunningProviderSubagents = new Map<string, Set<string>>();
  const workspaceTimestamps = new Map<string, Map<"needs_input" | "running", string>>();
  const pendingAffectedWorkspaceIds = new Set<string>();

  let currentSummaries = new Map<string, AgentActivitySummary>();
  let lastEmittedSummaries = new Map<string, AgentActivitySummary>();

  const allListeners = new Set<(event: AgentActivityChangeEvent) => void>();
  const agentListeners = new Map<string, Set<(summary: AgentActivitySummary | undefined) => void>>();

  let started = false;
  let closed = false;
  let dirty = false;
  let flushScheduled = false;

  let unsubscribeAgentManager: (() => void) | null = null;
  let unsubscribeFinishSubscriptions: (() => void) | null = null;
  let unsubscribePluginActivity: (() => void) | null = null;
  let unsubscribeAgentMessages: (() => void) | null = null;

  function hasRunningProviderSubagents(agentId: string): boolean {
    if (agentManager.getRunningProviderSubagentIds) {
      return (agentManager.getRunningProviderSubagentIds(agentId)?.size ?? 0) > 0;
    }
    return (fallbackRunningProviderSubagents.get(agentId)?.size ?? 0) > 0;
  }

  const attentionGate = createAttentionGate({
    getNode: (agentId) => activeNodes.get(agentId),
    isArchived: (agentId) => archivedAgentIds.has(agentId),
    listFinishSubscriptions: () => finishSubscriptions?.list() ?? [],
    isFinishSubscriptionsRecovering: () => finishSubscriptions?.isRecovering?.() ?? false,
    hasRunningProviderSubagents,
    hasPendingWakeup: (agentId) => agentManager.hasPendingWakeup?.(agentId) ?? false,
    hasPluginWakingWork: (agentId) => resolvedPluginSource.hasWakingWork(agentId),
    hasInFlightRun: (agentId) => agentManager.hasInFlightRun?.(agentId) ?? false,
    hasPendingMessages: (agentId) => agentMessages?.()?.hasPending(agentId) ?? false,
    isMessagesHeld: (agentId) => agentMessages?.()?.isHeld(agentId) ?? false,
    raiseDeferredFinishAttention: (agentId) => {
      agentManager.raiseDeferredFinishAttention?.(agentId);
    },
    localServerId,
  });

  function toNodeFromStoredRecord(record: StoredAgentRecord): AgentActivityNode {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      parentAgentId: getParentAgentIdFromLabels(record.labels) ?? undefined,
      background: record.background === true,
      status: record.lastStatus,
      pendingPermissionCount: 0,
      hasRunningBackgroundWork: hasRunningBackgroundWork(
        agentManager.getAgentBackgroundWorkSummary(record.id),
      ),
    };
  }

  function toNodeFromLiveAgent(agent: ManagedAgent): AgentActivityNode {
    return {
      id: agent.id,
      workspaceId: agent.workspaceId,
      parentAgentId: getParentAgentIdFromLabels(agent.labels) ?? undefined,
      background: agent.background === true,
      status: agent.lifecycle,
      pendingPermissionCount: agent.pendingPermissions.size,
      hasRunningBackgroundWork: hasRunningBackgroundWork(
        agentManager.getAgentBackgroundWorkSummary(agent.id),
      ),
    };
  }

  function collectRunningProviderSubagents(): ReadonlyMap<string, ReadonlySet<string>> {
    if (!agentManager.getRunningProviderSubagentIds) {
      return fallbackRunningProviderSubagents;
    }
    const result = new Map<string, ReadonlySet<string>>();
    for (const agentId of activeNodes.keys()) {
      const running = agentManager.getRunningProviderSubagentIds(agentId);
      if (running && running.size > 0) {
        result.set(agentId, running);
      }
    }
    return result;
  }

  function updateWorkspaceTimestamps(nextSummaries: ReadonlyMap<string, AgentActivitySummary>): void {
    const needsInputWorkspaces = new Set<string>();
    const runningWorkspaces = new Set<string>();

    for (const [agentId, summary] of nextSummaries) {
      const node = activeNodes.get(agentId);
      if (!node || node.background || !node.workspaceId) continue;
      if (hasActivityNeedsInput(summary)) {
        needsInputWorkspaces.add(node.workspaceId);
      }
      if (hasRunningActivity(summary)) {
        runningWorkspaces.add(node.workspaceId);
      }
    }

    const allWorkspaceIds = new Set<string>([
      ...workspaceTimestamps.keys(),
      ...needsInputWorkspaces,
      ...runningWorkspaces,
    ]);
    let timestampIso: string | undefined;
    const getNowIso = (): string => {
      timestampIso ??= now();
      return timestampIso;
    };

    for (const workspaceId of allWorkspaceIds) {
      const existing = workspaceTimestamps.get(workspaceId);
      const nextNeedsInput = needsInputWorkspaces.has(workspaceId);
      const nextRunning = runningWorkspaces.has(workspaceId);

      if (!nextNeedsInput && !nextRunning) {
        workspaceTimestamps.delete(workspaceId);
        continue;
      }

      const bucketMap = existing ?? new Map<"needs_input" | "running", string>();
      if (nextNeedsInput) {
        if (!bucketMap.has("needs_input")) {
          bucketMap.set("needs_input", getNowIso());
        }
      } else {
        bucketMap.delete("needs_input");
      }

      if (nextRunning) {
        if (!bucketMap.has("running")) {
          bucketMap.set("running", getNowIso());
        }
      } else {
        bucketMap.delete("running");
      }

      if (bucketMap.size > 0) {
        workspaceTimestamps.set(workspaceId, bucketMap);
      } else {
        workspaceTimestamps.delete(workspaceId);
      }
    }
  }

  function recomputeNow(): void {
    const finishSubs: readonly ActivityFinishSubscription[] = finishSubscriptions?.list() ?? [];
    const nextSummaries = computeAllSummaries({
      nodes: activeNodes,
      runningProviderSubagents: collectRunningProviderSubagents(),
      finishSubscriptions: finishSubs,
      pluginEntriesByAgent: resolvedPluginSource.listAllEntriesByAgent(),
      localServerId,
    });
    updateWorkspaceTimestamps(nextSummaries);
    currentSummaries = nextSummaries;
    dirty = false;
  }

  function ensureComputed(): void {
    if (dirty) {
      recomputeNow();
    }
  }

  function scheduleRecompute(): void {
    if (closed) return;
    dirty = true;
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(flush);
  }

  function flush(): void {
    if (closed) {
      flushScheduled = false;
      return;
    }
    flushScheduled = false;
    ensureComputed();

    const candidateIds = new Set<string>([
      ...lastEmittedSummaries.keys(),
      ...currentSummaries.keys(),
    ]);
    const changedAgentIds: string[] = [];
    const affectedWorkspaceIds = new Set<string>(pendingAffectedWorkspaceIds);
    pendingAffectedWorkspaceIds.clear();

    for (const agentId of candidateIds) {
      const prev = lastEmittedSummaries.get(agentId);
      const next = currentSummaries.get(agentId);
      if (sameAgentActivitySummary(prev, next)) continue;
      changedAgentIds.push(agentId);
      const currentWorkspaceId = activeNodes.get(agentId)?.workspaceId;
      if (currentWorkspaceId) affectedWorkspaceIds.add(currentWorkspaceId);
      const previousWorkspaceId = lastKnownWorkspaceByAgentId.get(agentId);
      if (previousWorkspaceId) affectedWorkspaceIds.add(previousWorkspaceId);
    }

    lastEmittedSummaries = new Map(currentSummaries);

    for (const agentId of Array.from(lastKnownWorkspaceByAgentId.keys())) {
      if (!activeNodes.has(agentId) && !currentSummaries.has(agentId)) {
        lastKnownWorkspaceByAgentId.delete(agentId);
      }
    }

    if (changedAgentIds.length > 0 || affectedWorkspaceIds.size > 0) {
      const event: AgentActivityChangeEvent = {
        changedAgentIds,
        affectedWorkspaceIds: Array.from(affectedWorkspaceIds),
      };

      for (const listener of Array.from(allListeners)) {
        try {
          listener(event);
        } catch (error) {
          logger.error({ err: error }, "AgentActivityCoordinator subscriber failed");
        }
      }

      for (const agentId of changedAgentIds) {
        const listeners = agentListeners.get(agentId);
        if (!listeners || listeners.size === 0) continue;
        const summary = currentSummaries.get(agentId);
        for (const listener of Array.from(listeners)) {
          try {
            listener(summary);
          } catch (error) {
            logger.error(
              { err: error, agentId },
              "AgentActivityCoordinator agent subscriber failed",
            );
          }
        }
      }
    }

    attentionGate.drainDeferredFinishes();
  }

  function upsertActiveNode(node: AgentActivityNode): boolean {
    const previous = activeNodes.get(node.id);
    if (sameAgentActivityNode(previous, node)) {
      return false;
    }
    if (previous?.workspaceId && previous.workspaceId !== node.workspaceId) {
      pendingAffectedWorkspaceIds.add(previous.workspaceId);
    }
    activeNodes.set(node.id, node);
    if (node.workspaceId) {
      lastKnownWorkspaceByAgentId.set(node.id, node.workspaceId);
    }
    return true;
  }

  function handleAgentManagerEvent(event: AgentManagerEvent): void {
    if (closed) return;

    // High-frequency stream and timeline retirement events never alter graph topology directly.
    if (event.type === "agent_stream" || event.type === "timeline_retirement") {
      return;
    }

    if (event.type === "agent_state") {
      const { agent } = event;
      if (agent.internal || archivedAgentIds.has(agent.id)) {
        return;
      }
      if (upsertActiveNode(toNodeFromLiveAgent(agent))) {
        scheduleRecompute();
      } else if (attentionGate.hasDeferredFinish(agent.id)) {
        scheduleRecompute();
      }
      return;
    }

    if (event.type === "agent_removed") {
      const previous = activeNodes.get(event.agentId);
      const hadActive = activeNodes.delete(event.agentId);
      archivedAgentIds.delete(event.agentId);
      const hadProviderSubagents = fallbackRunningProviderSubagents.delete(event.agentId);
      attentionGate.clearDeferredFinish(event.agentId);
      resolvedPluginSource.clearAgentEverywhere?.(event.agentId);
      if (event.workspaceId && !event.internal && (hadActive || currentSummaries.has(event.agentId))) {
        pendingAffectedWorkspaceIds.add(event.workspaceId);
      } else if (previous?.workspaceId) {
        pendingAffectedWorkspaceIds.add(previous.workspaceId);
      }
      if (
        hadActive ||
        hadProviderSubagents ||
        currentSummaries.has(event.agentId) ||
        attentionGate.hasAnyDeferredFinish()
      ) {
        scheduleRecompute();
      }
      return;
    }

    if (event.type === "background_work") {
      if (archivedAgentIds.has(event.agentId)) return;
      const previous = activeNodes.get(event.agentId);
      if (!previous) return;
      const nextHasRunning = hasRunningBackgroundWork(
        agentManager.getAgentBackgroundWorkSummary(event.agentId),
      );
      if (previous.hasRunningBackgroundWork === nextHasRunning) {
        if (attentionGate.hasDeferredFinish(event.agentId)) {
          scheduleRecompute();
        }
        return;
      }
      activeNodes.set(event.agentId, {
        ...previous,
        hasRunningBackgroundWork: nextHasRunning,
      });
      scheduleRecompute();
      return;
    }

    if (event.type === "provider_subagent") {
      if (event.event.type === "timeline") return;
      if (!agentManager.getRunningProviderSubagentIds) {
        if (event.event.type === "remove") {
          const set = fallbackRunningProviderSubagents.get(event.event.parentAgentId);
          set?.delete(event.event.subagentId);
          if (set && set.size === 0) {
            fallbackRunningProviderSubagents.delete(event.event.parentAgentId);
          }
        } else if (event.event.type === "upsert") {
          const { parentAgentId, id, status } = event.event.subagent;
          if (status === "running") {
            const set = fallbackRunningProviderSubagents.get(parentAgentId) ?? new Set<string>();
            set.add(id);
            fallbackRunningProviderSubagents.set(parentAgentId, set);
          } else {
            const set = fallbackRunningProviderSubagents.get(parentAgentId);
            set?.delete(id);
            if (set && set.size === 0) {
              fallbackRunningProviderSubagents.delete(parentAgentId);
            }
          }
        }
      }
      scheduleRecompute();
    }
  }

  const hooks: AgentActivityHooks = {
    shouldSuppressFinishAttention(agentId: string): boolean {
      if (closed) return false;
      return attentionGate.shouldSuppressFinishAttention(agentId);
    },

    shouldBroadcastDelegatedPermission(agentId: string): boolean {
      if (closed) return false;
      return attentionGate.shouldBroadcastDelegatedPermission(agentId);
    },

    clearDeferredFinish(agentId: string): void {
      attentionGate.clearDeferredFinish(agentId);
    },

    onArchiveStateChanged(agentId: string, archived: boolean): void {
      if (closed) return;
      if (archived) {
        archivedAgentIds.add(agentId);
        const previous = activeNodes.get(agentId);
        const hadActive = activeNodes.delete(agentId);
        const hadProviderSubagents = fallbackRunningProviderSubagents.delete(agentId);
        attentionGate.clearDeferredFinish(agentId);
        resolvedPluginSource.clearAgentEverywhere?.(agentId);
        if (previous?.workspaceId) {
          pendingAffectedWorkspaceIds.add(previous.workspaceId);
        }
        if (
          hadActive ||
          hadProviderSubagents ||
          currentSummaries.has(agentId) ||
          attentionGate.hasAnyDeferredFinish()
        ) {
          scheduleRecompute();
        }
        return;
      }

      archivedAgentIds.delete(agentId);
    },
  };

  function subscribe(listener: (event: AgentActivityChangeEvent) => void): () => void {
    if (closed) return () => {};
    allListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      allListeners.delete(listener);
    };
  }

  function subscribeAgent(
    agentId: string,
    listener: (summary: AgentActivitySummary | undefined) => void,
  ): () => void {
    if (closed) return () => {};
    let listeners = agentListeners.get(agentId);
    if (!listeners) {
      listeners = new Set();
      agentListeners.set(agentId, listeners);
    }
    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = agentListeners.get(agentId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        agentListeners.delete(agentId);
      }
    };
  }

  return {
    start(initialRecords: readonly StoredAgentRecord[]): void {
      if (started || closed) return;
      started = true;

      activeNodes.clear();
      archivedAgentIds.clear();
      lastKnownWorkspaceByAgentId.clear();
      fallbackRunningProviderSubagents.clear();
      workspaceTimestamps.clear();
      pendingAffectedWorkspaceIds.clear();

      for (const record of initialRecords) {
        if (record.internal) continue;
        if (record.archivedAt) {
          archivedAgentIds.add(record.id);
          continue;
        }
        const node = toNodeFromStoredRecord(record);
        activeNodes.set(node.id, node);
        if (node.workspaceId) {
          lastKnownWorkspaceByAgentId.set(node.id, node.workspaceId);
        }
      }

      for (const agent of agentManager.listAgents?.() ?? []) {
        if (agent.internal || archivedAgentIds.has(agent.id)) continue;
        const node = toNodeFromLiveAgent(agent);
        activeNodes.set(node.id, node);
        if (node.workspaceId) {
          lastKnownWorkspaceByAgentId.set(node.id, node.workspaceId);
        }
      }

      recomputeNow();
      lastEmittedSummaries = new Map(currentSummaries);

      unsubscribeAgentManager = agentManager.subscribe(handleAgentManagerEvent, {
        replayState: false,
        includeInternal: true,
      });
      unsubscribeFinishSubscriptions =
        finishSubscriptions?.subscribe(() => {
          scheduleRecompute();
        }) ?? null;
      unsubscribePluginActivity = resolvedPluginSource.subscribe(() => {
        scheduleRecompute();
      });
      unsubscribeAgentMessages =
        agentMessages?.()?.onChange?.((recipientId) => {
          if (!closed && attentionGate.hasDeferredFinish(recipientId)) {
            scheduleRecompute();
          }
        }) ?? null;
    },

    close(): void {
      if (closed) return;
      closed = true;
      flushScheduled = false;
      dirty = false;
      attentionGate.clearAll();
      unsubscribeAgentManager?.();
      unsubscribeAgentManager = null;
      unsubscribeFinishSubscriptions?.();
      unsubscribeFinishSubscriptions = null;
      unsubscribePluginActivity?.();
      unsubscribePluginActivity = null;
      unsubscribeAgentMessages?.();
      unsubscribeAgentMessages = null;
      allListeners.clear();
      agentListeners.clear();
      pendingAffectedWorkspaceIds.clear();
    },

    getSummary(agentId: string): AgentActivitySummary | undefined {
      ensureComputed();
      return currentSummaries.get(agentId);
    },

    getSameWorkspaceDescendantIds(agentId: string): ReadonlySet<string> {
      return collectSameWorkspaceDescendantIds(agentId, activeNodes);
    },

    getWorkspaceActivityTimestamps(workspaceId: string): readonly WorkspaceActivityTimestampEntry[] {
      ensureComputed();
      const bucketMap = workspaceTimestamps.get(workspaceId);
      if (!bucketMap || bucketMap.size === 0) {
        return [];
      }
      const entries: WorkspaceActivityTimestampEntry[] = [];
      for (const [bucket, changedAtIso] of bucketMap) {
        entries.push({ bucket, changedAtIso });
      }
      return entries;
    },

    hasPluginWakingWork(agentId: string): boolean {
      return resolvedPluginSource.hasWakingWork(agentId);
    },

    subscribePluginWakingChanges(
      listener: (affectedAgentIds: readonly string[]) => void,
    ): () => void {
      if (closed) return () => {};
      if (pluginActivitySource) {
        return pluginActivitySource.subscribe(() => {
          listener(Array.from(activeNodes.keys()));
        });
      }
      return pluginRegistry.onChange((event) => {
        if (event.affectedAgentIds.length > 0) {
          listener(event.affectedAgentIds);
        }
      });
    },

    clearDeferredFinish(agentId: string): void {
      attentionGate.clearDeferredFinish(agentId);
    },

    notifyAgentMessagesChanged(agentId: string): void {
      if (closed || !attentionGate.hasDeferredFinish(agentId)) return;
      scheduleRecompute();
    },

    hooks,
    pluginRegistry,
    subscribe,
    subscribeAll: subscribe,
    subscribeAgent,

    get listenerCount(): number {
      let count = allListeners.size;
      for (const listeners of agentListeners.values()) {
        count += listeners.size;
      }
      return count;
    },
  };
}
