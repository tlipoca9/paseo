import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  collectAllPanes,
  collectAllTabs,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { seedSessionHosts } from "@/test/seed-session";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { createWorkspaceTabClose } from "./command";

const SERVER_ID = "server-close";
const WORKSPACE_ID = "workspace-1";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;
const TERMINALS_KEY = buildTerminalsQueryKey(SERVER_ID, "/repo", WORKSPACE_ID);

/** An in-memory daemon that records the requests a close makes. */
function createFakeDaemon() {
  const requests: unknown[][] = [];
  const daemon = {
    requests,
    killSucceeds: true,
    async killTerminal(terminalId: string) {
      requests.push(["killTerminal", terminalId]);
      return { terminalId, success: daemon.killSucceeds, requestId: "kill" };
    },
    async archiveAgent(agentId: string) {
      requests.push(["archiveAgent", agentId]);
      return { archivedAt: "2026-11-01T00:00:00.000Z" };
    },
    async updateAgent(agentId: string, updates: { labels?: Record<string, string> }) {
      requests.push(["updateAgent", agentId, Object.values(updates.labels ?? {})]);
    },
    async closeItems(items: { agentIds?: string[]; terminalIds?: string[] }) {
      requests.push(["closeItems", items]);
      return { agents: [], terminals: [], requestId: "close-items" };
    },
  };
  return daemon;
}

/** A dialog the test answers, either ahead of time or while it is still open. */
function createFakeDialog() {
  const prompts: ConfirmDialogInput[] = [];
  const answers: Array<boolean | Promise<boolean>> = [];
  return {
    prompts,
    answer(...next: Array<boolean | Promise<boolean>>) {
      answers.push(...next);
    },
    async confirm(input: ConfirmDialogInput): Promise<boolean> {
      prompts.push(input);
      const next = answers.shift();
      if (next === undefined) throw new Error(`Unexpected prompt: ${input.title}`);
      return next;
    },
  };
}

function setup() {
  const daemon = createFakeDaemon();
  const dialog = createFakeDialog();
  const errors: string[] = [];
  const queryClient = new QueryClient();
  let connected = true;
  useSessionStore.getState().updateSessionClient(SERVER_ID, daemon as unknown as DaemonClient);
  const tabs = createWorkspaceTabClose({
    confirm: dialog.confirm,
    reportError: (message) => errors.push(message),
    getClient: () => (connected ? (daemon as unknown as DaemonClient) : null),
    queryClient,
  });
  return {
    ...tabs,
    daemon,
    dialog,
    errors,
    queryClient,
    disconnect: () => {
      connected = false;
    },
  };
}

function open(target: WorkspaceTabTarget): string {
  const tabId = useWorkspaceLayoutStore
    .getState()
    .openTab({ workspaceKey: WORKSPACE_KEY, target, intent: "reveal" });
  if (!tabId) throw new Error("Tab did not open");
  return tabId;
}

function openTabIds(): string[] {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  return collectAllTabs(layout.root).map((tab) => tab.tabId);
}

function seedAgent(id: string, overrides: Partial<Agent> = {}): void {
  const agent: Agent = {
    serverId: SERVER_ID,
    id,
    provider: "codex",
    status: "idle",
    createdAt: new Date("2026-04-01T03:00:00.000Z"),
    updatedAt: new Date("2026-04-01T03:00:00.000Z"),
    lastUserMessageAt: null,
    lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: id,
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
    ...overrides,
  };
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, (current) => new Map(current).set(agent.id, agent));
}

function setModified(tabId: string, suspendPendingSave?: () => () => void): void {
  setPanelInstanceAttributes(
    { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, tabId },
    { modified: true, suspendPendingSave },
  );
}

beforeEach(() => {
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  seedSessionHosts([SERVER_ID]);
  useWorkspaceLayoutStore.setState({
    layoutMode: "split-panes",
    sheetsByWorkspace: {},
    layoutByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    sidePaneIdByWorkspace: {},
    hiddenAgentIdsByWorkspace: {},
    pinnedAgentIdsByWorkspace: {},
  });
});

afterEach(() => {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  for (const tab of layout ? collectAllTabs(layout.root) : []) {
    setPanelInstanceAttributes(
      { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, tabId: tab.tabId },
      { modified: false },
    );
  }
  seedSessionHosts([]);
  useDraftStore.setState({ drafts: {} });
});

