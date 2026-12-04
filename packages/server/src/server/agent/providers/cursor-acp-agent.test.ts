import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { ACPAgentSession } from "./acp-agent.js";
import type { SpawnedACPProcess, SessionStateResponse } from "./acp-agent.js";
import type { AgentSessionConfig, AgentStreamEvent } from "../agent-sdk-types.js";
import {
  CURSOR_FAST_FEATURE_OPTION,
  CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS,
  CursorACPAgentClient,
} from "./cursor-acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import { isMissingProviderSessionError } from "../missing-provider-session-error.js";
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

  test("offers effort levels and routes both effort and saved toggle values to Cursor", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new CursorACPAgentClient({
        logger: createTestLogger(),
        providerId: "cursor",
        command: [...command, "dual-select"],
      });
      const catalog = await client.fetchCatalog({ scope: "workspace", cwd, force: true });
      expect(catalog.models[0]).toMatchObject({
        thinkingOptions: [{ id: "low" }, { id: "high" }],
        defaultThinkingOptionId: "low",
      });
      const session = await client.createSession({
        provider: "acp",
        cwd,
        thinkingOptionId: "high",
      });
      try {
        expect((await session.getRuntimeInfo()).thinkingOptionId).toBe("high");
        await session.setThinkingOption!("false");
        expect((await session.getRuntimeInfo()).thinkingOptionId).toBe("false");
      } finally {
        await session.close();
      }
    });
  });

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

function isThreadStartedEvent(event: AgentStreamEvent): boolean {
  return event.type === "thread_started";
}

function recordEvents(session: {
  subscribe: (listener: (event: AgentStreamEvent) => void) => () => void;
}): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => {
    events.push(event);
  });
  return events;
}

describe("CursorACPAgentClient deferred persistence and missing-session classification", () => {
  test("defers Cursor persistence until the first turn completes and persists immediately on resume", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new CursorACPAgentClient({ logger: createTestLogger(), command });
      const session = await client.createSession({
        provider: "acp",
        cwd,
        systemPrompt: "Cursor rules",
      });
      const events = recordEvents(session);

      try {
        // Brand-new Cursor session has not written store.db yet.
        expect(session.id).toBe("session-1");
        expect(session.describePersistence()).toBeNull();
        expect((await session.getRuntimeInfo()).sessionId).toBeNull();
        expect(events.filter(isThreadStartedEvent)).toHaveLength(0);

        // A failed first turn must not mark the session as persisted.
        await expect(session.run("fail-first-turn")).rejects.toThrow("backend unavailable");
        expect(session.describePersistence()).toBeNull();
        expect((await session.getRuntimeInfo()).sessionId).toBeNull();

        // Once a turn resolves cleanly, persistence and thread_started are reported.
        await session.run("first real turn");
        expect(events.filter(isThreadStartedEvent)).toEqual([
          expect.objectContaining({ type: "thread_started", sessionId: "session-1" }),
        ]);
        expect(session.describePersistence()).toMatchObject({
          provider: "acp",
          sessionId: "session-1",
          nativeHandle: "session-1",
          metadata: expect.objectContaining({
            paseoInstructionReceipt: expect.objectContaining({ sessionId: "session-1" }),
          }),
        });
        expect((await session.getRuntimeInfo()).sessionId).toBe("session-1");
      } finally {
        await session.close();
      }

      // Resuming an already-persisted Cursor session reports persistence immediately.
      const resumed = await client.resumeSession(
        { provider: "acp", sessionId: "session-1", metadata: { cwd } },
        { cwd },
      );
      try {
        expect(resumed.describePersistence()).toMatchObject({
          provider: "acp",
          sessionId: "session-1",
        });
        expect((await resumed.getRuntimeInfo()).sessionId).toBe("session-1");
      } finally {
        await resumed.close();
      }
    }, cursorPersistenceFakeACPAgentScript);
  });

  test("classifies Cursor session/load not-found errors as MissingProviderSessionError", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new CursorACPAgentClient({ logger: createTestLogger(), command });

      let missingError: unknown;
      try {
        await client.resumeSession(
          { provider: "acp", sessionId: "missing-sess", metadata: { cwd } },
          { cwd },
        );
      } catch (error) {
        missingError = error;
      }
      expect(isMissingProviderSessionError(missingError, "missing-sess")).toBe(true);
      expect(missingError).toBeInstanceOf(Error);
      expect((missingError as Error).message).toBe(
        'Invalid params: Session "missing-sess" not found',
      );

      let otherError: unknown;
      try {
        await client.resumeSession(
          { provider: "acp", sessionId: "other-invalid-params", metadata: { cwd } },
          { cwd },
        );
      } catch (error) {
        otherError = error;
      }
      expect(isMissingProviderSessionError(otherError)).toBe(false);
      expect((otherError as Error).message).toContain("Unknown model config option");
    }, cursorPersistenceFakeACPAgentScript);
  });

  test("advertises subagents capability, translates live & nested subagents, replays history, and cleans up on crash", async () => {
    await withFakeACPAgent(verifyCursorSubagentsScenario, cursorSubagentsFakeACPAgentScript);
  });
});

