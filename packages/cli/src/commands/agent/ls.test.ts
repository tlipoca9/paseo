import { describe, expect, it } from "vitest";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { render } from "../../output/render.js";
import { agentLsSchema, buildAgentLsFetchOptions, formatAgentStatus, listAgents } from "./ls.js";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

function createPagingClient() {
  const daemonAgents: AgentSnapshotPayload[] = [3, 2, 1].map((n) => ({
    id: `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`,
    provider: "codex",
    title: `agent ${n}`,
    status: "closed",
    archivedAt: null,
    cwd: "/tmp/project",
    createdAt: `2026-10-0${n}T00:00:00.000Z`,
    updatedAt: `2026-10-0${n}T02:00:00.000Z`,
    labels: n === 3 ? { bot: "worker", issue: "42" } : {},
    workspaceId: n === 3 ? "workspace-3" : undefined,
    model: null,
    lastUserMessageAt: n === 3 ? "2026-10-03T01:00:00.000Z" : null,
    backgroundWork: n === 3 ? { count: 2, runningCount: 1 } : undefined,
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
  }));

  // The fake daemon pages two agents at a time, newest first by the requested key
  // (updated_at by default), and agent 1 is updated right after the first page is served.
  const fetchAgents = async (options?: {
    sort?: { key: string }[];
    page?: { cursor?: string };
  }) => {
    const key: "createdAt" | "updatedAt" =
      options?.sort?.[0]?.key === "created_at" ? "createdAt" : "updatedAt";
    const cursor = options?.page?.cursor;
    const ordered = daemonAgents
      .filter((agent) => cursor === undefined || agent[key] < cursor)
      .sort((left, right) => right[key].localeCompare(left[key]));
    const page = ordered.slice(0, 2);
    const hasMore = ordered.length > 2;
    if (cursor === undefined) {
      daemonAgents[2]!.updatedAt = "2026-10-09T00:00:00.000Z";
    }
    return {
      entries: page.map((agent) => ({ agent })),
      pageInfo: { nextCursor: hasMore ? page[page.length - 1]![key] : null },
    };
  };
  return { fetchAgents, close: async () => {} };
}

describe("buildAgentLsFetchOptions", () => {
  it("fetches active agents by default", () => {
    expect(buildAgentLsFetchOptions({})).toEqual({
      scope: "active",
    });
  });

  it("keeps label and thinking filters within the active scope", () => {
    expect(
      buildAgentLsFetchOptions({
        label: ["surface=workspace"],
        thinking: " medium ",
      }),
    ).toEqual({
      scope: "active",
      filter: {
        labels: { surface: "workspace" },
        thinkingOptionId: "medium",
      },
    });
  });

  it("preserves empty values and punctuation in repeated label filters", () => {
    const options = buildAgentLsFetchOptions({ label: ["tag=v=1,rc", "empty="] });
    expect(options.filter?.labels).toEqual({ tag: "v=1,rc", empty: "" });
  });

  it("asks the daemon for internal agents only with --internal", () => {
    expect(buildAgentLsFetchOptions({ background: true, global: true })).toEqual({
      filter: { includeBackground: true },
    });
  });

  it("fetches global non-archived agents for -g", () => {
    expect(buildAgentLsFetchOptions({ global: true })).toEqual({});
  });

  it("includes archived and background agents with -a", () => {
    expect(buildAgentLsFetchOptions({ all: true })).toEqual({
      filter: {
        includeArchived: true,
        includeBackground: true,
      },
    });
  });

  it("fetches all global agents for -a -g", () => {
    expect(buildAgentLsFetchOptions({ all: true, global: true })).toEqual({
      filter: {
        includeArchived: true,
        includeBackground: true,
      },
    });
  });

  it("applies filters to global queries", () => {
    expect(
      buildAgentLsFetchOptions({
        global: true,
        label: ["surface=workspace"],
        thinking: " medium ",
      }),
    ).toEqual({
      filter: {
        labels: { surface: "workspace" },
        thinkingOptionId: "medium",
      },
    });
  });
});

