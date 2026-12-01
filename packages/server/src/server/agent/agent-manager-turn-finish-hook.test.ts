import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { PluginTurnFinishDecision, PluginTurnFinishEvent } from "@getpaseo/plugin/server";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentProvider,
  AgentRunOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  ProviderCatalog,
} from "./agent-sdk-types.js";
import { AgentStorage } from "./agent-storage.js";
import { StaleProviderSessionError } from "./stale-provider-session-error.js";
import { AgentTimeline } from "./timeline/index.js";
import { DeferredTimelineBackend } from "./timeline/testing.js";

const logger = createTestLogger();

const CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
};

type TurnHandler = (params: {
  sessionIndex: number;
  turnIndex: number;
  turnId: string;
  prompt: AgentPromptInput;
  options: AgentRunOptions | undefined;
  emit: (event: AgentStreamEvent) => void;
}) => void;

class ScriptedSession implements AgentSession {
  readonly provider: AgentProvider;
  readonly capabilities = CAPABILITIES;
  readonly sessionIndex: number;
  readonly startedTurns: Array<{
    turnId: string;
    prompt: AgentPromptInput;
    options?: AgentRunOptions;
  }> = [];
  interruptCalls = 0;
  closeCalls = 0;
  stale = false;
  private readonly persistenceHandle: AgentPersistenceHandle | null;
  private listeners = new Set<(event: AgentStreamEvent) => void>();
  private turnCount = 0;
  private activeTurnId: string | null = null;
  private readonly onTurn: TurnHandler;

  constructor(
    provider: AgentProvider,
    onTurn: TurnHandler,
    options?: { sessionIndex?: number; persistenceHandle?: AgentPersistenceHandle | null },
  ) {
    this.provider = provider;
    this.onTurn = onTurn;
    this.sessionIndex = options?.sessionIndex ?? 1;
    this.persistenceHandle = options?.persistenceHandle ?? null;
  }

  emit(event: AgentStreamEvent): void {
    if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      if (!event.turnId || event.turnId === this.activeTurnId) {
        this.activeTurnId = null;
      }
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async run(_prompt: AgentPromptInput, _options?: AgentRunOptions): Promise<AgentRunResult> {
    throw new Error("Unexpected call to run(); AgentManager should use startTurn()");
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    if (this.stale) {
      throw new StaleProviderSessionError(`session-${this.sessionIndex}`);
    }
    this.turnCount += 1;
    const turnId =
      this.sessionIndex === 1
        ? `provider-turn-${this.turnCount}`
        : `provider-turn-${this.sessionIndex}-${this.turnCount}`;
    this.activeTurnId = turnId;
    this.startedTurns.push({ turnId, prompt, options });
    this.onTurn({
      sessionIndex: this.sessionIndex,
      turnIndex: this.turnCount,
      turnId,
      prompt,
      options,
      emit: (event) => this.emit(event),
    });
    return { turnId };
  }

  async interrupt(): Promise<void> {
    this.interruptCalls += 1;
    const turnId = this.activeTurnId;
    if (!turnId) return;
    this.emit({
      type: "turn_canceled",
      provider: this.provider,
      turnId,
      reason: "interrupted",
    });
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.listeners.clear();
  }

  describePersistence(): AgentPersistenceHandle | null {
    return this.persistenceHandle;
  }

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.persistenceHandle?.sessionId ?? "scripted-session",
      model: null,
      modeId: null,
    };
  }

  async listModes() {
    return [];
  }

  async setMode(): Promise<void> {}
}

