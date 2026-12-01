import { useEffect, useSyncExternalStore } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  getDesktopHost,
  type DesktopSystemHealthSnapshot,
  type DesktopSystemServiceNode,
  type DesktopSystemServiceStatus,
} from "@/desktop/host";
import type {
  RenderBudgetPollRateMultiplier,
  RenderBudgetTimerPort,
} from "@/render-budget/coordinator";
import { getRenderBudgetCoordinator } from "@/render-budget/runtime";

export const SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS = 6_000;
const MAX_CPU_HISTORY = 16;

export interface SystemHealthState {
  snapshot: DesktopSystemHealthSnapshot | null;
  cpuHistory: readonly number[];
  isSupported: boolean;
}

export interface SharedSystemHealthStoreState {
  snapshot: DesktopSystemHealthSnapshot | null;
  cpuHistory: readonly number[];
}

export interface SystemHealthPollerDeps {
  baseIntervalMs?: number;
  maxCpuHistory?: number;
  timers?: RenderBudgetTimerPort;
  getPollRateMultiplier: () => RenderBudgetPollRateMultiplier;
  subscribePollRate: (listener: () => void) => () => void;
  fetchHealth: () => Promise<DesktopSystemHealthSnapshot | null>;
}

export interface SystemHealthPoller {
  retain(): () => void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): SharedSystemHealthStoreState;
  reset(): void;
}

const INITIAL_SHARED_STATE: SharedSystemHealthStoreState = Object.freeze({
  snapshot: null,
  cpuHistory: Object.freeze([]),
});

const DEFAULT_TIMERS: RenderBudgetTimerPort = {
  now: () => Date.now(),
  scheduleTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    return () => clearTimeout(handle);
  },
};

export function resolveSystemHealthPollIntervalMs(
  baseIntervalMs: number,
  pollRateMultiplier: RenderBudgetPollRateMultiplier,
): number | null {
  if (pollRateMultiplier <= 0) {
    return null;
  }
  return Math.round(baseIntervalMs / pollRateMultiplier);
}

