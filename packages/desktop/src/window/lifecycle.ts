import { type BrowserWindow, powerMonitor, systemPreferences } from "electron";

export const WINDOW_LIFECYCLE_IPC_CHANNEL = "paseo:window:lifecycle";
export const WINDOW_LIFECYCLE_GET_IPC_CHANNEL = "paseo:window:getLifecycleState";

const MAC_WINDOW_OCCLUSION_NOTIFICATION = "NSWindowDidChangeOcclusionStateNotification";
const OCCLUSION_RECHECK_DELAY_MS = 16;

export interface DesktopWindowLifecycleState {
  focused: boolean;
  visible: boolean;
  minimized: boolean;
  occluded: boolean;
  screenLocked: boolean;
}

export interface WindowLifecycleSample {
  focused: boolean;
  visible: boolean;
  minimized: boolean;
  frameVisibilityState: string | null;
  screenLocked: boolean;
}

export type WindowLifecycleEventName = "focus" | "blur" | "show" | "hide" | "minimize" | "restore";

const WINDOW_LIFECYCLE_EVENTS: readonly WindowLifecycleEventName[] = [
  "focus",
  "blur",
  "show",
  "hide",
  "minimize",
  "restore",
];

export interface WindowLifecycleTarget {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  getMainFrameVisibilityState(): string | null;
  on(event: WindowLifecycleEventName, listener: () => void): void;
  off(event: WindowLifecycleEventName, listener: () => void): void;
  onceClosed(listener: () => void): void;
  sendLifecycleState(state: DesktopWindowLifecycleState): void;
}

export interface WindowLifecyclePowerMonitorPort {
  on(event: "lock-screen" | "unlock-screen" | "suspend" | "resume", listener: () => void): void;
  off(event: "lock-screen" | "unlock-screen" | "suspend" | "resume", listener: () => void): void;
}

export interface WindowLifecycleOcclusionPort {
  subscribe(listener: () => void): () => void;
}

export interface WindowLifecycleSchedulerPort {
  scheduleDeferredCheck(callback: () => void): () => void;
}

export interface WindowLifecycleTracker {
  getState(): DesktopWindowLifecycleState;
  dispose(): void;
}

export interface CreateWindowLifecycleTrackerInput {
  target: WindowLifecycleTarget;
  powerMonitor: WindowLifecyclePowerMonitorPort;
  occlusion: WindowLifecycleOcclusionPort;
  scheduler: WindowLifecycleSchedulerPort;
}

export function areWindowLifecycleStatesEqual(
  left: DesktopWindowLifecycleState,
  right: DesktopWindowLifecycleState,
): boolean {
  return (
    left.focused === right.focused &&
    left.visible === right.visible &&
    left.minimized === right.minimized &&
    left.occluded === right.occluded &&
    left.screenLocked === right.screenLocked
  );
}

export function deriveWindowLifecycleState(
  sample: WindowLifecycleSample,
): DesktopWindowLifecycleState {
  const canBeFocused = sample.visible && !sample.minimized && !sample.screenLocked;
  const focused = sample.focused && canBeFocused;
  const frameHidden =
    sample.frameVisibilityState !== null && sample.frameVisibilityState !== "visible";
  const occluded = sample.visible && !sample.minimized && !focused && frameHidden;

  return {
    focused,
    visible: sample.visible,
    minimized: sample.minimized,
    occluded,
    screenLocked: sample.screenLocked,
  };
}

export function createWindowLifecycleTracker(
  input: CreateWindowLifecycleTrackerInput,
): WindowLifecycleTracker {
  let screenLocked = false;
  let disposed = false;
  let cancelDeferredCheck: (() => void) | null = null;

  function sampleCurrentState(): DesktopWindowLifecycleState {
    if (input.target.isDestroyed()) {
      return {
        focused: false,
        visible: false,
        minimized: false,
        occluded: false,
        screenLocked,
      };
    }

    return deriveWindowLifecycleState({
      focused: input.target.isFocused(),
      visible: input.target.isVisible(),
      minimized: input.target.isMinimized(),
      frameVisibilityState: input.target.getMainFrameVisibilityState(),
      screenLocked,
    });
  }

  let currentState = sampleCurrentState();

  function clearDeferredCheck(): void {
    if (cancelDeferredCheck !== null) {
      cancelDeferredCheck();
      cancelDeferredCheck = null;
    }
  }

  function publishIfChanged(): void {
    if (disposed || input.target.isDestroyed()) {
      return;
    }
    const nextState = sampleCurrentState();
    if (areWindowLifecycleStatesEqual(currentState, nextState)) {
      return;
    }
    currentState = nextState;
    input.target.sendLifecycleState(nextState);
  }

  function handleWindowEvent(): void {
    publishIfChanged();
  }

  function handleScreenLocked(): void {
    screenLocked = true;
    publishIfChanged();
  }

  function handleScreenUnlocked(): void {
    screenLocked = false;
    publishIfChanged();
  }

  function handleOcclusionNotification(): void {
    publishIfChanged();
    clearDeferredCheck();
    if (disposed || input.target.isDestroyed()) {
      return;
    }
    // AppKit posts NSWindowDidChangeOcclusionStateNotification before Chromium finishes
    // propagating visibilityState to WebFrameMain, so re-sample on the next frame tick.
    cancelDeferredCheck = input.scheduler.scheduleDeferredCheck(() => {
      cancelDeferredCheck = null;
      publishIfChanged();
    });
  }

  for (const event of WINDOW_LIFECYCLE_EVENTS) {
    input.target.on(event, handleWindowEvent);
  }
  input.powerMonitor.on("lock-screen", handleScreenLocked);
  input.powerMonitor.on("suspend", handleScreenLocked);
  input.powerMonitor.on("unlock-screen", handleScreenUnlocked);
  input.powerMonitor.on("resume", handleScreenUnlocked);
  const unsubscribeOcclusion = input.occlusion.subscribe(handleOcclusionNotification);

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    clearDeferredCheck();
    for (const event of WINDOW_LIFECYCLE_EVENTS) {
      input.target.off(event, handleWindowEvent);
    }
    input.powerMonitor.off("lock-screen", handleScreenLocked);
    input.powerMonitor.off("suspend", handleScreenLocked);
    input.powerMonitor.off("unlock-screen", handleScreenUnlocked);
    input.powerMonitor.off("resume", handleScreenUnlocked);
    unsubscribeOcclusion();
  }

  input.target.onceClosed(dispose);

  return {
    getState() {
      return currentState;
    },
    dispose,
  };
}