describe("closing a tab with no guard", () => {
  it("closes an unmodified file tab without asking or calling the daemon", async () => {
    const { closeTab, dialog, daemon } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    expect(daemon.requests).toEqual([]);
  });

  it("does nothing for a tab that is not open", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });

    await expect(closeTab(WORKSPACE_KEY, "missing")).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(dialog.prompts).toEqual([]);
  });
});

describe("closing a tab with unsaved work", () => {
  it("closes it once the user discards the changes", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });
    setModified(tabId);
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
  });

  it("keeps it and resumes the pending save when the user cancels", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });
    const saves: string[] = [];
    setModified(tabId, () => {
      saves.push("suspended");
      return () => saves.push("resumed");
    });
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(saves).toEqual(["suspended", "resumed"]);
  });
});

describe("closing a New Agent tab", () => {
  const draftId = "new-agent-draft";
  const draftKey = buildDraftStoreKey({ serverId: SERVER_ID, agentId: "", draftId });

  it("closes an empty draft without a prompt", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
  });

  it("keeps the conversation if it starts while the discard prompt is open", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });
    useDraftStore.getState().editDraftText({ draftKey, text: "My first prompt" });
    const answer = Promise.withResolvers<boolean>();
    dialog.answer(answer.promise);

    const close = closeTab(WORKSPACE_KEY, tabId);
    expect(dialog.prompts).toHaveLength(1);
    useWorkspaceLayoutStore.getState().replaceTab(WORKSPACE_KEY, tabId, {
      kind: "agent",
      agentId: "started-agent",
    });
    answer.resolve(true);

    await expect(close).resolves.toBe(false);
    expect(openTabIds()).toContain(tabId);
  });

  it("keeps the tab and unsent text when the user cancels", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });
    useDraftStore.getState().stageDraftText({ draftKey, text: "Keep my prompt" });
    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(dialog.prompts).toHaveLength(1);
    expect(openTabIds()).toContain(tabId);
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("Keep my prompt");
  });

  it("abandons an attachment-only draft when the user confirms", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: {
        text: "",
        attachments: [
          { kind: "workspace_file", path: "README.md", selection: { kind: "whole_file" } },
        ],
      },
    });
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      lifecycle: "abandoned",
      input: { text: "", attachments: [] },
    });
  });
});