export function createSystemHealthPoller(deps: SystemHealthPollerDeps): SystemHealthPoller {
  const baseIntervalMs = deps.baseIntervalMs ?? SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS;
  const maxCpuHistory = deps.maxCpuHistory ?? MAX_CPU_HISTORY;
  const timers = deps.timers ?? DEFAULT_TIMERS;

  let state: SharedSystemHealthStoreState = INITIAL_SHARED_STATE;
  let lastPollAt = 0;
  let activePollers = 0;
  let pollInFlight = false;
  let cancelPollTimer: (() => void) | null = null;
  let unsubscribePollRate: (() => void) | null = null;
  const listeners = new Set<() => void>();

  function emitChange(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function clearPollTimer(): void {
    if (cancelPollTimer !== null) {
      cancelPollTimer();
      cancelPollTimer = null;
    }
  }

  function currentIntervalMs(): number | null {
    return resolveSystemHealthPollIntervalMs(baseIntervalMs, deps.getPollRateMultiplier());
  }

  function scheduleNextPoll(): void {
    clearPollTimer();
    if (activePollers <= 0 || pollInFlight) {
      return;
    }
    const intervalMs = currentIntervalMs();
    if (intervalMs === null) {
      return;
    }
    cancelPollTimer = timers.scheduleTimeout(() => {
      cancelPollTimer = null;
      void runPoll();
    }, intervalMs);
  }

  function syncWithPollRate(): void {
    clearPollTimer();
    if (activePollers <= 0 || pollInFlight) {
      return;
    }
    const intervalMs = currentIntervalMs();
    if (intervalMs === null) {
      return;
    }
    const elapsedMs = Math.max(0, timers.now() - lastPollAt);
    if (state.snapshot === null || elapsedMs >= intervalMs) {
      void runPoll();
      return;
    }
    cancelPollTimer = timers.scheduleTimeout(() => {
      cancelPollTimer = null;
      void runPoll();
    }, intervalMs - elapsedMs);
  }

  async function runPoll(): Promise<void> {
    if (activePollers <= 0 || pollInFlight) {
      return;
    }
    if (currentIntervalMs() === null) {
      clearPollTimer();
      return;
    }

    pollInFlight = true;
    try {
      const next = await deps.fetchHealth();
      lastPollAt = timers.now();
      if (next) {
        const updatedHistory = [...state.cpuHistory, next.cpu.percent];
        const trimmedHistory =
          updatedHistory.length > maxCpuHistory
            ? updatedHistory.slice(updatedHistory.length - maxCpuHistory)
            : updatedHistory;
        state = {
          snapshot: next,
          cpuHistory: trimmedHistory,
        };
        emitChange();
      }
    } catch {
      // Keep last known snapshot on transient IPC failure.
    } finally {
      pollInFlight = false;
      scheduleNextPoll();
    }
  }

  return {
    retain() {
      activePollers += 1;
      if (activePollers === 1) {
        unsubscribePollRate = deps.subscribePollRate(() => {
          syncWithPollRate();
        });
        syncWithPollRate();
      }

      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        activePollers = Math.max(0, activePollers - 1);
        if (activePollers === 0) {
          clearPollTimer();
          unsubscribePollRate?.();
          unsubscribePollRate = null;
        }
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    reset() {
      clearPollTimer();
      unsubscribePollRate?.();
      unsubscribePollRate = null;
      activePollers = 0;
      pollInFlight = false;
      lastPollAt = 0;
      state = INITIAL_SHARED_STATE;
      listeners.clear();
    },
  };
}

function getHealthFetcher(): (() => Promise<DesktopSystemHealthSnapshot | null>) | null {
  const fn = getDesktopHost()?.system?.getHealth;
  return typeof fn === "function" ? fn : null;
}

function getDefaultPollRateMultiplier(): RenderBudgetPollRateMultiplier {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return 0;
  }
  return getRenderBudgetCoordinator().getDecision().pollRateMultiplier;
}

const sharedSystemHealthPoller = createSystemHealthPoller({
  baseIntervalMs: SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS,
  getPollRateMultiplier: getDefaultPollRateMultiplier,
  subscribePollRate: (listener) => getRenderBudgetCoordinator().subscribe(listener),
  fetchHealth: async () => {
    const getHealth = getHealthFetcher();
    if (!getHealth) {
      return null;
    }
    return await getHealth();
  },
});

function subscribeSharedStore(listener: () => void): () => void {
  return sharedSystemHealthPoller.subscribe(listener);
}

function getSharedStoreSnapshot(): SharedSystemHealthStoreState {
  return sharedSystemHealthPoller.getSnapshot();
}

export function resetSharedSystemHealthForTest(): void {
  sharedSystemHealthPoller.reset();
}

export function getWorstServiceStatus(
  nodes: readonly DesktopSystemServiceNode[],
): DesktopSystemServiceStatus {
  let worst: DesktopSystemServiceStatus = "ok";
  const rank: Record<DesktopSystemServiceStatus, number> = {
    ok: 0,
    unknown: 1,
    warn: 2,
    error: 3,
  };

  function visit(list: readonly DesktopSystemServiceNode[]): void {
    for (const node of list) {
      if (rank[node.status] > rank[worst]) {
        worst = node.status;
      }
      if (node.children?.length) {
        visit(node.children);
      }
    }
  }

  visit(nodes);
  return worst;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0G";
  const gib = bytes / 1024 ** 3;
  if (gib >= 100) return `${Math.round(gib)}G`;
  if (gib >= 10) return `${gib.toFixed(1)}G`;
  return `${gib.toFixed(1)}G`;
}

export function useSystemHealth(enabled: boolean): SystemHealthState {
  const retainedPanelActive = useRetainedPanelActive();
  const isSupported = getHealthFetcher() !== null;
  const active = enabled && retainedPanelActive && isSupported;

  const state = useSyncExternalStore(
    subscribeSharedStore,
    getSharedStoreSnapshot,
    getSharedStoreSnapshot,
  );

  useEffect(() => {
    if (!active) return;
    return sharedSystemHealthPoller.retain();
  }, [active]);

  return {
    snapshot: state.snapshot,
    cpuHistory: state.cpuHistory,
    isSupported,
  };
}
