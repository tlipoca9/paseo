import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobilePanelsProvider } from "./provider";
import { MobilePanelOverlay } from "./presentation";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const host = document.createElement("div");
host.style.width = "1000px";
host.style.height = "600px";
document.body.appendChild(host);
const root = createRoot(host);

afterEach(async () => {
  await act(async () => root.render(null));
});

const dummyGesture = Gesture.Pan().enabled(false);

describe("MobilePanelOverlay desktop dock motion", () => {
  it("transitions smoothly from width 0 to dockWidth on open and collapses to hidden on close", async () => {
    const renderDock = (dockVisible: boolean) => (
      <MobilePanelsProvider>
        <View style={{ flexDirection: "row", width: 1000, height: 600 }}>
          <MobilePanelOverlay
            panel="agent-list"
            presentation="dock"
            dockVisible={dockVisible}
            dockWidth={260}
            closeGesture={dummyGesture}
          >
            <View testID="sidebar-inner" style={{ width: 260, height: 600 }} />
          </MobilePanelOverlay>
          <View style={{ flex: 1 }} />
        </View>
      </MobilePanelsProvider>
    );

    await act(async () => {
      root.render(renderDock(false));
    });

    const dockEl = () => host.querySelector<HTMLElement>('[data-paseo-dock-panel="left"]');
    expect(dockEl()).not.toBeNull();
    expect(getComputedStyle(dockEl()!).display).toBe("none");

    // Open dock: transitions to full 260px and settles in "open" phase.
    await act(async () => {
      root.render(renderDock(true));
    });

    await expect
      .poll(() => ({
        phase: dockEl()?.getAttribute("data-paseo-dock-phase"),
        width: Math.round(dockEl()?.getBoundingClientRect().width ?? 0),
      }))
      .toEqual({ phase: "open", width: 260 });

    // Close dock: immediately starts real CSS width/opacity transition before hiding cleanly.
    await act(async () => {
      root.render(renderDock(false));
    });

    const closingStyle = getComputedStyle(dockEl()!);
    expect(closingStyle.transitionProperty).toContain("width");
    expect(closingStyle.transitionDuration).not.toBe("0s");

    await expect
      .poll(() => ({
        phase: dockEl()?.getAttribute("data-paseo-dock-phase"),
        display: getComputedStyle(dockEl()!).display,
      }))
      .toEqual({ phase: "closed", display: "none" });
  });
});
