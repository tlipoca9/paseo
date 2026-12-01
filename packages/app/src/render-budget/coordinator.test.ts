import { describe, expect, it } from "vitest";
import {
  createRenderBudgetCoordinator,
  evaluateRenderBudget,
  RENDER_BUDGET_IDLE_DORMANCY_MS,
  type RenderBudgetDecision,
  type RenderBudgetInput,
  type RenderBudgetTimerPort,
} from "@/render-budget/coordinator";

interface ScheduledTask {
  id: number;
  runAtMs: number;
  callback: () => void;
}

function createFakeClockAndTimers(initialNowMs = 0) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();

  const timers: RenderBudgetTimerPort = {
    now: () => nowMs,
    scheduleTimeout: (callback, delayMs) => {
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

  return {
    timers,
    advanceBy,
    activeTimerCount: () => tasks.size,
  };
}

interface DecisionCase {
  name: string;
  input: RenderBudgetInput;
  expected: RenderBudgetDecision;
}

const BASE_INPUT: RenderBudgetInput = {
  windowVisible: true,
  windowOccluded: false,
  windowFocused: true,
  lastInteractionAtMs: 1_000,
  nowMs: 2_000,
  hasVisibleRunningAgent: false,
  reducedMotion: false,
};

const DECISION_CASES: readonly DecisionCase[] = [
  {
    name: "disables ambient loops while keeping interactive transitions when idle < 15s with no running agent",
    input: { ...BASE_INPUT },
    expected: {
      allowAmbientMotion: false,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 1,
    },
  },
  {
    name: "backs off background polling when visible, blurred, recently active, and no running agent",
    input: { ...BASE_INPUT, windowFocused: false },
    expected: {
      allowAmbientMotion: false,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 0.25,
    },
  },
  {
    name: "enters full dormancy at the 15s idle boundary when no running agent is visible",
    input: {
      ...BASE_INPUT,
      nowMs: BASE_INPUT.lastInteractionAtMs + RENDER_BUDGET_IDLE_DORMANCY_MS,
    },
    expected: {
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    },
  },
  {
    name: "allows ambient motion and stays awake while a visible running agent is active and focused",
    input: { ...BASE_INPUT, hasVisibleRunningAgent: true },
    expected: {
      allowAmbientMotion: true,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 1,
    },
  },
  {
    name: "keeps ambient motion alive when visible, blurred, and running an agent, with low-rate polling",
    input: {
      ...BASE_INPUT,
      windowFocused: false,
      hasVisibleRunningAgent: true,
      nowMs: BASE_INPUT.lastInteractionAtMs + RENDER_BUDGET_IDLE_DORMANCY_MS + 5_000,
    },
    expected: {
      allowAmbientMotion: true,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 0.25,
    },
  },
  {
    name: "stays awake past 15s idle when focused with a visible running agent, backing off polling",
    input: {
      ...BASE_INPUT,
      hasVisibleRunningAgent: true,
      nowMs: BASE_INPUT.lastInteractionAtMs + RENDER_BUDGET_IDLE_DORMANCY_MS,
    },
    expected: {
      allowAmbientMotion: true,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 0.25,
    },
  },
  {
    name: "enters full dormancy immediately when window is hidden even with a running agent",
    input: { ...BASE_INPUT, windowVisible: false, hasVisibleRunningAgent: true },
    expected: {
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    },
  },
  {
    name: "enters full dormancy immediately when window is occluded even with a running agent",
    input: { ...BASE_INPUT, windowOccluded: true, hasVisibleRunningAgent: true },
    expected: {
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    },
  },
  {
    name: "suppresses ambient motion and interactive transitions under reduced motion while staying awake",
    input: { ...BASE_INPUT, hasVisibleRunningAgent: true, reducedMotion: true },
    expected: {
      allowAmbientMotion: false,
      dormant: false,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 1,
    },
  },
  {
    name: "enters full dormancy under reduced motion once idle for 15s with no running agent",
    input: {
      ...BASE_INPUT,
      reducedMotion: true,
      nowMs: BASE_INPUT.lastInteractionAtMs + RENDER_BUDGET_IDLE_DORMANCY_MS,
    },
    expected: {
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    },
  },
];

describe("evaluateRenderBudget", () => {
  for (const testCase of DECISION_CASES) {
    it(testCase.name, () => {
      expect(evaluateRenderBudget(testCase.input)).toEqual(testCase.expected);
    });
  }
});

describe("createRenderBudgetCoordinator", () => {
  it("transitions to full dormancy after 15s idle and cancels idle timers while dormant", () => {
    const fake = createFakeClockAndTimers(1_000);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });
    const observed: RenderBudgetDecision[] = [];
    coordinator.subscribe(() => {
      observed.push(coordinator.getDecision());
    });

    expect(coordinator.getDecision()).toEqual({
      allowAmbientMotion: false,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 1,
    });
    expect(fake.activeTimerCount()).toBe(1);

    fake.advanceBy(RENDER_BUDGET_IDLE_DORMANCY_MS - 1);
    expect(coordinator.getDecision().dormant).toBe(false);
    expect(observed).toEqual([]);

    fake.advanceBy(1);
    expect(coordinator.getDecision()).toEqual({
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    });
    expect(fake.activeTimerCount()).toBe(0);
    expect(observed).toHaveLength(1);
  });

  it("wakes immediately on user interaction and resets the 15s idle deadline", () => {
    const fake = createFakeClockAndTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });

    fake.advanceBy(RENDER_BUDGET_IDLE_DORMANCY_MS);
    expect(coordinator.getDecision().dormant).toBe(true);

    coordinator.recordInteraction();
    expect(coordinator.getDecision()).toEqual({
      allowAmbientMotion: false,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 1,
    });
    expect(fake.activeTimerCount()).toBe(1);

    fake.advanceBy(10_000);
    coordinator.recordInteraction();
    fake.advanceBy(10_000);
    expect(coordinator.getDecision().dormant).toBe(false);

    fake.advanceBy(5_000);
    expect(coordinator.getDecision().dormant).toBe(true);
  });

  it("wakes on visible running agent and enters dormancy immediately if idle threshold already elapsed when agent stops", () => {
    const fake = createFakeClockAndTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });

    fake.advanceBy(RENDER_BUDGET_IDLE_DORMANCY_MS);
    expect(coordinator.getDecision().dormant).toBe(true);

    coordinator.setVisibleRunningSource("workspace-1", true);
    expect(coordinator.getDecision()).toEqual({
      allowAmbientMotion: true,
      dormant: false,
      allowInteractiveTransitions: true,
      pollRateMultiplier: 0.25,
    });

    coordinator.setVisibleRunningSource("workspace-1", false);
    expect(coordinator.getDecision()).toEqual({
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    });
  });

  it("keeps ambient motion active while at least one running source remains registered", () => {
    const fake = createFakeClockAndTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });

    coordinator.setVisibleRunningSource("workspace-1", true);
    coordinator.setVisibleRunningSource("indicator-1", true);
    expect(coordinator.getDecision().allowAmbientMotion).toBe(true);

    coordinator.setVisibleRunningSource("workspace-1", false);
    expect(coordinator.getDecision().allowAmbientMotion).toBe(true);

    coordinator.setVisibleRunningSource("indicator-1", false);
    expect(coordinator.getDecision().allowAmbientMotion).toBe(false);
  });

  it("cancels timers when hidden or occluded and preserves decision reference when unchanged", () => {
    const fake = createFakeClockAndTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });
    let notifications = 0;
    coordinator.subscribe(() => {
      notifications += 1;
    });

    const initialDecision = coordinator.getDecision();
    coordinator.setWindowState({ focused: true });
    expect(coordinator.getDecision()).toBe(initialDecision);
    expect(notifications).toBe(0);

    coordinator.setWindowState({ occluded: true });
    expect(coordinator.getDecision().dormant).toBe(true);
    expect(fake.activeTimerCount()).toBe(0);
    expect(notifications).toBe(1);

    const dormantDecision = coordinator.getDecision();
    coordinator.setWindowState({ visible: false });
    expect(coordinator.getDecision()).toBe(dormantDecision);
    expect(notifications).toBe(1);

    coordinator.setWindowState({ visible: true, occluded: false, focused: true });
    expect(coordinator.getDecision().dormant).toBe(false);
    expect(fake.activeTimerCount()).toBe(1);
    expect(notifications).toBe(2);

    coordinator.dispose();
    expect(fake.activeTimerCount()).toBe(0);
  });
});
