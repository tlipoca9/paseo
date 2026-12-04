import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import type { Nodes, Root, RootContent } from "mdast";

function needsDocumentContext(node: Nodes): boolean {
  if (node.type === "html" || node.type === "definition") return true;
  if (node.type === "linkReference" || node.type === "imageReference") return true;
  if (node.type === "text" && node.value.includes("[")) return true;
  return "children" in node && node.children.some(needsDocumentContext);
}

export const DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS = 2_000;
export const DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES = 16 * 1024 * 1024;

const NODE_OBJECT_OVERHEAD_BYTES = 96;
const POSITION_OVERHEAD_BYTES = 64;
const BLOCK_ENVELOPE_OVERHEAD_BYTES = 128;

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

const MARKDOWN_PARSE_OPTIONS = {
  extensions: [gfmTable()],
  mdastExtensions: [gfmTableFromMarkdown()],
};

function parseMarkdownTree(source: string): Root {
  return fromMarkdown(source, MARKDOWN_PARSE_OPTIONS);
}

/**
 * Estimates retained heap bytes for a cached closed block (source string + AST tree).
 * Kept iterative so deeply nested Markdown cannot overflow the call stack.
 */
export function estimateMarkdownBlockBytes(source: string, ast: Nodes): number {
  let bytes = BLOCK_ENVELOPE_OVERHEAD_BYTES + source.length * 2;
  const stack: Nodes[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    bytes += NODE_OBJECT_OVERHEAD_BYTES;
    if (node.position) {
      bytes += POSITION_OVERHEAD_BYTES;
    }
    if ("value" in node && typeof node.value === "string") {
      bytes += node.value.length * 2;
    }
    if ("url" in node && typeof node.url === "string") {
      bytes += node.url.length * 2;
    }
    if ("alt" in node && typeof node.alt === "string") {
      bytes += node.alt.length * 2;
    }
    if ("title" in node && typeof node.title === "string") {
      bytes += node.title.length * 2;
    }
    if ("lang" in node && typeof node.lang === "string") {
      bytes += node.lang.length * 2;
    }
    if ("meta" in node && typeof node.meta === "string") {
      bytes += node.meta.length * 2;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index];
        if (child) {
          stack.push(child);
        }
      }
    }
  }
  return bytes;
}

function freezeAstDeep(root: RootContent): Readonly<RootContent> {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || Object.isFrozen(current)) {
      continue;
    }
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        stack.push(current[index]);
      }
      Object.freeze(current);
      continue;
    }
    const values = Object.values(current as Record<string, unknown>);
    for (let index = 0; index < values.length; index += 1) {
      stack.push(values[index]);
    }
    Object.freeze(current);
  }
  return root;
}

