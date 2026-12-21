import { beforeEach, describe, expect, it } from "vitest";
import {
  clearTimelineJump,
  publishActiveTimelinePromptSeq,
  requestTimelineJump,
  useTimelineJumpIntentStore,
} from "./timeline-jump-intent-store";

describe("timeline-jump-intent-store", () => {
  beforeEach(() => {
    useTimelineJumpIntentStore.getState().reset();
  });

  it("queues a jump intent per agent and clears only matching request ids", () => {
    const first = requestTimelineJump({
      serverId: "srv-1",
      agentId: "agent-1",
      seq: 42,
    });
    expect(first).toMatchObject({
      serverId: "srv-1",
      agentId: "agent-1",
      seq: 42,
    });

    const second = requestTimelineJump({
      serverId: "srv-1",
      agentId: "agent-1",
      seq: 84,
    });
    expect(second.requestId).toBeGreaterThan(first.requestId);

    // Clearing a stale request id must not wipe the newer jump.
    clearTimelineJump("srv-1", "agent-1", first.requestId);
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["srv-1:agent-1"]).toEqual(second);

    clearTimelineJump("srv-1", "agent-1", second.requestId);
    expect(useTimelineJumpIntentStore.getState().pendingByAgent["srv-1:agent-1"]).toBeUndefined();
  });

  it("publishes active prompt seq per server and agent", () => {
    publishActiveTimelinePromptSeq("srv-1", "agent-a", 12);
    publishActiveTimelinePromptSeq("srv-1", "agent-b", 30);

    expect(useTimelineJumpIntentStore.getState().activePromptSeqByAgent["srv-1:agent-a"]).toBe(12);
    expect(useTimelineJumpIntentStore.getState().activePromptSeqByAgent["srv-1:agent-b"]).toBe(30);

    publishActiveTimelinePromptSeq("srv-1", "agent-a", null);
    expect(useTimelineJumpIntentStore.getState().activePromptSeqByAgent["srv-1:agent-a"]).toBeNull();
  });
});
