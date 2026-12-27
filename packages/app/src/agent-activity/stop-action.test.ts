import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import { i18n } from "@/i18n/i18next";
import {
  canShowStopActivityControl,
  createStopAgentActivityController,
  formatStopActivityAccessibilityLabel,
  formatStopActivityError,
  formatStopActivityFailure,
  requestStopAgentActivity,
  resolveStoppableActivityCount,
  type StopAgentActivityClient,
} from "./stop-action";

function makeActivity(overrides: Partial<AgentActivitySummary> = {}): AgentActivitySummary {
  return {
    delegated: {
      running: 0,
      needsInput: 0,
      waitingCallbacks: 0,
      ...overrides.delegated,
    },
    plugins: {
      running: 0,
      needsInput: 0,
      ...overrides.plugins,
    },
    stoppableCount: overrides.stoppableCount ?? 0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("agent-activity stop-action", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  describe("visibility gating", () => {
    it("shows only when idle own turn, stoppableCount > 0, and server supports agentActivityStop", () => {
      const idleWithStoppable = {
        status: "idle" as const,
        turn: { phase: "idle" as const },
        activity: makeActivity({
          delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
          stoppableCount: 2,
        }),
      };

      expect(
        resolveStoppableActivityCount({
          agent: idleWithStoppable,
          supportsAgentActivityStop: true,
        }),
      ).toBe(2);
      expect(
        canShowStopActivityControl({
          agent: idleWithStoppable,
          supportsAgentActivityStop: true,
        }),
      ).toBe(true);
    });

    it("hides when server does not advertise agentActivityStop", () => {
      expect(
        canShowStopActivityControl({
          agent: {
            status: "idle",
            turn: { phase: "idle" },
            activity: makeActivity({ stoppableCount: 3 }),
          },
          supportsAgentActivityStop: false,
        }),
      ).toBe(false);
    });

    it("hides when the parent agent's own turn is running via status or turn.phase or isTurnActive", () => {
      const activity = makeActivity({ stoppableCount: 2 });

      expect(
        canShowStopActivityControl({
          agent: { status: "running", turn: { phase: "idle" }, activity },
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);

      expect(
        canShowStopActivityControl({
          agent: { status: "idle", turn: { phase: "open" }, activity },
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);

      expect(
        canShowStopActivityControl({
          agent: { status: "idle", isTurnActive: true, activity },
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);
    });

    it("hides when stoppableCount is 0, missing, negative, non-finite, or agent is archived/missing", () => {
      expect(
        canShowStopActivityControl({
          agent: null,
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);

      expect(
        canShowStopActivityControl({
          agent: { status: "idle", turn: { phase: "idle" }, activity: undefined },
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);

      expect(
        canShowStopActivityControl({
          agent: {
            status: "idle",
            turn: { phase: "idle" },
            activity: makeActivity({
              delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
              stoppableCount: 0,
            }),
          },
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);

      expect(
        resolveStoppableActivityCount({
          agent: {
            status: "idle",
            turn: { phase: "idle" },
            activity: makeActivity({ stoppableCount: Number.NaN }),
          },
          supportsAgentActivityStop: true,
        }),
      ).toBe(0);

      expect(
        canShowStopActivityControl({
          agent: {
            status: "idle",
            turn: { phase: "idle" },
            archivedAt: new Date(),
            activity: makeActivity({ stoppableCount: 1 }),
          },
          supportsAgentActivityStop: true,
        }),
      ).toBe(false);
    });
  });

  describe("localized labels and error formatters", () => {
    it("formats singular, plural, and stopping accessibility labels across locales", async () => {
      expect(formatStopActivityAccessibilityLabel(1, false)).toBe("Stop 1 active task");
      expect(formatStopActivityAccessibilityLabel(3, false)).toBe("Stop 3 active tasks");
      expect(formatStopActivityAccessibilityLabel(3, true)).toBe("Stopping…");

      await i18n.changeLanguage("zh-CN");
      expect(formatStopActivityAccessibilityLabel(1, false)).toBe("停止 1 个活跃任务");
      expect(formatStopActivityAccessibilityLabel(3, false)).toBe("停止 3 个活跃任务");
      expect(formatStopActivityAccessibilityLabel(3, true)).toBe("正在停止…");
    });

    it("formats partial and total failure messages cleanly", async () => {
      expect(formatStopActivityFailure({ stoppedCount: 2, failedCount: 0 })).toBeNull();
      expect(formatStopActivityFailure({ stoppedCount: 2, failedCount: 1 })).toBe(
        "Stopped 2, but 1 could not be stopped.",
      );
      expect(formatStopActivityFailure({ stoppedCount: 0, failedCount: 1 })).toBe(
        "Could not stop 1 active task.",
      );
      expect(formatStopActivityFailure({ stoppedCount: 0, failedCount: 3 })).toBe(
        "Could not stop 3 active tasks.",
      );

      await i18n.changeLanguage("zh-CN");
      expect(formatStopActivityFailure({ stoppedCount: 2, failedCount: 1 })).toBe(
        "已停止 2 项，另有 1 项无法停止。",
      );
      expect(formatStopActivityFailure({ stoppedCount: 0, failedCount: 1 })).toBe(
        "无法停止 1 个活跃任务。",
      );
      expect(formatStopActivityFailure({ stoppedCount: 0, failedCount: 3 })).toBe(
        "无法停止 3 个活跃任务。",
      );
    });

    it("formats thrown errors with and without a reason message", async () => {
      expect(formatStopActivityError(new Error("RPC timed out"))).toBe(
        "Could not stop active work: RPC timed out",
      );
      expect(formatStopActivityError(new Error("   "))).toBe("Could not stop active work.");
      expect(formatStopActivityError(null)).toBe("Could not stop active work.");

      await i18n.changeLanguage("zh-CN");
      expect(formatStopActivityError(new Error("主机断开连接"))).toBe(
        "无法停止活跃任务：主机断开连接",
      );
      expect(formatStopActivityError(undefined)).toBe("无法停止活跃任务。");
    });
  });

  describe("requestStopAgentActivity", () => {
    it("defaults scope to 'all' and returns stopped without reporting errors on success", async () => {
      const stopAgentActivity = vi.fn().mockResolvedValue({
        agentId: "agent-parent",
        stoppedCount: 2,
        failedCount: 0,
      });
      const reportError = vi.fn();

      const outcome = await requestStopAgentActivity(
        { agentId: "agent-parent" },
        {
          getClient: () => ({ stopAgentActivity }),
          reportError,
        },
      );

      expect(stopAgentActivity).toHaveBeenCalledTimes(1);
      expect(stopAgentActivity).toHaveBeenCalledWith({
        agentId: "agent-parent",
        scope: "all",
      });
      expect(reportError).not.toHaveBeenCalled();
      expect(outcome).toEqual({
        status: "stopped",
        agentId: "agent-parent",
        stoppedCount: 2,
        failedCount: 0,
      });
    });

    it("forwards explicit scope and optional targeting parameters", async () => {
      const stopAgentActivity = vi.fn().mockResolvedValue({
        agentId: "agent-parent",
        stoppedCount: 1,
        failedCount: 0,
      });
      const reportError = vi.fn();

      await requestStopAgentActivity(
        {
          agentId: "agent-parent",
          scope: "plugins",
          pluginId: "paseo-bg-shell",
          itemId: "task-1",
          requestId: "req-9",
          timeout: 5000,
        },
        {
          getClient: () => ({ stopAgentActivity }),
          reportError,
        },
      );

      expect(stopAgentActivity).toHaveBeenCalledWith({
        agentId: "agent-parent",
        scope: "plugins",
        pluginId: "paseo-bg-shell",
        itemId: "task-1",
        requestId: "req-9",
        timeout: 5000,
      });
    });

    it("reports localized partial failure when stoppedCount > 0 and failedCount > 0", async () => {
      const stopAgentActivity = vi.fn().mockResolvedValue({
        agentId: "agent-parent",
        stoppedCount: 1,
        failedCount: 2,
      });
      const reportError = vi.fn();

      const outcome = await requestStopAgentActivity(
        { agentId: "agent-parent", scope: "all" },
        {
          getClient: () => ({ stopAgentActivity }),
          reportError,
        },
      );

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith("Stopped 1, but 2 could not be stopped.");
      expect(outcome).toEqual({
        status: "partial_failure",
        agentId: "agent-parent",
        stoppedCount: 1,
        failedCount: 2,
        errorMessage: "Stopped 1, but 2 could not be stopped.",
      });
    });

    it("reports localized failure when stoppedCount === 0 and failedCount > 0", async () => {
      const stopAgentActivity = vi.fn().mockResolvedValue({
        agentId: "agent-parent",
        stoppedCount: 0,
        failedCount: 1,
      });
      const reportError = vi.fn();

      const outcome = await requestStopAgentActivity(
        { agentId: "agent-parent", scope: "all" },
        {
          getClient: () => ({ stopAgentActivity }),
          reportError,
        },
      );

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith("Could not stop 1 active task.");
      expect(outcome).toEqual({
        status: "failed",
        agentId: "agent-parent",
        stoppedCount: 0,
        failedCount: 1,
        errorMessage: "Could not stop 1 active task.",
      });
    });

    it("reports localized error when client throws", async () => {
      const boom = new Error("Update the host to stop agent activity.");
      const stopAgentActivity = vi.fn().mockRejectedValue(boom);
      const reportError = vi.fn();

      const outcome = await requestStopAgentActivity(
        { agentId: "agent-parent" },
        {
          getClient: () => ({ stopAgentActivity }),
          reportError,
        },
      );

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith(
        "Could not stop active work: Update the host to stop agent activity.",
      );
      expect(outcome).toEqual({
        status: "error",
        agentId: "agent-parent",
        error: boom,
        errorMessage: "Could not stop active work: Update the host to stop agent activity.",
      });
    });

    it("reports localized host-disconnected error when client is unavailable", async () => {
      const reportError = vi.fn();

      const outcome = await requestStopAgentActivity(
        { agentId: "agent-parent" },
        {
          getClient: () => null,
          reportError,
        },
      );

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith(i18n.t("workspaceSetup.errors.hostDisconnected"));
      expect(outcome.status).toBe("error");
    });
  });

  describe("createStopAgentActivityController", () => {
    it("enters pending state, deduplicates concurrent stop clicks, and resets on completion", async () => {
      const pending = deferred<{ agentId: string; stoppedCount: number; failedCount: number }>();
      const stopAgentActivity = vi.fn().mockReturnValue(pending.promise);
      const reportError = vi.fn();
      const client: StopAgentActivityClient = { stopAgentActivity };

      const controller = createStopAgentActivityController("agent-parent", {
        getClient: () => client,
        reportError,
      });

      const states: boolean[] = [];
      const unsubscribe = controller.subscribe(() => {
        states.push(controller.getSnapshot().isStopping);
      });

      expect(controller.getSnapshot().isStopping).toBe(false);

      const first = controller.stop();
      const second = controller.stop();
      expect(first).toBe(second);
      expect(controller.getSnapshot().isStopping).toBe(true);
      expect(stopAgentActivity).toHaveBeenCalledTimes(1);

      pending.resolve({ agentId: "agent-parent", stoppedCount: 2, failedCount: 0 });
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(firstResult).toEqual({
        status: "stopped",
        agentId: "agent-parent",
        stoppedCount: 2,
        failedCount: 0,
      });
      expect(secondResult).toEqual(firstResult);
      expect(controller.getSnapshot().isStopping).toBe(false);
      expect(states).toEqual([true, false]);

      // Allows subsequent stop call after the first settles.
      stopAgentActivity.mockResolvedValueOnce({
        agentId: "agent-parent",
        stoppedCount: 1,
        failedCount: 0,
      });
      const thirdResult = await controller.stop({ scope: "delegated" });
      expect(stopAgentActivity).toHaveBeenCalledTimes(2);
      expect(stopAgentActivity).toHaveBeenLastCalledWith({
        agentId: "agent-parent",
        scope: "delegated",
      });
      expect(thirdResult.status).toBe("stopped");

      unsubscribe();
    });

    it("resets pending state after errors and suppresses notifications after dispose", async () => {
      const pending = deferred<{ agentId: string; stoppedCount: number; failedCount: number }>();
      const stopAgentActivity = vi.fn().mockReturnValue(pending.promise);
      const reportError = vi.fn();

      const controller = createStopAgentActivityController("agent-parent", {
        getClient: () => ({ stopAgentActivity }),
        reportError,
      });

      const listener = vi.fn();
      controller.subscribe(listener);

      const inFlight = controller.stop();
      expect(listener).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().isStopping).toBe(true);

      controller.dispose();
      pending.reject(new Error("Network error"));
      const outcome = await inFlight;

      expect(outcome.status).toBe("error");
      expect(reportError).toHaveBeenCalledWith("Could not stop active work: Network error");
      expect(controller.getSnapshot().isStopping).toBe(false);
      // Disposed listener must not receive post-dispose notifications.
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });
});
