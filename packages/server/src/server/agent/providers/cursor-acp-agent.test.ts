import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { ACPAgentSession } from "./acp-agent.js";
import type { SpawnedACPProcess, SessionStateResponse } from "./acp-agent.js";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import {
  CURSOR_FAST_FEATURE_OPTION,
  CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS,
  CursorACPAgentClient,
} from "./cursor-acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

function captureWarnings(): {
  logger: ReturnType<typeof createTestLogger>;
  messages: () => string[];
} {
  const logged: string[] = [];
  const logger = createTestLogger();
  const child = {
    trace: vi.fn(),
    warn: (_context: unknown, message: string) => logged.push(message),
  };
  vi.spyOn(logger, "child").mockReturnValue(
    child as unknown as ReturnType<typeof createTestLogger>,
  );
  return { logger, messages: () => logged };
}

function fastConfigOption(currentValue: "false" | "true"): SessionConfigOption {
  return {
    id: "fast",
    name: "Fast",
    type: "select",
    currentValue,
    options: [
      { value: "false", name: "Off" },
      { value: "true", name: "Fast" },
    ],
  };
}

describe("CursorACPAgentClient model discovery", () => {
  class TestCursorACPAgentClient extends CursorACPAgentClient {
    constructor(response: SessionStateResponse) {
      super({
        logger: createTestLogger(),
        command: ["cursor-agent", "acp"],
      });
      this.response = response;
    }

    private readonly response: SessionStateResponse;

    protected override async spawnProcess(): Promise<SpawnedACPProcess> {
      return {
        child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
        connection: {
          newSession: vi.fn().mockResolvedValue(this.response),
          extMethod: async () => ({
            models: (this.response.models?.availableModels ?? []).map((model) => ({
              value: model.modelId,
              name: model.name,
              configOptions: [],
            })),
          }),
        },
        initialize: { agentCapabilities: {} },
      } as SpawnedACPProcess;
    }

    protected override async closeProbe(): Promise<void> {}
  }

  test("returns only ACP model ids because Cursor CLI ids cannot select ACP models", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: {
        currentModelId: "gpt-5.4[context=272k,reasoning=medium,fast=false]",
        availableModels: [
          {
            modelId: "gpt-5.4[context=272k,reasoning=medium,fast=false]",
            name: "gpt-5.4",
            description: null,
          },
        ],
      },
      configOptions: [],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false }),
    ).resolves.toEqual({
      models: [
        {
          provider: "acp",
          id: "gpt-5.4[context=272k,reasoning=medium,fast=false]",
          label: "gpt-5.4",
          description: undefined,
          isDefault: true,
          thinkingOptions: undefined,
          defaultThinkingOptionId: undefined,
        },
      ],
      modes: [],
    });
  });

  test("does not fall back to cursor-agent models when ACP reports zero models", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: null,
      configOptions: [],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false }),
    ).resolves.toEqual({
      models: [],
      modes: [],
    });
  });

  test("keeps modern Cursor models as plain ACP ids", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: {
        currentModelId: "composer-2.5",
        availableModels: [
          {
            modelId: "composer-2.5",
            name: "Composer 2.5",
            description: null,
          },
        ],
      },
      configOptions: [fastConfigOption("false")],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false }),
    ).resolves.toEqual({
      models: [
        {
          provider: "acp",
          id: "composer-2.5",
          label: "Composer 2.5",
          description: undefined,
          isDefault: true,
          thinkingOptions: undefined,
          defaultThinkingOptionId: undefined,
        },
      ],
      modes: [],
    });
  });

  test("exposes Cursor fast mode through provider controls", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: null,
      configOptions: [fastConfigOption("false")],
    });

    await expect(
      client.listControls({
        provider: "acp",
        cwd: "/tmp/cursor",
      }),
    ).resolves.toEqual({
      controls: [
        {
          type: "toggle",
          key: "auto_accept",
          label: "Auto Accept",
          description: "Automatically approves ACP permission prompts.",
          tooltip: "Auto accept permission prompts",
          icon: "shield-check",
        },
        {
          type: "select",
          key: CURSOR_FAST_FEATURE_OPTION.id,
          label: "Fast",
          description: "Cursor fast mode",
          tooltip: "Select Cursor fast mode",
          icon: "zap",
          choices: [
            { value: "false", label: "Off" },
            { value: "true", label: "Fast" },
          ],
        },
      ],
      options: { fast: "false" },
    });
  });
});