describe("closing a terminal tab", () => {
  function openTerminal(queryClient: QueryClient): string {
    queryClient.setQueryData(TERMINALS_KEY, {
      terminals: [{ id: "t1" }, { id: "t2" }],
    });
    return open({ kind: "terminal", terminalId: "t1" });
  }

  it("kills the terminal and drops it from the cached list once confirmed", async () => {
    const { closeTab, dialog, daemon, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(daemon.requests).toEqual([["killTerminal", "t1"]]);
    expect(queryClient.getQueryData(TERMINALS_KEY)).toEqual({ terminals: [{ id: "t2" }] });
  });

  it("keeps the tab and the terminal when cancelled", async () => {
    const { closeTab, dialog, daemon, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(daemon.requests).toEqual([]);
  });

  it("refetches the terminal list when the daemon cannot kill the terminal", async () => {
    const { closeTab, dialog, daemon, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    daemon.killSucceeds = false;
    dialog.answer(true);

    await closeTab(WORKSPACE_KEY, tabId);

    await vi.waitFor(() =>
      expect(queryClient.getQueryState(TERMINALS_KEY)?.isInvalidated).toBe(true),
    );
  });

  it("reports the tab as closing while its prompt is open and asks only once", async () => {
    const { closeTab, closing, dialog, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    let answer: (confirmed: boolean) => void = () => {};
    dialog.answer(new Promise<boolean>((resolve) => (answer = resolve)));

    const first = closeTab(WORKSPACE_KEY, tabId);
    await vi.waitFor(() => expect(dialog.prompts).toHaveLength(1));
    expect(closing.getState()[WORKSPACE_KEY]?.has(tabId)).toBe(true);
    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    answer(false);
    await first;
    expect(closing.getState()[WORKSPACE_KEY]?.has(tabId)).toBe(false);
    expect(dialog.prompts).toHaveLength(1);
  });
});

describe("closing an agent tab", () => {
  it("archives an idle agent without asking", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1");
    const tabId = open({ kind: "agent", agentId: "a1" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "a1"]]));
  });

  it("asks before archiving a running agent", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1", { status: "running" });
    const tabId = open({ kind: "agent", agentId: "a1" });
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "a1"]]));
  });

  it("keeps a running agent and its tab when cancelled", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1", { status: "running" });
    const tabId = open({ kind: "agent", agentId: "a1" });
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(daemon.requests).toEqual([]);
  });

  it("only releases a subagent's open-tab label, leaving it running", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("child", { status: "running", parentAgentId: "parent" });
    const tabId = open({ kind: "agent", agentId: "child" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    expect(daemon.requests).toEqual([["updateAgent", "child", ["false"]]]);
  });

  it("keeps a subagent tab and reports why when the host is unreachable", async () => {
    const { closeTab, disconnect, errors } = setup();
    seedAgent("child", { parentAgentId: "parent" });
    const tabId = open({ kind: "agent", agentId: "child" });
    disconnect();

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(errors).toHaveLength(1);
  });

  it("dismisses an agent's sheet without archiving it", async () => {
    const { closeTab, daemon } = setup();
    seedAgent("parent");
    seedAgent("child", { parentAgentId: "parent" });
    open({ kind: "file", path: "src/a.ts" });
    useWorkspaceLayoutStore.getState().setLayoutMode("compact");
    const tabId = open({ kind: "agent", agentId: "child" });
    const sheetTabIds = () =>
      useWorkspaceLayoutStore
        .getState()
        .sheetsByWorkspace[WORKSPACE_KEY]?.map((sheet) => sheet.tab.tabId) ?? [];
    expect(sheetTabIds()).toEqual([tabId]);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(sheetTabIds()).toEqual([]);
    expect(daemon.requests).toEqual([]);
  });

  it.each<[string, Partial<Agent>, string]>([
    [
      "running delegated subagents",
      {
        activity: {
          delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 2,
        },
      },
      "2 subagents running",
    ],
    [
      "waiting delegated callbacks",
      {
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 1 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 1,
        },
      },
      "Waiting on 1 subagent",
    ],
    [
      "delegated subagent needing input",
      {
        activity: {
          delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 0,
        },
      },
      "1 subagent needs input",
    ],
    [
      "running plugin tasks",
      {
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
          plugins: { running: 1, needsInput: 0 },
          stoppableCount: 1,
        },
      },
      "1 background task running",
    ],
    [
      "plugin task needing input",
      {
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
          plugins: { running: 0, needsInput: 1 },
          stoppableCount: 0,
        },
      },
      "1 background task needs input",
    ],
    [
      "provider background work",
      {
        backgroundWork: { count: 1, runningCount: 0 },
      },
      "Background work",
    ],
    [
      "pending permissions",
      {
        pendingPermissions: [
          {
            id: "perm-1",
            provider: "codex",
            name: "bash",
            title: "Run command",
            kind: "tool",
          },
        ],
      },
      "Waiting for permission",
    ],
    [
      "open turn phase",
      {
        turn: {
          phase: "open" as const,
          turnId: "turn-1",
          startedAt: new Date("2026-04-01T03:00:00.000Z"),
          cancellationRequestId: null,
        },
      },
      "still running",
    ],
  ])(
    "asks before archiving an idle root agent tab with %s and keeps it when cancelled",
    async (_label, overrides, expectedSnippet) => {
      const { closeTab, dialog, daemon } = setup();
      seedAgent("a1", overrides);
      const tabId = open({ kind: "agent", agentId: "a1" });
      dialog.answer(false);

      await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

      expect(dialog.prompts).toHaveLength(1);
      expect(dialog.prompts[0]?.message).toContain(expectedSnippet);
      expect(openTabIds()).toContain(tabId);
      expect(daemon.requests).toEqual([]);
    },
  );

  it("archives an idle root agent with active subagents once confirmed", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1", {
      activity: {
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      },
    });
    const tabId = open({ kind: "agent", agentId: "a1" });
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(dialog.prompts).toHaveLength(1);
    expect(openTabIds()).not.toContain(tabId);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "a1"]]));
  });

  it("does not prompt when closing a layout-only subagent tab even if it has active descendants", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("child", {
      status: "idle",
      parentAgentId: "parent",
      activity: {
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 2,
      },
    });
    const tabId = open({ kind: "agent", agentId: "child" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(dialog.prompts).toEqual([]);
    expect(daemon.requests).toEqual([["updateAgent", "child", ["false"]]]);
  });
});

