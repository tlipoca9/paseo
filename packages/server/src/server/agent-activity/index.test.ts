import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import {
  createAgentActivityCoordinator,
  type AgentActivityChangeEvent,
  type PluginActivityEntrySnapshot,
  type PluginActivityReadSource,
} from "./index.js";
import {
  AgentManager,
  type AgentManagerEvent,
  type ManagedAgent,
} from "../agent/agent-manager.js";
import { AgentStorage, type StoredAgentRecord } from "../agent/agent-storage.js";
import type { FinishSubscriptionSnapshot } from "../agent/finish-subscriptions/index.js";
import { createPaseoToolCatalog } from "../agent/tools/paseo-tools.js";
import { Session } from "../session.js";
import type { WorkspaceAutoName } from "../workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import { createStub } from "../test-utils/class-mocks.js";
import type {
  AgentClient,
  AgentSession,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { createNoopWorkspaceGitService } from "../test-utils/workspace-git-service-stub.js";
import {
  asAgentManager,
  asAgentStorage,
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asGitHubService,
  asPushNotifications,
  asScheduleService,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
  createTestCreationService,
  filterByType,
} from "../test-utils/session-stubs.js";
import type { SessionOutboundMessage } from "../messages.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "../workspace-registry.js";

const NOW = "2026-04-01T12:00:00.000Z";
const silentLogger = pino({ level: "silent" });

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeStoredRecord(
  overrides: Partial<StoredAgentRecord> & Pick<StoredAgentRecord, "id">,
): StoredAgentRecord {
  return {
    provider: "codex",
    cwd: "/workspace/project",
    workspaceId: "ws-1",
    createdAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    lastUserMessageAt: null,
    title: overrides.id,
    labels: {},
    metadata: {},
    lastStatus: "closed",
    lastModeId: null,
    config: null,
    persistence: null,
    archivedAt: null,
    ...overrides,
  };
}

function makeLiveAgent(
  overrides: Partial<ManagedAgent> & Pick<ManagedAgent, "id">,
): ManagedAgent {
  const nowDate = new Date(NOW);
  return {
    id: overrides.id,
    provider: "codex",
    cwd: "/workspace/project",
    workspaceId: "ws-1",
    session: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    },
    config: { provider: "codex", cwd: "/workspace/project" },
    lifecycle: "idle",
    createdAt: nowDate,
    updatedAt: nowDate,
    availableModes: [],
    currentModeId: null,
    pendingPermissions: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    pendingReplacement: false,
    labels: {},
    metadata: {},
    attention: { requiresAttention: false },
    background: false,
    internal: false,
    ...overrides,
  } as ManagedAgent;
}

class FakeActivityHarness {
  readonly agentListeners = new Set<(event: AgentManagerEvent) => void>();
  readonly finishListeners = new Set<(items: FinishSubscriptionSnapshot[]) => void>();
  readonly pluginListeners = new Set<() => void>();

  readonly backgroundWork = new Map<string, AgentBackgroundWorkSummary>();
  readonly runningProviderSubagents = new Map<string, Set<string>>();
  finishSubs: FinishSubscriptionSnapshot[] = [];
  readonly pluginEntries = new Map<string, PluginActivityEntrySnapshot[]>();
  readonly clearedPluginAgents: string[] = [];
  liveAgents: ManagedAgent[] = [];

  nowIso = "2026-04-01T12:00:00.000Z";

