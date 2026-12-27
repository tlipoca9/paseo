import { useShallow } from "zustand/shallow";
import { useTranslation } from "react-i18next";
import { formatAgentActivityDetail, formatAgentActivityTooltip } from "@/agent-activity";
import { useProviderIcon } from "@/components/provider-icons";
import type { PanelDescriptor } from "@/panels/panel-registry";
import { resolveAgentLabel } from "@/panels/tab-labels";
import { useSessionStore, selectAgentTurnPresentation, type Agent } from "@/stores/session-store";
import { deriveSidebarStateBucket } from "@/utils/sidebar-agent-state";

export { resolveAgentLabel };

function formatProviderLabel(provider: Agent["provider"]): string {
  if (!provider) {
    return "Agent";
  }
  return provider
    .split(/[-_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function useAgentDescriptor(
  target: { kind: "agent"; agentId: string },
  context: { serverId: string },
): PanelDescriptor {
  useTranslation();
  const descriptorState = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[context.serverId];
      const agent =
        session?.agents?.get(target.agentId) ?? session?.agentDetails?.get(target.agentId) ?? null;
      return {
        provider: agent?.provider ?? "codex",
        title: agent?.title ?? null,
        status: agent?.status ?? null,
        backgroundWork: agent?.backgroundWork,
        activity: agent?.activity,
        pendingPermissionCount: agent?.pendingPermissions.length ?? 0,
        requiresAttention: agent?.requiresAttention ?? false,
        attentionReason: agent?.attentionReason ?? null,
        isTurnActive: selectAgentTurnPresentation(session, target.agentId).isActive,
      };
    }),
  );
  const icon = useProviderIcon(descriptorState.provider, context.serverId);
  return buildAgentDescriptor({ ...descriptorState, icon });
}

export function buildAgentDescriptor(input: {
  provider: Agent["provider"];
  title: string | null;
  status: Agent["status"] | null;
  backgroundWork?: Agent["backgroundWork"];
  activity?: Agent["activity"];
  pendingPermissionCount: number;
  requiresAttention: boolean;
  attentionReason: Agent["attentionReason"];
  isTurnActive: boolean;
  icon: PanelDescriptor["icon"];
}): PanelDescriptor {
  const provider = input.provider;
  const label = resolveAgentLabel(input.title);
  const fallbackLabel = `${formatProviderLabel(provider)} agent`;
  const statusBucket = input.status
    ? deriveSidebarStateBucket({
        status: input.isTurnActive ? "running" : input.status,
        backgroundWork: input.backgroundWork,
        activity: input.activity,
        pendingPermissionCount: input.pendingPermissionCount,
        requiresAttention: input.requiresAttention,
        attentionReason: input.attentionReason,
      })
    : null;

  const showActivityDetail = statusBucket === "running" || statusBucket === "needs_input";
  const activityDetail = showActivityDetail
    ? formatAgentActivityDetail({
        status: input.status,
        isTurnActive: input.isTurnActive,
        pendingPermissionCount: input.pendingPermissionCount,
        backgroundWork: input.backgroundWork,
        activity: input.activity,
      })
    : null;
  const tooltip = showActivityDetail
    ? formatAgentActivityTooltip({
        label: label ?? fallbackLabel,
        status: input.status,
        isTurnActive: input.isTurnActive,
        pendingPermissionCount: input.pendingPermissionCount,
        backgroundWork: input.backgroundWork,
        activity: input.activity,
      })
    : (label ?? fallbackLabel);

  return {
    label: label ?? "",
    subtitle: activityDetail ?? fallbackLabel,
    tooltip,
    titleState: label ? "ready" : "loading",
    icon: input.icon,
    statusBucket,
  };
}
