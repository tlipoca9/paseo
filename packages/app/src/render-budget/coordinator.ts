export const RENDER_BUDGET_IDLE_DORMANCY_MS = 15_000;

export type RenderBudgetPollRateMultiplier = 1 | 0.25 | 0;

export interface RenderBudgetInput {
  windowVisible: boolean;
  windowOccluded: boolean;
  windowFocused: boolean;
  lastInteractionAtMs: number;
  nowMs: number;
  hasVisibleRunningAgent: boolean;
  reducedMotion: boolean;
  idleDormancyMs?: number;
}

export interface RenderBudgetDecision {
  allowAmbientMotion: boolean;
  dormant: boolean;
  allowInteractiveTransitions: boolean;
  pollRateMultiplier: RenderBudgetPollRateMultiplier;
}

export interface RenderBudgetWindowState {
  visible: boolean;
  occluded: boolean;
  focused: boolean;
}

export interface RenderBudgetState {
  windowVisible: boolean;
  windowOccluded: boolean;
  windowFocused: boolean;
  lastInteractionAtMs: number;
  hasVisibleRunningAgent: boolean;
  reducedMotion: boolean;
}

export interface RenderBudgetTimerPort {
  now(): number;
  scheduleTimeout(callback: () => void, delayMs: number): () => void;
}

export interface CreateRenderBudgetCoordinatorOptions {
  initialState?: Partial<RenderBudgetState>;
  idleDormancyMs?: number;
  timers?: RenderBudgetTimerPort;
}

export interface RenderBudgetCoordinator {
  getDecision(): RenderBudgetDecision;
  getState(): RenderBudgetState;
  subscribe(listener: () => void): () => void;
  setWindowState(update: Partial<RenderBudgetWindowState>): void;
  setReducedMotion(reducedMotion: boolean): void;
  recordInteraction(): void;
  setVisibleRunningSource(sourceKey: string, running: boolean): void;
  dispose(): void;
}

const DEFAULT_TIMERS: RenderBudgetTimerPort = {
  now: () => Date.now(),
  scheduleTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    return () => clearTimeout(handle);
  },
};

export function areRenderBudgetDecisionsEqual(
  left: RenderBudgetDecision,
  right: RenderBudgetDecision,
): boolean {
  return (
    left.allowAmbientMotion === right.allowAmbientMotion &&
    left.dormant === right.dormant &&
    left.allowInteractiveTransitions === right.allowInteractiveTransitions &&
    left.pollRateMultiplier === right.pollRateMultiplier
  );
}

export function evaluateRenderBudget(input: RenderBudgetInput): RenderBudgetDecision {
  const isUnseen = !input.windowVisible || input.windowOccluded;
  if (isUnseen) {
    return {
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    };
  }

  const idleThresholdMs = input.idleDormancyMs ?? RENDER_BUDGET_IDLE_DORMANCY_MS;
  const elapsedIdleMs = Math.max(0, input.nowMs - input.lastInteractionAtMs);
  const isIdlePastThreshold = elapsedIdleMs >= idleThresholdMs;
  const dormant = isIdlePastThreshold && !input.hasVisibleRunningAgent;

  if (dormant) {
    return {
      allowAmbientMotion: false,
      dormant: true,
      allowInteractiveTransitions: false,
      pollRateMultiplier: 0,
    };
  }

  const allowAmbientMotion = input.hasVisibleRunningAgent && !input.reducedMotion;
  const allowInteractiveTransitions = !input.reducedMotion;
  const isActivelyFocused = input.windowFocused && !isIdlePastThreshold;
  const pollRateMultiplier: RenderBudgetPollRateMultiplier = isActivelyFocused ? 1 : 0.25;

  return {
    allowAmbientMotion,
    dormant: false,
    allowInteractiveTransitions,
    pollRateMultiplier,
  };
}

