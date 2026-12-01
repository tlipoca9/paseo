import { useLayoutEffect, useSyncExternalStore } from "react";
import { isWeb } from "@/constants/platform";
import { getDesktopWindow } from "@/desktop/electron/window";
import type { DesktopWindowLifecycleState } from "@/desktop/host";
import { subscribeNativeUserActivity } from "@/hooks/native-user-activity";
import {
  createRenderBudgetCoordinator,
  type RenderBudgetCoordinator,
  type RenderBudgetDecision,
  type RenderBudgetPollRateMultiplier,
  type RenderBudgetWindowState,
} from "@/render-budget/coordinator";

export const RENDER_BUDGET_DORMANT_ATTRIBUTE = "data-paseo-dormant";
export const RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE = "data-paseo-ambient-motion";
export const RENDER_BUDGET_STYLE_ELEMENT_ID = "paseo-render-budget-styles";

const POINTER_MOVE_WAKE_THROTTLE_MS = 1_000;

export const RENDER_BUDGET_DORMANCY_CSS = `
html[${RENDER_BUDGET_DORMANT_ATTRIBUTE}="true"] *,
html[${RENDER_BUDGET_DORMANT_ATTRIBUTE}="true"] *::before,
html[${RENDER_BUDGET_DORMANT_ATTRIBUTE}="true"] *::after {
  animation: none !important;
  transition: none !important;
}
`;

export interface RenderBudgetDomPort {
  installStyles(): void;
  removeStyles(): void;
  applyDecision(decision: RenderBudgetDecision): void;
  subscribeVisibility(
    listener: (state: { visible: boolean; focused: boolean }) => void,
  ): () => void;
  subscribeInteractions(listener: () => void): () => void;
  subscribeReducedMotion(listener: (reducedMotion: boolean) => void): () => void;
}

export interface RenderBudgetDesktopWindowPort {
  getLifecycleState?: () => Promise<DesktopWindowLifecycleState>;
  onLifecycleChange?: (
    handler: (state: DesktopWindowLifecycleState) => void,
  ) => Promise<() => void> | (() => void);
}

export interface BindRenderBudgetRuntimeInput {
  coordinator: RenderBudgetCoordinator;
  dom: RenderBudgetDomPort;
  desktopWindow: RenderBudgetDesktopWindowPort | null;
}

export function mapDesktopWindowLifecycleToBudgetState(
  lifecycle: DesktopWindowLifecycleState,
): RenderBudgetWindowState {
  const visible = lifecycle.visible && !lifecycle.minimized && !lifecycle.screenLocked;
  const occluded = lifecycle.occluded || lifecycle.screenLocked;
  const focused = lifecycle.focused && visible && !occluded;

  return { visible, occluded, focused };
}

export function bindRenderBudgetRuntime(input: BindRenderBudgetRuntimeInput): () => void {
  const { coordinator, dom, desktopWindow } = input;
  let disposed = false;

  dom.installStyles();
  dom.applyDecision(coordinator.getDecision());

  const unsubscribeDecision = coordinator.subscribe(() => {
    dom.applyDecision(coordinator.getDecision());
  });

  const unsubscribeVisibility = dom.subscribeVisibility((next) => {
    if (next.visible) {
      coordinator.setWindowState({
        visible: true,
        focused: next.focused,
        // A visible, focused DOM window or newly visible document is not occluded.
        ...(next.focused ? { occluded: false } : {}),
      });
      return;
    }
    coordinator.setWindowState({
      visible: false,
      focused: false,
    });
  });

  const unsubscribeInteractions = dom.subscribeInteractions(() => {
    coordinator.recordInteraction();
  });

  const unsubscribeReducedMotion = dom.subscribeReducedMotion((reducedMotion) => {
    coordinator.setReducedMotion(reducedMotion);
  });

  let unsubscribeDesktopLifecycle: (() => void) | null = null;
  if (desktopWindow) {
    if (typeof desktopWindow.getLifecycleState === "function") {
      void desktopWindow
        .getLifecycleState()
        .then((lifecycle) => {
          if (disposed) {
            return null;
          }
          coordinator.setWindowState(mapDesktopWindowLifecycleToBudgetState(lifecycle));
          return null;
        })
        .catch(() => undefined);
    }

    if (typeof desktopWindow.onLifecycleChange === "function") {
      const subscription = desktopWindow.onLifecycleChange((lifecycle) => {
        if (disposed) {
          return;
        }
        coordinator.setWindowState(mapDesktopWindowLifecycleToBudgetState(lifecycle));
      });
      if (typeof subscription === "function") {
        unsubscribeDesktopLifecycle = subscription;
      } else {
        void subscription
          .then((unlisten) => {
            if (disposed) {
              unlisten();
              return null;
            }
            unsubscribeDesktopLifecycle = unlisten;
            return null;
          })
          .catch(() => undefined);
      }
    }
  }

  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    unsubscribeDecision();
    unsubscribeVisibility();
    unsubscribeInteractions();
    unsubscribeReducedMotion();
    unsubscribeDesktopLifecycle?.();
    unsubscribeDesktopLifecycle = null;
    dom.removeStyles();
  };
}

