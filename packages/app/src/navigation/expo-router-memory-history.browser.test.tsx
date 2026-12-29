import React, { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory } from "expo-router/build/fork/createMemoryHistory";
import {
  series as forkSeries,
  useLinking as forkUseLinking,
} from "expo-router/build/fork/useLinking";
import {
  series as nativeSeries,
  useLinking as nativeUseLinking,
} from "expo-router/build/react-navigation/native/useLinking";
import { StoreContext } from "expo-router/build/global-state/storeContext";
import { createWebPopStateGuard } from "@/navigation/route-leave-guard/index.web";
import { stripHostWorkspaceRouteEchoSearchFromBrowserUrl } from "@/utils/host-route-browser";

interface SimpleStackState {
  key: string;
  index: number;
  routeNames: string[];
  routes: Array<{ key: string; name: string }>;
  type: "stack";
  stale: false;
}

function makeStackState(names: string[]): SimpleStackState {
  return {
    key: "stack-root",
    index: names.length - 1,
    routeNames: Array.from(new Set(names)),
    routes: names.map((name, idx) => ({ key: `${name}-${idx}`, name })),
    type: "stack",
    stale: false,
  };
}

function stubState(name: string): SimpleStackState {
  return makeStackState([name]);
}

function createFakeNavigationContainer(initialNames: string[]) {
  let state = makeStackState(initialNames);
  const store = { state } as { state: SimpleStackState };
  const listeners = new Set<() => void>();
  const resetCalls: SimpleStackState[] = [];
  const syncStore = () => {
    store.state = state;
  };
  syncStore();

  const nav = {
    getRootState: () => state,
    addListener(event: string, cb: () => void) {
      if (event === "state") {
        listeners.add(cb);
      }
      return () => {
        listeners.delete(cb);
      };
    },
    resetRoot(next: SimpleStackState) {
      resetCalls.push(next);
      state = next;
      syncStore();
      for (const cb of Array.from(listeners)) {
        cb();
      }
    },
    dispatch() {},
  };

  return {
    ref: { current: nav },
    store,
    resetCalls,
    getState: () => state,
    setState(names: string[]) {
      state = makeStackState(names);
      syncStore();
      for (const cb of Array.from(listeners)) {
        cb();
      }
    },
    setCustomState(next: SimpleStackState) {
      state = next;
      syncStore();
      for (const cb of Array.from(listeners)) {
        cb();
      }
    },
    emitSameState() {
      syncStore();
      for (const cb of Array.from(listeners)) {
        cb();
      }
    },
  };
}

function mountUseLinkingHarness(options: {
  useLinkingHook: typeof forkUseLinking;
  initialNames: string[];
  strictMode?: boolean;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const nav = createFakeNavigationContainer(options.initialNames);

  const linkingOptions = {
    enabled: true,
    config: {},
    getPathFromState: (state: SimpleStackState) => {
      const focused = state.routes[state.index];
      return `/${(focused?.name ?? "").split("#")[0]}`;
    },
    getStateFromPath: (path: string) => {
      const name = path.replace(/^\/+/, "") || "A";
      return makeStackState([name]);
    },
    getActionFromState: () => undefined,
  };

  let mountEffects = 0;

  function Host() {
    (options.useLinkingHook as unknown as (...args: unknown[]) => unknown)(
      nav.ref,
      linkingOptions,
      () => {},
    );
    useEffect(() => {
      mountEffects += 1;
    }, []);
    return null;
  }

  const wrapped = (
    <StoreContext.Provider value={nav.store as never}>
      <Host />
    </StoreContext.Provider>
  );
  const element = options.strictMode ? <StrictMode>{wrapped}</StrictMode> : wrapped;
  root.render(element);

  return {
    nav,
    getMountEffects: () => mountEffects,
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

function settleGoOutcome(promise: Promise<void> | undefined) {
  return Promise.resolve(promise).then(
    () => "resolved" as const,
    (err: Error & { code?: string }) => ({ code: err.code }),
  );
}

async function verifyCancelledPushPreservesPreviousState(
  nav: EventTarget,
  label: string,
  hook: typeof forkUseLinking,
) {
  const rA = `cancel-${label}-A`;
  const rB = `cancel-${label}-B`;
  const rC = `cancel-${label}-C`;
  const harness = mountUseLinkingHarness({
    useLinkingHook: hook,
    initialNames: [rA],
  });
  const blockB = (event: Event) => {
    const dest = (event as unknown as { destination?: { url?: string } }).destination?.url;
    if (dest && new URL(dest).pathname === `/${rB}`) {
      event.preventDefault();
    }
  };
  try {
    await vi.waitFor(() => {
      expect(harness.getMountEffects()).toBeGreaterThanOrEqual(1);
      expect(window.location.pathname).toBe(`/${rA}`);
    });
    const idA = (window.history.state as { id?: string } | null)?.id;
    nav.addEventListener("navigate", blockB);
    try {
      harness.nav.setState([rA, rB]);
      await new Promise((resolve) => window.setTimeout(resolve, 40));
      expect(window.location.pathname).toBe(`/${rA}`);
    } finally {
      nav.removeEventListener("navigate", blockB);
    }
    harness.nav.setState([rA, rC]);
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe(`/${rC}`);
    });
    const idC = (window.history.state as { id?: string } | null)?.id;
    expect(idC).toBeTruthy();
    expect(idC).not.toBe(idA);
    window.history.back();
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe(`/${rA}`);
    });
    expect((window.history.state as { id?: string } | null)?.id).toBe(idA);
  } finally {
    harness.unmount();
  }
}

