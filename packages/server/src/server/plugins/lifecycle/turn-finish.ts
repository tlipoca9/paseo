import type { PluginTurnFinishDecision, PluginTurnFinishEvent } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export const MAX_TURN_FINISH_DELAY_MS = 24 * 60 * 60 * 1000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected key "${key}" in ${label}`);
    }
  }
}

const COMPLETED_OUTCOME_KEYS = new Set(["kind"]);
const FAILED_OUTCOME_KEYS = new Set(["kind", "error"]);
const FAILED_ERROR_KEYS = new Set(["message", "code"]);
const HOOK_AGENT_KEYS = new Set([
  "id",
  "workspaceId",
  "parentAgentId",
  "provider",
  "cwd",
  "title",
  "background",
  "metadata",
]);
const TURN_FINISH_EVENT_KEYS = new Set([
  "agent",
  "turnId",
  "outcome",
  "attempt",
  "lastAssistantText",
]);
const FINISH_DECISION_KEYS = new Set(["action"]);
const CONTINUE_DECISION_KEYS = new Set([
  "action",
  "prompt",
  "delayMs",
  "statusLabel",
  "reloadSession",
]);
const FAIL_DECISION_KEYS = new Set(["action", "error", "code"]);

function validateOutcome(value: unknown): PluginTurnFinishEvent["outcome"] {
  if (!isPlainRecord(value)) {
    throw new Error("Invalid turn finish outcome");
  }
  if (value.kind === "completed") {
    assertAllowedKeys(value, COMPLETED_OUTCOME_KEYS, "turn finish outcome");
    return { kind: "completed" };
  }
  if (value.kind === "failed") {
    assertAllowedKeys(value, FAILED_OUTCOME_KEYS, "turn finish outcome");
    if (!isPlainRecord(value.error)) {
      throw new Error("Invalid turn finish failure error");
    }
    assertAllowedKeys(value.error, FAILED_ERROR_KEYS, "turn finish failure error");
    if (typeof value.error.message !== "string") {
      throw new Error("Invalid turn finish failure error message");
    }
    if (value.error.code !== undefined && typeof value.error.code !== "string") {
      throw new Error("Invalid turn finish failure error code");
    }
    return {
      kind: "failed",
      error:
        value.error.code === undefined
          ? { message: value.error.message }
          : { message: value.error.message, code: value.error.code },
    };
  }
  throw new Error("Invalid turn finish outcome kind");
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (isPlainRecord(value)) {
    for (const entry of Object.values(value)) {
      if (entry !== undefined && !isJsonValue(entry)) return false;
    }
    return true;
  }
  return false;
}

function validateHookAgent(value: unknown): PluginTurnFinishEvent["agent"] {
  if (!isPlainRecord(value)) {
    throw new Error("Invalid hook agent payload");
  }
  assertAllowedKeys(value, HOOK_AGENT_KEYS, "hook agent");
  if (
    typeof value.id !== "string" ||
    (value.workspaceId !== null && typeof value.workspaceId !== "string") ||
    (value.parentAgentId !== null && typeof value.parentAgentId !== "string") ||
    typeof value.provider !== "string" ||
    typeof value.cwd !== "string" ||
    (value.title !== null && typeof value.title !== "string") ||
    typeof value.background !== "boolean" ||
    !isPlainRecord(value.metadata)
  ) {
    throw new Error("Invalid hook agent fields");
  }
  const metadata: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value.metadata)) {
    if (!isJsonValue(entry)) {
      throw new Error(`Invalid hook agent metadata value for "${key}"`);
    }
    metadata[key] = entry;
  }
  return {
    id: value.id,
    workspaceId: value.workspaceId,
    parentAgentId: value.parentAgentId,
    provider: value.provider,
    cwd: value.cwd,
    title: value.title,
    background: value.background,
    metadata,
  };
}

export function validateTurnFinishEvent(value: unknown): PluginTurnFinishEvent {
  if (!isPlainRecord(value)) {
    throw new Error("Invalid turn finish event");
  }
  assertAllowedKeys(value, TURN_FINISH_EVENT_KEYS, "turn finish event");
  if (typeof value.turnId !== "string" || value.turnId.length === 0) {
    throw new Error("Invalid turnId in turn finish event");
  }
  if (typeof value.attempt !== "number" || !Number.isInteger(value.attempt) || value.attempt < 0) {
    throw new Error("Invalid attempt in turn finish event");
  }
  if (value.lastAssistantText !== null && typeof value.lastAssistantText !== "string") {
    throw new Error("Invalid lastAssistantText in turn finish event");
  }
  return {
    agent: validateHookAgent(value.agent),
    turnId: value.turnId,
    outcome: validateOutcome(value.outcome),
    attempt: value.attempt,
    lastAssistantText: value.lastAssistantText,
  };
}

function validateContinueDecision(
  value: Record<string, unknown>,
): Extract<PluginTurnFinishDecision, { action: "continue" }> {
  assertAllowedKeys(value, CONTINUE_DECISION_KEYS, "turn finish decision");
  if (typeof value.prompt !== "string" || value.prompt.trim().length === 0) {
    throw new Error("prompt must be non-empty");
  }
  const decision: Extract<PluginTurnFinishDecision, { action: "continue" }> = {
    action: "continue",
    prompt: value.prompt,
  };
  if (value.delayMs !== undefined) {
    if (
      typeof value.delayMs !== "number" ||
      !Number.isInteger(value.delayMs) ||
      value.delayMs < 0 ||
      value.delayMs > MAX_TURN_FINISH_DELAY_MS
    ) {
      throw new Error(`delayMs must be an integer between 0 and ${MAX_TURN_FINISH_DELAY_MS}`);
    }
    decision.delayMs = value.delayMs;
  }
  if (value.statusLabel !== undefined) {
    if (
      typeof value.statusLabel !== "string" ||
      value.statusLabel.length > 200 ||
      value.statusLabel.trim().length === 0
    ) {
      throw new Error("statusLabel must be non-empty");
    }
    decision.statusLabel = value.statusLabel;
  }
  if (value.reloadSession !== undefined) {
    if (typeof value.reloadSession !== "boolean") {
      throw new Error("reloadSession must be a boolean");
    }
    decision.reloadSession = value.reloadSession;
  }
  return decision;
}

function validateFailDecision(
  value: Record<string, unknown>,
): Extract<PluginTurnFinishDecision, { action: "fail" }> {
  assertAllowedKeys(value, FAIL_DECISION_KEYS, "turn finish decision");
  if (typeof value.error !== "string" || value.error.trim().length === 0) {
    throw new Error("error must be non-empty");
  }
  const decision: Extract<PluginTurnFinishDecision, { action: "fail" }> = {
    action: "fail",
    error: value.error,
  };
  if (value.code !== undefined) {
    if (
      typeof value.code !== "string" ||
      value.code.length > 120 ||
      value.code.trim().length === 0
    ) {
      throw new Error("code must be non-empty");
    }
    decision.code = value.code;
  }
  return decision;
}

export function validateTurnFinishDecision(value: unknown): PluginTurnFinishDecision {
  if (value === undefined || value === null) {
    return { action: "finish" };
  }
  if (!isPlainRecord(value)) {
    throw new Error("Invalid turn finish decision");
  }
  if (value.action === "finish") {
    assertAllowedKeys(value, FINISH_DECISION_KEYS, "turn finish decision");
    return { action: "finish" };
  }
  if (value.action === "continue") {
    return validateContinueDecision(value);
  }
  if (value.action === "fail") {
    return validateFailDecision(value);
  }
  throw new Error("Invalid turn finish decision action");
}
