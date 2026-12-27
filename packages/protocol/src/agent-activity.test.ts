import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AgentActivitySummarySchema,
  AgentDelegatedActivitySchema,
  AgentPluginActivitySchema,
  hasActiveActivity,
  hasActiveDelegatedWork,
  hasActivePluginWork,
  hasActivityNeedsInput,
  sameAgentActivitySummary,
  type AgentActivitySummary,
} from "./agent-activity.js";
import {
  AgentActivityStopRequestMessageSchema,
  AgentActivityStopResponseMessageSchema,
  AgentSnapshotPayloadSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";
import { findStrictObjectPaths } from "./validation/wire-schema-audit.js";

function makeSummary(
  overrides?: Partial<{
    delegated: Partial<AgentActivitySummary["delegated"]>;
    plugins: Partial<AgentActivitySummary["plugins"]>;
    stoppableCount: number;
  }>,
): AgentActivitySummary {
  return {
    delegated: {
      running: 0,
      needsInput: 0,
      waitingCallbacks: 0,
      ...overrides?.delegated,
    },
    plugins: {
      running: 0,
      needsInput: 0,
      ...overrides?.plugins,
    },
    stoppableCount: overrides?.stoppableCount ?? 0,
  };
}

const BASE_AGENT_SNAPSHOT = {
  id: "agent-1",
  provider: "claude",
  cwd: "/tmp/project",
  model: "claude-sonnet-4-5",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  lastUserMessageAt: null,
  status: "idle" as const,
  capabilities: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  },
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  persistence: null,
  title: "Parent agent",
  labels: {},
};

describe("AgentActivitySummarySchema", () => {
  it("validates the canonical 6-count wire shape", () => {
    const valid = makeSummary({
      delegated: { running: 2, needsInput: 1, waitingCallbacks: 1 },
      plugins: { running: 3, needsInput: 0 },
      stoppableCount: 4,
    });
    expect(AgentActivitySummarySchema.parse(valid)).toEqual(valid);
    expect(Object.keys(AgentActivitySummarySchema.shape)).toEqual([
      "delegated",
      "plugins",
      "stoppableCount",
    ]);
    expect(Object.keys(AgentDelegatedActivitySchema.shape)).toEqual([
      "running",
      "needsInput",
      "waitingCallbacks",
    ]);
    expect(Object.keys(AgentPluginActivitySchema.shape)).toEqual(["running", "needsInput"]);
  });

  it("rejects negative and non-integer counts", () => {
    expect(
      AgentActivitySummarySchema.safeParse(makeSummary({ delegated: { running: -1 } })).success,
    ).toBe(false);
    expect(
      AgentActivitySummarySchema.safeParse(makeSummary({ delegated: { needsInput: 1.5 } })).success,
    ).toBe(false);
    expect(
      AgentActivitySummarySchema.safeParse(makeSummary({ delegated: { waitingCallbacks: -2 } }))
        .success,
    ).toBe(false);
    expect(
      AgentActivitySummarySchema.safeParse(makeSummary({ plugins: { running: 0.25 } })).success,
    ).toBe(false);
    expect(
      AgentActivitySummarySchema.safeParse(makeSummary({ plugins: { needsInput: -1 } })).success,
    ).toBe(false);
    expect(AgentActivitySummarySchema.safeParse(makeSummary({ stoppableCount: -1 })).success).toBe(
      false,
    );
  });

  it("stays non-strict so newer wire fields never break older readers", () => {
    expect(findStrictObjectPaths(AgentActivitySummarySchema)).toEqual([]);
    expect(findStrictObjectPaths(AgentActivityStopRequestMessageSchema)).toEqual([]);
    expect(findStrictObjectPaths(AgentActivityStopResponseMessageSchema)).toEqual([]);

    const parsed = AgentActivitySummarySchema.parse({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 0, futureField: "ignored" },
      plugins: { running: 0, needsInput: 0, extra: 42 },
      stoppableCount: 1,
      extraTopLevel: true,
    });
    expect(parsed).toEqual(makeSummary({ delegated: { running: 1 }, stoppableCount: 1 }));
  });
});

