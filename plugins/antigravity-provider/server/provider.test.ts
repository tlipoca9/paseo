import type { ChildProcess } from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAntigravityProvider, isAntigravityModelNotFoundTurn } from "./provider.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    executable,
    launch: {
      command: process.execPath,
      args: [executable, "acp"],
      env: { CAPTURE: path.join(directory, "requests.ndjson") },
    },
  };
}

it("uses clean agy acp command without --disable-telemetry and on_demand catalog refresh", () => {
  const provider = createAntigravityProvider();
  expect(provider.command).toEqual(["agy", "acp"]);
  expect(provider.catalogRefresh).toBe("on_demand");
});

it("rejects agy versions older than 1.5.1 without spawning agy acp", async () => {
  const { launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("acp")) process.exit(1);
    if (process.argv.includes("--version")) console.log("1.5.0");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toEqual({
    available: false,
    diagnostic: [
      "Antigravity CLI 1.5.0 is older than 1.5.1. Update Antigravity CLI to 1.5.1 or later (earlier versions restrict model access for ACP clients).",
      "SSH session: no",
      "Sign-in: can differ from agy over SSH",
    ].join("\n"),
  });
  const invocations = (await readFile(launch.env.CAPTURE, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(invocations).toHaveLength(1);
  expect(invocations[0]).toContain("--version");
  expect(invocations[0]).not.toContain("acp");
});

it("memoizes agy --version by binary stat across repeated status() checks", async () => {
  const { executable, launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.18");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  const beforeModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(beforeModify).toHaveLength(1);

  // Modifying the binary invalidates the stat-keyed memoization.
  await writeFile(
    executable,
    `
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.0");
  `,
  );
  expect(await provider.status!({ launch })).toMatchObject({
    available: false,
    diagnostic: expect.stringContaining("1.5.0 is older than 1.5.1"),
  });
  const afterModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(afterModify).toHaveLength(2);
});

const versionedCliAgent = `
  if (process.argv.includes("--version")) {
    console.log("1.5.18");
    process.exit(0);
  }
  process.exit(1);
`;

describe("diagnostic", () => {
  it("says agy runs outside an SSH session when the daemon has no SSH variables", async () => {
    const { launch } = await launchAgent(versionedCliAgent);
    expect(await createAntigravityProvider().status!({ launch })).toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });
  });

  it.each(["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])(
    "says agy runs in an SSH session when the daemon has %s",
    async (variable) => {
      const { launch } = await launchAgent(versionedCliAgent);
      const env = { ...launch.env, [variable]: "set" };
      expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
        available: true,
        diagnostic: `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`,
      });
    },
  );

  it("says whether agy runs in an SSH session when --version fails", async () => {
    const { launch } = await launchAgent(`process.exit(1);`);
    const env = { ...launch.env, SSH_CONNECTION: "set" };
    expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
      available: false,
      diagnostic: [
        "Antigravity CLI did not report its version. Install Antigravity 1.5.1 or later.",
        "SSH session: yes (SSH_CONNECTION)",
        "Sign-in: can differ from agy outside SSH",
      ].join("\n"),
    });
  });
});

it("publishes Antigravity skills separately from built-in commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      }
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update",
          availableCommands: ["goal", "compact", "schedule", "browser", "plan", "grill-me",
            "teamwork", "learn", "boost", "agy-customizations", "antigravity-guide", "diagnose"]
            .map(name => ({ name, description: name })),
        } } });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: [],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find(
          (event) => event.type === "session.commands" || event.type === "request.failed",
        ),
      )
      .toMatchObject({ type: "session.commands" });
    await expect
      .poll(() => events.find((event) => event.type === "session.commands")?.commands)
      .toEqual([
        ...[
          "goal",
          "compact",
          "schedule",
          "browser",
          "plan",
          "grill-me",
          "teamwork",
          "learn",
          "boost",
        ].map((name) => ({ name, description: name, kind: "command" })),
        ...["agy-customizations", "antigravity-guide", "diagnose"].map((name) => ({
          name,
          description: name,
          kind: "skill",
        })),
      ]);
  } finally {
    await connection.close();
  }
});

