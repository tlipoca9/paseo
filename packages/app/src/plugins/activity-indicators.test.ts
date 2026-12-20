import { describe, expect, it } from "vitest";
import { PluginActivityStore, resolveWorkspacePluginActivity } from "./activity-indicators";
import type { InstalledPlugin } from "./types";

function fakePlugin(serverId: string, id: string): InstalledPlugin {
  return {
    id,
    serverId,
    i18n: {
      resolve: (value: unknown) => (typeof value === "string" ? value : "Resolved"),
      subscribe: () => () => {},
    },
  } as unknown as InstalledPlugin;
}

describe("PluginActivityStore", () => {
  it("tracks severity precedence and cleans up on removal", () => {
    const store = new PluginActivityStore();
    const bg = fakePlugin("host-1", "paseo-bg-shell");
    const om = fakePlugin("host-1", "observational-memory");

    const bgReg = store.add(bg, {
      id: "tasks",
      workspaceId: "ws-1",
      agentId: "agent-1",
      tone: "running",
      panelId: "bg-tasks",
      label: "Building app",
    });
    const omReg = store.add(om, {
      id: "memory",
      workspaceId: "ws-1",
      tone: "idle",
      panelId: "memory-ledger",
    });

    expect(
      resolveWorkspacePluginActivity(store.getSnapshot(), "host-1", "ws-1", "agent-1"),
    ).toEqual({
      tone: "running",
      preferredTabId: "plugin:paseo-bg-shell/bg-tasks",
      labels: ["Building app"],
    });

    omReg.update({ tone: "attention", label: "Memory updated" });
    expect(
      resolveWorkspacePluginActivity(store.getSnapshot(), "host-1", "ws-1", "agent-1"),
    ).toEqual({
      tone: "attention",
      preferredTabId: "plugin:observational-memory/memory-ledger",
      labels: ["Building app", "Memory updated"],
    });

    bgReg.update({ tone: "danger", label: "Build failed" });
    expect(
      resolveWorkspacePluginActivity(store.getSnapshot(), "host-1", "ws-1", "agent-1"),
    ).toEqual({
      tone: "danger",
      preferredTabId: "plugin:paseo-bg-shell/bg-tasks",
      labels: ["Build failed", "Memory updated"],
    });

    bgReg.remove();
    omReg.remove();
    expect(
      resolveWorkspacePluginActivity(store.getSnapshot(), "host-1", "ws-1", "agent-1"),
    ).toEqual({
      tone: "idle",
      preferredTabId: null,
      labels: [],
    });
  });

  it("filters agent-scoped indicators to the active agent", () => {
    const store = new PluginActivityStore();
    const bg = fakePlugin("host-1", "paseo-bg-shell");
    store.add(bg, {
      id: "tasks",
      workspaceId: "ws-1",
      agentId: "agent-1",
      tone: "running",
      panelId: "bg-tasks",
    });

    expect(
      resolveWorkspacePluginActivity(store.getSnapshot(), "host-1", "ws-1", "agent-2").tone,
    ).toBe("idle");
    expect(
      resolveWorkspacePluginActivity(store.getSnapshot(), "host-1", "ws-1", "agent-1").tone,
    ).toBe("running");
  });
});
