import { bench, describe } from "vitest";
import {
  BinaryStreamOpcode,
  encodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/binary-stream";
import type { StreamItem, ToolCallItem } from "@/types/stream";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
} from "@/tool-calls/detail-level/projection";
import { findMountedWindowStart, getMountedRecentStreamItems } from "./history-window";
import { layoutStream } from "./layout";
import { buildAgentStreamRenderModel } from "./model";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { createStreamWorkerPipeline } from "./worker/stream-worker-pipeline";

// One coalesced delta replaces the stream head. This is the pure work AgentStreamView
// does per delta on a long timeline, without React:
//   npx vitest bench --project unit src/agent-stream/stream-tick.bench.ts

const TIMELINE_ITEMS = 2_000;
const EXTENDED_TIMELINE_ITEMS = 10_000;
const TICKS = 200;
const HIGH_THROUGHPUT_FRAMES = 120; // 1s at 120Hz (~8-9 tokens/frame -> 1,000 token/s)

function timestamp(seed: number): Date {
  return new Date(1_700_000_000_000 + seed * 1000);
}

function toolCall(id: string, seed: number): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: timestamp(seed),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: id },
      },
    },
  };
}

function buildTimeline(count: number): StreamItem[] {
  const items: StreamItem[] = [];
  let seed = 0;
  while (items.length < count) {
    const turn = items.length;
    items.push({
      kind: "user_message",
      id: `u${turn}`,
      text: "prompt",
      timestamp: timestamp(seed++),
    });
    items.push(toolCall(`t${turn}a`, seed++));
    items.push(toolCall(`t${turn}b`, seed++));
    items.push({
      kind: "assistant_message",
      id: `a${turn}`,
      text: "answer",
      timestamp: timestamp(seed++),
    });
  }
  return items.slice(0, count);
}

function buildHeads(base: StreamItem[], ticks: number): StreamItem[][] {
  let text = "";
  const heads: StreamItem[][] = [];
  for (let tick = 0; tick < ticks; tick += 1) {
    text += "token ";
    heads.push([
      {
        kind: "assistant_message",
        id: "live",
        text,
        timestamp: timestamp(base.length + tick),
      },
    ]);
  }
  return heads;
}

function runTicks(input: { tail: StreamItem[]; historyStart: number; heads: StreamItem[][] }) {
  const { tail, historyStart, heads } = input;
  const strategy = resolveStreamRenderStrategy({ platform: "web", isMobileBreakpoint: false });
  const prepared = prepareToolCallHistory("overview", tail);
  const boundaryId = tail[historyStart]?.id ?? null;
  const activeTurnStartedAt = tail.at(-1)?.timestamp ?? null;
  for (const head of heads) {
    const projected = projectToolCallDetailLevel({
      level: "overview",
      tail,
      head,
      preparedHistory: prepared,
      isTurnActive: true,
    });
    const boundaryIndex = boundaryId
      ? projected.tail.findIndex((item) => item.id === boundaryId)
      : -1;
    const model = buildAgentStreamRenderModel({
      isTurnActive: true,
      activeTurnStartedAt,
      tail: projected.tail,
      head: projected.head,
      platform: "web",
      isMobileBreakpoint: false,
      historyStart: boundaryIndex >= 0 ? boundaryIndex : historyStart,
    });
    layoutStream({
      strategy,
      isTurnActive: true,
      history: model.history,
      liveHead: model.segments.liveHead,
      timingByItemId: model.turnTiming.byItemId,
    });
  }
}

function buildBinaryStreamFrames(frames: number, tokensPerFrame: number): Uint8Array[][] {
  const batches: Uint8Array[][] = [];
  let seq = 1;
  for (let frame = 0; frame < frames; frame += 1) {
    const batch: Uint8Array[] = [];
    for (let t = 0; t < tokensPerFrame; t += 1) {
      const text = t === tokensPerFrame - 1 && frame % 4 === 3 ? "token.\n\n" : "token ";
      batch.push(
        encodeBinaryStreamFrame({
          opcode: BinaryStreamOpcode.AgentStream,
          channelId: 1,
          seq,
          message: {
            type: "agent_stream",
            payload: {
              agentId: "bench-agent",
              seq,
              epoch: "bench-epoch",
              timestamp: new Date(1_700_000_000_000 + seq * 10).toISOString(),
              event: {
                type: "timeline",
                provider: "claude",
                item: { type: "assistant_message", text },
              },
            },
          },
        }),
      );
      seq += 1;
    }
    batches.push(batch);
  }
  return batches;
}

const tail = buildTimeline(TIMELINE_ITEMS);
const heads = buildHeads(tail, TICKS);
const defaultWindowStart = findMountedWindowStart({
  items: tail,
  minMountedCount: getMountedRecentStreamItems(),
});

const extendedTail = buildTimeline(EXTENDED_TIMELINE_ITEMS);
const extendedDefaultWindowStart = findMountedWindowStart({
  items: extendedTail,
  minMountedCount: getMountedRecentStreamItems(),
});
const binaryFrameBatches = buildBinaryStreamFrames(HIGH_THROUGHPUT_FRAMES, 9);

describe(`${TICKS} streamed deltas over a ${TIMELINE_ITEMS}-item timeline`, () => {
  bench("default mounted window (recent items only)", () => {
    runTicks({ tail, historyStart: defaultWindowStart, heads });
  });
  bench("history fully revealed (scrolled to top)", () => {
    runTicks({ tail, historyStart: 0, heads });
  });
});

describe(`10,000-item timeline + 1,000 token/s StreamWorkerPipeline (${HIGH_THROUGHPUT_FRAMES} frames)`, () => {
  bench("worker binary unpack + incremental Markdown AST + 10k timeline layout", () => {
    const pipeline = createStreamWorkerPipeline();
    pipeline.syncAgentBaseline("bench-agent", {
      currentTail: extendedTail,
      currentHead: [],
      currentCursor: undefined,
      hasAuthoritativeBaseline: true,
      isDetached: false,
    });
    const strategy = resolveStreamRenderStrategy({ platform: "web", isMobileBreakpoint: false });
    const prepared = prepareToolCallHistory("overview", extendedTail);
    const boundaryId = extendedTail[extendedDefaultWindowStart]?.id ?? null;
    const activeTurnStartedAt = extendedTail.at(-1)?.timestamp ?? null;

    for (const batch of binaryFrameBatches) {
      for (const frame of batch) {
        pipeline.ingestWireFrame(frame);
      }
      const drained = pipeline.drainFrame();
      const patch = drained.patches[0];
      if (!patch) continue;
      const projected = projectToolCallDetailLevel({
        level: "overview",
        tail: patch.result.tail,
        head: patch.result.head,
        preparedHistory: prepared,
        isTurnActive: true,
      });
      const boundaryIndex = boundaryId
        ? projected.tail.findIndex((item) => item.id === boundaryId)
        : -1;
      const model = buildAgentStreamRenderModel({
        isTurnActive: true,
        activeTurnStartedAt,
        tail: projected.tail,
        head: projected.head,
        platform: "web",
        isMobileBreakpoint: false,
        historyStart: boundaryIndex >= 0 ? boundaryIndex : extendedDefaultWindowStart,
      });
      layoutStream({
        strategy,
        isTurnActive: true,
        history: model.history,
        liveHead: model.segments.liveHead,
        timingByItemId: model.turnTiming.byItemId,
      });
    }
    pipeline.dispose();
  });
});
