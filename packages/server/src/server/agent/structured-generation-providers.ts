import type {
  AgentModelDefinition,
  AgentProvider,
  ProviderSnapshotEntry,
} from "./agent-sdk-types.js";
import type { StructuredGenerationProvider } from "./agent-response-loop.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import {
  findProviderModelDefinition,
  resolveAllowedProviderModels,
  selectLightweightThinkingOptionId,
} from "./model-allowlist.js";

export interface StructuredGenerationDaemonConfig {
  metadataGeneration?: {
    providers?: Array<{
      provider: string;
      model?: string;
      thinkingOptionId?: string;
    }>;
    instructions?: string;
  };
}

export interface StructuredGenerationProviderIdentifier {
  modelSubstring: string;
  thinkingOptionId?: string;
}

/**
 * Retained for API compatibility with existing server exports. Automatic mode no
 * longer scans arbitrary unallowlisted models by substring; it inherits the active
 * agent first (with lowered thinking) and falls back only to configured `shownModels`.
 */
export const DEFAULT_STRUCTURED_GENERATION_PROVIDERS: readonly StructuredGenerationProviderIdentifier[] =
  [] as const;

export interface ResolveStructuredGenerationProvidersOptions {
  cwd: string;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "listProviders">;
  daemonConfig?: StructuredGenerationDaemonConfig | null;
  currentSelection?: {
    provider?: AgentProvider | null;
    model?: string | null;
    thinkingOptionId?: string | null;
  };
}

/**
 * A non-empty configured list means Manual: only those models are tried, in order.
 * An empty list means Automatic:
 * 1. Inherit the current/main agent's exact provider and model, lowering only thinking.
 * 2. Fall back strictly to models listed in enabled providers' `shownModels` allowlists
 *    (an empty or omitted allowlist denies all fallback models for that provider).
 */
export async function resolveStructuredGenerationProviders(
  options: ResolveStructuredGenerationProvidersOptions,
): Promise<StructuredGenerationProvider[]> {
  const configuredProviders = readConfiguredProviders(options.daemonConfig);
  const providerEntries = await options.providerSnapshotManager.listProviders({
    cwd: options.cwd,
    wait: true,
  });
  const enabledEntries = providerEntries.filter((entry) => entry.enabled);
  const modelEntries = enabledEntries.filter((entry) => (entry.models?.length ?? 0) > 0);
  const entriesByProvider = new Map(enabledEntries.map((entry) => [entry.provider, entry]));
  const providers: StructuredGenerationProvider[] = [];

  if (configuredProviders.length > 0) {
    for (const configured of configuredProviders) {
      const resolvedConfigured = resolveConfiguredCandidate(
        configured,
        modelEntries,
        entriesByProvider,
      );
      if (resolvedConfigured) {
        providers.push(resolvedConfigured);
      }
    }
    return dedupeProviders(providers);
  }

  const currentSelection = resolveCurrentSelectionForMetadata(
    options.currentSelection,
    modelEntries,
    entriesByProvider,
  );
  if (currentSelection) {
    providers.push(currentSelection);
  }

  const orderedEntries = orderEntriesPreferringProvider(
    modelEntries,
    currentSelection?.provider ?? options.currentSelection?.provider ?? null,
  );
  for (const entry of orderedEntries) {
    const allowedModels = resolveAllowedProviderModels(entry);
    for (const model of allowedModels) {
      const thinkingOptionId = selectLightweightThinkingOptionId(model);
      providers.push({
        provider: entry.provider,
        model: model.id,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      });
    }
  }

  return dedupeProviders(providers);
}

function orderEntriesPreferringProvider(
  entries: readonly ProviderSnapshotEntry[],
  preferredProvider: string | null | undefined,
): ProviderSnapshotEntry[] {
  const normalized = preferredProvider?.trim();
  if (!normalized) {
    return [...entries];
  }
  const preferred: ProviderSnapshotEntry[] = [];
  const rest: ProviderSnapshotEntry[] = [];
  for (const entry of entries) {
    if (entry.provider === normalized) {
      preferred.push(entry);
    } else {
      rest.push(entry);
    }
  }
  return [...preferred, ...rest];
}

