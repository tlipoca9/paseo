import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  AgentStreamMessageSchema,
  AgentTimelineRewindMessageSchema,
  FetchAgentTimelineResponseMessageSchema,
  type AgentStreamEventPayload,
} from "@getpaseo/protocol/messages";
import {
  isAgentToolCallItem,
  type AgentToolCallItem,
  type AssistantMessageItem,
  type StreamItem,
} from "@/types/stream";
import {
  processAgentStreamEvents,
  processTimelineResponse,
  type AgentStreamReducerEvent,
  type AgentStreamReducerSideEffect,
  type TimelineCursor,
  type TimelineReducerSideEffect,
} from "@/timeline/session-stream-reducers-core";

const AGENT_ID = "agent-mobile-compat";
const EPOCH = "epoch-1";
const BASE_TS = Date.parse("2026-12-27T00:00:00.000Z");

type ParsedTimelineResponse = ReturnType<typeof FetchAgentTimelineResponseMessageSchema.parse>;
type ParsedStreamMessage = ReturnType<typeof AgentStreamMessageSchema.parse>;
type ParsedRewindMessage = ReturnType<typeof AgentTimelineRewindMessageSchema.parse>;
type ParsedTimelineEntry = ParsedTimelineResponse["payload"]["entries"][number];

function isoAt(offsetMs: number): string {
  return new Date(BASE_TS + offsetMs).toISOString();
}

function makeMobileStepsItem(params: {
  callId: string;
  status: "running" | "completed" | "failed";
  label: string;
  text?: string;
  error?: Record<string, unknown>;
}): AgentTimelineItem {
  const detail = {
    type: "plain_text" as const,
    label: params.label,
    ...(params.text !== undefined ? { text: params.text } : {}),
  };
  if (params.status === "failed") {
    return {
      type: "tool_call",
      callId: params.callId,
      name: "mobile_steps",
      status: "failed",
      error: params.error ?? { message: "Tool call failed" },
      detail,
    };
  }
  return {
    type: "tool_call",
    callId: params.callId,
    name: "mobile_steps",
    status: params.status,
    error: null,
    detail,
  };
}

function makeHistoryEntry(params: {
  seqStart: number;
  seqEnd?: number;
  item: AgentTimelineItem;
  turnId?: string;
  provider?: "codex" | "claude";
  collapsed?: ParsedTimelineEntry["collapsed"];
}): ParsedTimelineEntry {
  const seqEnd = params.seqEnd ?? params.seqStart;
  return {
    provider: params.provider ?? "codex",
    item: params.item,
    ...(params.turnId ? { turnId: params.turnId } : {}),
    timestamp: isoAt(params.seqStart * 1000),
    seqStart: params.seqStart,
    seqEnd,
    sourceSeqRanges: [{ startSeq: params.seqStart, endSeq: seqEnd }],
    collapsed: params.collapsed ?? [],
  };
}

function makeTimelineResponseFrame(params: {
  direction: "tail" | "before" | "after";
  entries: ParsedTimelineEntry[];
  startSeq: number | null;
  endSeq: number | null;
  windowMaxSeq?: number;
  reset?: boolean;
  epoch?: string;
  hasOlder?: boolean;
  hasNewer?: boolean;
}): ParsedTimelineResponse {
  const epoch = params.epoch ?? EPOCH;
  const maxSeq = params.windowMaxSeq ?? params.endSeq ?? 0;
  return FetchAgentTimelineResponseMessageSchema.parse({
    type: "fetch_agent_timeline_response",
    payload: {
      requestId: `req-${params.direction}-${params.startSeq ?? 0}-${params.endSeq ?? 0}`,
      agentId: AGENT_ID,
      agent: null,
      direction: params.direction,
      projection: "projected",
      epoch,
      reset: params.reset ?? false,
      staleCursor: false,
      gap: false,
      window: {
        minSeq: maxSeq > 0 ? 1 : 0,
        maxSeq,
        nextSeq: maxSeq + 1,
      },
      startCursor: params.startSeq !== null ? { epoch, seq: params.startSeq } : null,
      endCursor: params.endSeq !== null ? { epoch, seq: params.endSeq } : null,
      hasOlder: params.hasOlder ?? false,
      hasNewer: params.hasNewer ?? false,
      entries: params.entries,
      error: null,
    },
  });
}

