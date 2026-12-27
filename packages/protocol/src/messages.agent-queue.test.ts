import { describe, expect, test } from "vitest";

import {
  assertValidOrderedQueueIds,
  computeAnchoredDropOrder,
  isQueueReorderSettled,
  planQueueReorder,
} from "./agent-queue-reorder.js";
import {
  AgentQueueCollection,
  QueuedAgentMessagePayloadSchema,
  QueuedMessageSenderSchema,
  SendAgentMessageResponseMessageSchema,
  ServerInfoStatusPayloadSchema,
  SessionEventSubscriptionSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

const USER_ITEM = {
  id: "msg-1",
  seq: 1,
  enqueuedAt: "2026-11-30T08:00:00.000Z",
  text: "Follow up on the build",
  sender: { kind: "user" as const },
  held: false,
  state: "queued" as const,
};

const AGENT_ITEM = {
  id: "msg-2",
  seq: 2,
  enqueuedAt: "2026-11-30T08:00:01.000Z",
  text: "Worker finished",
  attachments: [
    {
      type: "uploaded_file" as const,
      id: "up-1",
      fileName: "shot.png",
      mimeType: "image/png",
      size: 123,
      path: "/tmp/uploads/up-1/shot.png",
      role: "image" as const,
    },
  ],
  sender: {
    kind: "agent_message" as const,
    agentId: "agent-worker",
    serverId: "server-1",
    title: "Worker",
  },
  held: true,
  state: "dispatching" as const,
};

describe("agent message queue protocol", () => {
  test("parses all queued message sender variants and payloads", () => {
    for (const sender of [
      { kind: "user" },
      { kind: "agent_message", agentId: "agent-1", serverId: "srv-1", title: "Worker" },
      { kind: "agent_notification", agentId: "agent-2", event: "finished" },
      { kind: "change_request_update", url: "https://github.com/org/repo/pull/42" },
    ]) {
      expect(QueuedMessageSenderSchema.parse(sender)).toEqual(sender);
    }

    expect(QueuedAgentMessagePayloadSchema.parse(USER_ITEM)).toEqual(USER_ITEM);
    expect(QueuedAgentMessagePayloadSchema.parse(AGENT_ITEM)).toEqual(AGENT_ITEM);
  });

  test("accepts queue sync, withdraw, and promote requests and responses", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.sync.request",
        requestId: "req-sync",
        args: { agentId: "agent-1" },
        subscribe: {},
        sync: { epoch: "epoch-1", afterSeq: 2 },
      }),
    ).toMatchObject({
      args: { agentId: "agent-1" },
      requestId: "req-sync",
      subscribe: {},
      sync: { epoch: "epoch-1", afterSeq: 2 },
    });
    expect(
      SessionInboundMessageSchema.safeParse({
        type: "agent.queue.sync.request",
        requestId: "req-flat",
        agentId: "agent-1",
      }).success,
    ).toBe(false);

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.sync.response",
        payload: {
          requestId: "req-sync",
          subscriptionId: "sub-1",
          sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 3, reason: "no_cursor" },
          snapshot: {
            items: [
              { seq: 1, value: USER_ITEM },
              { seq: 3, value: AGENT_ITEM },
            ],
            meta: { held: false },
          },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 3 },
        snapshot: { items: [{ value: USER_ITEM }, { value: AGENT_ITEM }], meta: { held: false } },
      },
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.sync.response",
        payload: {
          requestId: "req-changes",
          subscriptionId: "sub-1",
          sync: { mode: "changes", epoch: "epoch-1", headSeq: 5 },
          delta: { upserts: [], removals: [{ id: "msg-1", seq: 5 }] },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: { delta: { upserts: [], removals: [{ id: "msg-1", seq: 5 }] }, error: null },
    });

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.withdraw.request",
        agentId: "agent-1",
        messageId: "msg-1",
        requestId: "req-withdraw",
      }),
    ).toMatchObject({ agentId: "agent-1", messageId: "msg-1", requestId: "req-withdraw" });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.withdraw.response",
        payload: {
          requestId: "req-withdraw",
          agentId: "agent-1",
          messageId: "msg-1",
          withdrawn: true,
          item: USER_ITEM,
          reason: null,
          error: null,
        },
      }),
    ).toMatchObject({ payload: { withdrawn: true, item: USER_ITEM } });

    for (const reason of ["not_found", "already_dispatching"] as const) {
      expect(
        SessionOutboundMessageSchema.parse({
          type: "agent.queue.withdraw.response",
          payload: {
            requestId: "req-withdraw",
            agentId: "agent-1",
            messageId: "msg-1",
            withdrawn: false,
            item: null,
            reason,
            error: null,
          },
        }),
      ).toMatchObject({ payload: { withdrawn: false, reason } });
    }

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.promote.request",
        agentId: "agent-1",
        messageId: "msg-1",
        activeTurnBehavior: "steer",
        requestId: "req-promote",
      }),
    ).toMatchObject({ activeTurnBehavior: "steer" });

    expect(
      SessionInboundMessageSchema.safeParse({
        type: "agent.queue.promote.request",
        agentId: "agent-1",
        messageId: "msg-1",
        activeTurnBehavior: "queue",
        requestId: "req-promote",
      }).success,
    ).toBe(false);

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.promote.response",
        payload: {
          requestId: "req-promote",
          agentId: "agent-1",
          messageId: "msg-1",
          promoted: true,
          reason: null,
          error: null,
        },
      }),
    ).toMatchObject({ payload: { promoted: true } });

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.reorder.request",
        agentId: "agent-1",
        orderedIds: ["msg-2", "msg-1"],
        requestId: "req-reorder",
      }),
    ).toMatchObject({ agentId: "agent-1", orderedIds: ["msg-2", "msg-1"] });

    expect(
      SessionInboundMessageSchema.safeParse({
        type: "agent.queue.reorder.request",
        agentId: "agent-1",
        orderedIds: [],
        requestId: "req-reorder-empty",
      }).success,
    ).toBe(false);

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.reorder.response",
        payload: {
          requestId: "req-reorder",
          agentId: "agent-1",
          reordered: true,
          reason: null,
          error: null,
        },
      }),
    ).toMatchObject({ payload: { reordered: true } });

    for (const reason of ["not_found", "already_dispatching"] as const) {
      expect(
        SessionOutboundMessageSchema.parse({
          type: "agent.queue.reorder.response",
          payload: {
            requestId: "req-reorder",
            agentId: "agent-1",
            reordered: false,
            reason,
            error: null,
          },
        }),
      ).toMatchObject({ payload: { reordered: false, reason } });
    }
  });

  test("accepts synced queue updates and excludes agent.queue.update from session events", () => {
    expect(AgentQueueCollection).toMatchObject({
      kind: "collection",
      prefix: "agent.queue",
      requestType: "agent.queue.sync.request",
      responseType: "agent.queue.sync.response",
      updateType: "agent.queue.update",
    });
    expect(AgentQueueCollection.key({ agentId: "agent-1" })).toBe("agent-1");
    expect(AgentQueueCollection.itemId(USER_ITEM)).toBe("msg-1");
    expect(AgentQueueCollection.compare?.(AGENT_ITEM, USER_ITEM)).toBeGreaterThan(0);

    for (const payload of [
      {
        epoch: "epoch-1",
        prevSeq: 0,
        seq: 1,
        event: { upserts: [{ seq: 1, value: USER_ITEM }], removals: [] },
      },
      {
        subscriptionId: "sub-1",
        epoch: "epoch-1",
        prevSeq: 1,
        seq: 2,
        event: { upserts: [], removals: [{ id: "msg-1", seq: 2 }], meta: { held: true } },
      },
    ]) {
      expect(
        SessionOutboundMessageSchema.parse({ type: "agent.queue.update", payload }),
      ).toMatchObject({ payload });
    }

    expect(SessionEventSubscriptionSchema.safeParse("agent.queue.update").success).toBe(false);
  });

  test("keeps send_agent_message_response.messageId and server_info.features.agentMessageQueue optional", () => {
    expect(
      SendAgentMessageResponseMessageSchema.parse({
        type: "send_agent_message_response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          deliveryStatus: "queued",
          messageId: "msg-1",
          error: null,
        },
      }).payload.messageId,
    ).toBe("msg-1");

    expect(
      SendAgentMessageResponseMessageSchema.parse({
        type: "send_agent_message_response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
        },
      }).payload.messageId,
    ).toBeUndefined();

    const emptyFeatures = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "server-1",
      features: {},
    }).features;
    expect(emptyFeatures?.agentMessageQueue).toBeUndefined();
    expect(emptyFeatures?.agentMessageQueueReorder).toBeUndefined();
  });

  test("plans anchored-segment queue reorders and rejects invalid moves", () => {
    expect(() => assertValidOrderedQueueIds([])).toThrow("non-empty");
    expect(() => assertValidOrderedQueueIds([""])).toThrow("non-empty");
    expect(() => assertValidOrderedQueueIds(["a", "a"])).toThrow("Duplicate");

    const mixed = [
      { id: "h1", seq: 1, state: "queued" as const },
      { id: "d1", seq: 2, state: "dispatching" as const },
      { id: "h2", seq: 4, state: "queued" as const },
      { id: "h3", seq: 7, state: "queued" as const },
    ];

    // Valid reorder within the trailing queued segment behind a mid-queue dispatching anchor.
    expect(planQueueReorder(mixed, ["h1", "d1", "h3", "h2"])).toEqual({
      status: "reordered",
      changed: true,
      items: [
        { id: "h1", seq: 1, state: "queued" },
        { id: "d1", seq: 2, state: "dispatching" },
        { id: "h3", seq: 4, state: "queued" },
        { id: "h2", seq: 7, state: "queued" },
      ],
    });

    // Rejects moving a queued item across a dispatching anchor in either direction or permuting anchors.
    expect(planQueueReorder(mixed, ["d1", "h1", "h2", "h3"])).toEqual({
      status: "already_dispatching",
    });
    expect(planQueueReorder(mixed, ["h2", "h1"])).toEqual({ status: "already_dispatching" });
    expect(
      planQueueReorder(
        [
          { id: "d1", seq: 1, state: "dispatching" },
          { id: "d2", seq: 2, state: "dispatching" },
        ],
        ["d2", "d1"],
      ),
    ).toEqual({ status: "already_dispatching" });
    expect(planQueueReorder(mixed, ["missing"])).toEqual({ status: "not_found" });

    // Settlement & anchored drop helpers match the exact same segment boundaries.
    expect(
      isQueueReorderSettled(
        [
          { id: "h1", seq: 1, state: "queued" },
          { id: "d1", seq: 2, state: "dispatching" },
          { id: "h3", seq: 4, state: "queued" },
          { id: "h2", seq: 7, state: "queued" },
          { id: "h4", seq: 9, state: "queued" },
        ],
        ["h1", "d1", "h3", "h2"],
      ),
    ).toBe(true);
    expect(isQueueReorderSettled(mixed, ["h1", "d1", "h3", "h2"])).toBe(false);
    expect(computeAnchoredDropOrder(mixed, "h3", "h2")).toEqual(["h1", "d1", "h3", "h2"]);
    expect(computeAnchoredDropOrder(mixed, "h3", "h1")).toBeNull();
    expect(computeAnchoredDropOrder(mixed, "h3", "d1")).toBeNull();
    expect(computeAnchoredDropOrder(mixed, "d1", "h2")).toBeNull();
  });
});
