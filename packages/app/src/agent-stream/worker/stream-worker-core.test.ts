import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BinaryStreamMuxOpcode,
  encodeBinaryStreamFrame,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { splitStreamingMarkdown } from "@/components/markdown/streaming";
import { decodeNativeHighlightSpans } from "./highlight-decoder";
import {
  ClosedMarkdownBlockAstCache,
  createIncrementalMarkdownParser,
  DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS,
  DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES,
} from "./markdown-block-cache";
import {
  createStreamFrameScheduler,
  STREAM_HIDDEN_FALLBACK_FLUSH_MS,
} from "./stream-frame-scheduler";
import { createStreamWorkerPipeline } from "./stream-worker-core";

describe("ClosedMarkdownBlockAstCache", () => {
  it("uses 2,000 blocks and 16 MiB as default bounds", () => {
    const cache = new ClosedMarkdownBlockAstCache();
    expect(cache.maxBlocks).toBe(DEFAULT_MARKDOWN_AST_LRU_MAX_BLOCKS);
    expect(cache.maxBytes).toBe(DEFAULT_MARKDOWN_AST_LRU_MAX_BYTES);
    expect(cache.maxBlocks).toBe(2_000);
    expect(cache.maxBytes).toBe(16 * 1024 * 1024);
  });

  it("evicts least-recently-used blocks when block count cap is exceeded", () => {
    const cache = new ClosedMarkdownBlockAstCache({ maxBlocks: 3, maxBytes: 1024 * 1024 });
    const parser = createIncrementalMarkdownParser(cache);

    const s1 = parser.parse("Block one.\n\nBlock two.\n\nBlock three.\n\nTail\n", true);
    expect(s1.closedBlocks).toHaveLength(3);
    expect(cache.getStats().blockCount).toBe(3);

    // Promote "Block one.\n\n" to most-recently-used.
    const reused = cache.get("Block one.\n\n");
    expect(reused).toBe(s1.closedBlocks[0]);

    // Adding a 4th distinct closed block must evict "Block two.\n\n" (LRU), not "Block one.\n\n".
    parser.parse("Block one.\n\nBlock two.\n\nBlock three.\n\nBlock four.\n\nTail\n", true, s1);
    expect(cache.getStats().blockCount).toBe(3);
    expect(cache.getStats().evictions).toBe(1);
    expect(cache.has("Block one.\n\n")).toBe(true);
    expect(cache.has("Block two.\n\n")).toBe(false);
    expect(cache.has("Block three.\n\n")).toBe(true);
    expect(cache.has("Block four.\n\n")).toBe(true);
  });

  it("enforces the byte budget cap without letting totalBytes exceed maxBytes", () => {
    const maxBytes = 2_000;
    const cache = new ClosedMarkdownBlockAstCache({ maxBlocks: 100, maxBytes });
    const parser = createIncrementalMarkdownParser(cache);

    let text = "";
    let state = undefined;
    for (let i = 0; i < 20; i += 1) {
      text += `Paragraph ${i} ${"x".repeat(120)}.\n\n`;
      state = parser.parse(`${text}pending\n`, true, state);
      const stats = cache.getStats();
      expect(stats.totalBytes).toBeLessThanOrEqual(maxBytes);
    }
    expect(cache.getStats().evictions).toBeGreaterThan(0);
    expect(cache.getStats().blockCount).toBeGreaterThan(0);
  });

  it("enforces 2,000-block LRU cap at scale without exceeding limits", () => {
    const cache = new ClosedMarkdownBlockAstCache();
    const parser = createIncrementalMarkdownParser(cache);

    for (let i = 0; i < 2_150; i += 1) {
      parser.parse(`Unique closed paragraph #${i}.\n\nNext\n`, true);
    }
    const stats = cache.getStats();
    expect(stats.blockCount).toBeLessThanOrEqual(2_000);
    expect(stats.totalBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(stats.evictions).toBeGreaterThanOrEqual(150);
  });
});

describe("IncrementalMarkdownParser", () => {
  it("reuses exact frozen closed-block AST references and only reparses the unclosed tail", () => {
    const cache = new ClosedMarkdownBlockAstCache();
    const parser = createIncrementalMarkdownParser(cache);

    const step1 = parser.parse("First paragraph.\n\nSecond paragraph.\n\nWorking", true);
    expect(step1.closedBlocks).toHaveLength(1);
    expect(step1.closedBlocks[0]?.source).toBe("First paragraph.\n\n");
    expect(Object.isFrozen(step1.closedBlocks[0]?.ast)).toBe(true);

    const step2 = parser.parse(
      "First paragraph.\n\nSecond paragraph.\n\nWorking on line 3\n",
      true,
      step1,
    );
    expect(step2.closedBlocks).toHaveLength(2);
    // Exact object identity preserved for previously closed block.
    expect(step2.closedBlocks[0]).toBe(step1.closedBlocks[0]);
    expect(step2.closedBlocks[1]?.source).toBe("Second paragraph.\n\n");
    // Only the unclosed suffix after step1.closedPrefixLength was reparsed.
    expect(step2.reparsedChars).toBeLessThan(step2.source.length);

    const step3 = parser.parse(
      "First paragraph.\n\nSecond paragraph.\n\nWorking on line 3\nStill typing...",
      true,
      step2,
    );
    expect(step3.closedBlocks[0]).toBe(step1.closedBlocks[0]);
    expect(step3.closedBlocks[1]).toBe(step2.closedBlocks[1]);
    expect(step3.reparsedChars).toBe("Working on line 3\n".length);
  });

  it.each([
    {
      name: "shortcut link reference stays in tail",
      block: "[label]",
    },
    {
      name: "link reference definition stays in tail",
      block: "[label]: /target",
    },
    {
      name: "inline HTML block stays in tail",
      block: "<div>body</div>",
    },
    {
      name: "multiline HTML block stays in tail",
      block: "<div>\nbody\n\nmore\n</div>",
    },
  ])("falls back to shared unclosed tail for document-context constructs: $name", ({ block }) => {
    const parser = createIncrementalMarkdownParser();
    const source = `Intro.\n\n${block}\n\nNext paragraph.\n\nEnd.\n`;
    const state = parser.parse(source, true);
    expect(state.source.slice(0, state.closedPrefixLength)).toBe("Intro.\n\n");
    expect(state.tailSource).toBe(`${block}\n\nNext paragraph.\n\nEnd.\n`);
    expect(state.closedBlocks).toHaveLength(1);
  });

  it.each([
    "```ts\nconst value = 1;\n```\n",
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n",
    "- item 1\n\n- item 2\n",
    "> quote 1\n> quote 2\n",
    "Heading\n---\n",
  ])(
    "keeps unfinished multiline construct unclosed until a subsequent block starts: %s",
    (block) => {
      const parser = createIncrementalMarkdownParser();
      const prefix = "Intro.\n\n";
      const full = prefix + block;
      let prevState = undefined;
      let prevOffset = 0;

      for (let end = 0; end <= full.length; end += 1) {
        const slice = full.slice(0, end);
        const nextState = parser.parse(slice, true, prevState);
        expect(nextState.closedPrefixLength).toBeGreaterThanOrEqual(prevOffset);
        expect(nextState.closedPrefixLength).toBeLessThanOrEqual(prefix.length);
        expect(nextState.source.slice(0, nextState.closedPrefixLength) + nextState.tailSource).toBe(
          slice,
        );
        if (prevState) {
          for (let i = 0; i < prevState.closedBlocks.length; i += 1) {
            expect(nextState.closedBlocks[i]).toBe(prevState.closedBlocks[i]);
          }
        }
        prevOffset = nextState.closedPrefixLength;
        prevState = nextState;
      }
    },
  );

  it("matches splitStreamingMarkdown boundary monotonically across the full streaming fixture", () => {
    const fixture = readFileSync(
      new URL("../../components/markdown/streaming.fixture.md", import.meta.url),
      "utf8",
    );
    const parser = createIncrementalMarkdownParser();
    let prevState = undefined;

    for (let end = 0; end <= fixture.length; end += 7) {
      const slice = fixture.slice(0, end);
      const next = parser.parse(slice, true, prevState);
      const reference = splitStreamingMarkdown(slice, true);
      expect(next.closedPrefixLength).toBe(reference.head.length);
      expect(next.tailSource).toBe(reference.tail);
      if (prevState) {
        for (let i = 0; i < prevState.closedBlocks.length; i += 1) {
          expect(next.closedBlocks[i]).toBe(prevState.closedBlocks[i]);
        }
      }
      prevState = next;
    }

    const finalState = parser.parse(fixture, false, prevState);
    expect(finalState.source.slice(0, finalState.closedPrefixLength) + finalState.tailSource).toBe(
      fixture,
    );
    expect(finalState.closedBlocks.length).toBeGreaterThan(0);
  });
});

describe("decodeNativeHighlightSpans", () => {
  it("decodes line-indexed compact [startUtf16, lenUtf16, roleId] triples and preserves gaps", () => {
    const code = "const answer = 42;\n// comment";
    const spans = new Uint32Array([
      0,
      5,
      1, // "const" -> keyword
      15,
      2,
      4, // "42" -> number
      0,
      10,
      2, // "// comment" -> comment
    ]);
    const lineSpanOffsets = new Uint32Array([0, 2, 3]);
    const lines = decodeNativeHighlightSpans({ code, spans, lineSpanOffsets });
    expect(lines).toEqual([
      [
        { text: "const", style: "keyword" },
        { text: " answer = ", style: null },
        { text: "42", style: "number" },
        { text: ";", style: null },
      ],
      [{ text: "// comment", style: "comment" }],
    ]);
  });

  it("decodes whole-document offsets across multiple lines and handles unknown role IDs safely", () => {
    const code = "let x = 'hi';\nreturn x;";
    const spans = new Uint32Array([
      0,
      3,
      1, // "let" -> keyword
      8,
      4,
      3, // "'hi'" -> string
      14,
      6,
      999, // "return" -> unknown role -> null
    ]);
    const lines = decodeNativeHighlightSpans({ code, spans });
    expect(lines[0]?.map((token) => token.text).join("")).toBe("let x = 'hi';");
    expect(lines[1]?.map((token) => token.text).join("")).toBe("return x;");
    expect(lines[0]?.[0]).toEqual({ text: "let", style: "keyword" });
    expect(lines[1]?.[0]?.style).toBeNull();
  });
});

describe("StreamWorkerPipeline", () => {
  it("unpacks 0x38 binary and JSON frames, batches deltas per frame, and flushes immediately on turn boundaries", () => {
    const pipeline = createStreamWorkerPipeline();
    const now = new Date("2026-12-01T12:00:00.000Z");

    const turnStartFrame = encodeBinaryStreamFrame({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      channelId: 1,
      seq: 1,
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: now.toISOString(),
          event: { type: "turn_started", provider: "claude", turnId: "turn-1" },
        },
      },
    });
    const unpackedStart = pipeline.ingestWireFrame(turnStartFrame, now);
    expect(unpackedStart.kind).toBe("agent_stream");
    if (unpackedStart.kind === "agent_stream") {
      expect(unpackedStart.flushImmediately).toBe(true);
      expect(unpackedStart.turnLiveness).toEqual([
        { type: "stream_open", turn: { turnId: "turn-1", startedAt: now } },
      ]);
    }
    const startPatch = pipeline.flushAgent("agent-1");
    expect(startPatch?.turnLiveness).toHaveLength(1);

    // Enqueue 3 normal streaming deltas via mixed binary 0x38 and JSON envelopes.
    const chunks = ["Paragraph one.\n\n", "Paragraph two.\n\n", "Streaming tail"];
    for (let i = 0; i < chunks.length; i += 1) {
      const seq = i + 1;
      if (i % 2 === 0) {
        const binary = encodeBinaryStreamFrame({
          opcode: BinaryStreamMuxOpcode.AgentStream,
          channelId: 1,
          seq,
          message: {
            type: "agent_stream",
            payload: {
              agentId: "agent-1",
              seq,
              epoch: "ep-1",
              timestamp: now.toISOString(),
              event: {
                type: "timeline",
                provider: "claude",
                item: { type: "assistant_message", text: chunks[i]! },
              },
            },
          },
        });
        const res = pipeline.ingestWireFrame(binary, now);
        expect(res.kind).toBe("agent_stream");
        if (res.kind === "agent_stream") {
          expect(res.flushImmediately).toBe(false);
        }
      } else {
        const json = JSON.stringify({
          type: "agent_stream",
          payload: {
            agentId: "agent-1",
            seq,
            epoch: "ep-1",
            timestamp: now.toISOString(),
            event: {
              type: "timeline",
              item: { type: "assistant_message", text: chunks[i]! },
            },
          },
        });
        const res = pipeline.ingestWireFrame(json, now);
        expect(res.kind).toBe("agent_stream");
      }
    }

    expect(pipeline.hasPendingWork()).toBe(true);
    const frameBatch = pipeline.drainFrame();
    expect(frameBatch.patches).toHaveLength(1);
    const deltaPatch = frameBatch.patches[0]!;
    expect(deltaPatch.events).toHaveLength(3);
    expect(deltaPatch.result.head).toHaveLength(1);
    const liveItem = deltaPatch.result.head[0]!;
    expect(liveItem.kind).toBe("assistant_message");
    if (liveItem.kind === "assistant_message") {
      expect(liveItem.text).toBe("Paragraph one.\n\nParagraph two.\n\nStreaming tail");
      const split = deltaPatch.markdownSplits[liveItem.id];
      expect(split).toBeDefined();
      expect(split?.closedBlockCount).toBe(1);
      expect(split?.closedPrefixLength).toBe("Paragraph one.\n\n".length);
    }

    // Turn completion triggers immediate flush & finalizes streaming markdown.
    const turnCompleteJson = JSON.stringify({
      type: "agent_stream",
      payload: {
        agentId: "agent-1",
        timestamp: now.toISOString(),
        event: { type: "turn_completed", turnId: "turn-1" },
      },
    });
    const unpackedEnd = pipeline.ingestWireFrame(turnCompleteJson, now);
    expect(unpackedEnd.kind).toBe("agent_stream");
    if (unpackedEnd.kind === "agent_stream") {
      expect(unpackedEnd.flushImmediately).toBe(true);
    }
    const endPatch = pipeline.flushAgent("agent-1");
    expect(endPatch?.turnLiveness).toEqual([{ type: "stream_close", turnId: "turn-1" }]);
    expect(endPatch?.result.head).toHaveLength(0);
    expect(endPatch?.result.tail).toHaveLength(1);
    const finalizedState = pipeline.getMarkdownState("agent-1", liveItem.id);
    expect(finalizedState?.streaming).toBe(false);
    expect(finalizedState?.closedBlocks.length).toBeGreaterThanOrEqual(3);

    // Malformed frames are dropped cleanly without throwing.
    const badBinary = pipeline.ingestWireFrame(new Uint8Array([0x38, 0x01, 0x00]));
    expect(badBinary.kind).toBe("malformed");
    const badJson = pipeline.ingestWireFrame("{not-json");
    expect(badJson.kind).toBe("malformed");
    expect(pipeline.getStats().droppedMalformedFrames).toBe(2);
  });
});