  createCoordinator(options?: { localServerId?: string; withPluginSource?: boolean }) {
    const pluginActivitySource: PluginActivityReadSource | undefined = options?.withPluginSource
      ? {
          getAgentEntries: (agentId) => this.pluginEntries.get(agentId) ?? [],
          listAllEntriesByAgent: () => this.pluginEntries,
          hasWakingWork: (agentId) =>
            (this.pluginEntries.get(agentId) ?? []).some((entry) => entry.wakesAgent === true),
          clearAgentEverywhere: (agentId) => {
            this.clearedPluginAgents.push(agentId);
            if (this.pluginEntries.delete(agentId)) {
              this.emitPluginChange();
            }
          },
          subscribe: (listener) => {
            this.pluginListeners.add(listener);
            return () => {
              this.pluginListeners.delete(listener);
            };
          },
        }
      : undefined;

    return createAgentActivityCoordinator({
      agentManager: {
        subscribe: (callback) => {
          this.agentListeners.add(callback);
          return () => {
            this.agentListeners.delete(callback);
          };
        },
        getAgentBackgroundWorkSummary: (agentId) => this.backgroundWork.get(agentId),
        getRunningProviderSubagentIds: (agentId) => this.runningProviderSubagents.get(agentId),
        listAgents: () => this.liveAgents,
      },
      finishSubscriptions: {
        list: () => this.finishSubs,
        subscribe: (listener) => {
          this.finishListeners.add(listener);
          return () => {
            this.finishListeners.delete(listener);
          };
        },
      },
      pluginActivitySource,
      localServerId: options?.localServerId ?? "srv-local",
      logger: silentLogger,
      now: () => this.nowIso,
    });
  }

  emitAgent(event: AgentManagerEvent): void {
    for (const listener of Array.from(this.agentListeners)) {
      listener(event);
    }
  }

  emitFinishSubs(items: FinishSubscriptionSnapshot[]): void {
    this.finishSubs = items;
    for (const listener of Array.from(this.finishListeners)) {
      listener(items);
    }
  }

  emitPluginChange(): void {
    for (const listener of Array.from(this.pluginListeners)) {
      listener();
    }
  }
}