describe("activity predicates", () => {
  it("returns false for null, undefined, and all-zero summaries", () => {
    for (const empty of [undefined, null, makeSummary()]) {
      expect(hasActiveDelegatedWork(empty)).toBe(false);
      expect(hasActivePluginWork(empty)).toBe(false);
      expect(hasActiveActivity(empty)).toBe(false);
      expect(hasActivityNeedsInput(empty)).toBe(false);
    }
  });

  it("detects each delegated activity counter independently", () => {
    expect(hasActiveDelegatedWork(makeSummary({ delegated: { running: 1 } }))).toBe(true);
    expect(hasActiveDelegatedWork(makeSummary({ delegated: { waitingCallbacks: 1 } }))).toBe(true);
    expect(hasActiveDelegatedWork(makeSummary({ delegated: { needsInput: 1 } }))).toBe(true);

    expect(hasActiveActivity(makeSummary({ delegated: { waitingCallbacks: 1 } }))).toBe(true);
    expect(hasActivityNeedsInput(makeSummary({ delegated: { running: 1 } }))).toBe(false);
    expect(hasActivityNeedsInput(makeSummary({ delegated: { needsInput: 1 } }))).toBe(true);
  });

  it("detects each plugin activity counter independently", () => {
    expect(hasActivePluginWork(makeSummary({ plugins: { running: 1 } }))).toBe(true);
    expect(hasActivePluginWork(makeSummary({ plugins: { needsInput: 1 } }))).toBe(true);
    expect(hasActiveDelegatedWork(makeSummary({ plugins: { running: 1 } }))).toBe(false);

    expect(hasActiveActivity(makeSummary({ plugins: { running: 1 } }))).toBe(true);
    expect(hasActivityNeedsInput(makeSummary({ plugins: { running: 1 } }))).toBe(false);
    expect(hasActivityNeedsInput(makeSummary({ plugins: { needsInput: 1 } }))).toBe(true);
  });

  it("does not treat stoppableCount alone as active work when all category counters are zero", () => {
    const onlyStoppable = makeSummary({ stoppableCount: 1 });
    expect(hasActiveDelegatedWork(onlyStoppable)).toBe(false);
    expect(hasActivePluginWork(onlyStoppable)).toBe(false);
    expect(hasActiveActivity(onlyStoppable)).toBe(false);
    expect(hasActivityNeedsInput(onlyStoppable)).toBe(false);
  });
});

describe("sameAgentActivitySummary", () => {
  it("handles undefined, null, identical references, and structural equality", () => {
    const a = makeSummary({
      delegated: { running: 1, needsInput: 2, waitingCallbacks: 3 },
      plugins: { running: 4, needsInput: 5 },
      stoppableCount: 6,
    });
    const b = makeSummary({
      delegated: { running: 1, needsInput: 2, waitingCallbacks: 3 },
      plugins: { running: 4, needsInput: 5 },
      stoppableCount: 6,
    });

    expect(sameAgentActivitySummary(undefined, undefined)).toBe(true);
    expect(sameAgentActivitySummary(null, undefined)).toBe(true);
    expect(sameAgentActivitySummary(a, a)).toBe(true);
    expect(sameAgentActivitySummary(a, b)).toBe(true);
    expect(sameAgentActivitySummary(a, undefined)).toBe(false);
    expect(sameAgentActivitySummary(undefined, a)).toBe(false);
  });

  it("detects differences in every single count field", () => {
    const base = makeSummary({
      delegated: { running: 1, needsInput: 1, waitingCallbacks: 1 },
      plugins: { running: 1, needsInput: 1 },
      stoppableCount: 1,
    });

    expect(
      sameAgentActivitySummary(base, {
        ...base,
        delegated: { ...base.delegated, running: 2 },
      }),
    ).toBe(false);
    expect(
      sameAgentActivitySummary(base, {
        ...base,
        delegated: { ...base.delegated, needsInput: 2 },
      }),
    ).toBe(false);
    expect(
      sameAgentActivitySummary(base, {
        ...base,
        delegated: { ...base.delegated, waitingCallbacks: 2 },
      }),
    ).toBe(false);
    expect(
      sameAgentActivitySummary(base, {
        ...base,
        plugins: { ...base.plugins, running: 2 },
      }),
    ).toBe(false);
    expect(
      sameAgentActivitySummary(base, {
        ...base,
        plugins: { ...base.plugins, needsInput: 2 },
      }),
    ).toBe(false);
    expect(sameAgentActivitySummary(base, { ...base, stoppableCount: 2 })).toBe(false);
  });
});

