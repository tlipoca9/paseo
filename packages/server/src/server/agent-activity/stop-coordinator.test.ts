import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { AgentRunCancellationResult } from "../agent/agent-manager.js";
import type { AgentPromptSource } from "../agent/agent-messages/index.js";
import type { PluginActivityEntrySnapshot } from "./graph.js";
import { createStopCoordinator } from "./stop-coordinator.js";

const silentLogger = pino({ level: "silent" });

interface HarnessOptions {
  descendantsByAgent?: Record<string, readonly string[]>;
  runningAgentIds?: readonly string[];
  cancelResults?: Record<string, AgentRunCancellationResult | Error>;
  queuedByRecipient?: Record<string, readonly AgentPromptSource[]>;
  pluginEntriesByAgent?: Record<string, readonly PluginActivityEntrySnapshot[]>;
  pluginStopHandlers?: Record<string, () => Promise<void> | void>;
  omitStopPluginActivity?: boolean;
  localServerId?: string;
}

function createHarness(options: HarnessOptions = {}) {
  const callOrder: string[] = [];
  const clearedDeferred: string[] = [];
  const canceledAgents: string[] = [];
  const withdrawnRecords: Array<{ recipientId: string; source: AgentPromptSource }> = [];
  const stoppedPlugins: Array<{ pluginId: string; agentId: string; itemId?: string }> = [];

  const running = new Set(options.runningAgentIds ?? []);
  const queued = new Map<string, AgentPromptSource[]>(
    Object.entries(options.queuedByRecipient ?? {}).map(([recipientId, items]) => [
      recipientId,
      [...items],
    ]),
  );

  const withdrawPending = vi.fn(
    (recipientId: string, matches: (source: AgentPromptSource) => boolean): number => {
      callOrder.push(`withdraw:${recipientId}`);
      const inbox = queued.get(recipientId);
      if (!inbox || inbox.length === 0) return 0;
      const kept: AgentPromptSource[] = [];
      let count = 0;
      for (const source of inbox) {
        if (matches(source)) {
          withdrawnRecords.push({ recipientId, source });
          count += 1;
        } else {
          kept.push(source);
        }
      }
      queued.set(recipientId, kept);
      return count;
    },
  );

  const cancelAgentRun = vi.fn(async (agentId: string): Promise<AgentRunCancellationResult> => {
    callOrder.push(`cancel:${agentId}`);
    canceledAgents.push(agentId);
    const configured = options.cancelResults?.[agentId];
    if (configured instanceof Error) {
      throw configured;
    }
    if (configured) {
      if (configured.status === "settled") {
        running.delete(agentId);
      }
      return configured;
    }
    if (!running.has(agentId)) {
      return { status: "not_running" };
    }
    running.delete(agentId);
    return { status: "settled" };
  });

  const stopPluginActivity = options.omitStopPluginActivity
    ? undefined
    : vi.fn(async (pluginId: string, agentId: string, itemId?: string) => {
        callOrder.push(`plugin:${pluginId}:${itemId ?? "*"}`);
        stoppedPlugins.push({ pluginId, agentId, itemId });
        const key = `${pluginId}:${itemId ?? "*"}`;
        const handler = options.pluginStopHandlers?.[key];
        if (handler) {
          await handler();
        }
      });

  const coordinator = createStopCoordinator({
    getSameWorkspaceDescendantIds: (agentId) => new Set(options.descendantsByAgent?.[agentId] ?? []),
    clearDeferredFinish: (agentId) => {
      callOrder.push(`clearDeferred:${agentId}`);
      clearedDeferred.push(agentId);
    },
    listPluginEntriesForAgent: (agentId) => options.pluginEntriesByAgent?.[agentId] ?? [],
    agentManager: {
      hasInFlightRun: (agentId) => running.has(agentId),
      cancelAgentRun,
    },
    agentMessages: () => ({ withdrawPending }),
    stopPluginActivity,
    localServerId: options.localServerId ?? "srv-local",
    logger: silentLogger,
  });

  return {
    coordinator,
    callOrder,
    clearedDeferred,
    canceledAgents,
    withdrawnRecords,
    stoppedPlugins,
    queued,
    withdrawPending,
    cancelAgentRun,
    stopPluginActivity,
  };
}

