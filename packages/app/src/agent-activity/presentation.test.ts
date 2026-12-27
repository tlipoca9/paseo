import { afterEach, describe, expect, it } from "vitest";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import { i18n } from "@/i18n/i18next";
import {
  deriveWorkspaceServerPluginActivityTone,
  formatAgentActivityDetail,
  formatAgentActivityTooltip,
  mergeWorkspaceActivityTone,
} from "./presentation";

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

describe("agent-activity presentation", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  describe("formatAgentActivityDetail", () => {
    it("returns null when idle or running only its own turn without extra activity", () => {
      expect(formatAgentActivityDetail({ status: "idle" })).toBeNull();
      expect(formatAgentActivityDetail({ status: "running", isTurnActive: true })).toBeNull();
      expect(
        formatAgentActivityDetail({
          status: "idle",
          backgroundWork: { count: 1, runningCount: 0 },
        }),
      ).toBeNull();
    });

    it("formats delegated running, waiting callbacks, and plugin tasks in English and Chinese", async () => {
      const singleSubagent = makeActivity({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        stoppableCount: 1,
      });
      const multiWork = makeActivity({
        delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 3,
      });
      const waitingOnly = makeActivity({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 2 },
        stoppableCount: 1,
      });
      const pluginOnly = makeActivity({
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      });

      expect(formatAgentActivityDetail({ status: "idle", activity: singleSubagent })).toBe(
        "1 subagent running",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: multiWork })).toBe(
        "2 subagents running · 1 background task running",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: waitingOnly })).toBe(
        "Waiting on 2 subagents",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: pluginOnly })).toBe(
        "1 background task running",
      );

      await i18n.changeLanguage("zh-CN");

      expect(formatAgentActivityDetail({ status: "idle", activity: singleSubagent })).toBe(
        "1 个子代理运行中",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: multiWork })).toBe(
        "2 个子代理运行中 · 1 个后台任务运行中",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: waitingOnly })).toBe(
        "等待 2 个子代理",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: pluginOnly })).toBe(
        "1 个后台任务运行中",
      );
    });

    it("prioritizes needs_input details over running counts", async () => {
      const delegatedNeedsInput = makeActivity({
        delegated: { running: 2, needsInput: 1, waitingCallbacks: 2 },
        plugins: { running: 1, needsInput: 0 },
      });
      const mixedNeedsInput = makeActivity({
        delegated: { running: 1, needsInput: 2, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 1 },
      });

      expect(formatAgentActivityDetail({ status: "idle", activity: delegatedNeedsInput })).toBe(
        "1 subagent needs input",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: mixedNeedsInput })).toBe(
        "2 subagents need input · 1 background task needs input",
      );
      expect(formatAgentActivityDetail({ status: "idle", pendingPermissionCount: 1 })).toBe(
        "Waiting for permission",
      );
      expect(formatAgentActivityDetail({ status: "idle", pendingPermissionCount: 3 })).toBe(
        "Waiting for 3 permissions",
      );

      await i18n.changeLanguage("zh-CN");

      expect(formatAgentActivityDetail({ status: "idle", activity: delegatedNeedsInput })).toBe(
        "1 个子代理待确认",
      );
      expect(formatAgentActivityDetail({ status: "idle", activity: mixedNeedsInput })).toBe(
        "2 个子代理待确认 · 1 个后台任务待确认",
      );
      expect(formatAgentActivityDetail({ status: "idle", pendingPermissionCount: 1 })).toBe(
        "等待权限确认",
      );
    });

    it("falls back to provider background work only when the agent's own turn is idle", () => {
      expect(
        formatAgentActivityDetail({ status: "idle", backgroundWork: { count: 1 } }),
      ).toBe("Background work running");
      expect(
        formatAgentActivityDetail({
          status: "running",
          isTurnActive: true,
          backgroundWork: { count: 1 },
        }),
      ).toBeNull();
    });
  });

  describe("formatAgentActivityTooltip", () => {
    it("returns plain label when there is no extra activity detail", () => {
      expect(
        formatAgentActivityTooltip({
          label: "Review checkout retries",
          status: "idle",
        }),
      ).toBe("Review checkout retries");
    });

    it("appends localized activity detail to the label", async () => {
      const activity = makeActivity({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
      });

      expect(
        formatAgentActivityTooltip({
          label: "Review checkout retries",
          status: "idle",
          activity,
        }),
      ).toBe("Review checkout retries · 1 subagent running");

      await i18n.changeLanguage("zh-CN");

      expect(
        formatAgentActivityTooltip({
          label: "接手手机端 Relay",
          status: "idle",
          activity,
        }),
      ).toBe("接手手机端 Relay · 1 个子代理运行中");
    });
  });

  describe("workspace server plugin activity tone helpers", () => {
    it("aggregates server plugin activity across visible non-archived agents in the workspace", () => {
      const agents = [
        {
          workspaceId: "ws-1",
          archivedAt: null,
          background: false,
          activity: makeActivity({ plugins: { running: 1, needsInput: 0 } }),
        },
        {
          workspaceId: "ws-1",
          archivedAt: new Date("2026-01-01T00:00:00.000Z"),
          background: false,
          activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
        },
        {
          workspaceId: "ws-1",
          archivedAt: null,
          background: true,
          activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
        },
        {
          workspaceId: "ws-2",
          archivedAt: null,
          background: false,
          activity: makeActivity({ plugins: { running: 0, needsInput: 1 } }),
        },
      ];

      expect(deriveWorkspaceServerPluginActivityTone(agents, "ws-1")).toBe("running");
      expect(deriveWorkspaceServerPluginActivityTone(agents, "ws-2")).toBe("attention");
      expect(deriveWorkspaceServerPluginActivityTone(agents, "ws-3")).toBe("idle");
      expect(deriveWorkspaceServerPluginActivityTone(agents, "  ws-1  ")).toBe("running");
      expect(
        deriveWorkspaceServerPluginActivityTone(
          [
            {
              workspaceId: "",
              archivedAt: null,
              background: false,
              activity: makeActivity({ plugins: { running: 1, needsInput: 0 } }),
            },
          ],
          "",
        ),
      ).toBe("idle");
    });

    it("merges tones by urgency: danger > attention > running > idle", () => {
      expect(mergeWorkspaceActivityTone("idle", "idle")).toBe("idle");
      expect(mergeWorkspaceActivityTone("idle", "running")).toBe("running");
      expect(mergeWorkspaceActivityTone("running", "attention")).toBe("attention");
      expect(mergeWorkspaceActivityTone("attention", "danger", "running")).toBe("danger");
    });
  });
});
