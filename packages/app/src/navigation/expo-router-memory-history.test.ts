import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createMemoryHistory as CreateMemoryHistoryFn } from "expo-router/build/fork/createMemoryHistory";

const nodeRequire = createRequire(import.meta.url);
const forkHistoryModule = nodeRequire("expo-router/build/fork/createMemoryHistory") as {
  createMemoryHistory: typeof CreateMemoryHistoryFn;
};
const nativeHistoryModule = nodeRequire(
  "expo-router/build/react-navigation/native/createMemoryHistory",
) as {
  createMemoryHistory: typeof CreateMemoryHistoryFn;
};

interface SimulatedEntry {
  state: unknown;
  pathname: string;
  search: string;
  hash: string;
}

interface QueuedTraversal {
  targetEntry: SimulatedEntry;
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function parseUrlParts(url: string | URL | null | undefined, current: SimulatedEntry) {
  if (url == null) {
    return { pathname: current.pathname, search: current.search, hash: current.hash };
  }
  const raw = typeof url === "string" ? url : url.toString();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    const parsed = new URL(raw);
    if (parsed.origin !== "http://localhost") {
      const error = new Error("Blocked cross-origin History API call");
      error.name = "SecurityError";
      throw error;
    }
    return { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash };
  }
  const parsed = new URL(raw, "http://localhost");
  return { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash };
}

