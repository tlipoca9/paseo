import { pluginRegistry } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DesktopIconRail } from "./desktop-icon-rail";

const navigation = vi.hoisted(() => ({ push: vi.fn(), back: vi.fn() }));
vi.mock("expo-router", async (load) => ({
  ...(await load<typeof import("expo-router")>()),
  router: { push: navigation.push },
  usePathname: () => "/sessions",
}));
vi.mock("@/navigation/return-to-workspace", () => ({ returnToWorkspaceOrBack: navigation.back }));
vi.mock("@/hooks/use-shortcut-keys", () => ({ useShortcutKeys: () => null }));
vi.mock("@/hosts/add-host", () => ({ useAddHost: () => vi.fn() }));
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
    CalendarClock: Icon,
    Kanban: Icon,
    CircleGauge: Icon,
    History: Icon,
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("marks only the current destination and routes back to the host with a Board screen", async () => {
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue([
    { id: "paseo-board", serverId: "a", surfaces: [] },
    { id: "paseo-board", serverId: "b", surfaces: [{ id: "board" }] },
  ] as InstalledPlugin[]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const find = (id: string) =>
    host.querySelector<HTMLElement>(`[data-testid="desktop-rail-${id}"]`)!;
  try {
    await act(async () => root.render(<DesktopIconRail />));
    const active = find("history");
    expect(host.querySelectorAll('[data-rail-active="true"]')).toHaveLength(1);
    expect(active.dataset.railActive).toBe("true");
    expect(getComputedStyle(active).backgroundColor).not.toEqual(
      getComputedStyle(find("schedules")).backgroundColor,
    );
    expect(active.querySelector("svg")?.getAttribute("stroke")).not.toBe(
      find("schedules").querySelector("svg")?.getAttribute("stroke"),
    );
    await act(async () => active.click());
    expect(navigation.back).toHaveBeenCalledWith({ preferredServerId: "b" });
    await act(async () => find("board").click());
    expect(navigation.push).toHaveBeenCalledWith("/h/b/plugin/paseo-board/surface/board");
    await act(async () => find("schedules").click());
    expect(navigation.push).toHaveBeenCalledWith("/schedules");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});
