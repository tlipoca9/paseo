import type { HighlightToken } from "@getpaseo/highlight";
import {
  BinaryStreamMuxOpcode,
  decodeBinaryStreamFrame,
  isBinaryStreamOpcode,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import type {
  AgentStreamMessage,
  FetchAgentTimelineResponseMessage,
} from "@getpaseo/protocol/messages";
import {
  deriveAgentStreamTurnLiveness,
  processAgentStreamEvents,
  type AgentStreamReducerEvent,
  type AgentStreamReducerSnapshot,
  type ProcessAgentStreamEventOutput,
} from "@/timeline/session-stream-reducers-core";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import type { StreamItem } from "@/types/stream";
import { decodeNativeHighlightSpans, type NativeHighlightDecodeInput } from "./highlight-decoder";
import {
  ClosedMarkdownBlockAstCache,
  createIncrementalMarkdownParser,
  type ClosedMarkdownBlockAstCacheOptions,
  type IncrementalMarkdownParseState,
  type MarkdownAstCacheStats,
} from "./markdown-block-cache";

export interface StreamMarkdownSplitSummary {
  readonly itemId: string;
  readonly sourceLength: number;
  readonly streaming: boolean;
  readonly closedPrefixLength: number;
  readonly closedBlockCount: number;
  readonly tailSource: string;
  readonly reparsedChars: number;
}

export interface StreamWorkerAgentPatch {
  readonly agentId: string;
  readonly result: ProcessAgentStreamEventOutput;
  readonly events: readonly AgentStreamReducerEvent[];
  readonly turnLiveness: readonly TurnLivenessTransition[];
  readonly markdownSplits: Readonly<Record<string, StreamMarkdownSplitSummary>>;
}

export interface StreamWorkerFrameBatch {
  readonly patches: readonly StreamWorkerAgentPatch[];
  readonly stats: StreamWorkerPipelineStats;
}

export interface StreamWorkerPipelineStats {
  readonly astCache: MarkdownAstCacheStats;
  readonly framesUnpacked: number;
  readonly binaryFramesUnpacked: number;
  readonly jsonFramesUnpacked: number;
  readonly droppedMalformedFrames: number;
  readonly batchesFlushed: number;
  readonly turnBoundaryFlushes: number;
  readonly pendingEventCount: number;
}

export type UnpackedWireFrame =
  | {
      readonly kind: "agent_stream";
      readonly agentId: string;
      readonly event: AgentStreamReducerEvent;
      readonly flushImmediately: boolean;
      readonly turnLiveness: readonly TurnLivenessTransition[];
    }
  | {
      readonly kind: "timeline_page";
      readonly message: FetchAgentTimelineResponseMessage;
    }
  | {
      readonly kind: "ignored";
    }
  | {
      readonly kind: "malformed";
      readonly reason: string;
    };

export interface StreamWorkerPipelineOptions {
  readonly markdownCache?: ClosedMarkdownBlockAstCacheOptions;
}

interface AgentPipelineState {
  tail: StreamItem[];
  head: StreamItem[];
  cursor: AgentStreamReducerSnapshot["currentCursor"];
  hasAuthoritativeBaseline: boolean;
  isDetached: boolean;
  pendingEvents: AgentStreamReducerEvent[];
  markdownByItemId: Map<string, IncrementalMarkdownParseState>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function createEmptyAgentState(): AgentPipelineState {
  return {
    tail: [],
    head: [],
    cursor: undefined,
    hasAuthoritativeBaseline: true,
    isDetached: false,
    pendingEvents: [],
    markdownByItemId: new Map(),
  };
}

function parseTimestamp(value: unknown, fallback: Date): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return fallback;
}

function toReducerEventFromStreamMessage(
  message: AgentStreamMessage,
  now: Date,
): { agentId: string; reducerEvent: AgentStreamReducerEvent } | null {
  const payload = message.payload;
  if (!payload || typeof payload.agentId !== "string" || !payload.event) {
    return null;
  }
  const timestamp = parseTimestamp(payload.timestamp, now);
  return {
    agentId: payload.agentId,
    reducerEvent: {
      event: payload.event,
      seq: typeof payload.seq === "number" ? payload.seq : undefined,
      epoch: typeof payload.epoch === "string" ? payload.epoch : undefined,
      timestamp,
    },
  };
}

function summarizeMarkdownSplit(
  itemId: string,
  state: IncrementalMarkdownParseState,
): StreamMarkdownSplitSummary {
  return Object.freeze({
    itemId,
    sourceLength: state.source.length,
    streaming: state.streaming,
    closedPrefixLength: state.closedPrefixLength,
    closedBlockCount: state.closedBlocks.length,
    tailSource: state.tailSource,
    reparsedChars: state.reparsedChars,
  });
}

export interface StreamWorkerPipeline {
  readonly markdownCache: ClosedMarkdownBlockAstCache;
  syncAgentBaseline(agentId: string, snapshot: AgentStreamReducerSnapshot): void;
  ingestWireFrame(frame: Uint8Array | string, now?: Date): UnpackedWireFrame;
  enqueueEvent(
    agentId: string,
    event: AgentStreamReducerEvent,
  ): {
    readonly flushImmediately: boolean;
    readonly turnLiveness: readonly TurnLivenessTransition[];
  };
  flushAgent(agentId: string): StreamWorkerAgentPatch | null;
  drainFrame(): StreamWorkerFrameBatch;
  parseMarkdownIncremental(
    agentId: string,
    itemId: string,
    text: string,
    streaming: boolean,
  ): IncrementalMarkdownParseState;
  getMarkdownState(agentId: string, itemId: string): IncrementalMarkdownParseState | undefined;
  decodeHighlight(input: NativeHighlightDecodeInput): HighlightToken[][];
  hasPendingWork(): boolean;
  resetAgent(agentId: string): void;
  dispose(): void;
  getStats(): StreamWorkerPipelineStats;
}

/**
 * Pure, DOM-free core of `StreamWorkerPipeline`.
 *
 * Handles:
 * - Unpacking `0x38`/`0x39` binary frames and JSON stream envelopes
 * - Batching and reducing per-agent timeline deltas via `processAgentStreamEvents`
 * - Immediate turn-boundary detection & flush before liveness transitions
 * - Incremental closed-block Markdown AST parsing backed by a 2,000-block / 16 MiB LRU
 * - Compact native highlight span decoding (`[startUtf16, lenUtf16, roleId]`)
 */
export function createStreamWorkerPipeline(
  options: StreamWorkerPipelineOptions = {},
): StreamWorkerPipeline {
  const markdownCache = new ClosedMarkdownBlockAstCache(options.markdownCache);
  const markdownParser = createIncrementalMarkdownParser(markdownCache);
  const agents = new Map<string, AgentPipelineState>();
  const dirtyAgentIds = new Set<string>();

  let framesUnpacked = 0;
  let binaryFramesUnpacked = 0;
  let jsonFramesUnpacked = 0;
  let droppedMalformedFrames = 0;
  let batchesFlushed = 0;
  let turnBoundaryFlushes = 0;

  function getOrCreateAgent(agentId: string): AgentPipelineState {
    let state = agents.get(agentId);
    if (!state) {
      state = createEmptyAgentState();
      agents.set(agentId, state);
    }
    return state;
  }

  function countPendingEvents(): number {
    let total = 0;
    for (const agentId of dirtyAgentIds) {
      total += agents.get(agentId)?.pendingEvents.length ?? 0;
    }
    return total;
  }

  function getStats(): StreamWorkerPipelineStats {
    return Object.freeze({
      astCache: markdownCache.getStats(),
      framesUnpacked,
      binaryFramesUnpacked,
      jsonFramesUnpacked,
      droppedMalformedFrames,
      batchesFlushed,
      turnBoundaryFlushes,
      pendingEventCount: countPendingEvents(),
    });
  }

  function enqueueEvent(
    agentId: string,
    event: AgentStreamReducerEvent,
  ): {
    readonly flushImmediately: boolean;
    readonly turnLiveness: readonly TurnLivenessTransition[];
  } {
    const state = getOrCreateAgent(agentId);
    state.pendingEvents.push(event);
    dirtyAgentIds.add(agentId);
    const turnLiveness = deriveAgentStreamTurnLiveness([event]);
    return {
      flushImmediately: turnLiveness.length > 0,
      turnLiveness,
    };
  }

  function updateMarkdownForPatch(
    state: AgentPipelineState,
    result: ProcessAgentStreamEventOutput,
    turnClosed: boolean,
  ): Record<string, StreamMarkdownSplitSummary> {
    const splits: Record<string, StreamMarkdownSplitSummary> = {};
    const headAssistantIds = new Set<string>();

    for (const item of result.head) {
      if (item.kind !== "assistant_message") continue;
      headAssistantIds.add(item.id);
      const previous = state.markdownByItemId.get(item.id);
      const streaming = !turnClosed;
      if (previous && previous.source === item.text && previous.streaming === streaming) {
        continue;
      }
      const next = markdownParser.parse(item.text, streaming, previous);
      state.markdownByItemId.set(item.id, next);
      splits[item.id] = summarizeMarkdownSplit(item.id, next);
    }

    // Finalize any streaming assistant message that just flushed from head into tail.
    if (result.changedTail || turnClosed) {
      for (const [itemId, previous] of state.markdownByItemId) {
        if (headAssistantIds.has(itemId) || !previous.streaming) {
          continue;
        }
        const finalizedItem = result.tail.findLast(
          (candidate) => candidate.kind === "assistant_message" && candidate.id === itemId,
        );
        if (finalizedItem && finalizedItem.kind === "assistant_message") {
          const finalized = markdownParser.parse(finalizedItem.text, false, previous);
          state.markdownByItemId.set(itemId, finalized);
          splits[itemId] = summarizeMarkdownSplit(itemId, finalized);
        } else {
          state.markdownByItemId.delete(itemId);
        }
      }
    }

    return splits;
  }

  function flushAgent(agentId: string): StreamWorkerAgentPatch | null {
    const state = agents.get(agentId);
    if (!state || state.pendingEvents.length === 0) {
      dirtyAgentIds.delete(agentId);
      return null;
    }

    const events = state.pendingEvents;
    state.pendingEvents = [];
    dirtyAgentIds.delete(agentId);

    const turnLiveness = deriveAgentStreamTurnLiveness(events);
    const turnClosed = turnLiveness.some((transition) => transition.type === "stream_close");

    const result = processAgentStreamEvents({
      events,
      currentTail: state.tail,
      currentHead: state.head,
      currentCursor: state.cursor,
      hasAuthoritativeBaseline: state.hasAuthoritativeBaseline,
      isDetached: state.isDetached,
    });

    state.tail = result.tail;
    state.head = result.head;
    if (result.cursorChanged) {
      state.cursor = result.cursor ?? undefined;
    }

    const markdownSplits = updateMarkdownForPatch(state, result, turnClosed);

    batchesFlushed += 1;
    if (turnLiveness.length > 0) {
      turnBoundaryFlushes += 1;
    }

    return Object.freeze({
      agentId,
      result,
      events,
      turnLiveness,
      markdownSplits: Object.freeze(markdownSplits),
    });
  }

  function unpackBinaryFrame(bytes: Uint8Array, now: Date): UnpackedWireFrame {
    if (bytes.byteLength === 0) {
      droppedMalformedFrames += 1;
      return { kind: "malformed", reason: "Empty binary frame" };
    }
    const opcode = bytes[0];
    if (opcode === undefined || !isBinaryStreamOpcode(opcode)) {
      return { kind: "ignored" };
    }
    try {
      const decoded = decodeBinaryStreamFrame(bytes);
      framesUnpacked += 1;
      binaryFramesUnpacked += 1;
      if (decoded.opcode === BinaryStreamMuxOpcode.AgentStream) {
        const converted = toReducerEventFromStreamMessage(
          decoded.message as unknown as AgentStreamMessage,
          now,
        );
        if (!converted) {
          droppedMalformedFrames += 1;
          return { kind: "malformed", reason: "Invalid binary agent_stream payload" };
        }
        const enqueued = enqueueEvent(converted.agentId, converted.reducerEvent);
        return {
          kind: "agent_stream",
          agentId: converted.agentId,
          event: converted.reducerEvent,
          flushImmediately: enqueued.flushImmediately,
          turnLiveness: enqueued.turnLiveness,
        };
      }
      return {
        kind: "timeline_page",
        message: decoded.message as unknown as FetchAgentTimelineResponseMessage,
      };
    } catch (error) {
      droppedMalformedFrames += 1;
      return {
        kind: "malformed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  function unpackJsonFrame(text: string, now: Date): UnpackedWireFrame {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      droppedMalformedFrames += 1;
      return {
        kind: "malformed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (!isRecord(parsed)) {
      return { kind: "ignored" };
    }
    const candidate =
      parsed.type === "session" && isRecord(parsed.message) ? parsed.message : parsed;
    if (!isRecord(candidate) || typeof candidate.type !== "string") {
      return { kind: "ignored" };
    }
    if (candidate.type === "agent_stream") {
      const converted = toReducerEventFromStreamMessage(
        candidate as unknown as AgentStreamMessage,
        now,
      );
      if (!converted) {
        droppedMalformedFrames += 1;
        return { kind: "malformed", reason: "Invalid JSON agent_stream payload" };
      }
      framesUnpacked += 1;
      jsonFramesUnpacked += 1;
      const enqueued = enqueueEvent(converted.agentId, converted.reducerEvent);
      return {
        kind: "agent_stream",
        agentId: converted.agentId,
        event: converted.reducerEvent,
        flushImmediately: enqueued.flushImmediately,
        turnLiveness: enqueued.turnLiveness,
      };
    }
    if (candidate.type === "fetch_agent_timeline_response") {
      framesUnpacked += 1;
      jsonFramesUnpacked += 1;
      return {
        kind: "timeline_page",
        message: candidate as unknown as FetchAgentTimelineResponseMessage,
      };
    }
    return { kind: "ignored" };
  }

  return {
    markdownCache,

    syncAgentBaseline(agentId, snapshot) {
      const state = getOrCreateAgent(agentId);
      state.tail = snapshot.currentTail;
      state.head = snapshot.currentHead;
      state.cursor = snapshot.currentCursor;
      state.hasAuthoritativeBaseline = snapshot.hasAuthoritativeBaseline ?? true;
      state.isDetached = snapshot.isDetached ?? false;
    },

    ingestWireFrame(frame, now = new Date()) {
      if (frame instanceof Uint8Array) {
        return unpackBinaryFrame(frame, now);
      }
      return unpackJsonFrame(frame, now);
    },

    enqueueEvent,

    flushAgent,

    drainFrame() {
      const patches: StreamWorkerAgentPatch[] = [];
      for (const agentId of Array.from(dirtyAgentIds)) {
        const patch = flushAgent(agentId);
        if (patch) {
          patches.push(patch);
        }
      }
      return Object.freeze({
        patches: Object.freeze(patches),
        stats: getStats(),
      });
    },

    parseMarkdownIncremental(agentId, itemId, text, streaming) {
      const state = getOrCreateAgent(agentId);
      const previous = state.markdownByItemId.get(itemId);
      const next = markdownParser.parse(text, streaming, previous);
      state.markdownByItemId.set(itemId, next);
      return next;
    },

    getMarkdownState(agentId, itemId) {
      return agents.get(agentId)?.markdownByItemId.get(itemId);
    },

    decodeHighlight(input) {
      return decodeNativeHighlightSpans(input);
    },

    hasPendingWork() {
      return dirtyAgentIds.size > 0;
    },

    resetAgent(agentId) {
      agents.delete(agentId);
      dirtyAgentIds.delete(agentId);
    },

    dispose() {
      agents.clear();
      dirtyAgentIds.clear();
      markdownCache.clear();
    },

    getStats,
  };
}
