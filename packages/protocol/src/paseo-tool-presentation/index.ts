import type { ToolCallDetail } from "../agent-types.js";
import { getPaseoToolLeafName, isPaseoToolName } from "../tool-name-normalization.js";
import { getPaseoToolEntry, PASEO_TOOL_CATALOG, type PaseoToolName } from "./catalog.js";
import { toSummaryText } from "./summary-text.js";

export { legacyAgentNotificationToolCall } from "./agent-message.js";
export {
  buildPaseoToolDetailSections,
  type PaseoToolDetailField,
  type PaseoToolDetailSection,
} from "./detail-sections.js";
export { MAX_SUMMARY_CHARS } from "./summary-text.js";
export type { PaseoToolName };

export interface PaseoToolDisplayInput {
  toolName: string;
  detail: ToolCallDetail;
  /** Title of the agent named by the call's `agentId`, when the caller knows it. */
  targetAgentTitle?: string;
}

export interface PaseoToolDisplay {
  displayName: string;
  summary?: string;
}

export const PASEO_TOOL_NAMES = Object.keys(PASEO_TOOL_CATALOG) as readonly PaseoToolName[];

/** Returns null for tools outside the Paseo namespace. */
export function buildPaseoToolDisplay(input: PaseoToolDisplayInput): PaseoToolDisplay | null {
  // Canonical details own internal lifecycle rows such as worktree setup.
  if (input.detail.type !== "unknown") return null;
  const rawLeafName = paseoLeafName(input.toolName);
  if (!rawLeafName) return null;

  const rawToolInput = readToolInput(input.detail);
  if (rawLeafName === "list_tools") {
    const summary = formatContext(rawToolInput.names ?? rawToolInput.query ?? rawToolInput.group);
    return { displayName: "List Paseo tools", ...(summary ? { summary } : {}) };
  }

  const { leafName, toolInput } = unwrapCompactToolCall(rawLeafName, rawToolInput);
  const entry = getPaseoToolEntry(leafName);
  if (!entry) return { displayName: humanizeLeafName(leafName) };

  const targetAgent = input.targetAgentTitle ?? readString(toolInput.agentId);
  const summary = formatContext(entry.context?.(toolInput, targetAgent));
  return { displayName: entry.label, ...(summary ? { summary } : {}) };
}

/** A semantic action label for summaries, sharing the tool presentation catalog. */
export function getPaseoToolActionLabel(toolName: string): string | null {
  const leafName = paseoLeafName(toolName);
  if (!leafName) return null;
  if (leafName === "list_tools") return "Listed Paseo tools";
  if (leafName === "call_tool") return "Called Paseo tool";
  return getPaseoToolEntry(leafName)?.completedLabel ?? humanizeLeafName(leafName);
}

/** The agent a Paseo call acts on, so callers can resolve its title. */
export function getPaseoToolTargetAgentId(
  toolName: string,
  detail: ToolCallDetail | undefined,
): string | null {
  if (!detail) return null;
  const rawLeafName = paseoLeafName(toolName);
  if (!rawLeafName) return null;
  const { toolInput } = unwrapCompactToolCall(rawLeafName, readToolInput(detail));
  return readString(toolInput.agentId) ?? null;
}

function paseoLeafName(toolName: string): string | null {
  if (isPaseoToolName(toolName)) return getPaseoToolLeafName(toolName);
  const normalized = toolName.trim().toLowerCase();
  return normalized.startsWith("paseo_") && !normalized.startsWith("paseo__")
    ? normalized.slice("paseo_".length)
    : null;
}

function unwrapCompactToolCall(
  leafName: string,
  toolInput: Readonly<Record<string, unknown>>,
): { leafName: string; toolInput: Readonly<Record<string, unknown>> } {
  if (leafName !== "call_tool") {
    return { leafName, toolInput };
  }
  const targetName = readString(toolInput.name);
  if (!targetName) {
    return { leafName, toolInput };
  }
  const normalizedTarget = normalizeCompactTargetName(targetName);
  const innerArgs = toolInput.arguments;
  return {
    leafName: normalizedTarget,
    toolInput:
      typeof innerArgs === "object" && innerArgs !== null && !Array.isArray(innerArgs)
        ? (innerArgs as Record<string, unknown>)
        : {},
  };
}

function normalizeCompactTargetName(targetName: string): string {
  const trimmed = targetName.trim().toLowerCase();
  if (trimmed.startsWith("mcp_paseo_")) {
    return trimmed.slice("mcp_paseo_".length);
  }
  return paseoLeafName(trimmed) ?? trimmed;
}

function readToolInput(detail: ToolCallDetail): Readonly<Record<string, unknown>> {
  if (detail.type !== "unknown") return {};
  const value = detail.input;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatContext(value: unknown): string | undefined {
  if (typeof value === "string") return toSummaryText(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const [first, ...rest] = value;
    const head = typeof first === "string" ? toSummaryText(first) : undefined;
    if (!head) return undefined;
    return rest.length > 0 ? `${head} +${rest.length}` : head;
  }
  return undefined;
}

function humanizeLeafName(leafName: string): string {
  const sentence = leafName
    .replace(/[._-]+/g, " ")
    .trim()
    .toLowerCase();
  return `${sentence[0]?.toUpperCase() ?? ""}${sentence.slice(1)}`;
}
