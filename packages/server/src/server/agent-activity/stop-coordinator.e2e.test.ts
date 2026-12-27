import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { openDaemonDatabase } from "../database/index.js";
import { AgentManager } from "../agent/agent-manager.js";
import { sendPreparedPromptToAgent, waitForQueuedRunStart } from "../agent/agent-prompt.js";
import type {
  AgentClient,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { AgentStorage } from "../agent/agent-storage.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
} from "../agent/agent-messages/index.js";
import {
  createFinishObservation,
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
} from "../agent/finish-subscriptions/index.js";
import type { SessionOutboundMessage } from "../messages.js";
import { PluginRuntime, type PluginPaseoSessionHost } from "../plugins/runtime.js";
import { Session } from "../session.js";
import { createStub } from "../test-utils/class-mocks.js";
import { createTestPaseoDaemon, DaemonClient } from "../test-utils/index.js";
import {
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
import { createNoopWorkspaceGitService } from "../test-utils/workspace-git-service-stub.js";
import type { WorkspaceAutoName } from "../workspace-auto-name.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "../workspace-registry.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import {
  createAgentActivityCoordinator,
  createStopCoordinator,
  PluginActivityRegistry,
  type StopCoordinator,
} from "./index.js";

const silentLogger = pino({ level: "silent" });
const NOW = "2026-04-01T12:00:00.000Z";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writePluginDir(input: { id: string; serverSource: string }): Promise<string> {
  const dir = await makeTempDir(`paseo-stop-plugin-e2e-${input.id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id: input.id,
      requirements: { paseo: ">=0.18.0" },
    }),
    "utf8",
  );
  await writeFile(path.join(dir, "index.server.ts"), input.serverSource, "utf8");
  return dir;
}

function createFakePluginSessionHost(): PluginPaseoSessionHost {
  return {
    async attachPluginSocket(pluginId, socket) {
      const closed = new Promise<void>((resolve) => socket.once("close", resolve));
      socket.on("message", (data) => {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as { type?: string; clientId?: string };
        if (parsed.type !== "hello" || parsed.clientId !== `plugin:${pluginId}`) return;
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv-stop-e2e",
                hostname: "srv-stop-e2e",
                version: "0.18.2",
                protocolHash: PROTOCOL_BUILD_HASH,
                features: {},
              },
            },
          }),
        );
      });
      return { closed };
    },
  };
}

class ControllableTestSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities: AgentClient["capabilities"] = {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsSessionListing: false,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  };
  readonly id = randomUUID();
  readonly cwd: string;
  readonly turns: Array<{ turnId: string; prompt: string }> = [];
  interruptCount = 0;
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private activeTurnId: string | null = null;
  private turnSeq = 0;

  constructor(config: AgentSessionConfig) {
    this.cwd = config.cwd;
  }

  private emit(event: AgentStreamEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    const turnId = `turn-${++this.turnSeq}`;
    this.activeTurnId = turnId;
    const promptText = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
    this.turns.push({ turnId, prompt: promptText });
    queueMicrotask(() => {
      this.emit({ type: "turn_started", provider: this.provider, turnId });
    });
    return { turnId };
  }

  async run(prompt: AgentPromptInput) {
    await this.startTurn(prompt);
    return { sessionId: this.id, finalText: "" };
  }

  async *stream(): AsyncGenerator<AgentStreamEvent> {}

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  completeActiveTurn(text: string): void {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    this.activeTurnId = null;
    this.emit({
      type: "timeline",
      provider: this.provider,
      item: { type: "assistant_message", text },
    });
    this.emit({
      type: "turn_completed",
      provider: this.provider,
      turnId,
    });
  }

  async interrupt(): Promise<void> {
    this.interruptCount += 1;
    const turnId = this.activeTurnId;
    this.activeTurnId = null;
    if (turnId) {
      this.emit({
        type: "turn_canceled",
        provider: this.provider,
        reason: "interrupted",
        turnId,
      });
    }
  }

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: null,
      modeId: null,
    };
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode() {}
  getPendingPermissions() {
    return [];
  }
  async respondToPermission() {}
  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }
  async close() {}
}

function createControllableClient() {
  const createdSessions: ControllableTestSession[] = [];
  const client: AgentClient = {
    provider: "codex",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsSessionListing: false,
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
      const session = new ControllableTestSession(config);
      createdSessions.push(session);
      return session;
    },
    resumeSession: async (_handle, config) => {
      const session = new ControllableTestSession(config);
      createdSessions.push(session);
      return session;
    },
  };
  return { client, createdSessions };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

async function startAgentTurn(
  agentManager: AgentManager,
  agentId: string,
  prompt: string,
): Promise<void> {
  const stream = agentManager.streamAgent(agentId, prompt);
  void (async () => {
    for await (const _event of stream) {
      // pump stream until turn completes or is canceled
    }
  })().catch(() => undefined);
  await expect.poll(() => agentManager.getAgent(agentId)?.lifecycle).toBe("running");
}

function createSessionHarness(input: {
  home: string;
  agentManager: AgentManager;
  storage: AgentStorage;
  coordinator: ReturnType<typeof createAgentActivityCoordinator>;
  stopCoordinator?: StopCoordinator;
  permissions?: typeof OWNER_PERMISSIONS;
}) {
  const project: PersistedProjectRecord = {
    projectId: "proj-1",
    rootPath: input.home,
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
      cwd: input.home,
      kind: "local_checkout",
      displayName: "main",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    },
  ];
  const providerStub = createProviderSnapshotManagerStub();
  providerStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
  const outbound: SessionOutboundMessage[] = [];
  const session = new Session({
    clientId: `client-stop-${randomUUID().slice(0, 8)}`,
    permissions: input.permissions ?? OWNER_PERMISSIONS,
    onMessage: (msg) => outbound.push(msg),
    logger: silentLogger,
    downloadTokenStore: asDownloadTokenStore(),
    pushNotifications: asPushNotifications(),
    paseoHome: input.home,
    agentManager: input.agentManager,
    agentStorage: input.storage,
    messageReceipts: createMessageReceiptsStub(),
    agentMessages: createAgentMessageDeliveryStub(),
    creationService: createTestCreationService(),
    activityCoordinator: input.coordinator,
    stopCoordinator: input.stopCoordinator,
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
  return { session, outbound };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("StopCoordinator & agent.activity.stop E2E", () => {
  it("cancels running same-WS multi-level descendants, withdraws queued follow-ups on idle descendants, spares cross-WS/detached children, and emits 0 ghost deferred finish pushes", async () => {
    const home = await makeTempDir("paseo-stop-delegated-e2e-");
    const db = openDaemonDatabase({
      path: path.join(home, "paseo.db"),
      modules: [agentMessageQueueSchema],
      logger: silentLogger,
    });
    const storage = new AgentStorage(path.join(home, "agents"), silentLogger);
    await storage.initialize();

    const { client, createdSessions } = createControllableClient();
    const agentManager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger: silentLogger,
    });

    const attentionEvents: Array<{ agentId: string; reason: string }> = [];
    agentManager.setAgentAttentionCallback((params) => {
      attentionEvents.push({ agentId: params.agentId, reason: params.reason });
    });

    const agentMessages = createAgentMessageDelivery({
      store: createSqliteAgentMessageQueueStore(db),
      paseoHome: home,
      isRunning: (agentId) => agentManager.hasInFlightRun(agentId),
      canSteer: () => false,
      hasPendingPermission: (agentId) =>
        (agentManager.getAgent(agentId)?.pendingPermissions.size ?? 0) > 0,
      subscribe: (listener) =>
        agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state" && event.agent.lifecycle !== "running") {
              listener(event.agent.id);
            }
          },
          { replayState: false },
        ),
      onStop: (listener) => agentManager.onStop(listener),
      dispatch: async (request) => {
        const result = await sendPreparedPromptToAgent({
          agentManager,
          agentStorage: storage,
          agentId: request.recipientId,
          prompt: request.prompt,
          uploadedImages: request.uploadedImages,
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
          replaceRunning: request.replaceRunning,
          admit: request.admit,
          clearPendingPermissions: request.clearPendingPermissions,
          logger: silentLogger,
        });
        return result.disposition;
      },
      awaitStart: (recipientId, started) => waitForQueuedRunStart({ recipientId, started }),
      onError: () => undefined,
      // Keep quiet window long enough that queued messages stay queued during the test
      schedule: (delayMs, callback) => {
        const timer = setTimeout(callback, Math.max(delayMs, 60_000));
        return () => clearTimeout(timer);
      },
    });

    const pluginRegistry = new PluginActivityRegistry({ logger: silentLogger });
    const finishSubscriptions = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(home),
      serverId: "srv-stop-e2e",
      logger: silentLogger,
      messages: () => agentMessages,
      callerIsActive: async (agentId) => {
        const record = await storage.get(agentId);
        return record ? !record.archivedAt : Boolean(agentManager.getAgent(agentId));
      },
      ...createFinishObservation({
        agentManager,
        agentStorage: storage,
        waitForResume: async () => undefined,
        serverId: "srv-stop-e2e",
        logger: silentLogger,
        messages: () => agentMessages,
        hosts: () => {
          throw new Error("Remote hosts not used");
        },
      }),
    });

    const coordinator = createAgentActivityCoordinator({
      agentManager,
      finishSubscriptions,
      agentMessages: () => agentMessages,
      pluginRegistry,
      localServerId: "srv-stop-e2e",
      logger: silentLogger,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    agentMessages.onWithdrawn(({ id }) => finishSubscriptions.withdraw(id));
    agentMessages.onChange((recipientId) => coordinator.notifyAgentMessagesChanged(recipientId));

    await agentMessages.start();
    await finishSubscriptions.start();

    const stopCoordinator = createStopCoordinator({
      getSameWorkspaceDescendantIds: (agentId) => coordinator.getSameWorkspaceDescendantIds(agentId),
      clearDeferredFinish: (agentId) => coordinator.clearDeferredFinish(agentId),
      listPluginEntriesForAgent: (agentId) =>
        coordinator.pluginRegistry.listEntriesForAgent(agentId),
      agentManager,
      agentMessages: () => agentMessages,
      localServerId: "srv-stop-e2e",
      logger: silentLogger,
    });

    cleanups.push(async () => {
      await finishSubscriptions.close();
      await agentMessages.close();
      coordinator.close();
      for (const agent of agentManager.listAgents()) {
        await agentManager.closeAgent(agent.id);
      }
      await storage.flush();
      db.close();
    });

    const parent = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Parent" },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = createdSessions[0]!;

    const childRunning = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Child Running",
      },
      undefined,
      { workspaceId: "ws-1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
    );
    const childRunningSession = createdSessions[1]!;

    const grandchildRunning = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Grandchild Running",
      },
      undefined,
      { workspaceId: "ws-1", labels: { [PARENT_AGENT_ID_LABEL]: childRunning.id } },
    );
    const grandchildSession = createdSessions[2]!;

    const childIdleQueued = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Child Idle Queued",
      },
      undefined,
      { workspaceId: "ws-1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
    );

    const crossWsChild = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Cross-WS Child",
      },
      undefined,
      { workspaceId: "ws-2", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
    );
    const crossWsSession = createdSessions[4]!;

    const detachedChild = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Detached Child",
      },
      undefined,
      { workspaceId: "ws-1" },
    );
    const detachedSession = createdSessions[5]!;

    // Start parent turn, spawn running children, queue follow-up + pending finishSubscription on idle child
    await startAgentTurn(agentManager, parent.id, "orchestrate work");
    await startAgentTurn(agentManager, childRunning.id, "run child");
    await startAgentTurn(agentManager, grandchildRunning.id, "run grandchild");
    await startAgentTurn(agentManager, crossWsChild.id, "run cross-ws");
    await startAgentTurn(agentManager, detachedChild.id, "run detached");

    // Enqueue a follow-up prompt on the idle same-WS child with a pending finishSubscription
    const receipt = await agentMessages.enqueue({
      recipientId: childIdleQueued.id,
      text: "follow up when ready",
      source: { kind: "agent-message", agentId: parent.id },
    });
    const pendingReg = await finishSubscriptions.register(
      {
        callerAgentId: parent.id,
        childAgentId: childIdleQueued.id,
        messageId: receipt.messageId,
      },
      true,
    );
    void receipt.dispatched.then(pendingReg.accept, pendingReg.reject);

    // Register an active finishSubscription on the cross-WS child (must remain untouched!)
    await finishSubscriptions.register({
      callerAgentId: parent.id,
      childAgentId: crossWsChild.id,
    });

    // Complete parent's own turn while waking work is active -> suppressed & deferredFinish recorded (0 pushes)
    parentSession.completeActiveTurn("Waiting on children");
    await expect.poll(() => agentManager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();

    expect(attentionEvents.filter((event) => event.agentId === parent.id)).toEqual([]);

    // Verify stoppableCount aligns 1:1 with the 3 same-WS stoppable descendants
    await expect.poll(() => coordinator.getSummary(parent.id)?.stoppableCount).toBe(3);

    // Execute scoped stop on parent
    const stopResult = await stopCoordinator.stopActivity({
      agentId: parent.id,
      scope: "delegated",
    });
    expect(stopResult).toEqual({
      agentId: parent.id,
      stoppedCount: 3,
      failedCount: 0,
    });

    // Same-WS running descendants are interrupted & idle
    await expect.poll(() => agentManager.hasInFlightRun(childRunning.id)).toBe(false);
    await expect.poll(() => agentManager.hasInFlightRun(grandchildRunning.id)).toBe(false);
    expect(childRunningSession.interruptCount).toBe(1);
    expect(grandchildSession.interruptCount).toBe(1);

    // Idle same-WS descendant's queued prompt AND pending finishSubscription are withdrawn
    expect((await agentMessages.list(childIdleQueued.id)).items).toEqual([]);
    await expect
      .poll(() =>
        finishSubscriptions
          .list()
          .some((sub) => sub.childAgentId === childIdleQueued.id),
      )
      .toBe(false);

    // Cross-WS child and detached child are completely untouched and still running
    expect(agentManager.hasInFlightRun(crossWsChild.id)).toBe(true);
    expect(agentManager.hasInFlightRun(detachedChild.id)).toBe(true);
    expect(crossWsSession.interruptCount).toBe(0);
    expect(detachedSession.interruptCount).toBe(0);
    expect(
      finishSubscriptions.list().some((sub) => sub.childAgentId === crossWsChild.id),
    ).toBe(true);

    // Even if cross-WS child finishes/is archived or waking work drains, parent emits 0 ghost deferred pushes
    // (Also verify right now after stop: 0 pushes on parent)
    await flushMicrotasks();
    expect(attentionEvents.filter((event) => event.agentId === parent.id)).toEqual([]);

    // Also verify a parent whose ONLY waking work is a pending same-WS follow-up transitions
    // wakesAgent true -> false on Stop and emits 0 ghost deferred finish pushes.
    const soloParent = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Solo Parent" },
      undefined,
      { workspaceId: "ws-1" },
    );
    const soloParentSession = createdSessions.at(-1)!;
    const soloChild = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Solo Child",
      },
      undefined,
      { workspaceId: "ws-1", labels: { [PARENT_AGENT_ID_LABEL]: soloParent.id } },
    );

    await startAgentTurn(agentManager, soloParent.id, "queue child work");
    const soloReceipt = await agentMessages.enqueue({
      recipientId: soloChild.id,
      text: "queued follow-up",
      source: { kind: "agent-message", agentId: soloParent.id },
    });
    const soloPendingReg = await finishSubscriptions.register(
      {
        callerAgentId: soloParent.id,
        childAgentId: soloChild.id,
        messageId: soloReceipt.messageId,
      },
      true,
    );
    void soloReceipt.dispatched.then(soloPendingReg.accept, soloPendingReg.reject);

    soloParentSession.completeActiveTurn("Queued follow-up on solo child");
    await expect.poll(() => agentManager.getAgent(soloParent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();
    expect(attentionEvents.filter((event) => event.agentId === soloParent.id)).toEqual([]);
    await expect.poll(() => coordinator.getSummary(soloParent.id)?.stoppableCount).toBe(1);

    const soloStop = await stopCoordinator.stopActivity({
      agentId: soloParent.id,
      scope: "all",
    });
    expect(soloStop).toEqual({
      agentId: soloParent.id,
      stoppedCount: 1,
      failedCount: 0,
    });
    await expect.poll(() => coordinator.getSummary(soloParent.id)).toBeUndefined();
    await flushMicrotasks();
    expect(attentionEvents.filter((event) => event.agentId === soloParent.id)).toEqual([]);
  }, 20_000);

  it("stops real plugin worker onStop handlers with filter, failure isolation, and 0 ghost deferred finish push", async () => {
    const home = await makeTempDir("paseo-stop-plugin-worker-e2e-");
    const storage = new AgentStorage(path.join(home, "agents"), silentLogger);
    await storage.initialize();

    const { client, createdSessions } = createControllableClient();
    const agentManager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger: silentLogger,
    });
    const attentionEvents: Array<{ agentId: string; reason: string }> = [];
    agentManager.setAgentAttentionCallback((params) => {
      attentionEvents.push({ agentId: params.agentId, reason: params.reason });
    });

    const coordinator = createAgentActivityCoordinator({
      agentManager,
      localServerId: "srv-stop-e2e",
      logger: silentLogger,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    const pluginRuntime = new PluginRuntime(silentLogger, "0.18.2", {
      sessionHost: createFakePluginSessionHost(),
    });
    pluginRuntime.bindActivityRegistry(coordinator.pluginRegistry);

    const stopCoordinator = createStopCoordinator({
      getSameWorkspaceDescendantIds: (agentId) => coordinator.getSameWorkspaceDescendantIds(agentId),
      clearDeferredFinish: (agentId) => coordinator.clearDeferredFinish(agentId),
      listPluginEntriesForAgent: (agentId) =>
        coordinator.pluginRegistry.listEntriesForAgent(agentId),
      agentManager,
      stopPluginActivity: (pluginId, agentId, itemId, options) =>
        pluginRuntime.stopPluginActivity(pluginId, agentId, itemId, options),
      localServerId: "srv-stop-e2e",
      logger: silentLogger,
    });

    cleanups.push(async () => {
      await pluginRuntime.stopAll();
      coordinator.close();
      for (const agent of agentManager.listAgents()) {
        await agentManager.closeAgent(agent.id);
      }
      await storage.flush();
    });

    const parent = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Plugin Parent" },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = createdSessions[0]!;

    const pluginDir = await writePluginDir({
      id: "stop-e2e-plugin",
      serverSource: `
        import type { PluginServerContext } from "@getpaseo/plugin/server";

        export default function contribute(server: PluginServerContext) {
          const waking = server.activities.upsert({
            id: "waking-ok",
            agentId: ${JSON.stringify(parent.id)},
            state: "running",
            label: "Waking background command",
            wakesAgent: true,
            onStop: () => {
              waking.remove();
            },
          });

          server.activities.upsert({
            id: "failing-stop",
            agentId: ${JSON.stringify(parent.id)},
            state: "running",
            label: "Failing stop handler",
            onStop: async () => {
              throw new Error("stop handler failed");
            },
          });

          const filtered = server.activities.upsert({
            id: "filtered-item",
            agentId: ${JSON.stringify(parent.id)},
            state: "running",
            label: "Filtered stoppable item",
            onStop: () => {
              filtered.remove();
            },
          });

          server.activities.upsert({
            id: "non-stoppable",
            agentId: ${JSON.stringify(parent.id)},
            state: "running",
            label: "No stop handler",
          });

          return () => undefined;
        }
      `,
    });

    await pluginRuntime.startPlugin("stop-e2e-plugin", pluginDir);
    await expect.poll(() => coordinator.getSummary(parent.id)?.stoppableCount).toBe(3);

    // Parent completes turn while waking-ok is active -> deferred finish recorded, 0 pushes
    await startAgentTurn(agentManager, parent.id, "start background command");
    parentSession.completeActiveTurn("Started background command");
    await expect.poll(() => agentManager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();
    expect(attentionEvents.filter((e) => e.agentId === parent.id)).toEqual([]);

    // 1. Filtered stop targets only filtered-item
    const filteredResult = await stopCoordinator.stopActivity({
      agentId: parent.id,
      scope: "plugins",
      pluginId: "stop-e2e-plugin",
      itemId: "filtered-item",
    });
    expect(filteredResult).toEqual({
      agentId: parent.id,
      stoppedCount: 1,
      failedCount: 0,
    });
    await expect.poll(() => coordinator.getSummary(parent.id)?.stoppableCount).toBe(2);

    // 2. Batch plugin stop hits waking-ok (succeeds) + failing-stop (throws), isolated cleanly
    const batchResult = await stopCoordinator.stopActivity({
      agentId: parent.id,
      scope: "plugins",
    });
    expect(batchResult).toEqual({
      agentId: parent.id,
      stoppedCount: 1,
      failedCount: 1,
    });

    // waking-ok removed, waking work dropped to false, yet parent emits 0 ghost deferred pushes!
    await expect.poll(() => coordinator.hasPluginWakingWork(parent.id)).toBe(false);
    await flushMicrotasks();
    expect(attentionEvents.filter((e) => e.agentId === parent.id)).toEqual([]);
    expect(
      coordinator.pluginRegistry.listEntriesForAgent(parent.id).map((entry) => entry.id),
    ).toEqual(["failing-stop", "non-stoppable"]);
  }, 30_000);

  it("handles agent.activity.stop.request RPC in Session including error and authorization paths", async () => {
    const home = await makeTempDir("paseo-stop-session-e2e-");
    const storage = new AgentStorage(path.join(home, "agents"), silentLogger);
    await storage.initialize();
    const { client } = createControllableClient();
    const agentManager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger: silentLogger,
    });
    const coordinator = createAgentActivityCoordinator({
      agentManager,
      localServerId: "srv-stop-e2e",
      logger: silentLogger,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    const stopActivitySpy = vi.fn(async (input: { agentId: string }) => ({
      agentId: input.agentId,
      stoppedCount: 2,
      failedCount: 1,
    }));
    const stopCoordinator: StopCoordinator = {
      stopActivity: stopActivitySpy,
    };

    cleanups.push(async () => {
      coordinator.close();
      for (const agent of agentManager.listAgents()) {
        await agentManager.closeAgent(agent.id);
      }
      await storage.flush();
    });

    const visible = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Visible" },
      undefined,
      { workspaceId: "ws-1" },
    );
    const archived = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Archived" },
      undefined,
      { workspaceId: "ws-1" },
    );
    await agentManager.archiveAgent(archived.id);

    const { session, outbound } = createSessionHarness({
      home,
      agentManager,
      storage,
      coordinator,
      stopCoordinator,
    });
    cleanups.push(() => session.cleanup());

    // 1. Valid request forwards scope, pluginId, itemId and returns response
    await session.handleMessage({
      type: "agent.activity.stop.request",
      requestId: "req-ok",
      agentId: visible.id,
      scope: "plugins",
      pluginId: "bg-shell",
      itemId: "job-1",
    });
    expect(stopActivitySpy).toHaveBeenCalledWith({
      agentId: visible.id,
      scope: "plugins",
      pluginId: "bg-shell",
      itemId: "job-1",
    });
    expect(filterByType(outbound, "agent.activity.stop.response").at(-1)?.payload).toEqual({
      requestId: "req-ok",
      agentId: visible.id,
      stoppedCount: 2,
      failedCount: 1,
      error: null,
    });

    // 2. Unknown agent returns structured error response
    await session.handleMessage({
      type: "agent.activity.stop.request",
      requestId: "req-unknown",
      agentId: "missing-agent",
      scope: "all",
    });
    expect(filterByType(outbound, "agent.activity.stop.response").at(-1)?.payload).toEqual({
      requestId: "req-unknown",
      agentId: "missing-agent",
      stoppedCount: 0,
      failedCount: 0,
      error: "Unknown agent 'missing-agent'",
    });

    // 3. Archived agent returns structured error response
    await session.handleMessage({
      type: "agent.activity.stop.request",
      requestId: "req-archived",
      agentId: archived.id,
      scope: "all",
    });
    expect(filterByType(outbound, "agent.activity.stop.response").at(-1)?.payload).toEqual({
      requestId: "req-archived",
      agentId: archived.id,
      stoppedCount: 0,
      failedCount: 0,
      error: `Agent is archived: ${archived.id}`,
    });

    // 4. Session without stopCoordinator returns structured error response
    const noStopHarness = createSessionHarness({
      home,
      agentManager,
      storage,
      coordinator,
      stopCoordinator: undefined,
    });
    cleanups.push(() => noStopHarness.session.cleanup());
    await noStopHarness.session.handleMessage({
      type: "agent.activity.stop.request",
      requestId: "req-unconfigured",
      agentId: visible.id,
      scope: "all",
    });
    expect(
      filterByType(noStopHarness.outbound, "agent.activity.stop.response").at(-1)?.payload,
    ).toEqual({
      requestId: "req-unconfigured",
      agentId: visible.id,
      stoppedCount: 0,
      failedCount: 0,
      error: "Agent activity stop is not available on this host.",
    });

    // 5. Read-only session is rejected by operation-permissions
    const readOnlyHarness = createSessionHarness({
      home,
      agentManager,
      storage,
      coordinator,
      stopCoordinator,
      permissions: new Set(["workspace.read"]) as never,
    });
    cleanups.push(() => readOnlyHarness.session.cleanup());
    await readOnlyHarness.session.handleMessage({
      type: "agent.activity.stop.request",
      requestId: "req-denied",
      agentId: visible.id,
      scope: "all",
    });
    expect(filterByType(readOnlyHarness.outbound, "rpc_error").at(-1)?.payload).toMatchObject({
      requestId: "req-denied",
      requestType: "agent.activity.stop.request",
      code: "access_denied",
    });
  });

  it("advertises features.agentActivityStop: true and completes full DaemonClient.stopAgentActivity round-trip over live WebSocket", async () => {
    const { client: codexClient, createdSessions } = createControllableClient();
    const testDaemon = await createTestPaseoDaemon({
      agentClients: { codex: codexClient },
      pluginsEnabled: false,
    });
    cleanups.push(() => testDaemon.close());

    const daemonClient = new DaemonClient({
      url: `ws://127.0.0.1:${testDaemon.port}/ws`,
    });
    cleanups.push(() => daemonClient.close());

    await daemonClient.connect();
    const serverInfo = daemonClient.getLastServerInfoMessage();
    expect(serverInfo?.features?.agentActivity).toBe(true);
    expect(serverInfo?.features?.agentActivityStop).toBe(true);

    const cwd = await makeTempDir("paseo-stop-ws-e2e-");
    const parent = await testDaemon.daemon.agentManager.createAgent(
      { provider: "codex", cwd, title: "WS Parent" },
      undefined,
      { workspaceId: "ws-live" },
    );
    const child = await testDaemon.daemon.agentManager.createAgent(
      {
        provider: "codex",
        cwd,
        title: "WS Child",
      },
      undefined,
      { workspaceId: "ws-live", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
    );

    await startAgentTurn(testDaemon.daemon.agentManager, child.id, "running work");

    const stopResult = await daemonClient.stopAgentActivity({
      agentId: parent.id,
      scope: "all",
    });
    expect(stopResult).toEqual({
      agentId: parent.id,
      stoppedCount: 1,
      failedCount: 0,
    });
    await expect
      .poll(() => testDaemon.daemon.agentManager.hasInFlightRun(child.id))
      .toBe(false);
    expect(createdSessions[1]?.interruptCount).toBe(1);

    // Unknown agent error propagates cleanly through DaemonClient.stopAgentActivity
    await expect(
      daemonClient.stopAgentActivity({
        agentId: "does-not-exist",
        scope: "all",
      }),
    ).rejects.toThrow("Unknown agent 'does-not-exist'");
  }, 30_000);
});