function createBrowserHarness(options?: {
  initialPath?: string;
  goDelayMs?: number | null;
  includeNavigationApi?: boolean;
  externalBackFloor?: number;
}) {
  const initialParts = parseUrlParts(options?.initialPath ?? "/", {
    state: null,
    pathname: "/",
    search: "",
    hash: "",
  });
  let entries: SimulatedEntry[] = [{ state: null, ...initialParts }];
  let cursor = 0;
  let goDelayMs: number | null = options?.goDelayMs === undefined ? 10 : options.goDelayMs;
  const externalBackFloor = options?.externalBackFloor ?? 0;
  const listeners = new Set<(event: PopStateEvent) => void>();
  const queued: QueuedTraversal[] = [];
  let throwOnGo = false;
  let nativeGoCalls = 0;
  let onBeforePushOrReplace: (() => boolean | void) | null = null;
  let onGo: ((delta: number) => void) | null = null;

  const current = () => entries[cursor]!;

  const dispatchPopState = () => {
    const event = { state: current().state } as PopStateEvent;
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  const deliverTraversal = (task: QueuedTraversal) => {
    const pos = queued.indexOf(task);
    if (pos >= 0) {
      queued.splice(pos, 1);
    }
    if (task.cancelled) {
      return;
    }
    const targetIdx = entries.indexOf(task.targetEntry);
    if (targetIdx < 0) {
      return;
    }
    cursor = targetIdx;
    dispatchPopState();
  };

  const location = {
    get pathname() {
      return current().pathname;
    },
    get search() {
      return current().search;
    },
    get hash() {
      return current().hash;
    },
    get href() {
      const c = current();
      return `http://localhost${c.pathname}${c.search}${c.hash}`;
    },
  };

  const history = {
    get length() {
      return entries.length;
    },
    get state() {
      return current().state;
    },
    pushState(state: unknown, _unused: string, url?: string | URL | null) {
      const parts = parseUrlParts(url, current());
      if (onBeforePushOrReplace?.() === false) {
        return;
      }
      const kept = new Set(entries.slice(0, cursor + 1));
      for (const task of queued) {
        if (!kept.has(task.targetEntry)) {
          task.cancelled = true;
          if (task.timer !== null) {
            clearTimeout(task.timer);
            task.timer = null;
          }
        }
      }
      entries = entries.slice(0, cursor + 1);
      entries.push({ state, ...parts });
      cursor = entries.length - 1;
    },
    replaceState(state: unknown, _unused: string, url?: string | URL | null) {
      const parts = parseUrlParts(url, current());
      if (onBeforePushOrReplace?.() === false) {
        return;
      }
      entries[cursor] = { state, ...parts };
    },
    go(delta = 0) {
      nativeGoCalls += 1;
      onGo?.(delta);
      if (throwOnGo) {
        throw new Error("Simulated history.go failure");
      }
      if (delta === 0) {
        return;
      }
      const nextIdx = cursor + delta;
      if (nextIdx < externalBackFloor || nextIdx >= entries.length) {
        return;
      }
      if (goDelayMs === null) {
        return;
      }
      const task: QueuedTraversal = {
        targetEntry: entries[nextIdx]!,
        cancelled: false,
        timer: null,
      };
      queued.push(task);
      task.timer = setTimeout(() => {
        task.timer = null;
        deliverTraversal(task);
      }, goDelayMs);
    },
  };

  const navigation = options?.includeNavigationApi
    ? {
        get currentEntry() {
          return { index: Math.max(0, cursor - externalBackFloor) };
        },
        entries() {
          return entries
            .slice(externalBackFloor)
            .map((entry, idx) => ({ index: idx, url: `http://localhost${entry.pathname}` }));
        },
      }
    : undefined;

  const win: Record<string | symbol, unknown> = {
    document: { title: "Paseo" },
    location,
    history,
    ...(navigation ? { navigation } : {}),
    addEventListener(type: string, listener: (event: PopStateEvent) => void) {
      if (type === "popstate") {
        listeners.add(listener);
      }
    },
    removeEventListener(type: string, listener: (event: PopStateEvent) => void) {
      if (type === "popstate") {
        listeners.delete(listener);
      }
    },
  };

  return {
    win,
    location,
    history,
    setGoDelay(delayMs: number | null) {
      goDelayMs = delayMs;
    },
    setThrowOnGo(shouldThrow: boolean) {
      throwOnGo = shouldThrow;
    },
    setOnBeforePushOrReplace(fn: (() => boolean | void) | null) {
      onBeforePushOrReplace = fn;
    },
    setOnGo(fn: ((delta: number) => void) | null) {
      onGo = fn;
    },
    getNativeGoCalls() {
      return nativeGoCalls;
    },
    getListenerCount() {
      return listeners.size;
    },
    userNavigate(delta: number) {
      const nextIdx = cursor + delta;
      if (nextIdx < 0 || nextIdx >= entries.length) {
        return;
      }
      cursor = nextIdx;
      dispatchPopState();
    },
  };
}

function stubState(name: string) {
  return {
    key: `stack-${name}`,
    index: 0,
    routeNames: [name],
    routes: [{ key: `${name}-1`, name }],
    type: "stack",
    stale: false as const,
  };
}

describe.each([
  ["fork", forkHistoryModule.createMemoryHistory],
  ["react-navigation/native", nativeHistoryModule.createMemoryHistory],
])("patched expo-router (%s)", (_label, createMemoryHistory) => {
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
    if (originalLocation === undefined) {
      delete (globalThis as { location?: unknown }).location;
    } else {
      Object.defineProperty(globalThis, "location", {
        value: originalLocation,
        configurable: true,
        writable: true,
      });
    }
  });

  function installHarness(options?: Parameters<typeof createBrowserHarness>[0]) {
    const harness = createBrowserHarness(options);
    Object.defineProperty(globalThis, "window", {
      value: harness.win,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "location", {
      value: harness.location,
      configurable: true,
      writable: true,
    });
    return harness;
  }

  it("fails closed on unknown timeout and keeps coordinator/listeners spotless", async () => {
    const harness = installHarness({ initialPath: "/A", goDelayMs: null });
    const history = createMemoryHistory();
    const externalPopStates: string[] = [];
    const unsubscribe = history.listen(() => {
      externalPopStates.push(harness.location.pathname);
    });

    history.replace({ path: "/A", state: stubState("A") });
    history.push({ path: "/B", state: stubState("B") });

    const goPromise = history.go(-1);
    const rejection = expect(goPromise).rejects.toThrow("History traversal timed out.");
    await vi.advanceTimersByTimeAsync(2000);
    await rejection;

    expect(harness.location.pathname).toBe("/B");
    expect(history.index).toBe(1);
    expect(harness.getListenerCount()).toBe(1);

    harness.userNavigate(-1);
    expect(externalPopStates).toEqual(["/A"]);
    unsubscribe();
    expect(harness.getListenerCount()).toBe(0);
    expect(harness.win[Symbol.for("paseo.expoMemoryHistory.coordinator")]).toBeUndefined();
  });

  it("bounds 1000 alternating go(-1)/go(+1) calls to O(1) native calls and 1 active patch timer", async () => {
    const harness = installHarness({ initialPath: "/A", goDelayMs: 20 });
    const history = createMemoryHistory();
    history.replace({ path: "/A", state: stubState("A") });
    history.push({ path: "/B", state: stubState("B") });

    const settled: Promise<unknown>[] = [];
    let lastPromise: Promise<void> | undefined;
    let peakTimers = 0;
    for (let i = 0; i < 1000; i++) {
      const p = history.go(i % 2 === 0 ? -1 : 1);
      lastPromise = p;
      peakTimers = Math.max(peakTimers, vi.getTimerCount());
      settled.push(Promise.resolve(p).catch(() => "rejected"));
    }

    // 1 patch timeout timer + 1 simulated browser delivery timer = peak 2 timers total.
    expect(peakTimers).toBeLessThanOrEqual(2);
    expect(harness.getNativeGoCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(60);
    await expect(lastPromise).resolves.toBeUndefined();
    await Promise.all(settled);
    expect(harness.getNativeGoCalls()).toBe(2);
    expect(harness.location.pathname).toBe("/B");
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.getListenerCount()).toBe(0);
  });

  it("cleans up queuedGo created during synchronous re-entry inside throwing history.go()", async () => {
    const harness = installHarness({ initialPath: "/A", goDelayMs: 20 });
    const history = createMemoryHistory();
    history.replace({ path: "/A", state: stubState("A") });
    history.push({ path: "/B", state: stubState("B") });
    history.push({ path: "/C", state: stubState("C") });

    let nestedPromise: Promise<void> | undefined;
    let injected = false;
    harness.setOnGo(() => {
      if (!injected) {
        injected = true;
        nestedPromise = history.go(-1);
        throw new Error("Native go exploded");
      }
    });

    const outerPromise = history.go(-1);
    const outerResult = outerPromise?.then(
      () => "resolved",
      (err: Error & { code?: string }) => ({ message: err.message, code: err.code }),
    );
    const nestedResult = nestedPromise?.then(
      () => "resolved",
      (err: Error & { code?: string }) => ({ message: err.message, code: err.code }),
    );

    expect(await outerResult).toEqual({
      message: "History was changed during navigation.",
      code: "INTERRUPTED",
    });
    expect(await nestedResult).toEqual({
      message: "Native go exploded",
      code: "NATIVE_ERROR",
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.getListenerCount()).toBe(0);
    expect(harness.win[Symbol.for("paseo.routeLeaveGuard.observers")]).toBeUndefined();

    // Next normal go(-1) steps back exactly once (/C -> /B), not twice.
    harness.setOnGo(null);
    const cleanGo = history.go(-1);
    await vi.advanceTimersByTimeAsync(25);
    await expect(cleanGo).resolves.toBeUndefined();
    expect(harness.location.pathname).toBe("/B");
  });

  it("rolls back outer push/replace even after a failed nested write attempt", () => {
    const harness = installHarness({ initialPath: "/A", goDelayMs: 20 });
    const history = createMemoryHistory();
    history.replace({ path: "/A", state: stubState("A") });
    history.push({ path: "/B", state: stubState("B") });

    // Outer push('/D') triggers a nested failing cross-origin push(), then outer throws too.
    let nestedTried = false;
    harness.setOnBeforePushOrReplace(() => {
      if (!nestedTried) {
        nestedTried = true;
        try {
          history.push({ path: "https://evil.example/X", state: stubState("X") });
        } catch {
          // Swallowed inside interceptor; outer then throws before mutating browser history.
        }
        throw new Error("Outer push failed");
      }
    });
    expect(() => history.push({ path: "/D", state: stubState("D") })).toThrow("Outer push failed");
    harness.setOnBeforePushOrReplace(null);

    expect(history.index).toBe(1);
    expect(history.get(1)?.path).toBe("/B");
    expect(history.get(2)).toBeUndefined();

    // Outer push('/D2') cancelled silently (like Navigation API preventDefault) after failed nested write.
    nestedTried = false;
    harness.setOnBeforePushOrReplace(() => {
      if (!nestedTried) {
        nestedTried = true;
        try {
          history.push({ path: "https://evil.example/X2", state: stubState("X2") });
        } catch {
          // Swallowed inside navigate handler; outer is preventDefault'd.
        }
        return false;
      }
    });
    history.push({ path: "/D2", state: stubState("D2") });
    harness.setOnBeforePushOrReplace(null);
    expect(history.index).toBe(1);
    expect(history.get(1)?.path).toBe("/B");
    expect(history.get(2)).toBeUndefined();

    // Same for replace() throwing after a failed nested replace().
    nestedTried = false;
    harness.setOnBeforePushOrReplace(() => {
      if (!nestedTried) {
        nestedTried = true;
        try {
          history.replace({ path: "https://evil.example/Y", state: stubState("Y") });
        } catch {
          // Swallowed inside interceptor; outer then throws before mutating browser history.
        }
        throw new Error("Outer replace failed");
      }
    });
    expect(() => history.replace({ path: "/E", state: stubState("E") })).toThrow(
      "Outer replace failed",
    );
    harness.setOnBeforePushOrReplace(null);
    expect(history.index).toBe(1);
    expect(history.get(1)?.path).toBe("/B");
  });

  it("notifies external listeners on every reconcile failure exit (throw, no-op timeout, budget cap)", async () => {
    // 1. Reconcile throw -> notifies listener of /A.
    const h1 = installHarness({ initialPath: "/A", goDelayMs: 20 });
    const hist1 = createMemoryHistory();
    const seen1: string[] = [];
    const unsub1 = hist1.listen(() => seen1.push(h1.location.pathname));
    hist1.replace({ path: "/A", state: stubState("A") });
    hist1.push({ path: "/B", state: stubState("B") });
    const g1 = hist1.go(-1);
    hist1.push({ path: "/C", state: stubState("C") });
    await expect(g1).rejects.toThrow("History was changed during navigation.");
    h1.setThrowOnGo(true);
    await vi.advanceTimersByTimeAsync(25);
    expect(h1.location.pathname).toBe("/A");
    expect(seen1).toEqual(["/A"]);
    unsub1();

    // 2. Reconcile no-op timeout -> notifies listener of /A.
    const h2 = installHarness({ initialPath: "/A", goDelayMs: 20 });
    const hist2 = createMemoryHistory();
    const seen2: string[] = [];
    const unsub2 = hist2.listen(() => seen2.push(h2.location.pathname));
    hist2.replace({ path: "/A", state: stubState("A") });
    hist2.push({ path: "/B", state: stubState("B") });
    const g2 = hist2.go(-1);
    hist2.push({ path: "/C", state: stubState("C") });
    await expect(g2).rejects.toThrow("History was changed during navigation.");
    h2.setGoDelay(null);
    await vi.advanceTimersByTimeAsync(2025);
    expect(h2.location.pathname).toBe("/A");
    expect(seen2).toEqual(["/A"]);
    unsub2();

    // 3. Budget cap (>64 steps) -> stops at /64 and notifies listener.
    const h3 = installHarness({ initialPath: "/0", goDelayMs: 5 });
    const hist3 = createMemoryHistory();
    const seen3: string[] = [];
    const unsub3 = hist3.listen(() => seen3.push(h3.location.pathname));
    hist3.replace({ path: "/0", state: stubState("0") });
    for (let i = 1; i <= 70; i++) {
      hist3.push({ path: `/${i}`, state: stubState(String(i)) });
    }
    const g3 = hist3.go(-70);
    hist3.push({ path: "/Z", state: stubState("Z") });
    await expect(g3).rejects.toThrow("History was changed during navigation.");
    await vi.advanceTimersByTimeAsync(500);
    expect(h3.location.pathname).toBe("/64");
    expect(seen3).toEqual(["/64"]);
    unsub3();
  });

  it("clamps confirmed out-of-bounds traversals synchronously via Navigation API", () => {
    const harness = installHarness({
      initialPath: "/A",
      goDelayMs: null,
      includeNavigationApi: true,
      externalBackFloor: 1,
    });
    const history = createMemoryHistory();
    history.replace({ path: "/A", state: stubState("A") });
    history.push({ path: "/B", state: stubState("B") });

    expect(history.go(-1)).toBeUndefined();
    expect(harness.getListenerCount()).toBe(0);
  });

  it("cleans up coordinator when window.history.go() throws a read-only DOMException", async () => {
    const harness = installHarness({ initialPath: "/A", goDelayMs: 20 });
    const history = createMemoryHistory();
    history.replace({ path: "/A", state: stubState("A") });
    history.push({ path: "/B", state: stubState("B") });

    harness.setOnGo(() => {
      throw new DOMException("Native go blocked", "SecurityError");
    });

    await expect(history.go(-1)).rejects.toMatchObject({
      message: "Native go blocked",
      code: "NATIVE_ERROR",
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(harness.getListenerCount()).toBe(0);
    expect(harness.win[Symbol.for("paseo.expoMemoryHistory.coordinator")]).toBeUndefined();

    // Subsequent valid traversal succeeds cleanly instead of timing out.
    harness.setOnGo(null);
    const nextGo = history.go(-1);
    await vi.advanceTimersByTimeAsync(25);
    await expect(nextGo).resolves.toBeUndefined();
    expect(harness.location.pathname).toBe("/A");
  });

  it("rejects cross-instance queued go() and notifies listeners when previous instance lands on unknown entry", async () => {
    const harness = installHarness({ initialPath: "/A", goDelayMs: 25 });
    const oldHistory = createMemoryHistory() as ReturnType<typeof createMemoryHistory> & {
      cancelPending?: () => void;
    };
    oldHistory.replace({ path: "/A", state: stubState("A") });
    oldHistory.push({ path: "/B", state: stubState("B") });

    const oldGo = oldHistory.go(-1);
    oldHistory.cancelPending?.();
    await expect(oldGo).rejects.toThrow("History was changed during navigation.");

    const newHistory = createMemoryHistory();
    const seen: string[] = [];
    const unsub = newHistory.listen(() => seen.push(harness.location.pathname));
    newHistory.replace({ path: "/Recovered", state: stubState("Recovered") });
    newHistory.push({ path: "/X", state: stubState("X") });

    const queuedBack = newHistory.go(-1);
    const queuedResult = queuedBack?.then(
      () => "resolved",
      (err: Error & { code?: string }) => ({ message: err.message, code: err.code }),
    );
    await vi.advanceTimersByTimeAsync(30);

    expect(await queuedResult).toEqual({
      message: "History was changed during navigation.",
      code: "INTERRUPTED",
    });
    expect(harness.location.pathname).toBe("/A");
    expect(seen).toEqual(["/A"]);
    unsub();
  });
});
