import type { HighlightToken } from "@getpaseo/highlight";
import {
  BinaryStreamOpcode,
  decodeBinaryStreamFrame,
  isBinaryStreamOpcode,
} from "@getpaseo/protocol/binary-frames/binary-stream";
import type {
  AgentStreamMessage,
  FetchAgentTimelineResponseMessage,
} from "@getpaseo/protocol/messages";
import type { Nodes, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import {
  deriveAgentStreamTurnLiveness,
  processAgentStreamEvents,
  type AgentStreamReducerEvent,
  type AgentStreamReducerSnapshot,
  type ProcessAgentStreamEventOutput,
} from "@/timeline/session-stream-reducers-core";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import type { StreamItem } from "@/types/stream";

// ---------------------------------------------------------------------------
// Native highlight span decoder
// ---------------------------------------------------------------------------

type NativeHighlightStyle = NonNullable<HighlightToken["style"]>;

/**
 * Mirrors `@getpaseo/native-engine`'s compact role table (`HIGHLIGHT_ROLE_TABLE`) without
 * importing Node-only N-API loaders into browser/Worker bundles.
 */
export const NATIVE_HIGHLIGHT_ROLE_TABLE: readonly (NativeHighlightStyle | null)[] = [
  null,
  "keyword",
  "comment",
  "string",
  "number",
  "literal",
  "function",
  "definition",
  "class",
  "type",
  "tag",
  "attribute",
  "property",
  "variable",
  "operator",
  "punctuation",
  "regexp",
  "escape",
  "meta",
  "heading",
  "link",
  "diffAddition",
  "diffDeletion",
] as const;

export const NATIVE_HIGHLIGHT_SPAN_STRIDE = 3;

export interface NativeHighlightDecodeInput {
  readonly code: string;
  /** Compact triples `[startUtf16, lenUtf16, roleId, ...]` matching native syntect output. */
  readonly spans: Uint32Array;
  /** Optional per-line triple start offsets (`length === lines.length + 1`). */
  readonly lineSpanOffsets?: Uint32Array;
}

export function decodeNativeHighlightRole(roleId: number): NativeHighlightStyle | null {
  if (roleId <= 0 || roleId >= NATIVE_HIGHLIGHT_ROLE_TABLE.length) {
    return null;
  }
  return NATIVE_HIGHLIGHT_ROLE_TABLE[roleId] ?? null;
}

function pushToken(
  tokens: HighlightToken[],
  text: string,
  style: NativeHighlightStyle | null,
): void {
  const prev = tokens.at(-1);
  if (prev && prev.style === style) {
    tokens[tokens.length - 1] = { text: prev.text + text, style };
  } else {
    tokens.push({ text, style });
  }
}

function decodeSpanRange(
  lineText: string,
  docLineStart: number,
  spans: Uint32Array,
  initialSpanOffset: number,
): { tokens: HighlightToken[]; nextSpanOffset: number } {
  const docLineEnd = docLineStart + lineText.length;
  const tokens: HighlightToken[] = [];
  let cursor = docLineStart;
  let spanOffset = initialSpanOffset;

  while (spanOffset + NATIVE_HIGHLIGHT_SPAN_STRIDE <= spans.length) {
    const rawStart = spans[spanOffset] ?? 0;
    const rawLen = spans[spanOffset + 1] ?? 0;
    const roleId = spans[spanOffset + 2] ?? 0;
    const rawEnd = rawStart + rawLen;

    if (rawEnd <= docLineStart || rawLen === 0) {
      spanOffset += NATIVE_HIGHLIGHT_SPAN_STRIDE;
      continue;
    }
    if (rawStart >= docLineEnd) {
      break;
    }

    const clippedStart = Math.max(cursor, rawStart);
    const clippedEnd = Math.min(docLineEnd, rawEnd);
    if (clippedStart > cursor) {
      pushToken(tokens, lineText.slice(cursor - docLineStart, clippedStart - docLineStart), null);
    }
    if (clippedEnd > clippedStart) {
      pushToken(
        tokens,
        lineText.slice(clippedStart - docLineStart, clippedEnd - docLineStart),
        decodeNativeHighlightRole(roleId),
      );
      cursor = clippedEnd;
    }
    if (rawEnd <= docLineEnd) {
      spanOffset += NATIVE_HIGHLIGHT_SPAN_STRIDE;
    } else {
      break;
    }
  }

  if (cursor < docLineEnd) {
    pushToken(tokens, lineText.slice(cursor - docLineStart), null);
  }
  return { tokens, nextSpanOffset: spanOffset };
}

/**
 * Decodes compact `[startUtf16, lenUtf16, roleId]` highlight triples into per-line
 * `HighlightToken[][]`. Supports both line-indexed (`lineSpanOffsets` present) and
 * whole-document (`lineSpanOffsets` omitted) UTF-16 offset payloads.
 */
export function decodeNativeHighlightSpans(input: NativeHighlightDecodeInput): HighlightToken[][] {
  const { code, spans, lineSpanOffsets } = input;
  const lines = code.split("\n");
  const result: HighlightToken[][] = [];

  if (lineSpanOffsets && lineSpanOffsets.length >= lines.length + 1) {
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const startTriple = lineSpanOffsets[lineIndex] ?? 0;
      const endTriple = lineSpanOffsets[lineIndex + 1] ?? startTriple;
      const lineSpans =
        endTriple > startTriple
          ? spans.subarray(
              startTriple * NATIVE_HIGHLIGHT_SPAN_STRIDE,
              endTriple * NATIVE_HIGHLIGHT_SPAN_STRIDE,
            )
          : new Uint32Array(0);
      result.push(decodeSpanRange(lines[lineIndex] ?? "", 0, lineSpans, 0).tokens);
    }
    return result;
  }

  let docLineStart = 0;
  let spanOffset = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineText = lines[lineIndex] ?? "";
    const decoded = decodeSpanRange(lineText, docLineStart, spans, spanOffset);
    result.push(decoded.tokens);
    spanOffset = decoded.nextSpanOffset;
    docLineStart += lineText.length + 1;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Bounded closed-block Markdown AST LRU cache & incremental parser
// ---------------------------------------------------------------------------

export const DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS = 2_000;
export const DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES = 16 * 1024 * 1024;

const NODE_OBJECT_OVERHEAD_BYTES = 96;
const POSITION_OVERHEAD_BYTES = 64;
const BLOCK_ENVELOPE_OVERHEAD_BYTES = 128;
const AST_STRING_FIELDS = ["value", "url", "alt", "title", "lang", "meta"] as const;
const MARKDOWN_PARSE_OPTIONS = {
  extensions: [gfmTable()],
  mdastExtensions: [gfmTableFromMarkdown()],
};

export interface CachedMarkdownBlock {
  readonly source: string;
  readonly ast: Readonly<RootContent>;
  readonly estimatedBytes: number;
}

export interface MarkdownAstCacheStats {
  readonly blockCount: number;
  readonly totalBytes: number;
  readonly maxBlocks: number;
  readonly maxBytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

export interface ClosedMarkdownBlockAstCacheOptions {
  readonly maxBlocks?: number;
  readonly maxBytes?: number;
}

export interface IncrementalMarkdownParseState {
  readonly source: string;
  readonly streaming: boolean;
  readonly closedPrefixLength: number;
  readonly closedBlocks: readonly CachedMarkdownBlock[];
  readonly tailSource: string;
  readonly tailNodes: readonly RootContent[];
  readonly reparsedChars: number;
}

export interface IncrementalMarkdownParser {
  readonly cache: ClosedMarkdownBlockAstCache;
  parse(
    text: string,
    streaming: boolean,
    previous?: IncrementalMarkdownParseState,
  ): IncrementalMarkdownParseState;
}

function needsDocumentContext(node: Nodes): boolean {
  if (
    node.type === "html" ||
    node.type === "definition" ||
    node.type === "linkReference" ||
    node.type === "imageReference"
  ) {
    return true;
  }
  if (node.type === "text" && node.value.includes("[")) return true;
  return "children" in node && node.children.some(needsDocumentContext);
}

/** Estimates retained heap bytes for a cached closed block (source + AST) iteratively. */
export function estimateMarkdownBlockBytes(source: string, ast: Nodes): number {
  let bytes = BLOCK_ENVELOPE_OVERHEAD_BYTES + source.length * 2;
  const stack: Nodes[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    bytes += NODE_OBJECT_OVERHEAD_BYTES + (node.position ? POSITION_OVERHEAD_BYTES : 0);
    const record = node as unknown as Record<string, unknown>;
    for (const field of AST_STRING_FIELDS) {
      const value = record[field];
      if (typeof value === "string") {
        bytes += value.length * 2;
      }
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index];
        if (child) stack.push(child);
      }
    }
  }
  return bytes;
}

