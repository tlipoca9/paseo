import { describe, expect, test } from "vitest";

import {
  ServerInfoStatusPayloadSchema,
  SessionEventSubscriptionSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

const ITEM = {
  id: "sub-1",
  callerAgentId: "agent-root",
  callerWorkspaceId: "wks-1",
  childAgentId: "agent-child",
  pending: false,
  createdAt: "2026-12-17T07:00:00.000Z",
};

describe("agent finish subscriptions protocol", () => {
  test("accepts list requests with or without callerAgentId and their responses", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.finish_subscriptions.list.request",
        requestId: "request-1",
      }),
    ).toMatchObject({ requestId: "request-1" });

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.finish_subscriptions.list.request",
        requestId: "request-2",
        callerAgentId: "agent-root",
      }),
    ).toMatchObject({ requestId: "request-2", callerAgentId: "agent-root" });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.finish_subscriptions.list.response",
        payload: { requestId: "request-1", items: [ITEM], error: null },
      }),
    ).toMatchObject({ payload: { items: [ITEM], error: null } });
  });

  test("accepts updates with optional remote serverId, followingSince, and subscriptionId", () => {
    const remoteFollowing = {
      ...ITEM,
      serverId: "remote-host",
      followingSince: "2026-12-17T07:05:00.000Z",
    };
    for (const payload of [
      { items: [] },
      { subscriptionId: "events-1", items: [ITEM, remoteFollowing] },
    ]) {
      expect(
        SessionOutboundMessageSchema.parse({
          type: "agent.finish_subscriptions.update",
          payload,
        }),
      ).toMatchObject({ payload });
    }
  });

  test("is a subscribable event", () => {
    expect(SessionEventSubscriptionSchema.parse("agent.finish_subscriptions.update")).toBe(
      "agent.finish_subscriptions.update",
    );
  });

  test("keeps the feature optional for older server info payloads", () => {
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "server-1",
        features: {},
      }).features?.agentFinishSubscriptions,
    ).toBeUndefined();
  });
});