describe("StreamFrameScheduler", () => {
  it("uses requestAnimationFrame when visible and falls back to 250ms timer when backgrounded", () => {
    let backgrounded = false;
    let nextFrameId = 1;
    let nextTimerId = 1;
    const frames = new Map<number, () => void>();
    const timers = new Map<number, { cb: () => void; delayMs: number }>();

    const scheduler = createStreamFrameScheduler({
      isBackgrounded: () => backgrounded,
      requestAnimationFrame: (cb) => {
        const id = nextFrameId++;
        frames.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        frames.delete(id);
      },
      setTimeout: (cb, delayMs) => {
        const id = nextTimerId++;
        timers.set(id, { cb, delayMs });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        timers.delete(id as unknown as number);
      },
    });

    let calls = 0;
    scheduler.schedule(() => {
      calls += 1;
    });
    expect(frames.size).toBe(1);
    expect(timers.size).toBe(1);
    expect(timers.get(1)?.delayMs).toBe(STREAM_HIDDEN_FALLBACK_FLUSH_MS);

    // Visible rAF fires first and cancels the 250ms fallback timer.
    frames.get(1)?.();
    expect(calls).toBe(1);
    expect(timers.size).toBe(0);

    // Hidden/dormant skips rAF entirely and relies solely on the 250ms timer.
    backgrounded = true;
    scheduler.schedule(() => {
      calls += 1;
    });
    expect(frames.size).toBe(0);
    expect(timers.size).toBe(1);
    expect(timers.get(2)?.delayMs).toBe(250);
    timers.get(2)?.cb();
    expect(calls).toBe(2);
    expect(scheduler.getPendingCount()).toBe(0);
  });
});
