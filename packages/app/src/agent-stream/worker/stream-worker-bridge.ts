import type { HighlightToken } from "@getpaseo/highlight";
import type { FetchAgentTimelineResponseMessage } from "@getpaseo/protocol/messages";
import { getRenderBudgetCoordinator } from "@/render-budget/runtime";
import type {
  AgentStreamReducerEvent,
  AgentStreamReducerSnapshot,
} from "@/timeline/session-stream-reducers-core";
import type {
  NativeHighlightDecodeInput,
  StreamMarkdownSplitSummary,
  StreamWorkerAgentPatch,
  StreamWorkerFrameBatch,
  StreamWorkerPipeline,
  StreamWorkerPipelineStats,
} from "./stream-worker-pipeline";
import type { StreamWorkerInboundMessage, StreamWorkerOutboundMessage } from "./stream.worker";

// ---------------------------------------------------------------------------
// rAF / 250ms hidden-page fallback frame scheduler
// ---------------------------------------------------------------------------

export const STREAM_HIDDEN_FALLBACK_FLUSH_MS = 250;

export interface StreamFrameSchedulerPorts {
  readonly isBackgrounded: () => boolean;
  readonly requestAnimationFrame: ((callback: () => void) => number) | null;
  readonly cancelAnimationFrame: ((id: number) => void) | null;
  readonly setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  readonly hiddenFallbackMs?: number;
}

export interface StreamFrameScheduler {
  schedule(callback: () => void): number;
  cancel(id: number): void;
  cancelAll(): void;
  getPendingCount(): number;
}

interface PendingScheduleHandle {
  frameId: number | null;
  timerId: ReturnType<typeof setTimeout>;
}

/**
 * Coordinates stream frame commits on `requestAnimationFrame` when visible (adapting to
 * 60Hz/120Hz displays) and falls back to a 250ms timer when hidden or dormant.
 */
export function createStreamFrameScheduler(ports: StreamFrameSchedulerPorts): StreamFrameScheduler {
  const hiddenFallbackMs = ports.hiddenFallbackMs ?? STREAM_HIDDEN_FALLBACK_FLUSH_MS;
  const pending = new Map<number, PendingScheduleHandle>();
  let nextId = 1;

  const clearHandle = (handle: PendingScheduleHandle) => {
    if (handle.frameId !== null) ports.cancelAnimationFrame?.(handle.frameId);
    ports.clearTimeout(handle.timerId);
  };

  return {
    schedule(callback) {
      const id = nextId;
      nextId += 1;

      const run = () => {
        const handle = pending.get(id);
        if (!handle) return;
        pending.delete(id);
        clearHandle(handle);
        callback();
      };

      const timerId = ports.setTimeout(run, hiddenFallbackMs);
      const frameId =
        !ports.isBackgrounded() && ports.requestAnimationFrame
          ? ports.requestAnimationFrame(run)
          : null;
      pending.set(id, { frameId, timerId });
      return id;
    },

    cancel(id) {
      const handle = pending.get(id);
      if (!handle) return;
      pending.delete(id);
      clearHandle(handle);
    },

    cancelAll() {
      for (const handle of pending.values()) clearHandle(handle);
      pending.clear();
    },

    getPendingCount() {
      return pending.size;
    },
  };
}

function isRendererHiddenOrDormant(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return true;
  }
  try {
    return getRenderBudgetCoordinator().getDecision().dormant;
  } catch {
    return false;
  }
}

export function createDefaultStreamFrameScheduler(): StreamFrameScheduler {
  return createStreamFrameScheduler({
    isBackgrounded: isRendererHiddenOrDormant,
    requestAnimationFrame:
      typeof requestAnimationFrame === "function" ? (cb) => requestAnimationFrame(cb) : null,
    cancelAnimationFrame:
      typeof cancelAnimationFrame === "function" ? (id) => cancelAnimationFrame(id) : null,
    setTimeout: (cb, delayMs) => setTimeout(cb, delayMs),
    clearTimeout: (id) => clearTimeout(id),
    hiddenFallbackMs: STREAM_HIDDEN_FALLBACK_FLUSH_MS,
  });
}

// ---------------------------------------------------------------------------
// Renderer bridge over Dedicated Web Worker (with synchronous fallback mode)
// ---------------------------------------------------------------------------

export interface StreamWorkerBridgeCallbacks {
  readonly onPatch?: (patch: StreamWorkerAgentPatch) => void;
  readonly onTimelinePage?: (message: FetchAgentTimelineResponseMessage) => void;
}

export interface StreamWorkerBridge {
  readonly isDedicatedWorker: boolean;
  syncAgentBaseline(agentId: string, snapshot: AgentStreamReducerSnapshot): void;
  ingestWireFrame(frame: Uint8Array | ArrayBuffer | string): void;
  enqueueEvent(agentId: string, event: AgentStreamReducerEvent): void;
  flushAgent(agentId: string): Promise<StreamWorkerAgentPatch | null>;
  decodeHighlight(input: NativeHighlightDecodeInput): Promise<HighlightToken[][]>;
  getMarkdownSplit(itemId: string): StreamMarkdownSplitSummary | undefined;
  getMarkdownSplitBySourceLength(sourceLength: number): StreamMarkdownSplitSummary | undefined;
  getStats(): Promise<StreamWorkerPipelineStats>;
  resetAgent(agentId: string): void;
  subscribe(callbacks: StreamWorkerBridgeCallbacks): () => void;
  dispose(): void;
}