describe("AgentActivityCoordinator", () => {
  test("seeds active and archived records synchronously at start, including dormant parents", () => {
    const harness = new FakeActivityHarness();
    const coordinator = harness.createCoordinator();
    harness.finishSubs = [
      {
        id: "sub-1",
        callerAgentId: "dormant-parent",
        childAgentId: "remote-child",
        serverId: "srv-remote",
        pending: false,
      },
    ];

    coordinator.start([
      makeStoredRecord({ id: "dormant-parent", workspaceId: "ws-1", lastStatus: "closed" }),
      makeStoredRecord({
        id: "archived-child",
        workspaceId: "ws-1",
        lastStatus: "running",
        archivedAt: NOW,
        labels: { [PARENT_AGENT_ID_LABEL]: "dormant-parent" },
      }),
    ]);

    expect(coordinator.getSummary("dormant-parent")).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 0,
    });
    expect(coordinator.getSummary("archived-child")).toBeUndefined();

    // History-read agent_state for an archived record never resurrects it.
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "archived-child",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "dormant-parent" },
      }),
    });

    expect(coordinator.getSummary("dormant-parent")).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 0,
    });

    coordinator.close();
  });

  test("coalesces same-tick updates into one microtask emission and stays silent on usage_updated or no-op state", async () => {
    const harness = new FakeActivityHarness();
    const coordinator = harness.createCoordinator();
    coordinator.start([
      makeStoredRecord({ id: "parent", workspaceId: "ws-1", lastStatus: "idle" }),
      makeStoredRecord({
        id: "child-1",
        workspaceId: "ws-1",
        lastStatus: "idle",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
      makeStoredRecord({
        id: "child-2",
        workspaceId: "ws-1",
        lastStatus: "idle",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    ]);

    const events: AgentActivityChangeEvent[] = [];
    const parentSummaries: Array<ReturnType<typeof coordinator.getSummary>> = [];
    const unsubAll = coordinator.subscribeAll((event) => events.push(event));
    const unsubParent = coordinator.subscribeAgent("parent", (summary) =>
      parentSummaries.push(summary),
    );
    expect(coordinator.listenerCount).toBe(2);

    // Two children start in the same tick -> single coalesced emission.
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child-2",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });

    await flushMicrotasks();

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      changedAgentIds: ["parent"],
      affectedWorkspaceIds: ["ws-1"],
    });
    expect(parentSummaries).toEqual([
      {
        delegated: { running: 2, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 2,
      },
    ]);

    // High-frequency usage_updated stream events and non-structural agent_state edits emit zero broadcasts.
    harness.emitAgent({
      type: "agent_stream",
      agentId: "child-1",
      event: {
        type: "usage_updated",
        provider: "codex",
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
    });
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        updatedAt: new Date("2026-04-01T12:05:00.000Z"),
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    harness.emitAgent({
      type: "provider_subagent",
      event: {
        type: "timeline",
        parentAgentId: "parent",
        subagentId: "psub-1",
        provider: "codex",
        epoch: "e1",
        row: {
          seq: 1,
          item: { type: "assistant_message", text: "progress" },
          provider: "codex",
          timestamp: NOW,
        },
      },
    });

    await flushMicrotasks();
    expect(events).toHaveLength(1);
    expect(parentSummaries).toHaveLength(1);

    // Same-tick transient flip (running -> idle -> running) produces zero net diff -> zero broadcasts.
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child-1",
        workspaceId: "ws-1",
        lifecycle: "idle",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });

    await flushMicrotasks();
    expect(events).toHaveLength(1);

    // Double unsubscribe is idempotent and leaves zero listeners.
    unsubAll();
    unsubAll();
    unsubParent();
    unsubParent();
    expect(coordinator.listenerCount).toBe(0);

    coordinator.close();
  });

  test("synchronously reflects onArchiveStateChanged before state dispatch, blocks history-read resurrection, and supports unarchive", async () => {
    const harness = new FakeActivityHarness();
    const coordinator = harness.createCoordinator({ withPluginSource: true });
    coordinator.start([
      makeStoredRecord({ id: "parent", workspaceId: "ws-1", lastStatus: "idle" }),
      makeStoredRecord({
        id: "child",
        workspaceId: "ws-1",
        lastStatus: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    ]);
    harness.pluginEntries.set("child", [
      {
        pluginId: "paseo-bg-shell",
        id: "task-1",
        agentId: "child",
        state: "running",
        wakesAgent: true,
        hasStopHandler: true,
      },
    ]);
    harness.emitPluginChange();

    expect(coordinator.getSummary("parent")).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 1,
    });
    expect(coordinator.hasPluginWakingWork("child")).toBe(true);

    // Archive hook updates getSummary synchronously before microtask flush or state dispatch.
    coordinator.hooks.onArchiveStateChanged("child", true);
    expect(coordinator.getSummary("parent")).toBeUndefined();
    expect(harness.clearedPluginAgents).toContain("child");
    expect(coordinator.hasPluginWakingWork("child")).toBe(false);

    // History-read agent_state for archived child does not resurrect it.
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    expect(coordinator.getSummary("parent")).toBeUndefined();

    // Unarchive clears archived gate; following agent_state restores the node.
    coordinator.hooks.onArchiveStateChanged("child", false);
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    expect(coordinator.getSummary("parent")).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 1,
    });

    coordinator.close();
  });

  test("tracks bucket-typed workspace activity timestamps and clears them on drain", async () => {
    const harness = new FakeActivityHarness();
    const coordinator = harness.createCoordinator();
    harness.nowIso = "2026-04-01T12:00:00.000Z";
    coordinator.start([
      makeStoredRecord({ id: "parent", workspaceId: "ws-1", lastStatus: "idle" }),
      makeStoredRecord({
        id: "child",
        workspaceId: "ws-1",
        lastStatus: "idle",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    ]);

    expect(coordinator.getWorkspaceActivityTimestamps("ws-1")).toEqual([]);

    // Child starts running -> running timestamp stamped.
    harness.nowIso = "2026-04-01T12:01:00.000Z";
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child",
        workspaceId: "ws-1",
        lifecycle: "running",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    expect(coordinator.getWorkspaceActivityTimestamps("ws-1")).toEqual([
      { bucket: "running", changedAtIso: "2026-04-01T12:01:00.000Z" },
    ]);

    // Child hits a permission prompt -> needs_input stamped with newer time while running clears.
    harness.nowIso = "2026-04-01T12:02:00.000Z";
    const pendingPermissions = new Map([
      [
        "perm-1",
        {
          id: "perm-1",
          provider: "codex" as const,
          name: "Bash",
          kind: "tool" as const,
        },
      ],
    ]);
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child",
        workspaceId: "ws-1",
        lifecycle: "running",
        pendingPermissions,
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    expect(coordinator.getWorkspaceActivityTimestamps("ws-1")).toEqual([
      { bucket: "needs_input", changedAtIso: "2026-04-01T12:02:00.000Z" },
    ]);

    // Child returns to idle -> timestamps clear.
    harness.nowIso = "2026-04-01T12:03:00.000Z";
    harness.emitAgent({
      type: "agent_state",
      agent: makeLiveAgent({
        id: "child",
        workspaceId: "ws-1",
        lifecycle: "idle",
        labels: { [PARENT_AGENT_ID_LABEL]: "parent" },
      }),
    });
    expect(coordinator.getWorkspaceActivityTimestamps("ws-1")).toEqual([]);

    coordinator.close();
  });

  test("close() detaches upstream listeners and cancels pending microtask flush", async () => {
    const harness = new FakeActivityHarness();
    const coordinator = harness.createCoordinator({ withPluginSource: true });
    coordinator.start([makeStoredRecord({ id: "parent", workspaceId: "ws-1", lastStatus: "idle" })]);

    const onChange = vi.fn();
    coordinator.subscribe(onChange);

    expect(harness.agentListeners.size).toBe(1);
    expect(harness.finishListeners.size).toBe(1);
    expect(harness.pluginListeners.size).toBe(1);

    harness.emitFinishSubs([
      {
        id: "sub-1",
        callerAgentId: "parent",
        childAgentId: "remote",
        serverId: "srv-remote",
        pending: false,
      },
    ]);
    // Close before the microtask fires.
    coordinator.close();
    await flushMicrotasks();

    expect(onChange).not.toHaveBeenCalled();
    expect(coordinator.listenerCount).toBe(0);
    expect(harness.agentListeners.size).toBe(0);
    expect(harness.finishListeners.size).toBe(0);
    expect(harness.pluginListeners.size).toBe(0);
  });
});

