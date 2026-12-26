import { pluginRegistry } from "@/plugins/registry";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { InstalledPlugin } from "@/plugins/types";
import { dispatchTopOverlayKeyDown, getTopOverlayLayer } from "@/keyboard";
import { page, userEvent } from "vitest/browser";

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBottomDrawerStore, TERMINAL_DRAWER_TAB_ID } from "@/stores/bottom-drawer-store";
import { BottomActivitySheet } from "./bottom-activity-sheet";

vi.mock("lucide-react-native", async (load) => {
  const Icon = ({ size, color }: { size: number; color: string }) => (
    <svg width={size} height={size} stroke={color} />
  );
  return { ...(await load<typeof import("lucide-react-native")>()), Terminal: Icon, Blocks: Icon };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const container = { height: 720, flex: 1, flexDirection: "column" as const };
const canvas = { flex: 1, minHeight: 0 };
const dock = { tabId: "tab-term-1", terminalId: "term-1" };
const target = { height: 180 };
const host = document.createElement("div");
host.style.position = "relative";
host.style.width = "1000px";
host.style.height = "720px";
document.body.appendChild(host);
const root = createRoot(host);

afterEach(async () => {
  await act(async () => root.render(null));
  useBottomDrawerStore.setState({ byWorkspace: {}, height: 320 });
  vi.restoreAllMocks();
});

describe("BottomActivitySheet", () => {
  it("stays closed by default, defaults to terminal with auto-creation on open, avoids top white inset border, and docks/closes cleanly", async () => {
    const onCreateDrawerTerminal = vi.fn();
    const onCloseDrawerTerminal = vi.fn();
    const onDockOpenTerminal = vi.fn();
    const onPopOutTarget = vi.fn();
    const onOpenWorkspaceFile = vi.fn();

    const renderSheet = (isCreatingTerminal?: boolean) =>
      act(async () => {
        root.render(
          <View style={container}>
            <View testID="main-canvas" style={canvas} />
            <BottomActivitySheet
              workspaceKey="host-1:ws-1"
              serverId="host-1"
              workspaceId="ws-1"
              workspaceDirectory="/tmp/demo"
              activeAgentId={null}
              isCreatingTerminal={isCreatingTerminal}
              drawerTerminalIds={[]}
              dockableOpenTerminal={dock}
              maxContainerHeight={720}
              isWorkspaceFocused
              onCreateDrawerTerminal={onCreateDrawerTerminal}
              onCloseDrawerTerminal={onCloseDrawerTerminal}
              onDockOpenTerminal={onDockOpenTerminal}
              onPopOutTarget={onPopOutTarget}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
            />
          </View>,
        );
      });

    await renderSheet();
    // Quiet by default: sheet is not rendered and main canvas gets the full 720px.
    expect(host.querySelector('[data-testid="workspace-bottom-activity-sheet"]')).toBeNull();
    const canvasFullHeight = host
      .querySelector('[data-testid="main-canvas"]')!
      .getBoundingClientRect().height;
    expect(canvasFullHeight).toBe(720);
    expect(onCreateDrawerTerminal).not.toHaveBeenCalled();

    // Opening without an explicit tab defaults to terminal and auto-creates one immediately.
    await act(async () => {
      useBottomDrawerStore.getState().toggle("host-1:ws-1");
    });

    expect(useBottomDrawerStore.getState().byWorkspace["host-1:ws-1"]?.activeTabId).toBe(
      TERMINAL_DRAWER_TAB_ID,
    );
    expect(onCreateDrawerTerminal).toHaveBeenCalledTimes(1);

    const sheet = host.querySelector<HTMLElement>(
      '[data-testid="workspace-bottom-activity-sheet"]',
    );
    const slot = host.querySelector<HTMLElement>('[data-testid="workspace-bottom-activity-slot"]');
    expect(sheet).not.toBeNull();
    expect(slot).not.toBeNull();
    expect(
      host.querySelector('[data-testid="workspace-bottom-sheet-resize-handle"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="workspace-bottom-sheet-terminal-tab"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="workspace-bottom-sheet-terminal-loading"]'),
    ).not.toBeNull();

    // No top white inset hairline; transparent dock slot; real CSS transitions; smooth floating card.
    const sheetStyle = getComputedStyle(sheet!);
    const slotStyle = getComputedStyle(slot!);
    const single = host.querySelector<HTMLElement>(
      '[data-testid="workspace-bottom-sheet-terminal-tab"]',
    )!;
    expect(getComputedStyle(single).paddingLeft).toBe("8px");
    expect(getComputedStyle(single).paddingRight).toBe("8px");
    expect(sheetStyle.borderRadius).toBe("16px");
    expect(sheetStyle.boxShadow).not.toBe("none");
    expect(sheetStyle.boxShadow).not.toContain("inset");
    expect(slotStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(slotStyle.transitionProperty).toContain("height");
    expect(slotStyle.transitionDuration).not.toBe("0s");
    expect(sheetStyle.transitionProperty).toContain("transform");

    const hostRect = host.getBoundingClientRect();
    await expect
      .poll(() => {
        const rect = sheet!.getBoundingClientRect();
        return {
          leftInset: Math.round(rect.left - hostRect.left),
          rightInset: Math.round(hostRect.right - rect.right),
          bottomInset: Math.round(hostRect.bottom - rect.bottom),
        };
      })
      .toEqual({ leftInset: 12, rightInset: 12, bottomInset: 10 });

    // Flex sibling pushes main canvas upward smoothly instead of covering it.
    const canvasShrunkHeight = host
      .querySelector('[data-testid="main-canvas"]')!
      .getBoundingClientRect().height;
    expect(canvasShrunkHeight).toBeLessThan(canvasFullHeight);
    expect(canvasShrunkHeight).toBeGreaterThan(250);

    await renderSheet(true);
    await renderSheet(false);
    expect(
      host.querySelector('[data-testid="workspace-bottom-sheet-terminal-loading"]'),
    ).toBeNull();
    expect(onCreateDrawerTerminal).toHaveBeenCalledTimes(1);
    await act(async () =>
      host
        .querySelector<HTMLElement>('[data-testid="workspace-bottom-sheet-new-terminal"]')!
        .click(),
    );
    expect(onCreateDrawerTerminal).toHaveBeenCalledTimes(2);

    // Docking an open terminal tab works from the header action.
    const dockButton = host.querySelector<HTMLElement>(
      '[data-testid="workspace-bottom-sheet-dock-terminal"]',
    );
    expect(dockButton).not.toBeNull();
    await act(async () => {
      dockButton!.click();
    });
    expect(onDockOpenTerminal).toHaveBeenCalledWith("tab-term-1", "term-1");

    // Close button collapses the floating sheet smoothly and restores full canvas height.
    const closeButton = host.querySelector<HTMLElement>(
      '[data-testid="workspace-bottom-sheet-close"]',
    );
    expect(closeButton).not.toBeNull();
    await act(async () => {
      closeButton!.click();
    });
    await expect
      .poll(() => host.querySelector('[data-testid="workspace-bottom-activity-sheet"]'))
      .toBeNull();
    expect(host.querySelector('[data-testid="main-canvas"]')!.getBoundingClientRect().height).toBe(
      720,
    );
  });
});

vi.mock("@/components/terminal-pane", () => ({
  TerminalPane: ({ terminalId }: { terminalId: string }) => <div data-terminal={terminalId} />,
}));
vi.mock("@/plugins/installation-provider", () => ({
  usePluginInstallationServerId: () => undefined,
  usePluginInstallationServerIdBridge: () => null,
  PluginInstallationProvider: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock("@/plugins/host-navigation", () => ({ usePluginHostNavigation: () => ({}) }));
it("resizes, switches and releases terminal tabs, and reserves Escape for the plugin panel", async () => {
  const runtime = getHostRuntimeStore();
  vi.spyOn(runtime, "getSnapshot").mockReturnValue({ client: {} } as ReturnType<
    typeof runtime.getSnapshot
  >);
  const plugins = ["host-1", "host-2"].map((serverId) => ({
    serverId,
    id: "example",
    i18n: { resolve: (title: string) => title },
    workspacePanels: [
      {
        id: "details",
        title: "Details",
        icon: "Blocks",
        context: "agent",
        locations: ["drawer", "workspace"],
        Component: ({ agentId }: { agentId: string }) => <div data-agent={agentId} />,
      },
    ],
  }));
  const drawerOnly = {
    ...plugins[0]!,
    id: "drawer-only",
    workspacePanels: [{ ...plugins[0]!.workspacePanels[0]!, locations: ["drawer"] }],
  };
  plugins.push(drawerOnly);
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins as unknown as InstalledPlugin[]);
  const key = "host-1:ws-1";
  const store = useBottomDrawerStore.getState();
  const onPopOutTarget = vi.fn();
  const onCloseDrawerTerminal = vi.fn();
  const find = (id: string) =>
    host.querySelector<HTMLElement>(`[data-testid="workspace-bottom-sheet-${id}"]`)!;
  const click = (id: string) => act(async () => find(id).click());
  const escape = () => dispatchTopOverlayKeyDown(new KeyboardEvent("keydown", { key: "Escape" }));
  const props = {
    workspaceKey: key,
    serverId: "host-1",
    workspaceId: "ws-1",
    workspaceDirectory: "/tmp/demo",
    activeAgentId: "agent",
    drawerTerminalIds: ["a", "b"],
    dockableOpenTerminal: null,
    maxContainerHeight: 720,
    isWorkspaceFocused: true,
    onCreateDrawerTerminal: vi.fn(),
    onCloseDrawerTerminal,
    onDockOpenTerminal: vi.fn(),
    onPopOutTarget,
    onOpenWorkspaceFile: vi.fn(),
  };
  await act(async () => {
    store.claimTerminal(key, "a");
    store.claimTerminal(key, "b");
    store.open(key);
    root.render(
      <View style={container}>
        <div data-testid="drag-target" style={target} />
        <BottomActivitySheet {...props} />
      </View>,
    );
  });
  await expect
    .poll(() => host.querySelector("[data-terminal]")?.getAttribute("data-terminal"))
    .toBe("b");
  expect(escape()).toBe(false);
  const headerStyle = getComputedStyle(find("tabs").parentElement!);
  expect(headerStyle.paddingTop).toBe(headerStyle.paddingBottom);
  for (const id of ["terminal-a", "terminal-b", "plugin-example"]) {
    const style = getComputedStyle(find(id));
    expect(style.height).toBe("26px");
    expect(style.paddingLeft).toBe(style.paddingRight);
    expect(style.paddingLeft).toBe("8px");
    expect(getComputedStyle(find(id).lastElementChild!).lineHeight).toBe("18px");
    expect(find(id).querySelector("svg")?.getBoundingClientRect().height).toBe(14);
  }
  await page.viewport(1280, 800);
  await act(async () =>
    userEvent.dragAndDrop(
      find("resize-handle"),
      host.querySelector<HTMLElement>('[data-testid="drag-target"]')!,
    ),
  );
  expect(useBottomDrawerStore.getState().height).toBeGreaterThan(320);
  await click("terminal-a");
  expect(useBottomDrawerStore.getState().byWorkspace[key]?.activeTerminalId).toBe("a");
  await click("close-terminal-b");
  expect(onCloseDrawerTerminal).toHaveBeenCalledWith("b");
  await click("plugin-drawer-only");
  expect(host.querySelector('[data-testid="workspace-bottom-sheet-pop-out"]')).toBeNull();
  await click("plugin-example");
  expect(
    host.querySelectorAll('[data-testid="workspace-bottom-sheet-plugin-example"]'),
  ).toHaveLength(1);
  expect(host.querySelector("[data-agent]")?.getAttribute("data-agent")).toBe("agent");
  expect(getTopOverlayLayer()).toBe(15);
  await act(async () => {
    expect(escape()).toBe(true);
  });
  expect(useBottomDrawerStore.getState().byWorkspace[key]?.open).toBe(false);
  await act(async () => store.open(key));
  await click("pop-out");
  expect(onPopOutTarget).toHaveBeenCalledWith({
    kind: "plugin",
    pluginId: "example",
    panelId: "details",
    context: "agent",
    agentId: "agent",
  });
  await act(async () => store.open(key, TERMINAL_DRAWER_TAB_ID));
  await click("pop-out");
  expect(onPopOutTarget).toHaveBeenCalledWith({ kind: "terminal", terminalId: "a" });
  expect(useBottomDrawerStore.getState().byWorkspace[key]?.claimedTerminalIds).toEqual(["b"]);
});
