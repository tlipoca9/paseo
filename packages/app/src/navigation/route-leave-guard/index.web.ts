import type { RouteLeaveGuard } from "./index";

export type { RouteLeaveGuard } from "./index";

const HISTORY_STORAGE_KEY = "@paseo:route-leave-history:v1";
const MAX_REVERT_STEPS = 20;
const REVERT_TIMEOUT_MS = 400;
const ROUTE_LEAVE_GUARD_OBSERVERS_SYMBOL = Symbol.for("paseo.routeLeaveGuard.observers");

type RouteLeaveGuardPhase = "pending" | "cancelled";

function notifyRouteLeaveGuardObservers(
  win: PopStateWindowLike,
  phase: RouteLeaveGuardPhase,
): void {
  const observers = (
    win as unknown as Record<symbol, Set<(nextPhase: RouteLeaveGuardPhase) => void> | undefined>
  )[ROUTE_LEAVE_GUARD_OBSERVERS_SYMBOL];
  if (!observers || observers.size === 0) {
    return;
  }
  for (const observer of Array.from(observers)) {
    observer(phase);
  }
}

export interface PopStateStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PopStateWindowLike {
  location?: {
    readonly href?: string;
  };
  history: {
    readonly state: unknown;
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
    go(delta?: number): void;
  };
  sessionStorage?: PopStateStorageLike;
  addEventListener(type: "popstate", listener: (event: PopStateEvent) => void): void;
  removeEventListener(type: "popstate", listener: (event: PopStateEvent) => void): void;
  dispatchEvent(event: Event): boolean;
}

export interface WebPopStateGuardController {
  install(): void;
  register(guard: RouteLeaveGuard | null): () => void;
  dispose(): void;
}

function readHistoryStateId(state: unknown): string | null {
  if (typeof state === "object" && state !== null && "id" in state) {
    const id = (state as { id?: unknown }).id;
    return typeof id === "string" && id.length > 0 ? id : null;
  }
  return null;
}

function createPopStateEvent(state: unknown): PopStateEvent {
  if (typeof PopStateEvent === "function") {
    return new PopStateEvent("popstate", { state });
  }
  const event = new Event("popstate") as PopStateEvent;
  Object.defineProperty(event, "state", { value: state });
  return event;
}

function didNativeReplaceApply(
  win: PopStateWindowLike,
  expectedId: string | null,
  url: string | URL | null | undefined,
): boolean {
  if (readHistoryStateId(win.history.state) !== expectedId) {
    return false;
  }
  if (url != null && win.location?.href) {
    try {
      const targetHref = new URL(String(url), win.location.href).href;
      if (targetHref !== win.location.href) {
        return false;
      }
    } catch {
      // Minimal test location without full URL support; state.id matched.
    }
  }
  return true;
}

function loadStoredEntryIds(storage: PopStateStorageLike | undefined): Array<string | null> | null {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return null;
    }
    if (!parsed.every((item) => item === null || typeof item === "string")) {
      return null;
    }
    return parsed as Array<string | null>;
  } catch {
    return null;
  }
}

function persistEntryIds(
  storage: PopStateStorageLike | undefined,
  entryIds: readonly (string | null)[],
): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(entryIds));
  } catch {
    // Ignore storage quota or private-mode restrictions; fallback stepping still works.
  }
}

/**
 * Intercepts browser Back/Forward (`popstate`) before Expo Router's
 * `createMemoryHistory` listener runs.
 *
 * Tracks the ordered history entry IDs written by Expo Router (persisted in
 * `sessionStorage` so reloads keep the tab's full index). Canceling any
 * traversal reverts via `history.go(delta)` without calling `pushState` or
 * truncating intervening entries — and verifies it landed back on the saved
 * entry ID (stepping forward if pre-reload history was unknown). Confirming
 * navigates to or replays `popstate` at the browser's exact selected destination.
 */
