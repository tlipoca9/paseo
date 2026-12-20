import { readFile } from "node:fs/promises";
import { Command } from "commander";
import type { McpToolInfo } from "@getpaseo/protocol/messages";
import type { CommandOptions, ListResult, OutputSchema, SingleResult } from "../../output/index.js";
import { withOutput } from "../../output/index.js";
import { resolveAgentEntry } from "../../utils/agent-directory.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { connectToDaemon } from "../../utils/client.js";
import {
  addJsonAndDaemonHostOptions,
  collectMultiple,
  withGlobalOptions,
} from "../../utils/command-options.js";

interface McpTargetOptions extends CommandOptions {
  agent?: string | boolean;
}

interface McpListOptions extends McpTargetOptions {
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

const mcpToolListSchema: OutputSchema<McpToolInfo> = {
  idField: "name",
  columns: [
    { header: "TOOL", field: "name", width: 28 },
    { header: "GROUP", field: "group", width: 12 },
    { header: "SCOPE", field: "scope", width: 10 },
    { header: "DESCRIPTION", field: "description", width: 72 },
  ],
};

const mcpToolInspectSchema: OutputSchema<McpToolInfo> = {
  idField: "name",
  columns: [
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
    throw new Error(`Invalid JSON in ${label}: ${detail}`);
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

  let base: Record<string, unknown> = {};
  let stdinConsumed = false;

  if (options.argsJson) {
    base = parseJsonObject(options.argsJson, "<argsJson>");
  } else if (options.input) {
    if (options.input === "-") {
      stdinConsumed = true;
      const raw = (await options.readStdin()).trim();
      base = raw ? parseJsonObject(raw, "stdin") : {};
    } else if (options.input.startsWith("@") && options.input.length > 1) {
      const filePath = options.input.slice(1);
      base = parseJsonObject(await readFileFn(filePath), filePath);
    } else {
      base = parseJsonObject(options.input, "--input");
    }
  } else if (!options.stdinField && !options.isStdinTty) {
    stdinConsumed = true;
    const raw = (await options.readStdin()).trim();
    if (raw) {
      base = parseJsonObject(raw, "stdin");
    }
  }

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

async function runMcpList(
  options: McpListOptions,
  _command: Command,
): Promise<ListResult<McpToolInfo>> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const callerAgentId = await resolveMcpCallerAgentId(client, options);
    const res = await client.listMcpTools({
      callerAgentId,
      group: options.group,
      query: options.query,
      includeSchemas: options.schemas === true,
    });
    if (res.error) {
      throw new Error(res.error);
    }
    return {
      type: "list",
      data: res.tools,
      schema: mcpToolListSchema,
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
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const callerAgentId = await resolveMcpCallerAgentId(client, options);
    const res = await client.listMcpTools({
      callerAgentId,
      names: [toolName],
      includeSchemas: true,
    });
    if (res.error) {
      throw new Error(res.error);
    }
    const tool = res.tools[0];
    if (!tool) {
      const hint = callerAgentId
        ? ""
        : " (Pass --agent <id> or run inside a Paseo agent shell with PASEO_AGENT_ID for agent-scoped and plugin tools.)";
      throw new Error(`Paseo MCP tool not found: "${toolName}".${hint}`);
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
  const timeoutSec = options.timeout ? Number(options.timeout) : 120;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw new Error("--timeout must be a positive number of seconds.");
  }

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
      name: toolName,
      arguments: args,
      callerAgentId,
      timeoutMs: Math.round(timeoutSec * 1000),
    });

    const text = extractMcpResultText(res);
    const wantsJson = options.json === true || options.format === "json";

    if (wantsJson) {
      const envelope = {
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
    "List, inspect, and call Paseo MCP tools from the command line",
  );

  addJsonAndDaemonHostOptions(
    mcp
      .command("list")
      .alias("ls")
      .description("List available Paseo MCP tools (auto-detects current agent via PASEO_AGENT_ID)")
      .option("--agent <id>", "Target agent ID or prefix (defaults to $PASEO_AGENT_ID)")
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and query top-level tools only")
      .option("--group <group>", "Filter tools by group (for example: plugin, browser, agents)")
      .option("--query <text>", "Filter tools by name or description substring")
      .option("--schemas", "Include JSON input schemas (shown with --json)"),
  ).action(withOutput(runMcpList));

  addJsonAndDaemonHostOptions(
    mcp
      .command("inspect")
      .description("Show details and JSON input schema for one Paseo MCP tool")
      .argument("<tool>", "Tool name (bare or prefixed, e.g. present_artifact or mcp__paseo__present_artifact)")
      .option("--agent <id>", "Target agent ID or prefix (defaults to $PASEO_AGENT_ID)")
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and inspect top-level tools only"),
  ).action(withOutput(runMcpInspect));

  addJsonAndDaemonHostOptions(
    mcp
      .command("call")
      .description(
        "Invoke a Paseo MCP tool and print raw text output to stdout (or --json envelope); supports JSON and text stdin pipelines",
      )
      .argument("<tool>", "Tool name (bare or prefixed, e.g. present_artifact, bg_status, browser_list_tabs)")
      .argument("[argsJson]", "Optional JSON object of tool arguments")
      .option("--agent <id>", "Target agent ID or prefix (defaults to $PASEO_AGENT_ID)")
      .option("--no-agent", "Ignore $PASEO_AGENT_ID and run in top-level scope")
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
      .option("--timeout <seconds>", "RPC timeout in seconds (default: 120)", "120"),
  ).action(withGlobalOptions(runMcpCall));

  return mcp;
}
