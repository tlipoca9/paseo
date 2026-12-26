import { router } from "expo-router";
import { useMemo } from "react";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";

export interface ReturnWorkspaceCandidate {
  readonly id: string;
  readonly background?: boolean;
  readonly archivingAt: string | null;
  readonly lastUserMessageAt: Date | null;
  readonly statusEnteredAt: Date | null;
  readonly createdAt: Date | null;
}

function isLiveSelectableWorkspace(ws: ReturnWorkspaceCandidate | null | undefined): boolean {
  return Boolean(ws && !ws.background && ws.archivingAt === null);
}

function workspaceRecencyMs(ws: ReturnWorkspaceCandidate): number {
  const values = [
    ws.lastUserMessageAt?.getTime() ?? 0,
    ws.statusEnteredAt?.getTime() ?? 0,
    ws.createdAt?.getTime() ?? 0,
  ];
  return Math.max(...values);
}

function pickMostRecentFromMap(
  workspaces: Map<string, ReturnWorkspaceCandidate> | undefined,
): ReturnWorkspaceCandidate | null {
  if (!workspaces) return null;
  let best: ReturnWorkspaceCandidate | null = null;
  let bestMs = -1;
  for (const ws of workspaces.values()) {
    if (!isLiveSelectableWorkspace(ws)) continue;
    const ms = workspaceRecencyMs(ws);
    if (!best || ms > bestMs) {
      best = ws;
      bestMs = ms;
    }
  }
  return best;
}

export function selectReturnWorkspaceTarget(input: {
  lastSelection: ActiveWorkspaceSelection | null;
  sessions: Record<string, { workspaces: Map<string, ReturnWorkspaceCandidate> } | undefined>;
  preferredServerId?: string | null;
}): ActiveWorkspaceSelection | null {
  const { lastSelection, sessions, preferredServerId } = input;
  if (lastSelection) {
    const session = sessions[lastSelection.serverId];
    const workspaces = session?.workspaces;
    if (!workspaces) {
      return lastSelection;
    }
    const resolvedKey = resolveWorkspaceMapKeyByIdentity({
      workspaces: workspaces as Map<string, WorkspaceDescriptor>,
      workspaceId: lastSelection.workspaceId,
    });
    const candidate = resolvedKey ? workspaces.get(resolvedKey) : undefined;
    if (isLiveSelectableWorkspace(candidate)) {
      return { serverId: lastSelection.serverId, workspaceId: candidate!.id };
    }
  }

  if (preferredServerId) {
    const preferred = pickMostRecentFromMap(sessions[preferredServerId]?.workspaces);
    if (preferred) {
      return { serverId: preferredServerId, workspaceId: preferred.id };
    }
  }

  let bestServerId: string | null = null;
  let bestWorkspace: ReturnWorkspaceCandidate | null = null;
  let bestMs = -1;
  for (const [serverId, session] of Object.entries(sessions)) {
    if (serverId === preferredServerId) continue;
    const candidate = pickMostRecentFromMap(session?.workspaces);
    if (!candidate) continue;
    const ms = workspaceRecencyMs(candidate);
    if (!bestWorkspace || ms > bestMs) {
      bestServerId = serverId;
      bestWorkspace = candidate;
      bestMs = ms;
    }
  }

  if (bestServerId && bestWorkspace) {
    return { serverId: bestServerId, workspaceId: bestWorkspace.id };
  }
  return null;
}

export function returnToWorkspaceOrBack(options?: {
  preferredServerId?: string | null;
}): boolean {
  usePanelStore.getState().showMobileAgent();
  const target = selectReturnWorkspaceTarget({
    lastSelection: getLastWorkspaceSelection(),
    sessions: useSessionStore.getState().sessions,
    preferredServerId: options?.preferredServerId,
  });
  if (target) {
    navigateToWorkspace(target);
    return true;
  }
  if (router.canGoBack()) {
    router.back();
    return true;
  }
  return false;
}

export function useHasReturnWorkspaceTarget(preferredServerId?: string | null): boolean {
  const lastSelection = useLastWorkspaceSelection();
  const sessions = useSessionStore((state) => state.sessions);
  return useMemo(
    () =>
      selectReturnWorkspaceTarget({
        lastSelection,
        sessions,
        preferredServerId,
      }) !== null,
    [lastSelection, preferredServerId, sessions],
  );
}
