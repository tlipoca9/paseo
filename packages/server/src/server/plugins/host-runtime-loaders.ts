import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as pluginProviderModule from "@getpaseo/plugin/server/provider";
import type * as pluginUsageModule from "@getpaseo/plugin/server/usage";
import type * as protocolModule from "./plugin-process-protocol.js";

const hostRequire = createRequire(import.meta.url);

function resolveSidecarPath(filename: string): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), filename);
}

function tryResolveSidecar(filename: string): string | null {
  const sidecar = resolveSidecarPath(filename);
  try {
    return hostRequire.resolve(sidecar);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_MODULE_NOT_FOUND")
    ) {
      return null;
    }
    throw error;
  }
}

let cachedAcpRuntime: unknown = null;
let cachedProviderRuntime: typeof pluginProviderModule | null = null;
let cachedUsageRuntime: typeof pluginUsageModule | null = null;
let cachedJsonSchemaCompat: {
  toJsonSchemaCompat: (
    schema: unknown,
    options?: { strictUnions?: boolean; pipeStrategy?: "input" | "output" },
  ) => Record<string, unknown>;
} | null = null;
let cachedProtocolModule: Promise<typeof protocolModule> | null = null;

export function loadAcpRuntime(): unknown {
  if (cachedAcpRuntime !== null) return cachedAcpRuntime;
  const sidecar = tryResolveSidecar("acp-runtime.cjs");
  cachedAcpRuntime = sidecar ? hostRequire(sidecar) : hostRequire("@getpaseo/plugin/server/acp");
  return cachedAcpRuntime;
}

export function loadProviderRuntime(): typeof pluginProviderModule {
  if (cachedProviderRuntime !== null) return cachedProviderRuntime;
  const sidecar = tryResolveSidecar("provider-runtime.cjs");
  cachedProviderRuntime = (
    sidecar ? hostRequire(sidecar) : hostRequire("@getpaseo/plugin/server/provider")
  ) as typeof pluginProviderModule;
  return cachedProviderRuntime;
}

export function loadUsageRuntime(): typeof pluginUsageModule {
  if (cachedUsageRuntime !== null) return cachedUsageRuntime;
  const sidecar = tryResolveSidecar("usage-runtime.cjs");
  cachedUsageRuntime = (
    sidecar ? hostRequire(sidecar) : hostRequire("@getpaseo/plugin/server/usage")
  ) as typeof pluginUsageModule;
  return cachedUsageRuntime;
}

export function loadZodJsonSchemaCompat(): {
  toJsonSchemaCompat: (
    schema: unknown,
    options?: { strictUnions?: boolean; pipeStrategy?: "input" | "output" },
  ) => Record<string, unknown>;
} {
  if (cachedJsonSchemaCompat !== null) return cachedJsonSchemaCompat;
  const sidecar = tryResolveSidecar("zod-json-schema-compat.cjs");
  cachedJsonSchemaCompat = (
    sidecar
      ? hostRequire(sidecar)
      : hostRequire("@modelcontextprotocol/sdk/server/zod-json-schema-compat.js")
  ) as {
    toJsonSchemaCompat: (
      schema: unknown,
      options?: { strictUnions?: boolean; pipeStrategy?: "input" | "output" },
    ) => Record<string, unknown>;
  };
  return cachedJsonSchemaCompat;
}

export function loadPluginProcessProtocol(): Promise<typeof protocolModule> {
  if (cachedProtocolModule !== null) return cachedProtocolModule;
  const sidecar = tryResolveSidecar("plugin-process-protocol.cjs");
  if (sidecar) {
    cachedProtocolModule = Promise.resolve(hostRequire(sidecar) as typeof protocolModule);
    return cachedProtocolModule;
  }
  const fallbackUrl = new URL(
    import.meta.url.endsWith(".ts")
      ? "./plugin-process-protocol.ts"
      : "./plugin-process-protocol.js",
    import.meta.url,
  ).href;
  cachedProtocolModule = import(fallbackUrl) as Promise<typeof protocolModule>;
  return cachedProtocolModule;
}
