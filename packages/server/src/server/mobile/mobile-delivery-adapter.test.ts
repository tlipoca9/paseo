import { createHash } from "node:crypto";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { SessionOutboundMessageSchema } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";
import type { AgentManagerEvent, AgentSubscriber, ManagedAgent } from "../agent/agent-manager.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "../agent/agent-timeline-store-types.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import type { AgentStreamEventPayload, SessionOutboundMessage } from "../messages.js";
import { Session, type SessionOptions } from "../session.js";
import { legacyWireEpoch } from "../session/legacy-rewind-epoch/index.js";
import {
  asAgentManager,
  asAgentStorage,
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asGitHubService,
  asPushNotifications,
  asScheduleService,
  asWorkspaceGitService,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
  createTestCreationService,
} from "../test-utils/session-stubs.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import {
  EMPTY_PLUGIN_BUNDLE_SHA256,
  MobileDeliveryAdapter,
  type MobileLiveStreamEventInput,
} from "./mobile-delivery-adapter.js";
import { LIVE_STATUS_BANNER_TOOLS, type MobileTimelineEntryShape } from "./mobile-timeline.js";

function makeEntry(
  seq: number,
  item: AgentTimelineItem,
  overrides?: Partial<Omit<MobileTimelineEntryShape, "item" | "seqStart" | "seqEnd">>,
): MobileTimelineEntryShape {
  const sec = String(seq % 60).padStart(2, "0");
  return {
    item,
    turnId: "turn-1",
    timestamp: `2026-12-27T04:00:${sec}.000Z`,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    ...overrides,
  };
}

function makeStreamFrame(
  event: MobileLiveStreamEventInput,
  serializedEvent: AgentStreamEventPayload,
  wireEpoch?: string,
): SessionOutboundMessage {
  return {
    type: "agent_stream",
    payload: {
      agentId: event.agentId,
      event: serializedEvent,
      timestamp: event.timestamp ?? "2026-12-27T04:01:00.000Z",
      ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
      ...(wireEpoch !== undefined ? { epoch: wireEpoch } : {}),
    },
  };
}

function parseOutbound(msg: SessionOutboundMessage): SessionOutboundMessage {
  return SessionOutboundMessageSchema.parse(msg);
}