async function waitForPermissionRequestId(
  session: Awaited<ReturnType<CursorACPAgentClient["createSession"]>>,
): Promise<string> {
  return await new Promise<string>((resolve) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "permission_requested") {
        unsubscribe();
        resolve(event.request.id);
      }
    });
  });
}

async function verifyCursorSubagentsScenario(
  command: [string, ...string[]],
  cwd: string,
): Promise<void> {
  const client = new CursorACPAgentClient({ logger: createTestLogger(), command });

  // 1. Verify live subagents + nested subagent + child permission + canStopRuntime veto.
  const session = await client.createSession({ provider: "acp", cwd });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));

  try {
    expect(await session.canStopRuntime?.()).toBe(true);

    const permissionPromise = waitForPermissionRequestId(session);
    const turnPromise = session.run("run-subagents");

    // Wait for the child's permission request; while it's pending the subagent is running.
    const permissionId = await permissionPromise;
    expect(await session.canStopRuntime?.()).toBe(false);

    // Verify the negotiated capability was confirmed by the fake Cursor agent in subagent metadata.
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "upsert",
          id: "sub-1",
          status: "running",
          title: "explore",
          description: "Inspect codebase",
          subtitle: "explore · claude-4.6-sonnet",
          toolCallId: "parent-task-1",
          parentSubagentId: null,
        }),
      }),
    );

    // Child permission request should resolve the child's tool snapshot.
    const permEvent = events.find((event) => event.type === "permission_requested");
    expect(permEvent?.type === "permission_requested" && permEvent.request.title).toContain(
      "Web fetch",
    );

    await session.respondToPermission(permissionId, { behavior: "allow" });
    await turnPromise;

    // Parent timeline must NOT contain child tool calls or child assistant messages.
    const parentTimeline = events
      .filter((event) => event.type === "timeline")
      .map((event) => event.item);
    expect(
      parentTimeline.some(
        (item) => item.type === "assistant_message" && item.text.includes("Child output"),
      ),
    ).toBe(false);
    expect(
      parentTimeline.some(
        (item) => item.type === "assistant_message" && item.text.includes("Parent summary"),
      ),
    ).toBe(true);

    // Child timeline and nested grandchild lifecycle must be routed to provider_subagent events.
    const subagentEvents = events
      .filter((event) => event.type === "provider_subagent")
      .map((event) => event.event);
    expect(subagentEvents).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        id: "sub-1",
        item: expect.objectContaining({ type: "reasoning", text: "Checking files" }),
      }),
    );
    expect(subagentEvents).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        id: "sub-1",
        item: expect.objectContaining({ type: "assistant_message", text: "Child output" }),
      }),
    );
    const nestedSpawn = subagentEvents.find(
      (event) =>
        event.type === "upsert" && event.id === "sub-nested-1" && event.status === "running",
    );
    expect(nestedSpawn).toEqual({
      type: "upsert",
      id: "sub-nested-1",
      parentSubagentId: "sub-1",
      title: "shell",
      status: "running",
    });
    const nestedModelOnlySpawn = subagentEvents.find(
      (event) =>
        event.type === "upsert" && event.id === "sub-nested-2" && event.status === "running",
    );
    expect(nestedModelOnlySpawn).toEqual({
      type: "upsert",
      id: "sub-nested-2",
      parentSubagentId: "sub-1",
      title: "shell",
      subtitle: "gpt-5.4",
      status: "running",
    });
    expect(subagentEvents).toContainEqual(
      expect.objectContaining({
        type: "upsert",
        id: "sub-nested-1",
        status: "canceled",
      }),
    );
    expect(subagentEvents).toContainEqual(
      expect.objectContaining({
        type: "upsert",
        id: "sub-nested-2",
        status: "completed",
      }),
    );
    expect(subagentEvents).toContainEqual(
      expect.objectContaining({
        type: "upsert",
        id: "sub-1",
        status: "completed",
      }),
    );
    expect(await session.canStopRuntime?.()).toBe(true);
  } finally {
    await session.close();
  }

  // 2. Verify historical subagent replay during session/load surfaces via streamHistory().
  const resumed = await client.resumeSession(
    { provider: "acp", sessionId: "session-with-history", metadata: { cwd } },
    { cwd },
  );
  try {
    const replayed: AgentStreamEvent[] = [];
    for await (const event of resumed.streamHistory()) {
      replayed.push(event);
    }
    expect(replayed).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "upsert",
          id: "hist-sub-1",
          title: "shell",
          description: "Run tests",
          status: "running",
        }),
      }),
    );
    expect(replayed).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "upsert",
          id: "hist-sub-1",
          status: "completed",
        }),
      }),
    );
    expect(await resumed.canStopRuntime?.()).toBe(true);
  } finally {
    await resumed.close();
  }

  // 3. Verify unexpected process exit cancels running subagents and their running tool calls.
  const crashSession = await client.createSession({ provider: "acp", cwd });
  const crashEvents: AgentStreamEvent[] = [];
  crashSession.subscribe((event) => crashEvents.push(event));
  try {
    await expect(crashSession.run("crash-with-subagent")).rejects.toThrow();
    expect(crashEvents).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "timeline",
          id: "crash-sub-1",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "crash-tool-1",
            status: "canceled",
          }),
        }),
      }),
    );
    expect(crashEvents).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "upsert",
          id: "crash-sub-1",
          status: "canceled",
        }),
      }),
    );
    expect(await crashSession.canStopRuntime?.()).toBe(true);
  } finally {
    await crashSession.close();
  }
}

