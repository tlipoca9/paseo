import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { invalidateArchivedAgentQueries, useArchiveAgent } from "@/hooks/use-archive-agent";
import { useSessionStore } from "@/stores/session-store";
import {
  createArchiveFinishedSubagents,
  type ArchiveFinishedOutcome,
  type ArchiveFinishedState,
  type ArchiveFinishedSubagents,
} from "./archive-finished";
import { useProviderSubagentStore } from "./provider-store";
import type { SubagentRow } from "./select";

export type { ArchiveFinishedStatus } from "./archive-finished";

export interface UseArchiveFinishedSubagentsInput {
  serverId: string;
  parentAgentId: string;
  rows: readonly SubagentRow[];
}

export interface ArchiveFinishedSubagentsCapability extends ArchiveFinishedState {
  archiveFinished: () => Promise<ArchiveFinishedOutcome>;
}

export function useArchiveFinishedSubagents({
  serverId,
  parentAgentId,
  rows,
}: UseArchiveFinishedSubagentsInput): ArchiveFinishedSubagentsCapability {
  const queryClient = useQueryClient();
  const { archiveAgent } = useArchiveAgent();
  const archiveFinished = useMemo<ArchiveFinishedSubagents>(
    () =>
      createArchiveFinishedSubagents([], {
        parentAgentId,
        getManagedSubagent: (address) => {
          const agent = useSessionStore
            .getState()
            .sessions[address.serverId]?.agents.get(address.agentId);
          if (!agent) return undefined;
          const parent = getParentAddressFromLabels(agent.labels, address.serverId);
          if (parent?.serverId !== serverId || parent.agentId !== parentAgentId) return undefined;
          return {
            ...agent,
            parentAgentId: parent.agentId,
            pendingPermissionCount: agent.pendingPermissions.length,
          };
        },
        archiveManagedSubagent: (address) => archiveAgent(address, { invalidateQueries: false }),
        dismissProviderSubagents: (ids) => {
          useProviderSubagentStore.getState().hideFromTrack(serverId, parentAgentId, ids);
        },
        onBatchSettled: (serverIds) => {
          invalidateArchivedAgentQueries(queryClient, serverIds);
        },
      }),
    [archiveAgent, parentAgentId, queryClient, serverId],
  );
  const state = useSyncExternalStore(
    archiveFinished.subscribe,
    archiveFinished.getState,
    archiveFinished.getState,
  );

  useEffect(() => {
    archiveFinished.setRows(rows);
  }, [archiveFinished, rows]);

  return { ...state, archiveFinished: archiveFinished.archiveFinished };
}