function makeStreamFrame(params: {
  event: AgentStreamEventPayload;
  seq?: number;
  epoch?: string;
  offsetMs?: number;
}): ParsedStreamMessage {
  return AgentStreamMessageSchema.parse({
    type: "agent_stream",
    payload: {
      agentId: AGENT_ID,
      event: params.event,
      timestamp: isoAt(params.offsetMs ?? (params.seq ?? 0) * 1000),
      ...(params.seq !== undefined ? { seq: params.seq } : {}),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
    },
  });
}

function makeMobileStepsFrame(params: {
  callId: string;
  status: "running" | "completed" | "failed";
  label: string;
  text?: string;
  turnId?: string;
  seq?: number;
  epoch?: string;
  offsetMs?: number;
}): ParsedStreamMessage {
  return makeStreamFrame({
    seq: params.seq,
    epoch: params.epoch,
    offsetMs: params.offsetMs,
    event: {
      type: "timeline",
      provider: "codex",
      ...(params.turnId ? { turnId: params.turnId } : {}),
      item: makeMobileStepsItem({
        callId: params.callId,
        status: params.status,
        label: params.label,
        text: params.text,
      }),
    },
  });
}

function makeAssistantFrame(params: {
  text: string;
  seq: number;
  turnId?: string;
  messageId?: string;
  epoch?: string;
}): ParsedStreamMessage {
  return makeStreamFrame({
    seq: params.seq,
    epoch: params.epoch ?? EPOCH,
    event: {
      type: "timeline",
      provider: "codex",
      ...(params.turnId ? { turnId: params.turnId } : {}),
      item: {
        type: "assistant_message",
        text: params.text,
        ...(params.messageId ? { messageId: params.messageId } : {}),
      },
    },
  });
}

function makeRewindFrame(params: {
  seq: number;
  retireFromSeq: number;
  epoch?: string;
}): ParsedRewindMessage {
  return AgentTimelineRewindMessageSchema.parse({
    type: "agent.timeline.rewind",
    payload: {
      agentId: AGENT_ID,
      epoch: params.epoch ?? EPOCH,
      seq: params.seq,
      retireFromSeq: params.retireFromSeq,
    },
  });
}