function resolveCurrentSelectionForMetadata(
  selection: ResolveStructuredGenerationProvidersOptions["currentSelection"],
  readyEntries: readonly ProviderSnapshotEntry[],
  entriesByProvider: ReadonlyMap<AgentProvider, ProviderSnapshotEntry>,
): StructuredGenerationProvider | null {
  if (!selection) {
    return null;
  }

  const provider = selection.provider?.trim();
  if (!provider) {
    return null;
  }

  const explicitModel = selection.model?.trim();
  const topLevelEntry = entriesByProvider.get(provider);

  if (explicitModel) {
    if (topLevelEntry) {
      const modelDef = findProviderModelDefinition(topLevelEntry, explicitModel);
      const thinkingOptionId = selectLightweightThinkingOptionId(modelDef);
      return {
        provider,
        model: modelDef?.id ?? explicitModel,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    }

    const nestedMatch = resolveNestedProviderModel(provider, explicitModel, readyEntries);
    if (nestedMatch) {
      const thinkingOptionId = selectLightweightThinkingOptionId(nestedMatch.model);
      return {
        provider: nestedMatch.provider,
        model: nestedMatch.model.id,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    }

    // Preserve explicit main-agent selection even if its provider snapshot is currently unavailable.
    return {
      provider,
      model: explicitModel,
    };
  }

  // Provider-only selection with no explicit model: only pick from that provider's allowlist.
  const firstAllowed = resolveAllowedProviderModels(topLevelEntry)[0] ?? null;
  if (!firstAllowed) {
    return null;
  }
  const thinkingOptionId = selectLightweightThinkingOptionId(firstAllowed);
  return {
    provider,
    model: firstAllowed.id,
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}

function resolveConfiguredCandidate(
  candidate: { provider: string; model?: string; thinkingOptionId?: string },
  readyEntries: readonly ProviderSnapshotEntry[],
  entriesByProvider: ReadonlyMap<AgentProvider, ProviderSnapshotEntry>,
): StructuredGenerationProvider | null {
  const provider = candidate.provider.trim();
  if (!provider) {
    return null;
  }

  const topLevelEntry = entriesByProvider.get(provider);
  const configuredModel = candidate.model?.trim();
  if (topLevelEntry) {
    if (configuredModel) {
      return {
        provider,
        model: configuredModel,
        ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
      };
    }

    const model = selectDefaultModel(topLevelEntry.models ?? []);
    const thinkingOptionId = resolveThinkingOptionId(model, candidate.thinkingOptionId);
    return {
      provider,
      ...(model ? { model: model.id } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }

  if (!configuredModel) {
    return {
      provider,
      ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
    };
  }

  const nestedMatch = resolveNestedProviderModel(provider, configuredModel, readyEntries);
  if (!nestedMatch) {
    return {
      provider,
      model: configuredModel,
      ...(candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
    };
  }

  const thinkingOptionId = resolveThinkingOptionId(nestedMatch.model, candidate.thinkingOptionId);
  return {
    provider: nestedMatch.provider,
    model: nestedMatch.model.id,
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
}

function resolveNestedProviderModel(
  providerId: string,
  modelId: string,
  entries: readonly ProviderSnapshotEntry[],
): { provider: AgentProvider; model: AgentModelDefinition } | null {
  const normalizedProviderId = providerId.trim().toLowerCase();
  const normalizedModelId = modelId.trim().toLowerCase();

  for (const entry of entries) {
    for (const model of entry.models ?? []) {
      const modelProviderId = readModelMetadataString(model, "providerId")?.toLowerCase();
      const nestedModelId = readModelMetadataString(model, "modelId")?.toLowerCase();
      if (modelProviderId !== normalizedProviderId) {
        continue;
      }
      if (
        normalizedModelId === model.id.toLowerCase() ||
        normalizedModelId === nestedModelId ||
        model.id.toLowerCase() === `${normalizedProviderId}/${normalizedModelId}`
      ) {
        return { provider: entry.provider, model };
      }
    }
  }

  return null;
}

function readConfiguredProviders(
  daemonConfig: ResolveStructuredGenerationProvidersOptions["daemonConfig"],
): Array<{ provider: string; model?: string; thinkingOptionId?: string }> {
  const metadataGeneration = daemonConfig?.metadataGeneration;
  if (!metadataGeneration || typeof metadataGeneration !== "object") {
    return [];
  }
  const providers = "providers" in metadataGeneration ? metadataGeneration.providers : undefined;
  return Array.isArray(providers) ? providers : [];
}

function selectDefaultModel(models: readonly AgentModelDefinition[]): AgentModelDefinition | null {
  return models.find((model) => model.isDefault) ?? models[0] ?? null;
}

function resolveThinkingOptionId(
  model: AgentModelDefinition | null | undefined,
  preferredThinkingOptionId: string | null | undefined,
): string | undefined {
  if (!model) {
    return undefined;
  }
  if (
    preferredThinkingOptionId &&
    model.thinkingOptions?.some((option) => option.id === preferredThinkingOptionId)
  ) {
    return preferredThinkingOptionId;
  }
  return model.defaultThinkingOptionId;
}

function dedupeProviders(
  providers: readonly StructuredGenerationProvider[],
): StructuredGenerationProvider[] {
  const seen = new Set<string>();
  const deduped: StructuredGenerationProvider[] = [];

  for (const provider of providers) {
    const key = [provider.provider, provider.model ?? "", provider.thinkingOptionId ?? ""].join(
      "\0",
    );
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(provider);
  }

  return deduped;
}

function readModelMetadataString(model: AgentModelDefinition, key: string): string | undefined {
  const value = model.metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
