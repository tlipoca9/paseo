import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";

import type { BrowserToolsBroker } from "../browser-tools/broker.js";
import type { AgentManager } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { ChangeRequestWatches } from "./change-request-watches/index.js";
import {
  COMPACT_CALL_TOOL_NAME,
  COMPACT_LIST_TOOLS_NAME,
  createAgentMcpServer,
} from "./mcp-server.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import type { PaseoToolHostDependencies } from "./tools/paseo-tools.js";

function createMinimalDeps(
  overrides: Partial<PaseoToolHostDependencies> = {},
): PaseoToolHostDependencies {
  const executePluginTool = vi.fn(async () => ({ text: "recalled memory" }));
  const pluginTools = [
    {
      pluginId: "observational-memory",
      pluginInstanceId: "inst-1",
      name: "om_recall",
      title: "Recall observational memory",
      description: "Retrieve exact source entries for an observation id.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  ];
  const agentManager = {
    getAgent: () => ({
      id: "agent-1",
      provider: "antigravity",
      cwd: "/tmp/repo",
      workspaceId: "ws-1",
      lifecycle: "idle",
      currentModeId: "full-access",
      availableModes: [],
      config: { title: "Antigravity Agent" },
    }),
    listAgents: () => [],
    getPluginTools: (agentId: string) => (agentId === "agent-1" ? pluginTools : []),
    executePluginTool,
  } as unknown as AgentManager;
  const agentStorage = {
    get: async () => null,
    listActive: async () => [],
    listByWorkspaces: async () => [],
    lastUserMessageAtByWorkspace: async () => new Map<string, string>(),
  } as unknown as AgentStorage;
  const providerSnapshotManager = {
    listRegisteredProviderIds: () => ["antigravity"],
    hasProvider: () => true,
    getProviderLabel: (provider: string) => provider,
    listProviders: async () => [],
    getProvider: async () => {
      throw new Error("unused");
    },
    listModels: async () => [],
    listModes: async () => [],
  } as unknown as ProviderSnapshotManager;
  const browserToolsBroker = {
    listBrowserHosts: () => [{ browserHostId: "host-1", label: "Desktop" }],
    execute: vi.fn(async (input) => {
      if (input.command.command === "screenshot") {
        return {
          requestId: "req-shot",
          ok: true as const,
          result: {
            command: "screenshot" as const,
            browserId: "11111111-1111-4111-8111-111111111111",
            mimeType: "image/png" as const,
            dataBase64: "iVBORw0KGgo=",
            width: 100,
            height: 100,
          },
        };
      }
      return {
        requestId: "req-1",
        ok: true as const,
        result: { command: "list_tabs" as const, tabs: [] },
      };
    }),
  } as unknown as BrowserToolsBroker;
  const changeRequestWatches = {
    subscribe: async () => ({}),
    unsubscribe: async () => ({ url: "", removed: true }),
  } as unknown as ChangeRequestWatches;

  return {
    agentManager,
    agentStorage,
    providerSnapshotManager,
    browserToolsBroker,
    changeRequestWatches,
    callerAgentId: "agent-1",
    toolsConfig: {
      enabled: true,
      groups: {
        orchestration: true,
        schedules: true,
        changeRequests: true,
        browser: true,
      },
    },
    logger: pino({ level: "silent" }),
    ...overrides,
  };
}

async function connectClient(server: Awaited<ReturnType<typeof createAgentMcpServer>>) {
  const client = new Client({ name: "compact-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("compact Paseo MCP tool exposure", () => {
  test("collapses built-in tools behind list_tools and call_tool while keeping plugin and voice tools direct", async () => {
    const fullServer = await createAgentMcpServer(createMinimalDeps());
    const fullClient = await connectClient(fullServer);
    const fullTools = (await fullClient.listTools()).tools;
    const fullBytes = Buffer.byteLength(JSON.stringify(fullTools), "utf8");

    const compactServer = await createAgentMcpServer(
      createMinimalDeps({
        enableVoiceTools: true,
        resolveSpeakHandler: () => async () => {},
        paseoToolPolicy: { exposure: "compact" },
      }),
    );
    const compactClient = await connectClient(compactServer);
    const compactTools = (await compactClient.listTools()).tools;
    const compactBytes = Buffer.byteLength(JSON.stringify(compactTools), "utf8");

    expect(fullTools.length).toBeGreaterThan(50);
    expect(compactTools.map((tool) => tool.name)).toEqual([
      "speak",
      "om_recall",
      COMPACT_LIST_TOOLS_NAME,
      COMPACT_CALL_TOOL_NAME,
    ]);
    expect(fullBytes).toBeGreaterThan(25_000);
    expect(compactBytes).toBeLessThan(4_000);

    const listToolsDef = compactTools.find((tool) => tool.name === COMPACT_LIST_TOOLS_NAME);
    expect(listToolsDef?.description).toContain("browser_list_tabs");
    expect(listToolsDef?.description).toContain("list_agents");
    expect(listToolsDef?.description).toContain("subscribe_change_request");
  });

  test("lists summaries unfiltered and includes input schemas when filtered", async () => {
    const server = await createAgentMcpServer(
      createMinimalDeps({
        paseoToolPolicy: { exposure: "compact", disabledTools: ["browser_drag"] },
      }),
    );
    const client = await connectClient(server);

    const unfiltered = await client.callTool({ name: COMPACT_LIST_TOOLS_NAME, arguments: {} });
    const unfilteredData = unfiltered.structuredContent as {
      tools: Array<{ name: string; group: string; inputSchema?: unknown }>;
    };
    expect(unfilteredData.tools.length).toBeGreaterThan(40);
    expect(unfilteredData.tools.every((tool) => tool.inputSchema === undefined)).toBe(true);
    expect(unfilteredData.tools.some((tool) => tool.name === "browser_drag")).toBe(false);

    const byNames = await client.callTool({
      name: COMPACT_LIST_TOOLS_NAME,
      arguments: {
        names: ["browser_navigate", "mcp_paseo_list_agents", "om_recall", "missing_tool"],
      },
    });
    const byNamesData = byNames.structuredContent as {
      tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
      unknownNames?: string[];
      directTools?: string[];
    };
    expect(byNamesData.tools.map((tool) => tool.name)).toEqual(["browser_navigate", "list_agents"]);
    expect(byNamesData.tools[0]?.inputSchema).toMatchObject({
      type: "object",
      properties: expect.objectContaining({
        browserId: expect.any(Object),
        url: expect.any(Object),
      }),
    });
    expect(byNamesData.unknownNames).toEqual(["missing_tool"]);
    expect(byNamesData.directTools).toEqual(["om_recall"]);

    const byGroup = await client.callTool({
      name: COMPACT_LIST_TOOLS_NAME,
      arguments: { group: "changeRequests" },
    });
    const byGroupData = byGroup.structuredContent as {
      tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
    };
    expect(byGroupData.tools.map((tool) => tool.name)).toEqual([
      "subscribe_change_request",
      "unsubscribe_change_request",
    ]);
    expect(byGroupData.tools.every((tool) => tool.inputSchema !== undefined)).toBe(true);
  });

  test("executes built-in tools, preserves image blocks, enforces disabledTools, and reports schema on invalid input", async () => {
    const deps = createMinimalDeps({
      paseoToolPolicy: { exposure: "compact", disabledTools: ["browser_drag"] },
    });
    const server = await createAgentMcpServer(deps);
    const client = await connectClient(server);

    const tabsResult = await client.callTool({
      name: COMPACT_CALL_TOOL_NAME,
      arguments: { name: "browser_list_tabs" },
    });
    expect(tabsResult.isError).toBeFalsy();
    expect(tabsResult.structuredContent).toMatchObject({
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });

    const prefixedResult = await client.callTool({
      name: COMPACT_CALL_TOOL_NAME,
      arguments: { name: "mcp_paseo_browser_list_hosts", arguments: {} },
    });
    expect(prefixedResult.isError).toBeFalsy();
    expect(prefixedResult.structuredContent).toMatchObject({
      browserHosts: [{ browserHostId: "host-1", label: "Desktop" }],
    });

    const screenshotResult = await client.callTool({
      name: COMPACT_CALL_TOOL_NAME,
      arguments: {
        name: "browser_screenshot",
        arguments: { browserId: "11111111-1111-4111-8111-111111111111" },
      },
    });
    expect(screenshotResult.isError).toBeFalsy();
    expect(screenshotResult.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }),
      ]),
    );

    const disabledResult = await client.callTool({
      name: COMPACT_CALL_TOOL_NAME,
      arguments: { name: "browser_drag", arguments: {} },
    });
    expect(disabledResult.isError).toBe(true);
    expect((disabledResult.content as Array<{ text?: string }>)[0]?.text).toContain(
      "Unknown or disabled Paseo tool 'browser_drag'",
    );

    const invalidArgsResult = await client.callTool({
      name: COMPACT_CALL_TOOL_NAME,
      arguments: { name: "browser_navigate", arguments: {} },
    });
    expect(invalidArgsResult.isError).toBe(true);
    const errorText = (invalidArgsResult.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(errorText).toContain("Invalid arguments for Paseo tool 'browser_navigate'");
    expect(errorText).toContain("Expected inputSchema:");
    expect(errorText).toContain('"browserId"');
  });

  test("omits compact meta-tools when no built-in tools are enabled (e.g. voiceOnly)", async () => {
    const server = await createAgentMcpServer(
      createMinimalDeps({
        enableVoiceTools: true,
        voiceOnly: true,
        resolveSpeakHandler: () => async () => {},
        paseoToolPolicy: { exposure: "compact" },
      }),
    );
    const client = await connectClient(server);
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["speak"]);
  });
});