describe("StopCoordinator", () => {
  it("clears deferredFinish on target and same-WS descendants BEFORE withdrawing messages or cancelling runs", async () => {
    const h = createHarness({
      descendantsByAgent: { parent: ["child-1", "grandchild-1"] },
      runningAgentIds: ["child-1", "grandchild-1"],
      queuedByRecipient: {
        "child-1": [{ kind: "agent-message", agentId: "parent" }],
      },
    });

    const result = await h.coordinator.stopActivity({
      agentId: "parent",
      scope: "delegated",
    });

    expect(result).toEqual({ agentId: "parent", stoppedCount: 2, failedCount: 0 });
    expect(h.clearedDeferred).toEqual(["parent", "child-1", "grandchild-1"]);

    const lastClearIdx = Math.max(
      h.callOrder.indexOf("clearDeferred:parent"),
      h.callOrder.indexOf("clearDeferred:child-1"),
      h.callOrder.indexOf("clearDeferred:grandchild-1"),
    );
    const firstWithdrawIdx = h.callOrder.findIndex((step) => step.startsWith("withdraw:"));
    const firstCancelIdx = h.callOrder.findIndex((step) => step.startsWith("cancel:"));

    expect(lastClearIdx).toBeGreaterThanOrEqual(0);
    expect(firstWithdrawIdx).toBeGreaterThan(lastClearIdx);
    expect(firstCancelIdx).toBeGreaterThan(firstWithdrawIdx);
  });

  it("cancels running same-WS multi-level descendants and withdraws queued prompts on idle descendants without double-counting", async () => {
    const h = createHarness({
      descendantsByAgent: {
        parent: ["child-running", "grandchild-running", "child-idle-queued", "child-idle-clean"],
      },
      runningAgentIds: ["child-running", "grandchild-running"],
      queuedByRecipient: {
        // Running child ALSO has 2 queued prompts -> still counts as 1 stoppable descendant (aligned with graph.ts stoppableCount)
        "child-running": [
          { kind: "agent-message", agentId: "parent" },
          { kind: "agent-notification", agentId: "grandchild-running", event: "finished" },
        ],
        // Idle child has 2 queued prompts -> counts as 1 stoppable descendant
        "child-idle-queued": [
          { kind: "agent-message", agentId: "parent" },
          { kind: "agent-message", agentId: "child-running", serverId: "srv-local" },
        ],
        // Target parent has a queued notification from its same-WS subtree
        parent: [
          { kind: "agent-notification", agentId: "child-running", event: "finished" },
        ],
      },
    });

    const result = await h.coordinator.stopActivity({
      agentId: "parent",
      scope: "delegated",
    });

    expect(result).toEqual({ agentId: "parent", stoppedCount: 3, failedCount: 0 });
    expect(h.canceledAgents.sort()).toEqual(["child-running", "grandchild-running"]);
    expect(h.queued.get("child-running")).toEqual([]);
    expect(h.queued.get("child-idle-queued")).toEqual([]);
    expect(h.queued.get("parent")).toEqual([]);
  });

  it("never touches cross-WS, detached, remote-server, or change-request queued messages", async () => {
    const h = createHarness({
      descendantsByAgent: { parent: ["child-same-ws"] },
      runningAgentIds: ["child-same-ws", "cross-ws-child", "detached-child"],
      queuedByRecipient: {
        "child-same-ws": [
          { kind: "agent-message", agentId: "parent" },
          { kind: "agent-message", agentId: "cross-ws-child" },
          { kind: "agent-message", agentId: "parent", serverId: "srv-remote" },
          { kind: "change-request-update", url: "https://example.com/pr/1" },
        ],
        "cross-ws-child": [{ kind: "agent-message", agentId: "parent" }],
        "detached-child": [{ kind: "agent-message", agentId: "parent" }],
        parent: [
          { kind: "agent-notification", agentId: "child-same-ws", event: "finished" },
          { kind: "agent-notification", agentId: "cross-ws-child", event: "finished" },
          { kind: "agent-notification", agentId: "detached-child", event: "finished" },
          {
            kind: "agent-notification",
            agentId: "child-same-ws",
            serverId: "srv-remote",
            event: "finished",
          },
          { kind: "agent-message", agentId: "parent" },
        ],
      },
    });

    const result = await h.coordinator.stopActivity({
      agentId: "parent",
      scope: "delegated",
    });

    expect(result).toEqual({ agentId: "parent", stoppedCount: 1, failedCount: 0 });
    expect(h.canceledAgents).toEqual(["child-same-ws"]);
    // Non-subtree messages remain intact on child-same-ws
    expect(h.queued.get("child-same-ws")).toEqual([
      { kind: "agent-message", agentId: "cross-ws-child" },
      { kind: "agent-message", agentId: "parent", serverId: "srv-remote" },
      { kind: "change-request-update", url: "https://example.com/pr/1" },
    ]);
    // Cross-WS and detached children were never touched
    expect(h.queued.get("cross-ws-child")).toEqual([{ kind: "agent-message", agentId: "parent" }]);
    expect(h.queued.get("detached-child")).toEqual([{ kind: "agent-message", agentId: "parent" }]);
    // On parent, only the local same-WS child notification was withdrawn
    expect(h.queued.get("parent")).toEqual([
      { kind: "agent-notification", agentId: "cross-ws-child", event: "finished" },
      { kind: "agent-notification", agentId: "detached-child", event: "finished" },
      {
        kind: "agent-notification",
        agentId: "child-same-ws",
        serverId: "srv-remote",
        event: "finished",
      },
      { kind: "agent-message", agentId: "parent" },
    ]);
  });

  it("isolates delegated cancellation failures (refused / thrown) while still stopping remaining descendants", async () => {
    const h = createHarness({
      descendantsByAgent: {
        parent: ["child-ok", "child-refused", "child-throws", "child-settled-race"],
      },
      runningAgentIds: ["child-ok", "child-refused", "child-throws", "child-settled-race"],
      cancelResults: {
        "child-ok": { status: "settled" },
        "child-refused": { status: "refused" },
        "child-throws": new Error("transport exploded"),
        "child-settled-race": { status: "not_running" },
      },
    });

    const result = await h.coordinator.stopActivity({
      agentId: "parent",
      scope: "delegated",
    });

    expect(result).toEqual({ agentId: "parent", stoppedCount: 1, failedCount: 2 });
    expect(h.canceledAgents.sort()).toEqual([
      "child-ok",
      "child-refused",
      "child-settled-race",
      "child-throws",
    ]);
  });

  it("stops only stoppable plugin entries matching optional pluginId/itemId and isolates per-item failures", async () => {
    const entries: PluginActivityEntrySnapshot[] = [
      {
        pluginId: "bg-shell",
        id: "task-1",
        agentId: "parent",
        state: "running",
        wakesAgent: true,
        hasStopHandler: true,
      },
      {
        pluginId: "bg-shell",
        id: "task-2",
        agentId: "parent",
        state: "running",
        wakesAgent: false,
        hasStopHandler: true,
      },
      {
        pluginId: "bg-shell",
        id: "no-stop",
        agentId: "parent",
        state: "running",
        wakesAgent: false,
        hasStopHandler: false,
      },
      {
        pluginId: "other-plugin",
        id: "job-1",
        agentId: "parent",
        state: "needs_input",
        wakesAgent: false,
        hasStopHandler: true,
      },
    ];

    // 1. Exact (pluginId, itemId) filter on non-waking entry does not clear deferredFinish
    const hFiltered = createHarness({
      descendantsByAgent: { parent: ["child-1"] },
      runningAgentIds: ["child-1"],
      pluginEntriesByAgent: { parent: entries },
    });
    const filteredResult = await hFiltered.coordinator.stopActivity({
      agentId: "parent",
      scope: "plugins",
      pluginId: "bg-shell",
      itemId: "task-2",
    });
    expect(filteredResult).toEqual({ agentId: "parent", stoppedCount: 1, failedCount: 0 });
    expect(hFiltered.stoppedPlugins).toEqual([
      { pluginId: "bg-shell", agentId: "parent", itemId: "task-2" },
    ]);
    expect(hFiltered.canceledAgents).toEqual([]);
    expect(hFiltered.clearedDeferred).toEqual([]);

    // 2. Batch plugin stop with 1 failure + 2 successes + waking entry clears deferredFinish first
    const hBatch = createHarness({
      pluginEntriesByAgent: { parent: entries },
      pluginStopHandlers: {
        "bg-shell:task-2": () => {
          throw new Error("kill failed");
        },
      },
    });
    const batchResult = await hBatch.coordinator.stopActivity({
      agentId: "parent",
      scope: "plugins",
    });
    expect(batchResult).toEqual({ agentId: "parent", stoppedCount: 2, failedCount: 1 });
    expect(hBatch.clearedDeferred).toEqual(["parent"]);
    expect(hBatch.callOrder[0]).toBe("clearDeferred:parent");
    expect(
      hBatch.stoppedPlugins.map((entry) => `${entry.pluginId}:${entry.itemId}`).sort(),
    ).toEqual(["bg-shell:task-1", "bg-shell:task-2", "other-plugin:job-1"]);

    // 3. Plugin-id-only filter
    const hByPlugin = createHarness({
      pluginEntriesByAgent: { parent: entries },
    });
    const byPluginResult = await hByPlugin.coordinator.stopActivity({
      agentId: "parent",
      scope: "plugins",
      pluginId: "other-plugin",
    });
    expect(byPluginResult).toEqual({ agentId: "parent", stoppedCount: 1, failedCount: 0 });
    expect(hByPlugin.stoppedPlugins).toEqual([
      { pluginId: "other-plugin", agentId: "parent", itemId: "job-1" },
    ]);
  });

  it("reports failures when stopPluginActivity is unavailable for matched plugin entries", async () => {
    const h = createHarness({
      omitStopPluginActivity: true,
      pluginEntriesByAgent: {
        parent: [
          {
            pluginId: "bg-shell",
            id: "task-1",
            agentId: "parent",
            state: "running",
            hasStopHandler: true,
          },
          {
            pluginId: "bg-shell",
            id: "task-2",
            agentId: "parent",
            state: "running",
            hasStopHandler: true,
          },
        ],
      },
    });

    const result = await h.coordinator.stopActivity({
      agentId: "parent",
      scope: "plugins",
    });
    expect(result).toEqual({ agentId: "parent", stoppedCount: 0, failedCount: 2 });
  });

  it("combines delegated and plugin stops cleanly for scope='all' with mixed partial failures", async () => {
    const h = createHarness({
      descendantsByAgent: { parent: ["child-ok", "child-fail"] },
      runningAgentIds: ["child-ok", "child-fail"],
      cancelResults: {
        "child-ok": { status: "settled" },
        "child-fail": { status: "refused" },
      },
      pluginEntriesByAgent: {
        parent: [
          {
            pluginId: "bg-shell",
            id: "task-ok",
            agentId: "parent",
            state: "running",
            wakesAgent: true,
            hasStopHandler: true,
          },
          {
            pluginId: "bg-shell",
            id: "task-fail",
            agentId: "parent",
            state: "running",
            hasStopHandler: true,
          },
        ],
      },
      pluginStopHandlers: {
        "bg-shell:task-fail": async () => {
          throw new Error("timeout");
        },
      },
    });

    const result = await h.coordinator.stopActivity({
      agentId: "parent",
      scope: "all",
    });

    expect(result).toEqual({ agentId: "parent", stoppedCount: 2, failedCount: 2 });
    expect(h.clearedDeferred).toEqual(["parent", "child-ok", "child-fail"]);
  });
});
