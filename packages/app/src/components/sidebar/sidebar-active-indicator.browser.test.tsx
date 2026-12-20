import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarActiveIndicatorHost } from "./sidebar-active-indicator";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const host = document.createElement("div");
host.style.position = "relative";
host.style.width = "260px";
host.style.height = "400px";
document.body.appendChild(host);
const root = createRoot(host);

afterEach(async () => {
  await act(async () => root.render(null));
});

function TestList({ selectedId }: { selectedId: string }) {
  return (
    <SidebarActiveIndicatorHost activeKey={selectedId} style={{ padding: 10, gap: 4 }}>
      {["ws-1", "ws-2", "ws-3"].map((id) => (
        <View
          key={id}
          testID={`row-${id}`}
          dataSet={id === selectedId ? { sidebarSelectedRow: "true" } : undefined}
          style={{ height: 36 }}
        />
      ))}
    </SidebarActiveIndicatorHost>
  );
}

describe("SidebarActiveIndicatorHost", () => {
  it("tracks the selected row position on initial mount and glides with spring transition when switching workspaces", async () => {
    await act(async () => {
      root.render(<TestList selectedId="ws-1" />);
    });

    const getIndicator = () =>
      host.querySelector<HTMLElement>('[data-testid="sidebar-active-indicator"]');

    await expect.poll(() => getIndicator()?.getBoundingClientRect().height).toBeGreaterThanOrEqual(16);
    const row1Rect = host.querySelector('[data-testid="row-ws-1"]')!.getBoundingClientRect();
    const initialIndicatorRect = getIndicator()!.getBoundingClientRect();
    expect(initialIndicatorRect.top).toBeGreaterThanOrEqual(row1Rect.top);
    expect(initialIndicatorRect.bottom).toBeLessThanOrEqual(row1Rect.bottom);

    // Switch selection to row 3 — indicator should glide vertically to row 3 with spring transition.
    await act(async () => {
      root.render(<TestList selectedId="ws-3" />);
    });

    const row3Rect = host.querySelector('[data-testid="row-ws-3"]')!.getBoundingClientRect();
    await expect
      .poll(() => {
        const rect = getIndicator()?.getBoundingClientRect();
        return rect ? rect.top >= row3Rect.top && rect.bottom <= row3Rect.bottom : false;
      })
      .toBe(true);

    expect(getComputedStyle(getIndicator()!).transitionProperty).toContain("transform");
  });
});