async function verifyTimeoutPreservesNewerNavigationIntent(
  label: string,
  hook: typeof forkUseLinking,
) {
  const origGo = window.history.go;
  const rA = `tmo-${label}-A`;
  const rB = `tmo-${label}-B`;
  const rC = `tmo-${label}-C`;
  const harness = mountUseLinkingHarness({
    useLinkingHook: hook,
    initialNames: [rA],
  });
  try {
    await vi.waitFor(() => {
      expect(harness.getMountEffects()).toBeGreaterThanOrEqual(1);
      expect(window.location.pathname).toBe(`/${rA}`);
    });
    harness.nav.setState([rA, rB]);
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe(`/${rB}`);
    });
    // Drop history.go(-1) so the back traversal times out after 2s, while user navigates to C.
    window.history.go = () => {};
    harness.nav.setState([rA]);
    await new Promise((resolve) => window.setTimeout(resolve, 20));
    harness.nav.setState([rA, rB, rC]);
    await vi.waitFor(
      () => {
        expect(window.location.pathname).toBe(`/${rC}`);
      },
      { timeout: 3500 },
    );
    const activeName = harness.nav.getState().routes[harness.nav.getState().index]?.name;
    expect(activeName).toBe(rC);
    expect(harness.nav.resetCalls).toEqual([]);
  } finally {
    window.history.go = origGo;
    harness.unmount();
  }
}

async function verifyCancelledSameUrlReplaceKeepsPreviousState(
  nav: EventTarget,
  label: string,
  hook: typeof forkUseLinking,
) {
  const rA = `sameurl-${label}-A`;
  const rA2 = `sameurl-${label}-A#alt`;
  const rC = `sameurl-${label}-C`;
  const harness = mountUseLinkingHarness({
    useLinkingHook: hook,
    initialNames: [rA],
  });
  let blockNext = false;
  const onNavigate = (event: Event) => {
    if (blockNext) {
      blockNext = false;
      event.preventDefault();
    }
  };
  try {
    await vi.waitFor(() => {
      expect(harness.getMountEffects()).toBeGreaterThanOrEqual(1);
      expect(window.location.pathname).toBe(`/${rA}`);
    });
    const idA = (window.history.state as { id?: string } | null)?.id;
    // Different root key triggers the `else -> history.replace()` path with the EXACT same URL `/${rA}`.
    // If replace() falsely committed `previousStateRef` despite preventDefault(), a subsequent
    // [rA, rC] navigation on "stack-root" would see mismatched keys and replace /A instead of pushing /C.
    const replacedSameUrlState: SimpleStackState = {
      ...makeStackState([rA, rA2]),
      key: "stack-alt",
    };
    nav.addEventListener("navigate", onNavigate);
    try {
      blockNext = true;
      harness.nav.setCustomState(replacedSameUrlState);
      await new Promise((resolve) => window.setTimeout(resolve, 40));
      expect(window.location.pathname).toBe(`/${rA}`);
      expect((window.history.state as { id?: string } | null)?.id).toBe(idA);
    } finally {
      nav.removeEventListener("navigate", onNavigate);
    }
    harness.nav.setState([rA, rC]);
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe(`/${rC}`);
    });
    window.history.back();
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe(`/${rA}`);
    });
    expect((window.history.state as { id?: string } | null)?.id).toBe(idA);
  } finally {
    harness.unmount();
  }
}

