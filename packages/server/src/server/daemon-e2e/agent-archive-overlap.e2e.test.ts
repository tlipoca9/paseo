import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { expect, test } from "vitest";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  FetchCatalogOptions,
} from "../agent/agent-sdk-types.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import {
  createTestAgentClient,
  type TestAgentClientOptions,
} from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

function createWrappedTestAgentClient(
  provider: string,
  options: TestAgentClientOptions & {
    wrapSessionClose?: (
      config: AgentSessionConfig,
      close: () => Promise<void>,
      session: AgentSession,
    ) => () => Promise<void>;
    onResumeSession?: (handle: AgentPersistenceHandle) => void;
    onSessionStartTurn?: (config: AgentSessionConfig, prompt: AgentPromptInput) => void;
  },
): AgentClient {
  const base = createTestAgentClient(provider, options);
  const wrapSession = (config: AgentSessionConfig, session: AgentSession): AgentSession => {
    const originalClose = session.close.bind(session);
    if (options.wrapSessionClose) {
      session.close = options.wrapSessionClose(config, originalClose, session);
    }
    if (options.onSessionStartTurn) {
      const originalStartTurn = session.startTurn.bind(session);
      session.startTurn = async (prompt, turnOptions) => {
        options.onSessionStartTurn?.(config, prompt);
        return originalStartTurn(prompt, turnOptions);
      };
    }
    return session;
  };
  return {
    provider: base.provider,
    capabilities: base.capabilities,
    isAvailable: () => base.isAvailable(),
    fetchCatalog: (fetchOptions: FetchCatalogOptions) =>
      base.fetchCatalog
        ? base.fetchCatalog(fetchOptions)
        : Promise.resolve({ models: [], modes: [] }),
    async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      const session = await base.createSession(config, launchContext);
      return wrapSession(config, session);
    },
    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      options.onResumeSession?.(handle);
      const session = await base.resumeSession(handle, overrides, launchContext);
      return wrapSession(
        {
          provider: base.provider,
          cwd: overrides?.cwd ?? process.cwd(),
          ...overrides,
        },
        session,
      );
    },
  };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function drainAsyncGenerator<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of gen) {
    items.push(item);
  }
  return items;
}

