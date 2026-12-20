import { create } from "zustand";

export const DEFAULT_BOTTOM_DRAWER_HEIGHT = 320;
export const MIN_BOTTOM_DRAWER_HEIGHT = 220;
export const MAX_BOTTOM_DRAWER_HEIGHT = 680;
export const TERMINAL_DRAWER_TAB_ID = "terminal";

export interface WorkspaceBottomDrawerState {
  open: boolean;
  activeTabId: string | null;
  claimedTerminalIds: readonly string[];
  activeTerminalId: string | null;
}

export const CLOSED_BOTTOM_DRAWER_STATE: WorkspaceBottomDrawerState = {
  open: false,
  activeTabId: TERMINAL_DRAWER_TAB_ID,
  claimedTerminalIds: [],
  activeTerminalId: null,
};

export function pluginDrawerTabId(pluginId: string, panelId: string): string {
  return `plugin:${pluginId}/${panelId}`;
}

export function normalizeDrawerTabId(pluginId: string, panelId: string): string {
  const trimmed = panelId.trim();
  if (!trimmed || trimmed === TERMINAL_DRAWER_TAB_ID) return TERMINAL_DRAWER_TAB_ID;
  if (trimmed.startsWith("plugin:")) return trimmed;
  if (trimmed.includes("/")) return `plugin:${trimmed}`;
  return pluginDrawerTabId(pluginId, trimmed);
}

export function clampBottomDrawerHeight(height: number, maxContainerHeight?: number): number {
  const dynamicMax =
    typeof maxContainerHeight === "number" && Number.isFinite(maxContainerHeight) && maxContainerHeight > 0
      ? Math.max(MIN_BOTTOM_DRAWER_HEIGHT, Math.min(MAX_BOTTOM_DRAWER_HEIGHT, Math.round(maxContainerHeight * 0.65)))
      : MAX_BOTTOM_DRAWER_HEIGHT;
  if (!Number.isFinite(height)) return DEFAULT_BOTTOM_DRAWER_HEIGHT;
  return Math.max(MIN_BOTTOM_DRAWER_HEIGHT, Math.min(dynamicMax, Math.round(height)));
}

interface BottomDrawerStoreState {
  byWorkspace: Record<string, WorkspaceBottomDrawerState>;
  height: number;
  open: (workspaceKey: string, tabId?: string) => void;
  close: (workspaceKey: string) => void;
  toggle: (workspaceKey: string, tabId?: string) => void;
  setActiveTab: (workspaceKey: string, tabId: string) => void;
  claimTerminal: (workspaceKey: string, terminalId: string) => void;
  releaseTerminal: (workspaceKey: string, terminalId: string) => void;
  setActiveTerminal: (workspaceKey: string, terminalId: string | null) => void;
  setHeight: (height: number, maxContainerHeight?: number) => void;
  resetWorkspace: (workspaceKey: string) => void;
}

export const useBottomDrawerStore = create<BottomDrawerStoreState>((set) => ({
  byWorkspace: {},
  height: DEFAULT_BOTTOM_DRAWER_HEIGHT,

  open(workspaceKey, tabId) {
    if (!workspaceKey) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey] ?? CLOSED_BOTTOM_DRAWER_STATE;
      const nextActiveTabId = tabId ?? current.activeTabId ?? TERMINAL_DRAWER_TAB_ID;
      if (current.open && current.activeTabId === nextActiveTabId) {
        return state;
      }
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: { ...current, open: true, activeTabId: nextActiveTabId },
        },
      };
    });
  },

  close(workspaceKey) {
    if (!workspaceKey) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey];
      if (!current || !current.open) return state;
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: { ...current, open: false },
        },
      };
    });
  },

  toggle(workspaceKey, tabId) {
    if (!workspaceKey) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey] ?? CLOSED_BOTTOM_DRAWER_STATE;
      if (current.open) {
        if (tabId && current.activeTabId !== tabId) {
          return {
            byWorkspace: {
              ...state.byWorkspace,
              [workspaceKey]: { ...current, open: true, activeTabId: tabId },
            },
          };
        }
        return {
          byWorkspace: {
            ...state.byWorkspace,
            [workspaceKey]: { ...current, open: false },
          },
        };
      }
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: {
            ...current,
            open: true,
            activeTabId: tabId ?? current.activeTabId ?? TERMINAL_DRAWER_TAB_ID,
          },
        },
      };
    });
  },

  setActiveTab(workspaceKey, tabId) {
    if (!workspaceKey || !tabId) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey] ?? CLOSED_BOTTOM_DRAWER_STATE;
      if (current.activeTabId === tabId) return state;
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: { ...current, activeTabId: tabId },
        },
      };
    });
  },

  claimTerminal(workspaceKey, terminalId) {
    if (!workspaceKey || !terminalId) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey] ?? CLOSED_BOTTOM_DRAWER_STATE;
      const claimedTerminalIds = current.claimedTerminalIds.includes(terminalId)
        ? current.claimedTerminalIds
        : [...current.claimedTerminalIds, terminalId];
      if (claimedTerminalIds === current.claimedTerminalIds && current.activeTerminalId === terminalId) {
        return state;
      }
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: { ...current, claimedTerminalIds, activeTerminalId: terminalId },
        },
      };
    });
  },

  releaseTerminal(workspaceKey, terminalId) {
    if (!workspaceKey || !terminalId) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey];
      if (!current) return state;
      const nextClaimed = current.claimedTerminalIds.filter((id) => id !== terminalId);
      const nextActive =
        current.activeTerminalId === terminalId ? (nextClaimed.at(-1) ?? null) : current.activeTerminalId;
      if (
        nextClaimed.length === current.claimedTerminalIds.length &&
        nextActive === current.activeTerminalId
      ) {
        return state;
      }
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: {
            ...current,
            claimedTerminalIds: nextClaimed,
            activeTerminalId: nextActive,
          },
        },
      };
    });
  },

  setActiveTerminal(workspaceKey, terminalId) {
    if (!workspaceKey) return;
    set((state) => {
      const current = state.byWorkspace[workspaceKey] ?? CLOSED_BOTTOM_DRAWER_STATE;
      if (current.activeTerminalId === terminalId) return state;
      return {
        byWorkspace: {
          ...state.byWorkspace,
          [workspaceKey]: { ...current, activeTerminalId: terminalId },
        },
      };
    });
  },

  setHeight(height, maxContainerHeight) {
    const nextHeight = clampBottomDrawerHeight(height, maxContainerHeight);
    set((state) => (state.height === nextHeight ? state : { height: nextHeight }));
  },

  resetWorkspace(workspaceKey) {
    if (!workspaceKey) return;
    set((state) => {
      if (!(workspaceKey in state.byWorkspace)) return state;
      const next = { ...state.byWorkspace };
      delete next[workspaceKey];
      return { byWorkspace: next };
    });
  },
}));
