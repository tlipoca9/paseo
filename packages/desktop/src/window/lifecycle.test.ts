import { describe, expect, it } from "vitest";
import {
  createWindowLifecycleTracker,
  deriveWindowLifecycleState,
  type DesktopWindowLifecycleState,
  type WindowLifecycleEventName,
  type WindowLifecycleOcclusionPort,
  type WindowLifecyclePowerMonitorPort,
  type WindowLifecycleSchedulerPort,
  type WindowLifecycleTarget,
} from "./lifecycle.js";

function createFakeWindowTarget(
  initial: {
    focused?: boolean;
    visible?: boolean;
    minimized?: boolean;
    frameVisibilityState?: string | null;
  } = {},
) {
  let destroyed = false;
  let focused = initial.focused ?? true;
  let visible = initial.visible ?? true;
  let minimized = initial.minimized ?? false;
  let frameVisibilityState: string | null = initial.frameVisibilityState ?? "visible";

  const listeners = new Map<WindowLifecycleEventName, Set<() => void>>();
  const closedListeners = new Set<() => void>();
  const sentStates: DesktopWindowLifecycleState[] = [];

  const target: WindowLifecycleTarget = {
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    isVisible: () => visible,
    isMinimized: () => minimized,
    getMainFrameVisibilityState: () => frameVisibilityState,
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    onceClosed(listener) {
      closedListeners.add(listener);
    },
    sendLifecycleState(state) {
      sentStates.push(state);
    },
  };

  function emit(event: WindowLifecycleEventName): void {
    const active = listeners.get(event);
    if (!active) {
      return;
    }
    for (const listener of Array.from(active)) {
      listener();
    }
  }

  function close(): void {
    destroyed = true;
    for (const listener of Array.from(closedListeners)) {
      listener();
    }
    closedListeners.clear();
  }

  return {
    target,
    sentStates,
    setFlags(next: {
      focused?: boolean;
      visible?: boolean;
      minimized?: boolean;
      frameVisibilityState?: string | null;
    }) {
      if (next.focused !== undefined) focused = next.focused;
      if (next.visible !== undefined) visible = next.visible;
      if (next.minimized !== undefined) minimized = next.minimized;
      if (next.frameVisibilityState !== undefined) {
        frameVisibilityState = next.frameVisibilityState;
      }
    },
    emit,
    close,
    listenerCount: (event: WindowLifecycleEventName) => listeners.get(event)?.size ?? 0,
  };
}

function createFakePowerMonitor() {
  const listeners = new Map<string, Set<() => void>>();
  const port: WindowLifecyclePowerMonitorPort = {
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
    },
  };

  return {
    port,
    emit(event: "lock-screen" | "unlock-screen" | "suspend" | "resume") {
      const active = listeners.get(event);
      if (!active) {
        return;
      }
      for (const listener of Array.from(active)) {
        listener();
      }
    },
    totalListeners() {
      let count = 0;
      for (const set of listeners.values()) {
        count += set.size;
      }
      return count;
    },
  };
}

function createFakeOcclusionPort() {
  const listeners = new Set<() => void>();
  const port: WindowLifecycleOcclusionPort = {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    port,
    emit() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
    subscriberCount: () => listeners.size,
  };
}

function createFakeScheduler() {
  const callbacks = new Set<() => void>();
  const port: WindowLifecycleSchedulerPort = {
    scheduleDeferredCheck(callback) {
      callbacks.add(callback);
      return () => {
        callbacks.delete(callback);
      };
    },
  };

  return {
    port,
    flush() {
      const pending = [...callbacks];
      callbacks.clear();
      for (const callback of pending) {
        callback();
      }
    },
    pendingCount: () => callbacks.size,
  };
}

describe("deriveWindowLifecycleState", () => {
  it("marks an unfocused visible window as occluded when its main frame is hidden", () => {
    expect(
      deriveWindowLifecycleState({
        focused: false,
        visible: true,
        minimized: false,
        frameVisibilityState: "hidden",
        screenLocked: false,
      }),
    ).toEqual({
      focused: false,
      visible: true,
      minimized: false,
      occluded: true,
      screenLocked: false,
    });
  });

  it("never marks a focused window as occluded even if frame visibility lags", () => {
    expect(
      deriveWindowLifecycleState({
        focused: true,
        visible: true,
        minimized: false,
        frameVisibilityState: "hidden",
        screenLocked: false,
      }),
    ).toEqual({
      focused: true,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });
  });

  it("clears focus when minimized, hidden, or screen-locked", () => {
    expect(
      deriveWindowLifecycleState({
        focused: true,
        visible: true,
        minimized: true,
        frameVisibilityState: "hidden",
        screenLocked: false,
      }),
    ).toEqual({
      focused: false,
      visible: true,
      minimized: true,
      occluded: false,
      screenLocked: false,
    });

    expect(
      deriveWindowLifecycleState({
        focused: true,
        visible: true,
        minimized: false,
        frameVisibilityState: "visible",
        screenLocked: true,
      }),
    ).toEqual({
      focused: false,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: true,
    });
  });
});