test.each([
  { name: "another archive", closeOnly: false, running: false },
  { name: "a runtime close", closeOnly: true, running: false },
  { name: "an archive of a running agent", closeOnly: false, running: true },
])(
  "an interactive archive overlapping $name coalesces and shares the outcome",
  async ({ closeOnly, running }) => {
    const artifactRoot = path.resolve(".artifacts");
    mkdirSync(artifactRoot, { recursive: true });
    const cwd = mkdtempSync(path.join(artifactRoot, "archive-overlap-"));
    const closeStarted = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    let closeCount = 0;
    const turnStarted = Promise.withResolvers<void>();
    const finishTurn = Promise.withResolvers<void>();
    let interruptions = 0;
    const provider = createTestAgentClient("codex", {
      async beforeTurnComplete() {
        turnStarted.resolve();
        await finishTurn.promise;
      },
      onInterrupt() {
        interruptions++;
        finishTurn.resolve();
      },
      async closeSession() {
        closeCount++;
        if (closeCount === 1) {
          closeStarted.resolve();
          await releaseClose.promise;
        }
      },
    });
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    const clients: DaemonClient[] = [];
    try {
      daemon = await createTestPaseoDaemon({
        paseoHomeRoot: path.join(cwd, "home"),
        staticDir: path.join(cwd, "static"),
        pluginsEnabled: false,
        agentClients: { codex: provider },
      });
      const url = `ws://127.0.0.1:${daemon.port}/ws`;
      const first = new DaemonClient({ url });
      const second = new DaemonClient({ url });
      clients.push(first, second);
      await Promise.all(clients.map((client) => client.connect()));
      const agent = await first.createAgent({ config: { provider: "codex", cwd } });
      if (running) {
        await first.sendMessage(agent.id, "Start a turn");
        await turnStarted.promise;
      }
      function outcome<T>(request: Promise<T>) {
        return request.catch((error: unknown) => ({ error: String(error) }));
      }
      const earlier = outcome(
        closeOnly
          ? daemon.daemon.agentManager.closeAgent(agent.id).then(() => null)
          : first.archiveAgent(agent.id),
      );
      await closeStarted.promise;
      const later = outcome(second.archiveAgent(agent.id));
      // Dispatch a subsequent RPC on the same connection before releasing provider close.
      await second.fetchAgents();
      releaseClose.resolve();
      const [previous, archive] = await Promise.all([earlier, later]);
      await daemon.daemon.agentManager.flushForShutdown();

      const stored = await second.fetchAgent({ agentId: agent.id });
      expect(archive).toEqual({ archivedAt: expect.any(String) });
      expect(archive).toEqual({ archivedAt: stored?.agent.archivedAt });
      expect(previous).toEqual(closeOnly ? null : archive);
      expect(interruptions).toBe(running ? 1 : 0);
      expect(closeCount).toBe(1);
    } finally {
      finishTurn.resolve();
      releaseClose.resolve();
      await Promise.all(clients.map((client) => client.close()));
      await daemon?.close();
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test("commit-vs-settled escalation: interactive archive returns on commit while overlapping waitFor: settled callers surface child close failure", async () => {
  const artifactRoot = path.resolve(".artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const cwd = mkdtempSync(path.join(artifactRoot, "archive-overlap-settled-"));
  const parentCloseStarted = Promise.withResolvers<void>();
  const releaseParentClose = Promise.withResolvers<void>();
  const childCloseStarted = Promise.withResolvers<void>();
  const releaseChildClose = Promise.withResolvers<void>();
  let parentCloseCount = 0;
  let childCloseCount = 0;

  const provider = createWrappedTestAgentClient("codex", {
    wrapSessionClose: (config, close) => async () => {
      if (config.title === "Child") {
        childCloseCount += 1;
        childCloseStarted.resolve();
        await releaseChildClose.promise;
        throw new Error("Child provider session failed to close");
      }
      parentCloseCount += 1;
      parentCloseStarted.resolve();
      await releaseParentClose.promise;
      await close();
    },
  });

  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  const clients: DaemonClient[] = [];
  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(cwd, "home"),
      staticDir: path.join(cwd, "static"),
      pluginsEnabled: false,
      agentClients: { codex: provider },
    });
    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    const first = new DaemonClient({ url });
    const second = new DaemonClient({ url });
    clients.push(first, second);
    await Promise.all(clients.map((client) => client.connect()));

    const parent = await first.createAgent({
      config: { provider: "codex", cwd, title: "Parent" },
    });
    const child = await first.createAgent({
      config: { provider: "codex", cwd, title: "Child" },
      workspaceId: parent.workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    });

    // Interactive archive resolves on Stage 1 Commit while both Stage 2 closes are still blocked.
    const interactiveResult = await first.archiveAgent(parent.id);
    await Promise.all([parentCloseStarted.promise, childCloseStarted.promise]);
    expect(interactiveResult).toEqual({ archivedAt: expect.any(String) });

    // A second interactive archive coalesces onto committed and returns the same timestamp immediately.
    const secondInteractiveResult = await second.archiveAgent(parent.id);
    expect(secondInteractiveResult).toEqual(interactiveResult);

    // Callers escalating to waitFor: "settled" coalesce onto the in-flight archive's Stage 2 teardown.
    const settledFirst = daemon.daemon.agentManager
      .archiveAgent(parent.id, undefined, { waitFor: "settled" })
      .catch((error: unknown) => ({ error: String(error) }));
    const settledSecond = daemon.daemon.agentManager
      .archiveAgent(parent.id, undefined, { waitFor: "settled" })
      .catch((error: unknown) => ({ error: String(error) }));

    await second.fetchAgents();
    releaseParentClose.resolve();
    releaseChildClose.resolve();

    const [firstSettled, secondSettled] = await Promise.all([settledFirst, settledSecond]);
    await daemon.daemon.agentManager.flushForShutdown();

    expect(firstSettled).toEqual({
      error: expect.stringContaining("Child provider session failed to close"),
    });
    expect(secondSettled).toEqual(firstSettled);
    expect(parentCloseCount).toBe(1);
    expect(childCloseCount).toBe(1);

    // Both durable records committed archivedAt in Stage 1.
    const storedParent = await second.fetchAgent({ agentId: parent.id });
    const storedChild = await second.fetchAgent({ agentId: child.id });
    expect(storedParent?.agent.archivedAt).toBe(interactiveResult.archivedAt);
    expect(storedChild?.agent.archivedAt).toBe(interactiveResult.archivedAt);
  } finally {
    releaseParentClose.resolve();
    releaseChildClose.resolve();
    await Promise.all(clients.map((client) => client.close()));
    await daemon?.close();
    rmSync(cwd, { force: true, recursive: true });
  }
});

test("interactive commit-cascade returns on commit while immediate unarchiveSnapshot and streamAgent serialize behind Stage 2 close", async () => {
  const artifactRoot = path.resolve(".artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const cwd = mkdtempSync(path.join(artifactRoot, "archive-commit-serialize-"));
  const parentCloseStarted = Promise.withResolvers<void>();
  const releaseParentClose = Promise.withResolvers<void>();
  const childCloseStarted = Promise.withResolvers<void>();
  const releaseChildClose = Promise.withResolvers<void>();
  const order: string[] = [];
  let childTurnCalls = 0;
  let resumeCalls = 0;

  const provider = createWrappedTestAgentClient("codex", {
    wrapSessionClose: (config, close) => async () => {
      if (config.title === "Child") {
        order.push("child:close:start");
        childCloseStarted.resolve();
        await releaseChildClose.promise;
        await close();
        order.push("child:close:end");
        return;
      }
      order.push("parent:close:start");
      parentCloseStarted.resolve();
      await releaseParentClose.promise;
      await close();
      order.push("parent:close:end");
    },
    onResumeSession: () => {
      resumeCalls += 1;
      order.push("resume");
    },
    onSessionStartTurn: (config) => {
      if (config.title === "Child") {
        childTurnCalls += 1;
      }
      order.push("turn");
    },
  });

  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  const clients: DaemonClient[] = [];
  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(cwd, "home"),
      staticDir: path.join(cwd, "static"),
      pluginsEnabled: false,
      agentClients: { codex: provider },
    });
    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    const client = new DaemonClient({ url });
    clients.push(client);
    await client.connect();

    const parent = await client.createAgent({
      config: { provider: "codex", cwd, title: "Parent" },
    });
    const child = await client.createAgent({
      config: { provider: "codex", cwd, title: "Child" },
      workspaceId: parent.workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    });

    const archived = await client.archiveAgent(parent.id);
    await Promise.all([parentCloseStarted.promise, childCloseStarted.promise]);
    expect(archived).toEqual({ archivedAt: expect.any(String) });

    // Both parent and child are immediately hidden from active lists after Stage 1 Commit.
    const activeAfterCommit = await client.fetchAgents();
    expect(activeAfterCommit.entries.map((entry) => entry.agent.id)).not.toContain(parent.id);
    expect(activeAfterCommit.entries.map((entry) => entry.agent.id)).not.toContain(child.id);

    // 1. streamAgent on the archived child waits for Stage 2 close and then rejects without resuming.
    let childStreamSettled = false;
    const childStream = drainAsyncGenerator(
      daemon.daemon.agentManager.streamAgent(child.id, "must not run"),
    );
    void childStream.then(
      () => {
        childStreamSettled = true;
        return undefined;
      },
      () => {
        childStreamSettled = true;
      },
    );
    await flushMicrotasks();
    expect(childStreamSettled).toBe(false);
    expect(childTurnCalls).toBe(0);
    expect(resumeCalls).toBe(0);

    releaseChildClose.resolve();
    await expect(childStream).rejects.toThrow(`Agent is archived: ${child.id}`);
    expect(childTurnCalls).toBe(0);
    expect(resumeCalls).toBe(0);

    // 2. Immediate unarchiveSnapshot + streamAgent on parent serialize strictly behind parent's Stage 2 close.
    let unarchiveDone = false;
    const unarchivePromise = daemon.daemon.agentManager
      .unarchiveSnapshot(parent.id)
      .then((changed) => {
        unarchiveDone = true;
        return changed;
      });
    let parentStreamDone = false;
    const parentStream = drainAsyncGenerator(
      daemon.daemon.agentManager.streamAgent(parent.id, "hello after unarchive"),
    ).then((events) => {
      parentStreamDone = true;
      return events;
    });
    await flushMicrotasks();
    expect(unarchiveDone).toBe(false);
    expect(parentStreamDone).toBe(false);
    expect(resumeCalls).toBe(0);

    releaseParentClose.resolve();
    expect(await unarchivePromise).toBe(true);
    await parentStream;
    await daemon.daemon.agentManager.flushForShutdown();

    expect(resumeCalls).toBe(1);
    const parentCloseEndIdx = order.indexOf("parent:close:end");
    const resumeIdx = order.indexOf("resume");
    const turnIdx = order.indexOf("turn");
    expect(parentCloseEndIdx).toBeGreaterThanOrEqual(0);
    expect(resumeIdx).toBeGreaterThan(parentCloseEndIdx);
    expect(turnIdx).toBeGreaterThan(resumeIdx);
  } finally {
    releaseParentClose.resolve();
    releaseChildClose.resolve();
    await Promise.all(clients.map((client) => client.close()));
    await daemon?.close();
    rmSync(cwd, { force: true, recursive: true });
  }
});
