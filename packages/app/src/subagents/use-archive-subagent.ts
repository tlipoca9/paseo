import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { useCallback } from "react";
import { useToast } from "@/contexts/toast-context";
import { useArchiveAgent } from "@/hooks/use-archive-agent";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { requestArchiveSubagent, type ResolveArchiveSubagentDialogInput } from "./archive-subagent";

export { resolveArchiveSubagentDialog, requestArchiveSubagent } from "./archive-subagent";
export type {
  ArchiveSubagentDeps,
  RequestArchiveSubagentInput,
  ResolveArchiveSubagentDialogInput,
} from "./archive-subagent";

export function useArchiveSubagent(): (address: AgentAddress) => void {
  const { archiveAgent } = useArchiveAgent();
  const toast = useToast();

  return useCallback(
    ({ serverId, agentId: subagentId }: AgentAddress) => {
      void requestArchiveSubagent(
        { serverId, subagentId },
        {
          getSubagent: (id): ResolveArchiveSubagentDialogInput | undefined => {
            const session = useSessionStore.getState().sessions[serverId];
            const agent = session?.agents?.get(id) ?? session?.agentDetails?.get(id);
            if (!agent) return undefined;
            return {
              title: agent.title,
              status: agent.status,
              isTurnActive: agent.turn.phase === "open",
              backgroundWork: agent.backgroundWork,
              activity: agent.activity,
              pendingPermissionCount: agent.pendingPermissions.length,
            };
          },
          confirm: confirmDialog,
          archiveAgent,
          reportError: (error) => {
            toast.error(toErrorMessage(error));
          },
        },
      );
    },
    [archiveAgent, toast],
  );
}