/**
 * Global bounded LRU cache for immutable closed Markdown block ASTs.
 * Bounded by both block count (default 2,000) and estimated heap bytes (default 16 MiB).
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
    if (!existing) {
      return undefined;
    }
    this.entries.delete(source);
    this.entries.set(source, existing);
    this.hits += 1;
    return existing;
  }

  getOrStore(source: string, astFactory: () => RootContent): CachedMarkdownBlock {
    const cached = this.get(source);
    if (cached) {
      return cached;
    }
    this.misses += 1;
    const ast = freezeAstDeep(astFactory());
    const estimatedBytes = estimateMarkdownBlockBytes(source, ast);
    const block: CachedMarkdownBlock = Object.freeze({
      source,
      ast,
      estimatedBytes,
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
    // A single block larger than the entire byte budget stays immutable for the caller
    // without wiping all other cached blocks or violating the byte cap invariant.
    if (block.estimatedBytes > this.maxBytes) {
      return;
    }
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
      if (oldest) {
        this.totalBytes -= oldest.estimatedBytes;
      }
      this.evictions += 1;
    }
    this.entries.set(source, block);
    this.totalBytes += block.estimatedBytes;
  }
}

export interface IncrementalMarkdownParser {
  readonly cache: ClosedMarkdownBlockAstCache;
  parse(
    text: string,
    streaming: boolean,
    previous?: IncrementalMarkdownParseState,
  ): IncrementalMarkdownParseState;
}

function canReusePreviousPrefix(
  text: string,
  previous: IncrementalMarkdownParseState | undefined,
): previous is IncrementalMarkdownParseState {
  if (!previous || previous.closedPrefixLength === 0) {
    return false;
  }
  if (text.length < previous.closedPrefixLength) {
    return false;
  }
  return text.startsWith(previous.source.slice(0, previous.closedPrefixLength));
}

function extractStreamingClosedBlocks(
  slice: string,
  cache: ClosedMarkdownBlockAstCache,
): {
  closedLength: number;
  closedBlocks: CachedMarkdownBlock[];
  tailNodes: RootContent[];
  reparsedChars: number;
} {
  const completeLineEnd = slice.lastIndexOf("\n") + 1;
  if (completeLineEnd === 0) {
    return { closedLength: 0, closedBlocks: [], tailNodes: [], reparsedChars: 0 };
  }
  const completeLines = slice.slice(0, completeLineEnd);
  const tree = parseMarkdownTree(completeLines);
  const closedBlocks: CachedMarkdownBlock[] = [];
  let closedLength = 0;

  for (let index = 0; index < tree.children.length - 1; index += 1) {
    const child = tree.children[index];
    const nextChild = tree.children[index + 1];
    if (!child || !nextChild || needsDocumentContext(child)) {
      break;
    }
    const nextStart = nextChild.position?.start.offset;
    if (nextStart === undefined) {
      break;
    }
    const blockEnd = slice.lastIndexOf("\n", nextStart - 1) + 1;
    if (blockEnd <= closedLength) {
      continue;
    }
    const blockSource = slice.slice(closedLength, blockEnd);
    closedBlocks.push(cache.put(blockSource, child));
    closedLength = blockEnd;
  }

  const tailSource = slice.slice(closedLength);
  let tailNodes: RootContent[] = [];
  if (closedLength === 0 && completeLineEnd === slice.length) {
    tailNodes = tree.children;
  } else if (tailSource.length > 0) {
    tailNodes = parseMarkdownTree(tailSource).children;
  }

  return {
    closedLength,
    closedBlocks,
    tailNodes,
    reparsedChars: completeLines.length,
  };
}

function extractFinalClosedBlocks(
  slice: string,
  cache: ClosedMarkdownBlockAstCache,
): {
  closedLength: number;
  closedBlocks: CachedMarkdownBlock[];
  tailNodes: RootContent[];
  reparsedChars: number;
} {
  const tree = parseMarkdownTree(slice);
  const closedBlocks: CachedMarkdownBlock[] = [];
  let closedLength = 0;
  let remainingStartIndex = 0;

  for (let index = 0; index < tree.children.length; index += 1) {
    const child = tree.children[index];
    if (!child || needsDocumentContext(child)) {
      break;
    }
    const nextChild = tree.children[index + 1];
    const nextOffset = nextChild?.position?.start.offset;
    const blockEnd =
      nextOffset !== undefined ? slice.lastIndexOf("\n", nextOffset - 1) + 1 : slice.length;
    if (blockEnd <= closedLength) {
      continue;
    }
    const blockSource = slice.slice(closedLength, blockEnd);
    closedBlocks.push(cache.put(blockSource, child));
    closedLength = blockEnd;
    remainingStartIndex = index + 1;
  }

  return {
    closedLength,
    closedBlocks,
    tailNodes: tree.children.slice(remainingStartIndex),
    reparsedChars: slice.length,
  };
}

function extractClosedBlocksFromSlice(input: {
  slice: string;
  streaming: boolean;
  cache: ClosedMarkdownBlockAstCache;
}) {
  if (input.slice.length === 0) {
    return { closedLength: 0, closedBlocks: [], tailNodes: [], reparsedChars: 0 };
  }
  return input.streaming
    ? extractStreamingClosedBlocks(input.slice, input.cache)
    : extractFinalClosedBlocks(input.slice, input.cache);
}

/**
 * Incremental streaming Markdown parser that caches closed block ASTs in a bounded LRU
 * and only reparses the unclosed tail as tokens arrive.
 */
export function createIncrementalMarkdownParser(
  cache: ClosedMarkdownBlockAstCache = new ClosedMarkdownBlockAstCache(),
): IncrementalMarkdownParser {
  return {
    cache,
    parse(text, streaming, previous) {
      if (previous && previous.source === text && previous.streaming === streaming) {
        return {
          ...previous,
          reparsedChars: 0,
        };
      }

      const reusable = canReusePreviousPrefix(text, previous);
      const baseClosedPrefixLength = reusable ? previous.closedPrefixLength : 0;
      const baseClosedBlocks = reusable ? previous.closedBlocks : [];
      const tailSlice = text.slice(baseClosedPrefixLength);

      const extracted = extractClosedBlocksFromSlice({
        slice: tailSlice,
        streaming,
        cache,
      });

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