class ScriptedClient implements AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities = CAPABILITIES;
  readonly sessions: ScriptedSession[] = [];
  readonly resumeCalls: AgentPersistenceHandle[] = [];
  private readonly onTurn: TurnHandler;
  private readonly persistent: boolean;
  private readonly beforeResume?: () => Promise<void>;

  constructor(
    provider: AgentProvider,
    onTurn: TurnHandler,
    options?: { persistent?: boolean; beforeResume?: () => Promise<void> },
  ) {
    this.provider = provider;
    this.onTurn = onTurn;
    this.persistent = options?.persistent ?? false;
    this.beforeResume = options?.beforeResume;
  }

  async createSession(
    _config: AgentSessionConfig,
    _launch?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const sessionIndex = this.sessions.length + 1;
    const session = new ScriptedSession(this.provider, this.onTurn, {
      sessionIndex,
      persistenceHandle: this.persistent
        ? { provider: this.provider, sessionId: `persisted-${this.provider}-1` }
        : null,
    });
    this.sessions.push(session);
    return session;
  }

  async resumeSession(handle: AgentPersistenceHandle): Promise<AgentSession> {
    this.resumeCalls.push(handle);
    if (this.beforeResume) {
      await this.beforeResume();
    }
    const sessionIndex = this.sessions.length + 1;
    const session = new ScriptedSession(this.provider, this.onTurn, {
      sessionIndex,
      persistenceHandle: handle,
    });
    this.sessions.push(session);
    return session;
  }

  async listModels(): Promise<ProviderCatalog> {
    return { models: [], modes: [] };
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }
}

function isTurnRetryStatusRow(row: { item: { type: string; name?: string } }): boolean {
  return row.item.type === "tool_call" && row.item.name === "turn_retry";
}