export function createRenderBudgetCoordinator(
  options: CreateRenderBudgetCoordinatorOptions = {},
): RenderBudgetCoordinator {
  const timers = options.timers ?? DEFAULT_TIMERS;
  const idleDormancyMs = options.idleDormancyMs ?? RENDER_BUDGET_IDLE_DORMANCY_MS;
  const runningSources = new Set<string>();
  const listeners = new Set<() => void>();

  let disposed = false;
  let cancelIdleTimer: (() => void) | null = null;

  const initial = options.initialState;
  const state: RenderBudgetState = {
    windowVisible: initial?.windowVisible ?? true,
    windowOccluded: initial?.windowOccluded ?? false,
    windowFocused: initial?.windowFocused ?? true,
    lastInteractionAtMs: initial?.lastInteractionAtMs ?? timers.now(),
    hasVisibleRunningAgent: initial?.hasVisibleRunningAgent ?? false,
    reducedMotion: initial?.reducedMotion ?? false,
  };

  if (state.hasVisibleRunningAgent) {
    runningSources.add("__initial__");
  }

  let decision = computeDecision(timers.now());
  scheduleIdleTimer(timers.now());

  function computeDecision(nowMs: number): RenderBudgetDecision {
    return evaluateRenderBudget({
      windowVisible: state.windowVisible,
      windowOccluded: state.windowOccluded,
      windowFocused: state.windowFocused,
      lastInteractionAtMs: state.lastInteractionAtMs,
      nowMs,
      hasVisibleRunningAgent: state.hasVisibleRunningAgent,
      reducedMotion: state.reducedMotion,
      idleDormancyMs,
    });
  }

  function clearIdleTimer(): void {
    if (cancelIdleTimer !== null) {
      cancelIdleTimer();
      cancelIdleTimer = null;
    }
  }

  function scheduleIdleTimer(nowMs: number): void {
    clearIdleTimer();
    if (disposed || !state.windowVisible || state.windowOccluded) {
      return;
    }

    const elapsedIdleMs = Math.max(0, nowMs - state.lastInteractionAtMs);
    if (elapsedIdleMs >= idleDormancyMs) {
      return;
    }

    // Only schedule if crossing the idle threshold will change dormancy or focused poll rate.
    const idleWillAffectDecision = !state.hasVisibleRunningAgent || state.windowFocused;
    if (!idleWillAffectDecision) {
      return;
    }

    const remainingMs = idleDormancyMs - elapsedIdleMs;
    cancelIdleTimer = timers.scheduleTimeout(() => {
      cancelIdleTimer = null;
      recompute();
    }, remainingMs);
  }

  function recompute(): void {
    if (disposed) {
      return;
    }
    const nowMs = timers.now();
    const nextDecision = computeDecision(nowMs);
    scheduleIdleTimer(nowMs);
    if (areRenderBudgetDecisionsEqual(decision, nextDecision)) {
      return;
    }
    decision = nextDecision;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    getDecision() {
      return decision;
    },
    getState() {
      return { ...state };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setWindowState(update) {
      if (update.visible !== undefined) {
        state.windowVisible = update.visible;
      }
      if (update.occluded !== undefined) {
        state.windowOccluded = update.occluded;
      }
      if (update.focused !== undefined) {
        state.windowFocused = update.focused;
      }
      recompute();
    },
    setReducedMotion(reducedMotion) {
      if (state.reducedMotion === reducedMotion) {
        return;
      }
      state.reducedMotion = reducedMotion;
      recompute();
    },
    recordInteraction() {
      state.lastInteractionAtMs = timers.now();
      recompute();
    },
    setVisibleRunningSource(sourceKey, running) {
      const hadKey = runningSources.has(sourceKey);
      if (hadKey === running) {
        return;
      }
      if (running) {
        runningSources.add(sourceKey);
      } else {
        runningSources.delete(sourceKey);
      }
      state.hasVisibleRunningAgent = runningSources.size > 0;
      recompute();
    },
    dispose() {
      disposed = true;
      clearIdleTimer();
      listeners.clear();
    },
  };
}
