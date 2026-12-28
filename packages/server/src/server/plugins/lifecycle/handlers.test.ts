import { expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  describeHookWorkspace,
  validateBeforeResult,
  validateTurnFinishDecision,
  PluginHookHandlers,
} from "./index.js";

const paseo = {
  ...createPaseoApi(new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: "lifecycle-unit" })),
  sessions: { search: async () => [] },
};

test("removing an old registration twice preserves a newer registration for the same hook", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const remove = hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: "old" };
  });
  remove();
  hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: "new" };
  });
  remove();
  const output = await hooks.invoke(
    "operation",
    "workspace.create.before",
    {
      source: { kind: "directory", path: "/project" },
    },
    paseo,
  );
  expect(output).toEqual({ source: { kind: "directory", path: "/project" }, title: "new" });
});

test("before hooks compose returned requests and preserve the original input", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: "first" };
  });
  hooks.addHook("workspace.create.before", async () => {
    return;
  });
  hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: request.title + ":second" };
  });
  const input = { source: { kind: "directory", path: "/project" } };
  expect(await hooks.invoke("operation", "workspace.create.before", input, paseo)).toEqual({
    source: { kind: "directory", path: "/project" },
    title: "first:second",
  });
  expect(input).toEqual({ source: { kind: "directory", path: "/project" } });
});

test("teardown aborts an active callback and removes its registrations", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("workspace.create.before", async (_input, context) => {
    await new Promise<void>((_resolve, reject) => {
      context.signal.addEventListener(
        "abort",
        () => {
          reject(new Error("Hook aborted"));
        },
        { once: true },
      );
    });
  });
  const invocation = hooks.invoke(
    "operation",
    "workspace.create.before",
    {
      source: { kind: "directory", path: "/project" },
    },
    paseo,
  );
  hooks.close();
  await expect(invocation).rejects.toThrow("Hook aborted");
  expect(hooks.catalog()).toEqual([]);
});

test("session-open hooks reject changes to session identity instead of silently ignoring them", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.open.before", async ({ request }) => {
    return { ...request, provider: "another-provider" };
  });
  await expect(
    hooks.invoke(
      "operation",
      "agent.open.before",
      {
        agentId: "agent",
        workspaceId: "workspace",
        provider: "claude",
        cwd: "/project",
        reason: "resume",
        purpose: "interactive",
        env: {},
        title: null,
        labels: {},
        metadata: {},
        tools: [],
        mcpServers: {},
      },
      paseo,
    ),
  ).rejects.toThrow("agent.open.before hooks can only change env");
});

test("a create hook that omits metadata passes on what an earlier hook added", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.create.before", async ({ request }) => ({
    ...request,
    metadata: { ...request.metadata, "new.plugin": { ticket: 42 } },
  }));
  hooks.addHook("agent.create.before", async ({ request }) => ({
    config: request.config,
    env: request.env,
  }));
  const seen: unknown[] = [];
  hooks.addHook("agent.create.before", async ({ request }) => {
    seen.push(request.metadata);
  });
  const result = await hooks.invoke(
    "operation",
    "agent.create.before",
    { config: { provider: "codex", cwd: "/project" }, env: {}, metadata: { original: true } },
    paseo,
  );
  expect(result).toMatchObject({ metadata: { original: true, "new.plugin": { ticket: 42 } } });
  expect(seen).toEqual([{ original: true, "new.plugin": { ticket: 42 } }]);
});

