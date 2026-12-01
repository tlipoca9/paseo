import { describe, expect, it } from "vitest";
import type { DesktopSystemHealthSnapshot } from "@/desktop/host";
import {
  createRenderBudgetCoordinator,
  RENDER_BUDGET_IDLE_DORMANCY_MS,
  type RenderBudgetTimerPort,
} from "@/render-budget/coordinator";
import {
  createSystemHealthPoller,
  formatBytesCompact,
  getWorstServiceStatus,
  resolveSystemHealthPollIntervalMs,
  SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS,
} from "@/agent-stream/extensions-rail/use-system-health";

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
    scheduleTimeout(callback, delayMs) {
      const id = nextId++;
      tasks.set(id, { id, runAtMs: nowMs + Math.max(0, delayMs), callback });
      return () => {
        tasks.delete(id);
      };
    },
  };

  async function flushMicrotasks(): Promise<void> {
    for (let index = 0; index < 4; index += 1) {
      await Promise.resolve();
    }
  }

  async function advanceBy(ms: number): Promise<void> {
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
      await flushMicrotasks();
    }
    nowMs = targetNowMs;
  }

  return {
    timers,
    advanceBy,
    flushMicrotasks,
    activeTimerCount: () => tasks.size,
  };
}

function makeHealthSnapshot(cpuPercent: number, timestamp: number): DesktopSystemHealthSnapshot {
  return {
    timestamp,
    cpu: { percent: cpuPercent, cores: 8, loadAvg1m: 1.5 },
    memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, percent: 50 },
    disk: {
      mount: "/",
      usedBytes: 100 * 1024 ** 3,
      freeBytes: 150 * 1024 ** 3,
      totalBytes: 250 * 1024 ** 3,
      percent: 40,
    },
    services: [{ id: "svc", name: "Service", status: "ok", summary: "running" }],
  };
}

describe("resolveSystemHealthPollIntervalMs", () => {
  it("computes normal, backed-off, and stopped intervals from the poll-rate multiplier", () => {
    expect(resolveSystemHealthPollIntervalMs(SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS, 1)).toBe(6_000);
    expect(resolveSystemHealthPollIntervalMs(SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS, 0.25)).toBe(
      24_000,
    );
    expect(resolveSystemHealthPollIntervalMs(SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS, 0)).toBeNull();
  });
});