function freezeAstDeep(root: RootContent): Readonly<RootContent> {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || Object.isFrozen(current)) continue;
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        stack.push(current[index]);
      }
    } else {
      for (const value of Object.values(current as Record<string, unknown>)) {
        stack.push(value);
      }
    }
    Object.freeze(current);
  }
  return root;
}

/**
 * Bounded LRU cache for immutable closed Markdown block ASTs
 * (default cap: 2,000 blocks and 16 MiB estimated heap bytes).
 */
export class ClosedMarkdownBlockAstCache {
  readonly maxBlocks: number;
  readonly maxBytes: number;

  private readonly entries = new Map<string, CachedMarkdownBlock>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: ClosedMarkdownBlockAstCacheOptions = {}) {
    this.maxBlocks = Math.max(
      1,
      Math.floor(options.maxBlocks ?? DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS),
    );
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES));
  }

  get(source: string): CachedMarkdownBlock | undefined {
    const existing = this.entries.get(source);
    if (!existing) return undefined;
    this.entries.delete(source);
    this.entries.set(source, existing);
    this.hits += 1;
    return existing;
  }

  getOrStore(source: string, astFactory: () => RootContent): CachedMarkdownBlock {
    const cached = this.get(source);
    if (cached) return cached;
    this.misses += 1;
    const ast = freezeAstDeep(astFactory());
    const block: CachedMarkdownBlock = Object.freeze({
      source,
      ast,
      estimatedBytes: estimateMarkdownBlockBytes(source, ast),
    });
    this.insert(source, block);
    return block;
  }

  put(source: string, ast: RootContent): CachedMarkdownBlock {
    return this.getOrStore(source, () => ast);
  }

  has(source: string): boolean {
    return this.entries.has(source);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  getStats(): MarkdownAstCacheStats {
    return {
      blockCount: this.entries.size,
      totalBytes: this.totalBytes,
      maxBlocks: this.maxBlocks,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }

  private insert(source: string, block: CachedMarkdownBlock): void {
    if (block.estimatedBytes > this.maxBytes) return;
    const existing = this.entries.get(source);
    if (existing) {
      this.entries.delete(source);
      this.totalBytes -= existing.estimatedBytes;
    }
    while (
      this.entries.size >= this.maxBlocks ||
      (this.entries.size > 0 && this.totalBytes + block.estimatedBytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.estimatedBytes;
      this.evictions += 1;
    }
    this.entries.set(source, block);
    this.totalBytes += block.estimatedBytes;
  }
}

function extractClosedBlocksFromSlice(
  slice: string,
  streaming: boolean,
  cache: ClosedMarkdownBlockAstCache,
): {
  closedLength: number;
  closedBlocks: CachedMarkdownBlock[];
  tailNodes: RootContent[];
  reparsedChars: number;
} {
  if (slice.length === 0) {
    return { closedLength: 0, closedBlocks: [], tailNodes: [], reparsedChars: 0 };
  }
  const parseEnd = streaming ? slice.lastIndexOf("\n") + 1 : slice.length;
  if (parseEnd === 0) {
    return { closedLength: 0, closedBlocks: [], tailNodes: [], reparsedChars: 0 };
  }

  const parsedSlice = parseEnd === slice.length ? slice : slice.slice(0, parseEnd);
  const tree = fromMarkdown(parsedSlice, MARKDOWN_PARSE_OPTIONS);
  const limit = streaming ? tree.children.length - 1 : tree.children.length;
  const closedBlocks: CachedMarkdownBlock[] = [];
  let closedLength = 0;
  let remainingStartIndex = 0;

  for (let index = 0; index < limit; index += 1) {
    const child = tree.children[index];
    const nextChild = tree.children[index + 1];
    if (!child || needsDocumentContext(child)) break;
    const nextOffset = nextChild?.position?.start.offset;
    if (streaming && nextOffset === undefined) break;
    const blockEnd =
      nextOffset !== undefined ? slice.lastIndexOf("\n", nextOffset - 1) + 1 : slice.length;
    if (blockEnd <= closedLength) continue;
    closedBlocks.push(cache.put(slice.slice(closedLength, blockEnd), child));
    closedLength = blockEnd;
    remainingStartIndex = index + 1;
  }

  let tailNodes: RootContent[];
  if (!streaming) {
    tailNodes = tree.children.slice(remainingStartIndex);
  } else if (closedLength === 0 && parseEnd === slice.length) {
    tailNodes = tree.children;
  } else {
    const tailSource = slice.slice(closedLength);
    tailNodes =
      tailSource.length > 0 ? fromMarkdown(tailSource, MARKDOWN_PARSE_OPTIONS).children : [];
  }

  return { closedLength, closedBlocks, tailNodes, reparsedChars: parsedSlice.length };
}

/**
 * Incremental streaming Markdown parser backed by a bounded closed-block AST LRU;
 * only reparses the unclosed tail as streaming tokens arrive.
 */
export function createIncrementalMarkdownParser(
  cache: ClosedMarkdownBlockAstCache = new ClosedMarkdownBlockAstCache(),
): IncrementalMarkdownParser {
  return {
    cache,
    parse(text, streaming, previous) {
      if (previous && previous.source === text && previous.streaming === streaming) {
        return { ...previous, reparsedChars: 0 };
      }

      const reusable =
        previous !== undefined &&
        previous.closedPrefixLength > 0 &&
        text.length >= previous.closedPrefixLength &&
        text.startsWith(previous.source.slice(0, previous.closedPrefixLength));
      const baseClosedPrefixLength = reusable ? previous.closedPrefixLength : 0;
      const baseClosedBlocks = reusable ? previous.closedBlocks : [];
      const extracted = extractClosedBlocksFromSlice(
        text.slice(baseClosedPrefixLength),
        streaming,
        cache,
      );
      const closedPrefixLength = baseClosedPrefixLength + extracted.closedLength;
      const closedBlocks =
        extracted.closedBlocks.length === 0
          ? baseClosedBlocks
          : Object.freeze([...baseClosedBlocks, ...extracted.closedBlocks]);

      return Object.freeze({
        source: text,
        streaming,
        closedPrefixLength,
        closedBlocks,
        tailSource: text.slice(closedPrefixLength),
        tailNodes: Object.freeze(extracted.tailNodes),
        reparsedChars: extracted.reparsedChars,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// StreamWorkerPipeline
// ---------------------------------------------------------------------------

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
  | { readonly kind: "timeline_page"; readonly message: FetchAgentTimelineResponseMessage }
  | { readonly kind: "ignored" }
  | { readonly kind: "malformed"; readonly reason: string };

export interface StreamWorkerPipelineOptions {
  readonly markdownCache?: ClosedMarkdownBlockAstCacheOptions;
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

function parseTimestamp(value: unknown, fallback: Date): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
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
  return {
    agentId: payload.agentId,
    reducerEvent: {
      event: payload.event,
      seq: typeof payload.seq === "number" ? payload.seq : undefined,
      epoch: typeof payload.epoch === "string" ? payload.epoch : undefined,
      timestamp: parseTimestamp(payload.timestamp, now),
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

/**
 * Pure, DOM-free core of `StreamWorkerPipeline`:
 * - Unpacks `0x38`/`0x39` binary frames and JSON stream envelopes
 * - Batches and reduces per-agent timeline deltas via `processAgentStreamEvents`
 * - Triggers immediate flushes on turn-liveness boundaries
 * - Incrementally parses closed Markdown block ASTs inside a bounded LRU cache
 * - Decodes compact native highlight span triples (`[startUtf16, lenUtf16, roleId]`)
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
      state = {
        tail: [],
        head: [],
        cursor: undefined,
        hasAuthoritativeBaseline: true,
        isDetached: false,
        pendingEvents: [],
        markdownByItemId: new Map(),
      };
      agents.set(agentId, state);
    }
    return state;
  }

  function getStats(): StreamWorkerPipelineStats {
    let pendingEventCount = 0;
    for (const agentId of dirtyAgentIds) {
      pendingEventCount += agents.get(agentId)?.pendingEvents.length ?? 0;
    }
    return Object.freeze({
      astCache: markdownCache.getStats(),
      framesUnpacked,
      binaryFramesUnpacked,
      jsonFramesUnpacked,
      droppedMalformedFrames,
      batchesFlushed,
      turnBoundaryFlushes,
      pendingEventCount,
    });
  }

  function enqueueEvent(agentId: string, event: AgentStreamReducerEvent) {
    const state = getOrCreateAgent(agentId);
    state.pendingEvents.push(event);
    dirtyAgentIds.add(agentId);
    const turnLiveness = deriveAgentStreamTurnLiveness([event]);
    return { flushImmediately: turnLiveness.length > 0, turnLiveness };
  }

  function ingestAgentStreamMessage(
    message: AgentStreamMessage,
    now: Date,
    format: "binary" | "json",
  ): UnpackedWireFrame {
    const converted = toReducerEventFromStreamMessage(message, now);
    if (!converted) {
      droppedMalformedFrames += 1;
      return {
        kind: "malformed",
        reason: `Invalid ${format === "binary" ? "binary" : "JSON"} agent_stream payload`,
      };
    }
    if (format === "json") {
      framesUnpacked += 1;
      jsonFramesUnpacked += 1;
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
      if (previous && previous.source === item.text && previous.streaming === streaming) continue;
      const next = markdownParser.parse(item.text, streaming, previous);
      state.markdownByItemId.set(item.id, next);
      splits[item.id] = summarizeMarkdownSplit(item.id, next);
    }

    if (result.changedTail || turnClosed) {
      for (const [itemId, previous] of state.markdownByItemId) {
        if (headAssistantIds.has(itemId) || !previous.streaming) continue;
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
    if (turnLiveness.length > 0) turnBoundaryFlushes += 1;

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
      if (decoded.opcode === BinaryStreamOpcode.AgentStream) {
        return ingestAgentStreamMessage(
          decoded.message as unknown as AgentStreamMessage,
          now,
          "binary",
        );
      }
      return {
        kind: "timeline_page",
        message: decoded.message as unknown as FetchAgentTimelineResponseMessage,
      };
    } catch (error) {
      droppedMalformedFrames += 1;
      return { kind: "malformed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  function unpackJsonFrame(text: string, now: Date): UnpackedWireFrame {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      droppedMalformedFrames += 1;
      return { kind: "malformed", reason: error instanceof Error ? error.message : String(error) };
    }
    if (!isRecord(parsed)) return { kind: "ignored" };
    const candidate =
      parsed.type === "session" && isRecord(parsed.message) ? parsed.message : parsed;
    if (!isRecord(candidate) || typeof candidate.type !== "string") return { kind: "ignored" };

    if (candidate.type === "agent_stream") {
      return ingestAgentStreamMessage(candidate as unknown as AgentStreamMessage, now, "json");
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
      return frame instanceof Uint8Array
        ? unpackBinaryFrame(frame, now)
        : unpackJsonFrame(frame, now);
    },

    enqueueEvent,
    flushAgent,

    drainFrame() {
      const patches: StreamWorkerAgentPatch[] = [];
      for (const agentId of Array.from(dirtyAgentIds)) {
        const patch = flushAgent(agentId);
        if (patch) patches.push(patch);
      }
      return Object.freeze({ patches: Object.freeze(patches), stats: getStats() });
    },

    parseMarkdownIncremental(agentId, itemId, text, streaming) {
      const state = getOrCreateAgent(agentId);
      const next = markdownParser.parse(text, streaming, state.markdownByItemId.get(itemId));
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