const trackersByWindow = new WeakMap<BrowserWindow, WindowLifecycleTracker>();

function createElectronWindowTarget(win: BrowserWindow): WindowLifecycleTarget {
  return {
    isDestroyed: () => win.isDestroyed(),
    isFocused: () => win.isFocused(),
    isVisible: () => win.isVisible(),
    isMinimized: () => win.isMinimized(),
    getMainFrameVisibilityState() {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        return null;
      }
      return win.webContents.mainFrame.visibilityState;
    },
    on(event, listener) {
      switch (event) {
        case "focus":
          win.on("focus", listener);
          break;
        case "blur":
          win.on("blur", listener);
          break;
        case "show":
          win.on("show", listener);
          break;
        case "hide":
          win.on("hide", listener);
          break;
        case "minimize":
          win.on("minimize", listener);
          break;
        case "restore":
          win.on("restore", listener);
          break;
      }
    },
    off(event, listener) {
      switch (event) {
        case "focus":
          win.off("focus", listener);
          break;
        case "blur":
          win.off("blur", listener);
          break;
        case "show":
          win.off("show", listener);
          break;
        case "hide":
          win.off("hide", listener);
          break;
        case "minimize":
          win.off("minimize", listener);
          break;
        case "restore":
          win.off("restore", listener);
          break;
      }
    },
    onceClosed(listener) {
      win.once("closed", listener);
    },
    sendLifecycleState(state) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        return;
      }
      win.webContents.send(WINDOW_LIFECYCLE_IPC_CHANNEL, state);
    },
  };
}

function createElectronOcclusionPort(): WindowLifecycleOcclusionPort {
  if (process.platform !== "darwin") {
    return {
      subscribe: () => () => {},
    };
  }
  return {
    subscribe(listener) {
      const subscriptionId = systemPreferences.subscribeLocalNotification(
        MAC_WINDOW_OCCLUSION_NOTIFICATION,
        () => {
          listener();
        },
      );
      return () => {
        systemPreferences.unsubscribeLocalNotification(subscriptionId);
      };
    },
  };
}

const ELECTRON_SCHEDULER: WindowLifecycleSchedulerPort = {
  scheduleDeferredCheck(callback) {
    const timer = setTimeout(callback, OCCLUSION_RECHECK_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  },
};

export function setupWindowLifecycleEvents(win: BrowserWindow): WindowLifecycleTracker {
  const existing = trackersByWindow.get(win);
  if (existing) {
    return existing;
  }

  const tracker = createWindowLifecycleTracker({
    target: createElectronWindowTarget(win),
    powerMonitor,
    occlusion: createElectronOcclusionPort(),
    scheduler: ELECTRON_SCHEDULER,
  });
  trackersByWindow.set(win, tracker);
  return tracker;
}

export function getWindowLifecycleState(win: BrowserWindow): DesktopWindowLifecycleState {
  const tracker = trackersByWindow.get(win);
  if (tracker) {
    return tracker.getState();
  }
  if (win.isDestroyed()) {
    return {
      focused: false,
      visible: false,
      minimized: false,
      occluded: false,
      screenLocked: false,
    };
  }
  return deriveWindowLifecycleState({
    focused: win.isFocused(),
    visible: win.isVisible(),
    minimized: win.isMinimized(),
    frameVisibilityState: win.webContents.isDestroyed()
      ? null
      : win.webContents.mainFrame.visibilityState,
    screenLocked: false,
  });
}
