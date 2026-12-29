import { describe, expect, it } from "vitest";
import {
  createRenderBudgetCoordinator,
  RENDER_BUDGET_IDLE_DORMANCY_MS,
  type RenderBudgetDecision,
  type RenderBudgetTimerPort,
} from "@/render-budget/coordinator";
import {
  bindRenderBudgetRuntime,
  mapDesktopWindowLifecycleToBudgetState,
  RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE,
  RENDER_BUDGET_DORMANCY_CSS,
  RENDER_BUDGET_DORMANT_ATTRIBUTE,
  type RenderBudgetDesktopWindowPort,
  type RenderBudgetDomPort,
} from "@/render-budget/runtime";
import type { DesktopWindowLifecycleState } from "@/desktop/host";

interface ScheduledTask {
  id: number;
  runAtMs: number;
  callback: () => void;
}

function createFakeTimers(initialNowMs = 0) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();

  const timers: RenderBudgetTimerPort = {
    now: () => nowMs,
    scheduleTimeout(callback, delayMs) {
      const id = nextId++;
      tasks.set(id, { id, runAtMs: nowMs + Math.max(0, delayMs), callback });
      return () => {
        tasks.delete(id);
      };
    },
  };

  function advanceBy(ms: number): void {
    const targetNowMs = nowMs + ms;
    while (true) {
      let earliest: ScheduledTask | null = null;
      for (const task of tasks.values()) {
        if (task.runAtMs <= targetNowMs && (!earliest || task.runAtMs < earliest.runAtMs)) {
          earliest = task;
        }
      }
      if (!earliest) {
        break;
      }
      nowMs = earliest.runAtMs;
      tasks.delete(earliest.id);
      earliest.callback();
    }
    nowMs = targetNowMs;
  }

  return { timers, advanceBy };
}

function createFakeDomPort() {
  const attributes = new Map<string, string>();
  const appliedDecisions: RenderBudgetDecision[] = [];
  let stylesInstalled = false;
  const visibilityListeners = new Set<(state: { visible: boolean; focused: boolean }) => void>();
  const interactionListeners = new Set<() => void>();
  const reducedMotionListeners = new Set<(reducedMotion: boolean) => void>();

  const dom: RenderBudgetDomPort = {
    installStyles() {
      stylesInstalled = true;
    },
    removeStyles() {
      stylesInstalled = false;
    },
    applyDecision(decision) {
      appliedDecisions.push(decision);
      attributes.set(RENDER_BUDGET_DORMANT_ATTRIBUTE, decision.dormant ? "true" : "false");
      attributes.set(
        RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE,
        decision.allowAmbientMotion ? "true" : "false",
      );
    },
    subscribeVisibility(listener) {
      visibilityListeners.add(listener);
      return () => {
        visibilityListeners.delete(listener);
      };
    },
    subscribeInteractions(listener) {
      interactionListeners.add(listener);
      return () => {
        interactionListeners.delete(listener);
      };
    },
    subscribeReducedMotion(listener) {
      reducedMotionListeners.add(listener);
      return () => {
        reducedMotionListeners.delete(listener);
      };
    },
  };

  return {
    dom,
    attributes,
    appliedDecisions,
    isStylesInstalled: () => stylesInstalled,
    emitVisibility(state: { visible: boolean; focused: boolean }) {
      for (const listener of visibilityListeners) {
        listener(state);
      }
    },
    emitInteraction() {
      for (const listener of interactionListeners) {
        listener();
      }
    },
    emitReducedMotion(reducedMotion: boolean) {
      for (const listener of reducedMotionListeners) {
        listener(reducedMotion);
      }
    },
    activeListenerCount: () =>
      visibilityListeners.size + interactionListeners.size + reducedMotionListeners.size,
  };
}

