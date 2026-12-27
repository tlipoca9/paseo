import type { Logger } from "pino";
import type { AgentActivityStopScope } from "@getpaseo/protocol/messages";
import type { AgentRunCancellationResult } from "../agent/agent-manager.js";
import type { AgentMessageDelivery, AgentPromptSource } from "../agent/agent-messages/index.js";
import type { PluginActivityEntrySnapshot } from "./graph.js";

export interface StopActivityInput {
  agentId: string;
  scope: AgentActivityStopScope;
  pluginId?: string;
  itemId?: string;
}

export interface StopActivityResult {
  agentId: string;
  stoppedCount: number;
  failedCount: number;
}

export interface StopCoordinatorDeps {
  getSameWorkspaceDescendantIds(agentId: string): ReadonlySet<string>;
  clearDeferredFinish(agentId: string): void;
  listPluginEntriesForAgent(agentId: string): readonly PluginActivityEntrySnapshot[];
  agentManager: {
    hasInFlightRun(agentId: string): boolean;
    cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult>;
  };
  agentMessages?: () => Pick<AgentMessageDelivery, "withdrawPending"> | undefined;
  stopPluginActivity?: (
    pluginId: string,
    agentId: string,
    itemId?: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<void>;
  localServerId?: string;
  logger: Pick<Logger, "warn" | "debug" | "trace" | "error">;
}

export interface StopCoordinator {
  stopActivity(input: StopActivityInput): Promise<StopActivityResult>;
}

interface DescendantStopState {
  withdrawnCount: number;
  withdrawFailed: boolean;
  canceledRun: boolean;
  cancelFailed: boolean;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function isLocalSubtreeSource(
  source: AgentPromptSource,
  allowedSenderIds: ReadonlySet<string>,
  localServerId: string | undefined,
): boolean {
  if (source.kind !== "agent-message" && source.kind !== "agent-notification") {
    return false;
  }
  if (source.serverId !== undefined && source.serverId !== localServerId) {
    return false;
  }
  return allowedSenderIds.has(source.agentId);
}

export function createStopCoordinator(deps: StopCoordinatorDeps): StopCoordinator {
  async function stopDelegatedSubtree(
    agentId: string,
    sameWsDescendantIds: ReadonlySet<string>,
  ): Promise<{ stoppedCount: number; failedCount: number }> {
    if (sameWsDescendantIds.size === 0) {
      return { stoppedCount: 0, failedCount: 0 };
    }

    const subtreeWithTarget = new Set<string>([agentId, ...sameWsDescendantIds]);
    const agentMessages = deps.agentMessages?.();
    const descendantStates = new Map<string, DescendantStopState>();

    // Withdraw queued subtree prompts before cancelling active turns so settling turns
    // cannot immediately dispatch follow-ups from the stopped subtree.
    for (const descendantId of sameWsDescendantIds) {
      const state: DescendantStopState = {
        withdrawnCount: 0,
        withdrawFailed: false,
        canceledRun: false,
        cancelFailed: false,
      };
      descendantStates.set(descendantId, state);

      if (agentMessages) {
        try {
          state.withdrawnCount += agentMessages.withdrawPending(descendantId, (source) =>
            isLocalSubtreeSource(source, subtreeWithTarget, deps.localServerId),
          );
        } catch (error) {
          state.withdrawFailed = true;
          deps.logger.warn(
            { err: error, agentId, descendantId },
            "Failed to withdraw queued prompts for same-workspace descendant",
          );
        }
      }
    }

    if (agentMessages) {
      try {
        agentMessages.withdrawPending(agentId, (source) =>
          isLocalSubtreeSource(source, sameWsDescendantIds, deps.localServerId),
        );
      } catch (error) {
        deps.logger.warn(
          { err: error, agentId },
          "Failed to withdraw queued subtree messages on target agent",
        );
      }
    }

    await Promise.all(
      Array.from(sameWsDescendantIds, async (descendantId) => {
        const state = descendantStates.get(descendantId)!;
        if (!deps.agentManager.hasInFlightRun(descendantId)) {
          return;
        }
        try {
          const result = await deps.agentManager.cancelAgentRun(descendantId);
          if (result.status === "settled") {
            state.canceledRun = true;
          } else if (result.status === "refused") {
            state.cancelFailed = true;
            deps.logger.warn(
              { agentId, descendantId },
              "Same-workspace descendant refused run cancellation during scoped stop",
            );
          }
        } catch (error) {
          state.cancelFailed = true;
          deps.logger.warn(
            { err: error, agentId, descendantId },
            "Failed to cancel same-workspace descendant run during scoped stop",
          );
        }
      }),
    );

    // Post-cancel sweep catches messages/notifications enqueued while cancellations settled.
    if (agentMessages) {
      try {
        agentMessages.withdrawPending(agentId, (source) =>
          isLocalSubtreeSource(source, sameWsDescendantIds, deps.localServerId),
        );
      } catch (error) {
        deps.logger.warn(
          { err: error, agentId },
          "Failed post-cancel queued message sweep on target agent",
        );
      }
      for (const descendantId of sameWsDescendantIds) {
        const state = descendantStates.get(descendantId)!;
        try {
          state.withdrawnCount += agentMessages.withdrawPending(descendantId, (source) =>
            isLocalSubtreeSource(source, subtreeWithTarget, deps.localServerId),
          );
        } catch (error) {
          deps.logger.warn(
            { err: error, agentId, descendantId },
            "Failed post-cancel queued message sweep on same-workspace descendant",
          );
        }
      }
    }

    let stoppedCount = 0;
    let failedCount = 0;
    for (const state of descendantStates.values()) {
      if (state.cancelFailed || state.withdrawFailed) {
        failedCount += 1;
      } else if (state.canceledRun || state.withdrawnCount > 0) {
        stoppedCount += 1;
      }
    }
    return { stoppedCount, failedCount };
  }

  async function stopMatchedPlugins(
    agentId: string,
    entries: readonly PluginActivityEntrySnapshot[],
  ): Promise<{ stoppedCount: number; failedCount: number }> {
    if (entries.length === 0) {
      return { stoppedCount: 0, failedCount: 0 };
    }
    const stopPluginActivity = deps.stopPluginActivity;
    if (!stopPluginActivity) {
      deps.logger.warn(
        { agentId, count: entries.length },
        "Cannot stop plugin activities because stopPluginActivity is not configured",
      );
      return { stoppedCount: 0, failedCount: entries.length };
    }

    let stoppedCount = 0;
    let failedCount = 0;
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await stopPluginActivity(entry.pluginId, entry.agentId, entry.id);
          stoppedCount += 1;
        } catch (error) {
          failedCount += 1;
          deps.logger.warn(
            {
              err: error,
              agentId: entry.agentId,
              pluginId: entry.pluginId,
              itemId: entry.id,
            },
            "Failed to stop plugin activity",
          );
        }
      }),
    );
    return { stoppedCount, failedCount };
  }

  return {
    async stopActivity(input: StopActivityInput): Promise<StopActivityResult> {
      const { agentId, scope, pluginId, itemId } = input;
      const includeDelegated = scope === "all" || scope === "delegated";
      const includePlugins = scope === "all" || scope === "plugins";

      const sameWsDescendantIds = includeDelegated
        ? deps.getSameWorkspaceDescendantIds(agentId)
        : EMPTY_ID_SET;
      const matchedPluginEntries = includePlugins
        ? deps
            .listPluginEntriesForAgent(agentId)
            .filter(
              (entry) =>
                entry.hasStopHandler === true &&
                (pluginId === undefined || entry.pluginId === pluginId) &&
                (itemId === undefined || entry.id === itemId),
            )
        : [];

      // Clear deferred finish BEFORE any cancellation/withdrawal/plugin stop so draining
      // waking work never emits a spurious deferred "finished" push after an explicit Stop.
      if (includeDelegated) {
        deps.clearDeferredFinish(agentId);
        for (const descendantId of sameWsDescendantIds) {
          deps.clearDeferredFinish(descendantId);
        }
      } else if (matchedPluginEntries.some((entry) => entry.wakesAgent === true)) {
        deps.clearDeferredFinish(agentId);
      }

      const [delegatedResult, pluginResult] = await Promise.all([
        includeDelegated
          ? stopDelegatedSubtree(agentId, sameWsDescendantIds)
          : Promise.resolve({ stoppedCount: 0, failedCount: 0 }),
        includePlugins
          ? stopMatchedPlugins(agentId, matchedPluginEntries)
          : Promise.resolve({ stoppedCount: 0, failedCount: 0 }),
      ]);

      return {
        agentId,
        stoppedCount: delegatedResult.stoppedCount + pluginResult.stoppedCount,
        failedCount: delegatedResult.failedCount + pluginResult.failedCount,
      };
    },
  };
}
