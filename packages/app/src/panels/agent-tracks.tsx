import type { AgentAddress } from "@getpaseo/protocol/addresses";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { Square } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  createStopAgentActivityController,
  formatStopActivityAccessibilityLabel,
  selectStoppableActivityCount,
} from "@/agent-activity";
import { BackgroundWorkTrack, createHostBackgroundWorkModel } from "@/background-work";
import { PressHighlight } from "@/components/ui/press-highlight";
import { WorkspaceDiffStatPill } from "@/composer/diff-stat-pill";
import { composerPillStyles } from "@/composer/pill-styles";
import { AgentTaskList } from "@/composer/task-list";
import { ComposerTrackBar } from "@/composer/tracks";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { usePaneContext } from "@/panels/pane-context";
import { useSettings } from "@/hooks/use-settings";
import { PluginComposerPills } from "@/plugins";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import {
  useArchiveFinishedSubagents,
  useArchiveSubagent,
  useDetachSubagent,
  useSubagentSheetTab,
  useSubagentsForParent,
} from "@/subagents";
import { ParentAgentPill } from "@/subagents/parent";
import { SubagentsTrack } from "@/subagents/track";
import type { TodoEntry } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openPreferredWorkspaceTarget } from "@/workspace-tabs/open-beside";
import { openComposerChanges } from "@/workspace-tabs/open-supporting-view";

const ThemedSquare = withUnistyles(Square);
const stopIconColorMapping = (theme: Theme) => ({
  color: theme.colors.destructive,
  fill: theme.colors.destructive,
});
const stopIconPendingColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
  fill: theme.colors.foregroundMuted,
});

/**
 * Compact stop control for active delegated subagents and stoppable server plugin tasks
 * when the agent's own turn is idle and the host advertises `agentActivityStop`.
 */
export const StopActivityPill = memo(function StopActivityPill({
  serverId,
  agentId,
}: {
  serverId: string;
  agentId: string;
}): ReactElement | null {
  const { t } = useTranslation();
  const toast = useToast();
  const stoppableCount = useSessionStore((state) =>
    selectStoppableActivityCount(state.sessions, serverId, agentId),
  );
  const controller = useMemo(
    () =>
      createStopAgentActivityController(agentId, {
        getClient: () => useSessionStore.getState().sessions[serverId]?.client,
        reportError: (message) => {
          toast.error(message);
        },
      }),
    [agentId, serverId, toast],
  );
  useEffect(() => () => controller.dispose(), [controller]);
  const { isStopping } = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const [isHovered, setIsHovered] = useState(false);
  useEffect(() => {
    if (stoppableCount === 0) {
      setIsHovered(false);
    }
  }, [stoppableCount]);
  const handleHoverIn = useCallback(() => setIsHovered(true), []);
  const handleHoverOut = useCallback(() => setIsHovered(false), []);
  const handlePress = useCallback(() => {
    void controller.stop({ scope: "all" });
  }, [controller]);
  const bodyStyle = useMemo(
    () => [
      composerPillStyles.body,
      isHovered && !isStopping && composerPillStyles.bodyActive,
      isStopping && styles.stopPillPending,
    ],
    [isHovered, isStopping],
  );
  const labelStyle = useMemo(
    () => [composerPillStyles.label, isHovered && !isStopping && composerPillStyles.labelActive],
    [isHovered, isStopping],
  );
  const accessibilityState = useMemo(
    () => ({ disabled: isStopping, busy: isStopping }),
    [isStopping],
  );

  if (stoppableCount === 0) {
    return null;
  }

  const label = isStopping ? t("message.agentActivity.stopping") : t("message.agentActivity.stop");
  const accessibilityLabel = formatStopActivityAccessibilityLabel(stoppableCount, isStopping, t);

  return (
    <PressHighlight
      testID="composer-stop-activity-pill"
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      disabled={isStopping}
      onPress={handlePress}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={bodyStyle}
      highlightStyle={composerPillStyles.bodyActive}
    >
      <ThemedSquare
        size={10}
        uniProps={isStopping ? stopIconPendingColorMapping : stopIconColorMapping}
      />
      <Text style={labelStyle} numberOfLines={1}>
        {label}
      </Text>
    </PressHighlight>
  );
});

