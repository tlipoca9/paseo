import { describe, expect, it } from "vitest";
import {
  MUX_CREDIT_REPLENISH_THRESHOLD_BYTES,
  MUX_DEFAULT_INITIAL_CREDIT_BYTES,
  MUX_HARD_BACKPRESSURE_BYTES,
  MUX_SOFT_BACKPRESSURE_BYTES,
  MuxChannelFlowControl,
  MuxCreditAccumulator,
} from "./mux-flow-control.js";
import { MuxResetReason } from "./stream-mux.js";

const MIB = 1024 * 1024;

describe("MuxChannelFlowControl", () => {
  it("exposes Spec 5 default 4 MiB soft and 64 MiB hard watermarks", () => {
    expect(MUX_SOFT_BACKPRESSURE_BYTES).toBe(4 * MIB);
    expect(MUX_DEFAULT_INITIAL_CREDIT_BYTES).toBe(4 * MIB);
    expect(MUX_HARD_BACKPRESSURE_BYTES).toBe(64 * MIB);
    expect(MUX_CREDIT_REPLENISH_THRESHOLD_BYTES).toBe(512 * 1024);
  });

  it("pauses low-priority frames past the 4 MiB soft watermark and drains FIFO on MuxCredit", () => {
    const flow = new MuxChannelFlowControl<string>();

    expect(flow.enqueue({ frame: "f1", bytes: 2 * MIB, lowPriority: true })).toEqual({
      action: "send",
      frame: "f1",
      bytes: 2 * MIB,
      paused: false,
    });
    expect(flow.enqueue({ frame: "f2", bytes: 2 * MIB, lowPriority: true })).toEqual({
      action: "send",
      frame: "f2",
      bytes: 2 * MIB,
      paused: true,
    });
    expect(flow.enqueue({ frame: "f3", bytes: 1 * MIB, lowPriority: true })).toEqual({
      action: "pause",
      inFlightBytes: 4 * MIB,
      queuedBytes: 1 * MIB,
    });
    expect(flow.enqueue({ frame: "f4", bytes: 2 * MIB, lowPriority: true })).toEqual({
      action: "pause",
      inFlightBytes: 4 * MIB,
      queuedBytes: 3 * MIB,
    });

    // Partial credit releases only what fits within the 4 MiB window, preserving FIFO order.
    expect(flow.applyCredit(1 * MIB)).toEqual({
      framesToSend: [{ frame: "f3", bytes: 1 * MIB, lowPriority: true }],
      paused: true,
      inFlightBytes: 4 * MIB,
      queuedBytes: 2 * MIB,
    });

    // Full credit releases the remaining frame and clears pause.
    expect(flow.applyCredit(3 * MIB)).toEqual({
      framesToSend: [{ frame: "f4", bytes: 2 * MIB, lowPriority: true }],
      paused: false,
      inFlightBytes: 3 * MIB,
      queuedBytes: 0,
    });
  });

  it("lets high-priority control frames bypass the 4 MiB soft pause while respecting the 64 MiB hard limit", () => {
    const flow = new MuxChannelFlowControl<string>();

    expect(flow.enqueue({ frame: "stream-1", bytes: 4 * MIB, lowPriority: true }).action).toBe(
      "send",
    );
    expect(flow.enqueue({ frame: "stream-2", bytes: 1 * MIB, lowPriority: true }).action).toBe(
      "pause",
    );

    // High-priority control/RPC frame bypasses soft pause.
    expect(flow.enqueue({ frame: "pong", bytes: 64, lowPriority: false })).toEqual({
      action: "send",
      frame: "pong",
      bytes: 64,
      paused: true,
    });

    expect(flow.snapshot()).toEqual({
      inFlightBytes: 4 * MIB + 64,
      queuedBytes: 1 * MIB,
      totalPendingBytes: 5 * MIB + 64,
      availableCreditBytes: 0,
      paused: true,
      closed: false,
    });
  });

  it("resets only this channel when unacked plus queued bytes exceed 64 MiB", () => {
    const flow = new MuxChannelFlowControl<string>();

    // Fill 4 MiB in-flight + 60 MiB queued = 64 MiB exactly (still allowed).
    expect(flow.enqueue({ frame: "in-flight", bytes: 4 * MIB, lowPriority: true }).action).toBe(
      "send",
    );
    for (let index = 0; index < 15; index += 1) {
      expect(
        flow.enqueue({ frame: `queued-${index}`, bytes: 4 * MIB, lowPriority: true }).action,
      ).toBe("pause");
    }
    expect(flow.snapshot().totalPendingBytes).toBe(64 * MIB);

    // 1 byte over 64 MiB triggers single-channel hard reset and returns dropped queued frames.
    const decision = flow.enqueue({ frame: "overflow", bytes: 1, lowPriority: true });
    expect(decision.action).toBe("reset");
    if (decision.action !== "reset") {
      throw new Error("Expected reset decision");
    }
    expect(decision.reasonCode).toBe(MuxResetReason.BackpressureLimitExceeded);
    expect(decision.totalPendingBytes).toBe(64 * MIB + 1);
    expect(decision.droppedFrames).toHaveLength(15);
    expect(decision.droppedFrames[0]?.frame).toBe("queued-0");
    expect(flow.snapshot().closed).toBe(true);
    expect(flow.enqueue({ frame: "after-reset", bytes: 16, lowPriority: false })).toEqual({
      action: "closed",
    });
  });

  it.each([
    {
      name: "single frame larger than soft limit sends without deadlocking when idle",
      softLimitBytes: 4 * MIB,
      hardLimitBytes: 64 * MIB,
      bytes: 5 * MIB,
      expectedAction: "send" as const,
      expectedPaused: true,
    },
    {
      name: "single frame larger than hard limit triggers immediate reset",
      softLimitBytes: 4 * MIB,
      hardLimitBytes: 64 * MIB,
      bytes: 64 * MIB + 1,
      expectedAction: "reset" as const,
      expectedPaused: false,
    },
  ])("$name", ({ softLimitBytes, hardLimitBytes, bytes, expectedAction, expectedPaused }) => {
    const flow = new MuxChannelFlowControl<string>({ softLimitBytes, hardLimitBytes });
    const decision = flow.enqueue({ frame: "frame", bytes, lowPriority: true });
    expect(decision.action).toBe(expectedAction);
    if (decision.action === "send") {
      expect(decision.paused).toBe(expectedPaused);
    }
  });

  it("clamps excess credit to zero and returns queued frames on close", () => {
    const flow = new MuxChannelFlowControl<string>({
      softLimitBytes: 1024,
      hardLimitBytes: 4096,
    });

    flow.enqueue({ frame: "a", bytes: 1024, lowPriority: true });
    flow.enqueue({ frame: "b", bytes: 512, lowPriority: true });

    const drained = flow.applyCredit(10_000);
    expect(drained.framesToSend.map((entry) => entry.frame)).toEqual(["b"]);
    expect(drained.inFlightBytes).toBe(512);

    const overCredited = flow.applyCredit(10_000);
    expect(overCredited.inFlightBytes).toBe(0);

    flow.enqueue({ frame: "c", bytes: 1024, lowPriority: true });
    flow.enqueue({ frame: "d", bytes: 256, lowPriority: true });
    const closedFrames = flow.close();
    expect(closedFrames.map((entry) => entry.frame)).toEqual(["d"]);
    expect(flow.snapshot().closed).toBe(true);
    expect(flow.applyCredit(1024).framesToSend).toEqual([]);
  });
});

describe("MuxCreditAccumulator", () => {
  it("batches consumed bytes until reaching the replenish threshold", () => {
    const accumulator = new MuxCreditAccumulator({ replenishThresholdBytes: 1024 });

    expect(accumulator.recordConsumed(400)).toBeNull();
    expect(accumulator.recordConsumed(623)).toBeNull();
    expect(accumulator.recordConsumed(1)).toBe(1024);
    expect(accumulator.pendingBytes).toBe(0);

    expect(accumulator.recordConsumed(250)).toBeNull();
    expect(accumulator.flush()).toBe(250);
    expect(accumulator.flush()).toBeNull();
  });
});