export function createWebPopStateGuard(win: PopStateWindowLike): WebPopStateGuardController {
  let installed = false;
  let installGeneration = 0;
  let activeGuard: RouteLeaveGuard | null = null;
  let confirmInFlight = false;
  let isReverting = false;
  let revertingTargetId: string | null = null;
  let revertStepDirection: 1 | -1 = 1;
  let revertStepsRemaining = 0;
  let pendingDecisionAfterRevert: (() => void) | null = null;
  let isConfirmNavigating = false;
  let confirmNavigatingTargetId: string | null = null;
  let confirmStepDirection: 1 | -1 = -1;
  let confirmStepsRemaining = 0;
  let isReplaying = false;
  let revertResetTimer: ReturnType<typeof setTimeout> | null = null;
  let confirmNavResetTimer: ReturnType<typeof setTimeout> | null = null;
  let entryIds: Array<string | null> = [];
  let currentIdx = 0;
  let writeCommitVersion = 0;

  let origPushState: PopStateWindowLike["history"]["pushState"] | null = null;
  let origReplaceState: PopStateWindowLike["history"]["replaceState"] | null = null;

  const clearConfirmNavState = (notifyCancelled = false) => {
    const wasNavigating = isConfirmNavigating;
    isConfirmNavigating = false;
    confirmNavigatingTargetId = null;
    confirmStepsRemaining = 0;
    if (confirmNavResetTimer !== null) {
      clearTimeout(confirmNavResetTimer);
      confirmNavResetTimer = null;
    }
    if (notifyCancelled && wasNavigating && !confirmInFlight) {
      notifyRouteLeaveGuardObservers(win, "cancelled");
    }
  };

  const armConfirmNavTimer = () => {
    if (confirmNavResetTimer !== null) {
      clearTimeout(confirmNavResetTimer);
    }
    confirmNavResetTimer = setTimeout(() => {
      clearConfirmNavState(true);
    }, REVERT_TIMEOUT_MS);
  };

  const clearRevertState = (notifyCancelled = false) => {
    const wasReverting = isReverting;
    const deferred = pendingDecisionAfterRevert;
    pendingDecisionAfterRevert = null;
    isReverting = false;
    revertingTargetId = null;
    revertStepsRemaining = 0;
    if (revertResetTimer !== null) {
      clearTimeout(revertResetTimer);
      revertResetTimer = null;
    }
    if (deferred) {
      deferred();
      return;
    }
    if (notifyCancelled && wasReverting && !confirmInFlight) {
      notifyRouteLeaveGuardObservers(win, "cancelled");
    }
  };

  const armRevertTimer = () => {
    if (revertResetTimer !== null) {
      clearTimeout(revertResetTimer);
    }
    revertResetTimer = setTimeout(() => {
      clearRevertState(true);
    }, REVERT_TIMEOUT_MS);
  };

  const revertToSavedEntry = (savedId: string | null, returnDelta: number) => {
    isReverting = true;
    revertingTargetId = savedId;
    revertStepDirection = returnDelta >= 0 ? 1 : -1;
    revertStepsRemaining = MAX_REVERT_STEPS;
    armRevertTimer();
    try {
      win.history.go(returnDelta);
    } catch {
      clearRevertState(true);
    }
  };

  const navigateToConfirmedTarget = (targetId: string | null, delta: number) => {
    isConfirmNavigating = true;
    confirmNavigatingTargetId = targetId;
    confirmStepDirection = delta >= 0 ? 1 : -1;
    confirmStepsRemaining = MAX_REVERT_STEPS;
    armConfirmNavTimer();
    try {
      win.history.go(delta);
    } catch {
      clearConfirmNavState(true);
    }
  };

  const resolveTargetIndex = (state: unknown): number => {
    const targetId = readHistoryStateId(state);
    if (!targetId) {
      return -1;
    }
    return entryIds.indexOf(targetId);
  };

  const resolveLiveIndex = (): number => {
    const liveIdx = resolveTargetIndex(win.history.state);
    return liveIdx >= 0 ? liveIdx : currentIdx;
  };

  const handleRevertPopState = (event: PopStateEvent) => {
    event.stopImmediatePropagation();
    const landedId = readHistoryStateId(event.state);
    if (revertingTargetId !== null && landedId !== revertingTargetId && revertStepsRemaining > 0) {
      revertStepsRemaining -= 1;
      armRevertTimer();
      try {
        win.history.go(revertStepDirection);
      } catch {
        clearRevertState(true);
      }
      return;
    }
    const landedIdx = resolveTargetIndex(event.state);
    if (landedIdx >= 0) {
      currentIdx = landedIdx;
    }
    clearRevertState(true);
  };

  const handleConfirmNavPopState = (event: PopStateEvent) => {
    const landedId = readHistoryStateId(event.state);
    if (
      confirmNavigatingTargetId !== null &&
      landedId !== confirmNavigatingTargetId &&
      confirmStepsRemaining > 0
    ) {
      event.stopImmediatePropagation();
      confirmStepsRemaining -= 1;
      armConfirmNavTimer();
      try {
        win.history.go(confirmStepDirection);
      } catch {
        clearConfirmNavState(true);
      }
      return;
    }
    const landedIdx = resolveTargetIndex(event.state);
    if (landedIdx >= 0) {
      currentIdx = landedIdx;
    }
    clearConfirmNavState();
    // Let this real browser popstate at the confirmed destination propagate to Expo Router.
  };

  const finishConfirmDecision = (
    confirmed: boolean,
    savedId: string | null,
    targetId: string | null,
    fallbackReturnDelta: number,
  ) => {
    const liveId = readHistoryStateId(win.history.state);
    const liveIdx = resolveTargetIndex(win.history.state);

    if (confirmed) {
      if (targetId !== null && liveId === targetId) {
        isReplaying = true;
        win.dispatchEvent(createPopStateEvent(win.history.state));
        return;
      }
      const targetIdx = targetId ? entryIds.indexOf(targetId) : -1;
      const isAtSavedEntry = savedId !== null ? liveId === savedId : liveIdx === currentIdx;
      let delta = 0;
      if (targetIdx >= 0 && liveIdx >= 0) {
        delta = targetIdx - liveIdx;
      } else if (isAtSavedEntry && fallbackReturnDelta !== 0) {
        delta = -fallbackReturnDelta;
      }
      if (delta !== 0) {
        navigateToConfirmedTarget(targetId, delta);
        return;
      }
      isReplaying = true;
      win.dispatchEvent(createPopStateEvent(win.history.state));
      return;
    }

    if (savedId !== null && liveId === savedId) {
      if (liveIdx >= 0) {
        currentIdx = liveIdx;
      }
      notifyRouteLeaveGuardObservers(win, "cancelled");
      return;
    }
    const savedIdx = savedId ? entryIds.indexOf(savedId) : -1;
    const liveReturnDelta =
      savedIdx >= 0 && liveIdx >= 0 ? savedIdx - liveIdx : fallbackReturnDelta;
    if (liveReturnDelta !== 0) {
      revertToSavedEntry(savedId, liveReturnDelta);
    } else {
      notifyRouteLeaveGuardObservers(win, "cancelled");
    }
  };

  const handlePopState = (event: PopStateEvent) => {
    if (isReverting) {
      handleRevertPopState(event);
      return;
    }

    if (isConfirmNavigating) {
      handleConfirmNavPopState(event);
      return;
    }

    const targetIdx = resolveTargetIndex(event.state);

    if (isReplaying) {
      isReplaying = false;
      if (targetIdx >= 0) {
        currentIdx = targetIdx;
      }
      return;
    }

    const guard = activeGuard;
    if (!guard?.isDirty()) {
      if (targetIdx >= 0) {
        currentIdx = targetIdx;
      }
      return;
    }

    event.stopImmediatePropagation();
    const savedId = entryIds[currentIdx] ?? null;
    const targetId = readHistoryStateId(event.state);
    const returnDelta = targetIdx >= 0 ? currentIdx - targetIdx : 1;

    if (confirmInFlight) {
      if (returnDelta !== 0) {
        revertToSavedEntry(savedId, returnDelta);
      }
      return;
    }

    confirmInFlight = true;
    const myInstallGeneration = installGeneration;
    notifyRouteLeaveGuardObservers(win, "pending");
    const confirmAndResolve = async () => {
      let confirmed = false;
      try {
        confirmed = await guard.confirmDiscard();
      } catch {
        confirmed = false;
      } finally {
        if (installGeneration === myInstallGeneration) {
          confirmInFlight = false;
        }
      }
      if (!installed || installGeneration !== myInstallGeneration) {
        return;
      }
      if (isReverting) {
        pendingDecisionAfterRevert = () => {
          if (installed && installGeneration === myInstallGeneration) {
            finishConfirmDecision(confirmed, savedId, targetId, returnDelta);
          }
        };
        return;
      }
      finishConfirmDecision(confirmed, savedId, targetId, returnDelta);
    };
    void confirmAndResolve();
  };

  return {
    install() {
      if (installed) {
        return;
      }
      installed = true;
      installGeneration += 1;
      const initialId = readHistoryStateId(win.history.state);
      const stored = loadStoredEntryIds(win.sessionStorage);
      const storedIdx = stored && initialId ? stored.indexOf(initialId) : -1;
      if (stored && storedIdx >= 0) {
        entryIds = stored;
        currentIdx = storedIdx;
      } else {
        entryIds = [initialId];
        currentIdx = 0;
        persistEntryIds(win.sessionStorage, entryIds);
      }

      origPushState = win.history.pushState;
      origReplaceState = win.history.replaceState;

      win.history.pushState = (data, unused, url) => {
        const baseIdx = resolveLiveIndex();
        const nextId = readHistoryStateId(data);
        const prevEntryIds = entryIds;
        const prevCurrentIdx = currentIdx;
        const prevCommitVersion = writeCommitVersion;
        // Commit before origPushState so synchronous currententrychange re-entry sees
        // the exact pushed entry; roll back on throw or Navigation API cancellation.
        entryIds = entryIds.slice(0, baseIdx + 1);
        entryIds.push(nextId);
        currentIdx = entryIds.length - 1;
        try {
          origPushState?.call(win.history, data, unused, url);
        } catch (error) {
          if (writeCommitVersion === prevCommitVersion) {
            entryIds = prevEntryIds;
            currentIdx = prevCurrentIdx;
          }
          throw error;
        }
        if (writeCommitVersion !== prevCommitVersion) {
          return;
        }
        if (!didNativeReplaceApply(win, nextId, url)) {
          entryIds = prevEntryIds;
          currentIdx = prevCurrentIdx;
          return;
        }
        writeCommitVersion += 1;
        persistEntryIds(win.sessionStorage, entryIds);
      };

      win.history.replaceState = (data, unused, url) => {
        const targetIdx = resolveLiveIndex();
        const nextId = readHistoryStateId(data);
        const prevEntryIds = entryIds;
        const prevCurrentIdx = currentIdx;
        const prevCommitVersion = writeCommitVersion;
        entryIds = entryIds.slice();
        entryIds[targetIdx] = nextId;
        if (!confirmInFlight && !isReverting) {
          currentIdx = targetIdx;
        }
        try {
          origReplaceState?.call(win.history, data, unused, url);
        } catch (error) {
          if (writeCommitVersion === prevCommitVersion) {
            entryIds = prevEntryIds;
            currentIdx = prevCurrentIdx;
          }
          throw error;
        }
        if (writeCommitVersion !== prevCommitVersion) {
          return;
        }
        if (!didNativeReplaceApply(win, nextId, url)) {
          entryIds = prevEntryIds;
          currentIdx = prevCurrentIdx;
          return;
        }
        writeCommitVersion += 1;
        persistEntryIds(win.sessionStorage, entryIds);
      };

      win.addEventListener("popstate", handlePopState);
    },
    register(guard) {
      activeGuard = guard;
      return () => {
        if (activeGuard === guard) {
          activeGuard = null;
        }
      };
    },
    dispose() {
      if (!installed) {
        return;
      }
      const hadPendingConfirm = confirmInFlight;
      const hadPendingRevert = isReverting;
      const hadPendingConfirmNav = isConfirmNavigating;
      installed = false;
      installGeneration += 1;
      activeGuard = null;
      confirmInFlight = false;
      isReplaying = false;
      pendingDecisionAfterRevert = null;
      clearRevertState();
      clearConfirmNavState();
      if (hadPendingConfirm || hadPendingRevert || hadPendingConfirmNav) {
        notifyRouteLeaveGuardObservers(win, "cancelled");
      }
      win.removeEventListener("popstate", handlePopState);
      if (origPushState) {
        win.history.pushState = origPushState;
        origPushState = null;
      }
      if (origReplaceState) {
        win.history.replaceState = origReplaceState;
        origReplaceState = null;
      }
    },
  };
}

let sharedController: WebPopStateGuardController | null = null;

function getSharedController(): WebPopStateGuardController | null {
  if (typeof window === "undefined") {
    return null;
  }
  if (!sharedController) {
    sharedController = createWebPopStateGuard(window);
  }
  return sharedController;
}

export function installRouteLeavePopStateGuard(): void {
  getSharedController()?.install();
}

export function registerRouteLeaveGuard(guard: RouteLeaveGuard | null): () => void {
  const controller = getSharedController();
  if (!controller) {
    return () => {};
  }
  controller.install();
  return controller.register(guard);
}