it.each([true, false])(
  "loads a saved stream-JSON session with ACP system prompt support %s",
  async (supportsSystemPrompt) => {
    const { directory, launch } = await launchAgent(`
      if (process.argv.includes("--version")) {
        console.log("1.5.18");
        process.exit(0);
      }
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }, { value: "gemini-4-neon-high", name: "Gemini 4 Neon High" }] },
        { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
          options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits",
          options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }] },
      ];
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        appendFileSync(process.env.CAPTURE, line + "\\n");
        const { id, method, params } = JSON.parse(line);
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1, agentCapabilities: {
              loadSession: true,
              _meta: { antigravity: { systemPrompt: { append: ${supportsSystemPrompt} } } },
            } } });
            break;
          case "session/load":
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", title: "File notes.txt",
              status: "completed", kind: "edit", rawInput: { Path: "/repo/notes.txt", Content: "hello" },
            } } });
            send({ id, result: { configOptions } });
            break;
          case "session/set_config_option":
            configOptions.find(option => option.id === params.configId).currentValue = params.value;
            send({ id, result: { configOptions } });
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
    const connection = await provider.connect({
      launch,
      clientInfo: { name: "paseo", title: "Paseo", version: "0.17.5" },
      versions: [1],
      capabilities: ["session.configure", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "restore",
        sessionId: "test",
        history: "replay",
        persistence: { version: 1, data: { conversationId: "saved-conversation" } },
        config: {
          cwd: directory,
          model: "gemini-3.8-flash-high",
          mode: "full-access",
          systemPrompt: "A test system instruction",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          persistence: { version: 1, data: { sessionId: "saved-conversation" } },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "Saved reply" }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({
            mode: "full-access",
            modes: expect.arrayContaining([
              expect.objectContaining({ id: "full-access", isUnattended: true }),
            ]),
            model: "gemini-3.8-flash",
            thinkingOption: "high",
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "tool_call",
            detail: { type: "write", filePath: "/repo/notes.txt", content: "hello" },
          }),
        }),
      );
      await connection.send({
        type: "session.configure",
        requestId: "native-model",
        sessionId: "test",
        changes: { model: "gemini-4-neon-high" },
      });
      await expect
        .poll(() =>
          events.find(
            (event) =>
              event.type === "session.config" && event.config.model === "gemini-4-neon-high",
          ),
        )
        .toBeDefined();
      const requests = (await readFile(launch.env.CAPTURE, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const initialize = requests.find((request) => request.method === "initialize");
      expect(initialize.params.clientInfo).toEqual({
        name: "paseo",
        title: "Paseo",
        version: "0.17.5",
      });
      const load = requests.find((request) => request.method === "session/load");
      expect(load.params.sessionId).toBe("saved-conversation");
      expect(load.params._meta).toBeUndefined();
    } finally {
      await connection.close();
    }
  },
);

it.each([true, false])(
  "sends ACP systemPrompt on session/new when supported (%s) and omits it on native session/load",
  async (supportsSystemPrompt) => {
    const { directory, launch } = await launchAgent(`
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const modes = {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }],
      };
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        appendFileSync(process.env.CAPTURE, line + "\\n");
        const { id, method } = JSON.parse(line);
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1, agentCapabilities: {
              loadSession: true,
              _meta: { antigravity: { systemPrompt: { append: ${supportsSystemPrompt} } } },
            } } });
            break;
          case "session/new":
            send({ id, result: { sessionId: "fresh-conversation", modes } });
            send({
              method: "session/update",
              params: {
                sessionId: "fresh-conversation",
                update: { sessionUpdate: "available_commands_update", availableCommands: [] },
              },
            });
            break;
          case "session/load":
            send({ id, result: { modes } });
            send({
              method: "session/update",
              params: {
                sessionId: "fresh-conversation",
                update: { sessionUpdate: "available_commands_update", availableCommands: [] },
              },
            });
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const provider = createAntigravityProvider();
    const createConnection = async () =>
      provider.connect({
        launch,
        clientInfo: { name: "paseo", title: "Paseo", version: "0.19.1" },
        versions: [1],
        capabilities: ["session.persistence"],
      });

    const first = await createConnection();
    const firstEvents: ProviderEvent[] = [];
    first.onEvent((event) => firstEvents.push(event));
    try {
      await first.send({
        type: "session.open",
        requestId: "create",
        sessionId: "test-new",
        history: "skip",
        config: {
          cwd: directory,
          systemPrompt: "A test system instruction",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            firstEvents.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
    } finally {
      await first.close();
    }

    const second = await createConnection();
    const secondEvents: ProviderEvent[] = [];
    second.onEvent((event) => secondEvents.push(event));
    try {
      await second.send({
        type: "session.open",
        requestId: "resume",
        sessionId: "test-resume",
        history: "skip",
        persistence: { version: 1, data: { sessionId: "fresh-conversation" } },
        config: {
          cwd: directory,
          systemPrompt: "A test system instruction",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            secondEvents.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
    } finally {
      await second.close();
    }

    const requests = (await readFile(launch.env.CAPTURE, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const created = requests.find((request) => request.method === "session/new");
    expect(created.params._meta).toEqual(
      supportsSystemPrompt
        ? { antigravity: { systemPrompt: { append: "A test system instruction" } } }
        : undefined,
    );
    const loaded = requests.find((request) => request.method === "session/load");
    expect(loaded.params.sessionId).toBe("fresh-conversation");
    expect(loaded.params._meta).toBeUndefined();
  },
);

const completedToolCalls = [
  {
    toolCallId: "shell",
    name: "run_command",
    kind: "execute",
    rawInput: {
      CommandLine: "printf test; exit 7",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Run exit code test",
    },
    rawOutput: { output: "Command exited with code 7.\n\nCommand output:\ntest", exit_code: 7 },
  },
  {
    toolCallId: "read",
    name: "read_file",
    kind: "read",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", StartLine: 2, EndLine: 2 },
  },
  {
    toolCallId: "write",
    name: "write_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Content: "alpha\nbeta\ngamma\n", Overwrite: true },
    rawOutput: {},
    content: [{ type: "diff", path: "/repo/probe.txt", newText: "alpha\nbeta\ngamma\n" }],
  },
  {
    toolCallId: "edit",
    name: "edit_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Target: "beta", Replacement: "delta" },
    rawOutput: {},
    content: [
      {
        type: "diff",
        path: "/repo/probe.txt",
        oldText: "alpha\nbeta\ngamma\n",
        newText: "alpha\ndelta\ngamma\n",
      },
    ],
  },
  {
    toolCallId: "web",
    name: "search_web",
    kind: "search",
    rawInput: { query: "IANA example domains" },
  },
  {
    toolCallId: "paseo",
    name: "mcp_paseo_send_agent_prompt",
    kind: "other",
    rawInput: { agentId: "agent-1", prompt: "Hello", toolSummary: "Send message" },
  },
  {
    toolCallId: "mcp",
    name: "mcp_local_tools_echo_message",
    kind: "other",
    rawInput: { message: "hello", toolSummary: "Echo message hello" },
  },
  {
    toolCallId: "ambiguous",
    name: "mcp_paseo_get_agent_status",
    kind: "other",
    rawInput: { agentId: "agent-1", toolSummary: "Get agent status" },
  },
  {
    toolCallId: "lazy-present",
    name: "call_mcp_tool",
    title: "MCP Tool present_artifact",
    kind: "execute",
    rawInput: {
      ServerName: "paseo",
      ToolName: "present_artifact",
      Arguments: { kind: "markdown", title: "Latency report", content: "# Summary" },
    },
    rawOutput: 'Presented markdown "Latency report" (/tmp/report.md) to the user.',
  },
  {
    toolCallId: "lazy-no-args",
    name: "call_mcp_tool",
    title: "MCP Tool getCurrentUser",
    kind: "execute",
    rawInput: {
      ServerName: "iWiki",
      ToolName: "getCurrentUser",
    },
    content: [{ type: "content", content: { type: "text", text: '{"user":"alice"}' } }],
  },
  {
    toolCallId: "lazy-title-only",
    name: "call_mcp_tool",
    title: "MCP Tool om_recall",
    kind: "execute",
  },
];

it.each(["live", "replay"] as const)(
  "maps Antigravity tool calls in %s timelines",
  async (source) => {
    const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const tools = ${JSON.stringify(completedToolCalls)};
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId ?? "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/load":
        case "session/prompt":
          for (const { rawOutput, content, ...tool } of tools) {
            const completed = { status: "completed", rawOutput, content };
            if (method === "session/load") {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, ...completed });
            } else {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, status: "in_progress" });
              update({ sessionUpdate: "tool_call_update", toolCallId: tool.toolCallId, ...completed });
            }
          }
          send({ id, result: method === "session/load" ? { modes } : { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: source === "replay" ? "replay" : "skip",
        persistence:
          source === "replay" ? { version: 1, data: { sessionId: "agy-session" } } : undefined,
        config: {
          cwd: directory,
          env: {},
          mcpServers: {
            paseo_get: { type: "stdio", command: "other-server" },
            local_tools: { type: "stdio", command: "echo-mcp" },
          },
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 4_000 },
        )
        .toMatchObject({ type: "session.ready" });
      if (source === "live") {
        await connection.send({
          type: "session.prompt",
          sessionId: "test",
          prompt: {
            clientMessageId: "exercise-tools",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Exercise tools" }] },
          },
        });
      }
      const calls = () =>
        events.flatMap((event) =>
          event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
        );
      await expect
        .poll(() => calls().filter((call) => call.status === "completed").length)
        .toBe(completedToolCalls.length);
      const completed = Object.fromEntries(calls().map((call) => [call.id, call]));
      expect(completed.shell.detail).toEqual({
        type: "shell",
        command: "printf test; exit 7",
        output: "Command exited with code 7.\n\nCommand output:\ntest",
        exitCode: 7,
      });
      expect(completed.read.detail).toEqual({
        type: "read",
        filePath: "/repo/probe.txt",
        offset: 2,
        limit: 1,
      });
      expect(completed.write.detail).toEqual({
        type: "write",
        filePath: "/repo/probe.txt",
        content: "alpha\nbeta\ngamma\n",
      });
      expect(completed.edit.detail).toEqual({
        type: "edit",
        filePath: "/repo/probe.txt",
        oldString: "alpha\nbeta\ngamma\n",
        newString: "alpha\ndelta\ngamma\n",
      });
      expect(completed.web.detail).toEqual({
        type: "search",
        toolName: "web_search",
        query: "IANA example domains",
      });
      expect(completed.paseo).toMatchObject({
        name: "paseo.send_agent_prompt",
        detail: { type: "unknown", input: { agentId: "agent-1", prompt: "Hello" }, output: null },
      });
      expect(completed.paseo.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.mcp).toMatchObject({
        name: "local_tools.echo_message",
        detail: { type: "unknown", input: { message: "hello" }, output: null },
      });
      expect(completed.mcp.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.ambiguous).toMatchObject({
        name: "mcp_paseo_get_agent_status",
        detail: { type: "unknown", input: { agentId: "agent-1" }, output: null },
      });
      expect(completed["lazy-present"]).toMatchObject({
        name: "paseo.present_artifact",
        detail: {
          type: "unknown",
          input: { kind: "markdown", title: "Latency report", content: "# Summary" },
          output: 'Presented markdown "Latency report" (/tmp/report.md) to the user.',
        },
      });
      expect(completed["lazy-no-args"]).toMatchObject({
        name: "iWiki.getCurrentUser",
        detail: {
          type: "unknown",
          input: {},
          output: '{"user":"alice"}',
        },
      });
      expect(completed["lazy-title-only"]).toMatchObject({
        name: "om_recall",
        detail: {
          type: "unknown",
          input: null,
          output: null,
        },
      });
      if (source === "live") {
        expect(calls()).toContainEqual(
          expect.objectContaining({
            id: "shell",
            status: "running",
            detail: { type: "shell", command: "printf test; exit 7" },
          }),
        );
      }
    } finally {
      await connection.close();
    }
  },
);

// agy 1.5.14 lists `thought_level` only for the selected model and omits it for Orchestrator.
it("offers each model its own thinking options and opens Orchestrator with its default", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const levels = (...values) => values.map((value) => ({ value, name: value }));
    const thinking = {
      "gemini-4-neon": { currentValue: "high", options: levels("low", "medium", "high", "xhigh") },
      "gemini-4-carbon": { currentValue: "high", options: levels("low", "medium", "high") },
      "claude-opus-5-5": { currentValue: "medium", options: levels("low", "medium", "high") },
    };
    let model = "gemini-4-neon";
    const configOptions = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ] },
      ...(thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : []),
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
    ];
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        model = "gemini-4-neon";
        send({ id, result: { sessionId: "native", configOptions: configOptions() } });
      }
      if (method === "session/set_config_option") {
        if (params.configId === "thought_level" && !thinking[model]) {
          send({ id, error: { code: -32602, message: "unknown config option" } });
          return;
        }
        if (params.configId === "model") model = params.value;
        else if (params.configId === "thought_level") thinking[model].currentValue = params.value;
        send({ id, result: { configOptions: configOptions() } });
      }
      if (method === "session/close") send({ id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("Expected a catalog");
    expect(catalog.catalog.defaultMode).toBe("full-access");
    const thinkingByModel = Object.fromEntries(
      catalog.catalog.models.map((model) => [
        model.id,
        {
          options: model.thinkingOptions?.map((option) => option.id),
          default: model.defaultThinkingOptionId,
        },
      ]),
    );
    expect(thinkingByModel).toEqual({
      "gemini-4-neon": { options: ["low", "medium", "high", "xhigh"], default: "high" },
      "gemini-4-carbon": { options: ["low", "medium", "high"], default: "high" },
      "gemini-pro-orchestrator-neon": { options: [], default: undefined },
      "claude-opus-5-5": { options: ["low", "medium", "high"], default: "medium" },
    });

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "orchestrator",
      history: "skip",
      config: {
        cwd: directory,
        model: "gemini-pro-orchestrator-neon",
        mode: "full-access",
        thinkingOption: thinkingByModel["gemini-pro-orchestrator-neon"]!.default,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              (event.type === "session.ready" && event.sessionId === "orchestrator") ||
              (event.type === "request.failed" && event.requestId === "open"),
          ),
        { timeout: 3_000 },
      )
      .toMatchObject({ type: "session.ready" });
  } finally {
    await connection.close();
  }
});

