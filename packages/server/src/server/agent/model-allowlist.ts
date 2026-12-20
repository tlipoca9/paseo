import type { AgentModelDefinition, ProviderSnapshotEntry } from "./agent-sdk-types.js";

/**
 * Preferred thinking levels when downgrading an inherited or allowlisted model
 * for lightweight background tasks (workspace/branch naming, commit/PR text).
 */
export const LIGHTWEIGHT_THINKING_PREFERENCE = [
  "low",
  "minimal",
  "off",
  "none",
  "medium",
] as const;

export function normalizeAllowlistModelIds(
  shownModels: readonly string[] | null | undefined,
): string[] {
  if (!shownModels || shownModels.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of shownModels) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Resolves the allowlisted models for a provider in configured `shownModels` order.
 * An empty or omitted `shownModels` list denies all models for autonomous selection.
 */
export function resolveAllowedProviderModels(
  entry: Pick<ProviderSnapshotEntry, "models" | "shownModels"> | null | undefined,
): AgentModelDefinition[] {
  const allowedIds = normalizeAllowlistModelIds(entry?.shownModels);
  if (allowedIds.length === 0) {
    return [];
  }
  const available = entry?.models ?? [];
  if (available.length === 0) {
    return [];
  }

  const byExactId = new Map<string, AgentModelDefinition>();
  const byLowerId = new Map<string, AgentModelDefinition>();
  for (const model of available) {
    byExactId.set(model.id, model);
    const lower = model.id.toLowerCase();
    if (!byLowerId.has(lower)) {
      byLowerId.set(lower, model);
    }
  }

  const matched: AgentModelDefinition[] = [];
  const added = new Set<string>();
  for (const allowedId of allowedIds) {
    const model = byExactId.get(allowedId) ?? byLowerId.get(allowedId.toLowerCase());
    if (!model || added.has(model.id)) {
      continue;
    }
    added.add(model.id);
    matched.push(model);
  }
  return matched;
}

/**
 * Returns true only when the provider has a non-empty `shownModels` allowlist
 * containing `modelId`. Empty or unset `shownModels` denies all models.
 */
export function isModelInProviderAllowlist(
  entry: Pick<ProviderSnapshotEntry, "shownModels"> | null | undefined,
  modelId: string | null | undefined,
): boolean {
  const trimmed = modelId?.trim();
  if (!trimmed) {
    return false;
  }
  const allowedIds = normalizeAllowlistModelIds(entry?.shownModels);
  if (allowedIds.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  return allowedIds.some((id) => id === trimmed || id.toLowerCase() === lower);
}

export function findProviderModelDefinition(
  entry: Pick<ProviderSnapshotEntry, "models"> | null | undefined,
  modelId: string | null | undefined,
): AgentModelDefinition | undefined {
  const trimmed = modelId?.trim();
  if (!trimmed) {
    return undefined;
  }
  const models = entry?.models ?? [];
  const exact = models.find((model) => model.id === trimmed);
  if (exact) {
    return exact;
  }
  const lower = trimmed.toLowerCase();
  return models.find((model) => model.id.toLowerCase() === lower);
}

/**
 * Selects the lightest supported thinking level for a model so inherited
 * background metadata tasks do not run at `high` / `xhigh`.
 */
export function selectLightweightThinkingOptionId(
  model: AgentModelDefinition | null | undefined,
): string | undefined {
  if (!model) {
    return undefined;
  }
  const options = model.thinkingOptions;
  if (!options || options.length === 0) {
    return model.defaultThinkingOptionId ?? undefined;
  }
  const byLower = new Map<string, string>();
  for (const option of options) {
    byLower.set(option.id.toLowerCase(), option.id);
  }
  for (const preferred of LIGHTWEIGHT_THINKING_PREFERENCE) {
    const hit = byLower.get(preferred);
    if (hit) {
      return hit;
    }
  }
  return options[0]?.id ?? model.defaultThinkingOptionId ?? undefined;
}
