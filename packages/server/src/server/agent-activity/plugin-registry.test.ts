import { describe, expect, it, vi } from "vitest";
import {
  MAX_PLUGIN_ACTIVITIES_PER_PLUGIN,
  MAX_PLUGIN_ACTIVITY_ID_CHARS,
  MAX_PLUGIN_ACTIVITY_LABEL_CHARS,
  MAX_RETIRED_PLUGIN_INSTANCES,
  PluginActivityRegistry,
  type PluginActivityChangeEvent,
  type WirePluginActivityEntry,
} from "./plugin-registry.js";

function makeEntry(overrides: Partial<WirePluginActivityEntry> = {}): WirePluginActivityEntry {
  return {
    id: "task-1",
    agentId: "agent-1",
    state: "running",
    label: "Running build",
    wakesAgent: false,
    countsAsRunning: true,
    hasStopHandler: false,
    ...overrides,
  };
}

describe("PluginActivityRegistry", () => {
  describe("basic CRUD and onChange notifications", () => {
    it("supports upsert, update, remove, clearAgent, clearPlugin, and suppresses no-op change events", () => {
      let currentTime = 1_000;
      const registry = new PluginActivityRegistry({ now: () => currentTime });
      const events: PluginActivityChangeEvent[] = [];
      const unsubscribe = registry.onChange((event) => {
        events.push(event);
      });

      expect(registry.upsert("plugin-a", "inst-1", makeEntry())).toBe(true);
      expect(events).toEqual([
        { affectedAgentIds: ["agent-1"], affectedPluginIds: ["plugin-a"] },
      ]);
      expect(registry.listEntriesForAgent("agent-1")).toEqual([
        {
          pluginId: "plugin-a",
          instanceId: "inst-1",
          agentId: "agent-1",
          id: "task-1",
          state: "running",
          label: "Running build",
          wakesAgent: false,
          countsAsRunning: true,
          hasStopHandler: false,
          updatedAtMs: 1_000,
        },
      ]);

      // Identical upsert does not emit a redundant onChange event
      currentTime = 2_000;
      expect(registry.upsert("plugin-a", "inst-1", makeEntry())).toBe(true);
      expect(events).toHaveLength(1);
      expect(registry.listEntriesForAgent("agent-1")[0]?.updatedAtMs).toBe(2_000);

      // Mutating a field emits onChange
      currentTime = 3_000;
      expect(
        registry.upsert("plugin-a", "inst-1", makeEntry({ state: "needs_input", label: "Waiting for approval" })),
      ).toBe(true);
      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({
        affectedAgentIds: ["agent-1"],
        affectedPluginIds: ["plugin-a"],
      });

      // Adding a second entry for same agent and another for a second agent
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "task-2" }))).toBe(true);
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "task-3", agentId: "agent-2" }))).toBe(true);
      expect(events).toHaveLength(4);

      // remove
      expect(registry.remove("plugin-a", "inst-1", "agent-1", "task-1")).toBe(true);
      expect(registry.remove("plugin-a", "inst-1", "agent-1", "task-1")).toBe(false);
      expect(events).toHaveLength(5);
      expect(events[4]).toEqual({
        affectedAgentIds: ["agent-1"],
        affectedPluginIds: ["plugin-a"],
      });

      // clearAgent
      expect(registry.clearAgent("plugin-a", "inst-1", "agent-1")).toBe(true);
      expect(registry.clearAgent("plugin-a", "inst-1", "agent-1")).toBe(false);
      expect(events).toHaveLength(6);
      expect(registry.listEntriesForAgent("agent-1")).toEqual([]);
      expect(registry.listEntriesForAgent("agent-2")).toHaveLength(1);

      // clearPlugin without instanceId
      expect(registry.clearPlugin("plugin-a")).toBe(true);
      expect(registry.clearPlugin("plugin-a")).toBe(false);
      expect(events).toHaveLength(7);
      expect(events[6]).toEqual({
        affectedAgentIds: ["agent-2"],
        affectedPluginIds: ["plugin-a"],
      });
      expect(registry.listAllEntries()).toEqual([]);

      unsubscribe();
      registry.activateInstance("plugin-b", "inst-1");
      expect(registry.upsert("plugin-b", "inst-1", makeEntry())).toBe(true);
      expect(events).toHaveLength(7);
    });

    it("returns deterministically sorted query results", () => {
      const registry = new PluginActivityRegistry({ now: () => 100 });
      registry.upsert("plugin-b", "inst-1", makeEntry({ agentId: "agent-2", id: "z-task" }));
      registry.upsert("plugin-b", "inst-1", makeEntry({ agentId: "agent-1", id: "b-task" }));
      registry.upsert("plugin-a", "inst-1", makeEntry({ agentId: "agent-1", id: "c-task" }));
      registry.upsert("plugin-a", "inst-1", makeEntry({ agentId: "agent-1", id: "a-task" }));

      expect(registry.listEntriesForAgent("agent-1").map((e) => `${e.pluginId}:${e.id}`)).toEqual([
        "plugin-a:a-task",
        "plugin-a:c-task",
        "plugin-b:b-task",
      ]);

      expect(registry.getEntriesByPlugin("plugin-b").map((e) => `${e.agentId}:${e.id}`)).toEqual([
        "agent-1:b-task",
        "agent-2:z-task",
      ]);

      expect(registry.listAllEntries().map((e) => `${e.pluginId}:${e.agentId}:${e.id}`)).toEqual([
        "plugin-a:agent-1:a-task",
        "plugin-a:agent-1:c-task",
        "plugin-b:agent-1:b-task",
        "plugin-b:agent-2:z-task",
      ]);
    });

    it("safely handles listener unsubscription during onChange iteration", () => {
      const registry = new PluginActivityRegistry();
      const calls: string[] = [];
      let unsubA: (() => void) | undefined;

      unsubA = registry.onChange(() => {
        calls.push("A");
        unsubA?.();
      });
      registry.onChange(() => {
        calls.push("B");
      });

      registry.upsert("plugin-a", "inst-1", makeEntry());
      expect(calls).toEqual(["A", "B"]);

      registry.upsert("plugin-a", "inst-1", makeEntry({ id: "task-2" }));
      expect(calls).toEqual(["A", "B", "B"]);
    });
  });

  describe("strong (pluginId, instanceId) fencing", () => {
    it("ignores delayed upserts from inst1 after clearPlugin(p, inst1)", () => {
      const registry = new PluginActivityRegistry();
      expect(registry.upsert("plugin-a", "inst-1", makeEntry())).toBe(true);
      expect(registry.clearPlugin("plugin-a", "inst-1")).toBe(true);

      // Delayed upsert from retired inst-1 must be ignored
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "late-task" }))).toBe(false);
      expect(registry.listAllEntries()).toEqual([]);

      // Even if inst-1 tries to re-activate, it stays retired
      registry.activateInstance("plugin-a", "inst-1");
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "late-task-2" }))).toBe(false);
    });

    it("retires an empty instance on clearPlugin(p, inst1) so late frames cannot revive it", () => {
      const registry = new PluginActivityRegistry();
      expect(registry.clearPlugin("plugin-a", "inst-empty")).toBe(false);
      expect(registry.upsert("plugin-a", "inst-empty", makeEntry())).toBe(false);
      expect(registry.listAllEntries()).toEqual([]);
    });

    it("prevents stale inst1 from mutating or clearing active inst2", () => {
      const registry = new PluginActivityRegistry();
      const events: PluginActivityChangeEvent[] = [];
      registry.onChange((event) => events.push(event));

      registry.activateInstance("plugin-a", "inst-1");
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "old-task" }))).toBe(true);

      // inst-2 comes online, retiring inst-1 and clearing old entries atomically
      registry.activateInstance("plugin-a", "inst-2");
      expect(registry.listAllEntries()).toEqual([]);
      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({
        affectedAgentIds: ["agent-1"],
        affectedPluginIds: ["plugin-a"],
      });

      expect(registry.upsert("plugin-a", "inst-2", makeEntry({ id: "new-task", label: "v2" }))).toBe(true);
      expect(events).toHaveLength(3);

      // Stale inst-1 operations must all be ignored without affecting inst-2
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "new-task", label: "stale" }))).toBe(false);
      expect(registry.remove("plugin-a", "inst-1", "agent-1", "new-task")).toBe(false);
      expect(registry.clearAgent("plugin-a", "inst-1", "agent-1")).toBe(false);
      expect(registry.clearPlugin("plugin-a", "inst-1")).toBe(false);

      expect(events).toHaveLength(3);
      expect(registry.getEntriesByPlugin("plugin-a")).toEqual([
        expect.objectContaining({
          pluginId: "plugin-a",
          instanceId: "inst-2",
          id: "new-task",
          label: "v2",
        }),
      ]);
    });

    it("rejects unactivated competing inst-rogue when inst1 is active", () => {
      const registry = new PluginActivityRegistry();
      registry.activateInstance("plugin-a", "inst-1");

      expect(registry.upsert("plugin-a", "inst-rogue", makeEntry())).toBe(false);
      expect(registry.listAllEntries()).toEqual([]);

      expect(registry.upsert("plugin-a", "inst-1", makeEntry())).toBe(true);
      expect(registry.remove("plugin-a", "inst-rogue", "agent-1", "task-1")).toBe(false);
      expect(registry.clearAgent("plugin-a", "inst-rogue", "agent-1")).toBe(false);
      expect(registry.clearPlugin("plugin-a", "inst-rogue")).toBe(false);
      expect(registry.getEntriesByPlugin("plugin-a")).toHaveLength(1);
    });

    it("evicts oldest retired instanceIds when exceeding MAX_RETIRED_PLUGIN_INSTANCES", () => {
      const registry = new PluginActivityRegistry();

      for (let i = 0; i < MAX_RETIRED_PLUGIN_INSTANCES + 5; i += 1) {
        registry.clearPlugin("plugin-a", `inst-${i}`);
      }

      // Most recent retired instance is still blocked
      expect(registry.upsert("plugin-a", `inst-${MAX_RETIRED_PLUGIN_INSTANCES + 4}`, makeEntry())).toBe(false);

      // Oldest retired instance was evicted to keep memory bounded
      expect(registry.upsert("plugin-a", "inst-0", makeEntry())).toBe(true);
    });
  });

  describe("per-plugin capacity limit", () => {
    it("rejects the 257th new entry with a warning while still allowing updates to existing entries", () => {
      const warn = vi.fn();
      const registry = new PluginActivityRegistry({ logger: { warn } });

      for (let i = 0; i < MAX_PLUGIN_ACTIVITIES_PER_PLUGIN; i += 1) {
        expect(
          registry.upsert("plugin-a", "inst-1", makeEntry({ id: `task-${i}`, label: `Task ${i}` })),
        ).toBe(true);
      }
      expect(registry.getEntriesByPlugin("plugin-a")).toHaveLength(MAX_PLUGIN_ACTIVITIES_PER_PLUGIN);
      expect(warn).not.toHaveBeenCalled();

      // 257th new entry is deterministically rejected and logged
      expect(
        registry.upsert("plugin-a", "inst-1", makeEntry({ id: "task-overflow", label: "Overflow" })),
      ).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(registry.getEntriesByPlugin("plugin-a")).toHaveLength(MAX_PLUGIN_ACTIVITIES_PER_PLUGIN);

      // Updating an existing entry at full capacity must still succeed
      expect(
        registry.upsert(
          "plugin-a",
          "inst-1",
          makeEntry({ id: "task-0", state: "needs_input", label: "Updated task 0" }),
        ),
      ).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(
        registry.getEntriesByPlugin("plugin-a").find((entry) => entry.id === "task-0"),
      ).toMatchObject({
        state: "needs_input",
        label: "Updated task 0",
      });
    });
  });

  describe("validation and normalization", () => {
    it("trims and truncates label to 120 characters", () => {
      const registry = new PluginActivityRegistry();
      const longLabel = `   ${"x".repeat(MAX_PLUGIN_ACTIVITY_LABEL_CHARS + 50)}   `;

      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ label: longLabel }))).toBe(true);
      const [record] = registry.getEntriesByPlugin("plugin-a");
      expect(record?.label).toBe("x".repeat(MAX_PLUGIN_ACTIVITY_LABEL_CHARS));
      expect(record?.label.length).toBe(MAX_PLUGIN_ACTIVITY_LABEL_CHARS);
    });

    it("rejects invalid ids, invalid states, empty agentId, and non-string labels with warnings", () => {
      const warn = vi.fn();
      const registry = new PluginActivityRegistry({ logger: { warn } });

      // Invalid ids
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "" }))).toBe(false);
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "   " }))).toBe(false);
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "bad/id" }))).toBe(false);
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: "has space" }))).toBe(false);
      expect(
        registry.upsert("plugin-a", "inst-1", makeEntry({ id: "a".repeat(MAX_PLUGIN_ACTIVITY_ID_CHARS + 1) })),
      ).toBe(false);

      // Invalid state (e.g. cast from untrusted wire payload)
      expect(
        registry.upsert("plugin-a", "inst-1", makeEntry({ state: "failed" as unknown as "running" })),
      ).toBe(false);

      // Empty agentId
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ agentId: "   " }))).toBe(false);

      // Non-string label
      expect(
        registry.upsert("plugin-a", "inst-1", makeEntry({ label: 123 as unknown as string })),
      ).toBe(false);

      expect(warn).toHaveBeenCalledTimes(8);
      expect(registry.listAllEntries()).toEqual([]);

      // Valid id with allowed punctuation and max length succeeds
      const maxValidId = `a._:-${"9".repeat(MAX_PLUGIN_ACTIVITY_ID_CHARS - 5)}`;
      expect(registry.upsert("plugin-a", "inst-1", makeEntry({ id: maxValidId }))).toBe(true);
      expect(registry.getEntriesByPlugin("plugin-a")).toHaveLength(1);
    });
  });

  describe("hasBusyEntries and hasWakingWork", () => {
    it("reports hasBusyEntries as true even when countsAsRunning is false", () => {
      const registry = new PluginActivityRegistry();
      expect(registry.hasBusyEntries("plugin-a")).toBe(false);

      expect(
        registry.upsert(
          "plugin-a",
          "inst-1",
          makeEntry({ countsAsRunning: false, wakesAgent: false }),
        ),
      ).toBe(true);
      expect(registry.hasBusyEntries("plugin-a")).toBe(true);

      expect(registry.remove("plugin-a", "inst-1", "agent-1", "task-1")).toBe(true);
      expect(registry.hasBusyEntries("plugin-a")).toBe(false);
    });

    it("reports hasWakingWork accurately based on wakesAgent flag", () => {
      const registry = new PluginActivityRegistry();
      expect(registry.hasWakingWork("agent-1")).toBe(false);

      registry.upsert("plugin-a", "inst-1", makeEntry({ id: "quiet", wakesAgent: false }));
      expect(registry.hasWakingWork("agent-1")).toBe(false);

      registry.upsert("plugin-b", "inst-1", makeEntry({ id: "waker", wakesAgent: true }));
      expect(registry.hasWakingWork("agent-1")).toBe(true);

      registry.remove("plugin-b", "inst-1", "agent-1", "waker");
      expect(registry.hasWakingWork("agent-1")).toBe(false);
    });
  });

  describe("clearAgentEverywhere", () => {
    it("clears the specified agent across multiple plugins while preserving other agents and active instanceIds", () => {
      const registry = new PluginActivityRegistry();
      const events: PluginActivityChangeEvent[] = [];
      registry.onChange((event) => events.push(event));

      registry.upsert("plugin-b", "inst-b1", makeEntry({ agentId: "agent-1", id: "b1" }));
      registry.upsert("plugin-b", "inst-b1", makeEntry({ agentId: "agent-2", id: "b2" }));
      registry.upsert("plugin-a", "inst-a1", makeEntry({ agentId: "agent-1", id: "a1" }));
      events.length = 0;

      expect(registry.clearAgentEverywhere("agent-1")).toBe(true);
      expect(events).toEqual([
        {
          affectedAgentIds: ["agent-1"],
          affectedPluginIds: ["plugin-a", "plugin-b"],
        },
      ]);

      // Other agents remain intact
      expect(registry.listEntriesForAgent("agent-1")).toEqual([]);
      expect(registry.listEntriesForAgent("agent-2")).toHaveLength(1);

      // Calling again is a no-op
      expect(registry.clearAgentEverywhere("agent-1")).toBe(false);
      expect(events).toHaveLength(1);

      // Plugin instanceIds were NOT retired: inst-a1 can still upsert new entries, while rogue instances remain blocked
      expect(registry.upsert("plugin-a", "inst-rogue", makeEntry({ agentId: "agent-3", id: "rogue" }))).toBe(false);
      expect(registry.upsert("plugin-a", "inst-a1", makeEntry({ agentId: "agent-3", id: "a3" }))).toBe(true);
      expect(registry.listEntriesForAgent("agent-3")).toHaveLength(1);
    });
  });
});