describe("createWindowLifecycleTracker", () => {
  it("forwards deduplicated focus, blur, minimize, restore, hide, and show transitions", () => {
    const win = createFakeWindowTarget({ focused: true, visible: true, minimized: false });
    const power = createFakePowerMonitor();
    const occlusion = createFakeOcclusionPort();
    const scheduler = createFakeScheduler();

    const tracker = createWindowLifecycleTracker({
      target: win.target,
      powerMonitor: power.port,
      occlusion: occlusion.port,
      scheduler: scheduler.port,
    });

    expect(tracker.getState()).toEqual({
      focused: true,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });
    expect(win.sentStates).toEqual([]);

    win.setFlags({ focused: false });
    win.emit("blur");
    win.emit("blur");
    expect(win.sentStates).toEqual([
      { focused: false, visible: true, minimized: false, occluded: false, screenLocked: false },
    ]);

    win.setFlags({ minimized: true, frameVisibilityState: "hidden" });
    win.emit("minimize");
    expect(win.sentStates.at(-1)).toEqual({
      focused: false,
      visible: true,
      minimized: true,
      occluded: false,
      screenLocked: false,
    });

    win.setFlags({ minimized: false, visible: true, frameVisibilityState: "visible" });
    win.emit("restore");
    expect(win.sentStates.at(-1)).toEqual({
      focused: false,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });

    win.setFlags({ visible: false, frameVisibilityState: "hidden" });
    win.emit("hide");
    expect(win.sentStates.at(-1)).toEqual({
      focused: false,
      visible: false,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });

    win.setFlags({ visible: true, focused: true, frameVisibilityState: "visible" });
    win.emit("show");
    win.emit("focus");
    expect(win.sentStates.at(-1)).toEqual({
      focused: true,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });
    expect(win.sentStates).toHaveLength(5);
  });

  it("tracks macOS occlusion notifications including deferred Chromium visibility updates", () => {
    const win = createFakeWindowTarget({ focused: false, visible: true, minimized: false });
    const power = createFakePowerMonitor();
    const occlusion = createFakeOcclusionPort();
    const scheduler = createFakeScheduler();

    createWindowLifecycleTracker({
      target: win.target,
      powerMonitor: power.port,
      occlusion: occlusion.port,
      scheduler: scheduler.port,
    });

    // AppKit fires before Chromium updates mainFrame.visibilityState.
    occlusion.emit();
    expect(win.sentStates).toEqual([]);
    expect(scheduler.pendingCount()).toBe(1);

    win.setFlags({ frameVisibilityState: "hidden" });
    scheduler.flush();
    expect(win.sentStates).toEqual([
      { focused: false, visible: true, minimized: false, occluded: true, screenLocked: false },
    ]);

    win.setFlags({ frameVisibilityState: "visible" });
    occlusion.emit();
    expect(win.sentStates.at(-1)).toEqual({
      focused: false,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });
  });

  it("forwards powerMonitor lock-screen/suspend and cleans up all listeners on window close", () => {
    const win = createFakeWindowTarget({ focused: true, visible: true, minimized: false });
    const power = createFakePowerMonitor();
    const occlusion = createFakeOcclusionPort();
    const scheduler = createFakeScheduler();

    createWindowLifecycleTracker({
      target: win.target,
      powerMonitor: power.port,
      occlusion: occlusion.port,
      scheduler: scheduler.port,
    });

    power.emit("lock-screen");
    expect(win.sentStates.at(-1)).toEqual({
      focused: false,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: true,
    });

    power.emit("unlock-screen");
    expect(win.sentStates.at(-1)).toEqual({
      focused: true,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });

    occlusion.emit();
    expect(scheduler.pendingCount()).toBe(1);

    win.close();
    expect(power.totalListeners()).toBe(0);
    expect(occlusion.subscriberCount()).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);
    expect(win.listenerCount("focus")).toBe(0);
    expect(win.listenerCount("blur")).toBe(0);
  });
});
