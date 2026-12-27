import { describe, expect, it } from "vitest";
import type { AgentActivitySummary } from "./agent-activity.js";
import {
  deriveAgentStateBucket,
  getAgentStatusPriority,
  getWorkspaceStateBucketPriority,
  hasNeedsInput,
  isAgentRunning,
  isOwnTurnRunning,
} from "./agent-state-bucket.js";

function makeActivity(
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

describe("deriveAgentStateBucket", () => {
  it("shows idle agents with background work as running while preserving attention precedence", () => {
    const backgroundWork = { count: 1 };
    expect(
      deriveAgentStateBucket({
        status: "idle",
        backgroundWork,
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("running");
    expect(
      deriveAgentStateBucket({ status: "idle", backgroundWork, attentionReason: "permission" }),
    ).toBe("needs_input");
    expect(deriveAgentStateBucket({ status: "error", backgroundWork })).toBe("running");
    expect(
      deriveAgentStateBucket({
        status: "error",
        backgroundWork,
        requiresAttention: true,
        attentionReason: "error",
      }),
    ).toBe("failed");
    expect(deriveAgentStateBucket({ status: "idle", backgroundWork: { count: 0 } })).toBe("done");
  });
  it("keeps passive background work visible without changing agent status or priority", () => {
    const passive = { status: "idle", backgroundWork: { count: 1, runningCount: 0 } } as const;
    expect(deriveAgentStateBucket(passive)).toBe("done");
    expect(deriveAgentStateBucket({ ...passive, requiresAttention: true })).toBe("attention");
    expect(deriveAgentStateBucket({ ...passive, status: "running" })).toBe("running");
    expect(getAgentStatusPriority(passive)).toBe(getAgentStatusPriority({ status: "idle" }));
    expect(
      deriveAgentStateBucket({ ...passive, backgroundWork: { count: 2, runningCount: 1 } }),
    ).toBe("running");
  });

  it("prioritizes pending permissions as needs_input", () => {
    expect(
      deriveAgentStateBucket({
        status: "idle",
        pendingPermissionCount: 1,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("needs_input");
  });

  it("keeps legacy permission attention in needs_input", () => {
    expect(
      deriveAgentStateBucket({
        status: "idle",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "permission",
      }),
    ).toBe("needs_input");
  });

  it("prioritizes error attention before running status", () => {
    expect(
      deriveAgentStateBucket({
        status: "running",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "error",
      }),
    ).toBe("failed");
  });

  it("treats an errored agent whose error was read as done", () => {
    expect(
      deriveAgentStateBucket({
        status: "error",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("done");
  });

  it("treats an errored agent with unread error attention as failed", () => {
    expect(
      deriveAgentStateBucket({
        status: "error",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "error",
      }),
    ).toBe("failed");
  });

  it("treats unread finished agents as attention", () => {
    expect(
      deriveAgentStateBucket({
        status: "idle",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("attention");
  });

  it("does not count initializing agents as running for workspace buckets", () => {
    expect(
      deriveAgentStateBucket({
        status: "initializing",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      }),
    ).toBe("done");
  });
});

describe("getWorkspaceStateBucketPriority", () => {
  it("orders active buckets before done", () => {
    expect(
      ["done", "attention", "running", "failed", "needs_input"].sort(
        (left, right) =>
          getWorkspaceStateBucketPriority(left) - getWorkspaceStateBucketPriority(right),
      ),
    ).toEqual(["needs_input", "failed", "running", "attention", "done"]);
  });
});

describe("getAgentStatusPriority", () => {
  it("keeps initializing agents ahead of completed agents in agent lists", () => {
    expect(getAgentStatusPriority({ status: "initializing" })).toBeLessThan(
      getAgentStatusPriority({ status: "idle" }),
    );
  });

  it("prioritizes pending permissions before errors and running agents", () => {
    const permission = getAgentStatusPriority({ status: "running", pendingPermissionCount: 1 });
    expect(permission).toBeLessThan(
      getAgentStatusPriority({
        status: "error",
        pendingPermissionCount: 0,
        requiresAttention: true,
        attentionReason: "error",
      }),
    );
    expect(permission).toBeLessThan(
      getAgentStatusPriority({ status: "running", pendingPermissionCount: 0 }),
    );
  });

  it("ranks an errored agent with a read error alongside completed agents", () => {
    expect(getAgentStatusPriority({ status: "error", requiresAttention: false })).toBe(
      getAgentStatusPriority({ status: "idle" }),
    );
  });

  it("elevates needs_input and running consistently when activity is present", () => {
    const delegatedNeedsInput = makeActivity({ delegated: { needsInput: 1 } });
    const pluginNeedsInput = makeActivity({ plugins: { needsInput: 1 } });
    const delegatedRunning = makeActivity({ delegated: { running: 1 } });
    const waitingCallback = makeActivity({ delegated: { waitingCallbacks: 1 } });
    const pluginRunning = makeActivity({ plugins: { running: 1 } });
    const emptyActivity = makeActivity();

    // needs_input outranks unread error and running
    expect(
      deriveAgentStateBucket({
        status: "error",
        requiresAttention: true,
        attentionReason: "error",
        activity: delegatedNeedsInput,
      }),
    ).toBe("needs_input");
    expect(
      deriveAgentStateBucket({
        status: "idle",
        activity: pluginNeedsInput,
      }),
    ).toBe("needs_input");
    expect(
      getAgentStatusPriority({
        status: "error",
        requiresAttention: true,
        attentionReason: "error",
        activity: delegatedNeedsInput,
      }),
    ).toBe(0);
    expect(getAgentStatusPriority({ status: "idle", activity: pluginNeedsInput })).toBe(0);

    // running activity elevates idle/finished/read-error to running, but yields to unread error
    for (const runningActivity of [delegatedRunning, waitingCallback, pluginRunning]) {
      expect(
        deriveAgentStateBucket({
          status: "idle",
          requiresAttention: true,
          attentionReason: "finished",
          activity: runningActivity,
        }),
      ).toBe("running");
      expect(deriveAgentStateBucket({ status: "error", activity: runningActivity })).toBe(
        "running",
      );
      expect(
        deriveAgentStateBucket({
          status: "error",
          requiresAttention: true,
          attentionReason: "error",
          activity: runningActivity,
        }),
      ).toBe("failed");
      expect(getAgentStatusPriority({ status: "idle", activity: runningActivity })).toBe(2);
      expect(getAgentStatusPriority({ status: "idle", activity: runningActivity })).toBeLessThan(
        getAgentStatusPriority({ status: "initializing" }),
      );
    }

    // zeroed activity leaves idle state and priority untouched
    expect(deriveAgentStateBucket({ status: "idle", activity: emptyActivity })).toBe("done");
    expect(getAgentStatusPriority({ status: "idle", activity: emptyActivity })).toBe(
      getAgentStatusPriority({ status: "idle" }),
    );
  });
});

describe("isAgentRunning, isOwnTurnRunning, and hasNeedsInput", () => {
  it("distinguishes own-turn running from delegated/plugin/background running", () => {
    const delegatedRunning = makeActivity({ delegated: { running: 1 } });
    const waitingCallback = makeActivity({ delegated: { waitingCallbacks: 1 } });
    const pluginRunning = makeActivity({ plugins: { running: 1 } });

    expect(isAgentRunning({ status: "running" })).toBe(true);
    expect(isAgentRunning({ status: "idle", activity: delegatedRunning })).toBe(true);
    expect(isAgentRunning({ status: "idle", activity: waitingCallback })).toBe(true);
    expect(isAgentRunning({ status: "idle", activity: pluginRunning })).toBe(true);
    expect(isAgentRunning({ status: "idle", activity: makeActivity() })).toBe(false);
    expect(
      isAgentRunning({ status: "idle", activity: makeActivity({ delegated: { needsInput: 1 } }) }),
    ).toBe(false);

    expect(isOwnTurnRunning({ status: "running" })).toBe(true);
    expect(isOwnTurnRunning({ status: "idle", isTurnActive: true })).toBe(true);
    expect(isOwnTurnRunning({ status: "idle", isTurnActive: false })).toBe(false);
    expect(isOwnTurnRunning({ status: "idle" })).toBe(false);
    expect(isOwnTurnRunning({ status: null })).toBe(false);
  });

  it("checks local permissions, legacy permission attention, and activity needsInput", () => {
    expect(hasNeedsInput({ pendingPermissionCount: 1 })).toBe(true);
    expect(hasNeedsInput({ attentionReason: "permission" })).toBe(true);
    expect(hasNeedsInput({ activity: makeActivity({ delegated: { needsInput: 1 } }) })).toBe(true);
    expect(hasNeedsInput({ activity: makeActivity({ plugins: { needsInput: 1 } }) })).toBe(true);
    expect(hasNeedsInput({ activity: makeActivity({ delegated: { running: 1 } }) })).toBe(false);
    expect(hasNeedsInput({})).toBe(false);
  });
});
