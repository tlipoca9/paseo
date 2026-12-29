import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getRenderBudgetCoordinator,
  installRenderBudgetRuntime,
  RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE,
  RENDER_BUDGET_DORMANT_ATTRIBUTE,
} from "@/render-budget/runtime";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitFrames(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await nextFrame();
  }
}

describe("render-budget dormancy in Chromium", () => {
  let disposeRuntime: (() => void) | null = null;
  let host: HTMLDivElement | null = null;
  let styleEl: HTMLStyleElement | null = null;
  const activeAnimations: Animation[] = [];

  beforeEach(() => {
    disposeRuntime = installRenderBudgetRuntime();
    const coordinator = getRenderBudgetCoordinator();
    coordinator.setWindowState({ visible: true, occluded: false, focused: true });
    coordinator.recordInteraction();

    styleEl = document.createElement("style");
    styleEl.textContent = `
      @keyframes test-entrance {
        from { opacity: 0; transform: translateY(4px); }
        to { opacity: 1; transform: translateY(0); }
      }
      @keyframes test-loop {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      .rb-oneshot {
        width: 40px;
        height: 40px;
        animation: test-entrance 30ms ease both;
      }
      .rb-modal-enter {
        width: 40px;
        height: 40px;
        animation: test-entrance 30ms ease;
      }
      .rb-loop {
        width: 40px;
        height: 40px;
        animation: test-loop 1000ms linear infinite;
      }
      .rb-loop-paused {
        animation-play-state: paused;
      }
      .rb-pseudo-loop {
        width: 40px;
        height: 40px;
        position: relative;
      }
      .rb-pseudo-loop::before {
        content: "";
        position: absolute;
        inset: 0;
        animation: test-loop 1000ms linear infinite;
      }
    `;
    document.head.appendChild(styleEl);

    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const animation of activeAnimations.splice(0)) {
      animation.cancel();
    }
    const coordinator = getRenderBudgetCoordinator();
    coordinator.setWindowState({ visible: true, occluded: false, focused: true });
    coordinator.recordInteraction();
    disposeRuntime?.();
    disposeRuntime = null;
    host?.remove();
    host = null;
    styleEl?.remove();
    styleEl = null;
  });

  it("freezes infinite CSS/pseudo/WAAPI animations without replaying finished entrances or breaking CSS animation-play-state", async () => {
    const oneShot = document.createElement("div");
    oneShot.className = "rb-oneshot";
    const loop = document.createElement("div");
    loop.className = "rb-loop";
    const prePausedLoop = document.createElement("div");
    prePausedLoop.className = "rb-loop rb-loop-paused";
    const pseudoLoop = document.createElement("div");
    pseudoLoop.className = "rb-pseudo-loop";
    const waapiTarget = document.createElement("div");
    const prePausedWaapiTarget = document.createElement("div");
    const finiteWaapiTarget = document.createElement("div");
    host!.append(
      oneShot,
      loop,
      prePausedLoop,
      pseudoLoop,
      waapiTarget,
      prePausedWaapiTarget,
      finiteWaapiTarget,
    );

    const waapiAnim = waapiTarget.animate([{ opacity: 0.4 }, { opacity: 1 }], {
      duration: 1000,
      iterations: Number.POSITIVE_INFINITY,
    });
    const prePausedWaapi = prePausedWaapiTarget.animate([{ opacity: 0.4 }, { opacity: 1 }], {
      duration: 1000,
      iterations: Number.POSITIVE_INFINITY,
    });
    prePausedWaapi.pause();
    activeAnimations.push(waapiAnim, prePausedWaapi);

    await nextFrame();
    const oneShotAnim = oneShot.getAnimations()[0];
    expect(oneShotAnim).toBeDefined();
    await oneShotAnim!.finished;
    await nextFrame();

    expect(oneShotAnim!.playState).toBe("finished");
    expect(getComputedStyle(oneShot).opacity).toBe("1");
    expect(loop.getAnimations()[0]?.playState).toBe("running");
    expect(prePausedLoop.getAnimations()[0]?.playState).toBe("paused");
    expect(pseudoLoop.getAnimations({ subtree: true })[0]?.playState).toBe("running");
    expect(waapiAnim.playState).toBe("running");
    expect(prePausedWaapi.playState).toBe("paused");

    let replayCount = 0;
    oneShot.addEventListener("animationstart", () => {
      replayCount += 1;
    });

    const finiteWaapi = finiteWaapiTarget.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: 40,
      fill: "both",
    });
    activeAnimations.push(finiteWaapi);

    const coordinator = getRenderBudgetCoordinator();
    coordinator.setWindowState({ occluded: true });
    await waitFrames(2);

    expect(document.documentElement.getAttribute(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("true");

    const loopAnim = loop.getAnimations()[0]!;
    const pseudoAnim = pseudoLoop.getAnimations({ subtree: true })[0]!;
    expect(loopAnim.playbackRate).toBe(0);
    expect(pseudoAnim.playbackRate).toBe(0);
    expect(waapiAnim.playState).toBe("paused");
    expect(prePausedWaapi.playState).toBe("paused");

    const frozenLoopTime = Number(loopAnim.currentTime ?? 0);
    const frozenPseudoTime = Number(pseudoAnim.currentTime ?? 0);
    await waitFrames(3);
    expect(Number(loopAnim.currentTime ?? 0)).toBe(frozenLoopTime);
    expect(Number(pseudoAnim.currentTime ?? 0)).toBe(frozenPseudoTime);

    // Finite in-flight WAAPI animations still settle cleanly during dormancy.
    await finiteWaapi.finished;
    expect(finiteWaapi.playState).toBe("finished");

    // Wake up: finished one-shot never replays, infinite loops resume, pre-paused stay paused.
    coordinator.setWindowState({ occluded: false, focused: true });
    await waitFrames(2);

    expect(document.documentElement.getAttribute(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("false");
    expect(replayCount).toBe(0);
    expect(getComputedStyle(oneShot).opacity).toBe("1");
    expect(oneShot.getAnimations()[0]?.playState).toBe("finished");
    expect(loopAnim.playbackRate).toBe(1);
    expect(pseudoAnim.playbackRate).toBe(1);
    expect(waapiAnim.playState).toBe("running");
    expect(prePausedLoop.getAnimations()[0]?.playState).toBe("paused");
    expect(prePausedWaapi.playState).toBe("paused");

    const resumedLoopTime = Number(loopAnim.currentTime ?? 0);
    const resumedPseudoTime = Number(pseudoAnim.currentTime ?? 0);
    await waitFrames(3);
    expect(Number(loopAnim.currentTime ?? 0)).toBeGreaterThan(resumedLoopTime);
    expect(Number(pseudoAnim.currentTime ?? 0)).toBeGreaterThan(resumedPseudoTime);

    // CSS `animation-play-state` remains effective after a dormancy/wake cycle.
    loop.classList.add("rb-loop-paused");
    await nextFrame();
    expect(loopAnim.playState).toBe("paused");
    loop.classList.remove("rb-loop-paused");
    await nextFrame();
    expect(loopAnim.playState).toBe("running");
  });

  it("allows newly mounted modal/popover entrances to become visible during dormancy while freezing late infinite CSS loops", async () => {
    const coordinator = getRenderBudgetCoordinator();
    coordinator.setWindowState({ occluded: true });
    await waitFrames(2);
    expect(document.documentElement.getAttribute(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("true");

    // Mount AdaptiveModalSheet-style (no fill-mode) and Popover-style (fill-mode: both) entrances while dormant.
    const modal = document.createElement("div");
    modal.className = "rb-modal-enter";
    const popover = document.createElement("div");
    popover.className = "rb-oneshot";
    const lateLoop = document.createElement("div");
    lateLoop.className = "rb-loop";
    host!.append(modal, popover, lateLoop);

    await nextFrame();
    const modalAnim = modal.getAnimations()[0];
    const popoverAnim = popover.getAnimations()[0];
    expect(modalAnim).toBeDefined();
    expect(popoverAnim).toBeDefined();
    await Promise.all([modalAnim!.finished, popoverAnim!.finished]);
    await waitFrames(2);

    // Newly mounted modal and popover are fully visible even while still dormant.
    expect(document.documentElement.getAttribute(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBe("true");
    expect(getComputedStyle(modal).opacity).toBe("1");
    expect(getComputedStyle(popover).opacity).toBe("1");

    // Newly mounted infinite CSS loop is frozen during dormancy and resumes cleanly on wake.
    const lateLoopAnim = lateLoop.getAnimations()[0]!;
    expect(lateLoopAnim.playbackRate).toBe(0);
    const frozenTime = Number(lateLoopAnim.currentTime ?? 0);
    await waitFrames(3);
    expect(Number(lateLoopAnim.currentTime ?? 0)).toBe(frozenTime);

    coordinator.setWindowState({ occluded: false, focused: true });
    await waitFrames(2);
    expect(lateLoopAnim.playbackRate).toBe(1);
    const resumedTime = Number(lateLoopAnim.currentTime ?? 0);
    await waitFrames(3);
    expect(Number(lateLoopAnim.currentTime ?? 0)).toBeGreaterThan(resumedTime);
  });

  it("resumes frozen animations and clears root attributes when disposed while dormant", async () => {
    const loop = document.createElement("div");
    loop.className = "rb-loop";
    const waapiTarget = document.createElement("div");
    host!.append(loop, waapiTarget);

    const waapiAnim = waapiTarget.animate([{ opacity: 0.4 }, { opacity: 1 }], {
      duration: 1000,
      iterations: Number.POSITIVE_INFINITY,
    });
    activeAnimations.push(waapiAnim);
    await nextFrame();

    const coordinator = getRenderBudgetCoordinator();
    coordinator.setWindowState({ occluded: true });
    await waitFrames(2);

    const loopAnim = loop.getAnimations()[0]!;
    expect(loopAnim.playbackRate).toBe(0);
    expect(waapiAnim.playState).toBe("paused");

    disposeRuntime!();
    disposeRuntime = null;
    await waitFrames(2);

    expect(loopAnim.playbackRate).toBe(1);
    expect(waapiAnim.playState).toBe("running");
    expect(document.documentElement.getAttribute(RENDER_BUDGET_DORMANT_ATTRIBUTE)).toBeNull();
    expect(
      document.documentElement.getAttribute(RENDER_BUDGET_AMBIENT_MOTION_ATTRIBUTE),
    ).toBeNull();
  });

  it("resumes WAAPI animations even when their target element was detached during dormancy", async () => {
    const wakeTarget = document.createElement("div");
    host!.append(wakeTarget);
    const wakeAnim = wakeTarget.animate([{ opacity: 0.4 }, { opacity: 1 }], {
      duration: 1000,
      iterations: Number.POSITIVE_INFINITY,
    });
    activeAnimations.push(wakeAnim);
    await nextFrame();

    const coordinator = getRenderBudgetCoordinator();
    coordinator.setWindowState({ occluded: true });
    await waitFrames(2);
    expect(wakeAnim.playState).toBe("paused");

    // Detach while dormant, wake up, then re-attach.
    wakeTarget.remove();
    coordinator.setWindowState({ occluded: false, focused: true });
    await waitFrames(2);
    host!.append(wakeTarget);
    await waitFrames(2);
    expect(wakeAnim.playState).toBe("running");
    const resumedAt = Number(wakeAnim.currentTime ?? 0);
    await waitFrames(3);
    expect(Number(wakeAnim.currentTime ?? 0)).toBeGreaterThan(resumedAt);

    // Same guarantee on dispose() while dormant.
    coordinator.setWindowState({ occluded: true });
    await waitFrames(2);
    expect(wakeAnim.playState).toBe("paused");

    wakeTarget.remove();
    disposeRuntime!();
    disposeRuntime = null;
    host!.append(wakeTarget);
    await waitFrames(2);
    expect(wakeAnim.playState).toBe("running");
  });
});
