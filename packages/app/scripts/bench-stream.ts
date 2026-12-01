/**
 * Deterministic 10,000-item timeline + 1,000 token/s streaming SLO benchmark.
 *
 * Exercises the full Spec 6 Ticket 04 `StreamWorkerPipeline` path:
 *   1. Binary 0x38 frame unpacking (`encodeBinaryStreamFrame` -> `ingestWireFrame`)
 *   2. Per-frame delta batching & `processAgentStreamEvents` timeline reduction
 *   3. Incremental closed-block Markdown AST parsing backed by the 2,000-block / 16 MiB LRU
 *   4. Compact native highlight span decoding (`[startUtf16, lenUtf16, roleId]`)
 *   5. Renderer projection + `buildAgentStreamRenderModel` + `layoutStream` over a
 *      10,000-item timeline
 *   6. Turn-boundary immediate flush before turn liveness transitions
 *
 * SLO gates:
 *   - Per-frame tick p99 < 4 ms (configurable via --tick-p99-budget-ms)
 *   - Bounded AST LRU <= 2,000 blocks and <= 16 MiB
 *   - Zero frame ticks >= 50 ms (Long Task budget = 0)
 *   - Closed-block AST object identity preserved across frames
 *
 * Usage:
 *   npm run bench:stream
 *   npm run bench:stream -- --items=10000 --tokens-per-sec=1000 --duration-sec=2 --out=/tmp/bench-stream.json
 */

import { mkdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  BinaryStreamMuxOpcode,
  encodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import type { StreamItem, ToolCallItem } from "@/types/stream";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
} from "@/tool-calls/detail-level/projection";
import { findMountedWindowStart, getMountedRecentStreamItems } from "@/agent-stream/history-window";
import { createStreamStrategy } from "@/agent-stream/strategy";
import {
  DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS,
  DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES,
} from "@/agent-stream/worker/markdown-block-cache";
import { createStreamWorkerPipeline } from "@/agent-stream/worker/stream-worker-core";
import { deriveStreamTurnTiming } from "@/timeline/turn-time";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return nextResolve("react-native-web", context);
    }
    return nextResolve(specifier, context);
  },
});

interface CliOptions {
  timelineItems: number;
  tokensPerSec: number;
  durationSec: number;
  frameHz: number;
  tickP99BudgetMs: number;
  outPath: string | null;
}

interface LatencySummary {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

interface SloCheck {
  name: string;
  passed: boolean;
  actual: number | boolean;
  threshold: number | boolean;
  unit: string;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    timelineItems: 10_000,
    tokensPerSec: 1_000,
    durationSec: 2,
    frameHz: 120,
    tickP99BudgetMs: 4,
    outPath: null,
  };
  for (const arg of argv) {
    if (arg.startsWith("--items=")) {
      options.timelineItems = Math.max(100, Number.parseInt(arg.slice("--items=".length), 10));
    } else if (arg.startsWith("--tokens-per-sec=")) {
      options.tokensPerSec = Math.max(
        60,
        Number.parseInt(arg.slice("--tokens-per-sec=".length), 10),
      );
    } else if (arg.startsWith("--duration-sec=")) {
      options.durationSec = Math.max(1, Number.parseFloat(arg.slice("--duration-sec=".length)));
    } else if (arg.startsWith("--frame-hz=")) {
      options.frameHz = Math.max(30, Number.parseInt(arg.slice("--frame-hz=".length), 10));
    } else if (arg.startsWith("--tick-p99-budget-ms=")) {
      options.tickP99BudgetMs = Number.parseFloat(arg.slice("--tick-p99-budget-ms=".length));
    } else if (arg.startsWith("--out=")) {
      options.outPath = arg.slice("--out=".length).trim() || null;
    }
  }
  return options;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function summarizeLatencies(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (pct: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * (pct / 100)))] ?? 0;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    p50Ms: roundMs(pick(50)),
    p95Ms: roundMs(pick(95)),
    p99Ms: roundMs(pick(99)),
    maxMs: roundMs(sorted.at(-1) ?? 0),
    meanMs: roundMs(sum / sorted.length),
  };
}

function makeTimestamp(seed: number): Date {
  return new Date(1_700_000_000_000 + seed * 1000);
}

function makeToolCall(id: string, seed: number): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: makeTimestamp(seed),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: `git status --short # ${id}` },
      },
    },
  };
}

