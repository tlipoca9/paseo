import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBottomDrawerStore, TERMINAL_DRAWER_TAB_ID } from "@/stores/bottom-drawer-store";
import { BottomActivitySheet } from "./bottom-activity-sheet";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const host = document.createElement("div");
host.style.position = "relative";
host.style.width = "1000px";
host.style.height = "720px";
document.body.appendChild(host);
const root = createRoot(host);

afterEach(async () => {
  useBottomDrawerStore.setState({ byWorkspace: {}, height: 320 });
  await act(async () => root.render(null));
});

describe("BottomActivitySheet", () => {
  it("stays closed by default, defaults to terminal with auto-creation on open, avoids top white inset border, and docks/closes cleanly", async () => {
    const onCreateDrawerTerminal = vi.fn();
    const onCloseDrawerTerminal = vi.fn();
    const onDockOpenTerminal = vi.fn();
    const onPopOutTarget = vi.fn();
    const onOpenWorkspaceFile = vi.fn();

    await act(async () => {
      root.render(
        <View style={{ flex: 1, flexDirection: "column", height: 720 }}>
          <View testID="main-canvas" style={{ flex: 1, minHeight: 0 }} />
          <BottomActivitySheet
            workspaceKey="host-1:ws-1"
            serverId="host-1"
            workspaceId="ws-1"
            workspaceDirectory="/tmp/demo"
            activeAgentId={null}
            drawerTerminalIds={[]}
            dockableOpenTerminal={{ tabId: "tab-term-1", terminalId: "term-1" }}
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

    const sheet = host.querySelector<HTMLElement>('[data-testid="workspace-bottom-activity-sheet"]');
    const slot = host.querySelector<HTMLElement>('[data-testid="workspace-bottom-activity-slot"]');
    expect(sheet).not.toBeNull();
    expect(slot).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-bottom-sheet-resize-handle"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-bottom-sheet-terminal-tab"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-bottom-sheet-terminal-loading"]')).not.toBeNull();

    // No top white inset hairline; transparent dock slot; real CSS transitions; smooth floating card.
    const sheetStyle = getComputedStyle(sheet!);
    const slotStyle = getComputedStyle(slot!);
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
    expect(
      host.querySelector('[data-testid="main-canvas"]')!.getBoundingClientRect().height,
    ).toBe(720);
  });
});
