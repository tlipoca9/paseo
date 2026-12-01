import { describe, expect, it } from "vitest";
import {
  isDegradableWatchError,
  isUnsupportedGitExtensionError,
  NativeEngineError,
  NativeWorkspaceEngine,
} from "@getpaseo/native-engine";
import type {
  FocusTier,
  NativeEngineAddon,
  NativeEngineDiagnostics,
  NativeFileChange,
  RawNativeEngineHandle,
  RawNativeWatchDelivery,
} from "./types.js";

interface FakeAddonHarness {
  addon: NativeEngineAddon;
  emit(delivery: RawNativeWatchDelivery): void;
  setGitError(error: Error | null): void;
}

function createFakeAddon(): FakeAddonHarness {
  let dispatch: ((delivery: RawNativeWatchDelivery) => void) | null = null;
  let nextSubId = 1;
  let gitError: Error | null = null;
  const tiers = new Map<number, FocusTier>();

  const makeDiagnostics = (): NativeEngineDiagnostics => {
    let focused = 0;
    let warm = 0;
    let cold = 0;
    for (const tier of tiers.values()) {
      if (tier === "focused") focused += 1;
      else if (tier === "warm") warm += 1;
      else cold += 1;
    }
    return {
      activeSubscriptionCount: tiers.size,
      nativeHandleCount: focused + warm,
      nativeTrackedFileCount: 0,
      pendingEventCount: 0,
      nativeEventCount: 0,
      coalescedEventCount: 0,
      deliveredEventCount: 0,
      deliveredBatchCount: 0,
      ignoredEventCount: 0,
      observerFailureCount: 0,
      focusTierCounts: { focused, warm, cold },
    };
  };

  class FakeHandle implements RawNativeEngineHandle {
    constructor(callback: (delivery: RawNativeWatchDelivery) => void) {
      dispatch = callback;
    }

    async subscribe(options: { directory: string; tier?: FocusTier }) {
      const id = nextSubId;
      nextSubId += 1;
      tiers.set(id, options.tier ?? "cold");
      return { subscriptionId: id, generation: 1 };
    }

    async setFocusTier(subscriptionId: number, tier: FocusTier) {
      tiers.set(subscriptionId, tier);
      return 2;
    }

    async updateIgnore() {
      return 2;
    }

    async unsubscribe(subscriptionId: number) {
      tiers.delete(subscriptionId);
    }

    getDiagnostics() {
      return makeDiagnostics();
    }

    async close() {
      tiers.clear();
    }
  }

  const addon: NativeEngineAddon = {
    getEngineInfo() {
      return {
        name: "paseo-native-engine",
        napiVersion: 9,
        platform: "darwin",
        arch: "arm64",
      };
    },
    NativeEngineHandle: FakeHandle,
    async gitStatus() {
      if (gitError) throw gitError;
      return {
        isGit: false,
        isDetached: false,
        isDirty: false,
        hasUnpushedCommits: false,
        entries: [],
      };
    },
    async gitLog() {
      if (gitError) throw gitError;
      return [];
    },
    async gitDiff() {
      if (gitError) throw gitError;
      return { files: [], totalAdditions: 0, totalDeletions: 0 };
    },
    async highlightFile() {
      return { language: null, spans: new Uint32Array(0) };
    },
    async highlightDiffLines() {
      return { language: null, spans: new Uint32Array(0), lineSpanOffsets: new Uint32Array([0]) };
    },
  };

  return {
    addon,
    emit(delivery) {
      dispatch?.(delivery);
    },
    setGitError(error) {
      gitError = error;
    },
  };
}

describe("NativeWorkspaceEngine wrapper contract (ports & adapters)", () => {
  it("filters late TSFN deliveries across updateIgnore, cold demotion, and unsubscribe barriers", async () => {
    const fake = createFakeAddon();
    const engine = new NativeWorkspaceEngine({ addon: fake.addon });
    const received: NativeFileChange[] = [];
    const errors: NativeEngineError[] = [];

    const sub = await engine.subscribe(
      { directory: "/workspace", tier: "focused" },
      (error, events) => {
        if (error) errors.push(error);
        received.push(...events);
      },
    );

    await sub.updateIgnore(["/workspace/ignored"]);
    fake.emit({
      subscriptionId: sub.id,
      generation: 1,
      events: [
        { path: "/workspace/ignored/stale.ts", type: "update" },
        { path: "/workspace/src/keep.ts", type: "update" },
      ],
    });
    expect(received).toEqual([{ path: "/workspace/src/keep.ts", type: "update" }]);

    // Degradable error propagation parses structured error code.
    fake.emit({
      subscriptionId: sub.id,
      generation: 2,
      errorCode: "NATIVE_HANDLE_LIMIT",
      errorMessage: "EMFILE limit reached",
      events: [],
    });
    expect(errors).toHaveLength(1);
    expect(isDegradableWatchError(errors[0])).toBe(true);

    // Demoting to cold suppresses late batches immediately.
    await sub.setFocusTier("cold");
    fake.emit({
      subscriptionId: sub.id,
      generation: 2,
      events: [{ path: "/workspace/src/after-cold.ts", type: "create" }],
    });
    expect(received).toHaveLength(1);

    // Unsubscribe suppresses all subsequent deliveries.
    await sub.setFocusTier("focused");
    await sub.unsubscribe();
    fake.emit({
      subscriptionId: sub.id,
      generation: 3,
      events: [{ path: "/workspace/src/after-unsub.ts", type: "create" }],
    });
    expect(received).toHaveLength(1);

    await engine.close();
  });

  it("parses structured native Git error codes and rejects operations after close", async () => {
    const fake = createFakeAddon();
    const engine = new NativeWorkspaceEngine({ addon: fake.addon });

    fake.setGitError(new Error("[NATIVE_GIT_UNSUPPORTED_EXTENSION] custom filter active"));
    let caught: unknown = null;
    try {
      await engine.gitStatus("/workspace");
    } catch (error) {
      caught = error;
    }
    expect(isUnsupportedGitExtensionError(caught)).toBe(true);

    await engine.close();
    await expect(engine.gitStatus("/workspace")).rejects.toMatchObject({
      name: "NativeEngineError",
      code: "NATIVE_ENGINE_CLOSED",
    });
  });
});