describe("MobileDeliveryAdapter", () => {
  describe("EMPTY_PLUGIN_BUNDLE_SHA256", () => {
    it("matches the SHA-256 digest of an empty UTF-8 string", () => {
      expect(EMPTY_PLUGIN_BUNDLE_SHA256).toBe(
        createHash("sha256").update("", "utf8").digest("hex"),
      );
    });
  });

  describe("decorateTimelineFetchOptions", () => {
    const adapter = new MobileDeliveryAdapter();

    it("attaches mobile_digest, LIVE_STATUS_BANNER_TOOLS, and adaptive window for tail, before, and after", () => {
      for (const direction of ["tail", "before", "after"] as const) {
        const base: AgentTimelineFetchOptions = {
          direction,
          limit: 40,
          wholeTurns: true,
          cursor: direction === "tail" ? undefined : { epoch: "ep-1", seq: 10 },
        };
        const decorated = adapter.decorateTimelineFetchOptions(
          { direction, limit: 40, wholeTurns: true },
          base,
        );
        expect(decorated).toEqual({
          ...base,
          payloadMode: "mobile_digest",
          hydrateToolNames: LIVE_STATUS_BANNER_TOOLS,
          targetVisibleMessages: 8,
          maxRawRows: 400,
        });
      }

      const undefinedLimit = adapter.decorateTimelineFetchOptions(
        { direction: "after" },
        { direction: "after" },
      );
      expect(undefinedLimit.targetVisibleMessages).toBe(8);
      expect(undefinedLimit.maxRawRows).toBe(400);
    });

    it("omits adaptive window when limit is 0 or mergeWindow is true", () => {
      const unlimited = adapter.decorateTimelineFetchOptions(
        { direction: "tail", limit: 0 },
        { direction: "tail", limit: 0 },
      );
      expect(unlimited.payloadMode).toBe("mobile_digest");
      expect(unlimited.hydrateToolNames).toBe(LIVE_STATUS_BANNER_TOOLS);
      expect(unlimited.targetVisibleMessages).toBeUndefined();
      expect(unlimited.maxRawRows).toBeUndefined();

      const mergeWindow = adapter.decorateTimelineFetchOptions(
        { direction: "tail", limit: 40, mergeWindow: true },
        { direction: "tail", limit: 40 },
      );
      expect(mergeWindow.payloadMode).toBe("mobile_digest");
      expect(mergeWindow.hydrateToolNames).toBe(LIVE_STATUS_BANNER_TOOLS);
      expect(mergeWindow.targetVisibleMessages).toBeUndefined();
      expect(mergeWindow.maxRawRows).toBeUndefined();
    });
  });

  describe("compactHistoryEntries", () => {
    it("seeds trailing running group when agentIsRunning=true so live updates reuse its callId", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_005_000 });
      const compacted = adapter.compactHistoryEntries(
        "agent-1",
        "tail",
        [
          makeEntry(1, { type: "user_message", text: "Run tests" }),
          makeEntry(2, {
            type: "tool_call",
            callId: "c1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "npm test", exitCode: 0 },
          }),
        ],
        true,
      );

      expect(compacted).toHaveLength(2);
      const groupItem = compacted[1]!.item;
      expect(groupItem.type).toBe("tool_call");
      if (groupItem.type === "tool_call") {
        expect(groupItem.callId).toBe("mobile-group:2");
        expect(groupItem.status).toBe("running");
      }

      const liveEvent: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 3,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:05.000Z",
      };
      const serialized: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "c2",
          name: "read",
          status: "running",
          error: null,
          detail: { type: "read", filePath: "/repo/a.ts" },
        },
      };
      const [liveMsg] = adapter.transformLiveStreamMessages(
        liveEvent,
        serialized,
        "ep-1",
        makeStreamFrame(liveEvent, serialized, "ep-1"),
      );
      expect(liveMsg?.type).toBe("agent_stream");
      if (liveMsg?.type === "agent_stream" && liveMsg.payload.event.type === "timeline") {
        const item = liveMsg.payload.event.item;
        expect(item.type).toBe("tool_call");
        if (item.type === "tool_call") {
          expect(item.callId).toBe("mobile-group:2");
        }
      }
    });

    it("preserves active live group across non-reset empty or blank-only after catch-up, while reset replaces it", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_005_000 });
      const ev1: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 10,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:05.000Z",
      };
      const ser1: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm test" },
        },
      };
      const firstLive = adapter.transformLiveStreamMessages(
        ev1,
        ser1,
        "ep-1",
        makeStreamFrame(ev1, ser1, "ep-1"),
      );
      expect(firstLive).toHaveLength(1);

      // Routine foreground after catch-up returning [] (reset=false) MUST NOT wipe active group.
      expect(adapter.compactHistoryEntries("agent-1", "after", [], true, false)).toEqual([]);

      // Non-reset after catch-up returning only blank assistant_message MUST ALSO preserve active group.
      const blankAfter = adapter.compactHistoryEntries(
        "agent-1",
        "after",
        [makeEntry(11, { type: "assistant_message", text: "   \n" }, { turnId: "turn-1" })],
        true,
        false,
      );
      expect(blankAfter).toHaveLength(1);

      // Subsequent live event MUST reuse mobile-live:10 instead of creating a duplicate card.
      const ev2: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 12,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:06.000Z",
      };
      const ser2: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "npm test", exitCode: 0 },
        },
      };
      const [secondLive] = adapter.transformLiveStreamMessages(
        ev2,
        ser2,
        "ep-1",
        makeStreamFrame(ev2, ser2, "ep-1"),
      );
      expect(secondLive?.type).toBe("agent_stream");
      if (secondLive?.type === "agent_stream" && secondLive.payload.event.type === "timeline") {
        expect(secondLive.payload.event.item).toMatchObject({
          type: "tool_call",
          callId: "mobile-live:10",
          name: "mobile_steps",
          status: "running",
        });
      }

      // Reset after (reset=true) replaces timeline and clears active group when empty/completed.
      expect(adapter.compactHistoryEntries("agent-1", "after", [], false, true)).toEqual([]);
      const serDone: AgentStreamEventPayload = {
        type: "turn_completed",
        provider: "codex",
      };
      const doneDefault = makeStreamFrame(ev2, serDone, "ep-1");
      expect(adapter.transformLiveStreamMessages(ev2, serDone, "ep-1", doneDefault)).toEqual([
        doneDefault,
      ]);
    });

    it("settles every mobile_steps card to completed across running tool -> error/codex_retry/assistant_message -> turn end", () => {
      let clock = 1_700_000_000_000;
      const adapter = new MobileDeliveryAdapter({ now: () => clock });
      const cardStatus = new Map<string, string>();
      const record = (messages: SessionOutboundMessage[]) => {
        for (const msg of messages) {
          const parsed = parseOutbound(msg);
          if (
            parsed.type === "agent_stream" &&
            parsed.payload.event.type === "timeline" &&
            parsed.payload.event.item.type === "tool_call" &&
            parsed.payload.event.item.name === "mobile_steps"
          ) {
            const key = `${parsed.payload.event.turnId ?? ""}::${parsed.payload.event.item.callId}`;
            cardStatus.set(key, parsed.payload.event.item.status);
          }
        }
      };

      const emit = (seq: number, event: AgentStreamEventPayload) => {
        clock += 1_000;
        const input: MobileLiveStreamEventInput = {
          agentId: "agent-1",
          seq,
          epoch: "ep-1",
          timestamp: new Date(clock).toISOString(),
        };
        record(
          adapter.transformLiveStreamMessages(
            input,
            event,
            "ep-1",
            makeStreamFrame(input, event, "ep-1"),
          ),
        );
      };

      emit(1, {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "t1",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm test" },
        },
      });
      emit(2, {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "retry-1",
          name: "codex_retry",
          status: "running",
          error: null,
          detail: { type: "plain_text", label: "Retrying" },
        },
      });
      emit(3, {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "t2",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm run build" },
        },
      });
      emit(4, {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "error", message: "Upstream error" },
      });
      emit(5, {
        type: "turn_failed",
        provider: "codex",
        error: "Upstream error",
      });

      expect(cardStatus.size).toBe(2);
      for (const status of cardStatus.values()) {
        expect(status).toBe("completed");
      }
    });

    it("never marks direction=before history cards as running even when agentIsRunning=true, and preserves live activeGroup", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_005_000 });
      const evLive: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 50,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:01:00.000Z",
      };
      const serLive: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-live",
        item: {
          type: "tool_call",
          callId: "live-1",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm test" },
        },
      };
      adapter.transformLiveStreamMessages(
        evLive,
        serLive,
        "ep-1",
        makeStreamFrame(evLive, serLive, "ep-1"),
      );

      // User scrolls up (direction: "before", reset: false) while agent is running.
      const olderPage = adapter.compactHistoryEntries(
        "agent-1",
        "before",
        [
          makeEntry(
            10,
            {
              type: "tool_call",
              callId: "old-1",
              name: "shell",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "git status", exitCode: 0 },
            },
            { turnId: "turn-old" },
          ),
          makeEntry(
            11,
            {
              type: "tool_call",
              callId: "old-2",
              name: "shell",
              status: "running",
              error: null,
              detail: { type: "shell", command: "interrupted-cmd" },
            },
            { turnId: "turn-old" },
          ),
        ],
        true,
        false,
      );
      expect(olderPage).toHaveLength(1);
      expect(olderPage[0]!.item).toMatchObject({
        type: "tool_call",
        name: "mobile_steps",
        status: "completed",
      });

      // Live active group MUST remain intact and settle cleanly on turn_completed.
      const serDone: AgentStreamEventPayload = { type: "turn_completed", provider: "codex" };
      const settledOut = adapter.transformLiveStreamMessages(
        evLive,
        serDone,
        "ep-1",
        makeStreamFrame(evLive, serDone, "ep-1"),
      );
      expect(settledOut).toHaveLength(2);
      const settledMsg = parseOutbound(settledOut[0]!);
      if (settledMsg.type === "agent_stream" && settledMsg.payload.event.type === "timeline") {
        expect(settledMsg.payload.event.turnId).toBe("turn-live");
        expect(settledMsg.payload.event.item).toMatchObject({
          type: "tool_call",
          callId: "mobile-live:50",
          status: "completed",
        });
      }
    });

    it("does not seed a completed trailing group when agentIsRunning=false", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_005_000 });
      const compacted = adapter.compactHistoryEntries(
        "agent-1",
        "tail",
        [
          makeEntry(2, {
            type: "tool_call",
            callId: "c1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "npm test", exitCode: 0 },
          }),
        ],
        false,
      );

      expect(compacted).toHaveLength(1);
      if (compacted[0]!.item.type === "tool_call") {
        expect(compacted[0]!.item.status).toBe("completed");
      }

      const liveEvent: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 3,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:05.000Z",
      };
      const serialized: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "reasoning", text: "Next step" },
      };
      const [liveMsg] = adapter.transformLiveStreamMessages(
        liveEvent,
        serialized,
        "ep-1",
        makeStreamFrame(liveEvent, serialized, "ep-1"),
      );
      expect(liveMsg?.type).toBe("agent_stream");
      if (liveMsg?.type === "agent_stream" && liveMsg.payload.event.type === "timeline") {
        const item = liveMsg.payload.event.item;
        expect(item.type).toBe("tool_call");
        if (item.type === "tool_call") {
          expect(item.callId).toBe("mobile-live:3");
        }
      }
    });

    it("stitches leading after pages to active group while before pages leave active group untouched", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_005_000 });
      const firstLive: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 10,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:10.000Z",
      };
      const firstSerialized: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "reasoning", text: "Planning" },
      };
      adapter.transformLiveStreamMessages(
        firstLive,
        firstSerialized,
        "ep-1",
        makeStreamFrame(firstLive, firstSerialized, "ep-1"),
      );

      // `before` must not clobber the active group `mobile-live:10`.
      const olderPage = adapter.compactHistoryEntries(
        "agent-1",
        "before",
        [makeEntry(1, { type: "user_message", text: "Earlier" })],
        true,
      );
      expect(olderPage).toHaveLength(1);

      // `after` with a single leading compactable group in the same turn stitches to `mobile-live:10`.
      const afterPage = adapter.compactHistoryEntries(
        "agent-1",
        "after",
        [
          makeEntry(11, {
            type: "tool_call",
            callId: "c11",
            name: "read",
            status: "running",
            error: null,
            detail: { type: "read", filePath: "/repo/b.ts" },
          }),
        ],
        true,
      );
      expect(afterPage).toHaveLength(1);
      if (afterPage[0]!.item.type === "tool_call") {
        expect(afterPage[0]!.item.callId).toBe("mobile-live:10");
      }
    });

    it("preserves standalone blank/whitespace assistant_message entries in history", () => {
      const adapter = new MobileDeliveryAdapter();
      const entries = adapter.compactHistoryEntries(
        "agent-1",
        "after",
        [makeEntry(5, { type: "assistant_message", text: "   \n " })],
        false,
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]!.item).toEqual({ type: "assistant_message", text: "   \n " });
    });
  });

  describe("transformLiveStreamMessages", () => {
    it("preserves exact wireEpoch on sequenced frames and emits seq-free settledBefore/settled with frozen turnId", () => {
      let nowMs = 1_700_000_000_000;
      const adapter = new MobileDeliveryAdapter({ now: () => nowMs });
      const wireEpoch = legacyWireEpoch("epoch-1", 2);

      // Step 1: sequenced tool_call in turn-1 -> compacted mobile_steps preserving wireEpoch.
      const ev1: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 10,
        epoch: "epoch-1",
        timestamp: "2026-12-27T04:00:10.000Z",
      };
      const ser1: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "sh-1",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "npm test", exitCode: 0 },
        },
      };
      const out1 = adapter.transformLiveStreamMessages(
        ev1,
        ser1,
        wireEpoch,
        makeStreamFrame(ev1, ser1, wireEpoch),
      );
      expect(out1).toHaveLength(1);
      const parsed1 = parseOutbound(out1[0]!);
      expect(parsed1.type).toBe("agent_stream");
      if (parsed1.type === "agent_stream") {
        expect(parsed1.payload.seq).toBe(10);
        expect(parsed1.payload.epoch).toBe(wireEpoch);
        expect(parsed1.payload.event.type).toBe("timeline");
        if (parsed1.payload.event.type === "timeline") {
          expect(parsed1.payload.event.turnId).toBe("turn-1");
          expect(parsed1.payload.event.item.type).toBe("tool_call");
          if (parsed1.payload.event.item.type === "tool_call") {
            expect(parsed1.payload.event.item.name).toBe("mobile_steps");
            expect(parsed1.payload.event.item.callId).toBe("mobile-live:10");
            expect(parsed1.payload.event.item.status).toBe("running");
          }
        }
      }

      // Step 2: blank assistant_message passes through untouched without closing active group.
      const evBlank: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 11,
        epoch: "epoch-1",
        timestamp: "2026-12-27T04:00:11.000Z",
      };
      const serBlank: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "assistant_message", text: "   " },
      };
      const defaultBlank = makeStreamFrame(evBlank, serBlank, wireEpoch);
      const outBlank = adapter.transformLiveStreamMessages(
        evBlank,
        serBlank,
        wireEpoch,
        defaultBlank,
      );
      expect(outBlank).toEqual([defaultBlank]);
      parseOutbound(outBlank[0]!);

      // Step 3: cross-turn compactable item (turn-2) settles turn-1 with frozen turn-1 (seq-free, epoch-free)
      // and starts turn-2 with seq=12 and exact wireEpoch.
      nowMs += 3_000;
      const ev2: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 12,
        epoch: "epoch-1",
        timestamp: "2026-12-27T04:00:13.000Z",
      };
      const ser2: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-2",
        item: { type: "reasoning", text: "Second turn thinking" },
      };
      const out2 = adapter.transformLiveStreamMessages(
        ev2,
        ser2,
        wireEpoch,
        makeStreamFrame(ev2, ser2, wireEpoch),
      );
      expect(out2).toHaveLength(2);
      const settledBefore = parseOutbound(out2[0]!);
      const turn2Msg = parseOutbound(out2[1]!);

      if (settledBefore.type === "agent_stream") {
        expect(settledBefore.payload.seq).toBeUndefined();
        expect(settledBefore.payload.epoch).toBeUndefined();
        expect(settledBefore.payload.event.type).toBe("timeline");
        if (settledBefore.payload.event.type === "timeline") {
          expect(settledBefore.payload.event.turnId).toBe("turn-1");
          expect(settledBefore.payload.event.item.type).toBe("tool_call");
          if (settledBefore.payload.event.item.type === "tool_call") {
            expect(settledBefore.payload.event.item.callId).toBe("mobile-live:10");
            expect(settledBefore.payload.event.item.status).toBe("completed");
          }
        }
      }
      if (turn2Msg.type === "agent_stream") {
        expect(turn2Msg.payload.seq).toBe(12);
        expect(turn2Msg.payload.epoch).toBe(wireEpoch);
        if (turn2Msg.payload.event.type === "timeline") {
          expect(turn2Msg.payload.event.turnId).toBe("turn-2");
          if (turn2Msg.payload.event.item.type === "tool_call") {
            expect(turn2Msg.payload.event.item.callId).toBe("mobile-live:12");
          }
        }
      }

      // Step 4: cross-turn into turnId: undefined must NOT leak stale turnId on the new group.
      nowMs += 2_000;
      const ev3: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 13,
        epoch: "epoch-1",
        timestamp: "2026-12-27T04:00:15.000Z",
      };
      const ser3: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        item: { type: "reasoning", text: "Untagged turn" },
      };
      const out3 = adapter.transformLiveStreamMessages(
        ev3,
        ser3,
        wireEpoch,
        makeStreamFrame(ev3, ser3, wireEpoch),
      );
      expect(out3).toHaveLength(2);
      const settledTurn2 = parseOutbound(out3[0]!);
      const untaggedMsg = parseOutbound(out3[1]!);
      if (settledTurn2.type === "agent_stream" && settledTurn2.payload.event.type === "timeline") {
        expect(settledTurn2.payload.seq).toBeUndefined();
        expect(settledTurn2.payload.epoch).toBeUndefined();
        expect(settledTurn2.payload.event.turnId).toBe("turn-2");
      }
      if (untaggedMsg.type === "agent_stream" && untaggedMsg.payload.event.type === "timeline") {
        expect(untaggedMsg.payload.seq).toBe(13);
        expect(untaggedMsg.payload.epoch).toBe(wireEpoch);
        expect("turnId" in untaggedMsg.payload.event).toBe(false);
      }

      // Step 5: turn_completed emits seq-free settled frame followed by defaultMessage.
      nowMs += 2_000;
      const evDone: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        timestamp: "2026-12-27T04:00:17.000Z",
      };
      const serDone: AgentStreamEventPayload = {
        type: "turn_completed",
        provider: "codex",
        turnId: "turn-3",
      };
      const defaultDone = makeStreamFrame(evDone, serDone);
      const outDone = adapter.transformLiveStreamMessages(evDone, serDone, undefined, defaultDone);
      expect(outDone).toHaveLength(2);
      const settledAtEnd = parseOutbound(outDone[0]!);
      expect(outDone[1]).toBe(defaultDone);
      if (settledAtEnd.type === "agent_stream") {
        expect(settledAtEnd.payload.seq).toBeUndefined();
        expect(settledAtEnd.payload.epoch).toBeUndefined();
        expect(settledAtEnd.payload.event.type).toBe("timeline");
        if (settledAtEnd.payload.event.type === "timeline") {
          expect(settledAtEnd.payload.event.provider).toBe("codex");
          expect(settledAtEnd.payload.event.turnId).toBeUndefined();
          if (settledAtEnd.payload.event.item.type === "tool_call") {
            expect(settledAtEnd.payload.event.item.status).toBe("completed");
          }
        }
      }
    });

    it("preserves assistant_message turnId when settling an active group before it", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_000_000 });
      const ev1: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 1,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:01.000Z",
      };
      const ser1: AgentStreamEventPayload = {
        type: "timeline",
        provider: "claude",
        turnId: "turn-a",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/repo/index.ts" },
        },
      };
      adapter.transformLiveStreamMessages(ev1, ser1, "ep-1", makeStreamFrame(ev1, ser1, "ep-1"));

      const ev2: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 2,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:02.000Z",
      };
      const ser2: AgentStreamEventPayload = {
        type: "timeline",
        provider: "claude",
        turnId: "turn-a",
        item: { type: "assistant_message", text: "All done." },
      };
      const defaultReply = makeStreamFrame(ev2, ser2, "ep-1");
      const out = adapter.transformLiveStreamMessages(ev2, ser2, "ep-1", defaultReply);
      expect(out).toHaveLength(2);
      const settled = parseOutbound(out[0]!);
      if (settled.type === "agent_stream" && settled.payload.event.type === "timeline") {
        expect(settled.payload.seq).toBeUndefined();
        expect(settled.payload.epoch).toBeUndefined();
        expect(settled.payload.event.turnId).toBe("turn-a");
      }
      expect(out[1]).toBe(defaultReply);
      const parsedReply = parseOutbound(out[1]!);
      if (parsedReply.type === "agent_stream" && parsedReply.payload.event.type === "timeline") {
        expect(parsedReply.payload.event.turnId).toBe("turn-a");
        expect(parsedReply.payload.seq).toBe(2);
        expect(parsedReply.payload.epoch).toBe("ep-1");
      }
    });

    it("handles turn_started, turn_failed, turn_canceled, and unsequenced vs sequenced deltas", () => {
      const adapter = new MobileDeliveryAdapter({ now: () => 1_700_000_000_000 });
      const evUnseq: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        timestamp: "2026-12-27T04:00:01.000Z",
      };
      const serReason: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-x",
        item: { type: "reasoning", text: "a" },
      };
      const first = adapter.transformLiveStreamMessages(
        evUnseq,
        serReason,
        undefined,
        makeStreamFrame(evUnseq, serReason),
      );
      expect(first).toHaveLength(1);

      // Identical unsequenced delta drops to [].
      const dupUnseq = adapter.transformLiveStreamMessages(
        evUnseq,
        serReason,
        undefined,
        makeStreamFrame(evUnseq, serReason),
      );
      expect(dupUnseq).toEqual([]);

      // Identical SEQUENCED delta NEVER drops (strict seq contiguity).
      const evSeq: MobileLiveStreamEventInput = {
        agentId: "agent-1",
        seq: 5,
        epoch: "ep-1",
        timestamp: "2026-12-27T04:00:01.000Z",
      };
      const dupSeq = adapter.transformLiveStreamMessages(
        evSeq,
        serReason,
        "ep-1",
        makeStreamFrame(evSeq, serReason, "ep-1"),
      );
      expect(dupSeq).toHaveLength(1);

      // turn_failed settles with frozen turnId.
      const serFail: AgentStreamEventPayload = {
        type: "turn_failed",
        provider: "codex",
        error: "network error",
      };
      const failDefault = makeStreamFrame(evUnseq, serFail);
      const outFail = adapter.transformLiveStreamMessages(evUnseq, serFail, undefined, failDefault);
      expect(outFail).toHaveLength(2);
      const settledFail = parseOutbound(outFail[0]!);
      if (settledFail.type === "agent_stream" && settledFail.payload.event.type === "timeline") {
        expect(settledFail.payload.event.turnId).toBe("turn-x");
      }

      // Start new group, then turn_started resets without emitting settled.
      adapter.transformLiveStreamMessages(
        evSeq,
        serReason,
        "ep-1",
        makeStreamFrame(evSeq, serReason, "ep-1"),
      );
      const serStart: AgentStreamEventPayload = {
        type: "turn_started",
        provider: "codex",
        turnId: "turn-y",
      };
      const startDefault = makeStreamFrame(evUnseq, serStart);
      expect(
        adapter.transformLiveStreamMessages(evUnseq, serStart, undefined, startDefault),
      ).toEqual([startDefault]);

      // Start new group, then turn_canceled settles.
      const serReasonY: AgentStreamEventPayload = {
        type: "timeline",
        provider: "codex",
        turnId: "turn-y",
        item: { type: "reasoning", text: "y" },
      };
      adapter.transformLiveStreamMessages(
        evSeq,
        serReasonY,
        "ep-1",
        makeStreamFrame(evSeq, serReasonY, "ep-1"),
      );
      const serCancel: AgentStreamEventPayload = {
        type: "turn_canceled",
        provider: "codex",
        reason: "user_cancel",
      };
      const cancelDefault = makeStreamFrame(evUnseq, serCancel);
      const outCancel = adapter.transformLiveStreamMessages(
        evUnseq,
        serCancel,
        undefined,
        cancelDefault,
      );
      expect(outCancel).toHaveLength(2);
      parseOutbound(outCancel[0]!);
    });
  });

  describe("transformPluginCatalog", () => {
    const adapter = new MobileDeliveryAdapter();

    it("strips desktop bundles into valid empty bundles on cold connect and omits clientBundle on warm cache hit", () => {
      const input = [
        {
          id: "paseo-board",
          clientBundle: "console.log('450kb desktop bundle');",
          clientBundleHash: "desktop-hash-1",
          requirements: { daemonMinVersion: "0.18.0" },
        },
        {
          id: "paseo-lumen",
          clientBundle: "console.log('another bundle');",
          clientBundleHash: "desktop-hash-2",
        },
      ];

      // Cold connect / mismatched desktop hash -> includes clientBundle: "".
      const cold = adapter.transformPluginCatalog(
        input,
        new Map([["paseo-board", "desktop-hash-1"]]),
      );
      expect(cold).toEqual([
        {
          id: "paseo-board",
          requirements: { daemonMinVersion: "0.18.0" },
          clientBundle: "",
          clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
        },
        {
          id: "paseo-lumen",
          clientBundle: "",
          clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
        },
      ]);
      // Input objects remain unmutated.
      expect(input[0]!.clientBundle).toContain("450kb");
      expect(input[0]!.clientBundleHash).toBe("desktop-hash-1");

      // Strict protocol validation.
      parseOutbound({
        type: "plugin.catalog.get.response",
        payload: { requestId: "cold-1", plugins: cold },
      });

      // Warm cache hit -> omits clientBundle for matching EMPTY_PLUGIN_BUNDLE_SHA256.
      const warm = adapter.transformPluginCatalog(
        input,
        new Map([["paseo-board", EMPTY_PLUGIN_BUNDLE_SHA256]]),
      );
      expect(warm[0]).toEqual({
        id: "paseo-board",
        requirements: { daemonMinVersion: "0.18.0" },
        clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
      });
      expect("clientBundle" in warm[0]!).toBe(false);
      expect(warm[1]).toEqual({
        id: "paseo-lumen",
        clientBundle: "",
        clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
      });

      parseOutbound({
        type: "plugin.catalog.get.response",
        payload: { requestId: "warm-1", plugins: warm },
      });
    });
  });

  describe("onRewind and dispose", () => {
    it("resets only the rewound agent on onRewind and clears all agents on dispose", () => {
      const adapter = new MobileDeliveryAdapter();
      const sendReasoning = (agentId: string, seq: number) => {
        const ev: MobileLiveStreamEventInput = {
          agentId,
          seq,
          epoch: "ep-1",
          timestamp: "2026-12-27T04:00:01.000Z",
        };
        const ser: AgentStreamEventPayload = {
          type: "timeline",
          provider: "codex",
          turnId: "t1",
          item: { type: "reasoning", text: `step-${seq}` },
        };
        const [msg] = adapter.transformLiveStreamMessages(
          ev,
          ser,
          "ep-1",
          makeStreamFrame(ev, ser, "ep-1"),
        );
        if (
          msg?.type === "agent_stream" &&
          msg.payload.event.type === "timeline" &&
          msg.payload.event.item.type === "tool_call"
        ) {
          return msg.payload.event.item.callId;
        }
        return null;
      };

      expect(sendReasoning("a1", 1)).toBe("mobile-live:1");
      expect(sendReasoning("a2", 2)).toBe("mobile-live:2");

      adapter.onRewind("a1");
      expect(sendReasoning("a1", 3)).toBe("mobile-live:3");
      expect(sendReasoning("a2", 4)).toBe("mobile-live:2");

      adapter.dispose();
      expect(sendReasoning("a1", 5)).toBe("mobile-live:5");
      expect(sendReasoning("a2", 6)).toBe("mobile-live:6");
    });
  });
});

