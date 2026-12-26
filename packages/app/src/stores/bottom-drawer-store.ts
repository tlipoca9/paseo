import { create } from "zustand";
import { combine } from "zustand/middleware";

export const DEFAULT_BOTTOM_DRAWER_HEIGHT = 320;
export const MIN_BOTTOM_DRAWER_HEIGHT = 220;
export const MAX_BOTTOM_DRAWER_HEIGHT = 680;
export const TERMINAL_DRAWER_TAB_ID = "terminal";

export type WorkspaceBottomDrawerState = typeof CLOSED_BOTTOM_DRAWER_STATE;
export const CLOSED_BOTTOM_DRAWER_STATE = {
  open: false,
  activeTabId: TERMINAL_DRAWER_TAB_ID as string | null,
  claimedTerminalIds: [] as readonly string[],
  activeTerminalId: null as string | null,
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

export function clampBottomDrawerHeight(height: number, container = 0) {
  if (!Number.isFinite(height)) return DEFAULT_BOTTOM_DRAWER_HEIGHT;
  const max = container > 0 ? Math.round(container * 0.65) : MAX_BOTTOM_DRAWER_HEIGHT;
  return Math.max(
    MIN_BOTTOM_DRAWER_HEIGHT,
    Math.min(Math.round(height), MAX_BOTTOM_DRAWER_HEIGHT, max),
  );
}

type Drawer = WorkspaceBottomDrawerState;
const initial = { byWorkspace: {} as Record<string, Drawer>, height: DEFAULT_BOTTOM_DRAWER_HEIGHT };
export const useBottomDrawerStore = create(
  combine(initial, (set, get) => {
    const read = (key: string) => get().byWorkspace[key] ?? CLOSED_BOTTOM_DRAWER_STATE;
    function update(key: string, patch: Partial<Drawer>) {
      const current = read(key);
      if (!key || !(Object.keys(patch) as (keyof Drawer)[]).some((k) => current[k] !== patch[k]))
        return;
      set({ byWorkspace: { ...get().byWorkspace, [key]: { ...current, ...patch } } });
    }
    function open(key: string, tab?: string) {
      const activeTabId = tab ?? read(key).activeTabId ?? TERMINAL_DRAWER_TAB_ID;
      update(key, { open: true, activeTabId });
    }
    const close = (key: string) => update(key, { open: false });
    return {
      open,
      close,
      toggle(key: string, tab?: string) {
        const current = read(key);
        if (current.open && (!tab || tab === current.activeTabId)) close(key);
        else open(key, tab);
      },
      setActiveTab(key: string, activeTabId: string) {
        if (activeTabId) update(key, { activeTabId });
      },
      setActiveTerminal(key: string, activeTerminalId: string | null) {
        update(key, { activeTerminalId });
      },
      claimTerminal(key: string, id: string) {
        if (!id) return;
        const ids = read(key).claimedTerminalIds;
        update(key, {
          claimedTerminalIds: ids.includes(id) ? ids : [...ids, id],
          activeTerminalId: id,
        });
      },
      releaseTerminal(key: string, id: string) {
        if (!id) return;
        const { claimedTerminalIds: ids, activeTerminalId } = read(key);
        const rest = ids.includes(id) ? ids.filter((value) => value !== id) : ids;
        update(key, {
          claimedTerminalIds: rest,
          activeTerminalId: activeTerminalId === id ? (rest.at(-1) ?? null) : activeTerminalId,
        });
      },
      setHeight(value: number, container?: number) {
        const height = clampBottomDrawerHeight(value, container);
        if (get().height !== height) set({ height });
      },
      resetWorkspace(key: string) {
        if (!key || !get().byWorkspace[key]) return;
        const { [key]: _removed, ...byWorkspace } = get().byWorkspace;
        set({ byWorkspace });
      },
    };
  }),
);
