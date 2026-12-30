import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server as HTTPServer } from "node:http";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  createAgentActivityCoordinator,
  createAttentionGate,
  type ActivityFinishSubscription,
  type AgentActivityNode,
  type PluginActivityEntrySnapshot,
  type PluginActivityReadSource,
} from "./index.js";
import { AgentManager } from "../agent/agent-manager.js";
import { AgentStorage } from "../agent/agent-storage.js";
import type {
  AgentClient,
  AgentSession,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "../agent/agent-messages/index.js";
import { sendPreparedPromptToAgent, waitForQueuedRunStart } from "../agent/agent-prompt.js";
import {
  createFinishObservation,
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
  type FinishSubscriptions,
  type FinishSubscriptionStore,
} from "../agent/finish-subscriptions/index.js";
import type { PushNotificationSender, PushPayload } from "../push/index.js";
import type { NotificationKind } from "@getpaseo/protocol/notification-preferences";
import { VoiceAssistantWebSocketServer } from "../websocket-server.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import { asInternals, createStub } from "../test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import type { CheckoutDiffManager } from "../checkout-diff-manager.js";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import type { DownloadTokenStore } from "../file-download/token-store.js";
import type { ScheduleService } from "../schedule/service.js";
import type { WorkspaceAutoName } from "../workspace-auto-name.js";

const silentLogger = pino({ level: "silent" });

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createClock() {
  let now = 0;
  const jobs = new Map<() => void, number>();
  return {
    schedule(delayMs: number, callback: () => void) {
      jobs.set(callback, now + delayMs);
      return () => {
        jobs.delete(callback);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const [callback, deadline] of Array.from(jobs)) {
        if (deadline > now) continue;
        jobs.delete(callback);
        callback();
      }
    },
  };
}

function makeNode(
  overrides: Partial<AgentActivityNode> & Pick<AgentActivityNode, "id">,
): AgentActivityNode {
  return {
    workspaceId: "ws-1",
    parentAgentId: undefined,
    background: false,
    status: "idle",
    pendingPermissionCount: 0,
    hasRunningBackgroundWork: false,
    ...overrides,
  };
}

describe("AttentionGate unit behavior", () => {
  test("evaluates live waking work across finishSubscriptions, provider subagents, pending wakeups, and plugin work", () => {
    const nodes = new Map<string, AgentActivityNode>([
      ["parent", makeNode({ id: "parent", workspaceId: "ws-1" })],
    ]);
    const archived = new Set<string>();
    let subs: ActivityFinishSubscription[] = [];
    let recovering = false;
    const providerSubs = new Set<string>();
    const pendingWakeups = new Set<string>();
    const pluginWaking = new Set<string>();
    const inFlight = new Set<string>();
    const pendingMsgs = new Set<string>();
    const heldMsgs = new Set<string>();
    const raised: string[] = [];

    const gate = createAttentionGate({
      getNode: (id) => nodes.get(id),
      isArchived: (id) => archived.has(id),
      listFinishSubscriptions: () => subs,
      isFinishSubscriptionsRecovering: () => recovering,
      hasRunningProviderSubagents: (id) => providerSubs.has(id),
      hasPendingWakeup: (id) => pendingWakeups.has(id),
      hasPluginWakingWork: (id) => pluginWaking.has(id),
      hasInFlightRun: (id) => inFlight.has(id),
      hasPendingMessages: (id) => pendingMsgs.has(id),
      isMessagesHeld: (id) => heldMsgs.has(id),
      raiseDeferredFinishAttention: (id) => raised.push(id),
      localServerId: "srv-local",
    });

    // No waking work -> not suppressed.
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(false);
    expect(gate.hasDeferredFinish("parent")).toBe(false);

    // Boot recovery -> fail-closed.
    recovering = true;
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(true);
    expect(gate.hasDeferredFinish("parent")).toBe(true);
    gate.drainDeferredFinishes();
    expect(raised).toEqual([]);

    // Recovery completes with no subs -> drains cleanly.
    recovering = false;
    gate.drainDeferredFinishes();
    expect(raised).toEqual(["parent"]);
    expect(gate.hasDeferredFinish("parent")).toBe(false);

    // Dispatched finish subscription does NOT suppress; undelivered DOES suppress.
    subs = [
      {
        id: "sub-1",
        callerAgentId: "parent",
        childAgentId: "child",
        pending: false,
        dispatched: true,
      },
    ];
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(false);

    subs = [
      {
        id: "sub-1",
        callerAgentId: "parent",
        childAgentId: "child",
        pending: false,
      },
    ];
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(true);

    // Switching to dispatched while in-flight / pending / held blocks drain.
    subs = [{ ...subs[0]!, dispatched: true }];
    inFlight.add("parent");
    gate.drainDeferredFinishes();
    expect(raised).toEqual(["parent"]);

    inFlight.delete("parent");
    pendingMsgs.add("parent");
    gate.drainDeferredFinishes();
    expect(raised).toEqual(["parent"]);

    pendingMsgs.delete("parent");
    heldMsgs.add("parent");
    gate.drainDeferredFinishes();
    expect(raised).toEqual(["parent"]);

    heldMsgs.delete("parent");
    gate.drainDeferredFinishes();
    expect(raised).toEqual(["parent", "parent"]);

    // Provider subagent, pending wakeup, and plugin waking work each suppress independently.
    providerSubs.add("parent");
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(true);
    providerSubs.delete("parent");
    gate.clearDeferredFinish("parent");
    expect(gate.hasDeferredFinish("parent")).toBe(false);

    pendingWakeups.add("parent");
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(true);
    pendingWakeups.delete("parent");
    gate.drainDeferredFinishes();
    expect(raised).toHaveLength(3);

    pluginWaking.add("parent");
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(true);
    pluginWaking.delete("parent");
    gate.drainDeferredFinishes();
    expect(raised).toHaveLength(4);

    // Pending queued message (e.g. notification in quiet window after plugin handoff) suppresses finish too.
    pendingMsgs.add("parent");
    expect(gate.shouldSuppressFinishAttention("parent")).toBe(true);
    pendingMsgs.delete("parent");
    gate.drainDeferredFinishes();
    expect(raised).toHaveLength(5);
  });

  test("routes delegated permissions based on workspace, monitoring subscription, and caller health", () => {
    const nodes = new Map<string, AgentActivityNode>([
      ["parent-ok", makeNode({ id: "parent-ok", workspaceId: "ws-1", status: "idle" })],
      ["parent-dormant", makeNode({ id: "parent-dormant", workspaceId: "ws-1", status: "closed" })],
      ["parent-err", makeNode({ id: "parent-err", workspaceId: "ws-1", status: "error" })],
      [
        "child-same-ws",
        makeNode({
          id: "child-same-ws",
          workspaceId: "ws-1",
          parentAgentId: "parent-ok",
          status: "running",
        }),
      ],
      [
        "child-cross-ws",
        makeNode({
          id: "child-cross-ws",
          workspaceId: "ws-2",
          parentAgentId: "parent-ok",
          status: "running",
        }),
      ],
    ]);
    const archived = new Set<string>();
    let subs: ActivityFinishSubscription[] = [];

    const gate = createAttentionGate({
      getNode: (id) => nodes.get(id),
      isArchived: (id) => archived.has(id),
      listFinishSubscriptions: () => subs,
      isFinishSubscriptionsRecovering: () => false,
      hasRunningProviderSubagents: () => false,
      hasPendingWakeup: () => false,
      hasPluginWakingWork: () => false,
      hasInFlightRun: () => false,
      hasPendingMessages: () => false,
      isMessagesHeld: () => false,
      raiseDeferredFinishAttention: () => {},
      localServerId: "srv-local",
    });

    // Unmonitored same-WS child -> broadcast.
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(true);

    // Pending (not yet observing) or dispatched subscription does NOT suppress permission broadcast.
    subs = [
      { id: "s1", callerAgentId: "parent-ok", childAgentId: "child-same-ws", pending: true },
    ];
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(true);
    subs = [
      {
        id: "s1",
        callerAgentId: "parent-ok",
        childAgentId: "child-same-ws",
        pending: false,
        dispatched: true,
      },
    ];
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(true);

    // Active healthy same-WS watcher -> silence user broadcast (parent handles <permission-request>).
    subs = [
      { id: "s1", callerAgentId: "parent-ok", childAgentId: "child-same-ws", pending: false },
    ];
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(false);

    // Dormant (closed) unarchived parent still wakes on finishSubscription -> silence user broadcast.
    subs = [
      { id: "s1", callerAgentId: "parent-dormant", childAgentId: "child-same-ws", pending: false },
    ];
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(false);

    // Errored caller -> broadcast.
    subs = [
      { id: "s1", callerAgentId: "parent-err", childAgentId: "child-same-ws", pending: false },
    ];
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(true);

    // Archived or missing caller -> broadcast.
    subs = [
      { id: "s1", callerAgentId: "parent-ok", childAgentId: "child-same-ws", pending: false },
    ];
    archived.add("parent-ok");
    expect(gate.shouldBroadcastDelegatedPermission("child-same-ws")).toBe(true);
    archived.delete("parent-ok");

    // Cross-WS child -> ALWAYS broadcast, even when parent actively watches it.
    subs = [
      { id: "s2", callerAgentId: "parent-ok", childAgentId: "child-cross-ws", pending: false },
    ];
    expect(gate.shouldBroadcastDelegatedPermission("child-cross-ws")).toBe(true);
  });
});

interface FakeSessionController {
  readonly sessionId: string;
  readonly listeners: Set<(event: AgentStreamEvent) => void>;
  pendingWakeup: boolean;
  prompts: string[];
  autoCompletePrompt: boolean;
  emit(event: AgentStreamEvent): void;
  resolveNextPrompt?: () => void;
}

class ControlledClient implements AgentClient {
  readonly provider = "claude" as const;
  readonly capabilities = {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  };
  readonly sessions: FakeSessionController[] = [];

  async isAvailable(): Promise<boolean> {
    return true;
  }
  async listModels() {
    return [];
  }
  async createSession(config: { cwd: string }): Promise<AgentSession> {
    const index = this.sessions.length + 1;
    const sessionId = `sess-${index}`;
    const listeners = new Set<(event: AgentStreamEvent) => void>();
    let turnCounter = 0;
    let lastTurnId: string | undefined;
    const controller: FakeSessionController = {
      sessionId,
      listeners,
      pendingWakeup: false,
      prompts: [],
      autoCompletePrompt: false,
      emit(event: AgentStreamEvent) {
        if (event.type === "turn_started" && event.turnId) {
          lastTurnId = event.turnId;
        }
        for (const listener of Array.from(listeners)) {
          listener(event);
        }
      },
    };
    this.sessions.push(controller);

    const session: AgentSession = {
      provider: "claude",
      capabilities: this.capabilities,
      id: sessionId,
      cwd: config.cwd,
      run: async () => ({ sessionId, finalText: "ok" }),
      stream: async function* () {},
      startTurn: async (prompt) => {
        const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
        controller.prompts.push(text);
        const turnId = `${sessionId}-turn-${++turnCounter}`;
        queueMicrotask(() => {
          controller.emit({ type: "turn_started", provider: "claude", turnId });
          if (controller.autoCompletePrompt) {
            controller.emit({
              type: "timeline",
              provider: "claude",
              turnId,
              item: { type: "assistant_message", text: `Done: ${turnId}` },
            });
            controller.emit({ type: "turn_completed", provider: "claude", turnId });
          } else {
            controller.resolveNextPrompt = () => {
              controller.emit({
                type: "timeline",
                provider: "claude",
                turnId,
                item: { type: "assistant_message", text: `Done: ${turnId}` },
              });
              controller.emit({ type: "turn_completed", provider: "claude", turnId });
            };
          }
        });
        return { turnId };
      },
      interrupt: async () => {
        const turnId = lastTurnId ?? `${sessionId}-turn-${turnCounter}`;
        controller.emit({
          type: "turn_canceled",
          provider: "claude",
          turnId,
          reason: "interrupted",
        });
        controller.resolveNextPrompt?.();
      },
      close: async () => {},
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      getAvailableModes: async () => [],
      getCurrentMode: async () => null,
      getPendingPermissions: () => [],
      respondToPermission: async () => {},
      hasPendingWakeup: () => controller.pendingWakeup,
      describePersistence: () => ({ provider: "claude", sessionId }),
    };
    return session;
  }
  async resumeSession(_handle: unknown, config: { cwd: string }): Promise<AgentSession> {
    return this.createSession(config);
  }
}

class RecordingPushSender implements PushNotificationSender {
  readonly sent: Array<{ payload: PushPayload; kind?: NotificationKind }> = [];
  async send(payload: PushPayload, kind?: NotificationKind): Promise<void> {
    this.sent.push({ payload, kind });
  }
}

describe("Server E2E: AttentionGate with real AgentManager, FinishSubscriptions, AgentMessageDelivery, and Push notifier", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function setupDaemon(options?: {
    startFinishSubscriptions?: boolean;
    wrapStore?: (store: FinishSubscriptionStore) => FinishSubscriptionStore;
    useClock?: boolean;
    canSteer?: boolean;
    failEnqueueCount?: number;
    withPluginSource?: boolean;
    retryDelayMs?: number;
  }) {
    const dir = await mkdtemp(join(tmpdir(), "attention-gate-e2e-"));
    tempDirs.push(dir);
    const clock = options?.useClock ? createClock() : undefined;
    const storage = new AgentStorage(join(dir, "agents"), silentLogger);
    await storage.initialize();
    const client = new ControlledClient();
    const manager = new AgentManager({
      logger: silentLogger,
      registry: storage,
      clients: { claude: client },
    });

    const attentionEvents: Array<{
      agentId: string;
      reason: "finished" | "error" | "permission";
      attentionTimestamp: Date | null;
    }> = [];

    const pushSender = new RecordingPushSender();
    const fakeHttpServer = Object.assign(new EventEmitter(), {
      close: () => {},
    }) as unknown as HTTPServer;
    const wsServer = new VoiceAssistantWebSocketServer(
      fakeHttpServer,
      silentLogger,
      "srv-local",
      manager,
      storage,
      createStub<DownloadTokenStore>({}),
      dir,
      createStub<DaemonConfigStore>({
        onApply: () => () => {},
        onChange: () => () => {},
      }),
      null,
      { allowedOrigins: new Set() },
      createStub<WorkspaceAutoName>({
        scheduleForWorktree: () => {},
        scheduleForDirectory: () => {},
      }),
      createWorkspaceRuntimeStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      "1.0.0-test",
      undefined,
      undefined,
      undefined,
      createStub<ScheduleService>({}),
      createStub<CheckoutDiffManager>({
        subscribe: () => () => {},
        scheduleRefreshForCwd: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      pushSender,
      createProviderSnapshotManagerStub().manager,
    );

    const wsInternals = asInternals<{
      broadcastAgentAttention(params: {
        agentId: string;
        provider: string;
        reason: "finished" | "error" | "permission";
        attentionTimestamp: Date | null;
      }): Promise<void>;
    }>(wsServer);

    manager.setAgentAttentionCallback((event) => {
      attentionEvents.push({
        agentId: event.agentId,
        reason: event.reason,
        attentionTimestamp: event.attentionTimestamp,
      });
      void wsInternals.broadcastAgentAttention(event);
    });

    const deliveryErrors: unknown[] = [];
    const delivery = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      ...(clock ? { schedule: clock.schedule } : {}),
      isRunning: (recipientId) => manager.hasInFlightRun(recipientId),
      ...(options?.canSteer !== undefined ? { canSteer: () => options.canSteer! } : {}),
      hasPendingPermission: (recipientId) =>
        (manager.getAgent(recipientId)?.pendingPermissions.size ?? 0) > 0,
      subscribe: (listener) =>
        manager.subscribe(
          (event) => {
            if (event.type === "agent_state") listener(event.agent.id);
          },
          { replayState: false },
        ),
      onStop: (listener) => manager.onStop(listener),
      dispatch: async (request) => {
        const result = await sendPreparedPromptToAgent({
          agentManager: manager,
          agentStorage: storage,
          agentId: request.recipientId,
          prompt: request.prompt,
          uploadedImages: request.uploadedImages,
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
          replaceRunning: request.replaceRunning,
          admit: request.admit,
          sessionMode: request.sessionMode,
          clearPendingPermissions: request.clearPendingPermissions,
          unarchive: request.unarchive,
          runOptions: { clientMessageId: request.messageIds[0] },
          logger: silentLogger,
        });
        if (result.disposition === "turn_started") {
          await waitForQueuedRunStart(manager, request.recipientId, result.started);
        }
        return result.disposition;
      },
      onError: (error) => {
        deliveryErrors.push(error);
      },
    });
    await delivery.start();

    let remainingEnqueueFailures = options?.failEnqueueCount ?? 0;
    const finishMessages = {
      dispatchOf: delivery.dispatchOf.bind(delivery),
      hasPending: delivery.hasPending.bind(delivery),
      onEnqueued: delivery.onEnqueued.bind(delivery),
      waitForDispatch: delivery.waitForDispatch.bind(delivery),
      enqueue: async (msg: Parameters<typeof delivery.enqueue>[0]) => {
        if (remainingEnqueueFailures > 0) {
          remainingEnqueueFailures -= 1;
          throw new Error("Transient enqueue failure");
        }
        return delivery.enqueue(msg);
      },
    };

    const baseStore = createJsonFinishSubscriptionStore(dir);
    const store = options?.wrapStore ? options.wrapStore(baseStore) : baseStore;
    const finishSubscriptions: FinishSubscriptions = createFinishSubscriptions({
      store,
      serverId: "srv-local",
      logger: silentLogger,
      retryDelayMs: options?.retryDelayMs ?? 5,
      messages: () => finishMessages,
      callerIsActive: async (agentId) => {
        const record = await storage.get(agentId);
        return record ? !record.archivedAt : Boolean(manager.getAgent(agentId));
      },
      ...createFinishObservation({
        agentManager: manager,
        agentStorage: storage,
        waitForResume: async () => {},
        serverId: "srv-local",
        logger: silentLogger,
        messages: () => delivery,
        hosts: () => {
          throw new Error("No remote hosts in test");
        },
      }),
    });

    const pluginEntries = new Map<string, PluginActivityEntrySnapshot[]>();
    const pluginListeners = new Set<() => void>();
    const pluginActivitySource: PluginActivityReadSource | undefined = options?.withPluginSource
      ? {
          getAgentEntries: (agentId) => pluginEntries.get(agentId) ?? [],
          listAllEntriesByAgent: () => pluginEntries,
          hasWakingWork: (agentId) =>
            (pluginEntries.get(agentId) ?? []).some((entry) => entry.wakesAgent === true),
          clearAgentEverywhere: (agentId) => {
            if (pluginEntries.delete(agentId)) {
              for (const listener of Array.from(pluginListeners)) listener();
            }
          },
          subscribe: (listener) => {
            pluginListeners.add(listener);
            return () => pluginListeners.delete(listener);
          },
        }
      : undefined;

    const coordinator = createAgentActivityCoordinator({
      agentManager: manager,
      finishSubscriptions,
      agentMessages: () => delivery,
      pluginActivitySource,
      localServerId: "srv-local",
      logger: silentLogger,
    });
    manager.setAgentActivityHooks(coordinator.hooks);
    coordinator.start(await storage.listAll());

    delivery.onWithdrawn(({ id }) => finishSubscriptions.withdraw(id));
    delivery.onChange((recipientId) => coordinator.notifyAgentMessagesChanged(recipientId));

    if (options?.startFinishSubscriptions !== false) {
      await finishSubscriptions.start();
    }

    cleanups.push(async () => {
      coordinator.close();
      await finishSubscriptions.close();
      await delivery.close();
      await wsServer.close();
      for (const agent of manager.listAgents()) {
        await manager.closeAgent(agent.id).catch(() => undefined);
      }
      await manager.flushForShutdown();
    });

    return {
      dir,
      clock,
      storage,
      client,
      manager,
      delivery,
      deliveryErrors,
      finishSubscriptions,
      coordinator,
      attentionEvents,
      pushSender,
      pluginEntries,
      emitPluginChange: () => {
        for (const listener of Array.from(pluginListeners)) listener();
      },
    };
  }

  test("managed subagent suppresses premature parent push (including pre-existing unread attention) and sends 1 final push on callback settle", async () => {
    const env = await setupDaemon({ useClock: true });
    const parent = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = env.client.sessions[0]!;
    parentSession.autoCompletePrompt = true;

    const child = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const childSession = env.client.sessions[1]!;

    // Start parent turn 1, spawn child and register finishSubscription.
    parentSession.emit({ type: "turn_started", provider: "claude", turnId: "p-1" });
    childSession.emit({ type: "turn_started", provider: "claude", turnId: "c-1" });
    await env.finishSubscriptions.register({
      callerAgentId: parent.id,
      childAgentId: child.id,
      requireParentOwnership: true,
    });

    // Parent finishes Turn 1 while child is still running -> suppressed!
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("running");
    await expect.poll(() => env.manager.getAgent(child.id)?.lifecycle).toBe("running");
    parentSession.emit({ type: "turn_completed", provider: "claude", turnId: "p-1" });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();

    expect(env.attentionEvents).toEqual([]);
    expect(env.pushSender.sent).toEqual([]);
    expect(env.manager.getAgent(parent.id)?.attention.requiresAttention).toBe(false);

    // Even if parent already had unread attention before an autonomous turn, suppression runs BEFORE requiresAttention early-return.
    const liveParent = env.manager.getAgent(parent.id)!;
    liveParent.attention = {
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date("2026-04-01T10:00:00.000Z"),
    };
    parentSession.emit({ type: "turn_started", provider: "claude", turnId: "p-1b" });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("running");
    parentSession.emit({ type: "turn_completed", provider: "claude", turnId: "p-1b" });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();
    expect(env.attentionEvents).toEqual([]);
    expect(env.pushSender.sent).toEqual([]);
    // Reset to clean unread=false for the callback turn below.
    liveParent.attention = { requiresAttention: false };

    // Child completes -> finishSubscription delivers callback -> parent executes final turn.
    childSession.emit({
      type: "timeline",
      provider: "claude",
      turnId: "c-1",
      item: { type: "assistant_message", text: "Subagent work complete" },
    });
    childSession.emit({ type: "turn_completed", provider: "claude", turnId: "c-1" });

    // Wait until callback is enqueued, advance the 2s quiet window, then verify 1 final push.
    await expect.poll(() => env.delivery.hasPending(parent.id)).toBe(true);
    env.clock!.advance(2000);
    await expect.poll(() => env.pushSender.sent.length).toBe(1);
    expect(env.deliveryErrors).toEqual([]);
    expect(env.attentionEvents).toHaveLength(1);
    expect(env.attentionEvents[0]).toMatchObject({
      agentId: parent.id,
      reason: "finished",
    });
    expect(env.pushSender.sent[0]?.kind).toEqual({ kind: "agent", reason: "finished" });
  });

  test("Claude autonomous wake-up (hasPendingWakeup + provider subagent) is not swallowed by planOncePerUnreadFinish", async () => {
    const env = await setupDaemon();
    const parent = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const session = env.client.sessions[0]!;

    // Turn 1 starts, schedules Claude autonomous wakeup, then finishes Turn 1.
    session.pendingWakeup = true;
    session.emit({ type: "turn_started", provider: "claude", turnId: "t-1" });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("running");
    session.emit({ type: "turn_completed", provider: "claude", turnId: "t-1" });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();

    // Suppressed: requiresAttention stayed false, zero pushes emitted.
    expect(env.manager.getAgent(parent.id)?.attention.requiresAttention).toBe(false);
    expect(env.attentionEvents).toHaveLength(0);
    expect(env.pushSender.sent).toHaveLength(0);

    // Autonomous wake-up fires Turn 2; wakeup queue empties and Turn 2 finishes.
    session.pendingWakeup = false;
    session.emit({ type: "turn_started", provider: "claude", turnId: "t-2" });
    session.emit({
      type: "timeline",
      provider: "claude",
      turnId: "t-2",
      item: { type: "assistant_message", text: "Final synthesized answer" },
    });
    session.emit({ type: "turn_completed", provider: "claude", turnId: "t-2" });

    await expect.poll(() => env.pushSender.sent.length).toBe(1);
    expect(env.attentionEvents).toHaveLength(1);
    expect(env.manager.getAgent(parent.id)?.attention.requiresAttention).toBe(true);
    expect(env.pushSender.sent[0]?.payload.body).toContain("Final synthesized answer");
  });

  test("deliver() transient retry + 2s quiet-window stability + fast callback turn completing before store.remove()", async () => {
    const removeGate = deferred<void>();
    let removeStarted = false;

    const env = await setupDaemon({
      useClock: true,
      canSteer: false,
      failEnqueueCount: 1,
      retryDelayMs: 5,
      wrapStore: (base) => ({
        list: () => base.list(),
        put: (sub) => base.put(sub),
        remove: async (id) => {
          removeStarted = true;
          await removeGate.promise;
          await base.remove(id);
        },
      }),
    });

    const parent = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = env.client.sessions[0]!;
    parentSession.autoCompletePrompt = true;

    const child = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const childSession = env.client.sessions[1]!;

    parentSession.emit({ type: "turn_started", provider: "claude", turnId: "p-1" });
    childSession.emit({ type: "turn_started", provider: "claude", turnId: "c-1" });
    await env.finishSubscriptions.register({
      callerAgentId: parent.id,
      childAgentId: child.id,
    });
    await expect.poll(() => env.manager.hasInFlightRun(parent.id)).toBe(true);

    // Child finishes while non-steering parent is still in Turn 1 -> first deliver() enqueue fails
    // and retries -> downgrades steer to queue and enters the 2s collecting quiet window!
    childSession.emit({ type: "turn_completed", provider: "claude", turnId: "c-1" });
    await expect.poll(() => env.delivery.hasPending(parent.id)).toBe(true);

    // Parent now finishes Turn 1 while callback is still in the 2s quiet window -> suppressed!
    parentSession.emit({ type: "turn_completed", provider: "claude", turnId: "p-1" });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();

    // At 1999ms (inside quiet window): still undelivered, waitingCallbacks === 1, zero premature push!
    env.clock!.advance(1999);
    await flushMicrotasks();
    expect(env.finishSubscriptions.list()[0]?.dispatched).toBeUndefined();
    expect(env.coordinator.getSummary(parent.id)?.delegated.waitingCallbacks).toBe(1);
    expect(env.attentionEvents).toHaveLength(0);
    expect(env.pushSender.sent).toHaveLength(0);

    // At 2000ms: callback dispatches to parent; parent's fast callback turn auto-completes BEFORE store.remove resolves!
    env.clock!.advance(1);

    await expect.poll(() => removeStarted).toBe(true);
    // store.remove is still blocked, yet dispatched: true already flipped and cleared waking work.
    expect(env.finishSubscriptions.list()[0]?.dispatched).toBe(true);
    expect(env.finishSubscriptions.hasPendingForCaller(parent.id)).toBe(true);

    // Parent's fast callback turn emitted 1 final finish push without stale suppression!
    await expect.poll(() => env.pushSender.sent.length).toBe(1);
    expect(env.attentionEvents).toHaveLength(1);

    // Completing store.remove afterwards must NOT emit any duplicate push.
    removeGate.resolve();
    await expect.poll(() => env.finishSubscriptions.list().length).toBe(0);
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(1);
    expect(env.pushSender.sent).toHaveLength(1);
  });

  test("detach and withdraw raise deferred finish, while Stop/held/clearAgentAttention suppress phantom finish", async () => {
    const env = await setupDaemon({ useClock: true, withPluginSource: true });

    // --- Case 1: Withdraw raises deferred finish ---
    const parent1 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parent1Session = env.client.sessions[0]!;
    const child1 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent1.id },
      },
    );
    const child1Session = env.client.sessions[1]!;

    parent1Session.emit({ type: "turn_started", provider: "claude", turnId: "p1-1" });
    child1Session.emit({ type: "turn_started", provider: "claude", turnId: "c1-1" });
    await env.finishSubscriptions.register({
      callerAgentId: parent1.id,
      childAgentId: child1.id,
      messageId: "msg-withdraw",
    });
    parent1Session.emit({ type: "turn_completed", provider: "claude", turnId: "p1-1" });
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(0);

    await env.finishSubscriptions.withdraw("msg-withdraw");
    await expect.poll(() => env.pushSender.sent.length).toBe(1);
    expect(env.attentionEvents[0]).toMatchObject({ agentId: parent1.id, reason: "finished" });
    expect(env.manager.getAgent(parent1.id)?.attention.requiresAttention).toBe(true);

    // --- Case 2: Detach raises deferred finish ---
    const parent2 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parent2Session = env.client.sessions[2]!;
    const child2 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent2.id },
      },
    );
    const child2Session = env.client.sessions[3]!;

    parent2Session.emit({ type: "turn_started", provider: "claude", turnId: "p2-1" });
    child2Session.emit({ type: "turn_started", provider: "claude", turnId: "c2-1" });
    await env.finishSubscriptions.register({
      callerAgentId: parent2.id,
      childAgentId: child2.id,
      requireParentOwnership: true,
    });
    parent2Session.emit({ type: "turn_completed", provider: "claude", turnId: "p2-1" });
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(1);

    // Detach child2 (remove parent label) and settle child2 -> subscription suppressed without waking parent2 -> deferred finish drains!
    // Note: detached child2 is now a root agent, so both child2 and parent2 raise finished attention.
    await env.manager.detachAgent(child2.id);
    child2Session.emit({ type: "turn_completed", provider: "claude", turnId: "c2-1" });
    await expect.poll(() =>
      env.attentionEvents.some(
        (event) => event.agentId === parent2.id && event.reason === "finished",
      ),
    ).toBe(true);
    await expect.poll(() => env.pushSender.sent.length).toBeGreaterThanOrEqual(3);
    const baselineAttentionCount = env.attentionEvents.length;
    const baselinePushCount = env.pushSender.sent.length;

    // --- Case 3: Stop (cancelAgentRun) + held queue clears deferred finish -> ZERO phantom push ---
    const parent3 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parent3Session = env.client.sessions[4]!;
    env.pluginEntries.set(parent3.id, [
      {
        pluginId: "paseo-bg-shell",
        id: "bg-1",
        agentId: parent3.id,
        state: "running",
        wakesAgent: true,
      },
    ]);
    env.emitPluginChange();

    parent3Session.emit({ type: "turn_started", provider: "claude", turnId: "p3-1" });
    await expect.poll(() => env.manager.getAgent(parent3.id)?.lifecycle).toBe("running");
    parent3Session.emit({ type: "turn_completed", provider: "claude", turnId: "p3-1" });
    await expect.poll(() => env.manager.getAgent(parent3.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(baselineAttentionCount);

    // Enqueue a message and stop parent3 (making queue held + calling cancelAgentRun).
    await env.delivery.enqueue({
      recipientId: parent3.id,
      messageId: "m-held",
      text: "queued note",
      source: { kind: "agent-message", agentId: child1.id },
    });
    await env.manager.cancelAgentRun(parent3.id);

    // Now plugin waking work drains -> NO phantom deferred finish!
    env.pluginEntries.delete(parent3.id);
    env.emitPluginChange();
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(baselineAttentionCount);
    expect(env.pushSender.sent).toHaveLength(baselinePushCount);

    // --- Case 4: clearAgentAttention while suppressed clears deferred finish -> ZERO phantom push ---
    const parent4 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parent4Session = env.client.sessions[5]!;
    env.pluginEntries.set(parent4.id, [
      {
        pluginId: "paseo-bg-shell",
        id: "bg-2",
        agentId: parent4.id,
        state: "running",
        wakesAgent: true,
      },
    ]);
    env.emitPluginChange();

    parent4Session.emit({ type: "turn_started", provider: "claude", turnId: "p4-1" });
    await expect.poll(() => env.manager.getAgent(parent4.id)?.lifecycle).toBe("running");
    parent4Session.emit({ type: "turn_completed", provider: "claude", turnId: "p4-1" });
    await expect.poll(() => env.manager.getAgent(parent4.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();

    // User focuses/reads parent4 while waking work is still running.
    await env.manager.clearAgentAttention(parent4.id);

    // Plugin task finishes without waking parent4 -> ZERO phantom push.
    env.pluginEntries.delete(parent4.id);
    env.emitPluginChange();
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(baselineAttentionCount);
    expect(env.pushSender.sent).toHaveLength(baselinePushCount);

    // --- Case 5: Held queue without cancelAgentRun still blocks deferred finish, and Stop on a RUNNING turn clears deferred finish ---
    const parent5 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parent5Session = env.client.sessions[6]!;
    env.pluginEntries.set(parent5.id, [
      {
        pluginId: "paseo-bg-shell",
        id: "bg-3",
        agentId: parent5.id,
        state: "running",
        wakesAgent: true,
      },
    ]);
    env.emitPluginChange();
    parent5Session.emit({ type: "turn_started", provider: "claude", turnId: "p5-1" });
    await expect.poll(() => env.manager.getAgent(parent5.id)?.lifecycle).toBe("running");
    await env.delivery.enqueue({
      recipientId: parent5.id,
      messageId: "m-held-5",
      text: "pending work",
      source: { kind: "agent-message", agentId: child1.id },
    });
    parent5Session.emit({ type: "turn_completed", provider: "claude", turnId: "p5-1" });
    await expect.poll(() => env.manager.getAgent(parent5.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();

    // Plugin finishes while message is pending -> hasPending blocks premature deferred finish!
    env.pluginEntries.delete(parent5.id);
    env.emitPluginChange();
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(baselineAttentionCount);

    // Stop while a turn IS running and waking work is active -> turn_canceled must NOT leave a phantom deferred finish!
    const parent6 = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parent6Session = env.client.sessions[7]!;
    env.pluginEntries.set(parent6.id, [
      {
        pluginId: "paseo-bg-shell",
        id: "bg-4",
        agentId: parent6.id,
        state: "running",
        wakesAgent: true,
      },
    ]);
    env.emitPluginChange();
    parent6Session.emit({ type: "turn_started", provider: "claude", turnId: "p6-1" });
    await expect.poll(() => env.manager.getAgent(parent6.id)?.lifecycle).toBe("running");
    await env.manager.cancelAgentRun(parent6.id);
    await expect.poll(() => env.manager.getAgent(parent6.id)?.lifecycle).toBe("idle");
    await flushMicrotasks();
    env.pluginEntries.delete(parent6.id);
    env.emitPluginChange();
    await flushMicrotasks();
    expect(env.attentionEvents).toHaveLength(baselineAttentionCount);
    expect(env.pushSender.sent).toHaveLength(baselinePushCount);
  });

  test("resumeOnStartup boot safety: fail-closed while finishSubscriptions.isRecovering(), drains cleanly when empty and stays suppressed when persisted subscription exists", async () => {
    // Sub-case A: empty store drains cleanly on start().
    const env = await setupDaemon({ startFinishSubscriptions: false });
    expect(env.finishSubscriptions.isRecovering()).toBe(true);

    const resumedParent = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const session = env.client.sessions[0]!;

    // Resumed turn finishes BEFORE finishSubscriptions.start() finishes -> fail-closed suppression!
    session.emit({ type: "turn_started", provider: "claude", turnId: "boot-1" });
    session.emit({ type: "turn_completed", provider: "claude", turnId: "boot-1" });
    await flushMicrotasks();

    expect(env.attentionEvents).toHaveLength(0);
    expect(env.pushSender.sent).toHaveLength(0);
    expect(env.manager.getAgent(resumedParent.id)?.attention.requiresAttention).toBe(false);

    // Once finishSubscriptions.start() finishes with an empty store, forced notification drains deferred finish!
    await env.finishSubscriptions.start();
    expect(env.finishSubscriptions.isRecovering()).toBe(false);

    await expect.poll(() => env.pushSender.sent.length).toBe(1);
    expect(env.attentionEvents).toHaveLength(1);
    expect(env.attentionEvents[0]).toMatchObject({
      agentId: resumedParent.id,
      reason: "finished",
    });

    // Sub-case B: persisted subscription on disk stays suppressed after start().
    const envWithSub = await setupDaemon({ startFinishSubscriptions: false });
    const persistedParent = await envWithSub.manager.createAgent(
      { provider: "claude", cwd: envWithSub.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const persistedChild = await envWithSub.manager.createAgent(
      { provider: "claude", cwd: envWithSub.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: persistedParent.id },
      },
    );
    envWithSub.client.sessions[1]!.emit({
      type: "turn_started",
      provider: "claude",
      turnId: "boot-child-1",
    });
    const durableStore = createJsonFinishSubscriptionStore(envWithSub.dir);
    await durableStore.put({
      id: "persisted-sub-1",
      callerAgentId: persistedParent.id,
      childAgentId: persistedChild.id,
      createdAt: "2026-04-01T12:00:00.000Z",
    });

    envWithSub.client.sessions[0]!.emit({
      type: "turn_started",
      provider: "claude",
      turnId: "boot-parent-1",
    });
    envWithSub.client.sessions[0]!.emit({
      type: "turn_completed",
      provider: "claude",
      turnId: "boot-parent-1",
    });
    await flushMicrotasks();
    expect(envWithSub.attentionEvents).toHaveLength(0);

    await envWithSub.finishSubscriptions.start();
    await flushMicrotasks();
    // Persisted subscription restored -> STILL suppressed, zero premature push!
    expect(envWithSub.finishSubscriptions.list()).toHaveLength(1);
    expect(envWithSub.attentionEvents).toHaveLength(0);
    expect(envWithSub.pushSender.sent).toHaveLength(0);
  });

  test("delegated subagent permission broadcasts for cross-WS, unmonitored, errored-parent, and archived-parent, while staying silent for monitored healthy same-WS parent", async () => {
    const env = await setupDaemon();

    const parent = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const parentSession = env.client.sessions[0]!;

    const sameWsMonitored = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const sameWsMonitoredSession = env.client.sessions[1]!;

    const sameWsUnmonitored = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const sameWsUnmonitoredSession = env.client.sessions[2]!;

    const crossWsMonitored = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-2",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const crossWsMonitoredSession = env.client.sessions[3]!;

    await env.finishSubscriptions.register({
      callerAgentId: parent.id,
      childAgentId: sameWsMonitored.id,
    });
    await env.finishSubscriptions.register({
      callerAgentId: parent.id,
      childAgentId: crossWsMonitored.id,
    });
    await flushMicrotasks();

    // 1. Same-WS monitored child with healthy parent -> silent on direct user broadcast (parent handles it).
    sameWsMonitoredSession.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "perm-1", provider: "claude", name: "Bash", kind: "tool" },
    });
    await flushMicrotasks();
    expect(env.attentionEvents).toEqual([]);
    expect(env.coordinator.getSummary(parent.id)?.delegated.needsInput).toBe(1);

    // Resolve perm-1 before testing errored parent below.
    sameWsMonitoredSession.emit({
      type: "permission_resolved",
      provider: "claude",
      requestId: "perm-1",
      resolution: { behavior: "allow" },
    });
    await flushMicrotasks();

    // 2. Unmonitored same-WS child -> broadcasts permission notification!
    sameWsUnmonitoredSession.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "perm-2", provider: "claude", name: "Write", kind: "tool" },
    });
    await flushMicrotasks();
    expect(env.attentionEvents).toContainEqual(
      expect.objectContaining({ agentId: sameWsUnmonitored.id, reason: "permission" }),
    );

    // 3. Cross-WS child (even with active finishSubscription) -> broadcasts permission notification!
    crossWsMonitoredSession.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "perm-3", provider: "claude", name: "Bash", kind: "tool" },
    });
    await flushMicrotasks();
    expect(env.attentionEvents).toContainEqual(
      expect.objectContaining({ agentId: crossWsMonitored.id, reason: "permission" }),
    );

    // 4. Same-WS monitored child when parent transitions to error -> broadcasts permission notification!
    parentSession.emit({ type: "turn_started", provider: "claude", turnId: "p-err" });
    parentSession.emit({
      type: "turn_failed",
      provider: "claude",
      turnId: "p-err",
      error: "Parent crashed",
    });
    await expect.poll(() => env.manager.getAgent(parent.id)?.lifecycle).toBe("error");
    await flushMicrotasks();

    sameWsMonitoredSession.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "perm-4", provider: "claude", name: "Bash", kind: "tool" },
    });
    await expect.poll(() =>
      env.attentionEvents.some(
        (event) => event.agentId === sameWsMonitored.id && event.reason === "permission",
      ),
    ).toBe(true);

    // 5. Same-WS delegated child whose sole monitoring caller is archived (without cascade-archiving the child) -> broadcasts permission notification!
    const watcherToArchive = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      { workspaceId: "ws-1" },
    );
    const childWatchedByArchived = await env.manager.createAgent(
      { provider: "claude", cwd: env.dir },
      undefined,
      {
        workspaceId: "ws-1",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      },
    );
    const childWatchedByArchivedSession = env.client.sessions[5]!;
    await env.finishSubscriptions.register({
      callerAgentId: watcherToArchive.id,
      childAgentId: childWatchedByArchived.id,
    });
    await env.manager.archiveAgent(watcherToArchive.id);
    await flushMicrotasks();

    childWatchedByArchivedSession.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "perm-5", provider: "claude", name: "Bash", kind: "tool" },
    });
    await expect.poll(() =>
      env.attentionEvents.some(
        (event) => event.agentId === childWatchedByArchived.id && event.reason === "permission",
      ),
    ).toBe(true);
  });
});