const MAX_RETAINED_MARKDOWN_SPLITS = 512;

const EMPTY_STATS: StreamWorkerPipelineStats = Object.freeze({
  astCache: Object.freeze({
    blockCount: 0,
    totalBytes: 0,
    maxBlocks: 0,
    maxBytes: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
  }),
  framesUnpacked: 0,
  binaryFramesUnpacked: 0,
  jsonFramesUnpacked: 0,
  droppedMalformedFrames: 0,
  batchesFlushed: 0,
  turnBoundaryFlushes: 0,
  pendingEventCount: 0,
});

function tryCreateDedicatedWorker(): Worker | null {
  if (typeof Worker !== "function") return null;
  try {
    return new Worker(new URL("./stream.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
}

function recordMarkdownSplits(
  store: Map<string, StreamMarkdownSplitSummary>,
  splits: Readonly<Record<string, StreamMarkdownSplitSummary>>,
): void {
  for (const [itemId, summary] of Object.entries(splits)) {
    if (store.has(itemId)) {
      store.delete(itemId);
    } else if (store.size >= MAX_RETAINED_MARKDOWN_SPLITS) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    store.set(itemId, summary);
  }
}

function settlePending<T>(pending: Map<number, (value: T) => void>, requestId: number, value: T) {
  const resolve = pending.get(requestId);
  if (!resolve) return;
  pending.delete(requestId);
  resolve(value);
}

/**
 * Thin renderer shell over a single Dedicated Web Worker driven by one rAF / 250ms
 * hidden-tab fallback scheduler. Keeps heavy Markdown AST and binary-framing dependencies
 * strictly off the main entry bundle.
 */
export function createStreamWorkerBridge(options?: {
  readonly workerFactory?: () => Worker | null;
  readonly fallbackPipeline?: StreamWorkerPipeline | null;
  readonly scheduler?: StreamFrameScheduler;
}): StreamWorkerBridge {
  const worker = (options?.workerFactory ?? tryCreateDedicatedWorker)();
  const fallbackPipeline = worker ? null : (options?.fallbackPipeline ?? null);
  const scheduler = options?.scheduler ?? createDefaultStreamFrameScheduler();
  const subscribers = new Set<StreamWorkerBridgeCallbacks>();
  const markdownSplitsByItemId = new Map<string, StreamMarkdownSplitSummary>();

  let nextRequestId = 1;
  let scheduledPullId: number | null = null;
  let pullInFlight = false;
  let pullRequestedAgain = false;

  const pendingFlushes = new Map<number, (patch: StreamWorkerAgentPatch | null) => void>();
  const pendingHighlights = new Map<number, (lines: HighlightToken[][]) => void>();
  const pendingStats = new Map<number, (stats: StreamWorkerPipelineStats) => void>();

  const emitPatch = (patch: StreamWorkerAgentPatch) => {
    recordMarkdownSplits(markdownSplitsByItemId, patch.markdownSplits);
    for (const subscriber of subscribers) subscriber.onPatch?.(patch);
  };

  const emitBatch = (batch: StreamWorkerFrameBatch) => {
    for (const patch of batch.patches) emitPatch(patch);
  };

  const emitTimelinePage = (message: FetchAgentTimelineResponseMessage) => {
    for (const subscriber of subscribers) subscriber.onTimelinePage?.(message);
  };

  const postToWorker = (message: StreamWorkerInboundMessage, transfer: Transferable[] = []) => {
    if (!worker) return;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes (message, transfer), not targetOrigin.
    worker.postMessage(message, transfer);
  };

  const requestFromWorker = <T>(
    pending: Map<number, (value: T) => void>,
    buildMessage: (requestId: number) => StreamWorkerInboundMessage,
  ): Promise<T> => {
    const requestId = nextRequestId;
    nextRequestId += 1;
    return new Promise<T>((resolve) => {
      pending.set(requestId, resolve);
      postToWorker(buildMessage(requestId));
    });
  };

  const scheduleFramePull = () => {
    if (pullInFlight) {
      pullRequestedAgain = true;
      return;
    }
    if (scheduledPullId !== null) return;
    scheduledPullId = scheduler.schedule(() => {
      scheduledPullId = null;
      if (worker) {
        pullInFlight = true;
        const requestId = nextRequestId;
        nextRequestId += 1;
        postToWorker({ type: "pull_frame", requestId });
        return;
      }
      if (fallbackPipeline) emitBatch(fallbackPipeline.drainFrame());
    });
  };

  const handleWorkerMessage = (event: MessageEvent<StreamWorkerOutboundMessage>) => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "work_available":
        scheduleFramePull();
        return;
      case "frame_batch":
        pullInFlight = false;
        emitBatch(message.batch);
        if (pullRequestedAgain || message.batch.stats.pendingEventCount > 0) {
          pullRequestedAgain = false;
          scheduleFramePull();
        }
        return;
      case "turn_boundary_patch":
        emitPatch(message.patch);
        return;
      case "timeline_page":
        emitTimelinePage(message.message);
        return;
      case "agent_flush":
        if (message.patch) emitPatch(message.patch);
        settlePending(pendingFlushes, message.requestId, message.patch);
        return;
      case "highlight_decoded":
        settlePending(pendingHighlights, message.requestId, message.lines);
        return;
      case "stats":
        settlePending(pendingStats, message.requestId, message.stats);
        return;
    }
  };

  worker?.addEventListener("message", handleWorkerMessage as EventListener);

  return {
    isDedicatedWorker: worker !== null,

    syncAgentBaseline(agentId, snapshot) {
      if (worker) postToWorker({ type: "sync_baseline", agentId, snapshot });
      else fallbackPipeline?.syncAgentBaseline(agentId, snapshot);
    },

    ingestWireFrame(frame) {
      if (worker) {
        postToWorker({ type: "ingest_frame", frame }, frame instanceof ArrayBuffer ? [frame] : []);
        return;
      }
      if (!fallbackPipeline) return;
      const unpacked = fallbackPipeline.ingestWireFrame(
        frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame,
      );
      if (unpacked.kind === "timeline_page") {
        emitTimelinePage(unpacked.message);
      } else if (unpacked.kind === "agent_stream") {
        if (unpacked.flushImmediately) {
          const patch = fallbackPipeline.flushAgent(unpacked.agentId);
          if (patch) emitPatch(patch);
        } else {
          scheduleFramePull();
        }
      }
    },

    enqueueEvent(agentId, event) {
      if (worker) {
        postToWorker({ type: "enqueue_event", agentId, event });
        return;
      }
      if (!fallbackPipeline) return;
      const enqueued = fallbackPipeline.enqueueEvent(agentId, event);
      if (enqueued.flushImmediately) {
        const patch = fallbackPipeline.flushAgent(agentId);
        if (patch) emitPatch(patch);
      } else {
        scheduleFramePull();
      }
    },

    flushAgent(agentId) {
      if (worker) {
        return requestFromWorker(pendingFlushes, (requestId) => ({
          type: "flush_agent",
          requestId,
          agentId,
        }));
      }
      const patch = fallbackPipeline?.flushAgent(agentId) ?? null;
      if (patch) emitPatch(patch);
      return Promise.resolve(patch);
    },

    decodeHighlight(input) {
      if (worker) {
        return requestFromWorker(pendingHighlights, (requestId) => ({
          type: "decode_highlight",
          requestId,
          input,
        }));
      }
      return Promise.resolve(fallbackPipeline?.decodeHighlight(input) ?? []);
    },

    getMarkdownSplit(itemId) {
      return markdownSplitsByItemId.get(itemId);
    },

    getMarkdownSplitBySourceLength(sourceLength) {
      for (const summary of markdownSplitsByItemId.values()) {
        if (summary.sourceLength === sourceLength && summary.closedPrefixLength > 0) {
          return summary;
        }
      }
      return undefined;
    },

    getStats() {
      if (worker) {
        return requestFromWorker(pendingStats, (requestId) => ({ type: "get_stats", requestId }));
      }
      return Promise.resolve(fallbackPipeline?.getStats() ?? EMPTY_STATS);
    },

    resetAgent(agentId) {
      if (worker) postToWorker({ type: "reset_agent", agentId });
      else fallbackPipeline?.resetAgent(agentId);
    },

    subscribe(callbacks) {
      subscribers.add(callbacks);
      return () => {
        subscribers.delete(callbacks);
      };
    },

    dispose() {
      scheduler.cancelAll();
      scheduledPullId = null;
      pullInFlight = false;
      pullRequestedAgain = false;
      subscribers.clear();
      markdownSplitsByItemId.clear();
      for (const resolve of pendingFlushes.values()) resolve(null);
      pendingFlushes.clear();
      for (const resolve of pendingHighlights.values()) resolve([]);
      pendingHighlights.clear();
      for (const resolve of pendingStats.values()) resolve(EMPTY_STATS);
      pendingStats.clear();
      if (worker) {
        postToWorker({ type: "dispose" });
        worker.removeEventListener("message", handleWorkerMessage as EventListener);
        worker.terminate();
      }
      fallbackPipeline?.dispose();
    },
  };
}

let singletonBridge: StreamWorkerBridge | null = null;

/** Lazily instantiates the single renderer Dedicated Web Worker bridge on first stream use. */
export function getSharedStreamWorkerBridge(): StreamWorkerBridge | null {
  if (typeof Worker !== "function") return null;
  if (!singletonBridge) singletonBridge = createStreamWorkerBridge();
  return singletonBridge;
}

export function disposeSharedStreamWorkerBridge(): void {
  singletonBridge?.dispose();
  singletonBridge = null;
}