describe("createSystemHealthPoller", () => {
  it("stops all health polling and timers during hidden, occluded, and 15s dormant states", async () => {
    const fake = createFakeClockAndTimers(1_000);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });
    let fetchCount = 0;

    const poller = createSystemHealthPoller({
      baseIntervalMs: SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS,
      timers: fake.timers,
      getPollRateMultiplier: () => coordinator.getDecision().pollRateMultiplier,
      subscribePollRate: (listener) => coordinator.subscribe(listener),
      fetchHealth: async () => {
        fetchCount += 1;
        return makeHealthSnapshot(20 + fetchCount, fake.timers.now());
      },
    });

    const release = poller.retain();
    await fake.flushMicrotasks();
    expect(fetchCount).toBe(1);
    expect(poller.getSnapshot().cpuHistory).toEqual([21]);

    // Normal poll at 6s while focused & active.
    await fake.advanceBy(6_000);
    expect(fetchCount).toBe(2);

    // Hide window -> stops immediately and schedules zero timers.
    coordinator.setWindowState({ visible: false });
    expect(fake.activeTimerCount()).toBe(0);
    await fake.advanceBy(60_000);
    expect(fetchCount).toBe(2);
    expect(fake.activeTimerCount()).toBe(0);

    // Show & focus -> stale (> 6s elapsed), polls immediately.
    coordinator.setWindowState({ visible: true, occluded: false, focused: true });
    coordinator.recordInteraction();
    await fake.flushMicrotasks();
    expect(fetchCount).toBe(3);

    // Occlude -> stops immediately.
    coordinator.setWindowState({ occluded: true });
    expect(fake.activeTimerCount()).toBe(0);
    await fake.advanceBy(60_000);
    expect(fetchCount).toBe(3);

    // Wake and then let 15s idle dormancy engage.
    coordinator.setWindowState({ visible: true, occluded: false, focused: true });
    coordinator.recordInteraction();
    await fake.flushMicrotasks();
    expect(fetchCount).toBe(4);

    // Advance past 15s idle (polls at 6s and 12s, then dormant at 15s -> 0 timers).
    await fake.advanceBy(RENDER_BUDGET_IDLE_DORMANCY_MS);
    expect(coordinator.getDecision().dormant).toBe(true);
    expect(fetchCount).toBe(6);
    expect(fake.activeTimerCount()).toBe(0);

    await fake.advanceBy(120_000);
    expect(fetchCount).toBe(6);
    expect(fake.activeTimerCount()).toBe(0);

    // User interaction wakes immediately and polls because > 6s elapsed.
    coordinator.recordInteraction();
    await fake.flushMicrotasks();
    expect(fetchCount).toBe(7);

    release();
    coordinator.dispose();
  });

  it("backs off to 4x interval when poll-rate multiplier drops to 0.25", async () => {
    const fake = createFakeClockAndTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });
    let fetchCount = 0;

    const poller = createSystemHealthPoller({
      baseIntervalMs: SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS,
      timers: fake.timers,
      getPollRateMultiplier: () => coordinator.getDecision().pollRateMultiplier,
      subscribePollRate: (listener) => coordinator.subscribe(listener),
      fetchHealth: async () => {
        fetchCount += 1;
        return makeHealthSnapshot(10, fake.timers.now());
      },
    });

    // Keep awake with a visible running agent while blurred -> poll rate 0.25 (24s).
    coordinator.setVisibleRunningSource("agent-1", true);
    coordinator.setWindowState({ focused: false });
    expect(coordinator.getDecision().pollRateMultiplier).toBe(0.25);

    const release = poller.retain();
    await fake.flushMicrotasks();
    expect(fetchCount).toBe(1);

    await fake.advanceBy(23_999);
    expect(fetchCount).toBe(1);

    await fake.advanceBy(1);
    expect(fetchCount).toBe(2);

    release();
    coordinator.dispose();
  });

  it("does not schedule a follow-up timer if dormancy starts while a fetch is in flight", async () => {
    const fake = createFakeClockAndTimers(0);
    const coordinator = createRenderBudgetCoordinator({ timers: fake.timers });
    let resolveFetch: ((snapshot: DesktopSystemHealthSnapshot | null) => void) | null = null;

    const poller = createSystemHealthPoller({
      baseIntervalMs: SYSTEM_HEALTH_BASE_POLL_INTERVAL_MS,
      timers: fake.timers,
      getPollRateMultiplier: () => coordinator.getDecision().pollRateMultiplier,
      subscribePollRate: (listener) => coordinator.subscribe(listener),
      fetchHealth: () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    });

    const release = poller.retain();
    expect(resolveFetch).not.toBeNull();

    // Hide while fetch is still in flight.
    coordinator.setWindowState({ visible: false });
    resolveFetch!(makeHealthSnapshot(42, fake.timers.now()));
    await fake.flushMicrotasks();

    expect(poller.getSnapshot().snapshot?.cpu.percent).toBe(42);
    expect(fake.activeTimerCount()).toBe(0);

    release();
    coordinator.dispose();
  });
});

describe("system-health formatting helpers", () => {
  it("reports worst service status recursively and formats compact GiB values", () => {
    expect(
      getWorstServiceStatus([
        {
          id: "parent",
          name: "Parent",
          status: "ok",
          summary: "",
          children: [{ id: "child", name: "Child", status: "warn", summary: "" }],
        },
      ]),
    ).toBe("warn");
    expect(formatBytesCompact(0)).toBe("0G");
    expect(formatBytesCompact(150 * 1024 ** 3)).toBe("150G");
  });
});
