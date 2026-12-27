import type { TFunction } from "i18next";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import { isOwnTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";
import type { Agent } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

export interface AgentActivityPresentationInput {
  status?: AgentLifecycleStatus | null;
  isTurnActive?: boolean;
  pendingPermissionCount?: number;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  activity?: AgentActivitySummary | null;
}

export interface AgentActivityTooltipInput extends AgentActivityPresentationInput {
  label: string;
}

export type WorkspacePluginActivityTone = "idle" | "running" | "attention" | "danger";

const ACTIVITY_SEPARATOR = " · ";

const WORKSPACE_ACTIVITY_TONE_RANK: Record<WorkspacePluginActivityTone, number> = {
  idle: 0,
  running: 1,
  attention: 2,
  danger: 3,
};

function defaultTranslate(key: string, options?: Record<string, unknown>): string {
  return String(i18n.t(key as never, options as never));
}

function formatCountedPhrase(
  t: TFunction,
  count: number,
  oneKey: string,
  manyKey: string,
): string {
  return count === 1
    ? String(t(oneKey as never))
    : String(t(manyKey as never, { count } as never));
}

/**
 * Formats a concise localized detail phrase explaining active delegated work, plugin work,
 * pending permissions, or provider-local background work for an agent.
 *
 * Returns `null` when nothing beyond an ordinary own turn or idle state needs explanation.
 */
export function formatAgentActivityDetail(
  input: AgentActivityPresentationInput,
  t: TFunction = defaultTranslate as TFunction,
): string | null {
  const activity = input.activity;
  const delegatedNeedsInput = activity?.delegated.needsInput ?? 0;
  const pluginNeedsInput = activity?.plugins.needsInput ?? 0;
  const ownPendingPermissions = input.pendingPermissionCount ?? 0;

  if (delegatedNeedsInput > 0 || pluginNeedsInput > 0 || ownPendingPermissions > 0) {
    const parts: string[] = [];
    if (delegatedNeedsInput > 0) {
      parts.push(
        formatCountedPhrase(
          t,
          delegatedNeedsInput,
          "message.agentActivity.delegatedNeedsInputOne",
          "message.agentActivity.delegatedNeedsInputMany",
        ),
      );
    }
    if (pluginNeedsInput > 0) {
      parts.push(
        formatCountedPhrase(
          t,
          pluginNeedsInput,
          "message.agentActivity.pluginNeedsInputOne",
          "message.agentActivity.pluginNeedsInputMany",
        ),
      );
    }
    if (ownPendingPermissions > 0) {
      parts.push(
        formatCountedPhrase(
          t,
          ownPendingPermissions,
          "message.agentActivity.permissionPendingOne",
          "message.agentActivity.permissionPendingMany",
        ),
      );
    }
    return parts.join(ACTIVITY_SEPARATOR);
  }

  const delegatedRunning = activity?.delegated.running ?? 0;
  const waitingCallbacks = activity?.delegated.waitingCallbacks ?? 0;
  const pluginRunning = activity?.plugins.running ?? 0;

  if (delegatedRunning > 0 || waitingCallbacks > 0 || pluginRunning > 0) {
    const parts: string[] = [];
    if (delegatedRunning > 0) {
      parts.push(
        formatCountedPhrase(
          t,
          delegatedRunning,
          "message.agentActivity.delegatedRunningOne",
          "message.agentActivity.delegatedRunningMany",
        ),
      );
    } else if (waitingCallbacks > 0) {
      parts.push(
        formatCountedPhrase(
          t,
          waitingCallbacks,
          "message.agentActivity.waitingCallbacksOne",
          "message.agentActivity.waitingCallbacksMany",
        ),
      );
    }
    if (pluginRunning > 0) {
      parts.push(
        formatCountedPhrase(
          t,
          pluginRunning,
          "message.agentActivity.pluginRunningOne",
          "message.agentActivity.pluginRunningMany",
        ),
      );
    }
    return parts.join(ACTIVITY_SEPARATOR);
  }

  const ownTurnRunning = isOwnTurnRunning({
    status: input.status,
    isTurnActive: input.isTurnActive,
  });
  const backgroundWorkRunning =
    input.backgroundWork?.runningCount ?? input.backgroundWork?.count ?? 0;
  if (!ownTurnRunning && backgroundWorkRunning > 0) {
    return String(t("message.backgroundWork.running" as never));
  }

  return null;
}

/**
 * Formats a localized tooltip for an agent tab, switcher option, or parent callout.
 * Appends the active delegated/plugin/permission detail when present.
 */
export function formatAgentActivityTooltip(
  input: AgentActivityTooltipInput,
  t: TFunction = defaultTranslate as TFunction,
): string {
  const label = input.label.trim();
  const detail = formatAgentActivityDetail(input, t);
  if (!detail) {
    return label;
  }
  if (!label) {
    return detail;
  }
  return `${label}${ACTIVITY_SEPARATOR}${detail}`;
}

/**
 * Aggregates server-published `agent.activity.plugins` across all visible, non-archived
 * agents in a workspace. `needsInput` elevates to `"attention"`, `running` to `"running"`.
 */
export function deriveWorkspaceServerPluginActivityTone(
  agents: Iterable<Pick<Agent, "workspaceId" | "archivedAt" | "background" | "activity">>,
  workspaceId: string,
): "idle" | "running" | "attention" {
  const targetWorkspaceId = normalizeWorkspaceOpaqueId(workspaceId);
  if (!targetWorkspaceId) return "idle";
  let hasRunning = false;
  for (const agent of agents) {
    if (agent.archivedAt || agent.background) continue;
    if (normalizeWorkspaceOpaqueId(agent.workspaceId) !== targetWorkspaceId) continue;
    const plugins = agent.activity?.plugins;
    if (!plugins) continue;
    if (plugins.needsInput > 0) return "attention";
    if (plugins.running > 0) hasRunning = true;
  }
  return hasRunning ? "running" : "idle";
}

/**
 * Merges workspace activity tones (server plugin activity, client-only plugin drawer hints,
 * and active background work) by urgency: `danger > attention > running > idle`.
 */
export function mergeWorkspaceActivityTone(
  ...tones: readonly WorkspacePluginActivityTone[]
): WorkspacePluginActivityTone {
  let best: WorkspacePluginActivityTone = "idle";
  for (const tone of tones) {
    if (WORKSPACE_ACTIVITY_TONE_RANK[tone] > WORKSPACE_ACTIVITY_TONE_RANK[best]) {
      best = tone;
    }
  }
  return best;
}