function createBrowserDomPort(coordinator: RenderBudgetCoordinator): RenderBudgetDomPort {
  const pausedAnimations = new WeakSet<Animation>();
  let wasDormant = false;
  let lastPointerMoveAtMs = 0;

  function syncWaapiDormancy(dormant: boolean): void {
    if (typeof document === "undefined" || typeof document.getAnimations !== "function") {
      return;
    }
    if (dormant === wasDormant) {
      return;
    }
    wasDormant = dormant;

    const animations = document.getAnimations();
    if (dormant) {
      for (const animation of animations) {
        if (animation.playState === "running") {
          pausedAnimations.add(animation);
          animation.pause();
        }
      }
      return;
    }

    for (const animation of animations) {
      if (pausedAnimations.has(animation) && animation.playState === "paused") {
        pausedAnimations.delete(animation);
        animation.play();
      }
    }
  }

  return {
    installStyles() {
      if (typeof document === "undefined") {
        return;
      }
      if (document.getElementById(RENDER_BUDGET_STYLE_ELEMENT_ID)) {
        return;
      }
      const style = document.createElement("style");
      style.id = RENDER_BUDGET_STYLE_ELEMENT_ID;
      style.textContent = RENDER_BUDGET_DORMANCY_CSS;
      document.head.appendChild(style);
    },
    removeStyles() {
      if (typeof document === "undefined") {
        return;
      }
      document.getElementById(RENDER_BUDGET_STYLE_ELEMENT_ID)?.remove();
    },
    applyDecision(decision) {
      if (typeof document === "undefined") {
        return;
      }
      const root = document.documentElement;
      root.setAttribute(RENDER_BUDGET_DORMANT_ATTRIBUTE, decision.dormant ? "true" : "false");
      root.setAttribute(
        RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE,
        decision.allowAmbientMotion ? "true" : "false",
      );
      syncWaapiDormancy(decision.dormant);
    },
    subscribeVisibility(listener) {
      if (typeof document === "undefined" || typeof window === "undefined") {
        return () => {};
      }
      function readState(): { visible: boolean; focused: boolean } {
        const visible = document.visibilityState === "visible";
        const focused = visible && (typeof document.hasFocus !== "function" || document.hasFocus());
        return { visible, focused };
      }
      function handleVisibilityChange(): void {
        const next = readState();
        if (next.visible) {
          coordinator.setWindowState({ visible: true, occluded: false, focused: next.focused });
          return;
        }
        listener(next);
      }
      function handleFocus(): void {
        listener({ visible: document.visibilityState === "visible", focused: true });
      }
      function handleBlur(): void {
        listener({ visible: document.visibilityState === "visible", focused: false });
      }
      document.addEventListener("visibilitychange", handleVisibilityChange);
      window.addEventListener("focus", handleFocus);
      window.addEventListener("blur", handleBlur);
      return () => {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        window.removeEventListener("focus", handleFocus);
        window.removeEventListener("blur", handleBlur);
      };
    },
    subscribeInteractions(listener) {
      const unsubscribeNative = subscribeNativeUserActivity(listener);
      if (typeof window === "undefined") {
        return unsubscribeNative;
      }
      function handleImmediateInteraction(): void {
        listener();
      }
      function handlePointerMove(): void {
        const now = Date.now();
        const shouldWake =
          coordinator.getDecision().dormant ||
          now - lastPointerMoveAtMs >= POINTER_MOVE_WAKE_THROTTLE_MS;
        if (!shouldWake) {
          return;
        }
        lastPointerMoveAtMs = now;
        listener();
      }
      const passiveOptions: AddEventListenerOptions = { capture: true, passive: true };
      window.addEventListener("pointerdown", handleImmediateInteraction, passiveOptions);
      window.addEventListener("keydown", handleImmediateInteraction, passiveOptions);
      window.addEventListener("wheel", handleImmediateInteraction, passiveOptions);
      window.addEventListener("touchstart", handleImmediateInteraction, passiveOptions);
      window.addEventListener("pointermove", handlePointerMove, passiveOptions);
      return () => {
        unsubscribeNative();
        window.removeEventListener("pointerdown", handleImmediateInteraction, passiveOptions);
        window.removeEventListener("keydown", handleImmediateInteraction, passiveOptions);
        window.removeEventListener("wheel", handleImmediateInteraction, passiveOptions);
        window.removeEventListener("touchstart", handleImmediateInteraction, passiveOptions);
        window.removeEventListener("pointermove", handlePointerMove, passiveOptions);
      };
    },
    subscribeReducedMotion(listener) {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return () => {};
      }
      const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      listener(mediaQuery.matches);
      function handleChange(event: MediaQueryListEvent): void {
        listener(event.matches);
      }
      mediaQuery.addEventListener("change", handleChange);
      return () => {
        mediaQuery.removeEventListener("change", handleChange);
      };
    },
  };
}

function readInitialWindowVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function readInitialWindowFocused(): boolean {
  return (
    typeof document === "undefined" ||
    typeof document.hasFocus !== "function" ||
    document.hasFocus()
  );
}

function readInitialReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const globalRenderBudgetCoordinator = createRenderBudgetCoordinator({
  initialState: {
    windowVisible: readInitialWindowVisible(),
    windowOccluded: false,
    windowFocused: readInitialWindowFocused(),
    reducedMotion: readInitialReducedMotion(),
  },
});

let runtimeInstallRefCount = 0;
let runtimeCleanup: (() => void) | null = null;

export function getRenderBudgetCoordinator(): RenderBudgetCoordinator {
  return globalRenderBudgetCoordinator;
}

export function installRenderBudgetRuntime(): () => void {
  if (!isWeb) {
    return () => {};
  }

  runtimeInstallRefCount += 1;
  if (runtimeInstallRefCount === 1) {
    runtimeCleanup = bindRenderBudgetRuntime({
      coordinator: globalRenderBudgetCoordinator,
      dom: createBrowserDomPort(globalRenderBudgetCoordinator),
      desktopWindow: getDesktopWindow(),
    });
  }

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    runtimeInstallRefCount = Math.max(0, runtimeInstallRefCount - 1);
    if (runtimeInstallRefCount === 0) {
      runtimeCleanup?.();
      runtimeCleanup = null;
    }
  };
}

function subscribeGlobalRenderBudget(listener: () => void): () => void {
  return globalRenderBudgetCoordinator.subscribe(listener);
}

function getGlobalRenderBudgetDecision(): RenderBudgetDecision {
  return globalRenderBudgetCoordinator.getDecision();
}

function getGlobalAmbientMotionAllowed(): boolean {
  return globalRenderBudgetCoordinator.getDecision().allowAmbientMotion;
}

function getGlobalDormant(): boolean {
  return globalRenderBudgetCoordinator.getDecision().dormant;
}

function getGlobalPollRateMultiplier(): RenderBudgetPollRateMultiplier {
  return globalRenderBudgetCoordinator.getDecision().pollRateMultiplier;
}

export function useRenderBudgetDecision(): RenderBudgetDecision {
  return useSyncExternalStore(
    subscribeGlobalRenderBudget,
    getGlobalRenderBudgetDecision,
    getGlobalRenderBudgetDecision,
  );
}

export function useRenderBudgetAmbientMotion(): boolean {
  return useSyncExternalStore(
    subscribeGlobalRenderBudget,
    getGlobalAmbientMotionAllowed,
    getGlobalAmbientMotionAllowed,
  );
}

export function useRenderBudgetDormant(): boolean {
  return useSyncExternalStore(subscribeGlobalRenderBudget, getGlobalDormant, getGlobalDormant);
}

export function useRenderBudgetPollRateMultiplier(): RenderBudgetPollRateMultiplier {
  return useSyncExternalStore(
    subscribeGlobalRenderBudget,
    getGlobalPollRateMultiplier,
    getGlobalPollRateMultiplier,
  );
}

export function useRegisterVisibleRunningSource(sourceKey: string, running: boolean): void {
  useLayoutEffect(() => {
    if (!running) {
      return;
    }
    globalRenderBudgetCoordinator.setVisibleRunningSource(sourceKey, true);
    return () => {
      globalRenderBudgetCoordinator.setVisibleRunningSource(sourceKey, false);
    };
  }, [running, sourceKey]);
}