describe("CursorACPAgentClient session start", () => {
  // Kimi K3 exposes reasoning but no fast option.
  const KIMI_K3_CONFIG_OPTIONS: SessionConfigOption[] = [
    {
      id: "reasoning",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: "max",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ];

  function createCursorSession(
    config: Partial<AgentSessionConfig>,
    session: {
      currentModelId: string;
      availableModels?: Array<{ modelId: string; name: string; description: string | null }>;
      configOptions: SessionConfigOption[];
      unstableSetSessionModel?: ReturnType<typeof vi.fn>;
      setSessionConfigOption?: (request: {
        sessionId: string;
        configId: string;
        value: string;
      }) => Promise<{ configOptions: SessionConfigOption[] }>;
    } = { currentModelId: "kimi-k3", configOptions: KIMI_K3_CONFIG_OPTIONS },
    logger = createTestLogger(),
  ): ACPAgentSession {
    class StubbedCursorSession extends ACPAgentSession {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: {
            newSession: vi.fn().mockResolvedValue({
              sessionId: "session-1",
              models: {
                currentModelId: session.currentModelId,
                availableModels: session.availableModels ?? [
                  { modelId: "composer-2.5", name: "Composer 2.5", description: null },
                  { modelId: "kimi-k3", name: "Kimi K3", description: null },
                ],
              },
              configOptions: session.configOptions,
            }),
            // cursor-agent switches the model without returning refreshed config options.
            unstable_setSessionModel:
              session.unstableSetSessionModel ?? vi.fn().mockResolvedValue(undefined),
            setSessionConfigOption:
              session.setSessionConfigOption ??
              vi.fn().mockResolvedValue({ configOptions: session.configOptions }),
          },
          initialize: { agentCapabilities: {} },
        } as SpawnedACPProcess;
      }
    }

    return new StubbedCursorSession(
      { provider: "acp", cwd: "/tmp/cursor", ...config },
      {
        provider: "acp",
        logger,
        defaultCommand: ["cursor-agent", "acp"],
        defaultModes: [],
        capabilities: { supportsStreaming: true, supportsSessionPersistence: true },
        configFeatureOptions: [CURSOR_FAST_FEATURE_OPTION],
      },
    );
  }

  test("starts on a model without a fast variant while Fast is still stored", async () => {
    // The composer stored Fast while a fast-capable model was selected, and it is
    // still stored after the draft moved to a model that has no fast variant.
    const warn = captureWarnings();
    const session = createCursorSession(
      { model: "kimi-k3", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      { currentModelId: "kimi-k3", configOptions: KIMI_K3_CONFIG_OPTIONS },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(session.id).toBe("session-1");
    expect(warn.messages()).toContain(
      "acp cannot apply ACP feature 'fast' to the current model; using the provider default",
    );
  });

  test("starts when the CLI rejects a stored feature the switched-to model dropped", async () => {
    // The CLI keeps the pre-switch config options for the session, so Fast is
    // still listed after the model moves to one that has no fast variant.
    const warn = captureWarnings();
    const session = createCursorSession(
      { model: "kimi-k3", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false"), ...KIMI_K3_CONFIG_OPTIONS],
        setSessionConfigOption: vi.fn().mockRejectedValue(
          Object.assign(new Error("Invalid params"), {
            code: -32602,
            data: { message: "Unknown model config option: fast" },
          }),
        ),
      },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(session.id).toBe("session-1");
    expect(warn.messages()).toContain(
      "acp cannot apply ACP feature 'fast' to the current model; using the provider default",
    );
  });

  test("still fails session start when a stored feature write fails for another reason", async () => {
    const session = createCursorSession(
      { model: "kimi-k3", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false"), ...KIMI_K3_CONFIG_OPTIONS],
        setSessionConfigOption: vi.fn().mockRejectedValue(new Error("write EPIPE")),
      },
    );

    await expect(session.initializeNewSession()).rejects.toThrow("write EPIPE");
  });

  test("reports the failure when the user turns Fast on for a model without it", async () => {
    const session = createCursorSession({ model: "kimi-k3" });
    await session.initializeNewSession();

    await expect(session.applyOptions({ [CURSOR_FAST_FEATURE_OPTION.id]: "true" })).rejects.toThrow(
      "acp does not expose ACP feature 'fast'",
    );
  });

  test("removing auto_accept returns the session to asking for permission", async () => {
    const session = createCursorSession({ model: "composer-2.5" });
    await session.initializeNewSession();
    const request = {
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Run command", kind: "execute", status: "pending" },
      options: [{ optionId: "allow-always", name: "Always allow", kind: "allow_always" }],
    } as const;

    await session.applyOptions({ auto_accept: true });
    await expect(session.requestPermission({ ...request })).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-always" },
    });
    await expect(session.applyOptions({ auto_accept: null })).resolves.toEqual({});

    void session.requestPermission({ ...request });
    await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
  });

  test("a rejected patch leaves auto_accept as it was", async () => {
    const session = createCursorSession({ model: "kimi-k3" });
    await session.initializeNewSession();

    await expect(
      session.applyOptions({ auto_accept: true, [CURSOR_FAST_FEATURE_OPTION.id]: "true" }),
    ).rejects.toThrow("acp does not expose ACP feature 'fast'");

    void session.requestPermission({
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Run command", kind: "execute", status: "pending" },
      options: [{ optionId: "allow-always", name: "Always allow", kind: "allow_always" }],
    });
    await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
  });

  test("applies only the selects the patch sets", async () => {
    const setSessionConfigOption = vi.fn(async (request: { value: string }) => ({
      configOptions: [fastConfigOption(request.value === "true" ? "true" : "false")],
    }));
    const session = createCursorSession(
      { model: "composer-2.5" },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false")],
        setSessionConfigOption,
      },
    );
    await session.initializeNewSession();

    await session.applyOptions({ [CURSOR_FAST_FEATURE_OPTION.id]: "true" });
    await session.applyOptions({});

    expect(setSessionConfigOption.mock.calls.map(([request]) => request.value)).toEqual(["true"]);
  });

  test("still fails session start when the provider rejects a write it should accept", async () => {
    // No model switch, so the session's options came straight from session/new and the
    // provider disagreeing about a feature it just advertised is a real failure.
    const session = createCursorSession(
      { model: "composer-2.5", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false")],
        setSessionConfigOption: vi.fn().mockRejectedValue(
          Object.assign(new Error("Invalid params"), {
            code: -32602,
            data: { message: "sessionId is required" },
          }),
        ),
      },
    );

    await expect(session.initializeNewSession()).rejects.toThrow("Invalid params");
  });

  function parameterizedCursorModels() {
    const availableModels = [
      { modelId: "gpt-5.4-mini", name: "GPT-5.4 Mini", description: null },
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon", description: null },
      { modelId: "composer-2.5", name: "Composer 2.5", description: null },
    ];
    const modelOption = (currentValue: string): SessionConfigOption => ({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: availableModels.map((model) => ({ value: model.modelId, name: model.name })),
    });
    const reasoningOption = (currentValue: string): SessionConfigOption => ({
      id: "reasoning",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
      ],
    });
    const reasoningEffortOption = (currentValue: string): SessionConfigOption => ({
      id: "reasoning_effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
      ],
    });
    return { availableModels, modelOption, reasoningOption, reasoningEffortOption };
  }

  test("switches models via session/set_config_option so thought_level uses the new model's configId", async () => {
    // Cursor's gpt-5.4-mini uses configId `reasoning`, whereas gemini-4-neon uses `reasoning_effort`.
    // Switching via setSessionConfigOption refreshes configOptions before setThinkingOption runs.
    const { availableModels, modelOption, reasoningOption, reasoningEffortOption } =
      parameterizedCursorModels();
    let activeModel = "gpt-5.4-mini";
    let neonEffort = "high";
    const unstableSetSessionModel = vi.fn().mockResolvedValue(undefined);
    const setSessionConfigOption = vi.fn(
      async (request: { sessionId: string; configId: string; value: string }) => {
        if (request.configId === "model") {
          activeModel = request.value;
          if (activeModel === "gemini-4-neon") {
            return {
              configOptions: [modelOption("gemini-4-neon"), reasoningEffortOption(neonEffort)],
            };
          }
          if (activeModel === "composer-2.5") {
            return { configOptions: [modelOption("composer-2.5"), fastConfigOption("false")] };
          }
          return { configOptions: [modelOption("gpt-5.4-mini"), reasoningOption("medium")] };
        }
        if (activeModel === "gemini-4-neon" && request.configId === "reasoning_effort") {
          neonEffort = request.value;
          return {
            configOptions: [modelOption("gemini-4-neon"), reasoningEffortOption(neonEffort)],
          };
        }
        throw Object.assign(new Error("Invalid params"), {
          code: -32602,
          data: { message: `Unknown model config option: ${request.configId}` },
        });
      },
    );

    const session = createCursorSession(
      { model: "gemini-4-neon", thinkingOptionId: "xhigh" },
      {
        currentModelId: "gpt-5.4-mini",
        availableModels,
        configOptions: [modelOption("gpt-5.4-mini"), reasoningOption("medium")],
        unstableSetSessionModel,
        setSessionConfigOption,
      },
    );

    await session.initializeNewSession();

    expect(unstableSetSessionModel).not.toHaveBeenCalled();
    expect(setSessionConfigOption).toHaveBeenNthCalledWith(1, {
      sessionId: "session-1",
      configId: "model",
      value: "gemini-4-neon",
    });
    expect(setSessionConfigOption).toHaveBeenNthCalledWith(2, {
      sessionId: "session-1",
      configId: "reasoning_effort",
      value: "xhigh",
    });
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });
  });

  test("re-applies configured thinking level when the switched-to model defaults to another value", async () => {
    // Startup model defaults to `medium`, target model defaults to `xhigh`, and user asked for `medium`.
    const { availableModels, modelOption, reasoningOption, reasoningEffortOption } =
      parameterizedCursorModels();
    const setSessionConfigOption = vi.fn(
      async (request: { sessionId: string; configId: string; value: string }) => {
        if (request.configId === "model") {
          return { configOptions: [modelOption("gemini-4-neon"), reasoningEffortOption("xhigh")] };
        }
        return {
          configOptions: [modelOption("gemini-4-neon"), reasoningEffortOption(request.value)],
        };
      },
    );

    const session = createCursorSession(
      { model: "gemini-4-neon", thinkingOptionId: "medium" },
      {
        currentModelId: "gpt-5.4-mini",
        availableModels,
        configOptions: [modelOption("gpt-5.4-mini"), reasoningOption("medium")],
        setSessionConfigOption,
      },
    );

    await session.initializeNewSession();

    expect(setSessionConfigOption).toHaveBeenNthCalledWith(1, {
      sessionId: "session-1",
      configId: "model",
      value: "gemini-4-neon",
    });
    expect(setSessionConfigOption).toHaveBeenNthCalledWith(2, {
      sessionId: "session-1",
      configId: "reasoning_effort",
      value: "medium",
    });
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "gemini-4-neon",
      thinkingOptionId: "medium",
    });
  });

  test("starts cleanly when switching to a model that drops thought_level while a thinking option is configured", async () => {
    const { availableModels, modelOption, reasoningOption } = parameterizedCursorModels();
    const warn = captureWarnings();
    const setSessionConfigOption = vi.fn(async () => ({
      configOptions: [modelOption("composer-2.5"), fastConfigOption("false")],
    }));

    const session = createCursorSession(
      { model: "composer-2.5", thinkingOptionId: "medium" },
      {
        currentModelId: "gpt-5.4-mini",
        availableModels,
        configOptions: [modelOption("gpt-5.4-mini"), reasoningOption("medium")],
        setSessionConfigOption,
      },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(setSessionConfigOption).toHaveBeenCalledTimes(1);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "composer-2.5",
      thinkingOptionId: null,
    });
    expect(warn.messages()).toContain(
      "acp cannot apply ACP thinking option 'medium' to the current model; keeping the provider default",
    );
  });

  test("uses refreshed thought_level configId on live setThinkingOption after live setModel", async () => {
    const { availableModels, modelOption, reasoningOption, reasoningEffortOption } =
      parameterizedCursorModels();
    const setSessionConfigOption = vi.fn(
      async (request: { sessionId: string; configId: string; value: string }) => {
        if (request.configId === "model" && request.value === "gemini-4-neon") {
          return { configOptions: [modelOption("gemini-4-neon"), reasoningEffortOption("high")] };
        }
        if (request.configId === "reasoning_effort") {
          return {
            configOptions: [modelOption("gemini-4-neon"), reasoningEffortOption(request.value)],
          };
        }
        throw Object.assign(new Error("Invalid params"), {
          code: -32602,
          data: { message: `Unknown model config option: ${request.configId}` },
        });
      },
    );

    const session = createCursorSession(
      { model: "gpt-5.4-mini" },
      {
        currentModelId: "gpt-5.4-mini",
        availableModels,
        configOptions: [modelOption("gpt-5.4-mini"), reasoningOption("medium")],
        setSessionConfigOption,
      },
    );
    await session.initializeNewSession();

    await session.setModel("gemini-4-neon");
    await session.setThinkingOption("xhigh");

    expect(setSessionConfigOption).toHaveBeenNthCalledWith(1, {
      sessionId: "session-1",
      configId: "model",
      value: "gemini-4-neon",
    });
    expect(setSessionConfigOption).toHaveBeenNthCalledWith(2, {
      sessionId: "session-1",
      configId: "reasoning_effort",
      value: "xhigh",
    });
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });
  });

  test("starts cleanly when an unstable_setSessionModel-only switch leaves a stale thought_level option", async () => {
    const warn = captureWarnings();
    const session = createCursorSession(
      { model: "kimi-k3", thinkingOptionId: "high" },
      {
        currentModelId: "composer-2.5",
        configOptions: KIMI_K3_CONFIG_OPTIONS,
        setSessionConfigOption: vi.fn().mockRejectedValue(
          Object.assign(new Error("Invalid params"), {
            code: -32602,
            data: { message: "Unknown model config option: reasoning" },
          }),
        ),
      },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(session.id).toBe("session-1");
    expect(warn.messages()).toContain(
      "acp cannot apply ACP thinking option 'high' to the current model; keeping the provider default",
    );
  });
});

