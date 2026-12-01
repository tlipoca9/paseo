import { describe, expect, it } from "vitest";
import {
  BinaryStreamMuxOpcode,
  encodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { createStreamFrameScheduler } from "./stream-frame-scheduler";
import { createStreamWorkerBridge } from "./stream-worker-bridge";
import { createStreamWorkerPipeline } from "./stream-worker-core";
import type { StreamWorkerAgentPatch } from "./stream-worker-core";

function createManualScheduler() {
  let backgrounded = false;
  let nextFrame = 1;
  let nextTimer = 1;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { cb: () => void; delayMs: number }>();

  const scheduler = createStreamFrameScheduler({
    isBackgrounded: () => backgrounded,
    requestAnimationFrame: (cb) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      frames.delete(id);
    },
    setTimeout: (cb, delayMs) => {
      const id = nextTimer++;
      timers.set(id, { cb, delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id) => {
      timers.delete(id as unknown as number);
    },
  });

  return {
    scheduler,
    setBackgrounded(value: boolean) {
      backgrounded = value;
    },
    flushFrame() {
      const entries = [...frames.values()];
      frames.clear();
      for (const cb of entries) cb();
    },
    flushTimers() {
      const entries = [...timers.values()];
      timers.clear();
      for (const entry of entries) entry.cb();
    },
    frameCount: () => frames.size,
    timerCount: () => timers.size,
  };
}

describe("createStreamWorkerBridge", () => {
  it("coalesces normal streaming deltas onto rAF/250ms cadence and flushes immediately on turn boundaries", async () => {
    const manual = createManualScheduler();
    const pipeline = createStreamWorkerPipeline();
    const bridge = createStreamWorkerBridge({
      workerFactory: () => null,
      fallbackPipeline: pipeline,
      scheduler: manual.scheduler,
    });

    const patches: StreamWorkerAgentPatch[] = [];
    const unsubscribe = bridge.subscribe({
      onPatch: (patch) => patches.push(patch),
    });

    const now = new Date("2026-12-01T12:00:00.000Z");
    bridge.enqueueEvent("agent-a", {
      event: { type: "turn_started", provider: "claude", turnId: "t1" },
      seq: undefined,
      epoch: undefined,
      timestamp: now,
    });
    // Turn start flushes immediately without waiting for rAF.
    expect(patches).toHaveLength(1);
    expect(patches[0]?.turnLiveness).toEqual([
      { type: "stream_open", turn: { turnId: "t1", startedAt: now } },
    ]);

    // Two binary 0x38 delta frames coalesce into one scheduled frame pull.
    const f1 = encodeBinaryStreamFrame({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      channelId: 1,
      seq: 1,
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-a",
          seq: 1,
          epoch: "e1",
          timestamp: now.toISOString(),
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", text: "Closed.\n\n" },
          },
        },
      },
    });
    const f2 = encodeBinaryStreamFrame({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      channelId: 1,
      seq: 2,
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-a",
          seq: 2,
          epoch: "e1",
          timestamp: now.toISOString(),
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", text: "Tail line\n" },
          },
        },
      },
    });
    bridge.ingestWireFrame(f1);
    bridge.ingestWireFrame(f2);
    expect(patches).toHaveLength(1);
    expect(manual.frameCount()).toBe(1);

    manual.flushFrame();
    expect(patches).toHaveLength(2);
    const liveItem = patches[1]?.result.head[0];
    expect(liveItem?.kind).toBe("assistant_message");
    if (liveItem?.kind === "assistant_message") {
      const split = bridge.getMarkdownSplit(liveItem.id);
      expect(split?.closedPrefixLength).toBe("Closed.\n\n".length);
      expect(split?.tailSource).toBe("Tail line\n");
    }

    // Backgrounded mode skips rAF and flushes on 250ms timer fallback.
    manual.setBackgrounded(true);
    bridge.enqueueEvent("agent-a", {
      event: {
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", text: "More.\n" },
      },
      seq: 3,
      epoch: "e1",
      timestamp: now,
    });
    expect(manual.frameCount()).toBe(0);
    expect(manual.timerCount()).toBe(1);
    manual.flushTimers();
    expect(patches).toHaveLength(3);

    // Turn completion flushes immediately.
    bridge.enqueueEvent("agent-a", {
      event: { type: "turn_completed", provider: "claude", turnId: "t1" },
      seq: undefined,
      epoch: undefined,
      timestamp: now,
    });
    expect(patches).toHaveLength(4);
    expect(patches[3]?.result.head).toHaveLength(0);
    expect(patches[3]?.result.tail).toHaveLength(1);

    const stats = await bridge.getStats();
    expect(stats.binaryFramesUnpacked).toBe(2);
    expect(stats.turnBoundaryFlushes).toBe(2);

    unsubscribe();
    bridge.dispose();
  });
});