test("a workspace create hook that omits metadata passes on what an earlier hook added", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("workspace.create.before", async ({ request }) => ({
    ...request,
    metadata: { ...request.metadata, "new.plugin": { ticket: 42 } },
  }));
  hooks.addHook("workspace.create.before", async ({ request }) => ({ source: request.source }));
  const seen: unknown[] = [];
  hooks.addHook("workspace.create.before", async ({ request }) => {
    seen.push(request.metadata);
  });
  const result = await hooks.invoke(
    "operation",
    "workspace.create.before",
    { source: { kind: "directory", path: "/project" }, metadata: { original: true } },
    paseo,
  );
  expect(result).toMatchObject({ metadata: { original: true, "new.plugin": { ticket: 42 } } });
  expect(seen).toEqual([{ original: true, "new.plugin": { ticket: 42 } }]);

  const replacing = new PluginHookHandlers(() => {});
  replacing.addHook("workspace.create.before", async ({ request }) => ({
    ...request,
    metadata: {},
  }));
  await expect(
    replacing.invoke(
      "operation",
      "workspace.create.before",
      { source: { kind: "directory", path: "/project" }, metadata: { original: true } },
      paseo,
    ),
  ).resolves.toMatchObject({ metadata: {} });
});

test("a session-open hook that returns its own object without metadata or background leaves them unchanged", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.open.before", async ({ request }) => ({
    agentId: request.agentId,
    workspaceId: request.workspaceId,
    provider: request.provider,
    cwd: request.cwd,
    reason: request.reason,
    purpose: request.purpose,
    title: request.title,
    labels: request.labels,
    tools: request.tools,
    env: { HOOK: "1" },
    mcpServers: request.mcpServers,
  }));
  const result = await hooks.invoke(
    "operation",
    "agent.open.before",
    {
      agentId: "agent",
      workspaceId: null,
      provider: "codex",
      cwd: "/project",
      title: null,
      background: true,
      labels: {},
      metadata: { "linear.issue": { id: "ENG-1" } },
      tools: [],
      mcpServers: {},
      env: {},
      reason: "resume",
      purpose: "interactive",
    },
    paseo,
  );
  expect(result).toMatchObject({
    env: { HOOK: "1" },
    background: true,
    metadata: { "linear.issue": { id: "ENG-1" } },
  });
});

test.each([{ title: "Changed" }, { labels: { changed: "true" } }, { background: true }])(
  "session-open targeting metadata is read-only: %j",
  async (patch) => {
    const hooks = new PluginHookHandlers(() => {});
    hooks.addHook("agent.open.before", async ({ request }) => ({ ...request, ...patch }));
    await expect(
      hooks.invoke(
        "operation",
        "agent.open.before",
        {
          agentId: "agent",
          workspaceId: null,
          provider: "codex",
          cwd: "/project",
          title: "Original",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          mcpServers: {},
          env: {},
          reason: "create",
          purpose: "interactive",
        },
        paseo,
      ),
    ).rejects.toThrow(
      "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
    );
  },
);

test("new request-changing registrations compose with legacy registrations in registration order", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.before("workspace.create", ({ request }) => ({ ...request, title: "legacy" }));
  hooks.addHook("workspace.create.before", async ({ request }) => ({
    ...request,
    title: request.title + ":new",
  }));
  hooks.before("workspace.create", ({ request }) => ({
    ...request,
    title: request.title + ":last",
  }));
  expect(
    await hooks.invoke(
      "operation",
      "workspace.create.before",
      {
        source: { kind: "directory", path: "/project" },
      },
      paseo,
    ),
  ).toEqual({ source: { kind: "directory", path: "/project" }, title: "legacy:new:last" });
});

test.each(["agent.session_open", "agent.create.prepare", "nonsense"])(
  "addHook rejects unsupported name %s at registration",
  (name) => {
    const hooks = new PluginHookHandlers(() => {});
    // @ts-expect-error Runtime validation also protects untyped plugins.
    expect(() => hooks.addHook(name, async () => {})).toThrow(name);
  },
);

