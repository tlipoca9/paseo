import { McpServer } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import { resolvePaseoToolExposure } from "./paseo-tool-policy.js";
import {
  addModelVisibleStructuredContent,
  serializePaseoToolInputParameters,
} from "./tools/paseo-tool-serialization.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import {
  PaseoToolInputError,
  type PaseoToolCatalog,
  type PaseoToolDefinition,
  type PaseoToolResult,
} from "./tools/types.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

export const COMPACT_LIST_TOOLS_NAME = "list_tools";
export const COMPACT_CALL_TOOL_NAME = "call_tool";

type McpToolContext = ServerContext;

function toMcpToolResult(result: PaseoToolResult): CallToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  return {
    content: modelVisibleResult.content as CallToolResult["content"],
    ...(modelVisibleResult.structuredContent !== undefined
      ? {
          structuredContent:
            modelVisibleResult.structuredContent as CallToolResult["structuredContent"],
        }
      : {}),
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

function registerDirectTool(
  server: McpServer,
  catalog: PaseoToolCatalog,
  tool: PaseoToolDefinition,
): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      // Paseo declares tool schemas through the `zod` root entry; the SDK types
      // its input schema through the `zod/v4` core entry. Both are the same zod
      // runtime, but the two entry points carry distinct type identities, so a
      // single narrowing cast is required at this boundary.
      inputSchema: tool.inputSchema as StandardSchemaWithJSON,
    },
    async (args: unknown, context?: McpToolContext) =>
      toMcpToolResult(
        await catalog.executeTool(tool.name, args, { signal: context?.mcpReq?.signal }),
      ),
  );
}

function isCompactDirectTool(tool: PaseoToolDefinition): boolean {
  return tool.group === "voice" || tool.group === "plugin";
}

function stripPaseoToolPrefix(name: string): string {
  const trimmed = name.trim();
  if (trimmed.startsWith("mcp_paseo_")) {
    return trimmed.slice("mcp_paseo_".length);
  }
  if (trimmed.startsWith("mcp__paseo__")) {
    return trimmed.slice("mcp__paseo__".length);
  }
  if (trimmed.startsWith("paseo.")) {
    return trimmed.slice("paseo.".length);
  }
  return trimmed;
}

function resolveCatalogTool(
  catalog: PaseoToolCatalog,
  requestedName: string,
): PaseoToolDefinition | undefined {
  const trimmed = requestedName.trim();
  return catalog.getTool(trimmed) ?? catalog.getTool(stripPaseoToolPrefix(trimmed));
}

function buildCompactListToolsDescription(proxiedTools: readonly PaseoToolDefinition[]): string {
  const byGroup = new Map<string, string[]>();
  for (const tool of proxiedTools) {
    const names = byGroup.get(tool.group);
    if (names) {
      names.push(tool.name);
    } else {
      byGroup.set(tool.group, [tool.name]);
    }
  }
  const sections = [...byGroup.entries()].map(([group, names]) => `${group}: ${names.join(", ")}`);
  return [
    `Inspect Paseo built-in tools and their JSON input schemas before calling \`${COMPACT_CALL_TOOL_NAME}\`.`,
    "Filter with `names`, `group`, or `query` (returns full schemas by default when filtered, or summaries when unfiltered).",
    `Available tools (${proxiedTools.length}): ${sections.join("; ")}.`,
  ].join(" ");
}