describe("CursorACPAgentClient usage session", () => {
  test("matches usage sources as cursor, with the agent's provider and launch env", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new CursorACPAgentClient({
        logger: createTestLogger(),
        command,
        env: { XDG_CONFIG_HOME: "/profile/config" },
      });
      const session = await client.createSession(
        { provider: "acp", cwd },
        { agentId: "agent-1", env: { HOME: "/agent/home" } },
      );
      const usage = session.usageSession?.();
      expect(usage).toMatchObject({
        provider: "cursor",
        env: { XDG_CONFIG_HOME: "/profile/config", HOME: "/agent/home" },
      });
      expect(session.usageSession?.()?.sessionKey).toBe(usage?.sessionKey);
      await session.close();
      expect(session.usageSession?.()).toBeNull();
    });
  });

  test("leaves other ACP agents without a usage session", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new GenericACPAgentClient({ logger: createTestLogger(), command });
      const session = await client.createSession({ provider: "acp", cwd });
      try {
        expect(session.usageSession?.()).toBeNull();
      } finally {
        await session.close();
      }
    });
  });

  test("caps Cursor ACP initial commands wait timeout at 2 seconds instead of 10 seconds", () => {
    expect(CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS).toBeLessThanOrEqual(2_000);
  });
});

async function withFakeACPAgent(
  run: (command: [string, ...string[]], cwd: string) => Promise<void>,
): Promise<void> {
  const testDir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-usage-"));
  try {
    const scriptPath = path.join(testDir, "fake-acp-agent.cjs");
    await writeFile(scriptPath, fakeACPAgentScript, "utf8");
    await run([process.execPath, scriptPath], testDir);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

const fakeACPAgentScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    write({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? 1, agentCapabilities: {} } });
  } else if (message.method === "session/new") {
    write({ id: message.id, result: { sessionId: "session-1" } });
  } else if (message.id !== undefined) {
    write({ id: message.id, result: {} });
  }
});
`;
