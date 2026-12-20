import { beforeEach, describe, expect, it } from "vitest";
import {
  clampBottomDrawerHeight,
  DEFAULT_BOTTOM_DRAWER_HEIGHT,
  MIN_BOTTOM_DRAWER_HEIGHT,
  normalizeDrawerTabId,
  pluginDrawerTabId,
  TERMINAL_DRAWER_TAB_ID,
  useBottomDrawerStore,
} from "./bottom-drawer-store";

describe("bottom-drawer-store", () => {
  beforeEach(() => {
    useBottomDrawerStore.setState({
      byWorkspace: {},
      height: DEFAULT_BOTTOM_DRAWER_HEIGHT,
    });
  });

  it("stays closed by default and toggles cleanly per workspace", () => {
    const store = useBottomDrawerStore.getState();
    expect(store.byWorkspace["host:ws-1"]).toBeUndefined();

    store.toggle("host:ws-1");
    expect(useBottomDrawerStore.getState().byWorkspace["host:ws-1"]).toEqual({
      open: true,
      activeTabId: TERMINAL_DRAWER_TAB_ID,
      claimedTerminalIds: [],
      activeTerminalId: null,
    });

    store.toggle("host:ws-1", pluginDrawerTabId("paseo-bg-shell", "bg-tasks"));
    expect(useBottomDrawerStore.getState().byWorkspace["host:ws-1"]).toEqual({
      open: true,
      activeTabId: "plugin:paseo-bg-shell/bg-tasks",
      claimedTerminalIds: [],
      activeTerminalId: null,
    });

    store.toggle("host:ws-1", pluginDrawerTabId("paseo-bg-shell", "bg-tasks"));
    expect(useBottomDrawerStore.getState().byWorkspace["host:ws-1"]).toEqual({
      open: false,
      activeTabId: "plugin:paseo-bg-shell/bg-tasks",
      claimedTerminalIds: [],
      activeTerminalId: null,
    });
  });

  it("claims and releases drawer-owned terminals exclusively without duplicating tabs", () => {
    const store = useBottomDrawerStore.getState();
    store.claimTerminal("host:ws-1", "term-1");
    store.claimTerminal("host:ws-1", "term-2");
    expect(useBottomDrawerStore.getState().byWorkspace["host:ws-1"]).toMatchObject({
      claimedTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
    });

    store.releaseTerminal("host:ws-1", "term-2");
    expect(useBottomDrawerStore.getState().byWorkspace["host:ws-1"]).toMatchObject({
      claimedTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
    });
  });

  it("remembers the last active tab across close and reopen", () => {
    const store = useBottomDrawerStore.getState();
    store.open("host:ws-1", TERMINAL_DRAWER_TAB_ID);
    store.close("host:ws-1");
    store.open("host:ws-1");
    expect(useBottomDrawerStore.getState().byWorkspace["host:ws-1"]).toMatchObject({
      open: true,
      activeTabId: TERMINAL_DRAWER_TAB_ID,
    });
  });

  it("normalizes plugin and terminal drawer tab ids", () => {
    expect(normalizeDrawerTabId("paseo-bg-shell", "bg-tasks")).toBe(
      "plugin:paseo-bg-shell/bg-tasks",
    );
    expect(normalizeDrawerTabId("paseo-bg-shell", "other/panel")).toBe("plugin:other/panel");
    expect(normalizeDrawerTabId("paseo-bg-shell", "terminal")).toBe("terminal");
  });

  it("clamps drawer height within safe bounds relative to workspace height", () => {
    expect(clampBottomDrawerHeight(100, 900)).toBe(MIN_BOTTOM_DRAWER_HEIGHT);
    expect(clampBottomDrawerHeight(999, 600)).toBe(390);
    expect(clampBottomDrawerHeight(Number.NaN, 900)).toBe(DEFAULT_BOTTOM_DRAWER_HEIGHT);
  });
});
