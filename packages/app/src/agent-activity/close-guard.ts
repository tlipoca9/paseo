import type { TFunction } from "i18next";
import { hasActiveActivity, type AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import { isOwnTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";

export interface CloseGuardAgentInput {
  status?: AgentLifecycleStatus | null;
  isTurnActive?: boolean | null;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  pendingPermissionCount?: number;
  activity?: AgentActivitySummary | null;
}

export interface ArchiveSubagentGuardInput extends CloseGuardAgentInput {
  title?: string | null;
}

export interface AgentCloseGuardState {
  needsConfirmation: boolean;
  ownTurnRunning: boolean;
  ownPendingPermissions: number;
  delegatedRunning: number;
  delegatedWaitingCallbacks: number;
  delegatedNeedsInput: number;
  pluginRunning: number;
  pluginNeedsInput: number;
  providerBackgroundWorkRunning: boolean;
  providerBackgroundWorkPassive: boolean;
}

const BREAKDOWN_SEPARATOR = " · ";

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

function nonNegativeCount(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function resolveSubagentLabel(title: string | null | undefined, t: TFunction): string {
  if (typeof title === "string") {
    const normalized = title.trim();
    if (normalized && normalized.toLowerCase() !== "new agent") {
      return normalized;
    }
  }
  return String(t("workspace.tabs.confirmations.closeGuard.fallbackSubagentLabel" as never));
}

/**
 * Inspects an agent's own turn, pending permissions, provider background work,
 * delegated subagent activity, and server plugin activity to determine whether
 * closing or archiving it would interrupt active work.
 */
export function inspectAgentCloseGuard(
  input?: CloseGuardAgentInput | null,
): AgentCloseGuardState {
  if (!input) {
    return {
      needsConfirmation: false,
      ownTurnRunning: false,
      ownPendingPermissions: 0,
      delegatedRunning: 0,
      delegatedWaitingCallbacks: 0,
      delegatedNeedsInput: 0,
      pluginRunning: 0,
      pluginNeedsInput: 0,
      providerBackgroundWorkRunning: false,
      providerBackgroundWorkPassive: false,
    };
  }

  const ownTurnRunning = isOwnTurnRunning({
    status: input.status,
    isTurnActive: input.isTurnActive,
  });
  const ownPendingPermissions = nonNegativeCount(input.pendingPermissionCount);
  const delegatedRunning = nonNegativeCount(input.activity?.delegated.running);
  const delegatedWaitingCallbacks = nonNegativeCount(input.activity?.delegated.waitingCallbacks);
  const delegatedNeedsInput = nonNegativeCount(input.activity?.delegated.needsInput);
  const pluginRunning = nonNegativeCount(input.activity?.plugins.running);
  const pluginNeedsInput = nonNegativeCount(input.activity?.plugins.needsInput);

  const backgroundRunningCount = nonNegativeCount(
    input.backgroundWork?.runningCount ?? input.backgroundWork?.count,
  );
  const backgroundTotalCount = Math.max(
    nonNegativeCount(input.backgroundWork?.count),
    backgroundRunningCount,
  );
  const providerBackgroundWorkRunning = backgroundRunningCount > 0;
  const providerBackgroundWorkPassive = !providerBackgroundWorkRunning && backgroundTotalCount > 0;

  const needsConfirmation =
    ownTurnRunning ||
    ownPendingPermissions > 0 ||
    hasActiveActivity(input.activity) ||
    providerBackgroundWorkRunning ||
    providerBackgroundWorkPassive;

  return {
    needsConfirmation,
    ownTurnRunning,
    ownPendingPermissions,
    delegatedRunning,
    delegatedWaitingCallbacks,
    delegatedNeedsInput,
    pluginRunning,
    pluginNeedsInput,
    providerBackgroundWorkRunning,
    providerBackgroundWorkPassive,
  };
}

function formatGuardParts(
  state: {
    ownTurnRunning: boolean;
    ownPendingPermissions: number;
    delegatedRunning: number;
    standaloneWaitingCallbacks: number;
    delegatedNeedsInput: number;
    pluginRunning: number;
    pluginNeedsInput: number;
    providerBackgroundWorkRunning: boolean;
    providerBackgroundWorkPassive: boolean;
  },
  t: TFunction,
): string | null {
  const parts: string[] = [];

  if (state.ownTurnRunning) {
    parts.push(String(t("workspace.tabs.confirmations.closeGuard.ownTurnRunning" as never)));
  }
  if (state.ownPendingPermissions > 0) {
    parts.push(
      formatCountedPhrase(
        t,
        state.ownPendingPermissions,
        "message.agentActivity.permissionPendingOne",
        "message.agentActivity.permissionPendingMany",
      ),
    );
  }
  if (state.delegatedNeedsInput > 0) {
    parts.push(
      formatCountedPhrase(
        t,
        state.delegatedNeedsInput,
        "message.agentActivity.delegatedNeedsInputOne",
        "message.agentActivity.delegatedNeedsInputMany",
      ),
    );
  }
  if (state.delegatedRunning > 0) {
    parts.push(
      formatCountedPhrase(
        t,
        state.delegatedRunning,
        "message.agentActivity.delegatedRunningOne",
        "message.agentActivity.delegatedRunningMany",
      ),
    );
  }
  if (state.standaloneWaitingCallbacks > 0) {
    parts.push(
      formatCountedPhrase(
        t,
        state.standaloneWaitingCallbacks,
        "message.agentActivity.waitingCallbacksOne",
        "message.agentActivity.waitingCallbacksMany",
      ),
    );
  }
  if (state.pluginNeedsInput > 0) {
    parts.push(
      formatCountedPhrase(
        t,
        state.pluginNeedsInput,
        "message.agentActivity.pluginNeedsInputOne",
        "message.agentActivity.pluginNeedsInputMany",
      ),
    );
  }
  if (state.pluginRunning > 0) {
    parts.push(
      formatCountedPhrase(
        t,
        state.pluginRunning,
        "message.agentActivity.pluginRunningOne",
        "message.agentActivity.pluginRunningMany",
      ),
    );
  }
  if (state.providerBackgroundWorkRunning) {
    parts.push(String(t("message.backgroundWork.running" as never)));
  } else if (state.providerBackgroundWorkPassive) {
    parts.push(String(t("workspace.tabs.confirmations.closeGuard.passiveBackgroundWork" as never)));
  }

  return parts.length > 0 ? parts.join(BREAKDOWN_SEPARATOR) : null;
}

/**
 * Formats a localized breakdown of active work categories for confirmation dialogs.
 * Returns `null` when no guarded activity is present.
 */
export function formatCloseGuardBreakdown(
  state: AgentCloseGuardState,
  t: TFunction = defaultTranslate as TFunction,
): string | null {
  if (!state.needsConfirmation) {
    return null;
  }
  return formatGuardParts(
    {
      ownTurnRunning: state.ownTurnRunning,
      ownPendingPermissions: state.ownPendingPermissions,
      delegatedRunning: state.delegatedRunning,
      standaloneWaitingCallbacks:
        state.delegatedRunning === 0 ? state.delegatedWaitingCallbacks : 0,
      delegatedNeedsInput: state.delegatedNeedsInput,
      pluginRunning: state.pluginRunning,
      pluginNeedsInput: state.pluginNeedsInput,
      providerBackgroundWorkRunning: state.providerBackgroundWorkRunning,
      providerBackgroundWorkPassive: state.providerBackgroundWorkPassive,
    },
    t,
  );
}

function hasNonOwnTurnWork(state: AgentCloseGuardState): boolean {
  return (
    state.ownPendingPermissions > 0 ||
    state.delegatedRunning > 0 ||
    state.delegatedWaitingCallbacks > 0 ||
    state.delegatedNeedsInput > 0 ||
    state.pluginRunning > 0 ||
    state.pluginNeedsInput > 0 ||
    state.providerBackgroundWorkRunning ||
    state.providerBackgroundWorkPassive
  );
}

function hasRunningWork(state: AgentCloseGuardState): boolean {
  return (
    state.ownTurnRunning ||
    state.delegatedRunning > 0 ||
    state.delegatedWaitingCallbacks > 0 ||
    state.pluginRunning > 0 ||
    state.providerBackgroundWorkRunning
  );
}

/**
 * Builds the confirmation dialog for closing an archive-on-close root agent tab,
 * or returns `null` when the agent can be archived safely without prompting.
 */
export function resolveCloseAgentConfirmation(
  input?: CloseGuardAgentInput | null,
  t: TFunction = defaultTranslate as TFunction,
): ConfirmDialogInput | null {
  const state = inspectAgentCloseGuard(input);
  if (!state.needsConfirmation) {
    return null;
  }

  const confirmLabel = String(t("workspace.tabs.confirmations.archive" as never));
  const cancelLabel = String(t("workspace.tabs.confirmations.cancel" as never));

  if (state.ownTurnRunning && !hasNonOwnTurnWork(state)) {
    return {
      title: String(t("workspace.tabs.confirmations.archiveRunningAgentTitle" as never)),
      message: String(t("workspace.tabs.confirmations.archiveRunningAgentMessage" as never)),
      confirmLabel,
      cancelLabel,
      destructive: true,
    };
  }

  const details = formatCloseGuardBreakdown(state, t);
  const titleKey = state.ownTurnRunning
    ? "workspace.tabs.confirmations.archiveRunningAgentTitle"
    : "workspace.tabs.confirmations.archiveActiveAgentTitle";

  return {
    title: String(t(titleKey as never)),
    message: String(
      t("workspace.tabs.confirmations.archiveActiveAgentMessage" as never, {
        details: details ?? "",
      } as never),
    ),
    confirmLabel,
    cancelLabel,
    destructive: true,
  };
}

/**
 * Summarizes active work across a set of archive-on-close agent tabs for bulk close
 * confirmation prompts. Returns `null` when none of the agents have guarded activity.
 */
export function formatBulkCloseActiveWarning(
  agents: readonly (CloseGuardAgentInput | null | undefined)[],
  t: TFunction = defaultTranslate as TFunction,
): string | null {
  let activeAgentCount = 0;
  let ownTurnRunning = false;
  let ownPendingPermissions = 0;
  let delegatedRunning = 0;
  let standaloneWaitingCallbacks = 0;
  let delegatedNeedsInput = 0;
  let pluginRunning = 0;
  let pluginNeedsInput = 0;
  let providerBackgroundWorkRunning = false;
  let providerBackgroundWorkPassive = false;

  for (const agent of agents) {
    const state = inspectAgentCloseGuard(agent);
    if (!state.needsConfirmation) {
      continue;
    }
    activeAgentCount += 1;
    ownTurnRunning = ownTurnRunning || state.ownTurnRunning;
    ownPendingPermissions += state.ownPendingPermissions;
    delegatedRunning += state.delegatedRunning;
    if (state.delegatedRunning === 0) {
      standaloneWaitingCallbacks += state.delegatedWaitingCallbacks;
    }
    delegatedNeedsInput += state.delegatedNeedsInput;
    pluginRunning += state.pluginRunning;
    pluginNeedsInput += state.pluginNeedsInput;
    providerBackgroundWorkRunning =
      providerBackgroundWorkRunning || state.providerBackgroundWorkRunning;
    providerBackgroundWorkPassive =
      providerBackgroundWorkPassive || state.providerBackgroundWorkPassive;
  }

  if (activeAgentCount === 0) {
    return null;
  }

  const details =
    formatGuardParts(
      {
        ownTurnRunning,
        ownPendingPermissions,
        delegatedRunning,
        standaloneWaitingCallbacks,
        delegatedNeedsInput,
        pluginRunning,
        pluginNeedsInput,
        providerBackgroundWorkRunning,
        providerBackgroundWorkPassive,
      },
      t,
    ) ?? "";

  if (activeAgentCount === 1) {
    return String(
      t("workspace.tabs.confirmations.bulkActiveAgentsOne" as never, { details } as never),
    );
  }

  return String(
    t("workspace.tabs.confirmations.bulkActiveAgentsMany" as never, {
      count: activeAgentCount,
      details,
    } as never),
  );
}

/**
 * Builds the confirmation dialog for archiving a single subagent from the SubagentsTrack.
 * Always confirms, adapting title and detail copy when the subagent has an active turn,
 * running/waiting/needs-input descendants, active plugin work, pending permissions, or
 * provider background work.
 */
export function resolveArchiveSubagentConfirmation(
  input: ArchiveSubagentGuardInput,
  t: TFunction = defaultTranslate as TFunction,
): ConfirmDialogInput {
  const label = resolveSubagentLabel(input.title, t);
  const state = inspectAgentCloseGuard(input);
  const confirmLabel = String(t("workspace.tabs.confirmations.archive" as never));
  const cancelLabel = String(t("workspace.tabs.confirmations.cancel" as never));

  if (!state.needsConfirmation) {
    return {
      title: String(
        t("workspace.tabs.confirmations.closeGuard.archiveSubagentTitle" as never),
      ),
      message: String(
        t("workspace.tabs.confirmations.closeGuard.archiveSubagentIdleMessage" as never, {
          label,
        } as never),
      ),
      confirmLabel,
      cancelLabel,
      destructive: true,
    };
  }

  const hasDelegatedOrPluginOrPermission =
    state.ownPendingPermissions > 0 ||
    state.delegatedRunning > 0 ||
    state.delegatedWaitingCallbacks > 0 ||
    state.delegatedNeedsInput > 0 ||
    state.pluginRunning > 0 ||
    state.pluginNeedsInput > 0;

  if (state.ownTurnRunning && !hasNonOwnTurnWork(state)) {
    return {
      title: String(
        t("workspace.tabs.confirmations.closeGuard.archiveRunningSubagentTitle" as never),
      ),
      message: String(
        t("workspace.tabs.confirmations.closeGuard.archiveSubagentRunningMessage" as never, {
          label,
        } as never),
      ),
      confirmLabel,
      cancelLabel,
      destructive: true,
    };
  }

  if (
    !state.ownTurnRunning &&
    !state.providerBackgroundWorkRunning &&
    state.providerBackgroundWorkPassive &&
    !hasDelegatedOrPluginOrPermission
  ) {
    return {
      title: String(
        t("workspace.tabs.confirmations.closeGuard.archiveSubagentTitle" as never),
      ),
      message: String(
        t(
          "workspace.tabs.confirmations.closeGuard.archiveSubagentPassiveBackgroundMessage" as never,
          { label } as never,
        ),
      ),
      confirmLabel,
      cancelLabel,
      destructive: true,
    };
  }

  const details = formatCloseGuardBreakdown(state, t) ?? "";
  const titleKey = hasRunningWork(state)
    ? "workspace.tabs.confirmations.closeGuard.archiveRunningSubagentTitle"
    : "workspace.tabs.confirmations.closeGuard.archiveActiveSubagentTitle";

  return {
    title: String(t(titleKey as never)),
    message: String(
      t("workspace.tabs.confirmations.closeGuard.archiveSubagentActiveMessage" as never, {
        label,
        details,
      } as never),
    ),
    confirmLabel,
    cancelLabel,
    destructive: true,
  };
}