test.each([
  ["workspace.create", "workspace.create.before"],
  ["workspace.created", "workspace.create.after"],
  ["workspace.archived", "workspace.archive.after"],
  ["agent.create", "agent.create.before"],
  ["agent.created", "agent.create.after"],
  ["agent.session_open", "agent.open.before"],
  ["agent.closed", "agent.close.after"],
  ["agent.archived", "agent.archive.after"],
  ["agent.turn_started", "agent.turn.before"],
  ["agent.turn_ended", "agent.turn.after"],
  ["agent.permission_requested", "agent.permission.before"],
  ["agent.permission_resolved", "agent.permission.after"],
] as const)("legacy %s registers only %s across the process boundary", (oldName, newName) => {
  const hooks = new PluginHookHandlers(() => {});
  const handler = async () => {};
  const remove =
    oldName === "workspace.create" || oldName === "agent.create" || oldName === "agent.session_open"
      ? hooks.before(oldName, handler)
      : hooks.on(oldName, handler);
  hooks.addHook(newName, async () => {});
  expect(hooks.catalog()).toEqual([newName]);
  remove();
  expect(hooks.catalog()).toEqual([newName]);
  hooks.close();
  expect(hooks.catalog()).toEqual([]);
});

test("legacy notifications and addHook share payloads, registration order, and cleanup", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const received: unknown[] = [];
  const remove = hooks.on("workspace.created", (event) => {
    received.push(["old", event]);
  });
  hooks.addHook("workspace.create.after", async (event) => {
    received.push(["new", event]);
  });
  const payload = {
    workspace: {
      id: "workspace",
      projectId: "project",
      cwd: "/project",
      name: null,
      archivedAt: null,
    },
  };
  await hooks.invoke("first", "workspace.create.after", payload, paseo);
  remove();
  remove();
  await hooks.invoke("second", "workspace.create.after", payload, paseo);
  expect(received).toEqual([
    ["old", payload],
    ["new", payload],
    ["new", payload],
  ]);
});

test("a waiting after hook propagates failures and stops later handlers", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const received: string[] = [];
  hooks.addHook("worktree.create.after", async ({ worktree }) => {
    received.push(worktree.path);
    throw new Error("cannot initialize worktree");
  });
  hooks.addHook("worktree.create.after", async () => {
    received.push("unexpected later handler");
  });
  await expect(
    hooks.invoke(
      "worktree",
      "worktree.create.after",
      {
        worktree: { path: "/worktree", branch: "feature", sourceCheckout: "/source" },
      },
      paseo,
    ),
  ).rejects.toThrow("cannot initialize worktree");
  expect(received).toEqual(["/worktree"]);
});

test("checkout-branch hooks reject a branch-off baseRef", async () => {
  const request = {
    kind: "checkout-branch" as const,
    repoRoot: "/repo",
    sourceCheckout: "/repo",
    branch: "feature",
    slug: "feature",
    path: "/work/feature",
  };
  await expect(
    validateBeforeResult("worktree.create.before", request, { ...request, baseRef: "main" }),
  ).rejects.toThrow(/baseRef/);
});

test("session-open instructions compose, survive old hooks, and are ignored for history", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), "first"],
  }));
  hooks.addHook("agent.open.before", async ({ request }) => {
    const { appendSystemPrompt: _ignored, ...oldRequest } = request;
    return oldRequest;
  });
  hooks.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), "second"],
  }));
  const input = {
    agentId: "agent",
    workspaceId: null,
    provider: "codex",
    cwd: "/project",
    reason: "resume",
    purpose: "interactive",
    env: {},
    title: null,
    labels: {},
    metadata: {},
    tools: [],
    mcpServers: {},
  };
  const interactive = await hooks.invoke("interactive", "agent.open.before", input, paseo);
  expect(interactive).toMatchObject({ appendSystemPrompt: ["first", "second"] });
  const history = await hooks.invoke(
    "history",
    "agent.open.before",
    { ...input, purpose: "history" },
    paseo,
  );
  expect(history).not.toHaveProperty("appendSystemPrompt");
});

