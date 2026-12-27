import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import { projectionItemIdentity } from "../timeline-projection.js";
import { TimelineBlobCorruptionError, hashBlobPayload } from "./internal/blob-store.js";
import {
  UnsupportedLegacyTimelineRowError,
  decodeStoredRow,
  encodeV3Row,
  extractRowSummary,
  isV3RowSkeletonJson,
  projectRowToSkeleton,
  shouldHydrateStoredRow,
  type StoredRowRecord,
} from "./internal/timeline-v3-codec.js";

const TS = "2026-12-01T12:00:00.000Z";

function makeProjectedRow(
  item: AgentTimelineItem,
  overrides: Partial<ProjectedTimelineRow> = {},
): ProjectedTimelineRow {
  const seqStart = overrides.seqStart ?? 1;
  const seqEnd = overrides.seqEnd ?? seqStart;
  return {
    seq: seqEnd,
    seqStart,
    seqEnd,
    timestamp: TS,
    item,
    sourceSeqRanges: overrides.sourceSeqRanges ?? [{ startSeq: seqStart, endSeq: seqEnd }],
    collapsed: overrides.collapsed ?? [],
    ...overrides,
  };
}

function toStoredRecord(
  row: ProjectedTimelineRow,
  options: { externalize?: boolean; hasTextChunks?: boolean; omitPayload?: boolean } = {},
): { record: StoredRowRecord; blobs: Map<string, Uint8Array> } {
  const encoded = encodeV3Row(row, {
    hasTextChunks: options.hasTextChunks,
    omitPayload: options.omitPayload,
  });
  const blobs = new Map<string, Uint8Array>();
  let payloadBlobHash: string | null = null;
  let inlinePayload: string | null = null;
  if (encoded.payloadJson !== null) {
    if (options.externalize) {
      const bytes = Buffer.from(encoded.payloadJson, "utf8");
      payloadBlobHash = hashBlobPayload(bytes);
      blobs.set(payloadBlobHash, bytes);
    } else {
      inlinePayload = encoded.payloadJson;
    }
  }
  const record: StoredRowRecord = {
    seq_start: row.seqStart,
    seq_end: row.seqEnd,
    identity: projectionItemIdentity(row.item),
    turn_id: row.turnId ?? null,
    item_type: row.item.type,
    client_message_id: row.item.type === "user_message" ? (row.item.clientMessageId ?? null) : null,
    row: encoded.skeletonJson,
    timestamp: encoded.timestamp,
    summary: encoded.summary,
    payload_raw_bytes: encoded.payloadBytes,
    payload_blob_hash: payloadBlobHash,
    inline_payload: inlinePayload,
  };
  return { record, blobs };
}

