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
import { parseAgentMessages } from "../agent/agent-messages/envelope.js";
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
import { DaemonConfigStore } from "../daemon-config-store.js";
import type { SessionOutboundMessage } from "../messages.js";
import { PluginService } from "../plugins/index.js";
import { PluginRuntime, type PluginPaseoSessionHost } from "../plugins/runtime.js";
import { Session } from "../session.js";
import { createStub } from "../test-utils/class-mocks.js";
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
  PluginActivityRegistry,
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

async function writePluginDir(input: {
  id: string;
  serverSource: string;
}): Promise<string> {
  const dir = await makeTempDir(`paseo-plugin-e2e-${input.id}-`);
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
                serverId: "srv-e2e",
                hostname: "srv-e2e",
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

interface TurnHandle {
  turnId: string;
  prompt: string;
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
  readonly turns: TurnHandle[] = [];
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
    const turnId = this.activeTurnId;
    this.activeTurnId = null;
    if (turnId) {
      this.emit({ type: "turn_canceled", provider: this.provider, turnId });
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

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Server Plugin Activity E2E Integration", () => {
  it("propagates real plugin worker activities through AgentActivityCoordinator into Session AgentSnapshotPayload and WorkspaceDirectory", async () => {
    const home = await makeTempDir("paseo-plugin-session-e2e-");
    const storage = new AgentStorage(path.join(home, "agents"), silentLogger);
    await storage.initialize();
    const { client } = createControllableClient();
    const agentManager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger: silentLogger,
    });

    let nowIso = "2027-04-01T12:05:00.000Z";
    const coordinator = createAgentActivityCoordinator({
      agentManager,
      localServerId: "srv-e2e",
      logger: silentLogger,
      now: () => nowIso,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    const pluginRuntime = new PluginRuntime(silentLogger, "0.18.2", {
      sessionHost: createFakePluginSessionHost(),
    });
    pluginRuntime.bindActivityRegistry(coordinator.pluginRegistry);

    cleanups.push(async () => {
      await pluginRuntime.stopAll();
      coordinator.close();
      for (const agent of agentManager.listAgents()) {
        await agentManager.closeAgent(agent.id);
      }
      await storage.flush();
    });

    const root = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Root" },
      undefined,
      { workspaceId: "ws-1" },
    );

    const project: PersistedProjectRecord = {
      projectId: "proj-1",
      rootPath: home,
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
        cwd: home,
        kind: "local_checkout",
        displayName: "main",
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
    ];
    const providerStub = createProviderSnapshotManagerStub();
    providerStub.listRegisteredProviderIds.mockReturnValue(["codex"]);

    const createTestSession = (messages: SessionOutboundMessage[]) =>
      new Session({
        clientId: `client-e2e-${Math.random().toString(36).slice(2)}`,
        permissions: OWNER_PERMISSIONS,
        onMessage: (msg) => messages.push(msg),
        logger: silentLogger,
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: home,
        agentManager,
        agentStorage: storage,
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

    const outbound: SessionOutboundMessage[] = [];
    const session = createTestSession(outbound);
    cleanups.push(async () => {
      await session.cleanup();
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-agents",
      subscribe: { subscriptionId: "sub-agents" },
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-ws",
      subscribe: { subscriptionId: "sub-ws" },
    });

    const pluginDir = await writePluginDir({
      id: "e2e-activity-plugin",
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const stepRpc = defineRpc({
          name: "step",
          input: z.object({ action: z.enum(["needs_input", "remove"]) }),
          output: z.object({ ok: z.boolean() }),
        });

        export default function contribute(server: PluginServerContext) {
          const reg = server.activities.upsert({
            id: "build-job",
            agentId: ${JSON.stringify(root.id)},
            state: "running",
            label: "Compiling",
            wakesAgent: false,
            countsAsRunning: true,
            onStop: () => undefined,
          });
          server.handle(stepRpc, ({ action }) => {
            if (action === "needs_input") {
              reg.update({ state: "needs_input", onStop: undefined });
            } else {
              reg.remove();
            }
            return { ok: true };
          });
          return () => undefined;
        }
      `,
    });

    await pluginRuntime.startPlugin("e2e-activity-plugin", pluginDir);

    // 1. Pre-ready running activity propagates to coordinator, Session snapshot, and WorkspaceDirectory.
    await expect
      .poll(() => coordinator.getSummary(root.id))
      .toEqual({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      });
    expect(coordinator.getWorkspaceActivityTimestamps("ws-1")).toEqual([
      { bucket: "running", changedAtIso: "2027-04-01T12:05:00.000Z" },
    ]);

    await vi.waitFor(() => {
      const updates = filterByType(outbound, "agent_update").filter(
        (m) => m.payload.kind === "upsert" && m.payload.agent.id === root.id,
      );
      const last = updates.at(-1);
      expect(last?.payload.kind === "upsert" ? last.payload.agent.activity : undefined).toEqual({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      });
      const wsUpdates = filterByType(outbound, "workspace_update").filter(
        (m) => m.payload.kind === "upsert" && m.payload.workspace.id === "ws-1",
      );
      const lastWs = wsUpdates.at(-1);
      expect(lastWs?.payload.kind === "upsert" ? lastWs.payload.workspace.status : undefined).toBe(
        "running",
      );
    });

    // Cold-start session verifies bucket-typed statusEnteredAt comes from getWorkspaceActivityTimestamps.
    const coldMessages: SessionOutboundMessage[] = [];
    const coldSession = createTestSession(coldMessages);
    try {
      await coldSession.handleMessage({
        type: "fetch_workspaces_request",
        requestId: "req-ws-cold",
      });
      const coldResp = filterByType(coldMessages, "fetch_workspaces_response")[0];
      const coldWs = coldResp?.payload.entries.find((e) => e.id === "ws-1");
      expect(coldWs?.status).toBe("running");
      expect(coldWs?.statusEnteredAt).toBe("2027-04-01T12:05:00.000Z");
    } finally {
      await coldSession.cleanup();
    }

    // 2. Updating entry to needs_input elevates coordinator, Session snapshot, and WorkspaceDirectory.
    nowIso = "2027-04-01T12:06:00.000Z";
    await pluginRuntime.invoke("e2e-activity-plugin", "step", { action: "needs_input" });

    await expect
      .poll(() => coordinator.getSummary(root.id))
      .toEqual({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 1 },
        stoppableCount: 0,
      });

    await vi.waitFor(() => {
      const wsUpdates = filterByType(outbound, "workspace_update").filter(
        (m) => m.payload.kind === "upsert" && m.payload.workspace.id === "ws-1",
      );
      const lastWs = wsUpdates.at(-1);
      expect(lastWs?.payload.kind === "upsert" ? lastWs.payload.workspace.status : undefined).toBe(
        "needs_input",
      );
    });
    expect(coordinator.getWorkspaceActivityTimestamps("ws-1")).toEqual([
      { bucket: "needs_input", changedAtIso: "2027-04-01T12:06:00.000Z" },
    ]);

    // 3. Removing entry clears summary and drops workspace back to done.
    await pluginRuntime.invoke("e2e-activity-plugin", "step", { action: "remove" });
    await expect.poll(() => coordinator.getSummary(root.id)).toBeUndefined();

    await vi.waitFor(() => {
      const updates = filterByType(outbound, "agent_update").filter(
        (m) => m.payload.kind === "upsert" && m.payload.agent.id === root.id,
      );
      const last = updates.at(-1);
      expect(
        last?.payload.kind === "upsert" ? last.payload.agent.activity : "missing",
      ).toBeUndefined();
      const wsUpdates = filterByType(outbound, "workspace_update").filter(
        (m) => m.payload.kind === "upsert" && m.payload.workspace.id === "ws-1",
      );
      const lastWs = wsUpdates.at(-1);
      expect(lastWs?.payload.kind === "upsert" ? lastWs.payload.workspace.status : undefined).toBe(
        "done",
      );
    });
  }, 30_000);

  it("suppresses premature parent finish attention during wakesAgent plugin work, drains on clear, and honors wake-ordering when a message is enqueued before remove", async () => {
    const home = await makeTempDir("paseo-plugin-attn-e2e-");
    const database = openDaemonDatabase({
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

    const delivery = createAgentMessageDelivery({
      store: createSqliteAgentMessageQueueStore(database),
      paseoHome: home,
      schedule: (_delayMs, cb) => {
        const timer = setTimeout(cb, 5);
        return () => clearTimeout(timer);
      },
      isRunning: (agentId) => agentManager.hasInFlightRun(agentId),
      canSteer: (agentId) => agentManager.canSteer(agentId),
      hasPendingPermission: (agentId) => agentManager.hasPendingPermissions(agentId),
      subscribe: (notify) =>
        agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      onStop: (notify) => agentManager.onStop(notify),
      dispatch: async (request) => {
        const result = await sendPreparedPromptToAgent({
          agentManager,
          agentStorage: storage,
          agentId: request.recipientId,
          prompt: request.prompt,
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
          admit: request.admit,
          replaceRunning: request.replaceRunning,
          clearPendingPermissions: request.clearPendingPermissions,
          unarchive: request.unarchive,
          runOptions: { clientMessageId: request.messageIds[0] },
          logger: silentLogger,
        });
        if (result.disposition === "turn_started") {
          await waitForQueuedRunStart(agentManager, request.recipientId, result.started);
        }
        return result.disposition;
      },
      onError: (error) => {
        throw error;
      },
    });

    const coordinator = createAgentActivityCoordinator({
      agentManager,
      agentMessages: () => delivery,
      localServerId: "srv-e2e",
      logger: silentLogger,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());
    const unsubDelivery = delivery.onChange((recipientId) => {
      coordinator.notifyAgentMessagesChanged(recipientId);
    });
    await delivery.start();

    const pluginRuntime = new PluginRuntime(silentLogger, "0.18.2", {
      sessionHost: createFakePluginSessionHost(),
    });
    pluginRuntime.bindActivityRegistry(coordinator.pluginRegistry);

    cleanups.push(async () => {
      unsubDelivery();
      await pluginRuntime.stopAll();
      coordinator.close();
      await delivery.close();
      for (const agent of agentManager.listAgents()) {
        await agentManager.closeAgent(agent.id);
      }
      await storage.flush();
      database.close();
    });

    const parent = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Parent" },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = createdSessions[0]!;

    const pluginDir = await writePluginDir({
      id: "e2e-waking-plugin",
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const ctrlRpc = defineRpc({
          name: "ctrl",
          input: z.object({ action: z.enum(["start", "remove"]), id: z.string() }),
          output: z.object({ ok: z.boolean() }),
        });

        export default function contribute(server: PluginServerContext) {
          server.handle(ctrlRpc, ({ action, id }) => {
            if (action === "start") {
              server.activities.upsert({
                id,
                agentId: ${JSON.stringify(parent.id)},
                state: "running",
                label: "Background command",
                wakesAgent: true,
                countsAsRunning: true,
                onStop: () => undefined,
              });
            } else {
              server.activities.remove(${JSON.stringify(parent.id)}, id);
            }
            return { ok: true };
          });
          return () => undefined;
        }
      `,
    });
    await pluginRuntime.startPlugin("e2e-waking-plugin", pluginDir);

    // Path 1: Plugin holds wakesAgent: true while Turn 1 ends -> premature finish suppressed,
    // then removing without waking drains deferred finish.
    await delivery.enqueue({ recipientId: parent.id, text: "Start job 1" });
    await expect.poll(() => parentSession.turns.length).toBe(1);
    await pluginRuntime.invoke("e2e-waking-plugin", "ctrl", { action: "start", id: "job-1" });
    await expect.poll(() => coordinator.hasPluginWakingWork(parent.id)).toBe(true);

    parentSession.completeActiveTurn("Started job 1");
    await expect.poll(() => agentManager.getAgent(parent.id)?.lifecycle).toBe("idle");
    expect(agentManager.getAgent(parent.id)?.attention.requiresAttention).toBe(false);

    // Clear waking activity without sending a message -> deferred finish raises finished attention.
    await pluginRuntime.invoke("e2e-waking-plugin", "ctrl", { action: "remove", id: "job-1" });
    await expect
      .poll(() => agentManager.getAgent(parent.id)?.attention)
      .toEqual(expect.objectContaining({ requiresAttention: true, attentionReason: "finished" }));

    // Clear attention before Path 2.
    await agentManager.clearAgentAttention(parent.id);
    expect(agentManager.getAgent(parent.id)?.attention.requiresAttention).toBe(false);

    // Path 2: Enqueue wake message BEFORE remove() -> no premature/spurious deferred finish;
    // final finished attention fires only after Turn 3 finishes.
    let attentionRaisedCount = 0;
    const unsubAttn = agentManager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === parent.id &&
          event.agent.attention.requiresAttention
        ) {
          attentionRaisedCount += 1;
        }
      },
      { agentId: parent.id, replayState: false },
    );
    cleanups.push(async () => unsubAttn());

    await delivery.enqueue({ recipientId: parent.id, text: "Start job 2" });
    await expect.poll(() => parentSession.turns.length).toBe(2);
    await pluginRuntime.invoke("e2e-waking-plugin", "ctrl", { action: "start", id: "job-2" });
    await expect.poll(() => coordinator.hasPluginWakingWork(parent.id)).toBe(true);

    parentSession.completeActiveTurn("Waiting on job 2");
    await expect.poll(() => agentManager.getAgent(parent.id)?.lifecycle).toBe("idle");
    expect(attentionRaisedCount).toBe(0);

    // Wake-ordering contract: enqueue wake message BEFORE removing plugin activity.
    await delivery.enqueue({ recipientId: parent.id, text: "Job 2 exited with status 0" });
    await pluginRuntime.invoke("e2e-waking-plugin", "ctrl", { action: "remove", id: "job-2" });
    await expect.poll(() => parentSession.turns.length).toBe(3);
    expect(attentionRaisedCount).toBe(0);

    parentSession.completeActiveTurn("Job 2 finished cleanly");
    await expect.poll(() => agentManager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await expect
      .poll(() => agentManager.getAgent(parent.id)?.attention)
      .toEqual(expect.objectContaining({ requiresAttention: true, attentionReason: "finished" }));
  }, 30_000);

  it("handles Parent -> Child -> real plugin worker (wakesAgent: true) follow-until-settled and archive GC", async () => {
    const home = await makeTempDir("paseo-plugin-parent-child-e2e-");
    const database = openDaemonDatabase({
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

    const delivery = createAgentMessageDelivery({
      store: createSqliteAgentMessageQueueStore(database),
      paseoHome: home,
      schedule: (_delayMs, cb) => {
        const timer = setTimeout(cb, 5);
        return () => clearTimeout(timer);
      },
      isRunning: (agentId) => agentManager.hasInFlightRun(agentId),
      canSteer: (agentId) => agentManager.canSteer(agentId),
      hasPendingPermission: (agentId) => agentManager.hasPendingPermissions(agentId),
      subscribe: (notify) =>
        agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      onStop: (notify) => agentManager.onStop(notify),
      dispatch: async (request) => {
        const result = await sendPreparedPromptToAgent({
          agentManager,
          agentStorage: storage,
          agentId: request.recipientId,
          prompt: request.prompt,
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
          admit: request.admit,
          replaceRunning: request.replaceRunning,
          clearPendingPermissions: request.clearPendingPermissions,
          unarchive: request.unarchive,
          runOptions: { clientMessageId: request.messageIds[0] },
          logger: silentLogger,
        });
        if (result.disposition === "turn_started") {
          await waitForQueuedRunStart(agentManager, request.recipientId, result.started);
        }
        return result.disposition;
      },
      onError: (error) => {
        throw error;
      },
    });

    // Exact bootstrap.ts pattern: shared PluginActivityRegistry passed to FinishObservation,
    // AgentActivityCoordinator, and PluginRuntime before start().
    const pluginRegistry = new PluginActivityRegistry({ logger: silentLogger });
    const finishSubscriptions = createFinishSubscriptions({
      store: createJsonFinishSubscriptionStore(home),
      serverId: "srv-e2e",
      logger: silentLogger,
      retryDelayMs: 1,
      messages: () => delivery,
      callerIsActive: async (agentId) => !(await storage.get(agentId))?.archivedAt,
      ...createFinishObservation({
        agentManager,
        agentStorage: storage,
        waitForResume: async () => {},
        hasPluginWakingWork: (agentId) => pluginRegistry.hasWakingWork(agentId),
        subscribePluginWakingWork: (listener) =>
          pluginRegistry.onChange((event) => {
            if (event.affectedAgentIds.length > 0) listener(event.affectedAgentIds);
          }),
        messages: () => delivery,
        hosts: () => {
          throw new Error("Remote hosts not configured");
        },
        serverId: "srv-e2e",
        logger: silentLogger,
      }),
    });

    const coordinator = createAgentActivityCoordinator({
      agentManager,
      finishSubscriptions,
      agentMessages: () => delivery,
      pluginRegistry,
      localServerId: "srv-e2e",
      logger: silentLogger,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    const pluginRuntime = new PluginRuntime(silentLogger, "0.18.2", {
      sessionHost: createFakePluginSessionHost(),
    });
    pluginRuntime.bindActivityRegistry(coordinator.pluginRegistry);

    await delivery.start();
    await finishSubscriptions.start();

    cleanups.push(async () => {
      await pluginRuntime.stopAll();
      await finishSubscriptions.close();
      coordinator.close();
      await delivery.close();
      for (const agent of agentManager.listAgents()) {
        await agentManager.closeAgent(agent.id);
      }
      await storage.flush();
      database.close();
    });

    const parent = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Parent" },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = createdSessions[0]!;
    const child = await agentManager.createAgent(
      {
        provider: "codex",
        cwd: home,
        title: "Child",
      },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const childSession = createdSessions[1]!;

    const pluginDir = await writePluginDir({
      id: "e2e-child-plugin",
      serverSource: `
        import { defineRpc } from "@getpaseo/plugin";
        import type { PluginServerContext } from "@getpaseo/plugin/server";
        import { z } from "zod";

        const upsertRpc = defineRpc({
          name: "upsert",
          input: z.object({ agentId: z.string(), id: z.string(), wakesAgent: z.boolean() }),
          output: z.object({ ok: z.boolean() }),
        });
        const removeRpc = defineRpc({
          name: "remove",
          input: z.object({ agentId: z.string(), id: z.string() }),
          output: z.object({ ok: z.boolean() }),
        });

        export default function contribute(server: PluginServerContext) {
          server.handle(upsertRpc, ({ agentId, id, wakesAgent }) => {
            server.activities.upsert({
              id,
              agentId,
              state: "running",
              label: "Child background task",
              wakesAgent,
              countsAsRunning: true,
              onStop: () => undefined,
            });
            return { ok: true };
          });
          server.handle(removeRpc, ({ agentId, id }) => {
            server.activities.remove(agentId, id);
            return { ok: true };
          });
          return () => undefined;
        }
      `,
    });
    await pluginRuntime.startPlugin("e2e-child-plugin", pluginDir);

    const notificationsCount = (session: ControllableTestSession) =>
      session.turns.reduce((count, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        return (
          count +
          (parsed?.filter((m) => m.source?.kind === "agent-notification").length ?? 0)
        );
      }, 0);

    // Delegate from Parent to Child with notifyOnFinish.
    const msgId = randomUUID();
    const registration = await finishSubscriptions.register(
      { callerAgentId: parent.id, childAgentId: child.id, messageId: msgId },
      true,
    );
    await delivery.enqueue({
      recipientId: child.id,
      messageId: msgId,
      text: "Run plugin task",
      source: { kind: "agent-message", agentId: parent.id },
      onDispatch: () => registration.accept(),
    });
    await expect.poll(() => childSession.turns.length).toBe(1);

    // Child starts a real wakesAgent: true plugin task.
    await pluginRuntime.invoke("e2e-child-plugin", "upsert", {
      agentId: child.id,
      id: "child-job-1",
      wakesAgent: true,
    });
    await expect.poll(() => coordinator.hasPluginWakingWork(child.id)).toBe(true);

    // Child finishes Turn 1 while plugin job is still active.
    childSession.completeActiveTurn("Started child-job-1");
    await expect.poll(() => notificationsCount(parentSession)).toBe(1);
    expect(parentSession.turns[0]!.prompt).toContain("background work");
    expect(finishSubscriptions.list()).toEqual([
      expect.objectContaining({
        callerAgentId: parent.id,
        childAgentId: child.id,
        followingSince: expect.any(String),
      }),
    ]);
    // Parent summary reflects delegated child + waiting callback while child awaits plugin.
    expect(coordinator.getSummary(parent.id)).toEqual({
      delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
      plugins: { running: 0, needsInput: 0 },
      stoppableCount: 0,
    });
    parentSession.completeActiveTurn("Acknowledged interim status");

    // Plugin task finishes without waking child -> FinishObservation rechecks and delivers final notice to Parent!
    await pluginRuntime.invoke("e2e-child-plugin", "remove", {
      agentId: child.id,
      id: "child-job-1",
    });
    await expect.poll(() => notificationsCount(parentSession)).toBe(2);
    expect(parentSession.turns[1]!.prompt).toContain("Started child-job-1");
    expect(parentSession.turns[1]!.prompt).not.toContain("background work");
    await expect.poll(() => finishSubscriptions.list().length).toBe(0);
    parentSession.completeActiveTurn("Done with child");

    // Archive GC: upsert active plugin entries on both Child and Parent, then archive both.
    await pluginRuntime.invoke("e2e-child-plugin", "upsert", {
      agentId: child.id,
      id: "gc-child",
      wakesAgent: false,
    });
    await pluginRuntime.invoke("e2e-child-plugin", "upsert", {
      agentId: parent.id,
      id: "gc-parent",
      wakesAgent: false,
    });
    await expect.poll(() => coordinator.pluginRegistry.listEntriesForAgent(child.id).length).toBe(1);
    await expect.poll(() => coordinator.pluginRegistry.listEntriesForAgent(parent.id).length).toBe(1);
    expect(coordinator.pluginRegistry.hasBusyEntries("e2e-child-plugin")).toBe(true);
    await expect
      .poll(() => coordinator.getSummary(parent.id))
      .toEqual({
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      });

    // Archiving Child immediately clears Child's plugin entries and removes delegated running from Parent.
    await agentManager.archiveAgent(child.id);
    expect(coordinator.pluginRegistry.listEntriesForAgent(child.id)).toEqual([]);
    await expect
      .poll(() => coordinator.getSummary(parent.id))
      .toEqual({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      });

    // Archiving Parent immediately clears Parent's plugin entries and releases isPluginBusy.
    await agentManager.archiveAgent(parent.id);
    expect(coordinator.pluginRegistry.listEntriesForAgent(parent.id)).toEqual([]);
    expect(coordinator.pluginRegistry.hasBusyEntries("e2e-child-plugin")).toBe(false);
    await expect.poll(() => coordinator.getSummary(parent.id)).toBeUndefined();
  }, 30_000);

  it("forwards bindActivityRegistry and stopPluginActivity through PluginService before pluginRuntime.start()", async () => {
    const home = await makeTempDir("paseo-plugin-service-e2e-");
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
      localServerId: "srv-e2e",
      logger: silentLogger,
    });
    agentManager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    const agent = await agentManager.createAgent(
      { provider: "codex", cwd: home, title: "Service Agent" },
      undefined,
      { workspaceId: "ws-svc" },
    );

    const pluginDir = await writePluginDir({
      id: "service-activity-plugin",
      serverSource: `
        import type { PluginServerContext } from "@getpaseo/plugin/server";

        export default function contribute(server: PluginServerContext) {
          const reg = server.activities.upsert({
            id: "svc-task",
            agentId: ${JSON.stringify(agent.id)},
            state: "running",
            label: "Service startup task",
            wakesAgent: false,
            countsAsRunning: true,
            onStop: () => {
              reg.remove();
            },
          });
          return () => undefined;
        }
      `,
    });

    const configStore = new DaemonConfigStore(
      home,
      {
        relay: { enabled: false, requireProtectedSecurity: true },
        tools: { enabled: false, groups: { browser: false, orchestration: false, schedules: false } },
        mcp: { enabled: false, injectIntoAgents: false },
        cors: { allowedOrigins: [] },
        trustedProxies: ["loopback"],
        git: { maxProcessesPerSecond: 10, maxProcessConcurrency: 4 },
        app: { baseUrl: "https://app.paseo.sh" },
        usage: { enabled: false },
        browserTools: { enabled: false },
        providers: {},
        metadataGeneration: { providers: [] },
        autoArchiveAfterMerge: false,
        enableTerminalAgentHooks: false,
        idleRuntimeCleanup: false,
        idleRuntimeCleanupTimeoutMs: 60_000,
        warmPool: { enabled: false, providers: [] },
        resumeOnStartup: false,
        resumePrompt: "Resume.",
        appendSystemPrompt: "",
        pluginsEnabled: true,
        plugins: {
          "service-activity-plugin": {
            source: "directory",
            path: pluginDir,
            enabled: true,
          },
        },
        skills: {},
      },
      silentLogger,
    );

    const pluginService = new PluginService(silentLogger, configStore, "0.18.2", {
      settingsDirectory: path.join(home, "plugin-settings"),
      compileCacheDirectory: path.join(home, "cache", "plugins"),
      circuitBreakerPath: path.join(home, "runtime", "cb.json"),
    });
    pluginService.bindPaseoSessionHost(createFakePluginSessionHost());
    pluginService.bindActivityRegistry(coordinator.pluginRegistry);

    cleanups.push(async () => {
      await pluginService.stopAllPlugins();
      coordinator.close();
      for (const a of agentManager.listAgents()) {
        await agentManager.closeAgent(a.id);
      }
      await storage.flush();
    });

    await pluginService.start();

    await expect
      .poll(() => coordinator.getSummary(agent.id))
      .toEqual({
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      });

    await pluginService.stopPluginActivity("service-activity-plugin", agent.id, "svc-task");
    await expect.poll(() => coordinator.getSummary(agent.id)).toBeUndefined();
    expect(coordinator.pluginRegistry.hasBusyEntries("service-activity-plugin")).toBe(false);
  }, 30_000);
});
