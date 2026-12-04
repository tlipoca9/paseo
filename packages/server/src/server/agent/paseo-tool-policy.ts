import type {
  ProviderPaseoToolsExposure,
  ProviderPaseoToolsPolicy,
} from "@getpaseo/protocol/provider-config";

interface ProviderPaseoToolSettings {
  paseoTools?: ProviderPaseoToolsPolicy;
}

// Antigravity (`agy` 1.5.24+) injects session-scoped ACP MCP tools eagerly ahead of
// global ~/.gemini MCP servers and skills. Exposing all ~66 built-in Paseo tools directly
// (~37 KB) crowds out global MCP servers and skills under prompt-budget truncation, so
// Antigravity defaults to the compact meta-tool proxy unless explicitly overridden.
const DEFAULT_COMPACT_PASEO_TOOL_PROVIDERS = new Set<string>(["antigravity"]);

export function resolvePaseoToolPolicy(
  providerId: string,
  providerSettings: Readonly<Record<string, ProviderPaseoToolSettings>> | undefined,
): ProviderPaseoToolsPolicy | undefined {
  return providerSettings?.[providerId]?.paseoTools;
}

export function resolveEffectivePaseoToolPolicy(
  adapterProviderId: string,
  policy: ProviderPaseoToolsPolicy | undefined,
): ProviderPaseoToolsPolicy | undefined {
  if (policy?.enabled === false || policy?.exposure !== undefined) {
    return policy;
  }
  if (DEFAULT_COMPACT_PASEO_TOOL_PROVIDERS.has(adapterProviderId)) {
    return { ...policy, exposure: "compact" };
  }
  return policy;
}

export function resolvePaseoToolExposure(
  policy: ProviderPaseoToolsPolicy | undefined,
): ProviderPaseoToolsExposure {
  return policy?.exposure ?? "full";
}

export function isPaseoToolEnabled(
  policy: ProviderPaseoToolsPolicy | undefined,
  toolName: string,
): boolean {
  if (toolName === "speak") {
    return true;
  }
  if (!isPaseoToolPolicyEnabled(policy)) {
    return false;
  }
  return !policy?.disabledTools?.includes(toolName);
}

export function isPaseoToolPolicyEnabled(policy: ProviderPaseoToolsPolicy | undefined): boolean {
  return policy?.enabled !== false;
}