/**
 * The pane's ambient context — workspace changes, subagents, and tasks — as a row of pills above
 * the composer.
 *
 * The row shares the composer's keyboard transform and owns the space between itself and the
 * transcript. Each pill owns its action while tab placement stays behind the workspace boundary.
 */
export const AgentTracks = memo(function AgentTracks({
  serverId,
  workspaceId,
  agentId,
  parentAgentId,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  parentAgentId: string | null;
}): ReactElement {
  const subagentRows = useSubagentsForParent({ serverId, parentAgentId: agentId });
  const tasks = useSessionStore((state): TodoEntry[] | undefined =>
    state.sessions[serverId]?.agentTasks.get(agentId),
  );
  const archiveFinishedSubagents = useArchiveFinishedSubagents({
    serverId,
    parentAgentId: agentId,
    rows: subagentRows,
  });
  const { tabId } = usePaneContext();
  const backgroundWorkCount = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.backgroundWork?.count ?? 0;
  });
  const backgroundModel = useMemo(
    () => createHostBackgroundWorkModel(serverId, agentId),
    [serverId, agentId],
  );
  const isCompact = useIsCompactFormFactor();
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const canDetachSubagents = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentDetach === true,
  );
  const archiveSubagent = useArchiveSubagent();
  const detachSubagent = useDetachSubagent();
  const openSubagentTarget = useCallback(
    (target: WorkspaceTabTarget) => {
      openPreferredWorkspaceTarget({
        workspaceKey,
        target,
        source: "subagents",
        preferences: openInSidePane,
        parentTabId: tabId,
      });
    },
    [openInSidePane, tabId, workspaceKey],
  );
  const handleOpenSubagent = useCallback(
    ({ serverId: targetServerId, agentId: subagentId }: AgentAddress) => {
      const session = useSessionStore.getState().sessions[targetServerId];
      const agent = session?.agents.get(subagentId) ?? session?.agentDetails.get(subagentId);
      // A subagent in another workspace lives in that workspace's tabs.
      if (
        targetServerId !== serverId ||
        (agent?.workspaceId && agent.workspaceId !== workspaceId)
      ) {
        navigateToAgent({ serverId: targetServerId, agentId: subagentId });
        return;
      }
      openSubagentTarget({ kind: "agent", agentId: subagentId });
    },
    [openSubagentTarget, serverId, workspaceId],
  );
  const handleOpenProviderSubagent = useCallback(
    (ownerAgentId: string, subagentId: string) => {
      openSubagentTarget({
        kind: "provider_subagent",
        parentAgentId: ownerAgentId,
        subagentId,
      });
    },
    [openSubagentTarget],
  );
  const sheetTabFor = useSubagentSheetTab(workspaceKey, tabId);
  const handleOpenChanges = useCallback(() => {
    if (!workspaceKey) {
      return;
    }
    openComposerChanges({
      isCompact,
      workspaceKey,
      preferences: openInSidePane,
    });
  }, [isCompact, openInSidePane, workspaceKey]);

  return (
    <ComposerTrackBar>
      <BackgroundWorkTrack model={backgroundModel} count={backgroundWorkCount} />
      {parentAgentId ? <ParentAgentPill serverId={serverId} parentAgentId={parentAgentId} /> : null}
      <AgentTaskList tasks={tasks} />
      <SubagentsTrack
        serverId={serverId}
        rows={subagentRows}
        onOpenSubagent={handleOpenSubagent}
        onOpenProviderSubagent={handleOpenProviderSubagent}
        sheetTabFor={sheetTabFor}
        onArchiveSubagent={archiveSubagent}
        onArchiveFinished={archiveFinishedSubagents.archiveFinished}
        archiveFinishedStatus={archiveFinishedSubagents.status}
        onDetachSubagent={canDetachSubagents ? detachSubagent : undefined}
      />
      <StopActivityPill serverId={serverId} agentId={agentId} />
      <PluginComposerPills
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        compact={isCompact}
      />
      {isCompact ? (
        <WorkspaceDiffStatPill
          serverId={serverId}
          workspaceId={workspaceId}
          onPress={handleOpenChanges}
        />
      ) : null}
    </ComposerTrackBar>
  );
});

const styles = StyleSheet.create({
  stopPillPending: {
    opacity: 0.6,
  },
});