describe("installation", () => {
  const signal = new AbortController().signal;

  it("reports the version agy prints and links its install docs", async () => {
    // A real `agy acp --version` starts the ACP server, so the fake refuses it.
    const { launch } = await launchAgent(`
      const args = process.argv.slice(2);
      if (args.includes("acp")) process.exit(1);
      if (args[0] === "--version") console.log("Antigravity CLI 1.6.2");
    `);
    const installation = createAntigravityProvider().installation!;
    expect(installation.installUrl).toBe("https://antigravity.google/docs/getting-started?tab=cli");
    expect(installation.update).toBeUndefined();
    await expect(
      installation.inspect!({ launch: { ...launch, resolved: true }, signal }),
    ).resolves.toEqual({
      status: "installed",
      version: "1.6.2",
    });
  });

  it("is not installed when the executable does not resolve", async () => {
    const launch = { command: "agy", args: ["acp"], env: {}, resolved: false };
    await expect(
      createAntigravityProvider().installation!.inspect!({ launch, signal }),
    ).resolves.toEqual({ status: "not_installed" });
  });
});

it("completes the turn when a recurring schedule stays in progress after end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          const args = { CronExpression: "*/15 * * * *", Prompt: "ping" };
          update({ sessionUpdate: "usage_update", used: 12725, size: 1048576 });
          update({
            sessionUpdate: "tool_call", toolCallId: "cron", name: "schedule",
            args, status: "in_progress", kind: "other", title: "Run schedule", rawInput: args,
          });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "schedule-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Schedule a recurring ping" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "tool_call", id: "cron", status: "running" }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test",
        turnId: "acp:schedule-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("keeps a turn open for backgrounded run_command calls but not IsDaemon commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command",
              title: "Dev server", status: "in_progress", rawInput: { CommandLine: "npm run dev", IsDaemon: true },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "bg-1", name: "run_command",
              title: "Background build", status: "in_progress", rawInput: { CommandLine: "sleep 1" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            setTimeout(() => {
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed",
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished." },
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "usage_update", used: 50, size: 1000,
              } } });
            }, 80);
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agy-test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: IsDaemon: true completes immediately on end_turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "daemon-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:daemon-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();

    // Turn 2: non-daemon background command keeps turn open until completion + reply + usage_update.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "bg-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "tool_call" &&
              event.item.id === "bg-1" &&
              event.item.status === "running",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:bg-turn" &&
          event.state === "completed",
      ),
    ).toBe(false);
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:bg-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({ type: "assistant_message", text: "Build finished." }),
      }),
    );
  } finally {
    await connection.close();
  }
});

