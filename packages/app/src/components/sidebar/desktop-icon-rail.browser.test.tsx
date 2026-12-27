import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { pluginRegistry } from "@/plugins/registry";
import { SidebarRow, SidebarSeparator } from "@/plugins/sidebar-items/kit";
import type { InstalledPlugin } from "@/plugins/types";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DesktopIconRail } from "./desktop-icon-rail";

const navigation = vi.hoisted(() => ({ push: vi.fn(), back: vi.fn() }));
const mockSidebarNavItems = vi.hoisted(() => ({
  current: [
    { key: "plugin:paseo-board:bot", visible: true },
    { key: "plugin:paseo-board:board", visible: true },
    { key: "plugin:paseo-board:hidden", visible: false },
    { key: "new-workspace", visible: true },
    { key: "search", visible: true },
    { key: "history", visible: true },
    { key: "schedules", visible: true },
  ],
}));
vi.mock("@/hooks/use-settings", () => ({
  useAppSettings: () => ({
    settings: { sidebarNavItems: mockSidebarNavItems.current, sidebarFooterItems: [] },
    updateSettings: vi.fn(),
  }),
}));
vi.mock("expo-router", async (load) => ({
  ...(await load<typeof import("expo-router")>()),
  router: { push: navigation.push },
  usePathname: () => "/sessions",
  useGlobalSearchParams: () => ({}),
}));
vi.mock("@/navigation/return-to-workspace", () => ({ returnToWorkspaceOrBack: navigation.back }));
vi.mock("@/hooks/use-shortcut-keys", () => ({ useShortcutKeys: () => null }));
vi.mock("@/hosts/add-host", () => ({ useAddHost: () => vi.fn() }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getState: () => ({ hosts: new Map() }),
    getHosts: () => [{ serverId: "b", label: "Local" }],
    subscribeHosts: () => () => {},
    subscribeHostList: () => () => {},
    subscribeAll: () => () => {},
    getSnapshot: () => ({ connectionStatus: "online", client: null }),
    subscribeSnapshot: () => () => {},
    subscribe: () => () => {},
    acquireDirectoryDemand: () => () => {},
  }),
  isHostRuntimeConnected: () => true,
  isHostRuntimeDirectoryLoading: () => false,
  useHosts: () => [{ serverId: "b", label: "Local" }],
  useHostRuntimeClient: () => ({}),
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeConnectionStatuses: () => ({}),
  useHostRuntimeSnapshot: () => null,
  useHostRuntimeLastError: () => null,
  useHostRuntimeHelloRejection: () => null,
  useHostRuntimeAgentDirectoryStatus: () => "ready",
  useHostRuntimeIsDirectoryLoading: () => false,
  useHostRegistryStatus: () => "ready",
  useHostRegistryLoaded: () => true,
  useHostConfirmation: () => null,
  useHostMutations: () => ({}),
}));
vi.mock("@/plugins/lucide-catalog", () => {
  const Icon = ({ size, color }: { size: number; color: string }) => (
    <svg width={size} height={size} stroke={color} />
  );
  return {
    getLucideCatalog: () => ({ Bot: Icon, Kanban: Icon }),
  };
});
vi.mock("@/contexts/toast-context", () => ({
  ToastApiProvider: ({ children }: React.PropsWithChildren) => children,
  ToastProvider: ({ children }: React.PropsWithChildren) => children,
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@/usage", () => ({
  UsageSidebarRoot: ({ children }: React.PropsWithChildren) => children,
  useOpenSidebarUsage: () => vi.fn(),
}));
vi.mock("@/components/hosts/host-picker", () => ({
  HostPicker: ({ children }: React.PropsWithChildren) => children,
}));

