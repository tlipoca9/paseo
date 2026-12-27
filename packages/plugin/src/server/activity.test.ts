import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  PluginAgentActivitySnapshot,
  PluginAgentSnapshot,
  WorkspaceIndicator,
} from "../index.js";
import type {
  PluginAgentActivities,
  PluginAgentActivityInput,
  PluginAgentActivityRegistration,
  PluginAgentActivityState,
  PluginServerContext,
} from "./index.js";

describe("plugin agent activity contracts", () => {
  it("restricts PluginAgentActivityState to strictly live states", () => {
    const running: PluginAgentActivityState = "running";
    const needsInput: PluginAgentActivityState = "needs_input";
    // @ts-expect-error historical failures are not live activity states
    const failed: PluginAgentActivityState = "failed";

    expectTypeOf<PluginAgentActivityState>().toEqualTypeOf<"running" | "needs_input">();
    expect([running, needsInput, failed]).toEqual(["running", "needs_input", "failed"]);
  });

  it("types PluginAgentActivityInput with required and optional fields", () => {
    const minimal: PluginAgentActivityInput = {
      id: "job:1",
      agentId: "agt_1",
      state: "running",
      label: "Running build",
    };

    const full: PluginAgentActivityInput = {
      id: "job:2",
      agentId: "agt_1",
      state: "needs_input",
      label: "Waiting for approval",
      wakesAgent: true,
      countsAsRunning: false,
      onStop: async () => {},
    };

    const syncStop: PluginAgentActivityInput = {
      id: "job:3",
      agentId: "agt_1",
      state: "running",
      label: "Sync stoppable",
      onStop: () => {},
    };

    expect(minimal.id).toBe("job:1");
    expect(full.wakesAgent).toBe(true);
    expect(syncStop.onStop).toBeTypeOf("function");
  });

  it("exposes readonly activities on PluginServerContext and excludes id/agentId from registration.update", () => {
    function verifyContext(server: PluginServerContext) {
      const activities: PluginAgentActivities = server.activities;
      const reg: PluginAgentActivityRegistration = activities.upsert({
        id: "bg:1",
        agentId: "agt_1",
        state: "running",
        label: "Background shell",
      });

      reg.update({ state: "needs_input", label: "Awaiting input", wakesAgent: true });
      reg.update({ countsAsRunning: false, onStop: async () => {} });
      // @ts-expect-error id cannot be patched after upsert
      reg.update({ id: "bg:2" });
      // @ts-expect-error agentId cannot be patched after upsert
      reg.update({ agentId: "agt_2" });
      reg.remove();

      activities.remove("agt_1", "bg:1");
      activities.clearAgent("agt_1");

      // @ts-expect-error activities is readonly on PluginServerContext
      server.activities = activities;
    }

    expectTypeOf<PluginServerContext["activities"]>().toEqualTypeOf<PluginAgentActivities>();
    expect(verifyContext).toBeTypeOf("function");
  });

  it("adds optional readonly activity snapshot to PluginAgentSnapshot", () => {
    function verifySnapshot(agent: PluginAgentSnapshot) {
      const activity: PluginAgentActivitySnapshot | undefined = agent.activity;
      if (activity) {
        const bucket: WorkspaceIndicator = activity.effectiveBucket;
        const delegatedRunning: number = activity.delegated.running;
        const delegatedNeedsInput: number = activity.delegated.needsInput;
        const waitingCallbacks: number = activity.delegated.waitingCallbacks;
        const pluginRunning: number = activity.plugins.running;
        const pluginNeedsInput: number = activity.plugins.needsInput;

        // @ts-expect-error effectiveBucket is readonly
        activity.effectiveBucket = "done";
        // @ts-expect-error delegated counts are readonly
        activity.delegated.running = 2;
        // @ts-expect-error plugin counts are readonly
        activity.plugins.needsInput = 1;

        return {
          bucket,
          delegatedRunning,
          delegatedNeedsInput,
          waitingCallbacks,
          pluginRunning,
          pluginNeedsInput,
        };
      }

      // @ts-expect-error activity is readonly on PluginAgentSnapshot
      agent.activity = undefined;
      return null;
    }

    expectTypeOf<PluginAgentSnapshot["activity"]>().toEqualTypeOf<
      PluginAgentActivitySnapshot | undefined
    >();
    expect(verifySnapshot).toBeTypeOf("function");
  });
});