it("runs a wrapped session as [...wrap, agy, acp] with the session env", async () => {
  const { directory, launch: fixture } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      }
    });
  `);
  // Records what it was started with, then runs the rest: the provider's own launch.
  const launcher = path.join(directory, "launcher.cjs");
  const record = path.join(directory, "launch.json");
  await writeFile(
    launcher,
    `const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [log, command, ...args] = process.argv.slice(2);
writeFileSync(log, JSON.stringify({ argv: process.argv.slice(2), hook: process.env.HOOK_ENV ?? null }));
const child = spawn(command, args, { stdio: "inherit" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 1));
`,
  );
  const provider = createAntigravityProvider();
  expect(provider.launchWrap).toBe(true);
  // The daemon resolves the registration's executable and passes its arguments as declared;
  // Node running the fake agent stands in for the resolved `agy`.
  const [executable, ...declaredArgs] = provider.command!;
  expect(executable).toBe("agy");
  const agentScript = fixture.args[0]!;
  const launch = { ...fixture, args: [agentScript, ...declaredArgs] };
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "session.launch_wrap"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: {
        cwd: directory,
        env: { HOOK_ENV: "final" },
        mcpServers: {},
        settings: {},
        persist: false,
        wrap: [process.execPath, launcher, record],
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.ready" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "session.ready" });
    const launched = JSON.parse(await readFile(record, "utf8"));
    expect(launched).toEqual({
      argv: [record, process.execPath, agentScript, "acp"],
      hook: "final",
    });
  } finally {
    await connection.close();
  }
});

it("advertises form elicitation and bridges Antigravity ask_question into a question card even in default Full access mode", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let clientCapabilities = null;
    let promptId = null;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        clientCapabilities = message.params.clientCapabilities;
        send({ id: message.id, result: { protocolVersion: 1 } });
        return;
      }
      if (message.method === "session/new") {
        send({
          id: message.id,
          result: {
            sessionId: "agy-q",
            modes: {
              currentModeId: "default",
              availableModes: [{ id: "default", name: "Default" }],
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: { sessionUpdate: "available_commands_update", availableCommands: [] },
          },
        });
        return;
      }
      if (message.method === "session/prompt") {
        promptId = message.id;
        if (!clientCapabilities?.elicitation?.form) {
          send({
            method: "session/update",
            params: {
              sessionId: "agy-q",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "- [1] Red\\n- [2] Blue" },
              },
            },
          });
          send({ id: message.id, result: { stopReason: "end_turn" } });
          return;
        }
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "ask-1",
              name: "ask_question",
              title: "Run ask_question",
              kind: "other",
              status: "in_progress",
              rawInput: {
                questions: [
                  { question: "Pick a color:", options: ["Red", "Blue"], is_multi_select: false },
                ],
              },
            },
          },
        });
        send({
          id: "elicit-1",
          method: "elicitation/create",
          params: {
            sessionId: "agy-q",
            toolCallId: "ask-1",
            mode: "form",
            message: "The agent has a question.",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Pick a color:",
                  oneOf: [
                    { const: "1", title: "Red" },
                    { const: "2", title: "Blue" },
                  ],
                },
                q1_other: {
                  type: "string",
                  title: "Other",
                  description: "Optional free-form answer to: Pick a color:",
                },
              },
            },
          },
        });
        return;
      }
      if (message.id === "elicit-1") {
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "ask-1",
              status: "completed",
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Answer: " + JSON.stringify(message.result) },
            },
          },
        });
        send({ id: promptId, result: { stopReason: "end_turn" } });
        return;
      }
      if (message.method === "session/close") send({ id: message.id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "permission", "session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "ask-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ask me a color" }] },
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.permission"))
      .toMatchObject({
        type: "session.permission",
        request: {
          name: "ask_question",
          kind: "question",
          input: {
            questions: [
              expect.objectContaining({
                header: "Question",
                question: "Pick a color:",
                options: [{ label: "Red" }, { label: "Blue" }],
                allowOther: true,
                allowEmpty: false,
                placeholder: "Optional free-form answer to: Pick a color:",
              }),
            ],
          },
        },
      });
    const permission = events.find((event) => event.type === "session.permission");
    if (permission?.type !== "session.permission") throw new Error("Expected permission");
    await connection.send({
      type: "session.permission",
      sessionId: "test",
      permissionId: permission.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Question: "Blue" } } },
    });
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "session.permission_resolved" &&
            event.permissionId === permission.request.id,
        ),
      )
      .toBeDefined();
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "assistant_message" &&
            event.item.text.includes('"q1":"2"'),
        ),
      )
      .toBeDefined();
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state === "completed"),
      )
      .toBeDefined();
  } finally {
    await connection.close();
  }
});

describe("antigravity stale model catalog retirement", () => {
  it("matches standalone/trailing warning lines and failed turns, while ignoring quoted prose", () => {
    expect(
      isAntigravityModelNotFoundTurn({
        state: "completed",
        lastAssistantText:
          "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n",
      }),
    ).toBe(true);
    expect(
      isAntigravityModelNotFoundTurn({
        state: "completed",
        lastAssistantText:
          "Investigated step 1.\n\n⚠ generating and executing failed: unknown model key MODEL_PLACEHOLDER_M999: model not found",
      }),
    ).toBe(true);
    expect(
      isAntigravityModelNotFoundTurn({
        state: "failed",
        lastAssistantText: null,
        error: {
          message:
            "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
        },
      }),
    ).toBe(true);
    expect(
      isAntigravityModelNotFoundTurn({
        state: "completed",
        lastAssistantText:
          "The log printed `⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found` earlier.",
      }),
    ).toBe(false);
    expect(
      isAntigravityModelNotFoundTurn({
        state: "completed",
        lastAssistantText: [
          "Snippet:",
          "```",
          "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
          "```",
        ].join("\n"),
      }),
    ).toBe(false);
  });

  it("silently retires the poisoned agy acp process after a model-not-found turn", async () => {
    const { directory, launch } = await launchAgent(`
      const { appendFileSync } = require("node:fs");
      const readline = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      process.on("SIGTERM", () => {
        appendFileSync(process.env.CAPTURE, JSON.stringify({ event: "sigterm" }) + "\\n");
        process.exit(0);
      });
      readline.createInterface({ input: process.stdin }).on("line", (line) => {
        if (!line.trim()) return;
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({
            id: message.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          });
          return;
        }
        if (message.method === "session/new") {
          send({
            id: message.id,
            result: {
              sessionId: "agy-poisoned-1",
              modes: {
                currentModeId: "default",
                availableModes: [{ id: "default", name: "Default" }],
              },
              configOptions: [],
            },
          });
          send({
            method: "session/update",
            params: {
              sessionId: "agy-poisoned-1",
              update: { sessionUpdate: "available_commands_update", availableCommands: [] },
            },
          });
          return;
        }
        if (message.method === "session/prompt") {
          const text = message.params?.prompt?.[0]?.text ?? "";
          const reply = text.includes("poison")
            ? "\\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\\n"
            : "Healthy response.";
          send({
            method: "session/update",
            params: {
              sessionId: "agy-poisoned-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: reply },
              },
            },
          });
          send({ id: message.id, result: { stopReason: "end_turn" } });
          return;
        }
        if (message.method === "session/close") send({ id: message.id, result: {} });
      });
    `);

    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const findEvent = (type: ProviderEvent["type"]) => events.find((event) => event.type === type);
    const findCompletedTurn = (turnId: string) =>
      events.find(
        (event) =>
          event.type === "session.turn" && event.turnId === turnId && event.state === "completed",
      );
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      await expect.poll(() => findEvent("session.ready")).toBeDefined();
      // Healthy turn keeps the session open.
      await connection.send({
        type: "session.prompt",
        sessionId: "test",
        prompt: {
          clientMessageId: "healthy-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Hello" }] },
        },
      });
      await expect.poll(() => findCompletedTurn("acp:healthy-turn")).toBeDefined();
      expect(findEvent("session.closed")).toBeUndefined();

      // Poisoned model-not-found turn settles as failed then emits silent session.closed.
      await connection.send({
        type: "session.prompt",
        sessionId: "test",
        prompt: {
          clientMessageId: "poisoned-turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "trigger poison" }] },
        },
      });
      await expect
        .poll(() => findEvent("session.closed"))
        .toEqual({ type: "session.closed", sessionId: "test" });

      const turnIndex = events.findIndex(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:poisoned-turn" &&
          event.state === "failed",
      );
      const closedIndex = events.findIndex((event) => event.type === "session.closed");
      expect(turnIndex).toBeGreaterThan(-1);
      expect(closedIndex).toBeGreaterThan(turnIndex);
      expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
    } finally {
      await connection.close();
    }
  });
});