function createOfficialAppSession() {
  let tail: StreamItem[] = [];
  let head: StreamItem[] = [];
  let cursor: TimelineCursor | undefined;
  let hasAuthoritativeBaseline = false;
  const timelineSideEffects: TimelineReducerSideEffect[] = [];
  const streamSideEffects: AgentStreamReducerSideEffect[] = [];

  return {
    get cursor() {
      return cursor;
    },
    get allItems(): StreamItem[] {
      return [...tail, ...head];
    },
    get catchUpSideEffects(): Array<TimelineReducerSideEffect | AgentStreamReducerSideEffect> {
      return [
        ...timelineSideEffects.filter((effect) => effect.type === "catch_up"),
        ...streamSideEffects.filter((effect) => effect.type === "catch_up"),
      ];
    },
    mobileStepCards(): AgentToolCallItem[] {
      return [...tail, ...head].filter(
        (item): item is AgentToolCallItem =>
          isAgentToolCallItem(item) && item.payload.data.name === "mobile_steps",
      );
    },
    assistantMessages(): AssistantMessageItem[] {
      return [...tail, ...head].filter(
        (item): item is AssistantMessageItem => item.kind === "assistant_message",
      );
    },
    applyTimelineResponse(
      wireMessage: ParsedTimelineResponse,
      options?: { isInitializing?: boolean; initRequestDirection?: "tail" | "after" },
    ) {
      const parsed = FetchAgentTimelineResponseMessageSchema.parse(wireMessage);
      const isInitializing = options?.isInitializing ?? !hasAuthoritativeBaseline;
      const result = processTimelineResponse({
        payload: parsed.payload,
        currentTail: tail,
        currentHead: head,
        currentCursor: cursor,
        isInitializing,
        hasActiveInitDeferred: isInitializing,
        initRequestDirection: options?.initRequestDirection ?? "tail",
        sendingClientMessageIds: [],
      });
      if (result.commit === "apply") {
        tail = result.tail;
        head = result.head;
        if (result.cursorChanged) {
          cursor = result.cursor ?? undefined;
        }
        if (result.clearInitializing) {
          hasAuthoritativeBaseline = true;
        }
      }
      timelineSideEffects.push(...result.sideEffects);
      return result;
    },
    applyWireBatch(wireMessages: ReadonlyArray<ParsedStreamMessage | ParsedRewindMessage>) {
      const events: AgentStreamReducerEvent[] = wireMessages.map((wireMessage) => {
        if (wireMessage.type === "agent.timeline.rewind") {
          const parsed = AgentTimelineRewindMessageSchema.parse(wireMessage);
          return {
            event: { type: "rewind", retireFromSeq: parsed.payload.retireFromSeq },
            seq: parsed.payload.seq,
            epoch: parsed.payload.epoch,
            timestamp: new Date(BASE_TS + parsed.payload.seq * 1000),
          };
        }
        const parsed = AgentStreamMessageSchema.parse(wireMessage);
        return {
          event: parsed.payload.event,
          seq: parsed.payload.seq,
          epoch: parsed.payload.epoch,
          timestamp: new Date(parsed.payload.timestamp),
        };
      });

      const result = processAgentStreamEvents({
        events,
        currentTail: tail,
        currentHead: head,
        currentCursor: cursor,
        hasAuthoritativeBaseline,
      });
      tail = result.tail;
      head = result.head;
      if (result.cursorChanged) {
        cursor = result.cursor ?? undefined;
      }
      streamSideEffects.push(...result.sideEffects);
      return result;
    },
  };
}

