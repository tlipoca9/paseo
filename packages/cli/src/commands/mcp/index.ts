import { readFile } from "node:fs/promises";
import { Command } from "commander";
import type { McpServerInfo, McpToolInfo } from "@getpaseo/protocol/messages";
import type { CommandOptions, ListResult, OutputSchema, SingleResult } from "../../output/index.js";
import { isHumanOutput, withOutput } from "../../output/index.js";
import { resolveAgentEntry } from "../../utils/agent-directory.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import {
  addJsonAndDaemonHostOptions,
  collectMultiple,
  withGlobalOptions,
} from "../../utils/command-options.js";

const MAX_CALL_TIMEOUT_SEC = 600;
const EXTERNAL_LIST_TIMEOUT_MS = 45_000;

interface McpTargetOptions extends CommandOptions {
  agent?: string | boolean;
  server?: string;
}

interface McpListOptions extends McpTargetOptions {
  all?: boolean;
  group?: string;
  query?: string;
  schemas?: boolean;
}

interface McpCallOptions extends McpTargetOptions {
  input?: string;
  arg?: string[];
  argStr?: string[];
  stdinField?: string;
  timeout?: string;
}

function formatToolId(tool: McpToolInfo): string {
  return tool.server && tool.server !== "paseo" ? `${tool.server}/${tool.name}` : tool.name;
}

export function normalizeOptionalServerOption(server: string | undefined): string | undefined {
  if (server === undefined) return undefined;
  const trimmed = server.trim();
  if (!trimmed) {
    throw new Error("--server must be a non-empty server name.");
  }
  return trimmed;
}

export function parseOptionalTimeoutMs(rawTimeout: string | undefined): number | undefined {
  if (rawTimeout === undefined) return undefined;
  const timeoutSec = Number(rawTimeout);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > MAX_CALL_TIMEOUT_SEC) {
    throw new Error(`--timeout must be a positive number of seconds <= ${MAX_CALL_TIMEOUT_SEC}.`);
  }
  return Math.round(timeoutSec * 1000);
}

const mcpServerListSchema: OutputSchema<McpServerInfo> = {
  idField: "name",
  columns: [
    { header: "SERVER", field: "name", width: 20 },
    { header: "SOURCE", field: "source", width: 8 },
    { header: "TRANSPORT", field: "transport", width: 10 },
    {
      header: "STATUS",
      field: (server) => {
        if (server.error) return "invalid";
        if (!server.enabled) return "disabled";
        return server.connected ? "connected" : "idle";
      },
      width: 11,
      color: (val) => {
        if (val === "connected") return "green";
        if (val === "invalid") return "red";
        if (val === "disabled") return "gray";
        return undefined;
      },
    },
    {
      header: "TOOLS",
      field: (server) => (server.toolCount !== undefined ? String(server.toolCount) : "-"),
      width: 7,
      align: "right",
    },
    {
      header: "DETAIL",
      field: (server) => server.error ?? "",
      width: 56,
    },
  ],
};

const mcpToolListSchema: OutputSchema<McpToolInfo> = {
  idField: formatToolId,
  columns: [
    { header: "TOOL", field: "name", width: 28 },
    { header: "GROUP", field: "group", width: 14 },
    { header: "SCOPE", field: "scope", width: 10 },
    { header: "DESCRIPTION", field: "description", width: 72 },
  ],
};

const mcpMultiServerToolListSchema: OutputSchema<McpToolInfo> = {
  idField: formatToolId,
  columns: [
    { header: "SERVER", field: (tool) => tool.server ?? "paseo", width: 16 },
    { header: "TOOL", field: "name", width: 28 },
    { header: "SCOPE", field: "scope", width: 10 },
    { header: "DESCRIPTION", field: "description", width: 68 },
  ],
};

const mcpToolInspectSchema: OutputSchema<McpToolInfo> = {
  idField: formatToolId,
  columns: [
    { header: "SERVER", field: (tool) => tool.server ?? "paseo" },
    { header: "TOOL", field: "name" },
    { header: "GROUP", field: "group" },
    { header: "SCOPE", field: "scope" },
    { header: "DESCRIPTION", field: "description" },
    {
      header: "INPUT_SCHEMA",
      field: (tool) => (tool.inputSchema ? JSON.stringify(tool.inputSchema, null, 2) : "{}"),
    },
  ],
};

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${label}: ${detail}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

