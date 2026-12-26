import { describe, expect, it } from "vitest";
import {
  BinaryStreamOpcode,
  encodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/binary-stream";
import { createStreamFrameScheduler, createStreamWorkerBridge } from "./stream-worker-bridge";
import { createStreamWorkerPipeline, type StreamWorkerAgentPatch } from "./stream-worker-pipeline";
import {
  attachStreamWorkerScope,
  type StreamWorkerOutboundMessage,
  type StreamWorkerScopeLike,
} from "./stream.worker";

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

function createInMemoryDedicatedWorker(): Worker {
  const hostListeners = new Set<(event: MessageEvent<StreamWorkerOutboundMessage>) => void>();
  const workerListeners = new Set<(event: MessageEvent<unknown>) => void>();
  let terminated = false;

  const scope: StreamWorkerScopeLike = {
    postMessage(message) {
      if (terminated) return;
      const event = { data: message } as MessageEvent<StreamWorkerOutboundMessage>;
      for (const listener of hostListeners) listener(event);
    },
    addEventListener(_type, listener) {
      workerListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      workerListeners.delete(listener);
    },
  };

  const detach = attachStreamWorkerScope(scope);

  return {
    postMessage(message: unknown) {
      if (terminated) return;
      const event = { data: message } as MessageEvent<unknown>;
      for (const listener of workerListeners) listener(event);
    },
    addEventListener(type: string, listener: EventListener) {
      if (type === "message") {
        hostListeners.add(listener as (event: MessageEvent<StreamWorkerOutboundMessage>) => void);
      }
    },
    removeEventListener(type: string, listener: EventListener) {
      if (type === "message") {
        hostListeners.delete(
          listener as (event: MessageEvent<StreamWorkerOutboundMessage>) => void,
        );
      }
    },
    terminate() {
      terminated = true;
      detach();
      hostListeners.clear();
      workerListeners.clear();
    },
  } as unknown as Worker;
}

describe.each([
  { mode: "fallback", createWorker: () => null },
  { mode: "worker", createWorker: () => createInMemoryDedicatedWorker() },
])("createStreamWorkerBridge ($mode mode)", ({ mode, createWorker }) => {
  it("coalesces streaming deltas onto rAF/250ms cadence, flushes on turn boundaries, decodes highlights, and resets agents symmetrically", async () => {
    const manual = createManualScheduler();
    const bridge = createStreamWorkerBridge({
      workerFactory: createWorker,
      fallbackPipeline: mode === "fallback" ? createStreamWorkerPipeline() : null,
      scheduler: manual.scheduler,
    });
    expect(bridge.isDedicatedWorker).toBe(mode === "worker");

    const patches: StreamWorkerAgentPatch[] = [];
    const unsubscribe = bridge.subscribe({
      onPatch: (patch) => patches.push(patch),
    });

    const now = new Date("2026-12-01T12:00:00.000Z");
    bridge.syncAgentBaseline("agent-a", {
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
      hasAuthoritativeBaseline: true,
      isDetached: false,
    });

    bridge.enqueueEvent("agent-a", {
      event: { type: "turn_started", provider: "claude", turnId: "t1" },
      seq: undefined,
      epoch: undefined,
      timestamp: now,
    });
    expect(patches).toHaveLength(1);
    expect(patches[0]?.turnLiveness).toEqual([
      { type: "stream_open", turn: { turnId: "t1", startedAt: now } },
    ]);

    const f1 = encodeBinaryStreamFrame({
      opcode: BinaryStreamOpcode.AgentStream,
      channelId: 0,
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
      opcode: BinaryStreamOpcode.AgentStream,
      channelId: 0,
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

    // Explicit flushAgent + resetAgent lifecycle.
    manual.setBackgrounded(false);
    bridge.enqueueEvent("agent-a", {
      event: {
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", text: "Queued before flush.\n" },
      },
      seq: 4,
      epoch: "e1",
      timestamp: now,
    });
    const explicitFlush = await bridge.flushAgent("agent-a");
    expect(explicitFlush?.events).toHaveLength(1);
    expect(patches).toHaveLength(4);

    // Turn completion flushes immediately.
    bridge.enqueueEvent("agent-a", {
      event: { type: "turn_completed", provider: "claude", turnId: "t1" },
      seq: undefined,
      epoch: undefined,
      timestamp: now,
    });
    expect(patches).toHaveLength(5);
    expect(patches[4]?.result.head).toHaveLength(0);
    expect(patches[4]?.result.tail).toHaveLength(1);

    // resetAgent clears buffered work for the agent cleanly without affecting subsequent work.
    bridge.enqueueEvent("agent-a", {
      event: {
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", text: "Stale after archive.\n" },
      },
      seq: 5,
      epoch: "e1",
      timestamp: now,
    });
    bridge.resetAgent("agent-a");
    expect(await bridge.flushAgent("agent-a")).toBeNull();

    // decodeHighlight works symmetrically across worker & fallback modes.
    const highlighted = await bridge.decodeHighlight({
      code: "const n = 7;",
      spans: new Uint32Array([0, 5, 1, 10, 1, 4]),
    });
    expect(highlighted).toEqual([
      [
        { text: "const", style: "keyword" },
        { text: " n = ", style: null },
        { text: "7", style: "number" },
        { text: ";", style: null },
      ],
    ]);

    const stats = await bridge.getStats();
    expect(stats.binaryFramesUnpacked).toBe(2);
    expect(stats.turnBoundaryFlushes).toBe(2);

    unsubscribe();
    bridge.dispose();
  });
});