function buildSeededTimeline(count: number): StreamItem[] {
  const items: StreamItem[] = [];
  let seed = 0;
  while (items.length < count) {
    const turn = items.length;
    items.push({
      kind: "user_message",
      id: `u${turn}`,
      text: `Prompt turn ${turn}: summarize the architectural trade-offs.`,
      timestamp: makeTimestamp(seed++),
    });
    items.push(makeToolCall(`t${turn}a`, seed++));
    items.push(makeToolCall(`t${turn}b`, seed++));
    items.push({
      kind: "assistant_message",
      id: `a${turn}`,
      text: `Turn ${turn} answer with closed paragraph and \`inline code\`.`,
      timestamp: makeTimestamp(seed++),
    });
  }
  return items.slice(0, count);
}

function buildMarkdownTokenStream(totalTokens: number): string[] {
  const templates = [
    (n: number) => `### Section ${n}: Streaming Pipeline\n\n`,
    (n: number) =>
      `Paragraph ${n} verifies that closed Markdown blocks stay immutable across frames while the unclosed tail streams at high throughput.\n\n`,
    (n: number) =>
      `| Turn ${n} Metric | Baseline | Target |\n| --- | --- | --- |\n| Tick p99 | 22.4 ms | < 4 ms |\n| AST LRU | unbounded | 2,000 blocks |\n\n`,
    (n: number) =>
      `\`\`\`ts\nexport function frameBudgetOk_${n}(durationMs: number): boolean {\n  return durationMs < 4;\n}\n\`\`\`\n\n`,
    (n: number) =>
      `- Item ${n}.1: Offload binary \`0x38\` unpacking into the Dedicated Web Worker.\n- Item ${n}.2: Coalesce deltas on the main-thread rAF beat.\n\n`,
  ];
  const tokens: string[] = [];
  let blockIndex = 0;
  while (tokens.length < totalTokens) {
    const block = templates[blockIndex % templates.length]!(blockIndex);
    for (let offset = 0; offset < block.length && tokens.length < totalTokens; offset += 6) {
      tokens.push(block.slice(offset, offset + 6));
    }
    blockIndex += 1;
  }
  return tokens;
}

function createBenchWebStrategy() {
  return createStreamStrategy({
    render: () => null,
    orderTailReverse: false,
    orderHeadReverse: false,
    assistantTurnTraversalStep: -1,
    edgeSlot: "footer",
    historyLiveBoundaryEdge: "last",
    liveHeadHistoryBoundaryEdge: "first",
    frameChildOrder: "content-then-footer",
    bottomAnchorTransportBehavior: {
      verificationDelayFrames: 0,
      verificationRetryMode: "rescroll",
    },
    disableParentScrollOnInlineDetailsExpansion: false,
    anchorBottomOnContentSizeChange: true,
    animateManualScrollToBottom: false,
    useVirtualizedList: false,
    isNearBottom: () => true,
    getBottomOffset: () => 0,
  });
}

function preencodeBinaryFrames(
  tokens: readonly string[],
  totalFrames: number,
): { batches: Uint8Array[][]; nextSeq: number } {
  const batches: Uint8Array[][] = [];
  let tokenCursor = 0;
  let seq = 1;
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const targetCursor = Math.round(((frame + 1) * tokens.length) / totalFrames);
    const frameBatch: Uint8Array[] = [];
    while (tokenCursor < targetCursor) {
      frameBatch.push(
        encodeBinaryStreamFrame({
          opcode: BinaryStreamMuxOpcode.AgentStream,
          channelId: 1,
          seq,
          message: {
            type: "agent_stream",
            payload: {
              agentId: "bench-stream-agent",
              seq,
              epoch: "bench-epoch",
              timestamp: new Date(1_700_000_000_000 + seq * 5).toISOString(),
              event: {
                type: "timeline",
                provider: "claude",
                item: { type: "assistant_message", text: tokens[tokenCursor]! },
              },
            },
          },
        }),
      );
      seq += 1;
      tokenCursor += 1;
    }
    batches.push(frameBatch);
  }
  return { batches, nextSeq: seq };
}

function checkFirstClosedBlockIdentity(
  pipeline: ReturnType<typeof createStreamWorkerPipeline>,
  head: readonly StreamItem[],
  state: { firstBlock: unknown; reused: boolean; liveItemId: string | null },
): void {
  const liveHeadItem = head[0];
  if (!liveHeadItem || liveHeadItem.kind !== "assistant_message") {
    return;
  }
  state.liveItemId = liveHeadItem.id;
  const firstClosed =
    pipeline.getMarkdownState("bench-stream-agent", liveHeadItem.id)?.closedBlocks[0] ?? null;
  if (!firstClosed) {
    return;
  }
  if (state.firstBlock === null) {
    state.firstBlock = firstClosed;
  } else if (firstClosed !== state.firstBlock) {
    state.reused = false;
  }
}