export function setNestedField(
  target: Record<string, unknown>,
  dottedPath: string,
  value: unknown,
): void {
  const parts = dottedPath
    .split(".")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new Error(`Invalid argument key: "${dottedPath}"`);
  }
  for (const part of parts) {
    if (part === "__proto__" || part === "prototype" || part === "constructor") {
      throw new Error(`Unsafe argument key segment: "${part}"`);
    }
  }
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const existing = cursor[key];
    if (existing === undefined) {
      const next: Record<string, unknown> = {};
      cursor[key] = next;
      cursor = next;
    } else if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      cursor = existing as Record<string, unknown>;
    } else {
      throw new Error(`Cannot assign nested key "${dottedPath}": "${key}" is not an object.`);
    }
  }
  cursor[parts[parts.length - 1]!] = value;
}

export function parseKeyValueFlag(raw: string, flagName: string): { key: string; value: string } {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    throw new Error(`Invalid ${flagName} "${raw}": expected key=value.`);
  }
  return {
    key: raw.slice(0, eq).trim(),
    value: raw.slice(eq + 1),
  };
}

export function parseCoercedArgValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function resolveBaseMcpArguments(options: {
  argsJson?: string;
  input?: string;
  stdinField?: string;
  isStdinTty: boolean;
  readStdin: () => Promise<string>;
  readFileFn: (filePath: string) => Promise<string>;
}): Promise<{ base: Record<string, unknown>; stdinConsumed: boolean }> {
  if (options.argsJson) {
    return { base: parseJsonObject(options.argsJson, "<argsJson>"), stdinConsumed: false };
  }
  if (options.input) {
    if (options.input === "-") {
      const raw = (await options.readStdin()).trim();
      return { base: raw ? parseJsonObject(raw, "stdin") : {}, stdinConsumed: true };
    }
    if (options.input.startsWith("@") && options.input.length > 1) {
      const filePath = options.input.slice(1);
      return {
        base: parseJsonObject(await options.readFileFn(filePath), filePath),
        stdinConsumed: false,
      };
    }
    return { base: parseJsonObject(options.input, "--input"), stdinConsumed: false };
  }
  if (!options.stdinField && !options.isStdinTty) {
    const raw = (await options.readStdin()).trim();
    return { base: raw ? parseJsonObject(raw, "stdin") : {}, stdinConsumed: true };
  }
  return { base: {}, stdinConsumed: false };
}

export async function buildMcpCallArguments(options: {
  argsJson?: string;
  input?: string;
  arg?: string[];
  argStr?: string[];
  stdinField?: string;
  isStdinTty: boolean;
  readStdin: () => Promise<string>;
  readJsonFile?: (filePath: string) => Promise<string>;
}): Promise<Record<string, unknown>> {
  const readFileFn = options.readJsonFile ?? ((p: string) => readFile(p, "utf8"));
  if (options.argsJson && options.input) {
    throw new Error("Pass either positional <argsJson> or --input, not both.");
  }
  if (options.input === "-" && options.stdinField) {
    throw new Error("Cannot combine --input - with --stdin-field (both consume stdin).");
  }

  const { base, stdinConsumed } = await resolveBaseMcpArguments({
    argsJson: options.argsJson,
    input: options.input,
    stdinField: options.stdinField,
    isStdinTty: options.isStdinTty,
    readStdin: options.readStdin,
    readFileFn,
  });

  for (const entry of options.arg ?? []) {
    const { key, value } = parseKeyValueFlag(entry, "--arg");
    setNestedField(base, key, parseCoercedArgValue(value));
  }

  for (const entry of options.argStr ?? []) {
    const { key, value } = parseKeyValueFlag(entry, "--arg-str");
    setNestedField(base, key, value);
  }

  if (options.stdinField) {
    if (stdinConsumed) {
      throw new Error("Stdin was already consumed.");
    }
    const stdinText = await options.readStdin();
    setNestedField(base, options.stdinField, stdinText);
  }

  return base;
}

async function resolveMcpCallerAgentId(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  options: McpTargetOptions,
): Promise<string | undefined> {
  if (options.agent === false) {
    return undefined;
  }
  if (typeof options.agent === "string" && options.agent.trim()) {
    const entry = await resolveAgentEntry(client, options.agent);
    if (!entry) {
      throw new Error(`Agent not found: ${options.agent}`);
    }
    return entry.id;
  }
  return resolveCallerAgentId(client);
}