function createFakeDesktopWindowPort(initial: DesktopWindowLifecycleState) {
  const listeners = new Set<(state: DesktopWindowLifecycleState) => void>();

  const desktopWindow: RenderBudgetDesktopWindowPort = {
    getLifecycleState: () => Promise.resolve(initial),
    onLifecycleChange(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };

  return {
    desktopWindow,
    emit(state: DesktopWindowLifecycleState) {
      for (const listener of listeners) {
        listener(state);
      }
    },
    listenerCount: () => listeners.size,
  };
}

describe("mapDesktopWindowLifecycleToBudgetState", () => {
  it("maps minimized, hidden, occluded, and screen-locked desktop states to hidden/occluded budget inputs", () => {
    expect(
      mapDesktopWindowLifecycleToBudgetState({
        focused: true,
        visible: true,
        minimized: false,
        occluded: false,
        screenLocked: false,
      }),
    ).toEqual({ visible: true, occluded: false, focused: true });

    expect(
      mapDesktopWindowLifecycleToBudgetState({
        focused: false,
        visible: true,
        minimized: true,
        occluded: false,
        screenLocked: false,
      }),
    ).toEqual({ visible: false, occluded: false, focused: false });

    expect(
      mapDesktopWindowLifecycleToBudgetState({
        focused: false,
        visible: true,
        minimized: false,
        occluded: true,
        screenLocked: false,
      }),
    ).toEqual({ visible: true, occluded: true, focused: false });

    expect(
      mapDesktopWindowLifecycleToBudgetState({
        focused: false,
        visible: true,
        minimized: false,
        occluded: false,
        screenLocked: true,
      }),
    ).toEqual({ visible: false, occluded: true, focused: false });
  });
});

describe("bindRenderBudgetRuntime", () => {
  it("writes root dormancy and ambient-motion attributes and responds to Electron occlusion and user wakeup", async () => {
    const fakeTimers = createFakeTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fakeTimers.timers });
    const fakeDom = createFakeDomPort();
    const fakeDesktop = createFakeDesktopWindowPort({
      focused: true,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });

    const dispose = bindRenderBudgetRuntime({
      coordinator,
      dom: fakeDom.dom,
      desktopWindow: fakeDesktop.desktopWindow,
    });
    await Promise.resolve();

    expect(fakeDom.isStylesInstalled()).toBe(true);
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("false");
    expect(fakeDom.attributes.get(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE)).toBe("false");

    // Running agent enables ambient motion while awake.
    coordinator.setVisibleRunningSource("agent-1", true);
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("false");
    expect(fakeDom.attributes.get(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE)).toBe("true");

    // Electron reports macOS occlusion -> immediately dormant & ambient motion off.
    fakeDesktop.emit({
      focused: false,
      visible: true,
      minimized: false,
      occluded: true,
      screenLocked: false,
    });
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("true");
    expect(fakeDom.attributes.get(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE)).toBe("false");

    // Un-occluded while agent still running -> wakes immediately with ambient motion restored.
    fakeDesktop.emit({
      focused: false,
      visible: true,
      minimized: false,
      occluded: false,
      screenLocked: false,
    });
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("false");
    expect(fakeDom.attributes.get(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE)).toBe("true");

    // Stop running agent and sit idle for 15s -> full dormancy.
    coordinator.setVisibleRunningSource("agent-1", false);
    expect(fakeDom.attributes.get(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE)).toBe("false");
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("false");

    fakeTimers.advanceBy(RENDER_BUDGET_IDLE_DORMANCY_MS);
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("true");

    // User interaction wakes immediately without turning on ambient loops.
    fakeDom.emitInteraction();
    expect(fakeDom.attributes.get(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("false");
    expect(fakeDom.attributes.get(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE)).toBe("false");

    dispose();
    expect(fakeDom.isStylesInstalled()).toBe(false);
    expect(fakeDom.activeListenerCount()).toBe(0);
    expect(fakeDesktop.listenerCount()).toBe(0);
  });

  it("disables CSS transitions under data-paseo-dormant=true without overriding CSS animations", () => {
    expect(RENDER_BUDGET_DORMANCY_CSS).toContain(`html[${RENDER_BUDGET_DORMANT_ATTRIBUTE}="true"]`);
    expect(RENDER_BUDGET_DORMANCY_CSS).not.toContain("animation: none");
    expect(RENDER_BUDGET_DORMANCY_CSS).not.toContain("animation-play-state");
    expect(RENDER_BUDGET_DORMANCY_CSS).toContain("transition: none !important;");
    expect(RENDER_BUDGET_DORMANCY_CSS).not.toContain(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE);
  });
});
