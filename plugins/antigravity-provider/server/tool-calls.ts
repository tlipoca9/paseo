import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

const shellInput = z.object({ CommandLine: z.string() });
const shellOutput = z.object({
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
});
const fileRead = z.object({
  Path: z.string().optional(),
  StartLine: z.int().positive().optional(),
  EndLine: z.int().positive().optional(),
});
const fileWrite = z.object({ Path: z.string(), Content: z.string().optional() });
const webSearch = z.object({ query: z.string() });

const MCP_TOOL_TITLE_RE = /^MCP\s+Tool\s+(.+)$/i;

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (call, context) => {
  if (call.name === "call_mcp_tool") {
    return mapLazyMcpCall(call);
  }
  if (call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, call.name, context.mcpServerNames ?? []);
  }
  const detail = mapNativeDetail(call);
  return detail ? { ...call, detail } : call;
};

function mapNativeDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  switch (call.name) {
    case "run_command": {
      const input = shellInput.safeParse(call.input).data;
      if (!input) break;
      const output = shellOutput.safeParse(call.output).data;
      return {
        type: "shell",
        command: input.CommandLine,
        output: output?.output,
        exitCode: output?.exit_code,
      };
    }
    case "write_file": {
      const input = fileWrite.safeParse(call.input).data;
      if (input) return { type: "write", filePath: input.Path, content: input.Content };
      break;
    }
    case "search_web": {
      const input = webSearch.safeParse(call.input).data;
      if (input) return { type: "search", toolName: "web_search", query: input.query };
      break;
    }
  }
  if (call.kind !== "read") return undefined;
  const input = fileRead.safeParse(call.input).data;
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const { StartLine: offset, EndLine: end } = input ?? {};
  return {
    type: "read",
    filePath,
    offset,
    limit:
      offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined,
  };
}

function stripToolSummary(value: JsonValue): JsonValue {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const { toolSummary: _summary, ...args } = value;
    return args;
  }
  return value;
}

function extractContentText(content: JsonValue | undefined): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    if (item.type !== "content") continue;
    const body = item.content;
    if (typeof body !== "object" || body === null || Array.isArray(body)) continue;
    if (body.type === "text" && typeof body.text === "string" && body.text.length > 0) {
      parts.push(body.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function nonEmptyString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function mapLazyMcpCall(call: AcpToolCallSnapshot): AcpToolCallSnapshot {
  const record =
    typeof call.input === "object" && call.input !== null && !Array.isArray(call.input)
      ? call.input
      : null;

  const server =
    nonEmptyString(record?.ServerName) ??
    nonEmptyString(record?.serverName) ??
    nonEmptyString(record?.server);
  const explicitTool =
    nonEmptyString(record?.ToolName) ??
    nonEmptyString(record?.toolName) ??
    nonEmptyString(record?.tool);
  const titleTool = nonEmptyString(MCP_TOOL_TITLE_RE.exec(call.title.trim())?.[1]);
  const tool = explicitTool ?? titleTool;

  const name = server && tool ? `${server}.${tool}` : (tool ?? call.name);

  let input: JsonValue = call.input;
  if (record) {
    const rawArgs =
      record.Arguments !== undefined
        ? record.Arguments
        : record.arguments !== undefined
          ? record.arguments
          : undefined;
    if (rawArgs !== undefined) {
      input = stripToolSummary(rawArgs);
    } else if (server || explicitTool) {
      input = {};
    }
  }

  const output = call.output ?? extractContentText(call.content) ?? null;

  return {
    ...call,
    name,
    output,
    detail: { type: "unknown", input, output },
  };
}

function mapMcpCall(
  call: AcpToolCallSnapshot,
  wireName: string,
  serverNames: readonly string[],
): AcpToolCallSnapshot {
  const qualifiedName = wireName.slice("mcp_".length);
  // The wire uses the same separator inside names and between the server and tool.
  // Paseo's own server can also appear when replaying with MCP disabled.
  const matchingServers = [...new Set([...serverNames, "paseo"])].filter((name) =>
    qualifiedName.startsWith(`${name}_`),
  );
  const server = matchingServers.length === 1 ? matchingServers[0] : undefined;
  const input = stripToolSummary(call.input);
  return {
    ...call,
    name: server ? `${server}.${qualifiedName.slice(server.length + 1)}` : wireName,
    detail: { type: "unknown", input, output: call.output },
  };
}