function registerCompactProxyTools(server: McpServer, catalog: PaseoToolCatalog): void {
  const directTools: PaseoToolDefinition[] = [];
  const proxiedTools: PaseoToolDefinition[] = [];

  for (const tool of catalog.tools.values()) {
    if (isCompactDirectTool(tool)) {
      directTools.push(tool);
    } else {
      proxiedTools.push(tool);
    }
  }

  const hasMetaToolCollision = directTools.some(
    (tool) => tool.name === COMPACT_LIST_TOOLS_NAME || tool.name === COMPACT_CALL_TOOL_NAME,
  );
  if (hasMetaToolCollision) {
    for (const tool of catalog.tools.values()) {
      registerDirectTool(server, catalog, tool);
    }
    return;
  }

  for (const tool of directTools) {
    registerDirectTool(server, catalog, tool);
  }

  if (proxiedTools.length === 0) {
    return;
  }

  const proxiedByName = new Map(proxiedTools.map((tool) => [tool.name, tool]));
  const directNames = new Set(directTools.map((tool) => tool.name));
  const availableGroups = [...new Set(proxiedTools.map((tool) => tool.group))];

  const listToolsInputSchema = z.object({
    group: z
      .enum(availableGroups as [string, ...string[]])
      .optional()
      .describe("Filter built-in Paseo tools by group."),
    names: z
      .array(z.string().min(1))
      .optional()
      .describe("Exact Paseo tool names to inspect with their input schemas."),
    query: z
      .string()
      .optional()
      .describe("Case-insensitive substring match against tool name or description."),
    includeSchemas: z
      .boolean()
      .optional()
      .describe(
        "Include JSON input schemas (defaults to true when filtered by names, group, or query; false otherwise).",
      ),
  });

  server.registerTool(
    COMPACT_LIST_TOOLS_NAME,
    {
      title: "List Paseo tools",
      description: buildCompactListToolsDescription(proxiedTools),
      inputSchema: listToolsInputSchema as unknown as StandardSchemaWithJSON,
    },
    async (rawArgs: unknown) => {
      const input = (rawArgs ?? {}) as z.infer<typeof listToolsInputSchema>;
      const trimmedQuery = input.query?.trim().toLowerCase() ?? "";
      const requestedNames = input.names ?? [];
      const resolvedRequestedNames = new Set<string>();
      const unknownNames: string[] = [];
      const directMatches: string[] = [];

      for (const rawName of requestedNames) {
        const trimmed = rawName.trim();
        const stripped = stripPaseoToolPrefix(trimmed);
        if (proxiedByName.has(trimmed)) {
          resolvedRequestedNames.add(trimmed);
        } else if (proxiedByName.has(stripped)) {
          resolvedRequestedNames.add(stripped);
        } else if (directNames.has(trimmed)) {
          directMatches.push(trimmed);
        } else if (directNames.has(stripped)) {
          directMatches.push(stripped);
        } else {
          unknownNames.push(rawName);
        }
      }

      const hasFilter =
        input.group !== undefined || requestedNames.length > 0 || trimmedQuery.length > 0;
      const shouldIncludeSchemas = input.includeSchemas ?? hasFilter;

      const matched = proxiedTools.filter((tool) => {
        if (input.group !== undefined && tool.group !== input.group) {
          return false;
        }
        if (requestedNames.length > 0 && !resolvedRequestedNames.has(tool.name)) {
          return false;
        }
        if (
          trimmedQuery.length > 0 &&
          !tool.name.toLowerCase().includes(trimmedQuery) &&
          !tool.description.toLowerCase().includes(trimmedQuery)
        ) {
          return false;
        }
        return true;
      });

      const serializedTools = matched.map((tool) => {
        if (shouldIncludeSchemas) {
          return {
            name: tool.name,
            group: tool.group,
            description: tool.description,
            inputSchema: serializePaseoToolInputParameters(tool),
          };
        }
        return {
          name: tool.name,
          group: tool.group,
          description: tool.description,
        };
      });

      return toMcpToolResult({
        content: [],
        structuredContent: {
          tools: serializedTools,
          ...(unknownNames.length > 0 ? { unknownNames } : {}),
          ...(directMatches.length > 0
            ? {
                directTools: directMatches,
                note: `Already exposed directly on the paseo MCP server: ${directMatches.join(", ")}`,
              }
            : {}),
        },
      });
    },
  );

  const callToolInputSchema = z.object({
    name: z
      .string()
      .min(1)
      .describe("Exact Paseo tool name (for example 'list_agents' or 'browser_new_tab')."),
    arguments: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("JSON arguments object for the target Paseo tool."),
  });

  server.registerTool(
    COMPACT_CALL_TOOL_NAME,
    {
      title: "Call Paseo tool",
      description: `Invoke an enabled Paseo built-in tool by name. Use \`${COMPACT_LIST_TOOLS_NAME}\` first if you need its input schema.`,
      inputSchema: callToolInputSchema as unknown as StandardSchemaWithJSON,
    },
    async (rawArgs: unknown, context?: McpToolContext) => {
      const input = rawArgs as z.infer<typeof callToolInputSchema>;
      const target = resolveCatalogTool(catalog, input.name);
      if (!target) {
        return toMcpToolResult({
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown or disabled Paseo tool '${input.name}'. Call ${COMPACT_LIST_TOOLS_NAME} to inspect available Paseo tools.`,
            },
          ],
        });
      }

      try {
        return toMcpToolResult(
          await catalog.executeTool(target.name, input.arguments ?? {}, {
            signal: context?.mcpReq?.signal,
          }),
        );
      } catch (error) {
        if (error instanceof PaseoToolInputError) {
          return toMcpToolResult({
            isError: true,
            content: [
              {
                type: "text",
                text: [
                  `Invalid arguments for Paseo tool '${target.name}': ${error.message}`,
                  `Expected inputSchema: ${JSON.stringify(serializePaseoToolInputParameters(target))}`,
                ].join("\n\n"),
              },
            ],
          });
        }
        throw error;
      }
    },
  );
}

export async function createAgentMcpServer(options: AgentMcpServerOptions): Promise<McpServer> {
  const catalog = await createPaseoToolCatalog(options);
  const server = new McpServer({
    name: "agent-mcp",
    version: "2.0.0",
  });

  if (resolvePaseoToolExposure(options.paseoToolPolicy) === "compact") {
    registerCompactProxyTools(server, catalog);
  } else {
    for (const tool of catalog.tools.values()) {
      registerDirectTool(server, catalog, tool);
    }
  }

  return server;
}