function verifyTurnBoundaryFlush(
  pipeline: ReturnType<typeof createStreamWorkerPipeline>,
  seq: number,
): boolean {
  const turnEndFrame = encodeBinaryStreamFrame({
    opcode: BinaryStreamMuxOpcode.AgentStream,
    channelId: 1,
    seq,
    message: {
      type: "agent_stream",
      payload: {
        agentId: "bench-stream-agent",
        timestamp: new Date(1_700_000_000_000 + seq * 5).toISOString(),
        event: { type: "turn_completed", provider: "claude", turnId: "bench-turn-1" },
      },
    },
  });
  const unpackedEnd = pipeline.ingestWireFrame(turnEndFrame);
  if (unpackedEnd.kind !== "agent_stream" || !unpackedEnd.flushImmediately) {
    return false;
  }
  const endPatch = pipeline.flushAgent("bench-stream-agent");
  const lastTailItem = endPatch?.result.tail.at(-1);
  return (
    endPatch !== null &&
    endPatch.turnLiveness.some((t) => t.type === "stream_close") &&
    endPatch.result.head.length === 0 &&
    lastTailItem?.kind === "assistant_message" &&
    lastTailItem.text.includes("### Section 0: Streaming Pipeline")
  );
}

function runWarmupFrames(
  pipeline: ReturnType<typeof createStreamWorkerPipeline>,
  batches: readonly Uint8Array[][],
  warmupCount: number,
): void {
  for (let i = 0; i < warmupCount; i += 1) {
    for (const frame of batches[i]!) {
      pipeline.ingestWireFrame(frame);
    }
    pipeline.drainFrame();
  }
}