describe("runLsCommand", () => {
  it.each(["team", "=blue", "  =blue"])(
    "rejects the whole listing when a label filter is malformed (%j)",
    async (label) => {
      await expect(
        listAgents({ daemonTarget, label: ["bot=worker", label] }, async () =>
          createPagingClient(),
        ),
      ).rejects.toMatchObject({ code: "INVALID_LABEL", message: `Invalid label format: ${label}` });
    },
  );

  it("includes agent snapshot metadata in JSON listings", async () => {
    const result = await listAgents({ daemonTarget, global: true }, async () =>
      createPagingClient(),
    );
    const rows = JSON.parse(render(result, { format: "json" }));

    expect(rows).toMatchObject([
      {
        name: "agent 3",
        labels: { bot: "worker", issue: "42" },
        workspaceId: "workspace-3",
        createdAt: "2026-10-03T00:00:00.000Z",
        updatedAt: "2026-10-03T02:00:00.000Z",
        lastUserMessageAt: "2026-10-03T01:00:00.000Z",
        archivedAt: null,
        backgroundWork: { count: 2, runningCount: 1 },
      },
      { name: "agent 2", labels: {}, workspaceId: null, lastUserMessageAt: null },
      { name: "agent 1", labels: {}, workspaceId: null },
    ]);
    expect(rows[1]).not.toHaveProperty("backgroundWork");
  });

  it("lists agents on every page, including one updated during the listing", async () => {
    const result = await listAgents({ daemonTarget, all: true, global: true }, async () =>
      createPagingClient(),
    );

    expect(result.data.map((item) => item.name)).toEqual(["agent 3", "agent 2", "agent 1"]);
  });

  it("marks background agents in a BACKGROUND column only for inclusive listings", async () => {
    const client = createPagingClient();
    const fetchAgents: typeof client.fetchAgents = async (options) => {
      const page = await client.fetchAgents(options);
      return {
        ...page,
        entries: page.entries.map(({ agent }) => ({
          agent: agent.title === "agent 2" ? { ...agent, background: true } : agent,
        })),
      };
    };
    const connect = async () => ({ ...client, fetchAgents });

    const inclusive = await listAgents({ daemonTarget, all: true, global: true }, connect);
    const rows = render(inclusive, { noColor: true }).split("\n");
    expect(rows[0]).toMatch(/BACKGROUND\s*$/);
    expect(rows.slice(1).map((row) => row.trim().split(/\s+/).at(-1))).toEqual(["-", "yes", "-"]);

    const ordinary = await listAgents({ daemonTarget, global: true }, connect);
    expect(render(ordinary, { noColor: true })).not.toContain("BACKGROUND");
  });

  it("renders compact effective status in table output while keeping literal status and full activity in JSON", async () => {
    const makeActivity = (
      overrides: Partial<{
        delegated: Partial<AgentActivitySummary["delegated"]>;
        plugins: Partial<AgentActivitySummary["plugins"]>;
        stoppableCount: number;
      }> = {},
    ): AgentActivitySummary => ({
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
    });

    const baseAgent = (
      n: number,
      overrides: Partial<AgentSnapshotPayload>,
    ): AgentSnapshotPayload => ({
      id: `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`,
      provider: "codex",
      title: `agent-${n}`,
      status: "idle",
      archivedAt: null,
      cwd: "/tmp/project",
      createdAt: `2026-10-0${n}T00:00:00.000Z`,
      updatedAt: `2026-10-0${n}T02:00:00.000Z`,
      labels: {},
      model: null,
      lastUserMessageAt: null,
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      ...overrides,
    });

    const fixtures: AgentSnapshotPayload[] = [
      baseAgent(1, {
        title: "own-running",
        status: "running",
        activity: makeActivity({
          delegated: { running: 2 },
          plugins: { running: 1 },
          stoppableCount: 3,
        }),
      }),
      baseAgent(9, {
        title: "running-perm",
        status: "running",
        activity: makeActivity({
          delegated: { running: 1, needsInput: 2 },
          stoppableCount: 2,
        }),
      }),
      baseAgent(2, {
        title: "perm-priority",
        status: "idle",
        activity: makeActivity({
          delegated: { running: 2, needsInput: 1, waitingCallbacks: 1 },
          plugins: { running: 3 },
          stoppableCount: 3,
        }),
      }),
      baseAgent(3, {
        title: "plugin-perm",
        status: "idle",
        activity: makeActivity({
          plugins: { running: 1, needsInput: 1 },
          stoppableCount: 1,
        }),
      }),
      baseAgent(4, {
        title: "multi-perm",
        status: "idle",
        activity: makeActivity({
          delegated: { needsInput: 1 },
          plugins: { needsInput: 1 },
        }),
      }),
      baseAgent(5, {
        title: "delegated-running",
        status: "idle",
        activity: makeActivity({
          delegated: { running: 1 },
          plugins: { running: 2 },
          stoppableCount: 1,
        }),
      }),
      baseAgent(6, {
        title: "delegated-wait",
        status: "idle",
        activity: makeActivity({
          delegated: { running: 1, waitingCallbacks: 2 },
          stoppableCount: 2,
        }),
      }),
      baseAgent(7, {
        title: "plugin-running",
        status: "idle",
        activity: makeActivity({
          plugins: { running: 2 },
          stoppableCount: 2,
        }),
      }),
      baseAgent(8, {
        title: "plain-idle",
        status: "idle",
      }),
    ];

    const client = {
      fetchAgents: async () => ({
        entries: fixtures.map((agent) => ({ agent })),
        pageInfo: { nextCursor: null },
      }),
      close: async () => {},
    };

    const result = await listAgents({ daemonTarget, global: true }, async () => client);

    const statusCol = agentLsSchema.columns.find((col) => col.header === "STATUS");
    expect(statusCol?.width).toBe(16);

    const table = render(result, { noColor: true });
    expect(table).not.toContain("…");
    expect(table).not.toContain("...");

    const tableLines = table.split("\n");
    const rowByName = (name: string) => {
      const line = tableLines.find((entry) => entry.includes(name));
      expect(line).toBeDefined();
      return line!;
    };

    expect(rowByName("own-running")).toMatch(/\brunning\s+\/tmp\/project/);
    expect(rowByName("running-perm")).toContain("running (!perm)");
    expect(rowByName("perm-priority")).toContain("idle (!perm)");
    expect(rowByName("plugin-perm")).toContain("idle (!perm)");
    expect(rowByName("multi-perm")).toContain("idle (!2 perm)");
    expect(rowByName("delegated-running")).toContain("idle (+1 sub)");
    expect(rowByName("delegated-wait")).toContain("idle (+2 sub)");
    expect(rowByName("plugin-running")).toContain("idle (+2 task)");
    expect(rowByName("plain-idle")).toMatch(/\bidle\s+\/tmp\/project/);

    for (const item of result.data) {
      const formatted = formatAgentStatus(item);
      expect(formatted.length).toBeLessThanOrEqual(16);
    }

    const jsonRows = JSON.parse(render(result, { format: "json" })) as Record<string, unknown>[];
    const jsonByName = (name: string) => jsonRows.find((row) => row.name === name)!;

    expect(jsonByName("perm-priority")).toMatchObject({
      status: "idle",
      activity: {
        delegated: { running: 2, needsInput: 1, waitingCallbacks: 1 },
        plugins: { running: 3, needsInput: 0 },
        stoppableCount: 3,
      },
    });
    expect(jsonByName("delegated-wait")).toMatchObject({
      status: "idle",
      activity: {
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 2 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 2,
      },
    });
    expect(jsonByName("plugin-running")).toMatchObject({
      status: "idle",
      activity: {
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 2, needsInput: 0 },
        stoppableCount: 2,
      },
    });
    expect(jsonByName("plain-idle")).toMatchObject({ status: "idle" });
    expect(jsonByName("plain-idle")).not.toHaveProperty("activity");
  });

  it("handles edge cases and status coloring consistently", () => {
    const zeroActivity: AgentActivitySummary = {
      delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 0,
    };

    expect(formatAgentStatus({ status: "idle", activity: zeroActivity })).toBe("idle");
    expect(
      formatAgentStatus({
        status: "closed",
        activity: {
          delegated: { running: 0, needsInput: 12, waitingCallbacks: 0 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 0,
        },
      }),
    ).toBe("closed (!perm)");

    const statusCol = agentLsSchema.columns.find((col) => col.header === "STATUS");
    expect(statusCol?.color).toBeDefined();
    const color = (status: string, activity?: AgentActivitySummary) =>
      statusCol!.color!(formatAgentStatus({ status, activity }), {
        status,
        activity,
      } as never);

    expect(color("running")).toBe("green");
    expect(
      color("running", {
        delegated: { running: 1, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      }),
    ).toBe("magenta");
    expect(color("idle")).toBe("yellow");
    expect(color("error")).toBe("red");
    expect(color("closed")).toBeUndefined();
    expect(
      color("idle", {
        delegated: { running: 1, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      }),
    ).toBe("magenta");
    expect(
      color("idle", {
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      }),
    ).toBe("cyan");
    expect(
      color("idle", {
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      }),
    ).toBe("cyan");
  });
});