export function extractMcpResultText(payload: {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  error?: string;
}): string {
  const texts: string[] = [];
  for (const item of payload.content) {
    if (item.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    }
  }
  if (texts.length > 0) {
    return texts.join("\n");
  }
  if (payload.structuredContent !== undefined) {
    return JSON.stringify(payload.structuredContent, null, 2);
  }
  return payload.error ?? "";
}

async function runMcpServers(
  options: McpTargetOptions,
  _command: Command,
): Promise<ListResult<McpServerInfo>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const callerAgentId = await resolveMcpCallerAgentId(client, options);
    const res = await client.listMcpServers({ callerAgentId });
    if (res.error) {
      throw new Error(res.error);
    }
    if (res.configError && isHumanOutput(options)) {
      process.stderr.write(`Warning: ${res.configError}\n`);
    }
    return {
      type: "list",
      data: res.servers,
      schema: mcpServerListSchema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runMcpList(
  options: McpListOptions,
  _command: Command,
): Promise<ListResult<McpToolInfo>> {
  const server = normalizeOptionalServerOption(options.server);
  if (options.all && server) {
    throw new Error("Cannot combine --all with --server.");
  }
  const allServers = options.all === true;

  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const callerAgentId = await resolveMcpCallerAgentId(client, options);
    const res = await client.listMcpTools({
      callerAgentId,
      server,
      allServers,
      group: options.group,
      query: options.query,
      includeSchemas: options.schemas === true,
      timeoutMs:
        allServers || (server && server !== "paseo") ? EXTERNAL_LIST_TIMEOUT_MS : undefined,
    });
    if (res.error) {
      throw new Error(res.error);
    }

    if (res.serverErrors && res.serverErrors.length > 0) {
      for (const err of res.serverErrors) {
        process.stderr.write(`Error [${err.server}]: ${err.error}\n`);
      }
      process.exitCode = 1;
    }

    if (
      isHumanOutput(options) &&
      !allServers &&
      !server &&
      res.availableServers &&
      res.availableServers.length > 0
    ) {
      process.stderr.write(
        `External MCP servers (${res.availableServers.length}): ${res.availableServers.join(", ")}\n` +
          `Run "paseo mcp servers", "paseo mcp ls -s <server>", or "paseo mcp call <server>/<tool>".\n`,
      );
    }

    const useMultiServerSchema = allServers || Boolean(server && server !== "paseo");
    return {
      type: "list",
      data: res.tools,
      schema: useMultiServerSchema ? mcpMultiServerToolListSchema : mcpToolListSchema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runMcpInspect(
  toolName: string,
  options: McpTargetOptions,
  _command: Command,
): Promise<SingleResult<McpToolInfo>> {
  const server = normalizeOptionalServerOption(options.server);
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const callerAgentId = await resolveMcpCallerAgentId(client, options);
    const targetsExternal =
      Boolean(server && server !== "paseo") ||
      toolName.includes("/") ||
      (toolName.startsWith("mcp__") && !toolName.startsWith("mcp__paseo__"));
    const res = await client.listMcpTools({
      callerAgentId,
      server,
      names: [toolName],
      includeSchemas: true,
      timeoutMs: targetsExternal ? EXTERNAL_LIST_TIMEOUT_MS : undefined,
    });
    if (res.error) {
      throw new Error(res.error);
    }
    const tool = res.tools[0];
    if (!tool) {
      let hint: string;
      if (server) {
        hint = ` (Run "paseo mcp ls -s ${server}" to view available tools on "${server}".)`;
      } else if (callerAgentId) {
        hint = ' (Prefix external tools as <server>/<tool> or run "paseo mcp servers".)';
      } else {
        hint =
          " (Pass --agent <id> for agent/plugin tools, or prefix external tools as <server>/<tool>.)";
      }
      const targetLabel = server ? `${server}/${toolName}` : toolName;
      throw new Error(`MCP tool not found: "${targetLabel}".${hint}`);
    }
    return {
      type: "single",
      data: tool,
      schema: mcpToolInspectSchema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runMcpCall(
  toolName: string,
  argsJson: string | undefined,
  options: McpCallOptions,
  _command: Command,
): Promise<void> {
  const timeoutMs = parseOptionalTimeoutMs(options.timeout);
  const server = normalizeOptionalServerOption(options.server);

  const args = await buildMcpCallArguments({
    argsJson,
    input: options.input,
    arg: options.arg,
    argStr: options.argStr,
    stdinField: options.stdinField,
    isStdinTty: Boolean(process.stdin.isTTY),
    readStdin: readStdinText,
  });

  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const callerAgentId = await resolveMcpCallerAgentId(client, options);
    const res = await client.callMcpTool({
      server,
      name: toolName,
      arguments: args,
      callerAgentId,
      timeoutMs,
    });

    const text = extractMcpResultText(res);
    const wantsJson = options.json === true || options.format === "json";

    if (wantsJson) {
      const envelope = {
        server: res.server ?? "paseo",
        tool: res.tool,
        callerAgentId: res.callerAgentId,
        isError: Boolean(res.isError),
        text,
        ...(res.structuredContent !== undefined
          ? { structuredContent: res.structuredContent }
          : {}),
        content: res.content,
      };
      process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
      if (res.isError) {
        process.exitCode = 1;
      }
      return;
    }

    if (res.isError) {
      if (text) {
        process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
      }
      process.exitCode = 1;
      return;
    }

    if (text) {
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function createMcpCommand(): Command {
  const mcp = new Command("mcp").description(
    "List, inspect, and call Paseo and configured external MCP tools from the command line",
  );

  addJsonAndDaemonHostOptions(
    mcp
      .command("servers")
      .description(
        "List built-in Paseo MCP and configured external MCP servers without connecting to external servers",
      )
      .option(
        "--agent <id>",
        "Include MCP servers attached to a live agent (defaults to $PASEO_AGENT_ID)",
      )
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and show top-level/config servers only"),
  ).action(withOutput(runMcpServers));

  addJsonAndDaemonHostOptions(
    mcp
      .command("list")
      .alias("ls")
      .description(
        "List available MCP tools (defaults to Paseo tools; pass -s <server> or --all for external MCP servers)",
      )
      .option(
        "-s, --server <name>",
        "Query tools from a specific MCP server (e.g. paseo, mcphub, toolbox)",
      )
      .option("--all", "Query Paseo and all enabled external MCP servers")
      .option("--agent <id>", "Target agent ID or prefix (defaults to $PASEO_AGENT_ID)")
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and query top-level tools only")
      .option("--group <group>", "Filter tools by group (for example: plugin, browser, agents)")
      .option("--query <text>", "Filter tools by name or description substring")
      .option("--schemas", "Include JSON input schemas (shown with --json)"),
  ).action(withOutput(runMcpList));

  addJsonAndDaemonHostOptions(
    mcp
      .command("inspect")
      .description("Show details and JSON input schema for one Paseo or external MCP tool")
      .argument(
        "<tool>",
        "Tool target: bare Paseo name (present_artifact), <server>/<tool> (mcphub/call_tool), or mcp__<server>__<tool>",
      )
      .option("-s, --server <name>", "Target MCP server name (overrides prefix parsing)")
      .option("--agent <id>", "Target agent ID or prefix (defaults to $PASEO_AGENT_ID)")
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and inspect top-level/config tools only"),
  ).action(withOutput(runMcpInspect));

  addJsonAndDaemonHostOptions(
    mcp
      .command("call")
      .description(
        "Invoke a Paseo or external MCP tool and print raw text output to stdout (or --json envelope); supports JSON and text stdin pipelines",
      )
      .argument(
        "<tool>",
        "Tool target: bare Paseo name (present_artifact), <server>/<tool> (mcphub/call_tool), or mcp__<server>__<tool>",
      )
      .argument("[argsJson]", "Optional JSON object of tool arguments")
      .option("-s, --server <name>", "Target MCP server name (overrides prefix parsing)")
      .option("--agent <id>", "Target agent ID or prefix (defaults to $PASEO_AGENT_ID)")
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and run in top-level/config scope")
      .option(
        "-i, --input <jsonOrFile>",
        'JSON object arguments: inline JSON, "-" to read JSON from stdin, or "@path.json"',
      )
      .option(
        "-a, --arg <key=value>",
        "Set one argument field (repeatable; dotted paths supported, JSON values auto-parsed)",
        collectMultiple,
        [],
      )
      .option(
        "--arg-str <key=value>",
        "Set one string argument field without JSON coercion (repeatable; dotted paths supported)",
        collectMultiple,
        [],
      )
      .option(
        "--stdin-field <key>",
        "Read raw UTF-8 stdin into one argument field (dotted paths supported, e.g. content or sql)",
      )
      .option(
        "--timeout <seconds>",
        `RPC timeout in seconds (defaults to server timeoutSec or 120, max: ${MAX_CALL_TIMEOUT_SEC})`,
      ),
  ).action(withGlobalOptions(runMcpCall));

  return mcp;
}