describe("Server E2E: AgentManager archive hooks, Session projections, WorkspaceDirectory, and paseo-tools", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  test("real AgentManager fires onArchiveStateChanged synchronously on live archive, dormant archive, and unarchive", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-activity-archive-"));
    tempDirs.push(dir);

    const storage = new AgentStorage(join(dir, "agents"), silentLogger);
    await storage.initialize();

    const listenersBySession: Array<Set<(event: AgentStreamEvent) => void>> = [];
    const client: AgentClient = {
      provider: "codex",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      },
      isAvailable: async () => true,
      listModels: async () => [],
      createSession: async (config) => {
        const listeners = new Set<(event: AgentStreamEvent) => void>();
        listenersBySession.push(listeners);
        const session: AgentSession = {
          provider: "codex",
          capabilities: client.capabilities,
          id: `sess-${listenersBySession.length}`,
          cwd: config.cwd,
          run: async () => ({ sessionId: `sess-${listenersBySession.length}`, finalText: "" }),
          stream: async function* () {},
          interrupt: async () => {},
          close: async () => {},
          subscribe: (cb) => {
            listeners.add(cb);
            return () => listeners.delete(cb);
          },
          getAvailableModes: async () => [],
          getCurrentMode: async () => null,
          getPendingPermissions: () => [],
          respondToPermission: async () => {},
          describePersistence: () => ({
            provider: "codex",
            sessionId: `sess-${listenersBySession.length}`,
          }),
        };
        return session;
      },
      resumeSession: async (handle, config) => client.createSession(config),
    };

    const manager = new AgentManager({
      logger: silentLogger,
      registry: storage,
      clients: { codex: client },
    });

    const coordinator = createAgentActivityCoordinator({
      agentManager: manager,
      localServerId: "srv-local",
      logger: silentLogger,
    });
    manager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    const parent = await manager.createAgent(
      {
        provider: "codex",
        cwd: dir,
      },
      undefined,
      { workspaceId: "ws-1" },
    );
    const child = await manager.createAgent(
      {
        provider: "codex",
        cwd: dir,
      },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );

    // Make child active by emitting turn_started on child's session.
    for (const listener of listenersBySession[1]!) {
      listener({ type: "turn_started", provider: "codex", turnId: "t-1" });
    }
    await flushMicrotasks();

    expect(coordinator.getSummary(parent.id)).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 1,
    });

    // Spy on agent_state order: coordinator summary must already be cleared when archive emits state!
    let summaryDuringArchiveStateDispatch: ReturnType<typeof coordinator.getSummary> | "not-called" =
      "not-called";
    const unsub = manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === child.id) {
          summaryDuringArchiveStateDispatch = coordinator.getSummary(parent.id);
        }
      },
      { replayState: false },
    );

    await manager.archiveAgent(child.id);
    unsub();

    expect(summaryDuringArchiveStateDispatch).toBeUndefined();
    expect(coordinator.getSummary(parent.id)).toBeUndefined();

    // Unarchive restores child into coordinator cleanly.
    const unarchived = await manager.unarchiveSnapshot(child.id);
    expect(unarchived).toBe(true);

    // Dormant archive via archiveSnapshot also invokes onArchiveStateChanged(true) before dispatchStoredAgentState.
    const archivedEvents: Array<{ id: string; archived: boolean }> = [];
    const originalHook = coordinator.hooks.onArchiveStateChanged.bind(coordinator.hooks);
    manager.setAgentActivityHooks({
      ...coordinator.hooks,
      onArchiveStateChanged(id, archived) {
        archivedEvents.push({ id, archived });
        originalHook(id, archived);
      },
    });

    await manager.archiveSnapshot(child.id, new Date().toISOString());
    expect(archivedEvents).toContainEqual({ id: child.id, archived: true });

    // Unarchive again triggers onArchiveStateChanged(false).
    const unarchivedAgain = await manager.unarchiveSnapshot(child.id);
    expect(unarchivedAgain).toBe(true);
    expect(archivedEvents).toContainEqual({ id: child.id, archived: false });

    coordinator.close();
    await manager.closeAgent(parent.id).catch(() => undefined);
    await manager.flushForShutdown();
  });

  test("Session enriches activity on fetch_agents (with status_priority sort), emits parent updates on child transitions, stays silent on usage_updated, exposes get_agent_status activity, and leaves zero listener leaks on cleanup", async () => {
    const harness = new FakeActivityHarness();
    harness.nowIso = "2026-04-01T12:05:00.000Z";

    const parentRecord = makeStoredRecord({
      id: "parent-dormant",
      workspaceId: "ws-1",
      lastStatus: "closed",
      updatedAt: "2026-04-01T12:00:00.000Z",
    });
    const idleRecord = makeStoredRecord({
      id: "idle-root",
      workspaceId: "ws-2",
      lastStatus: "idle",
      updatedAt: "2026-04-01T12:04:00.000Z",
    });
    const childLive = makeLiveAgent({
      id: "child-live",
      workspaceId: "ws-1",
      lifecycle: "idle",
      labels: { [PARENT_AGENT_ID_LABEL]: "parent-dormant" },
    });
    const childRecord = makeStoredRecord({
      id: "child-live",
      workspaceId: "ws-1",
      lastStatus: "idle",
      labels: { [PARENT_AGENT_ID_LABEL]: "parent-dormant" },
    });

    const records = new Map<string, StoredAgentRecord>([
      [parentRecord.id, parentRecord],
      [idleRecord.id, idleRecord],
      [childRecord.id, childRecord],
    ]);

    const project: PersistedProjectRecord = {
      projectId: "proj-1",
      rootPath: "/workspace/project",
      kind: "git",
      displayName: "project",
      customName: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };
    const workspaces: PersistedWorkspaceRecord[] = [
      {
        workspaceId: "ws-1",
        projectId: "proj-1",
        cwd: "/workspace/project",
        kind: "local_checkout",
        displayName: "main",
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
      {
        workspaceId: "ws-2",
        projectId: "proj-1",
        cwd: "/workspace/project-2",
        kind: "local_checkout",
        displayName: "other",
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
    ];

    const coordinator = harness.createCoordinator();
    coordinator.start(Array.from(records.values()));

    const liveAgentsById = new Map<string, ManagedAgent>([[childLive.id, childLive]]);
    const providerStub = createProviderSnapshotManagerStub();
    providerStub.listRegisteredProviderIds.mockReturnValue(["codex"]);

    const agentManagerStub = asAgentManager({
      listAgents: () => Array.from(liveAgentsById.values()),
      getAgent: (id: string) => liveAgentsById.get(id),
      getAgentBackgroundWorkSummary: (id: string) => harness.backgroundWork.get(id),
      getRunningProviderSubagentIds: (id: string) => harness.runningProviderSubagents.get(id),
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        harness.agentListeners.add(callback);
        return () => {
          harness.agentListeners.delete(callback);
        };
      },
    });
    const agentStorageStub = asAgentStorage({
      get: async (id: string) => records.get(id),
      listAll: async () => Array.from(records.values()),
    });

    const createSession = (messages: SessionOutboundMessage[]) =>
      new Session({
        clientId: `client-${Math.random().toString(36).slice(2)}`,
        permissions: OWNER_PERMISSIONS,
        onMessage: (msg) => messages.push(msg),
        logger: silentLogger,
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: "/tmp/paseo-activity-test",
        agentManager: agentManagerStub,
        agentStorage: agentStorageStub,
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        activityCoordinator: coordinator,
        projectRegistry: {
          list: async () => [project],
          get: async (id: string) => (id === project.projectId ? project : null),
          getOrCreateActiveByRoot: vi.fn(),
          upsert: vi.fn(),
          archive: vi.fn(),
          remove: vi.fn(),
          initialize: vi.fn(),
          existsOnDisk: vi.fn(),
        } as never,
        workspaceRegistry: {
          listActive: async () => workspaces,
          listAll: async () => workspaces,
          get: async (id: string) => workspaces.find((w) => w.workspaceId === id) ?? null,
        } as never,
        scheduleService: asScheduleService(),
        checkoutDiffManager: asCheckoutDiffManager({}),
        github: asGitHubService({}),
        workspaceGitService: createNoopWorkspaceGitService(),
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        workspaceAutoName: createStub<WorkspaceAutoName>({}),
        daemonConfigStore: asDaemonConfigStore({
          readServicePorts: async () => undefined,
          get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
          onChange: () => () => {},
        }),
        stt: null,
        tts: null,
        terminalManager: null,
        providerSnapshotManager: providerStub.manager,
      });

    // Connect Session 1 and subscribe to agents & workspaces.
    const messages1: SessionOutboundMessage[] = [];
    const session1 = createSession(messages1);
    await session1.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-agents-1",
      subscribe: { subscriptionId: "sub-agents" },
      sort: [
        { key: "status_priority", direction: "asc" },
        { key: "updated_at", direction: "desc" },
      ],
    });
    await session1.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-ws-1",
      subscribe: { subscriptionId: "sub-ws" },
    });
    const wsFetchResp = filterByType(messages1, "fetch_workspaces_response")[0];
    expect(wsFetchResp).toBeDefined();
    expect(wsFetchResp!.payload.error).toBeUndefined();

    expect(coordinator.listenerCount).toBe(1);

    // Transition child-live -> running; dormant parent gets activity + workspace ws-1 becomes running.
    childLive.lifecycle = "running";
    harness.emitAgent({ type: "agent_state", agent: childLive });

    await vi.waitFor(() => {
      const parentUpdate = filterByType(messages1, "agent_update").find(
        (msg) => msg.payload.kind === "upsert" && msg.payload.agent.id === "parent-dormant",
      );
      expect(parentUpdate).toBeDefined();
      if (parentUpdate && parentUpdate.payload.kind === "upsert") {
        expect(parentUpdate.payload.agent.activity).toEqual({
          delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 1,
        });
      }

      const ws1Update = [...filterByType(messages1, "workspace_update")]
        .reverse()
        .find((msg) => msg.payload.kind === "upsert" && msg.payload.workspace.id === "ws-1");
      expect(ws1Update).toBeDefined();
      if (ws1Update && ws1Update.payload.kind === "upsert") {
        expect(ws1Update.payload.workspace.status).toBe("running");
      }
    });

    // Fetch agents sorted by status_priority: dormant parent (running via activity) sorts ahead of idle-root!
    const beforeFetchLen = messages1.length;
    await session1.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-agents-sorted",
      sort: [
        { key: "status_priority", direction: "asc" },
        { key: "updated_at", direction: "desc" },
      ],
    });
    const sortedResponse = filterByType(
      messages1.slice(beforeFetchLen),
      "fetch_agents_response",
    )[0];
    expect(sortedResponse).toBeDefined();
    const orderedIds = sortedResponse!.payload.entries.map((entry) => entry.agent.id);
    expect(orderedIds.indexOf("parent-dormant")).toBeLessThan(orderedIds.indexOf("idle-root"));

    // Child usage_updated emits zero agent_update / workspace_update messages.
    const countBeforeUsage = messages1.length;
    harness.emitAgent({
      type: "agent_stream",
      agentId: "child-live",
      event: {
        type: "usage_updated",
        provider: "codex",
        usage: { inputTokens: 500, outputTokens: 100 },
      },
    });
    await flushMicrotasks(8);
    expect(filterByType(messages1.slice(countBeforeUsage), "agent_update")).toHaveLength(0);
    expect(filterByType(messages1.slice(countBeforeUsage), "workspace_update")).toHaveLength(0);

    // Verify paseo-tools get_agent_status exposes activity for stored (dormant) parent too!
    const toolCatalog = createPaseoToolCatalog({
      agentManager: agentManagerStub,
      agentStorage: agentStorageStub,
      providerSnapshotManager: providerStub.manager,
      activityCoordinator: coordinator,
      logger: silentLogger,
    });
    const statusResult = await toolCatalog.executeTool("get_agent_status", {
      agentId: "parent-dormant",
    });
    const structured = statusResult.structuredContent as {
      status: string;
      snapshot: { activity?: unknown };
    };
    expect(structured.status).toBe("closed");
    expect(structured.snapshot.activity).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 1,
    });

    // Connect/disconnect multiple sessions -> zero listener leaks!
    const messages2: SessionOutboundMessage[] = [];
    const session2 = createSession(messages2);
    await session2.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-s2",
      subscribe: { subscriptionId: "sub-s2" },
    });
    expect(coordinator.listenerCount).toBe(2);

    await session1.cleanup();
    expect(coordinator.listenerCount).toBe(1);
    await session2.cleanup();
    expect(coordinator.listenerCount).toBe(0);

    coordinator.close();
  });
});
