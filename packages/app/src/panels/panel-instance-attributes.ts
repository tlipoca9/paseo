import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { usePaneContext } from "@/panels/pane-context";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

export interface PanelInstanceIdentity {
  serverId: string;
  workspaceId: string;
  tabId: string;
}

export interface PanelInstanceAttributes {
  modified: boolean;
  suspendPendingSave?: () => () => void;
}

const DEFAULT_ATTRIBUTES: PanelInstanceAttributes = { modified: false };
const attributesByPanel = new Map<string, PanelInstanceAttributes>();
const modifiedTabIdsByWorkspace = new Map<string, Set<string>>();
const listenersByPanel = new Map<string, Set<() => void>>();
const allListeners = new Set<() => void>();
let attributesRevision = 0;
let modifiedWorkspaceKeysSnapshot: ReadonlySet<string> = new Set();

function refreshModifiedWorkspaceKeysSnapshot(): void {
  modifiedWorkspaceKeysSnapshot = new Set(modifiedTabIdsByWorkspace.keys());
}

function buildWorkspacePanelKey(workspaceKey: string, tabId: string): string {
  return `${workspaceKey}:${tabId}`;
}

export function buildPanelInstanceKey(identity: PanelInstanceIdentity): string {
  return buildWorkspacePanelKey(buildWorkspaceTabPersistenceKey(identity) ?? "", identity.tabId);
}

/** Looks a panel up by the workspace key the layout store uses. */
export function getWorkspacePanelAttributes(
  workspaceKey: string,
  tabId: string,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildWorkspacePanelKey(workspaceKey, tabId)) ?? DEFAULT_ATTRIBUTES;
}

export function getPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildPanelInstanceKey(identity)) ?? DEFAULT_ATTRIBUTES;
}

export function setPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  attributes: PanelInstanceAttributes,
): void {
  const key = buildPanelInstanceKey(identity);
  const previous = attributesByPanel.get(key) ?? DEFAULT_ATTRIBUTES;
  if (
    previous.modified === attributes.modified &&
    previous.suspendPendingSave === attributes.suspendPendingSave
  ) {
    return;
  }
  const workspaceKey = buildWorkspaceTabPersistenceKey(identity);
  if (attributes.modified) {
    attributesByPanel.set(key, attributes);
    if (workspaceKey) {
      let modifiedTabs = modifiedTabIdsByWorkspace.get(workspaceKey);
      if (!modifiedTabs) {
        modifiedTabs = new Set();
        modifiedTabIdsByWorkspace.set(workspaceKey, modifiedTabs);
        refreshModifiedWorkspaceKeysSnapshot();
      }
      modifiedTabs.add(identity.tabId);
    }
  } else {
    attributesByPanel.delete(key);
    if (workspaceKey) {
      const modifiedTabs = modifiedTabIdsByWorkspace.get(workspaceKey);
      if (modifiedTabs) {
        modifiedTabs.delete(identity.tabId);
        if (modifiedTabs.size === 0) {
          modifiedTabIdsByWorkspace.delete(workspaceKey);
          refreshModifiedWorkspaceKeysSnapshot();
        }
      }
    }
  }
  attributesRevision += 1;
  for (const listener of listenersByPanel.get(key) ?? []) listener();
  for (const listener of allListeners) listener();
}

/** Calls back when any panel's attributes change. */
export function subscribeAllPanelInstanceAttributes(listener: () => void): () => void {
  allListeners.add(listener);
  return () => {
    allListeners.delete(listener);
  };
}

export function getModifiedWorkspaceKeys(): ReadonlySet<string> {
  return modifiedWorkspaceKeysSnapshot;
}

export function useModifiedWorkspaceKeys(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeAllPanelInstanceAttributes,
    getModifiedWorkspaceKeys,
    getModifiedWorkspaceKeys,
  );
}

export function useModifiedPanelTabIds(input: {
  serverId: string;
  workspaceId: string;
  tabIds: string[];
}): Set<string> {
  const revision = useSyncExternalStore(
    subscribeAllPanelInstanceAttributes,
    () => attributesRevision,
    () => attributesRevision,
  );
  return useMemo(() => {
    void revision;
    return new Set(
      input.tabIds.filter(
        (tabId) =>
          getPanelInstanceAttributes({
            serverId: input.serverId,
            workspaceId: input.workspaceId,
            tabId,
          }).modified,
      ),
    );
  }, [input.serverId, input.tabIds, input.workspaceId, revision]);
}

export function subscribePanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  listener: () => void,
): () => void {
  const key = buildPanelInstanceKey(identity);
  const listeners = listenersByPanel.get(key) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByPanel.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByPanel.delete(key);
  };
}

export function usePanelInstanceAttributes({
  serverId,
  workspaceId,
  tabId,
}: PanelInstanceIdentity): PanelInstanceAttributes {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribePanelInstanceAttributes({ serverId, workspaceId, tabId }, listener),
    [serverId, tabId, workspaceId],
  );
  const getSnapshot = useCallback(
    () => getPanelInstanceAttributes({ serverId, workspaceId, tabId }),
    [serverId, tabId, workspaceId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePublishPanelInstanceAttributes(attributes: PanelInstanceAttributes): void {
  const { serverId, workspaceId, tabId } = usePaneContext();
  const modified = attributes.modified;
  const suspendPendingSave = attributes.suspendPendingSave;
  useEffect(() => {
    const identity = { serverId, workspaceId, tabId };
    setPanelInstanceAttributes(identity, { modified, suspendPendingSave });
    return () => setPanelInstanceAttributes(identity, DEFAULT_ATTRIBUTES);
  }, [modified, serverId, suspendPendingSave, tabId, workspaceId]);
}