it("marks a turn failed when agy streams a silent agent executor error and resolves with end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "native", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          send({ method: "session/update", params: { sessionId: "native", update: {
            sessionUpdate: "available_commands_update", availableCommands: [],
          } } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else if (turn === 2) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Checking files." },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ agent executor error: generating and executing: Error 404, Message: model not exist, Status: NOT_FOUND, Details: []\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else if (turn === 3) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "I investigated:\\n⚠ agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE\\nRoot cause is fixed.",
              },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "agy-exec-err",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: standalone executor error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run step" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-1" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-1",
        state: "failed",
        error: {
          message:
            "agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE",
        },
      });

    // Turn 2: prose chunk followed by executor error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "stream crash" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-2" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-2",
        state: "failed",
        error: {
          message:
            "agent executor error: generating and executing: Error 404, Message: model not exist, Status: NOT_FOUND, Details: []",
        },
      });

    // Turn 3: executor construction error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-3",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "missing model" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-3" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-3",
        state: "failed",
        error: {
          message:
            "failed to construct executor: plan model not specified; you must specify a valid model",
        },
      });

    // Turn 4: multi-line explanation quoting the error -> completed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-prose-3",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "explain error" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-prose-3" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-prose-3",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it.each([
  {
    scenario: "an error frame without its leading newline",
    chunks: ["⚠ agent executor error: execution failed"],
    stopReason: "end_turn",
    expected: { state: "failed", error: { message: "agent executor error: execution failed" } },
  },
  {
    scenario: "a trailing error frame split across chunks",
    chunks: ["Checking files.", "\n⚠ agent executor ", "error: execution failed\n"],
    stopReason: "end_turn",
    expected: { state: "failed", error: { message: "agent executor error: execution failed" } },
  },
  {
    scenario: "a quoted error that starts its own chunk mid-line",
    chunks: ["The log said ", "⚠ agent executor error: example only"],
    stopReason: "end_turn",
    expected: { state: "completed" },
  },
  {
    scenario: "a reply after the error frame",
    chunks: ["\n⚠ agent executor error: execution failed\n", "Recovered."],
    stopReason: "end_turn",
    expected: { state: "completed" },
  },
  {
    scenario: "a cancelled prompt",
    chunks: ["\n⚠ agent executor error: execution failed\n"],
    stopReason: "cancelled",
    expected: { state: "canceled" },
  },
])("settles a prompt with $scenario", async ({ chunks, stopReason, expected }) => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      } else if (method === "session/prompt") {
        for (const text of ${JSON.stringify(chunks)}) {
          send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        }
        send({ id, result: { stopReason: ${JSON.stringify(stopReason)} } });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "frame",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
    await connection.send({
      type: "session.prompt",
      sessionId: "frame",
      prompt: {
        clientMessageId: "prompt",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "go" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject(expected);
  } finally {
    await connection.close();
  }
});

const childCallId = "277a0473-70f4-44e7-8ba7-2c24228b71df:call_8302772568382536906";

// Replays agy 1.5.21: a subagent's approval-gated run_command is relayed onto the parent session
// while the parent streams Markdown, splitting a link and a code span.
const relayingAgent = `
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-parent", update } });
    const child = ${JSON.stringify(childCallId)};
    let promptId = null;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        send({ id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === "session/new") {
        send({ id: message.id, result: { sessionId: "agy-parent", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      } else if (message.method === "session/prompt") {
        promptId = message.id;
        update({ sessionUpdate: "tool_call", toolCallId: "call_14389259621460517779", name: "invoke_subagent",
          title: "Invoke subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "check host" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compare against [local.txt](file:///tmp/agy-probe-1" } });
        update({ sessionUpdate: "tool_call", toolCallId: child, name: "run_command", title: "Run cat /etc/hostname",
          kind: "execute", status: "pending", rawInput: { CommandLine: "cat /etc/hostname" } });
        send({ id: "permission-1", method: "session/request_permission", params: {
          sessionId: "agy-parent",
          toolCall: { toolCallId: child },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        } });
      } else if (message.id === "permission-1") {
        update({ sessionUpdate: "tool_call_update", toolCallId: child, status: "in_progress" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "1541/local.txt) after \`SIG" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: child, status: "completed",
          rawOutput: { output: "host\\n", exit_code: 0 } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "INT\`." } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "call_14389259621460517779", status: "completed" });
        send({ id: promptId, result: { stopReason: "end_turn" } });
      } else if (message.method === "session/set_mode" || message.method === "session/close") {
        send({ id: message.id, result: {} });
      }
    });
  `;

it.each([
  { mode: "full-access", asks: false },
  { mode: "default", asks: true },
])(
  "keeps relayed subagent tool calls off the parent timeline in $mode mode",
  async ({ mode, asks }) => {
    const { directory, launch } = await launchAgent(relayingAgent);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "parent",
        history: "skip",
        config: { cwd: directory, mode, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
      await connection.send({
        type: "session.prompt",
        sessionId: "parent",
        prompt: {
          clientMessageId: "turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Delegate and explain" }] },
        },
      });
      if (asks) {
        await expect
          .poll(() => events.find((event) => event.type === "session.permission"))
          .toMatchObject({
            request: { detail: { type: "shell", command: "cat /etc/hostname" } },
          });
        const permission = events.find((event) => event.type === "session.permission");
        if (permission?.type !== "session.permission") throw new Error("Expected permission");
        await connection.send({
          type: "session.permission",
          sessionId: "parent",
          permissionId: permission.request.id,
          response: { behavior: "allow" },
        });
      }
      await expect
        .poll(() =>
          events.find((event) => event.type === "session.turn" && event.state !== "started"),
        )
        .toMatchObject({ state: "completed" });

      expect(events.some((event) => event.type === "session.permission")).toBe(asks);
      const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
      const messages = new Map<string, string>();
      for (const item of items)
        if (item.type === "assistant_message") messages.set(item.id, item.text);
      expect([...messages.values()]).toEqual([
        "Compare against [local.txt](file:///tmp/agy-probe-11541/local.txt) after `SIGINT`.",
      ]);
      expect(
        new Set(items.flatMap((item) => (item.type === "tool_call" ? [item.callId] : []))),
      ).toEqual(new Set(["call_14389259621460517779"]));
    } finally {
      await connection.close();
    }
  },
);