const openInput = {
  agentId: "agent",
  workspaceId: null,
  provider: "codex",
  cwd: "/project",
  reason: "resume",
  purpose: "interactive",
  env: {},
  title: null,
  labels: {},
  metadata: {},
  tools: [],
  mcpServers: {},
};

type OpenHookResult = (request: Record<string, unknown>) => Record<string, unknown>;

/** Runs `results` as successive `agent.open.before` hooks of one plugin. */
async function invokeOpen(results: OpenHookResult[], input: Record<string, unknown> = openInput) {
  const hooks = new PluginHookHandlers(() => {});
  for (const result of results) {
    hooks.addHook("agent.open.before", async ({ request }) => result(request) as never);
  }
  return await hooks.invoke("open", "agent.open.before", input, paseo);
}

const withWrap =
  (...wrap: string[]): OpenHookResult =>
  (request) => ({ ...request, wrap });

test("a session-open hook can select a launch wrap", async () => {
  expect(await invokeOpen([withWrap("/usr/local/bin/sandbox", "--profile", "a b")])).toMatchObject({
    wrap: ["/usr/local/bin/sandbox", "--profile", "a b"],
  });
});

test("a session-open hook result with an unknown key fails the open", async () => {
  await expect(invokeOpen([(request) => ({ ...request, notAHookField: true })])).rejects.toThrow(
    /notAHookField/,
  );
});

test.each<[string, OpenHookResult, Record<string, unknown>]>([
  [
    "omits it",
    ({ wrap: _wrap, ...request }) => ({ ...request, env: { LATER: "1" } }),
    { wrap: ["/usr/local/bin/sandbox"], env: { LATER: "1" } },
  ],
  ["repeats it", withWrap("/usr/local/bin/sandbox"), { wrap: ["/usr/local/bin/sandbox"] }],
])("an earlier wrap stays when a later session-open hook %s", async (_case, later, expected) => {
  expect(await invokeOpen([withWrap("/usr/local/bin/sandbox"), later])).toMatchObject(expected);
});

test.each<[string, OpenHookResult[], string]>([
  [
    "a later hook returns a different wrap",
    [withWrap("/usr/local/bin/sandbox"), withWrap("/usr/local/bin/other")],
    "cannot change a wrap",
  ],
  ["the executable is relative", [withWrap("sandbox")], "must be an absolute path"],
  ["the executable is empty", [withWrap("")], "must be an absolute path"],
])("a session-open wrap fails the open when %s", async (_case, results, message) => {
  await expect(invokeOpen(results)).rejects.toThrow(message);
});

test("a history open keeps the wrap while tools and MCP servers are stripped", async () => {
  const history = await invokeOpen(
    [
      (request) => ({
        ...request,
        wrap: ["/usr/local/bin/sandbox"],
        mcpServers: { extra: { type: "stdio", command: "/bin/server" } },
        appendSystemPrompt: ["history"],
      }),
    ],
    { ...openInput, purpose: "history" },
  );
  expect(history).toMatchObject({ wrap: ["/usr/local/bin/sandbox"], tools: [], mcpServers: {} });
  expect(history).not.toHaveProperty("appendSystemPrompt");
});

const terminalRequest = {
  workspaceId: "wks_a",
  cwd: "/work/a",
  source: "client" as const,
  name: "Shell",
  command: null,
  args: [],
  input: null,
  env: {},
};
const commandRequest = {
  workspaceId: null,
  cwd: "/work/a",
  purpose: "teardown" as const,
  command: "make clean && rm -rf build",
  env: {},
};

test("terminal and command hooks can change env and wrap", async () => {
  await expect(
    validateBeforeResult("terminal.create.before", terminalRequest, {
      ...terminalRequest,
      env: { WRAPPED: "1" },
      wrap: ["/usr/bin/sandbox", "--workspace", "wks_a"],
    }),
  ).resolves.toEqual({
    ...terminalRequest,
    env: { WRAPPED: "1" },
    wrap: ["/usr/bin/sandbox", "--workspace", "wks_a"],
  });
  await expect(
    validateBeforeResult("command.run.before", commandRequest, {
      ...commandRequest,
      wrap: ["/usr/bin/sandbox"],
    }),
  ).resolves.toMatchObject({ command: "make clean && rm -rf build", wrap: ["/usr/bin/sandbox"] });
});