describe("patched expo-router createMemoryHistory & useLinking in real Chromium", () => {
  it("completes Session A -> Board -> Session B cleanly when history.go(-1) is delayed >100ms and ?pop=true is stripped", async () => {
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = window.history.state;
    const origGo = window.history.go;
    const externalPopStates: string[] = [];

    const history = createMemoryHistory();
    const unsubscribe = history.listen(() => {
      externalPopStates.push(window.location.pathname);
    });

    try {
      history.replace({ path: "/h/srv/workspace/A?pop=true", state: stubState("A") });
      stripHostWorkspaceRouteEchoSearchFromBrowserUrl();
      expect(window.location.pathname).toBe("/h/srv/workspace/A");
      expect(window.location.search).toBe("");
      expect((window.history.state as { id?: string } | null)?.id).toBeTruthy();

      history.push({
        path: "/h/srv/plugin/paseo-board/surface/board",
        state: stubState("Board"),
      });

      let delayed = false;
      window.history.go = function delayedGo(delta?: number) {
        if (!delayed && delta === -1) {
          delayed = true;
          window.setTimeout(() => origGo.call(window.history, delta), 160);
          return;
        }
        origGo.call(window.history, delta);
      };

      await history.go(-1);
      history.replace({ path: "/h/srv/workspace/B", state: stubState("B") });

      await new Promise((resolve) => window.setTimeout(resolve, 80));

      expect(window.location.pathname).toBe("/h/srv/workspace/B");
      expect(externalPopStates).toEqual([]);
      expect(history.index).toBe(0);
      expect(history.get(0)?.path).toBe("/h/srv/workspace/B");
      expect(history.get(1)?.path).toBe("/h/srv/plugin/paseo-board/surface/board");
      expect(history.get(0)?.id).not.toBe(history.get(1)?.id);

      const forwardSeen = new Promise<void>((resolve) => {
        const unsub = history.listen(() => {
          unsub();
          resolve();
        });
      });
      origGo.call(window.history, 1);
      await forwardSeen;
      expect(window.location.pathname).toBe("/h/srv/plugin/paseo-board/surface/board");
      expect(externalPopStates).toEqual(["/h/srv/plugin/paseo-board/surface/board"]);
    } finally {
      window.history.go = origGo;
      unsubscribe();
      window.history.replaceState(initialState, "", initialHref);
    }
  });

  it("keeps browser Back working in React StrictMode for both fork and vendored useLinking", async () => {
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = window.history.state;

    try {
      const cases: Array<{ label: string; hook: typeof forkUseLinking }> = [
        { label: "fork", hook: forkUseLinking },
        { label: "native", hook: nativeUseLinking as typeof forkUseLinking },
      ];
      for (const { label, hook } of cases) {
        const routeA = `strict-${label}-A`;
        const routeB = `strict-${label}-B`;
        const harness = mountUseLinkingHarness({
          useLinkingHook: hook,
          initialNames: [routeA],
          strictMode: true,
        });
        try {
          await vi.waitFor(() => {
            expect(harness.getMountEffects()).toBeGreaterThanOrEqual(2);
            expect(window.location.pathname).toBe(`/${routeA}`);
          });
          harness.nav.setState([routeA, routeB]);
          await vi.waitFor(() => {
            expect(window.location.pathname).toBe(`/${routeB}`);
          });
          window.history.back();
          await vi.waitFor(() => {
            expect(window.location.pathname).toBe(`/${routeA}`);
            expect(harness.nav.resetCalls.length).toBeGreaterThanOrEqual(1);
          });
          const lastReset = harness.nav.resetCalls[harness.nav.resetCalls.length - 1]!;
          expect(lastReset.routes[lastReset.index]?.name).toBe(routeA);
        } finally {
          harness.unmount();
        }
      }
    } finally {
      window.history.replaceState(initialState, "", initialHref);
    }
  });

  it("retains in-flight traversal ownership across cancelPending() and hook unmount/remount", async () => {
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = window.history.state;
    const origGo = window.history.go;

    try {
      // 1. /A -> /B -> /C: go(-1) -> cancelPending() -> go(-1) settles at /A (not /B then drift to /A).
      const history = createMemoryHistory() as ReturnType<typeof createMemoryHistory> & {
        cancelPending?: () => void;
      };
      history.replace({ path: "/cp/A", state: stubState("A") });
      history.push({ path: "/cp/B", state: stubState("B") });
      history.push({ path: "/cp/C", state: stubState("C") });

      const first = history.go(-1);
      history.cancelPending?.();
      const second = history.go(-1);
      await expect(first).rejects.toThrow("History was changed during navigation.");
      await expect(second).resolves.toBeUndefined();
      expect(window.location.pathname).toBe("/cp/A");
      await new Promise((resolve) => window.setTimeout(resolve, 60));
      expect(window.location.pathname).toBe("/cp/A");

      // 2. Real useLinking #1 starts delayed go(-1) -> unmounts -> #2 mounts at /Recovered.
      //    Final URL must remain /Recovered and #2 must receive 0 resetRoot calls.
      window.history.go = function slowGo(delta?: number) {
        if (delta === -1) {
          window.setTimeout(() => origGo.call(window.history, delta), 80);
          return;
        }
        origGo.call(window.history, delta);
      };
      const firstHook = mountUseLinkingHarness({
        useLinkingHook: forkUseLinking,
        initialNames: ["remount-A"],
      });
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/remount-A");
      });
      firstHook.nav.setState(["remount-A", "remount-B"]);
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/remount-B");
      });

      // Trigger POP_TO /remount-A (schedules delayed go(-1)) and immediately unmount #1.
      firstHook.nav.setState(["remount-A"]);
      await new Promise((resolve) => window.setTimeout(resolve, 10));
      firstHook.unmount();

      const secondHook = mountUseLinkingHarness({
        useLinkingHook: forkUseLinking,
        initialNames: ["Recovered"],
      });
      try {
        await vi.waitFor(() => {
          expect(window.location.pathname).toBe("/Recovered");
        });
        // Wait past the delayed go(-1) landing and cross-instance reconciliation back to /Recovered.
        await new Promise((resolve) => window.setTimeout(resolve, 220));
        expect(window.location.pathname).toBe("/Recovered");
        expect(secondHook.nav.resetCalls).toEqual([]);
      } finally {
        secondHook.unmount();
      }
    } finally {
      window.history.go = origGo;
      window.history.replaceState(initialState, "", initialHref);
    }
  });

  it("rejects unmatched popstate, serializes go() calls, handles mid-confirm guard navigations, and preserves re-entry & rollback", async () => {
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = window.history.state;
    const storageKey = "@paseo:route-leave-history:v1";
    const previousStored = window.sessionStorage.getItem(storageKey);

    try {
      // 1. Unmatched popstate on /A -> /B -> /C -> /D rejects go(-2) and preserves /C.
      const h1 = createMemoryHistory();
      const seen1: string[] = [];
      const unsub1 = h1.listen(() => seen1.push(window.location.pathname));
      h1.replace({ path: "/unmatched/A", state: stubState("A") });
      h1.push({ path: "/unmatched/B", state: stubState("B") });
      h1.push({ path: "/unmatched/C", state: stubState("C") });
      h1.push({ path: "/unmatched/D", state: stubState("D") });

      window.history.back();
      let replaced1 = false;
      try {
        await h1.go(-2);
        replaced1 = true;
        h1.replace({ path: "/unmatched/X", state: stubState("X") });
      } catch {
        // Expected rejection.
      }
      await vi.waitFor(() => {
        expect(seen1).toContain("/unmatched/C");
        expect(seen1).toContain("/unmatched/A");
      });
      expect(replaced1).toBe(false);
      expect(h1.get(2)?.path).toBe("/unmatched/C");
      unsub1();

      // 2. Serialized go(-1)+go(+1), go(-1)+go(-1), 12-entry go(-10)+go(-3), and 10-step reconcile.
      const h2 = createMemoryHistory();
      const seen2: string[] = [];
      const unsub2 = h2.listen(() => seen2.push(window.location.pathname));
      h2.replace({ path: "/ser/A", state: stubState("A") });
      h2.push({ path: "/ser/B", state: stubState("B") });
      const b1 = h2.go(-1);
      const f1 = h2.go(1);
      await expect(b1).rejects.toThrow("History was changed during navigation.");
      await expect(f1).resolves.toBeUndefined();
      expect(window.location.pathname).toBe("/ser/B");

      const d1 = h2.go(-1);
      const d2 = h2.go(-1);
      expect(d2).toBeInstanceOf(Promise);
      await expect(d1).rejects.toThrow("History was changed during navigation.");
      await expect(d2).resolves.toBeUndefined();
      expect(window.location.pathname).toBe("/ser/A");

      for (let i = 1; i < 12; i++) {
        h2.push({ path: `/ser/deep-${i}`, state: stubState(`deep-${i}`) });
      }
      const deep1 = h2.go(-10);
      const deep2 = h2.go(-3);
      await expect(deep1).rejects.toThrow("History was changed during navigation.");
      await expect(deep2).resolves.toBeUndefined();
      expect(window.location.pathname).toBe("/ser/A");
      expect(seen2).toEqual([]);
      unsub2();

      // 3. Guard + createMemoryHistory synchronous re-entry via Navigation API currententrychange
      //    and Navigation API preventDefault() rollback.
      window.sessionStorage.removeItem(storageKey);
      const guard = createWebPopStateGuard(window);
      guard.install();
      const h3 = createMemoryHistory();
      try {
        h3.replace({ path: "/sync/A", state: stubState("A") });
        h3.push({ path: "/sync/B", state: stubState("B") });

        const nav = (window as unknown as { navigation?: EventTarget }).navigation;
        if (nav) {
          // 3a. Nested push('/D') inside currententrychange keeps [A, B, C, D] in both history & guard.
          let injectedPush = false;
          const onChangePush = () => {
            if (!injectedPush && window.location.pathname === "/sync/C") {
              injectedPush = true;
              h3.push({ path: "/sync/D", state: stubState("D") });
            }
          };
          nav.addEventListener("currententrychange", onChangePush);
          try {
            h3.push({ path: "/sync/C", state: stubState("C") });
          } finally {
            nav.removeEventListener("currententrychange", onChangePush);
          }
          expect(window.location.pathname).toBe("/sync/D");
          expect(h3.index).toBe(3);
          const expectedIds = [h3.get(0)?.id, h3.get(1)?.id, h3.get(2)?.id, h3.get(3)?.id];
          expect(JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]")).toEqual(
            expectedIds,
          );

          // 3b. Navigation API preventDefault() on push('/Blocked') and replace('/Blocked') rolls back.
          const blockNav = (event: Event) => {
            const dest = (event as unknown as { destination?: { url?: string } }).destination?.url;
            if (dest && new URL(dest).pathname === "/sync/Blocked") {
              event.preventDefault();
            }
          };
          nav.addEventListener("navigate", blockNav);
          try {
            h3.push({ path: "/sync/Blocked", state: stubState("Blocked") });
            expect(window.location.pathname).toBe("/sync/D");
            expect(h3.index).toBe(3);
            expect(h3.get(4)).toBeUndefined();

            h3.replace({ path: "/sync/Blocked", state: stubState("Blocked") });
            expect(window.location.pathname).toBe("/sync/D");
            expect(h3.get(3)?.path).toBe("/sync/D");
          } finally {
            nav.removeEventListener("navigate", blockNav);
          }
        }

        // 4. Mid-confirm Forward -> Cancel stays on /C (does NOT overshoot to /D),
        //    and mid-confirm extra Back -> Confirm navigates cleanly to /B.
        const guardNav = createMemoryHistory();
        const guardSeen: string[] = [];
        const unsubGuardSeen = guardNav.listen(() => guardSeen.push(window.location.pathname));
        guardNav.replace({ path: "/gnav/A", state: stubState("A") });
        guardNav.push({ path: "/gnav/B", state: stubState("B") });
        guardNav.push({ path: "/gnav/C", state: stubState("C") });
        guardNav.push({ path: "/gnav/D", state: stubState("D") });
        await guardNav.go(-1);
        expect(window.location.pathname).toBe("/gnav/C");

        let resolveModal: ((confirmed: boolean) => void) | null = null;
        const unreg = guard.register({
          isDirty: () => true,
          confirmDiscard: () =>
            new Promise<boolean>((resolve) => {
              resolveModal = resolve;
            }),
        });

        // 4a. Back to /B, then Forward back to /C during confirm, then Cancel -> stays on /C.
        window.history.back();
        await vi.waitFor(() => {
          expect(resolveModal).not.toBeNull();
          expect(window.location.pathname).toBe("/gnav/B");
        });
        window.history.forward();
        await vi.waitFor(() => {
          expect(window.location.pathname).toBe("/gnav/C");
        });
        resolveModal!(false);
        await new Promise((resolve) => window.setTimeout(resolve, 60));
        expect(window.location.pathname).toBe("/gnav/C");

        // 4b. Back to /B (via history.go(-1)), extra Back during confirm (reverts to /C),
        //     then Confirm -> navigates to /B with matching state.id and resolves go(-1).
        resolveModal = null;
        const guardedGo = guardNav.go(-1);
        await vi.waitFor(() => {
          expect(resolveModal).not.toBeNull();
          expect(window.location.pathname).toBe("/gnav/B");
        });
        window.history.back();
        await vi.waitFor(() => {
          expect(window.location.pathname).toBe("/gnav/C");
        });
        resolveModal!(true);
        await expect(guardedGo).resolves.toBeUndefined();
        expect(window.location.pathname).toBe("/gnav/B");
        expect(guardNav.index).toBe(1);
        unreg();
        unsubGuardSeen();
      } finally {
        guard.dispose();
      }
    } finally {
      if (previousStored === null) {
        window.sessionStorage.removeItem(storageKey);
      } else {
        window.sessionStorage.setItem(storageKey, previousStored);
      }
      window.history.replaceState(initialState, "", initialHref);
    }
  });

  it("prevents queued state updates from overwriting protected /B on guard block and fixes fork history.get(nextIndex)", async () => {
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = window.history.state;
    const storageKey = "@paseo:route-leave-history:v1";
    const previousStored = window.sessionStorage.getItem(storageKey);
    window.sessionStorage.removeItem(storageKey);

    const guard = createWebPopStateGuard(window);
    guard.install();
    const harness = mountUseLinkingHarness({
      useLinkingHook: forkUseLinking,
      initialNames: ["protect-A"],
    });

    try {
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/protect-A");
      });
      harness.nav.setState(["protect-A", "protect-B"]);
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/protect-B");
      });
      const idB = (window.history.state as { id?: string } | null)?.id;

      // Guard rejects leaving /protect-B; while go(-1) is in flight, emit a second queued state event for /protect-A.
      const unreg = guard.register({
        isDirty: () => true,
        confirmDiscard: () =>
          new Promise<boolean>((resolve) => {
            window.setTimeout(() => resolve(false), 60);
          }),
      });
      harness.nav.setState(["protect-A"]);
      harness.nav.emitSameState();
      await new Promise((resolve) => window.setTimeout(resolve, 180));

      // Protected /protect-B must NOT be overwritten with /protect-A, and nav must re-sync to /protect-B.
      expect(window.location.pathname).toBe("/protect-B");
      expect((window.history.state as { id?: string } | null)?.id).toBe(idB);
      expect(harness.nav.getState().routes[harness.nav.getState().index]?.name).toBe("protect-B");
      unreg();

      // Baseline fork bug check: /protect-A -> /protect-B -> push 2 stack entries to /protect-C,
      // then pop back to /protect-B must land on /protect-B's existing entry (not /protect-A).
      harness.nav.setState(["protect-A", "protect-B", "mid", "protect-C"]);
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/protect-C");
      });
      harness.nav.setState(["protect-A", "protect-B"]);
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/protect-B");
      });
      expect((window.history.state as { id?: string } | null)?.id).toBe(idB);

      // series() recovery on both fork and vendored copies.
      for (const seriesFn of [forkSeries, nativeSeries]) {
        const ran: string[] = [];
        let failOnce = true;
        const enqueue = seriesFn(async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("Simulated SecurityError");
          }
          ran.push("recovered");
        });
        enqueue();
        enqueue();
        await vi.waitFor(() => {
          expect(ran).toEqual(["recovered"]);
        });
      }
    } finally {
      harness.unmount();
      guard.dispose();
      if (previousStored === null) {
        window.sessionStorage.removeItem(storageKey);
      } else {
        window.sessionStorage.setItem(storageKey, previousStored);
      }
      window.history.replaceState(initialState, "", initialHref);
    }
  });

  it("enforces unmatched-popstate drain, DOMException recovery, cross-instance fail-closed, guard replay timeout, and cancelled-push state sync", async () => {
    const initialHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const initialState = window.history.state;
    const storageKey = "@paseo:route-leave-history:v1";
    const previousStored = window.sessionStorage.getItem(storageKey);
    const origGo = window.history.go;

    try {
      // 1. Unmatched popstate retains traversal ownership during drain so a synchronous go(-1)
      //    inside the /C listener does NOT overlap and push the browser past /A to /start.
      const h1 = createMemoryHistory();
      const seen1: string[] = [];
      let listenerGoResult: Promise<unknown> | null = null;
      const unsub1 = h1.listen(() => {
        const path = window.location.pathname;
        seen1.push(path);
        if (path === "/drain/C" && listenerGoResult === null) {
          listenerGoResult = settleGoOutcome(h1.go(-1));
        }
      });
      h1.replace({ path: "/drain/start", state: stubState("start") });
      h1.push({ path: "/drain/A", state: stubState("A") });
      h1.push({ path: "/drain/B", state: stubState("B") });
      h1.push({ path: "/drain/C", state: stubState("C") });
      h1.push({ path: "/drain/D", state: stubState("D") });

      window.history.back();
      const g1 = settleGoOutcome(h1.go(-2));
      await vi.waitFor(() => {
        expect(seen1).toEqual(["/drain/C", "/drain/A"]);
      });
      expect(await g1).toEqual({ code: "INTERRUPTED" });
      expect(await listenerGoResult).toEqual({ code: "INTERRUPTED" });
      await new Promise((resolve) => window.setTimeout(resolve, 60));
      expect(window.location.pathname).toBe("/drain/A");
      unsub1();

      // 2. Real Chromium DOMException (read-only .code) thrown from history.go cleans up coordinator.
      const h2 = createMemoryHistory();
      h2.replace({ path: "/domex/A", state: stubState("A") });
      h2.push({ path: "/domex/B", state: stubState("B") });
      window.history.go = () => {
        throw new DOMException("Security blocked", "SecurityError");
      };
      await expect(h2.go(-1)).rejects.toMatchObject({
        message: "Security blocked",
        code: "NATIVE_ERROR",
      });
      window.history.go = origGo;
      await expect(h2.go(-1)).resolves.toBeUndefined();
      expect(window.location.pathname).toBe("/domex/A");

      // 3. Cross-instance queued go() landing on an unknown entry rejects & notifies listeners.
      const oldH = createMemoryHistory() as ReturnType<typeof createMemoryHistory> & {
        cancelPending?: () => void;
      };
      oldH.replace({ path: "/xinst/A", state: stubState("A") });
      oldH.push({ path: "/xinst/B", state: stubState("B") });
      // Real Chromium queues traversal to /xinst/A synchronously before newH writes /Recovered -> /X.
      const oldPromise = oldH.go(-1);
      oldH.cancelPending?.();
      const newH = createMemoryHistory();
      const newSeen: string[] = [];
      const unsubNew = newH.listen(() => newSeen.push(window.location.pathname));
      newH.replace({ path: "/xinst/Recovered", state: stubState("Recovered") });
      newH.push({ path: "/xinst/X", state: stubState("X") });
      const queuedResult = settleGoOutcome(newH.go(-1));
      await expect(oldPromise).rejects.toThrow("History was changed during navigation.");
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/xinst/A");
        expect(newSeen).toEqual(["/xinst/A"]);
      });
      expect(await queuedResult).toEqual({ code: "INTERRUPTED" });
      unsubNew();

      // 4. Guard confirm replay timeout unblocks coordinator (no permanently paused traversal slot).
      window.sessionStorage.removeItem(storageKey);
      const guard = createWebPopStateGuard(window);
      guard.install();
      const h4 = createMemoryHistory();
      try {
        h4.replace({ path: "/gto/A", state: stubState("A") });
        h4.push({ path: "/gto/B", state: stubState("B") });
        let resolveConfirm: ((confirmed: boolean) => void) | null = null;
        const unreg = guard.register({
          isDirty: () => true,
          confirmDiscard: () =>
            new Promise<boolean>((resolve) => {
              resolveConfirm = resolve;
            }),
        });
        const guardedGo = h4.go(-1);
        await vi.waitFor(() => {
          expect(resolveConfirm).not.toBeNull();
          expect(window.location.pathname).toBe("/gto/A");
        });
        window.history.forward();
        await vi.waitFor(() => {
          expect(window.location.pathname).toBe("/gto/B");
        });
        // Drop the guard's replay history.go(-1) so the 400ms confirm-nav timeout fires.
        window.history.go = () => {};
        resolveConfirm!(true);
        await expect(guardedGo).rejects.toMatchObject({ code: "BLOCKED" });
        window.history.go = origGo;
        unreg();
        await expect(h4.go(-1)).resolves.toBeUndefined();
        expect(window.location.pathname).toBe("/gto/A");
      } finally {
        guard.dispose();
        window.history.go = origGo;
      }

      // 5. Navigation API preventDefault() on push(/B) and same-URL replace does not commit
      //    previousStateRef, re-entrant go(-1) during cancelled write still rolls back,
      //    cross-instance replace preserves fallbackHops, and timeout preserves newer nav C.
      const nav = (window as unknown as { navigation?: EventTarget }).navigation;
      if (nav) {
        await verifyCancelledPushPreservesPreviousState(nav, "fork", forkUseLinking);
        await verifyCancelledPushPreservesPreviousState(
          nav,
          "native",
          nativeUseLinking as typeof forkUseLinking,
        );
        await verifyCancelledSameUrlReplaceKeepsPreviousState(nav, "fork", forkUseLinking);
        await verifyCancelledSameUrlReplaceKeepsPreviousState(
          nav,
          "native",
          nativeUseLinking as typeof forkUseLinking,
        );

        // Cancelled push & replace with synchronous re-entrant go(-1) still roll back cleanly.
        const hReenter = createMemoryHistory();
        hReenter.replace({ path: "/reenter/A", state: stubState("A") });
        hReenter.push({ path: "/reenter/B", state: stubState("B") });
        let reenterGo: Promise<void> | undefined;
        let mode: "push" | "replace" | null = "push";
        const onNavReenter = (event: Event) => {
          if (mode !== null) {
            mode = null;
            event.preventDefault();
            reenterGo = hReenter.go(-1);
          }
        };
        nav.addEventListener("navigate", onNavReenter);
        try {
          expect(hReenter.push({ path: "/reenter/Ghost", state: stubState("Ghost") })).toBe(false);
          expect(hReenter.get(2)).toBeUndefined();
          await expect(reenterGo).resolves.toBeUndefined();
          expect(window.location.pathname).toBe("/reenter/A");
          hReenter.push({ path: "/reenter/B2", state: stubState("B2") });
          mode = "replace";
          expect(hReenter.replace({ path: "/reenter/Wrong", state: stubState("Wrong") })).toBe(
            false,
          );
          expect(hReenter.get(1)?.path).toBe("/reenter/B2");
          await expect(reenterGo).resolves.toBeUndefined();
          expect(window.location.pathname).toBe("/reenter/A");
        } finally {
          nav.removeEventListener("navigate", onNavReenter);
        }
      }

      // Cross-instance reconcile: replace(/Recovered) -> push(/X) -> replace(/Y) preserves fallbackHops.
      const oldInst = createMemoryHistory() as ReturnType<typeof createMemoryHistory> & {
        cancelPending?: () => void;
      };
      oldInst.replace({ path: "/xrec/1", state: stubState("1") });
      oldInst.push({ path: "/xrec/2", state: stubState("2") });
      const oldInstGo = oldInst.go(-1);
      oldInst.cancelPending?.();
      const newInst = createMemoryHistory();
      newInst.replace({ path: "/xrec/Recovered", state: stubState("Recovered") });
      newInst.push({ path: "/xrec/X", state: stubState("X") });
      newInst.replace({ path: "/xrec/Y", state: stubState("Y") });
      await expect(oldInstGo).rejects.toThrow("History was changed during navigation.");
      await vi.waitFor(() => {
        expect(window.location.pathname).toBe("/xrec/Y");
      });
      await new Promise((resolve) => window.setTimeout(resolve, 60));
      expect(window.location.pathname).toBe("/xrec/Y");

      // Traversal timeout must not overwrite newer navigation intent C with resetRoot(B).
      await verifyTimeoutPreservesNewerNavigationIntent("fork", forkUseLinking);
      await verifyTimeoutPreservesNewerNavigationIntent(
        "native",
        nativeUseLinking as typeof forkUseLinking,
      );
    } finally {
      window.history.go = origGo;
      if (previousStored === null) {
        window.sessionStorage.removeItem(storageKey);
      } else {
        window.sessionStorage.setItem(storageKey, previousStored);
      }
      window.history.replaceState(initialState, "", initialHref);
    }
  });
});