it("steers an active Antigravity turn in flight without session/cancel while a schedule or tool is running", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-steer", update } });
    let pendingPromptId = null;
    let cancelCount = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        send({ id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === "session/new") {
        send({
          id: message.id,
          result: {
            sessionId: "agy-steer",
            modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          },
        });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      } else if (message.method === "session/cancel") {
        cancelCount += 1;
      } else if (message.method === "session/prompt") {
        const text = message.params?.prompt?.[0]?.text ?? "";
        if (pendingPromptId === null) {
          pendingPromptId = message.id;
          update({
            sessionUpdate: "tool_call",
            toolCallId: "sched-1",
            name: "schedule",
            title: "Run schedule",
            kind: "other",
            status: "in_progress",
            rawInput: { DurationSeconds: 60, Prompt: "poll" },
          });
        } else {
          // agy 1.5+ supersedes the prior in-flight prompt immediately with end_turn.
          const supersededId = pendingPromptId;
          pendingPromptId = message.id;
          send({ id: supersededId, result: { stopReason: "end_turn" } });
          setTimeout(() => {
            update({ sessionUpdate: "tool_call_update", toolCallId: "sched-1", status: "completed" });
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Received steer: " + text + " (cancels=" + cancelCount + ")" },
            });
            send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
            pendingPromptId = null;
          }, 30);
        }
      } else if (message.method === "session/close") {
        send({ id: message.id, result: {} });
      }
    });
  `);

  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer"],
  });
  expect(connection.capabilities).toContain("prompt.steer");
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();

    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "main-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "wait on timer" }] },
      },
    });
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "tool_call" &&
            event.item.id === "sched-1",
        ),
      )
      .toBeDefined();

    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "subagent-notify",
        delivery: "steer",
        clearPendingPermissions: false,
        input: { type: "message", content: [{ type: "text", text: "Subagent finished" }] },
      },
    });
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "session.prompt_result" && event.clientMessageId === "subagent-notify",
        ),
      )
      .toEqual({
        type: "session.prompt_result",
        sessionId: "test",
        clientMessageId: "subagent-notify",
        result: { type: "steer", turnId: "acp:main-turn" },
      });

    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === "acp:main-turn" &&
            event.state === "completed",
        ),
      )
      .toBeDefined();

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({
          type: "assistant_message",
          text: "Received steer: Subagent finished (cancels=0)",
        }),
      }),
    );
  } finally {
    await connection.close();
  }
});

it.skipIf(process.platform === "win32")(
  "waits 2_500ms after SIGTERM before escalating to SIGKILL on session close",
  async () => {
    const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      let inSession = false;
      process.on("SIGTERM", () => { if (!inSession) process.exit(0); });
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const message = JSON.parse(line);
        if (message.method === "initialize") {
          send({ id: message.id, result: { protocolVersion: 1 } });
        } else if (message.method === "session/new") {
          inSession = true;
          send({
            id: message.id,
            result: {
              sessionId: "agy-close-grace",
              modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
            },
          });
          send({
            method: "session/update",
            params: {
              sessionId: "agy-close-grace",
              update: { sessionUpdate: "available_commands_update", availableCommands: [] },
            },
          });
        } else if (message.method === "session/close") {
          send({ id: message.id, result: {} });
        }
      });
    `);

    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    let resolveCloseCompleted!: () => void;
    const closeCompleted = new Promise<void>((resolve) => {
      resolveCloseCompleted = resolve;
    });
    connection.onEvent((event) => {
      events.push(event);
      if (event.type === "request.completed" && event.requestId === "close-1") {
        resolveCloseCompleted();
      }
    });

    const spawned: ChildProcess[] = [];
    const onSpawn = (message: unknown) =>
      spawned.push((message as { process: ChildProcess }).process);
    let child: ChildProcess | undefined;
    try {
      diagnosticsChannel.subscribe("child_process", onSpawn);
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: "skip",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
      diagnosticsChannel.unsubscribe("child_process", onSpawn);
      expect(spawned).toHaveLength(1);
      child = spawned[0]!;

      const signals: Array<NodeJS.Signals | number | undefined> = [];
      let resolveSigterm!: () => void;
      const sigtermSent = new Promise<void>((resolve) => {
        resolveSigterm = resolve;
      });
      const originalKill = child.kill.bind(child);
      vi.spyOn(child, "kill").mockImplementation((signal?: NodeJS.Signals | number) => {
        signals.push(signal);
        if (signal === "SIGTERM") resolveSigterm();
        return originalKill(signal);
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await connection.send({
        type: "session.close",
        requestId: "close-1",
        sessionId: "test",
      });

      await sigtermSent;
      await vi.advanceTimersByTimeAsync(2_499);
      expect(signals).toEqual(["SIGTERM"]);
      expect(events.some((event) => event.type === "session.closed")).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      await closeCompleted;
      expect(events).toContainEqual(
        expect.objectContaining({ type: "session.closed", sessionId: "test" }),
      );
    } finally {
      vi.useRealTimers();
      diagnosticsChannel.unsubscribe("child_process", onSpawn);
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await connection.close();
    }
  },
);