describe("closing a pane", () => {
  function openSidePane(): { paneId: string; tabIds: string[] } {
    open({ kind: "file", path: "src/stays.ts" });
    const paneId = useWorkspaceLayoutStore
      .getState()
      .splitPaneEmpty(WORKSPACE_KEY, { targetPaneId: "main", position: "right" });
    if (!paneId) throw new Error("Pane did not split");
    seedAgent("a1");
    return {
      paneId,
      tabIds: [
        open({ kind: "agent", agentId: "a1" }),
        open({ kind: "terminal", terminalId: "t1" }),
      ],
    };
  }

  function paneIds(): string[] {
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
    return collectAllPanes(layout.root).map((pane) => pane.id);
  }

  it("asks once, tears down every tab and removes the pane", async () => {
    const { closePane, dialog, daemon } = setup();
    const { paneId, tabIds } = openSidePane();
    dialog.answer(true);

    await expect(closePane(WORKSPACE_KEY, paneId)).resolves.toBe(true);

    expect(dialog.prompts).toHaveLength(1);
    expect(daemon.requests).toEqual([["closeItems", { agentIds: ["a1"], terminalIds: ["t1"] }]]);
    expect(paneIds()).not.toContain(paneId);
    for (const tabId of tabIds) expect(openTabIds()).not.toContain(tabId);
  });

  it("keeps the pane and its tabs when cancelled", async () => {
    const { closePane, dialog, daemon } = setup();
    const { paneId, tabIds } = openSidePane();
    dialog.answer(false);

    await expect(closePane(WORKSPACE_KEY, paneId)).resolves.toBe(false);

    expect(daemon.requests).toEqual([]);
    expect(paneIds()).toContain(paneId);
    expect(openTabIds()).toEqual(expect.arrayContaining(tabIds));
  });
});

describe("bulk close active work warnings", () => {
  it("annotates the bulk close confirmation when archive-on-close root tabs have active work", async () => {
    const { closeTabs, dialog, daemon } = setup();
    seedAgent("root-active", {
      status: "idle",
      activity: {
        delegated: { running: 2, needsInput: 0, waitingCallbacks: 2 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 3,
      },
    });
    seedAgent("root-idle", { status: "idle" });
    const activeTab = open({ kind: "agent", agentId: "root-active" });
    const idleTab = open({ kind: "agent", agentId: "root-idle" });
    dialog.answer(false);

    await expect(closeTabs(WORKSPACE_KEY, [activeTab, idleTab], "others")).resolves.toBe(false);

    expect(dialog.prompts).toHaveLength(1);
    expect(dialog.prompts[0]?.message).toContain("This will archive 2 agent(s).");
    expect(dialog.prompts[0]?.message).toContain(
      "1 agent tab still has active work (2 subagents running · 1 background task running) and will be stopped.",
    );
    expect(daemon.requests).toEqual([]);
  });

  it("ignores active layout-only subagent tabs when computing bulk archive active warnings", async () => {
    const { closeTabs, dialog } = setup();
    seedAgent("root-idle", { status: "idle" });
    seedAgent("child-running", {
      status: "running",
      parentAgentId: "root-idle",
      activity: {
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      },
    });
    const rootTab = open({ kind: "agent", agentId: "root-idle" });
    const childTab = open({ kind: "agent", agentId: "child-running" });
    dialog.answer(false);

    await expect(closeTabs(WORKSPACE_KEY, [rootTab, childTab], "others")).resolves.toBe(false);

    expect(dialog.prompts).toHaveLength(1);
    expect(dialog.prompts[0]?.message).toBe("This will archive 1 agent(s) and close 1 tab(s).");
  });

  it("combines active-agent and unsaved-tab warnings in one bulk close prompt", async () => {
    const { closeTabs, dialog } = setup();
    seedAgent("root-perm", {
      status: "idle",
      pendingPermissions: [
        {
          id: "perm-1",
          provider: "codex",
          name: "bash",
          title: "Run command",
          kind: "tool",
        },
      ],
    });
    const rootTab = open({ kind: "agent", agentId: "root-perm" });
    const fileTab = open({ kind: "file", path: "src/dirty.ts" });
    setModified(fileTab);
    dialog.answer(false);

    await expect(closeTabs(WORKSPACE_KEY, [rootTab, fileTab], "left")).resolves.toBe(false);

    expect(dialog.prompts).toHaveLength(1);
    expect(dialog.prompts[0]?.message).toContain("Waiting for permission");
    expect(dialog.prompts[0]?.message).toContain("1 tab(s) have unsaved changes.");
  });
});