async function runBenchStream(options: CliOptions) {
  const { layoutStream } = await import("@/agent-stream/layout");
  const startedAllAt = performance.now();
  const totalFrames = Math.max(1, Math.round(options.durationSec * options.frameHz));
  const totalTokens = Math.max(totalFrames, Math.round(options.durationSec * options.tokensPerSec));
  const tokens = buildMarkdownTokenStream(totalTokens);

  const tail = buildSeededTimeline(options.timelineItems);
  const windowStart = findMountedWindowStart({
    items: tail,
    minMountedCount: getMountedRecentStreamItems(),
  });
  const strategy = createBenchWebStrategy();
  const prepared = prepareToolCallHistory("overview", tail);
  const boundaryId = tail[windowStart]?.id ?? null;
  const activeTurnStartedAt = tail.at(-1)?.timestamp ?? null;
  const { batches: preencodedFrames, nextSeq: seq } = preencodeBinaryFrames(tokens, totalFrames);

  const sampleCode =
    "export function frameBudgetOk(durationMs: number): boolean {\n  return durationMs < 4;\n}";
  const sampleHighlightSpans = new Uint32Array([
    0, 6, 1, 7, 8, 1, 16, 13, 6, 42, 6, 9, 51, 7, 9, 2, 6, 1, 22, 1, 4,
  ]);
  const sampleLineOffsets = new Uint32Array([0, 5, 7, 7]);

  const pipeline = createStreamWorkerPipeline();
  pipeline.syncAgentBaseline("bench-stream-agent", {
    currentTail: tail,
    currentHead: [],
    currentCursor: undefined,
    hasAuthoritativeBaseline: true,
    isDetached: false,
  });

  // Open the live turn cleanly before streaming tokens.
  pipeline.ingestWireFrame(
    encodeBinaryStreamFrame({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      channelId: 1,
      seq: 0,
      message: {
        type: "agent_stream",
        payload: {
          agentId: "bench-stream-agent",
          timestamp: new Date(1_700_000_000_000).toISOString(),
          event: { type: "turn_started", provider: "claude", turnId: "bench-turn-1" },
        },
      },
    }),
  );
  pipeline.flushAgent("bench-stream-agent");

  const warmupCount = Math.min(10, preencodedFrames.length);
  runWarmupFrames(pipeline, preencodedFrames, warmupCount);

  const tickLatenciesMs: number[] = [];
  let longTasksOver50ms = 0;
  let highlightDecodeCalls = 0;
  const identityState = {
    firstBlock: null as unknown,
    reused: true,
    liveItemId: null as string | null,
  };

  for (let i = warmupCount; i < preencodedFrames.length; i += 1) {
    const batch = preencodedFrames[i]!;
    const tickStart = performance.now();

    for (const frame of batch) {
      pipeline.ingestWireFrame(frame);
    }
    const patch = pipeline.drainFrame().patches[0];
    if (patch) {
      checkFirstClosedBlockIdentity(pipeline, patch.result.head, identityState);
      if (i % 10 === 0) {
        pipeline.decodeHighlight({
          code: sampleCode,
          spans: sampleHighlightSpans,
          lineSpanOffsets: sampleLineOffsets,
        });
        highlightDecodeCalls += 1;
      }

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
      const mountedHistory = projected.tail.slice(boundaryIndex >= 0 ? boundaryIndex : windowStart);
      const turnTiming = deriveStreamTurnTiming({
        tail: mountedHistory,
        head: projected.head,
        isTurnActive: true,
        activeTurnStartedAt,
      });
      layoutStream({
        strategy,
        isTurnActive: true,
        history: mountedHistory,
        liveHead: projected.head,
        timingByItemId: turnTiming.byItemId,
      });
    }

    const elapsedMs = performance.now() - tickStart;
    tickLatenciesMs.push(elapsedMs);
    if (elapsedMs >= 50) {
      longTasksOver50ms += 1;
    }
  }

  const turnBoundaryFlushOk = verifyTurnBoundaryFlush(pipeline, seq);

  const stats = pipeline.getStats();
  const finalMdState = identityState.liveItemId
    ? pipeline.getMarkdownState("bench-stream-agent", identityState.liveItemId)
    : undefined;
  pipeline.dispose();

  const latencySummary = summarizeLatencies(tickLatenciesMs);
  const checks: SloCheck[] = [
    {
      name: "frame_tick_p99_ms",
      passed: latencySummary.p99Ms < options.tickP99BudgetMs,
      actual: latencySummary.p99Ms,
      threshold: options.tickP99BudgetMs,
      unit: "ms",
    },
    {
      name: "long_tasks_over_50ms",
      passed: longTasksOver50ms === 0,
      actual: longTasksOver50ms,
      threshold: 0,
      unit: "count",
    },
    {
      name: "ast_cache_block_bound",
      passed: stats.astCache.blockCount <= DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS,
      actual: stats.astCache.blockCount,
      threshold: DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS,
      unit: "blocks",
    },
    {
      name: "ast_cache_byte_bound",
      passed: stats.astCache.totalBytes <= DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES,
      actual: stats.astCache.totalBytes,
      threshold: DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES,
      unit: "bytes",
    },
    {
      name: "closed_block_ast_identity_reused",
      passed: identityState.reused && identityState.firstBlock !== null,
      actual: identityState.reused && identityState.firstBlock !== null,
      threshold: true,
      unit: "boolean",
    },
    {
      name: "turn_boundary_flush_order",
      passed: turnBoundaryFlushOk,
      actual: turnBoundaryFlushOk,
      threshold: true,
      unit: "boolean",
    },
  ];

  const failures = checks.filter((check) => !check.passed).map((check) => check.name);
  const ok = failures.length === 0;

  return {
    suite: "bench:stream",
    ok,
    passed: ok,
    platform: process.platform,
    arch: process.arch,
    workload: {
      timelineItems: options.timelineItems,
      tokensPerSec: options.tokensPerSec,
      durationSec: options.durationSec,
      frameHz: options.frameHz,
      totalTokensDelivered: totalTokens,
      measuredFrames: tickLatenciesMs.length,
      highlightDecodeCalls,
      closedBlocksFinal: finalMdState?.closedBlocks.length ?? 0,
    },
    thresholds: {
      tickP99BudgetMs: options.tickP99BudgetMs,
      maxLongTasksOver50ms: 0,
      maxAstCacheBlocks: DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS,
      maxAstCacheBytes: DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES,
    },
    metrics: {
      frameTickMs: latencySummary,
      longTasksOver50ms,
      pipelineStats: stats,
      totalDurationMs: roundMs(performance.now() - startedAllAt),
    },
    checks,
    failures,
  };
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  const report = await runBenchStream(options);
  const serialized = JSON.stringify(report, null, 2);
  if (options.outPath) {
    await mkdir(path.dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, `${serialized}\n`, "utf8");
  }
  process.stdout.write(`${serialized}\n`);
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ suite: "bench:stream", ok: false, passed: false, error: String(error) })}\n`,
  );
  process.exit(1);
});
