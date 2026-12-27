import { afterEach, describe, expect, it } from "vitest";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import { i18n } from "@/i18n/i18next";
import {
  formatBulkCloseActiveWarning,
  formatCloseGuardBreakdown,
  inspectAgentCloseGuard,
  resolveArchiveSubagentConfirmation,
  resolveCloseAgentConfirmation,
} from "./close-guard";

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

describe("agent-activity close-guard", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  describe("inspectAgentCloseGuard", () => {
    it("returns needsConfirmation=false for idle, closed, error, initializing, or empty activity", () => {
      expect(inspectAgentCloseGuard(null).needsConfirmation).toBe(false);
      expect(inspectAgentCloseGuard(undefined).needsConfirmation).toBe(false);
      expect(inspectAgentCloseGuard({ status: "idle" }).needsConfirmation).toBe(false);
      expect(inspectAgentCloseGuard({ status: "initializing" }).needsConfirmation).toBe(false);
      expect(inspectAgentCloseGuard({ status: "error" }).needsConfirmation).toBe(false);
      expect(inspectAgentCloseGuard({ status: "closed" }).needsConfirmation).toBe(false);
      expect(
        inspectAgentCloseGuard({
          status: "idle",
          backgroundWork: { count: 0, runningCount: 0 },
          pendingPermissionCount: 0,
          activity: makeActivity(),
        }).needsConfirmation,
      ).toBe(false);
    });

    it("detects own turn, pending permissions, delegated work, plugin work, and provider background work", () => {
      expect(inspectAgentCloseGuard({ status: "running" })).toMatchObject({
        needsConfirmation: true,
        ownTurnRunning: true,
      });
      expect(inspectAgentCloseGuard({ status: "idle", isTurnActive: true })).toMatchObject({
        needsConfirmation: true,
        ownTurnRunning: true,
      });
      expect(
        inspectAgentCloseGuard({ status: "idle", pendingPermissionCount: 2 }),
      ).toMatchObject({
        needsConfirmation: true,
        ownPendingPermissions: 2,
      });
      expect(
        inspectAgentCloseGuard({
          status: "idle",
          activity: makeActivity({
            delegated: { running: 1, needsInput: 1, waitingCallbacks: 2 },
            plugins: { running: 1, needsInput: 1 },
          }),
        }),
      ).toMatchObject({
        needsConfirmation: true,
        delegatedRunning: 1,
        delegatedNeedsInput: 1,
        delegatedWaitingCallbacks: 2,
        pluginRunning: 1,
        pluginNeedsInput: 1,
      });
      expect(
        inspectAgentCloseGuard({
          status: "idle",
          backgroundWork: { count: 1, runningCount: 0 },
        }),
      ).toMatchObject({
        needsConfirmation: true,
        providerBackgroundWorkRunning: false,
        providerBackgroundWorkPassive: true,
      });
      expect(
        inspectAgentCloseGuard({
          status: "idle",
          backgroundWork: { count: 2, runningCount: 1 },
        }),
      ).toMatchObject({
        needsConfirmation: true,
        providerBackgroundWorkRunning: true,
        providerBackgroundWorkPassive: false,
      });
    });
  });

  describe("formatCloseGuardBreakdown", () => {
    it("returns null when no guarded work is present", () => {
      expect(formatCloseGuardBreakdown(inspectAgentCloseGuard({ status: "idle" }))).toBeNull();
    });

    it("distinguishes own turn, permissions, delegated work, plugin work, and provider background work", async () => {
      const mixed = inspectAgentCloseGuard({
        status: "running",
        pendingPermissionCount: 1,
        backgroundWork: { count: 1, runningCount: 1 },
        activity: makeActivity({
          delegated: { running: 2, needsInput: 1, waitingCallbacks: 2 },
          plugins: { running: 1, needsInput: 1 },
        }),
      });

      expect(formatCloseGuardBreakdown(mixed)).toBe(
        "Own turn running · Waiting for permission · 1 subagent needs input · 2 subagents running · 1 background task needs input · 1 background task running · Background work running",
      );

      const waitingOnly = inspectAgentCloseGuard({
        status: "idle",
        activity: makeActivity({
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 2 },
        }),
      });
      expect(formatCloseGuardBreakdown(waitingOnly)).toBe("Waiting on 2 subagents");

      await i18n.changeLanguage("zh-CN");
      expect(formatCloseGuardBreakdown(mixed)).toBe(
        "当前回合运行中 · 等待权限确认 · 1 个子代理待确认 · 2 个子代理运行中 · 1 个后台任务待确认 · 1 个后台任务运行中 · 后台任务运行中",
      );
      expect(formatCloseGuardBreakdown(waitingOnly)).toBe("等待 2 个子代理");
    });
  });

  describe("resolveCloseAgentConfirmation", () => {
    it("returns null when archiving the agent is safe", () => {
      expect(resolveCloseAgentConfirmation(null)).toBeNull();
      expect(resolveCloseAgentConfirmation({ status: "idle" })).toBeNull();
    });

    it("uses running-agent copy when only the agent's own turn is running", async () => {
      expect(resolveCloseAgentConfirmation({ status: "running" })).toEqual({
        title: "Archive running agent?",
        message:
          "This agent is still running. Archiving it will stop the agent and close the tab.",
        confirmLabel: "Archive",
        cancelLabel: "Cancel",
        destructive: true,
      });

      await i18n.changeLanguage("zh-CN");
      expect(resolveCloseAgentConfirmation({ status: "running" })).toEqual({
        title: "归档正在运行的 Agent？",
        message: "此 Agent 仍在运行。归档会停止该 Agent 并关闭标签。",
        confirmLabel: "归档",
        cancelLabel: "取消",
        destructive: true,
      });
    });

    it("explains delegated, plugin, permission, and background work on an idle parent", async () => {
      const dialog = resolveCloseAgentConfirmation({
        status: "idle",
        activity: makeActivity({
          delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
          plugins: { running: 2, needsInput: 0 },
        }),
      });
      expect(dialog).toEqual({
        title: "Archive active agent?",
        message:
          "This agent still has active work (1 subagent running · 2 background tasks running). Archiving it will stop this work and close the tab.",
        confirmLabel: "Archive",
        cancelLabel: "Cancel",
        destructive: true,
      });

      expect(
        resolveCloseAgentConfirmation({
          status: "idle",
          pendingPermissionCount: 1,
        }),
      ).toMatchObject({
        title: "Archive active agent?",
        message: expect.stringContaining("Waiting for permission"),
      });

      expect(
        resolveCloseAgentConfirmation({
          status: "idle",
          backgroundWork: { count: 1, runningCount: 0 },
        }),
      ).toMatchObject({
        title: "Archive active agent?",
        message: expect.stringContaining("Background work"),
      });

      await i18n.changeLanguage("zh-CN");
      expect(
        resolveCloseAgentConfirmation({
          status: "idle",
          activity: makeActivity({
            delegated: { running: 0, needsInput: 1, waitingCallbacks: 1 },
          }),
        }),
      ).toEqual({
        title: "归档活跃的 Agent？",
        message:
          "此 Agent 仍有活跃任务（1 个子代理待确认 · 等待 1 个子代理）。归档会停止相关任务并关闭标签。",
        confirmLabel: "归档",
        cancelLabel: "取消",
        destructive: true,
      });
    });

    it("keeps the running title and adds breakdown when own turn and subagents are both active", () => {
      expect(
        resolveCloseAgentConfirmation({
          status: "running",
          activity: makeActivity({
            delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
          }),
        }),
      ).toEqual({
        title: "Archive running agent?",
        message:
          "This agent still has active work (Own turn running · 2 subagents running). Archiving it will stop this work and close the tab.",
        confirmLabel: "Archive",
        cancelLabel: "Cancel",
        destructive: true,
      });
    });
  });

  describe("formatBulkCloseActiveWarning", () => {
    it("returns null when none of the archive-on-close agents have active work", () => {
      expect(formatBulkCloseActiveWarning([null, { status: "idle" }, { status: "closed" }])).toBeNull();
    });

    it("summarizes a single active agent tab", () => {
      expect(
        formatBulkCloseActiveWarning([
          { status: "idle" },
          {
            status: "idle",
            activity: makeActivity({
              delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
              plugins: { running: 1, needsInput: 0 },
            }),
          },
        ]),
      ).toBe(
        "1 agent tab still has active work (1 subagent running · 1 background task running) and will be stopped.",
      );
    });

    it("aggregates multiple active agent tabs without double-counting waiting callbacks", async () => {
      const agents = [
        { status: "running" as const },
        {
          status: "idle" as const,
          activity: makeActivity({
            delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
          }),
        },
        {
          status: "idle" as const,
          activity: makeActivity({
            delegated: { running: 0, needsInput: 1, waitingCallbacks: 1 },
            plugins: { running: 0, needsInput: 1 },
          }),
        },
      ];

      expect(formatBulkCloseActiveWarning(agents)).toBe(
        "3 agent tabs still have active work (Own turn running · 1 subagent needs input · 1 subagent running · Waiting on 1 subagent · 1 background task needs input) and will be stopped.",
      );

      await i18n.changeLanguage("zh-CN");
      expect(formatBulkCloseActiveWarning(agents)).toBe(
        "有 3 个 Agent 标签页仍有活跃任务（当前回合运行中 · 1 个子代理待确认 · 1 个子代理运行中 · 等待 1 个子代理 · 1 个后台任务待确认），关闭将停止这些任务。",
      );
    });
  });

  describe("resolveArchiveSubagentConfirmation", () => {
    it("warns with breakdown when an idle subagent holds running grandchildren, plugin work, or pending permissions", async () => {
      expect(
        resolveArchiveSubagentConfirmation({
          title: "Coordinator child",
          status: "idle",
          activity: makeActivity({
            delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
          }),
        }),
      ).toEqual({
        title: "Archive running subagent?",
        message:
          "Coordinator child still has active work (2 subagents running). Archiving it will stop this work and remove it from the track.",
        confirmLabel: "Archive",
        cancelLabel: "Cancel",
        destructive: true,
      });

      expect(
        resolveArchiveSubagentConfirmation({
          title: "Coordinator child",
          status: "idle",
          activity: makeActivity({
            delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
          }),
        }),
      ).toEqual({
        title: "Archive active subagent?",
        message:
          "Coordinator child still has active work (1 subagent needs input). Archiving it will stop this work and remove it from the track.",
        confirmLabel: "Archive",
        cancelLabel: "Cancel",
        destructive: true,
      });

      expect(
        resolveArchiveSubagentConfirmation({
          title: "Coordinator child",
          status: "idle",
          pendingPermissionCount: 1,
        }),
      ).toEqual({
        title: "Archive active subagent?",
        message:
          "Coordinator child still has active work (Waiting for permission). Archiving it will stop this work and remove it from the track.",
        confirmLabel: "Archive",
        cancelLabel: "Cancel",
        destructive: true,
      });

      await i18n.changeLanguage("zh-CN");
      expect(
        resolveArchiveSubagentConfirmation({
          title: "Coordinator child",
          status: "idle",
          activity: makeActivity({
            plugins: { running: 1, needsInput: 0 },
          }),
        }),
      ).toEqual({
        title: "归档正在运行的子代理？",
        message:
          "Coordinator child 仍有活跃任务（1 个后台任务运行中）。归档会停止相关任务并将其从列表中移除。",
        confirmLabel: "归档",
        cancelLabel: "取消",
        destructive: true,
      });
    });
  });
});