test.each<[string, "terminal.create.before" | "command.run.before", object, object, string]>([
  [
    "a terminal's directory",
    "terminal.create.before",
    terminalRequest,
    { cwd: "/elsewhere" },
    "terminal.create.before hooks can only change env and wrap",
  ],
  [
    "a terminal's program",
    "terminal.create.before",
    terminalRequest,
    { command: "/usr/bin/sandbox" },
    "terminal.create.before hooks can only change env and wrap",
  ],
  [
    "a command's text",
    "command.run.before",
    commandRequest,
    { command: "sandbox make clean" },
    "command.run.before hooks can only change env and wrap",
  ],
  [
    "a command's purpose",
    "command.run.before",
    commandRequest,
    { purpose: "setup" },
    "command.run.before hooks can only change env and wrap",
  ],
  [
    "a relative wrap",
    "command.run.before",
    commandRequest,
    { wrap: ["sandbox"] },
    "wrap executable must be an absolute path",
  ],
])("a hook cannot change %s", async (_case, name, request, change, message) => {
  await expect(
    validateBeforeResult(name, request as never, { ...request, ...change }),
  ).rejects.toThrow(message);
});

test.each(["terminal.create.before", "command.run.before"] as const)(
  "%s keeps the first wrap and rejects a different one",
  async (name) => {
    const initial = name === "terminal.create.before" ? terminalRequest : commandRequest;
    const hooks = new PluginHookHandlers(() => {});
    hooks.addHook(
      name,
      async ({ request }) => ({ ...request, wrap: ["/usr/bin/sandbox"] }) as never,
    );
    hooks.addHook(name, async ({ request }) => {
      const { wrap: _omitted, ...rest } = request as typeof request & { wrap?: unknown };
      return { ...rest, env: { LATER: "1" } } as never;
    });
    await expect(hooks.invoke("first", name, initial, paseo)).resolves.toMatchObject({
      wrap: ["/usr/bin/sandbox"],
      env: { LATER: "1" },
    });
    hooks.addHook(name, async ({ request }) => ({ ...request, wrap: ["/usr/bin/other"] }) as never);
    await expect(hooks.invoke("second", name, initial, paseo)).rejects.toThrow(
      `${name} hooks cannot change a wrap an earlier hook selected`,
    );
  },
);

test("agent creation hooks keep the workspace, labels, and providerExplicit, including from plugins that omit them", async () => {
  const request = {
    config: { provider: "claude", cwd: "/work/a" },
    metadata: { "issues.id": "ENG-1" },
    workspaceId: "wks_a",
    labels: { "paseo.parent-agent-id": "parent-1" },
    providerExplicit: true,
  };
  // A result built before these fields existed keeps them.
  await expect(
    validateBeforeResult("agent.create.before", request, { config: request.config }),
  ).resolves.toEqual(request);
  await expect(
    validateBeforeResult("agent.create.before", request, {
      config: request.config,
      metadata: { "issues.id": "ENG-2" },
    }),
  ).resolves.toEqual({ ...request, metadata: { "issues.id": "ENG-2" } });
  await expect(
    validateBeforeResult("agent.create.before", request, { ...request, workspaceId: "wks_b" }),
  ).rejects.toThrow("agent.create.before hooks cannot change the workspace");
  await expect(
    validateBeforeResult("agent.create.before", request, {
      ...request,
      labels: { "paseo.parent-agent-id": "other-parent" },
    }),
  ).rejects.toThrow("agent.create.before hooks cannot change agent labels");
  await expect(
    validateBeforeResult("agent.create.before", request, {
      ...request,
      providerExplicit: false,
    }),
  ).rejects.toThrow("agent.create.before hooks cannot change providerExplicit");
  const { providerExplicit: _omitted, ...withoutExplicit } = request;
  await expect(
    validateBeforeResult("agent.create.before", withoutExplicit, {
      ...withoutExplicit,
      providerExplicit: true,
    }),
  ).rejects.toThrow("agent.create.before hooks cannot change providerExplicit");
});