async function withFakeACPAgent(
  run: (command: [string, ...string[]], cwd: string) => Promise<void>,
  script: string = fakeACPAgentScript,
): Promise<void> {
  const testDir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-usage-"));
  try {
    const scriptPath = path.join(testDir, "fake-acp-agent.cjs");
    await writeFile(scriptPath, script, "utf8");
    await run([process.execPath, scriptPath], testDir);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

const cursorPersistenceFakeACPAgentScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    write({
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: true },
      },
    });
  } else if (message.method === "session/new") {
    write({ id: message.id, result: { sessionId: "session-1" } });
  } else if (message.method === "session/load") {
    const sid = message.params?.sessionId;
    if (sid === "missing-sess") {
      write({
        id: message.id,
        error: { code: -32602, message: "Invalid params", data: { message: 'Session "missing-sess" not found' } },
      });
    } else if (sid === "other-invalid-params") {
      write({
        id: message.id,
        error: { code: -32602, message: "Invalid params", data: { message: "Unknown model config option: reasoning" } },
      });
    } else {
      write({ id: message.id, result: {} });
    }
  } else if (message.method === "session/prompt") {
    const text = (message.params?.prompt || []).map((block) => block.text || "").join("\\n");
    if (text.includes("fail-first-turn")) {
      write({
        id: message.id,
        error: { code: -32000, message: "backend unavailable" },
      });
    } else {
      write({
        method: "session/update",
        params: {
          sessionId: message.params?.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        },
      });
      write({ id: message.id, result: { stopReason: "end_turn" } });
    }
  } else if (message.id !== undefined) {
    write({ id: message.id, result: {} });
  }
});
`;

const cursorSubagentsFakeACPAgentScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let subagentsNegotiated = false;
let pendingPromptId = null;
function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    const meta = message.params?.clientCapabilities?._meta;
    subagentsNegotiated = Boolean(meta && meta.subagents === true && meta.parameterizedModelPicker === true);
    write({
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: subagentsNegotiated ? { subagents: {} } : {},
        },
      },
    });
  } else if (message.method === "session/new") {
    write({ id: message.id, result: { sessionId: "session-sub" } });
  } else if (message.method === "session/load") {
    const sid = message.params?.sessionId;
    write({
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hi" } },
      },
    });
    if (subagentsNegotiated) {
      write({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "subagent_spawned",
            subagentSessionId: "hist-sub-1",
            name: "shell",
            task: "Run tests",
            capabilities: {},
            _meta: { cursor: { toolCallId: "replay-0-0", agentId: "hist-sub-1" } },
          },
        },
      });
      write({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "subagent_state_update",
            subagentSessionId: "hist-sub-1",
            state: "completed",
            _meta: { cursor: { toolCallId: "replay-0-0", agentId: "hist-sub-1" } },
          },
        },
      });
    }
    write({ id: message.id, result: {} });
  } else if (message.method === "session/prompt") {
    const sid = message.params?.sessionId;
    const text = (message.params?.prompt || []).map((block) => block.text || "").join("\\n");
    if (!subagentsNegotiated) {
      write({ id: message.id, error: { code: -32000, message: "subagents capability not negotiated" } });
      return;
    }
    if (text.includes("crash-with-subagent")) {
      write({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "subagent_spawned",
            subagentSessionId: "crash-sub-1",
            name: "explore",
            task: "Crash test",
            capabilities: {},
          },
        },
      });
      write({
        method: "session/update",
        params: {
          sessionId: "crash-sub-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "crash-tool-1",
            title: "Run long command",
            kind: "execute",
            status: "in_progress",
          },
        },
      });
      setTimeout(() => process.exit(1), 20);
      return;
    }
    pendingPromptId = message.id;
    write({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "subagent_spawned",
          subagentSessionId: "sub-1",
          name: "explore",
          task: "Inspect codebase",
          capabilities: {},
          _meta: {
            cursor: {
              toolCallId: "parent-task-1",
              agentId: "sub-1",
              model: "claude-4.6-sonnet",
            },
          },
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking files" } },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "child-fetch-1",
          title: "Web fetch https://example.com",
          kind: "fetch",
          status: "pending",
        },
      },
    });
    write({
      id: 9001,
      method: "session/request_permission",
      params: {
        sessionId: "sub-1",
        toolCall: {
          toolCallId: "child-fetch-1",
          title: "Web fetch https://example.com",
          kind: "fetch",
          status: "pending",
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
  } else if (message.id === 9001 && !message.method) {
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "child-fetch-1",
          status: "completed",
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: {
          sessionUpdate: "subagent_spawned",
          subagentSessionId: "sub-nested-1",
          name: "shell",
          task: "",
          capabilities: {},
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: {
          sessionUpdate: "subagent_state_update",
          subagentSessionId: "sub-nested-1",
          state: "disconnected",
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: {
          sessionUpdate: "subagent_spawned",
          subagentSessionId: "sub-nested-2",
          name: "shell",
          task: "",
          capabilities: {},
          _meta: { cursor: { model: "gpt-5.4" } },
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: {
          sessionUpdate: "subagent_state_update",
          subagentSessionId: "sub-nested-2",
          state: "completed",
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "sub-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Child output" } },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "session-sub",
        update: {
          sessionUpdate: "subagent_state_update",
          subagentSessionId: "sub-1",
          state: "completed",
          _meta: { cursor: { toolCallId: "parent-task-1", agentId: "sub-1" } },
        },
      },
    });
    write({
      method: "session/update",
      params: {
        sessionId: "session-sub",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent summary" } },
      },
    });
    write({ id: pendingPromptId, result: { stopReason: "end_turn" } });
    pendingPromptId = null;
  } else if (message.id !== undefined) {
    write({ id: message.id, result: {} });
  }
});
`;

const fakeACPAgentScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const dualSelect = process.argv[2] === "dual-select";
const configOptions = [
  { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "true",
    options: [{value: "false", name: "Off"}, {value: "true", name: "On"}] },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
    options: [{value: "low", name: "Low"}, {value: "high", name: "High"}] },
];
function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    write({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? 1, agentCapabilities: {} } });
  } else if (message.method === "session/new") {
    write({ id: message.id, result: { sessionId: "session-1", ...(dualSelect ? {
      models: { currentModelId: "test-model", availableModels: [{ modelId: "test-model", name: "Test model" }] },
      configOptions,
    } : {}) } });
  } else if (message.method === "cursor/list_available_models" && dualSelect) {
    write({ id: message.id, result: { models: [{ value: "test-model", name: "Test model", configOptions }] } });
  } else if (message.method === "session/set_config_option" && dualSelect) {
    const option = configOptions.find(option => option.id === message.params.configId);
    if (option?.options.some(choice => choice.value === message.params.value)) {
      option.currentValue = message.params.value;
      write({ id: message.id, result: {configOptions} });
    } else {
      write({ id: message.id, error: {code: -32602, message: "Invalid option value"} });
    }
  } else if (message.id !== undefined) {
    write({ id: message.id, result: {} });
  }
});
`;