describe("official App reducer compatibility for mobile compacted stream", () => {
  it("handles a multi-step live turn with contiguous mobile_steps, seq-free settledBefore, assistant_message, and turn_completed", () => {
    const app = createOfficialAppSession();

    app.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 2,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Check tests" },
          }),
          makeHistoryEntry({
            seqStart: 2,
            turnId: "turn-1",
            item: { type: "assistant_message", text: "On it." },
          }),
        ],
      }),
    );

    expect(app.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 2 });

    app.applyWireBatch([
      makeStreamFrame({
        event: { type: "turn_started", provider: "codex", turnId: "turn-2" },
        offsetMs: 2500,
      }),
      makeMobileStepsFrame({
        seq: 3,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:3",
        status: "running",
        label: "Thinking",
      }),
      makeMobileStepsFrame({
        seq: 4,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:3",
        status: "running",
        label: "1 step · Read stream.ts",
        text: "• Read stream.ts",
      }),
      makeMobileStepsFrame({
        seq: 5,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:3",
        status: "running",
        label: "1 step · 1s · Read stream.ts",
        text: "• Read stream.ts",
      }),
      makeMobileStepsFrame({
        seq: 6,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:3",
        status: "running",
        label: "2 steps · 2s · $ npm test",
        text: "• Read stream.ts\n• $ npm test",
      }),
      // Seq-free / epoch-free settledBefore carrying frozen group.turnId.
      makeMobileStepsFrame({
        turnId: "turn-2",
        callId: "mobile-live:3",
        status: "completed",
        label: "2 steps · 2s",
        text: "• Read stream.ts\n• $ npm test",
        offsetMs: 6900,
      }),
      // Immediately following assistant_message consumes seq 7 without dropping as stale.
      makeAssistantFrame({ seq: 7, turnId: "turn-2", text: "All tests pass." }),
      makeStreamFrame({
        event: { type: "turn_completed", provider: "codex", turnId: "turn-2" },
        offsetMs: 7500,
      }),
    ]);

    expect(app.catchUpSideEffects).toEqual([]);
    expect(app.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 7 });

    const stepCards = app.mobileStepCards();
    expect(stepCards).toHaveLength(1);
    expect(stepCards[0]).toMatchObject({
      turnId: "turn-2",
      timelineCursor: { epoch: EPOCH, seq: 6, anchorSeq: 3 },
      payload: {
        data: {
          callId: "mobile-live:3",
          name: "mobile_steps",
          status: "completed",
          detail: {
            type: "plain_text",
            label: "2 steps · 2s",
            text: "• Read stream.ts\n• $ npm test",
          },
        },
      },
    });

    const replies = app.assistantMessages();
    expect(replies.map((reply) => reply.text)).toEqual(["On it.", "All tests pass."]);
    expect(replies[1]?.timelineCursor).toEqual({ epoch: EPOCH, seq: 7, anchorSeq: 7 });
  });

  it("proves sharing seq between settledBefore and assistant_message drops assistant_message as stale", () => {
    const app = createOfficialAppSession();

    app.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 1,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Run check" },
          }),
        ],
      }),
    );

    app.applyWireBatch([
      makeMobileStepsFrame({
        seq: 2,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "running",
        label: "1 step · Read a.ts",
        text: "• Read a.ts",
      }),
      // Anti-pattern: assigning seq 3 to settledBefore steals seq 3 from assistant_message.
      makeMobileStepsFrame({
        seq: 3,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "completed",
        label: "1 step",
        text: "• Read a.ts",
      }),
      makeAssistantFrame({ seq: 3, turnId: "turn-1", text: "Dropped reply" }),
    ]);

    expect(app.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 3 });
    expect(app.assistantMessages()).toHaveLength(0);
  });

  it("settles an active mobile_steps group in place on turn_completed without a final assistant_message", () => {
    const app = createOfficialAppSession();

    app.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 1,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-tool-only",
            item: { type: "user_message", text: "Format files" },
          }),
        ],
      }),
    );

    app.applyWireBatch([
      makeMobileStepsFrame({
        seq: 2,
        epoch: EPOCH,
        turnId: "turn-tool-only",
        callId: "mobile-live:2",
        status: "running",
        label: "1 step · $ npm run format",
        text: "• $ npm run format",
      }),
      makeMobileStepsFrame({
        seq: 3,
        epoch: EPOCH,
        turnId: "turn-tool-only",
        callId: "mobile-live:2",
        status: "running",
        label: "1 step · 1s · $ npm run format",
        text: "• $ npm run format",
      }),
    ]);

    const runningCardId = app.mobileStepCards()[0]?.id;
    expect(runningCardId).toBeDefined();
    expect(app.mobileStepCards()[0]?.payload.data.status).toBe("running");

    app.applyWireBatch([
      makeMobileStepsFrame({
        turnId: "turn-tool-only",
        callId: "mobile-live:2",
        status: "completed",
        label: "1 step · 1s",
        text: "• $ npm run format",
        offsetMs: 3900,
      }),
      makeStreamFrame({
        event: { type: "turn_completed", provider: "codex", turnId: "turn-tool-only" },
        offsetMs: 4000,
      }),
    ]);

    expect(app.catchUpSideEffects).toEqual([]);
    expect(app.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 3 });

    const stepCards = app.mobileStepCards();
    expect(stepCards).toHaveLength(1);
    expect(stepCards[0]?.id).toBe(runningCardId);
    expect(stepCards[0]?.payload.data.status).toBe("completed");
    expect(stepCards[0]?.timelineCursor).toEqual({ epoch: EPOCH, seq: 3, anchorSeq: 2 });
    expect(stepCards.filter((card) => card.payload.data.status === "running")).toHaveLength(0);
  });

  it("handles cross-turnId transitions by settling the old group with frozen turnId before opening a new card", () => {
    const app = createOfficialAppSession();

    app.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 1,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "First task" },
          }),
        ],
      }),
    );

    app.applyWireBatch([
      makeMobileStepsFrame({
        seq: 2,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "running",
        label: "1 step · Read a.ts",
        text: "• Read a.ts",
      }),
      makeMobileStepsFrame({
        seq: 3,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "running",
        label: "2 steps · Edit a.ts",
        text: "• Read a.ts\n• Edit a.ts",
      }),
      // Cross-turnId boundary: settle turn-1 with its frozen turnId (seq-free), then open turn-2.
      makeMobileStepsFrame({
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "completed",
        label: "2 steps",
        text: "• Read a.ts\n• Edit a.ts",
        offsetMs: 3900,
      }),
      makeMobileStepsFrame({
        seq: 4,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:4",
        status: "running",
        label: "1 step · $ npm test",
        text: "• $ npm test",
      }),
      makeMobileStepsFrame({
        turnId: "turn-2",
        callId: "mobile-live:4",
        status: "completed",
        label: "1 step",
        text: "• $ npm test",
        offsetMs: 4900,
      }),
      makeStreamFrame({
        event: { type: "turn_completed", provider: "codex", turnId: "turn-2" },
        offsetMs: 5000,
      }),
    ]);

    expect(app.catchUpSideEffects).toEqual([]);
    expect(app.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 4 });

    const stepCards = app.mobileStepCards();
    expect(stepCards).toHaveLength(2);
    expect(stepCards[0]?.id).not.toBe(stepCards[1]?.id);
    expect(stepCards[0]).toMatchObject({
      turnId: "turn-1",
      timelineCursor: { epoch: EPOCH, seq: 3, anchorSeq: 2 },
      payload: { data: { callId: "mobile-live:2", status: "completed" } },
    });
    expect(stepCards[1]).toMatchObject({
      turnId: "turn-2",
      timelineCursor: { epoch: EPOCH, seq: 4, anchorSeq: 4 },
      payload: { data: { callId: "mobile-live:4", status: "completed" } },
    });
    expect(stepCards.filter((card) => card.payload.data.status === "running")).toHaveLength(0);
  });

  it("retires a settled mobile_steps card cleanly on agent.timeline.rewind via its preserved timelineCursor", () => {
    const app = createOfficialAppSession();

    app.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 2,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Keep this turn" },
          }),
          makeHistoryEntry({
            seqStart: 2,
            turnId: "turn-1",
            item: { type: "assistant_message", text: "Kept reply" },
          }),
        ],
      }),
    );

    app.applyWireBatch([
      makeStreamFrame({
        seq: 3,
        epoch: EPOCH,
        event: {
          type: "timeline",
          provider: "codex",
          turnId: "turn-2",
          item: { type: "user_message", text: "Rewind this turn" },
        },
      }),
      makeMobileStepsFrame({
        seq: 4,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:4",
        status: "running",
        label: "1 step · Edit foo.ts",
        text: "• Edit foo.ts",
      }),
      makeMobileStepsFrame({
        seq: 5,
        epoch: EPOCH,
        turnId: "turn-2",
        callId: "mobile-live:4",
        status: "running",
        label: "2 steps · $ npm test",
        text: "• Edit foo.ts\n• $ npm test",
      }),
      makeMobileStepsFrame({
        turnId: "turn-2",
        callId: "mobile-live:4",
        status: "completed",
        label: "2 steps",
        text: "• Edit foo.ts\n• $ npm test",
        offsetMs: 5900,
      }),
      makeAssistantFrame({ seq: 6, turnId: "turn-2", text: "Rewound reply" }),
    ]);

    expect(app.mobileStepCards()).toHaveLength(1);
    expect(app.mobileStepCards()[0]?.timelineCursor).toEqual({
      epoch: EPOCH,
      seq: 5,
      anchorSeq: 4,
    });

    app.applyWireBatch([makeRewindFrame({ seq: 7, retireFromSeq: 3 })]);

    expect(app.catchUpSideEffects).toEqual([]);
    expect(app.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 7 });
    expect(app.mobileStepCards()).toHaveLength(0);
    expect(app.allItems.map((item) => item.kind)).toEqual(["user_message", "assistant_message"]);
    expect(app.assistantMessages().map((reply) => reply.text)).toEqual(["Kept reply"]);
  });

  it("proves the official App completed -> running ratchet on history tail and verifies fresh callId vs running tail seeding", () => {
    // 1. Tail emitted as completed: reusing that callId with status "running" stays "completed",
    //    whereas opening a fresh callId transitions cleanly.
    const completedTailApp = createOfficialAppSession();
    completedTailApp.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 3,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Investigate" },
          }),
          makeHistoryEntry({
            seqStart: 2,
            seqEnd: 3,
            turnId: "turn-1",
            item: makeMobileStepsItem({
              callId: "mobile-group:2",
              status: "completed",
              label: "2 steps",
              text: "• Read a.ts\n• Read b.ts",
            }),
          }),
        ],
      }),
    );

    // Attempting to send running on the already-completed callId hits the irreversible ratchet.
    completedTailApp.applyWireBatch([
      makeMobileStepsFrame({
        seq: 4,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-group:2",
        status: "running",
        label: "3 steps · Edit b.ts",
        text: "• Read a.ts\n• Read b.ts\n• Edit b.ts",
      }),
    ]);

    expect(completedTailApp.mobileStepCards()).toHaveLength(1);
    expect(completedTailApp.mobileStepCards()[0]?.payload.data.status).toBe("completed");

    // Opening a fresh callId works cleanly without hitting the ratchet.
    completedTailApp.applyWireBatch([
      makeMobileStepsFrame({
        seq: 5,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-live:5",
        status: "running",
        label: "1 step · $ npm test",
        text: "• $ npm test",
      }),
    ]);

    expect(completedTailApp.catchUpSideEffects).toEqual([]);
    expect(completedTailApp.mobileStepCards()).toHaveLength(2);
    expect(completedTailApp.mobileStepCards()[1]).toMatchObject({
      timelineCursor: { epoch: EPOCH, seq: 5, anchorSeq: 5 },
      payload: { data: { callId: "mobile-live:5", status: "running" } },
    });

    // 2. Tail emitted as running (agentIsRunning === true): live updates reuse the seeded callId cleanly.
    const runningTailApp = createOfficialAppSession();
    runningTailApp.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 3,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Investigate" },
          }),
          makeHistoryEntry({
            seqStart: 2,
            seqEnd: 3,
            turnId: "turn-1",
            item: makeMobileStepsItem({
              callId: "mobile-group:2",
              status: "running",
              label: "2 steps · Read b.ts",
              text: "• Read a.ts\n• Read b.ts",
            }),
          }),
        ],
      }),
    );

    const seededId = runningTailApp.mobileStepCards()[0]?.id;
    runningTailApp.applyWireBatch([
      makeMobileStepsFrame({
        seq: 4,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-group:2",
        status: "running",
        label: "3 steps · $ npm test",
        text: "• Read a.ts\n• Read b.ts\n• $ npm test",
      }),
      makeMobileStepsFrame({
        turnId: "turn-1",
        callId: "mobile-group:2",
        status: "completed",
        label: "3 steps",
        text: "• Read a.ts\n• Read b.ts\n• $ npm test",
        offsetMs: 4900,
      }),
      makeStreamFrame({
        event: { type: "turn_completed", provider: "codex", turnId: "turn-1" },
        offsetMs: 5000,
      }),
    ]);

    expect(runningTailApp.catchUpSideEffects).toEqual([]);
    expect(runningTailApp.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 4 });
    expect(runningTailApp.mobileStepCards()).toHaveLength(1);
    expect(runningTailApp.mobileStepCards()[0]).toMatchObject({
      id: seededId,
      timelineCursor: { epoch: EPOCH, seq: 4, anchorSeq: 2 },
      payload: {
        data: {
          callId: "mobile-group:2",
          status: "completed",
          detail: { label: "3 steps" },
        },
      },
    });
  });

  it("handles blank and whitespace assistant_message frames in live stream and after pages without splitting replies or stalling cursor", () => {
    // 1. Live stream: standalone blank/whitespace frames during active mobile_steps, then inside a streaming reply.
    const liveApp = createOfficialAppSession();
    liveApp.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 1,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Stream reply" },
          }),
        ],
      }),
    );

    liveApp.applyWireBatch([
      makeMobileStepsFrame({
        seq: 2,
        epoch: EPOCH,
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "running",
        label: "Thinking",
      }),
      makeAssistantFrame({ seq: 3, turnId: "turn-1", text: "" }),
      makeAssistantFrame({ seq: 4, turnId: "turn-1", text: " " }),
      makeAssistantFrame({ seq: 5, turnId: "turn-1", text: "\n" }),
    ]);

    expect(liveApp.catchUpSideEffects).toEqual([]);
    expect(liveApp.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 5 });
    expect(liveApp.assistantMessages()).toHaveLength(0);
    expect(liveApp.mobileStepCards()).toHaveLength(1);
    expect(liveApp.mobileStepCards()[0]?.payload.data.status).toBe("running");

    // Settle mobile_steps, then stream a real reply containing "", " ", and "\n" chunks.
    liveApp.applyWireBatch([
      makeMobileStepsFrame({
        turnId: "turn-1",
        callId: "mobile-live:2",
        status: "completed",
        label: "Thought",
        offsetMs: 5900,
      }),
      makeAssistantFrame({ seq: 6, turnId: "turn-1", messageId: "msg-1", text: "Hello" }),
      makeAssistantFrame({ seq: 7, turnId: "turn-1", messageId: "msg-1", text: "" }),
      makeAssistantFrame({ seq: 8, turnId: "turn-1", messageId: "msg-1", text: " " }),
      makeAssistantFrame({ seq: 9, turnId: "turn-1", messageId: "msg-1", text: "\n" }),
      makeAssistantFrame({ seq: 10, turnId: "turn-1", messageId: "msg-1", text: "world" }),
    ]);

    expect(liveApp.catchUpSideEffects).toEqual([]);
    expect(liveApp.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 10 });
    expect(liveApp.mobileStepCards()).toHaveLength(1);
    expect(liveApp.assistantMessages()).toHaveLength(1);
    expect(liveApp.assistantMessages()[0]?.text).toBe("Hello \nworld");

    // 2. direction: "after" response: contrast entries: [] stalling cursor vs blank assistant_message advancing it.
    const afterApp = createOfficialAppSession();
    afterApp.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "tail",
        startSeq: 1,
        endSeq: 2,
        entries: [
          makeHistoryEntry({
            seqStart: 1,
            turnId: "turn-1",
            item: { type: "user_message", text: "Hello" },
          }),
          makeHistoryEntry({
            seqStart: 2,
            turnId: "turn-2",
            item: { type: "user_message", text: "Second turn" },
          }),
        ],
      }),
    );

    const stalled = afterApp.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "after",
        startSeq: 3,
        endSeq: 5,
        windowMaxSeq: 5,
        entries: [],
      }),
    );
    expect(stalled.cursorChanged).toBe(false);
    expect(afterApp.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 2 });

    const advanced = afterApp.applyTimelineResponse(
      makeTimelineResponseFrame({
        direction: "after",
        startSeq: 3,
        endSeq: 5,
        windowMaxSeq: 5,
        entries: [
          makeHistoryEntry({
            seqStart: 3,
            turnId: "turn-2",
            item: { type: "assistant_message", text: "" },
          }),
          makeHistoryEntry({
            seqStart: 4,
            turnId: "turn-2",
            item: { type: "assistant_message", text: " " },
          }),
          makeHistoryEntry({
            seqStart: 5,
            turnId: "turn-2",
            item: { type: "assistant_message", text: "\n" },
          }),
        ],
      }),
    );
    expect(advanced.cursorChanged).toBe(true);
    expect(afterApp.catchUpSideEffects).toEqual([]);
    expect(afterApp.cursor).toEqual({ epoch: EPOCH, startSeq: 1, endSeq: 5 });
    expect(afterApp.mobileStepCards()).toHaveLength(0);
    expect(afterApp.assistantMessages()).toHaveLength(0);
  });
});