vi.mock("lucide-react-native", async (load) => {
  const Icon = ({ size, color }: { size: number; color: string }) => (
    <svg width={size} height={size} stroke={color} />
  );
  return {
    ...(await load<typeof import("lucide-react-native")>()),
    Bot: Icon,
    CalendarClock: Icon,
    Kanban: Icon,
    CircleGauge: Icon,
    History: Icon,
    Plus: Icon,
    Search: Icon,
    Server: Icon,
    Settings: Icon,
    FolderPlus: Icon,
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const noop = () => {};
const attentionTrailing = <span>1</span>;

it("renders plugin sidebar header items in rail mode alongside builtins in configured order", async () => {
  const botPress = vi.fn();
  const BotEntry = () => (
    <SidebarRow icon="Bot" label="Bot" trailing={attentionTrailing} onPress={botPress} />
  );
  const BoardEntry = ({ openScreen }: { openScreen: (input: { screenId: string }) => void }) => {
    const handlePress = React.useCallback(() => openScreen({ screenId: "board" }), [openScreen]);
    return (
      <>
        <SidebarRow icon="Kanban" label="看板" onPress={handlePress} />
        <SidebarSeparator />
      </>
    );
  };
  const HiddenEntry = () => <SidebarRow icon="Bot" label="Hidden" onPress={noop} />;

  const plugin = {
    id: "paseo-board",
    serverId: "b",
    locale: "zh-CN",
    i18n: new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} }),
    surfaces: [{ id: "board", title: "看板" }],
    sidebarItems: {
      header: [
        { id: "bot", title: "Bot", Component: BotEntry },
        { id: "board", title: "看板", Component: BoardEntry },
        { id: "hidden", title: "Hidden", Component: HiddenEntry },
      ],
      footer: [],
    },
    legacySidebarItems: [],
    lifetime: new AbortController(),
    paseo: {
      workspaces: { ref: vi.fn() },
      agents: { ref: vi.fn() },
      projects: {},
      terminals: { ref: vi.fn() },
    },
    queryClient: new QueryClient(),
    invoke: vi.fn(),
    subscribe: vi.fn(),
    rpc: vi.fn(),
  } as unknown as InstalledPlugin;

  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue([plugin]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const find = (testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

  try {
    await act(async () => root.render(<DesktopIconRail />));

    const botButton = find("desktop-rail-plugin-paseo-board-bot")!;
    const boardButton = find("desktop-rail-plugin-paseo-board-board")!;
    const active = find("desktop-rail-history")!;
    const schedules = find("desktop-rail-schedules")!;

    expect(botButton).toBeTruthy();
    expect(boardButton).toBeTruthy();
    expect(find("desktop-rail-plugin-paseo-board-hidden")).toBeNull();

    // Respects configured order: Bot appears before Board and History.
    expect(botButton.compareDocumentPosition(boardButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(botButton.querySelector('[data-rail-attention="true"]')).toBeTruthy();
    expect(boardButton.querySelector('[data-rail-attention="true"]')).toBeNull();
    const separatorWrapper = boardButton.parentElement?.nextElementSibling as HTMLElement | null;
    const separatorLine = separatorWrapper?.firstElementChild as HTMLElement | null;
    expect(separatorLine?.getBoundingClientRect().width).toBeGreaterThan(0);

    expect(host.querySelectorAll('[data-rail-active="true"]')).toHaveLength(1);
    expect(active.dataset.railActive).toBe("true");
    expect(getComputedStyle(active).backgroundColor).not.toEqual(
      getComputedStyle(schedules).backgroundColor,
    );
    expect(active.querySelector("svg")?.getAttribute("stroke")).not.toBe(
      schedules.querySelector("svg")?.getAttribute("stroke"),
    );

    await act(async () => botButton.click());
    expect(botPress).toHaveBeenCalledTimes(1);

    await act(async () => boardButton.click());
    expect(navigation.push).toHaveBeenCalledWith("/h/b/plugin/paseo-board/surface/board");

    await act(async () => active.click());
    expect(navigation.back).toHaveBeenCalledWith({ preferredServerId: "b" });

    await act(async () => schedules.click());
    expect(navigation.push).toHaveBeenCalledWith("/schedules");
  } finally {
    await act(async () => root.unmount());
    plugin.lifetime.abort();
    host.remove();
    vi.restoreAllMocks();
  }
});