describe("Session mobile delivery integration", () => {
  function createMockAgent(id: string, status: ManagedAgent["lifecycle"]): ManagedAgent {
    const now = new Date("2026-12-27T04:00:00.000Z");
    return {
      id,
      provider: "codex",
      cwd: "/tmp/repo",
      config: { provider: "codex", cwd: "/tmp/repo", model: "gpt-5" },
      lifecycle: status,
      createdAt: now,
      updatedAt: now,
      lastUserMessageAt: now,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      controls: [],
      effectiveOptions: {},
      pendingPermissions: new Map(),
      persistence: null,
      labels: {},
      attention: { requiresAttention: false },
    } as unknown as ManagedAgent;
  }

  function createSessionHarness(options?: {
    agentStatus?: ManagedAgent["lifecycle"];
    timelineResult?: Partial<AgentTimelineFetchResult>;
    plugins?: Array<{ id: string; clientBundle: string; clientBundleHash: string }>;
  }) {
    const agentId = "11111111-1111-4111-8111-111111111111";
    const targeted: Array<{ source: object; message: SessionOutboundMessage }> = [];
    const broadcast: SessionOutboundMessage[] = [];
    let subscriber: AgentSubscriber | null = null;
    const fetchCalls: Array<{ agentId: string; options: AgentTimelineFetchOptions | undefined }> =
      [];
    const agent = createMockAgent(agentId, options?.agentStatus ?? "running");

    const defaultTimelineResult: AgentTimelineFetchResult = {
      epoch: "epoch-1",
      direction: "tail",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
      hasOlder: false,
      hasNewer: false,
      startSeq: 1,
      endSeq: 3,
      rows: [
        {
          seq: 1,
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
          collapsed: [],
          timestamp: "2026-12-27T04:00:01.000Z",
          provider: "codex",
          turnId: "turn-1",
          item: { type: "user_message", text: "Fix bug" },
        },
        {
          seq: 2,
          seqStart: 2,
          seqEnd: 2,
          sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
          collapsed: [],
          timestamp: "2026-12-27T04:00:02.000Z",
          provider: "codex",
          turnId: "turn-1",
          item: { type: "reasoning", text: "Secret thought" },
        },
        {
          seq: 3,
          seqStart: 3,
          seqEnd: 3,
          sourceSeqRanges: [{ startSeq: 3, endSeq: 3 }],
          collapsed: [],
          timestamp: "2026-12-27T04:00:03.000Z",
          provider: "codex",
          turnId: "turn-1",
          item: {
            type: "tool_call",
            callId: "sh-1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "npm test", exitCode: 0, output: "ok" },
          },
        },
      ],
      retirements: [],
      retirementCount: 0,
      activeSegmentStartSeq: 0,
      ...options?.timelineResult,
    };

    const pluginRuntime: SessionOptions["pluginRuntime"] = options?.plugins
      ? ({
          catalog: () => options.plugins!,
          subscribe: () => () => {},
          listUsageReports: async () => [],
          listLegacyUsage: async () => ({ fetchedAt: "2026-12-27T04:00:00.000Z", providers: [] }),
        } as unknown as SessionOptions["pluginRuntime"])
      : undefined;

    const session = new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      clientId: "test-client",
      onMessage: (message) => broadcast.push(message),
      onMessageToSource: (source, message) => targeted.push({ source, message }),
      logger: pino({ level: "silent" }),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: "/tmp/paseo-home",
      agentManager: asAgentManager({
        getAgent: (id: string) => (id === agentId ? agent : null),
        listAgents: () => [agent],
        subscribe: (cb: AgentSubscriber) => {
          subscriber = cb;
          return () => {
            subscriber = null;
          };
        },
        fetchTimeline: async (id: string, opts?: AgentTimelineFetchOptions) => {
          fetchCalls.push({ agentId: id, options: opts });
          return defaultTimelineResult;
        },
      }),
      agentStorage: asAgentStorage({
        get: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue([]),
      }),
      projectRegistry: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn(),
        getOrCreateActiveByRoot: vi.fn(),
        upsert: vi.fn(),
        archive: vi.fn(),
        remove: vi.fn(),
        initialize: vi.fn(),
        existsOnDisk: vi.fn(),
      },
      workspaceRegistry: {
        get: vi.fn(),
        list: vi.fn().mockResolvedValue([]),
      },
      scheduleService: asScheduleService(),
      checkoutDiffManager: asCheckoutDiffManager({ scheduleRefreshForCwd: vi.fn() }),
      github: asGitHubService({
        invalidate: vi.fn(),
        searchIssuesAndPrs: vi.fn(),
        createPullRequest: vi.fn(),
        mergePullRequest: vi.fn(),
      }),
      workspaceGitService: asWorkspaceGitService({
        getCheckout: vi.fn(),
        getCheckoutDiff: vi.fn(),
        getSnapshot: vi.fn(),
      }),
      daemonConfigStore: asDaemonConfigStore({
        readServicePorts: async () => undefined,
        get: vi.fn(() => ({ mcp: { injectIntoAgents: false }, providers: {} })),
        onChange: vi.fn(() => () => {}),
      }),
      pluginRuntime,
      stt: null,
      tts: null,
      terminalManager: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      permissions: OWNER_PERMISSIONS,
    });

    return {
      agentId,
      session,
      targeted,
      broadcast,
      fetchCalls,
      emitAgentEvent: (event: AgentManagerEvent) => subscriber?.(event),
      messagesFor: (source: object) =>
        targeted.filter((entry) => entry.source === source).map((entry) => entry.message),
    };
  }

  it("decorates mobile timeline fetches with mobile_digest + adaptive window + agentIsRunning while desktop takes pure passthrough", async () => {
    const harness = createSessionHarness({ agentStatus: "running" });
    const mobileSource = { id: "mobile" };
    const desktopSource = { id: "desktop" };

    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true },
      mobileSource,
      "0.19.0",
      true,
    );
    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true },
      desktopSource,
      "0.19.0",
      false,
    );

    await harness.session.handleMessage(
      {
        type: "fetch_agent_timeline_request",
        requestId: "req-mobile",
        agentId: harness.agentId,
        direction: "tail",
        limit: 40,
      },
      mobileSource,
    );
    await harness.session.handleMessage(
      {
        type: "fetch_agent_timeline_request",
        requestId: "req-desktop",
        agentId: harness.agentId,
        direction: "tail",
        limit: 40,
      },
      desktopSource,
    );

    expect(harness.fetchCalls[0]!.options).toEqual({
      direction: "tail",
      cursor: undefined,
      limit: 40,
      wholeTurns: undefined,
      payloadMode: "mobile_digest",
      hydrateToolNames: LIVE_STATUS_BANNER_TOOLS,
      targetVisibleMessages: 8,
      maxRawRows: 400,
    });
    expect(harness.fetchCalls[1]!.options).toEqual({
      direction: "tail",
      cursor: undefined,
      limit: 40,
      wholeTurns: undefined,
    });

    const mobileResp = parseOutbound(harness.messagesFor(mobileSource)[0]!);
    expect(mobileResp.type).toBe("fetch_agent_timeline_response");
    if (mobileResp.type === "fetch_agent_timeline_response") {
      expect(mobileResp.payload.error).toBeNull();
      expect(mobileResp.payload.entries).toHaveLength(2);
      const compactedItem = mobileResp.payload.entries[1]!.item;
      expect(compactedItem.type).toBe("tool_call");
      if (compactedItem.type === "tool_call") {
        expect(compactedItem.name).toBe("mobile_steps");
        expect(compactedItem.status).toBe("running");
      }
    }

    const desktopResp = parseOutbound(harness.messagesFor(desktopSource)[0]!);
    expect(desktopResp.type).toBe("fetch_agent_timeline_response");
    if (desktopResp.type === "fetch_agent_timeline_response") {
      expect(desktopResp.payload.error).toBeNull();
      expect(desktopResp.payload.entries).toHaveLength(3);
      expect(desktopResp.payload.entries.map((entry) => entry.item.type)).toEqual([
        "user_message",
        "reasoning",
        "tool_call",
      ]);
    }

    await harness.session.cleanup();
  });

  it("strips plugin bundles for mobile while serving full desktop bundles on the same Session", async () => {
    const harness = createSessionHarness({
      plugins: [
        { id: "paseo-board", clientBundle: "desktop-code-450kb", clientBundleHash: "hash-desktop" },
      ],
    });
    const mobileSource = { id: "mobile" };
    const desktopSource = { id: "desktop" };

    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true },
      mobileSource,
      "0.19.0",
      true,
    );
    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true },
      desktopSource,
      "0.19.0",
      false,
    );

    await harness.session.handleMessage(
      { type: "plugin.catalog.get.request", requestId: "mobile-cold" },
      mobileSource,
    );
    await harness.session.handleMessage(
      {
        type: "plugin.catalog.get.request",
        requestId: "mobile-warm",
        cachedClientBundles: [{ id: "paseo-board", clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256 }],
      },
      mobileSource,
    );
    await harness.session.handleMessage(
      { type: "plugin.catalog.get.request", requestId: "desktop-cold" },
      desktopSource,
    );

    const mobileMsgs = harness.messagesFor(mobileSource).map(parseOutbound);
    expect(mobileMsgs).toEqual([
      {
        type: "plugin.catalog.get.response",
        payload: {
          requestId: "mobile-cold",
          plugins: [
            {
              id: "paseo-board",
              clientBundle: "",
              clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
            },
          ],
        },
      },
      {
        type: "plugin.catalog.get.response",
        payload: {
          requestId: "mobile-warm",
          plugins: [
            {
              id: "paseo-board",
              clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
            },
          ],
        },
      },
    ]);

    const desktopMsgs = harness.messagesFor(desktopSource).map(parseOutbound);
    expect(desktopMsgs).toEqual([
      {
        type: "plugin.catalog.get.response",
        payload: {
          requestId: "desktop-cold",
          plugins: [
            {
              id: "paseo-board",
              clientBundle: "desktop-code-450kb",
              clientBundleHash: "hash-desktop",
            },
          ],
        },
      },
    ]);

    await harness.session.cleanup();
  });

  it("preserves legacy wireEpoch on mobile live streams and resets unsubscribed mobile sources on deliverTimelineRetirement", async () => {
    const harness = createSessionHarness({ agentStatus: "running" });
    const mobileSource = { id: "mobile-legacy" };
    const desktopSource = { id: "desktop" };

    // Legacy mobile source WITHOUT timelineRewindOperations so wireEpoch uses legacyWireEpoch(epoch, retirementCount).
    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true },
      mobileSource,
      "0.17.0",
      true,
    );
    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true, [CLIENT_CAPS.timelineRewindOperations]: true },
      desktopSource,
      "0.19.0",
      false,
    );

    await harness.session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        requestId: "sub-m-1",
        agentIds: [harness.agentId],
      },
      mobileSource,
    );
    await harness.session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        requestId: "sub-d-1",
        agentIds: [harness.agentId],
      },
      desktopSource,
    );

    // Emit live tool_call with retirementCount = 2 -> mobile must receive legacyWireEpoch("epoch-1", 2).
    harness.emitAgentEvent({
      type: "agent_stream",
      agentId: harness.agentId,
      seq: 10,
      epoch: "epoch-1",
      retirementCount: 2,
      timestamp: "2026-12-27T04:01:00.000Z",
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "sh-10",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "npm test" },
        },
      },
    });

    const mobileStream1 = harness
      .messagesFor(mobileSource)
      .filter((m) => m.type === "agent_stream")
      .map(parseOutbound);
    expect(mobileStream1).toHaveLength(1);
    const firstMobileMsg = mobileStream1[0]!;
    if (firstMobileMsg.type === "agent_stream") {
      expect(firstMobileMsg.payload.seq).toBe(10);
      expect(firstMobileMsg.payload.epoch).toBe(legacyWireEpoch("epoch-1", 2));
      if (
        firstMobileMsg.payload.event.type === "timeline" &&
        firstMobileMsg.payload.event.item.type === "tool_call"
      ) {
        expect(firstMobileMsg.payload.event.item.name).toBe("mobile_steps");
        expect(firstMobileMsg.payload.event.item.callId).toBe("mobile-live:10");
      }
    }

    // Desktop receives raw uncompacted tool_call with raw epoch.
    const desktopStream1 = harness
      .messagesFor(desktopSource)
      .filter((m) => m.type === "agent_stream")
      .map(parseOutbound);
    expect(desktopStream1).toHaveLength(1);
    if (desktopStream1[0]!.type === "agent_stream") {
      expect(desktopStream1[0]!.payload.epoch).toBe("epoch-1");
      if (
        desktopStream1[0]!.payload.event.type === "timeline" &&
        desktopStream1[0]!.payload.event.item.type === "tool_call"
      ) {
        expect(desktopStream1[0]!.payload.event.item.name).toBe("shell");
        expect(desktopStream1[0]!.payload.event.item.callId).toBe("sh-10");
      }
    }

    // Unsubscribe mobile from this agent BEFORE timeline_retirement arrives.
    await harness.session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        requestId: "sub-m-empty",
        agentIds: [],
      },
      mobileSource,
    );

    // Emit timeline_retirement while mobileSource is NOT subscribed.
    harness.emitAgentEvent({
      type: "timeline_retirement",
      agentId: harness.agentId,
      epoch: "epoch-1",
      seq: 11,
      retireFromSeq: 10,
      retirementCount: 3,
    });
    await Promise.resolve();

    // Re-subscribe mobile and emit a new step in the SAME turnId: because rewind reset the
    // unsubscribed mobile adapter, it MUST open a fresh `mobile-live:12` group instead of reusing `mobile-live:10`!
    await harness.session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        requestId: "sub-m-2",
        agentIds: [harness.agentId],
      },
      mobileSource,
    );

    harness.emitAgentEvent({
      type: "agent_stream",
      agentId: harness.agentId,
      seq: 12,
      epoch: "epoch-1",
      retirementCount: 3,
      timestamp: "2026-12-27T04:01:05.000Z",
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "reasoning", text: "After rewind" },
      },
    });

    const mobileStreams = harness
      .messagesFor(mobileSource)
      .filter((m) => m.type === "agent_stream")
      .map(parseOutbound);
    const afterRewind = mobileStreams.at(-1)!;
    if (
      afterRewind.type === "agent_stream" &&
      afterRewind.payload.event.type === "timeline" &&
      afterRewind.payload.event.item.type === "tool_call"
    ) {
      expect(afterRewind.payload.epoch).toBe(legacyWireEpoch("epoch-1", 3));
      expect(afterRewind.payload.event.item.callId).toBe("mobile-live:12");
    }

    await harness.session.cleanup();
  });

  it("disposes mobile adapter when client_heartbeat demotes inferredMobile source to web", async () => {
    const harness = createSessionHarness({
      agentStatus: "running",
      plugins: [{ id: "paseo-board", clientBundle: "full-bundle", clientBundleHash: "h1" }],
    });
    const source = { id: "misclassified-web" };

    // Starts inferredMobile=true -> creates mobile adapter on first mobile call.
    harness.session.updateClientCapabilities(
      { [CLIENT_CAPS.ownedSubscriptions]: true },
      source,
      "0.19.0",
      true,
    );
    await harness.session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        requestId: "sub-1",
        agentIds: [harness.agentId],
      },
      source,
    );
    await harness.session.handleMessage(
      { type: "plugin.catalog.get.request", requestId: "cat-before" },
      source,
    );
    expect(harness.messagesFor(source).at(-1)).toMatchObject({
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "cat-before",
        plugins: [
          { id: "paseo-board", clientBundle: "", clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256 },
        ],
      },
    });

    // Heartbeat reveals deviceType === "web" -> disposes adapter; subsequent requests take desktop passthrough.
    await harness.session.handleMessage(
      {
        type: "client_heartbeat",
        deviceType: "web",
        focusedAgentId: harness.agentId,
        lastActivityAt: "2026-12-27T04:02:00.000Z",
        appVisible: true,
      },
      source,
    );

    await harness.session.handleMessage(
      { type: "plugin.catalog.get.request", requestId: "cat-after" },
      source,
    );
    expect(harness.messagesFor(source).at(-1)).toMatchObject({
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "cat-after",
        plugins: [{ id: "paseo-board", clientBundle: "full-bundle", clientBundleHash: "h1" }],
      },
    });

    await harness.session.handleMessage(
      {
        type: "fetch_agent_timeline_request",
        requestId: "tl-after",
        agentId: harness.agentId,
        direction: "tail",
        limit: 40,
      },
      source,
    );
    expect(harness.fetchCalls.at(-1)!.options).toEqual({
      direction: "tail",
      cursor: undefined,
      limit: 40,
      wholeTurns: undefined,
    });

    harness.emitAgentEvent({
      type: "agent_stream",
      agentId: harness.agentId,
      seq: 20,
      epoch: "epoch-1",
      retirementCount: 0,
      timestamp: "2026-12-27T04:02:05.000Z",
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-1",
        item: { type: "reasoning", text: "Raw desktop reasoning" },
      },
    });
    const lastStream = harness.messagesFor(source).findLast((m) => m.type === "agent_stream")!;
    expect(lastStream.type).toBe("agent_stream");
    if (lastStream.type === "agent_stream" && lastStream.payload.event.type === "timeline") {
      expect(lastStream.payload.event.item).toEqual({
        type: "reasoning",
        text: "Raw desktop reasoning",
      });
    }

    harness.session.clearAgentTimelineSubscription(source);
    await harness.session.cleanup();
  });
});