test("agent open hooks keep model read-only, including from plugins that omit it", async () => {
  const request = {
    agentId: "agent-1",
    workspaceId: "wks_a",
    provider: "pi",
    model: "cursor/gemini-4-neon@1m",
    cwd: "/work/a",
    reason: "create" as const,
    purpose: "interactive" as const,
    title: "Worker",
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
  };
  const { model: _omitted, ...withoutModel } = request;
  await expect(validateBeforeResult("agent.open.before", request, withoutModel)).resolves.toEqual(
    request,
  );
  await expect(
    validateBeforeResult("agent.open.before", request, { ...request, model: "other-model" }),
  ).rejects.toThrow(
    "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
  );
});

test("agent.turn.finish.before validates decisions and stops at the first non-finish decision", async () => {
  const event = {
    agent: {
      id: "agent-1",
      workspaceId: "wks_1",
      parentAgentId: null,
      provider: "cursor",
      cwd: "/work/a",
      title: "Worker",
      background: false,
      metadata: {},
    },
    turnId: "turn-1",
    outcome: { kind: "completed" as const },
    attempt: 0,
    lastAssistantText: "Error: RetriableError: [canceled] http/2 stream closed",
  };

  expect(validateTurnFinishDecision(undefined)).toEqual({ action: "finish" });
  expect(validateTurnFinishDecision(null)).toEqual({ action: "finish" });
  expect(
    validateTurnFinishDecision({
      action: "continue",
      prompt: "Continue from where you stopped.",
      delayMs: 1000,
      statusLabel: "Retrying Cursor turn (1/3)",
    }),
  ).toEqual({
    action: "continue",
    prompt: "Continue from where you stopped.",
    delayMs: 1000,
    statusLabel: "Retrying Cursor turn (1/3)",
  });
  expect(
    validateTurnFinishDecision({
      action: "fail",
      error: "Cursor retry limit reached",
      code: "cursor_retriable_error_exhausted",
    }),
  ).toEqual({
    action: "fail",
    error: "Cursor retry limit reached",
    code: "cursor_retriable_error_exhausted",
  });
  expect(
    validateTurnFinishDecision({
      action: "continue",
      prompt: "Resume after 5h quota reset.",
      delayMs: 5 * 60 * 60 * 1000,
      statusLabel: "等待 Antigravity 5h 配额恢复，预计 15:12:05 自动继续（第 1/6 次）",
    }),
  ).toEqual({
    action: "continue",
    prompt: "Resume after 5h quota reset.",
    delayMs: 5 * 60 * 60 * 1000,
    statusLabel: "等待 Antigravity 5h 配额恢复，预计 15:12:05 自动继续（第 1/6 次）",
  });
  expect(
    validateTurnFinishDecision({
      action: "continue",
      prompt: "Resume after reload.",
      delayMs: 2_000,
      reloadSession: true,
      statusLabel: "Antigravity 模型状态异常，正在重启会话进程并自动继续（第 1/2 次）",
    }),
  ).toEqual({
    action: "continue",
    prompt: "Resume after reload.",
    delayMs: 2_000,
    reloadSession: true,
    statusLabel: "Antigravity 模型状态异常，正在重启会话进程并自动继续（第 1/2 次）",
  });
  expect(() =>
    validateTurnFinishDecision({
      action: "continue",
      prompt: "go",
      reloadSession: "yes",
    }),
  ).toThrow("reloadSession must be a boolean");
  expect(() => validateTurnFinishDecision({ action: "continue", prompt: "   " })).toThrow(
    "prompt must be non-empty",
  );
  expect(() =>
    validateTurnFinishDecision({ action: "continue", prompt: "go", delayMs: 86_400_001 }),
  ).toThrow();
  expect(() => validateTurnFinishDecision({ action: "fail", error: "" })).toThrow(
    "error must be non-empty",
  );

  const calls: string[] = [];
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.turn.finish.before", async () => {
    calls.push("first");
    return { action: "finish" };
  });
  hooks.addHook("agent.turn.finish.before", async (payload) => {
    calls.push(`second:${payload.attempt}`);
    return { action: "continue", prompt: "Continue." };
  });
  hooks.addHook("agent.turn.finish.before", async () => {
    calls.push("third");
    return { action: "fail", error: "should not run" };
  });

  await expect(hooks.invoke("req-1", "agent.turn.finish.before", event, paseo)).resolves.toEqual({
    action: "continue",
    prompt: "Continue.",
  });
  expect(calls).toEqual(["first", "second:0"]);
});