async function collectTurnEvents(
  stream: AsyncGenerator<AgentStreamEvent>,
): Promise<AgentStreamEvent[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function createHarness(params: {
  provider?: AgentProvider;
  persistent?: boolean;
  beforeResume?: () => Promise<void>;
  onTurn: TurnHandler;
  beforeTurnFinish: (
    payload: PluginTurnFinishEvent,
    options?: { signal?: AbortSignal },
  ) => Promise<PluginTurnFinishDecision>;
}) {
  const provider = params.provider ?? "cursor";
  const workdir = mkdtempSync(join(tmpdir(), "agent-turn-finish-hook-"));
  const client = new ScriptedClient(provider, params.onTurn, {
    persistent: params.persistent,
    beforeResume: params.beforeResume,
  });
  const emittedHooks: Array<{ name: string; event: unknown }> = [];
  const manager = new AgentManager({
    clients: { [provider]: client } as Record<AgentProvider, AgentClient>,
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    pluginLifecycle: {
      wait: async () => undefined,
      before: async (_name, request) => request,
      emit: (name, event) => {
        emittedHooks.push({ name, event });
      },
      hasBeforeTurnFinishHooks: () => true,
      beforeTurnFinish: params.beforeTurnFinish,
    },
  });
  onTestFinished(async () => {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  return { workdir, client, manager, emittedHooks };
}

describe("AgentManager agent.turn.finish.before", () => {
  test("continues within the same turn, suppresses synthetic prompt echo, and settles status on recovery", async () => {
    const hookPayloads: PluginTurnFinishEvent[] = [];
    const { workdir, client, manager, emittedHooks } = createHarness({
      onTurn: ({ turnIndex, turnId, prompt, options, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
        emit({
          type: "timeline",
          provider: "cursor",
          turnId,
          item: {
            type: "user_message",
            text: typeof prompt === "string" ? prompt : "structured",
            ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
          },
        });
        if (turnIndex === 1) {
          emit({
            type: "timeline",
            provider: "cursor",
            turnId,
            item: {
              type: "assistant_message",
              text: "Error: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)",
            },
          });
        } else {
          emit({
            type: "timeline",
            provider: "cursor",
            turnId,
            item: {
              type: "assistant_message",
              text: "Recovered and finished the task.",
            },
          });
        }
        emit({ type: "turn_completed", provider: "cursor", turnId });
      },
      beforeTurnFinish: async (payload) => {
        hookPayloads.push(payload);
        if (
          payload.attempt === 0 &&
          payload.lastAssistantText?.includes("Error: RetriableError:")
        ) {
          return {
            action: "continue",
            prompt: "Continue from where you stopped.",
            delayMs: 5,
            statusLabel: "Retrying Cursor turn (1/3)",
          };
        }
        return { action: "finish" };
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamEvents = await collectTurnEvents(
      manager.streamAgent(agent.id, "Fix the issue", { clientMessageId: "user-msg-1" }),
    );

    expect(hookPayloads).toHaveLength(2);
    expect(hookPayloads[0]).toMatchObject({
      turnId: "provider-turn-1",
      attempt: 0,
      outcome: { kind: "completed" },
      lastAssistantText:
        "Error: RetriableError: [canceled] http/2 stream closed with error code CANCEL (0x8)",
    });
    expect(hookPayloads[1]).toMatchObject({
      turnId: "provider-turn-1",
      attempt: 1,
      outcome: { kind: "completed" },
      lastAssistantText: "Recovered and finished the task.",
    });

    expect(client.sessions[0]!.startedTurns).toHaveLength(2);
    expect(client.sessions[0]!.startedTurns[1]!.prompt).toBe("Continue from where you stopped.");

    // Outer stream stays a single turn and ends with turn_completed.
    expect(streamEvents.filter((event) => event.type === "turn_started")).toHaveLength(1);
    expect(streamEvents.at(-1)).toMatchObject({
      type: "turn_completed",
      turnId: "provider-turn-1",
    });

    // Only one agent.turn.after fires, for the outer turn.
    const turnAfterHooks = emittedHooks.filter((entry) => entry.name === "agent.turn.after");
    expect(turnAfterHooks).toHaveLength(1);
    expect(turnAfterHooks[0]!.event).toMatchObject({
      turnId: "provider-turn-1",
      outcome: { kind: "completed" },
    });

    // Timeline has only the original user message (synthetic continuation prompt suppressed),
    // the settled retry status line, and the recovered assistant message — all under turn 1.
    const timeline = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 20 });
    const userMessages = timeline.rows.filter((row) => row.item.type === "user_message");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.item).toMatchObject({ type: "user_message", text: "Fix the issue" });

    const statusRows = timeline.rows.filter(
      (row) => row.item.type === "tool_call" && row.item.name === "turn_retry",
    );
    expect(statusRows).toHaveLength(1);
    expect(statusRows[0]!.turnId).toBe("provider-turn-1");
    expect(statusRows[0]!.item).toMatchObject({
      type: "tool_call",
      name: "turn_retry",
      status: "completed",
      detail: { type: "plain_text", label: "Retrying Cursor turn (1/3)" },
    });

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  });

  test("rewrites a completed turn into turn_failed when retries are exhausted", async () => {
    const { workdir, manager, emittedHooks } = createHarness({
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
        emit({
          type: "timeline",
          provider: "cursor",
          turnId,
          item: {
            type: "assistant_message",
            text: "Error: RetriableError: [canceled] http/2 stream closed",
          },
        });
        emit({ type: "turn_completed", provider: "cursor", turnId });
      },
      beforeTurnFinish: async (payload) => {
        if (payload.attempt < 1) {
          return {
            action: "continue",
            prompt: "Continue.",
            statusLabel: "Retrying Cursor turn (1/1)",
          };
        }
        return {
          action: "fail",
          error: "Cursor transport error persisted after 1 retry",
          code: "cursor_retriable_error_exhausted",
        };
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamEvents = await collectTurnEvents(manager.streamAgent(agent.id, "Do work"));

    expect(streamEvents.at(-1)).toMatchObject({
      type: "turn_failed",
      turnId: "provider-turn-1",
      error: "Cursor transport error persisted after 1 retry",
      code: "cursor_retriable_error_exhausted",
    });

    const turnAfterHooks = emittedHooks.filter((entry) => entry.name === "agent.turn.after");
    expect(turnAfterHooks).toHaveLength(1);
    expect(turnAfterHooks[0]!.event).toMatchObject({
      turnId: "provider-turn-1",
      outcome: {
        kind: "failed",
        error: {
          message: "Cursor transport error persisted after 1 retry",
          code: "cursor_retriable_error_exhausted",
        },
      },
    });

    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "error",
      lastError: "Cursor transport error persisted after 1 retry",
    });

    const timeline = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 20 });
    const statusRow = timeline.rows.find(
      (row) => row.item.type === "tool_call" && row.item.name === "turn_retry",
    );
    expect(statusRow?.item).toMatchObject({
      status: "failed",
      error: "Cursor transport error persisted after 1 retry",
    });
  });

  test("isolates lastAssistantText per attempt so stale errors from attempt 0 do not re-trigger", async () => {
    const observedTexts: Array<string | null> = [];
    const { workdir, manager } = createHarness({
      onTurn: ({ turnIndex, turnId, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
        if (turnIndex === 1) {
          emit({
            type: "timeline",
            provider: "cursor",
            turnId,
            item: { type: "assistant_message", text: "Error: RetriableError: reset" },
          });
        } else {
          // Attempt 1 emits only a tool call and no new assistant_message.
          emit({
            type: "timeline",
            provider: "cursor",
            turnId,
            item: {
              type: "tool_call",
              callId: "tool-1",
              name: "Read",
              status: "completed",
              error: null,
            },
          });
        }
        emit({ type: "turn_completed", provider: "cursor", turnId });
      },
      beforeTurnFinish: async (payload) => {
        observedTexts.push(payload.lastAssistantText);
        if (payload.lastAssistantText?.includes("Error: RetriableError:")) {
          return { action: "continue", prompt: "Continue." };
        }
        return { action: "finish" };
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamEvents = await collectTurnEvents(manager.streamAgent(agent.id, "Check file"));
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_completed" });
    expect(observedTexts).toEqual(["Error: RetriableError: reset", null]);
  });

  test("aborts backoff sleep cleanly when the user cancels the run", async () => {
    let hookEnteredResolve!: () => void;
    const hookEntered = new Promise<void>((resolve) => {
      hookEnteredResolve = resolve;
    });

    const { workdir, client, manager } = createHarness({
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
        emit({
          type: "timeline",
          provider: "cursor",
          turnId,
          item: { type: "assistant_message", text: "Error: RetriableError: reset" },
        });
        emit({ type: "turn_completed", provider: "cursor", turnId });
      },
      beforeTurnFinish: async () => {
        hookEnteredResolve();
        return {
          action: "continue",
          prompt: "Continue.",
          delayMs: 30_000,
          statusLabel: "Waiting to retry...",
        };
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamPromise = collectTurnEvents(manager.streamAgent(agent.id, "Run task"));
    await hookEntered;

    // Wait until the synthetic status item is written (meaning sleep has started), then cancel.
    await expect
      .poll(async () => {
        const page = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 10 });
        return page.rows.some(isTurnRetryStatusRow);
      })
      .toBe(true);

    const cancelResult = await manager.cancelRun(agent.id);
    expect(cancelResult.status).toBe("settled");

    const streamEvents = await streamPromise;
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_canceled", turnId: "provider-turn-1" });
    expect(client.sessions[0]!.startedTurns).toHaveLength(1);

    const timeline = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 10 });
    const statusRow = timeline.rows.find(
      (row) => row.item.type === "tool_call" && row.item.name === "turn_retry",
    );
    expect(statusRow?.item).toMatchObject({ status: "canceled" });
  });

  test("does not invoke agent.turn.finish.before on turn_canceled", async () => {
    let calls = 0;
    const { workdir, client, manager } = createHarness({
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
      },
      beforeTurnFinish: async () => {
        calls += 1;
        return { action: "continue", prompt: "Should not run" };
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamPromise = collectTurnEvents(manager.streamAgent(agent.id, "Cancel me"));
    await expect.poll(() => client.sessions[0]!.startedTurns.length).toBe(1);
    await manager.cancelRun(agent.id);
    const streamEvents = await streamPromise;
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_canceled" });
    expect(calls).toBe(0);
  });

  test("fails open when beforeTurnFinish throws", async () => {
    const { workdir, manager } = createHarness({
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
        emit({
          type: "timeline",
          provider: "cursor",
          turnId,
          item: { type: "assistant_message", text: "Done" },
        });
        emit({ type: "turn_completed", provider: "cursor", turnId });
      },
      beforeTurnFinish: async () => {
        throw new Error("boom");
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamEvents = await collectTurnEvents(manager.streamAgent(agent.id, "Hello"));
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_completed" });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  });

  test("enforces the daemon continuation cap and supports background subagents", async () => {
    const observedBackground: boolean[] = [];
    const { workdir, client, manager } = createHarness({
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "cursor", turnId });
        emit({
          type: "timeline",
          provider: "cursor",
          turnId,
          item: { type: "assistant_message", text: "Error: RetriableError: loop" },
        });
        emit({ type: "turn_completed", provider: "cursor", turnId });
      },
      beforeTurnFinish: async (payload) => {
        observedBackground.push(payload.agent.background);
        return { action: "continue", prompt: "Continue." };
      },
    });

    const agent = await manager.createAgent({ provider: "cursor", cwd: workdir }, undefined, {
      workspaceId: undefined,
      background: true,
    });
    const streamEvents = await collectTurnEvents(manager.streamAgent(agent.id, "Subagent task"));
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_completed" });
    // Initial attempt (0) + 10 continuations = 11 provider turns total.
    expect(client.sessions[0]!.startedTurns).toHaveLength(11);
    expect(observedBackground.every((value) => value === true)).toBe(true);
  });

  test("accepts multi-hour continuation delays and aborts cleanly on cancel", async () => {
    let hookEnteredResolve!: () => void;
    const hookEntered = new Promise<void>((resolve) => {
      hookEnteredResolve = resolve;
    });
    const expectedLabel = "等待 Antigravity 5h 配额恢复，预计 16:00:30 自动继续（第 1/6 次）";

    const { workdir, client, manager } = createHarness({
      provider: "antigravity",
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "antigravity", turnId });
        emit({
          type: "timeline",
          provider: "antigravity",
          turnId,
          item: {
            type: "assistant_message",
            text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.",
          },
        });
        emit({ type: "turn_completed", provider: "antigravity", turnId });
      },
      beforeTurnFinish: async () => {
        hookEnteredResolve();
        return {
          action: "continue",
          prompt: "Continue after quota reset.",
          delayMs: 2 * 60 * 60 * 1000,
          statusLabel: expectedLabel,
        };
      },
    });

    const agent = await manager.createAgent({ provider: "antigravity", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamPromise = collectTurnEvents(manager.streamAgent(agent.id, "Run task"));
    await hookEntered;

    await expect
      .poll(async () => {
        const page = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 10 });
        for (const row of page.rows) {
          if (
            isTurnRetryStatusRow(row) &&
            row.item.type === "tool_call" &&
            row.item.detail?.type === "plain_text" &&
            row.item.detail.label === expectedLabel
          ) {
            return true;
          }
        }
        return false;
      })
      .toBe(true);

    const cancelResult = await manager.cancelRun(agent.id);
    expect(cancelResult.status).toBe("settled");

    const streamEvents = await streamPromise;
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_canceled", turnId: "provider-turn-1" });
    expect(client.sessions[0]!.startedTurns).toHaveLength(1);
  });

  test("reopens provider session in place when continue returns reloadSession: true without canceling outer turn", async () => {
    const { workdir, client, manager } = createHarness({
      provider: "antigravity",
      persistent: true,
      onTurn: ({ sessionIndex, turnId, emit }) => {
        emit({ type: "turn_started", provider: "antigravity", turnId });
        if (sessionIndex === 1) {
          emit({
            type: "timeline",
            provider: "antigravity",
            turnId,
            item: {
              type: "assistant_message",
              text: "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n",
            },
          });
          emit({ type: "turn_completed", provider: "antigravity", turnId });
          return;
        }
        emit({
          type: "timeline",
          provider: "antigravity",
          turnId,
          item: { type: "assistant_message", text: "Recovered cleanly on fresh process." },
        });
        emit({ type: "turn_completed", provider: "antigravity", turnId });
      },
      beforeTurnFinish: async (payload) => {
        if (payload.lastAssistantText?.includes("unknown model key MODEL_PLACEHOLDER_M535")) {
          return {
            action: "continue",
            prompt: "Resume on fresh session.",
            reloadSession: true,
            statusLabel: "Reloading poisoned process (1/2)",
          };
        }
        return { action: "finish" };
      },
    });

    const agent = await manager.createAgent({ provider: "antigravity", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamEvents = await collectTurnEvents(manager.streamAgent(agent.id, "Do work"));

    expect(streamEvents.at(-1)).toMatchObject({
      type: "turn_completed",
      turnId: "provider-turn-1",
    });
    expect(client.sessions).toHaveLength(2);
    expect(client.sessions[0]!.closeCalls).toBe(1);
    expect(client.sessions[0]!.startedTurns).toHaveLength(1);
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.sessions[1]!.startedTurns).toHaveLength(1);
    expect(client.sessions[1]!.startedTurns[0]!.prompt).toBe("Resume on fresh session.");

    const page = await manager.fetchTimeline(agent.id, { direction: "tail", limit: 20 });
    expect(
      page.rows.some(
        (row) =>
          row.item.type === "assistant_message" &&
          row.item.text === "Recovered cleanly on fresh process.",
      ),
    ).toBe(true);
    const statusRow = page.rows.find(isTurnRetryStatusRow);
    expect(statusRow?.item).toMatchObject({
      type: "tool_call",
      status: "completed",
    });
  });

  test("reopens provider session in place when continuation startTurn throws StaleProviderSessionError", async () => {
    let firstSession!: ScriptedSession;
    const { workdir, client, manager } = createHarness({
      provider: "antigravity",
      persistent: true,
      onTurn: ({ sessionIndex, turnId, emit }) => {
        emit({ type: "turn_started", provider: "antigravity", turnId });
        if (sessionIndex === 1) {
          // Simulate provider retiring the poisoned child process right after ending the turn.
          firstSession.stale = true;
          emit({
            type: "timeline",
            provider: "antigravity",
            turnId,
            item: { type: "assistant_message", text: "Poisoned process ended turn." },
          });
          emit({ type: "turn_completed", provider: "antigravity", turnId });
          return;
        }
        emit({
          type: "timeline",
          provider: "antigravity",
          turnId,
          item: { type: "assistant_message", text: "Recovered after stale session reopen." },
        });
        emit({ type: "turn_completed", provider: "antigravity", turnId });
      },
      beforeTurnFinish: async (payload) => {
        if (payload.attempt === 0) {
          return { action: "continue", prompt: "Continue after provider retired process." };
        }
        return { action: "finish" };
      },
    });

    const agent = await manager.createAgent({ provider: "antigravity", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    firstSession = client.sessions[0]!;
    const streamEvents = await collectTurnEvents(manager.streamAgent(agent.id, "Do work"));

    expect(streamEvents.at(-1)).toMatchObject({
      type: "turn_completed",
      turnId: "provider-turn-1",
    });
    expect(client.sessions).toHaveLength(2);
    expect(client.resumeCalls).toHaveLength(1);
    expect(client.sessions[1]!.startedTurns).toHaveLength(1);
  });

  test("closes resumed session cleanly if turn is canceled while reloadSession is in flight", async () => {
    let resumeEnteredResolve!: () => void;
    const resumeEntered = new Promise<void>((resolve) => {
      resumeEnteredResolve = resolve;
    });
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });

    const { workdir, client, manager } = createHarness({
      provider: "antigravity",
      persistent: true,
      beforeResume: async () => {
        resumeEnteredResolve();
        await resumeGate;
      },
      onTurn: ({ turnId, emit }) => {
        emit({ type: "turn_started", provider: "antigravity", turnId });
        emit({
          type: "timeline",
          provider: "antigravity",
          turnId,
          item: {
            type: "assistant_message",
            text: "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
          },
        });
        emit({ type: "turn_completed", provider: "antigravity", turnId });
      },
      beforeTurnFinish: async () => ({
        action: "continue",
        prompt: "Continue on fresh session.",
        reloadSession: true,
      }),
    });

    const agent = await manager.createAgent({ provider: "antigravity", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const streamPromise = collectTurnEvents(manager.streamAgent(agent.id, "Run task"));
    await resumeEntered;

    const cancelPromise = manager.cancelRun(agent.id);
    releaseResume();
    const cancelResult = await cancelPromise;
    expect(cancelResult.status).toBe("settled");

    const streamEvents = await streamPromise;
    expect(streamEvents.at(-1)).toMatchObject({ type: "turn_canceled", turnId: "provider-turn-1" });
    expect(client.sessions).toHaveLength(2);
    expect(client.sessions[1]!.closeCalls).toBe(1);
    expect(client.sessions[1]!.startedTurns).toHaveLength(0);
  });
});