describe("wire compatibility and agent.activity.stop RPC", () => {
  it("parses legacy agent snapshots without activity and new snapshots with activity", () => {
    const legacyParsed = AgentSnapshotPayloadSchema.parse(BASE_AGENT_SNAPSHOT);
    expect(legacyParsed.activity).toBeUndefined();

    const activity = makeSummary({
      delegated: { running: 1, waitingCallbacks: 1 },
      plugins: { running: 2 },
      stoppableCount: 3,
    });
    const withActivity = AgentSnapshotPayloadSchema.parse({
      ...BASE_AGENT_SNAPSHOT,
      activity,
    });
    expect(withActivity.activity).toEqual(activity);
  });

  it("keeps snapshots with activity readable by older clients that do not know the field", () => {
    const legacyClientSchema = z.object({
      id: z.string(),
      status: z.string(),
    });
    const wirePayload = AgentSnapshotPayloadSchema.parse({
      ...BASE_AGENT_SNAPSHOT,
      activity: makeSummary({ delegated: { running: 1 }, stoppableCount: 1 }),
    });
    expect(legacyClientSchema.parse(wirePayload)).toEqual({
      id: "agent-1",
      status: "idle",
    });
  });

  it("keeps agentActivity and agentActivityStop feature flags optional on ServerInfoStatusPayloadSchema", () => {
    const legacyFeatures = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "server-1",
      features: {},
    });
    expect(legacyFeatures.features?.agentActivity).toBeUndefined();
    expect(legacyFeatures.features?.agentActivityStop).toBeUndefined();

    const enabledFeatures = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "server-1",
      features: {
        agentActivity: true,
        agentActivityStop: true,
      },
    });
    expect(enabledFeatures.features?.agentActivity).toBe(true);
    expect(enabledFeatures.features?.agentActivityStop).toBe(true);
  });

  it("validates agent.activity.stop.request and agent.activity.stop.response in session unions", () => {
    for (const scope of ["all", "delegated", "plugins"] as const) {
      expect(
        SessionInboundMessageSchema.parse({
          type: "agent.activity.stop.request",
          requestId: "req-1",
          agentId: "agent-1",
          scope,
        }),
      ).toMatchObject({
        type: "agent.activity.stop.request",
        requestId: "req-1",
        agentId: "agent-1",
        scope,
      });
    }

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.activity.stop.request",
        requestId: "req-2",
        agentId: "agent-1",
        scope: "plugins",
        pluginId: "paseo-bg-shell",
        itemId: "task-1",
      }),
    ).toMatchObject({
      pluginId: "paseo-bg-shell",
      itemId: "task-1",
    });

    expect(
      SessionInboundMessageSchema.safeParse({
        type: "agent.activity.stop.request",
        requestId: "req-3",
        agentId: "agent-1",
        scope: "unknown",
      }).success,
    ).toBe(false);

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.activity.stop.response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          stoppedCount: 2,
          failedCount: 0,
          error: null,
        },
      }),
    ).toMatchObject({
      type: "agent.activity.stop.response",
      payload: {
        stoppedCount: 2,
        failedCount: 0,
        error: null,
      },
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.activity.stop.response",
        payload: {
          requestId: "req-2",
          agentId: "agent-1",
          stoppedCount: 1,
          failedCount: 1,
          error: "plugin timeout",
        },
      }),
    ).toMatchObject({
      payload: {
        stoppedCount: 1,
        failedCount: 1,
        error: "plugin timeout",
      },
    });

    expect(
      SessionOutboundMessageSchema.safeParse({
        type: "agent.activity.stop.response",
        payload: {
          requestId: "req-3",
          agentId: "agent-1",
          stoppedCount: -1,
          failedCount: 0,
          error: null,
        },
      }).success,
    ).toBe(false);
  });
});