test("agent.handoff.before allows rewriting handoff fields and rejects mutating identity/routing fields", async () => {
  const input = {
    agentId: "agent-1",
    workspaceId: "wks-1",
    cwd: "/work/a",
    title: "Session",
    background: false,
    labels: { env: "dev" },
    metadata: { custom: true },
    fromProvider: "codex",
    toProvider: "codex",
    fromModel: "gpt-5.4",
    toModel: "gpt-5.4",
    reason: "session_rollover" as const,
    phase: "first_turn" as const,
    segmentStartSeq: 42,
    handoffText: "<chat-history-summary>raw</chat-history-summary>",
    handoffTitle: "Chat history",
    summary: {
      includedItems: 10,
      truncated: false,
      charCount: 400,
      budgetChars: 100_000,
    },
  };

  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.handoff.before", async ({ request }) => ({
    ...request,
    handoffText: "<observational-memory>curated</observational-memory>",
    handoffTitle: "Observational memory",
    summary: {
      ...request.summary,
      includedItems: 1,
      charCount: 52,
    },
  }));
  const rewritten = await hooks.invoke("op-1", "agent.handoff.before", input, paseo);
  expect(rewritten).toMatchObject({
    handoffText: "<observational-memory>curated</observational-memory>",
    handoffTitle: "Observational memory",
    summary: {
      includedItems: 1,
      charCount: 52,
    },
  });

  const mutating = new PluginHookHandlers(() => {});
  mutating.addHook("agent.handoff.before", async ({ request }) => ({
    ...request,
    fromProvider: "claude",
  }));
  await expect(mutating.invoke("op-2", "agent.handoff.before", input, paseo)).rejects.toThrow(
    "agent.handoff.before hooks can only change handoffText, handoffTitle, and summary",
  );

  await expect(
    validateBeforeResult("agent.handoff.before", input, {
      ...input,
      reason: "provider_switch",
    }),
  ).rejects.toThrow(
    "agent.handoff.before hooks can only change handoffText, handoffTitle, and summary",
  );
});

test("describeHookWorkspace exposes untrusted based on untrustedSource", () => {
  const base = {
    workspaceId: "wks_1",
    projectId: "prj_1",
    cwd: "/work/a",
    kind: "worktree" as const,
    displayName: "pr-42",
    title: null,
    metadata: {},
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
    archivedAt: null,
  };
  expect(describeHookWorkspace(base)).toMatchObject({ id: "wks_1", untrusted: false });
  expect(
    describeHookWorkspace({
      ...base,
      untrustedSource: {
        kind: "change_request",
        forge: "github",
        number: 42,
        headRepository: "fork-owner/repo",
      },
    }),
  ).toMatchObject({ id: "wks_1", untrusted: true });
});