describe("timeline v3 row codec", () => {
  const roundTripCases: Array<{ name: string; row: ProjectedTimelineRow; externalize: boolean }> = [
    {
      name: "large externalized shell tool_call",
      externalize: true,
      row: makeProjectedRow(
        {
          type: "tool_call",
          callId: "toolu_01ABC123",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "git diff packages/server",
            cwd: "/workspace/paseo",
            output: "diff --git a/file.ts b/file.ts\n".repeat(300),
            exitCode: 0,
          },
          metadata: { durationMs: 42 },
        },
        {
          seqStart: 10,
          seqEnd: 15,
          provider: "claude",
          turnId: "turn-1",
          sourceSeqRanges: [
            { startSeq: 10, endSeq: 10 },
            { startSeq: 15, endSeq: 15 },
          ],
          collapsed: ["tool_lifecycle"],
          turnMetrics: [{ label: "Tokens", value: "1234" }],
        },
      ),
    },
    {
      name: "failed tool_call with structured error and extra keys",
      externalize: true,
      row: makeProjectedRow({
        type: "tool_call",
        callId: "toolu_fail",
        name: "edit",
        status: "failed",
        error: { message: "patch rejected", code: 2 },
        detail: {
          type: "edit",
          filePath: "/repo/src/index.ts",
          unifiedDiff: "+const x = 1;\n".repeat(400),
        },
        customExtra: "kept",
      }),
    },
    {
      name: "user_message with uploaded image attachments",
      externalize: false,
      row: makeProjectedRow(
        {
          type: "user_message",
          text: "Inspect this screenshot",
          messageId: "msg-img-1",
          clientMessageId: "client-img-1",
          images: [
            {
              id: "upload_abc",
              fileName: "board.png",
              mimeType: "image/png",
              size: 42_000,
              path: "/tmp/uploads/upload_abc/board.png",
            },
          ],
        },
        {
          provider: "antigravity",
          turnId: "acp:client-img-1",
          providerMessageId: "client-img-1",
        },
      ),
    },
    {
      name: "large user_message with providerPromptText and NUL/surrogates",
      externalize: true,
      row: makeProjectedRow(
        {
          type: "user_message",
          text: `prompt\0with\ud83d\ude00and lone \ud83d ${"x".repeat(4000)}`,
          messageId: "msg-1",
          clientMessageId: "client-1",
        },
        {
          provider: "codex",
          turnId: "t-user",
          providerMessageId: "prov-1",
          providerPromptText: `<handoff>\0${"summary ".repeat(500)}</handoff>`,
          rejected: true,
        },
      ),
    },
    {
      name: "externalized assistant_message with messageId",
      externalize: true,
      row: makeProjectedRow(
        {
          type: "assistant_message",
          text: `before\0after \ud83d\ude00 ${"markdown ".repeat(400)}`,
          messageId: "asst-9",
        },
        { seqStart: 20, seqEnd: 25, collapsed: ["assistant_merge"] },
      ),
    },
    {
      name: "externalized reasoning row",
      externalize: true,
      row: makeProjectedRow(
        {
          type: "reasoning",
          text: `thinking\0step ${"reasoning ".repeat(350)}`,
        },
        { seqStart: 30, seqEnd: 32, collapsed: ["reasoning_merge"] },
      ),
    },
    {
      name: "plugin row with large JSON data",
      externalize: true,
      row: makeProjectedRow({
        type: "plugin",
        id: "plug-1",
        pluginId: "my-plugin",
        kind: "diff-card",
        version: 2,
        data: { entries: Array.from({ length: 120 }, (_, i) => ({ index: i, text: "payload" })) },
      }),
    },
    {
      name: "todo row",
      externalize: false,
      row: makeProjectedRow({
        type: "todo",
        items: [{ id: "1", text: "Write tests", status: "in_progress" }],
      }),
    },
    {
      name: "error row",
      externalize: false,
      row: makeProjectedRow({
        type: "error",
        message: "provider crashed",
      }),
    },
    {
      name: "notification row",
      externalize: false,
      row: makeProjectedRow({
        type: "notification",
        level: "warning",
        message: "rate limited",
      }),
    },
    {
      name: "compaction row with extra properties",
      externalize: false,
      row: makeProjectedRow({
        type: "compaction",
        status: "completed",
        trigger: "auto",
        preTokens: 128_000,
        note: "kept",
      }),
    },
    {
      name: "provider_switch row",
      externalize: false,
      row: makeProjectedRow({
        type: "provider_switch",
        fromProvider: "claude",
        toProvider: "codex",
        fromModel: "claude-sonnet-4-6",
        toModel: "gpt-5.4",
        fromSessionId: "s1",
        toSessionId: "s2",
        context: { includedItems: 4, truncated: false, charCount: 400, budgetChars: 100_000 },
      }),
    },
  ];

  it.each(roundTripCases)("round-trips $name losslessly", ({ row, externalize }) => {
    const { record, blobs } = toStoredRecord(row, { externalize });
    expect(isV3RowSkeletonJson(record.row)).toBe(true);
    expect(Buffer.byteLength(record.row, "utf8")).toBeLessThan(300);

    const decoded = decodeStoredRow(record, { blobs, hydrate: true });
    expect(decoded.deferred).toBeUndefined();
    expect(decoded.row).toEqual(row);

    // Skeleton projections work cleanly for both stored v3 and in-memory rows.
    const v3Skeleton = decodeStoredRow(record, { hydrate: false });
    expect(v3Skeleton.row.item.type).toBe(row.item.type);
    const memSkeleton = projectRowToSkeleton(row);
    expect(memSkeleton.row.item.type).toBe(row.item.type);
    expect(memSkeleton.deferred?.seqStart).toBe(row.seqStart);
  });

  it("produces identical payload bytes for identical tool content across different callIds and seqs", () => {
    const detail = {
      type: "read" as const,
      filePath: "/repo/packages/server/src/index.ts",
      content: "export const value = 42;\n".repeat(200),
    };
    const first = encodeV3Row(
      makeProjectedRow(
        {
          type: "tool_call",
          callId: "call-1",
          name: "read",
          status: "completed",
          error: null,
          detail,
        },
        { seqStart: 1, seqEnd: 2, timestamp: "2026-12-01T10:00:00.000Z", turnId: "t1" },
      ),
    );
    const second = encodeV3Row(
      makeProjectedRow(
        {
          type: "tool_call",
          callId: "call-999",
          name: "read",
          status: "completed",
          error: null,
          detail,
        },
        { seqStart: 500, seqEnd: 501, timestamp: "2026-12-01T18:30:00.000Z", turnId: "t99" },
      ),
    );
    expect(first.payloadJson).toBe(second.payloadJson);
    expect(Buffer.byteLength(first.skeletonJson, "utf8")).toBeLessThan(150);
  });

  it("keeps skeleton strictly under 300 bytes even with huge sourceSeqRanges or turnMetrics", () => {
    const manyRanges = Array.from({ length: 40 }, (_, i) => ({
      startSeq: i * 10 + 1,
      endSeq: i * 10 + 1,
    }));
    const row = makeProjectedRow(
      {
        type: "tool_call",
        callId: "call-wide",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "ls", output: "line\n".repeat(600), exitCode: 0 },
      },
      {
        seqStart: 1,
        seqEnd: 391,
        sourceSeqRanges: manyRanges,
        turnMetrics: Array.from({ length: 12 }, (_, i) => ({
          label: `Metric ${i}`,
          value: `Value ${"x".repeat(20)}`,
        })),
      },
    );
    const { record, blobs } = toStoredRecord(row, { externalize: true });
    expect(Buffer.byteLength(record.row, "utf8")).toBeLessThan(200);
    const decoded = decodeStoredRow(record, { blobs, hydrate: true });
    expect(decoded.row).toEqual(row);
  });

  it("returns lightweight skeleton without requiring blobs when hydrate is false", () => {
    const row = makeProjectedRow(
      {
        type: "tool_call",
        callId: "call-big",
        name: "shell",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "npm test",
          output: "ok\n".repeat(2000),
          exitCode: 0,
        },
      },
      { seqStart: 7, seqEnd: 8 },
    );
    const { record } = toStoredRecord(row, { externalize: true });
    const decoded = decodeStoredRow(record, { hydrate: false });
    expect(decoded.deferred).toEqual({
      seqStart: 7,
      rawBytes: record.payload_raw_bytes,
      blobHash: record.payload_blob_hash,
      summary: record.summary,
    });
    expect(decoded.row.item).toMatchObject({
      type: "tool_call",
      callId: "call-big",
      name: "shell",
      status: "completed",
      detail: { type: "shell" },
    });
  });

  it("throws TimelineBlobCorruptionError when a required externalized blob is missing", () => {
    const row = makeProjectedRow({
      type: "user_message",
      text: "x".repeat(4000),
      messageId: "m1",
    });
    const { record } = toStoredRecord(row, { externalize: true });
    expect(() => decodeStoredRow(record, { blobs: new Map(), hydrate: true })).toThrow(
      TimelineBlobCorruptionError,
    );
  });

  it.each([
    { label: "v2 numeric version", raw: '{"v":2}' },
    { label: "string version '3'", raw: '{"v":"3"}' },
    {
      label: "legacy inline ProjectedTimelineRow JSON without v",
      raw: JSON.stringify(makeProjectedRow({ type: "assistant_message", text: "legacy" })),
    },
    { label: "corrupt JSON", raw: "{not-json" },
  ])("rejects $label with UnsupportedLegacyTimelineRowError", ({ raw }) => {
    const record: StoredRowRecord = {
      seq_start: 4,
      seq_end: 4,
      identity: null,
      turn_id: null,
      item_type: "assistant_message",
      client_message_id: null,
      row: raw,
      timestamp: TS,
      summary: "",
      payload_raw_bytes: 0,
      payload_blob_hash: null,
      inline_payload: null,
    };
    expect(() => decodeStoredRow(record, { hydrate: true })).toThrow(
      UnsupportedLegacyTimelineRowError,
    );
    expect(() => decodeStoredRow(record, { hydrate: false })).toThrow(
      UnsupportedLegacyTimelineRowError,
    );
  });

  it("sanitizes NUL bytes and unpaired surrogates out of summaries", () => {
    const summary = extractRowSummary({
      type: "user_message",
      text: "hello\0world\n\ud83d\ude00".repeat(10),
    });
    expect(summary).not.toContain("\0");
    expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(48);
  });

  it("decides hydration cleanly across full, expanded, and skeleton modes", () => {
    const expandedSet = new Set([42]);
    expect(
      shouldHydrateStoredRow({ itemType: "tool_call", seqStart: 1, mode: "full", hasBlob: true }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 1,
        mode: "expanded",
        hasBlob: true,
      }),
    ).toBe(false);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 42,
        mode: "expanded",
        hasBlob: true,
        expandedSeqStarts: expandedSet,
      }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 1,
        mode: "expanded",
        hasBlob: false,
      }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "assistant_message",
        seqStart: 1,
        mode: "expanded",
        hasBlob: true,
      }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "assistant_message",
        seqStart: 1,
        mode: "skeleton",
        hasBlob: true,
      }),
    ).toBe(false);
    expect(
      shouldHydrateStoredRow({
        itemType: "assistant_message",
        seqStart: 42,
        mode: "skeleton",
        hasBlob: true,
        expandedSeqStarts: expandedSet,
      }),
    ).toBe(true);
  });

  it("decides hydration cleanly in mobile_digest mode", () => {
    const hydrateToolNames = new Set(["codex_retry", "antigravity_quota_wait"]);
    const expandedSet = new Set([99]);

    // Spilled envelopes always hydrate metadata/payload (including tool_call and reasoning).
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 1,
        mode: "mobile_digest",
        hasBlob: true,
        hasSpilledEnvelope: true,
        toolStatus: "completed",
        toolName: "shell",
        hydrateToolNames,
      }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "reasoning",
        seqStart: 2,
        mode: "mobile_digest",
        hasBlob: false,
        hasSpilledEnvelope: true,
      }),
    ).toBe(true);

    // Non-spilled reasoning never hydrates (0 text chunks, 0 blobs).
    expect(
      shouldHydrateStoredRow({
        itemType: "reasoning",
        seqStart: 3,
        mode: "mobile_digest",
        hasBlob: false,
      }),
    ).toBe(false);
    expect(
      shouldHydrateStoredRow({
        itemType: "reasoning",
        seqStart: 4,
        mode: "mobile_digest",
        hasBlob: true,
      }),
    ).toBe(false);

    // Non-spilled tool_call hydrates ONLY on failed or running+hydrateToolNames.
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 5,
        mode: "mobile_digest",
        hasBlob: true,
        toolStatus: "failed",
        toolName: "shell",
        hydrateToolNames,
      }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 6,
        mode: "mobile_digest",
        hasBlob: true,
        toolStatus: "running",
        toolName: "codex_retry",
        hydrateToolNames,
      }),
    ).toBe(true);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 7,
        mode: "mobile_digest",
        hasBlob: true,
        toolStatus: "completed",
        toolName: "codex_retry",
        hydrateToolNames,
      }),
    ).toBe(false);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 8,
        mode: "mobile_digest",
        hasBlob: false,
        toolStatus: "running",
        toolName: "shell",
        hydrateToolNames,
      }),
    ).toBe(false);
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 9,
        mode: "mobile_digest",
        hasBlob: false,
        toolStatus: "canceled",
        toolName: "codex_retry",
        hydrateToolNames,
      }),
    ).toBe(false);

    // All user-visible / non-process item types hydrate in full.
    for (const itemType of [
      "user_message",
      "assistant_message",
      "notification",
      "error",
      "todo",
      "compaction",
      "provider_switch",
      "plugin",
    ]) {
      expect(
        shouldHydrateStoredRow({
          itemType,
          seqStart: 10,
          mode: "mobile_digest",
          hasBlob: true,
        }),
      ).toBe(true);
    }

    // Explicit expandedSeqStarts override still applies.
    expect(
      shouldHydrateStoredRow({
        itemType: "tool_call",
        seqStart: 99,
        mode: "mobile_digest",
        hasBlob: true,
        toolStatus: "completed",
        toolName: "shell",
        expandedSeqStarts: expandedSet,
      }),
    ).toBe(true);
  });
});
