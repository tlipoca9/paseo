import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { pluginHookRegistry } from "@getpaseo/plugin/internal/lifecycle";
import { PluginIdSchema, PluginRequirementsSchema } from "@getpaseo/protocol/messages";
import { validatePluginRequirements } from "@getpaseo/protocol/plugin-requirements";

export const PLUGIN_RUNTIME_ISOLATIONS = ["shared", "process"] as const;
export type PluginRuntimeIsolation = (typeof PLUGIN_RUNTIME_ISOLATIONS)[number];
export type PluginHookName = keyof typeof pluginHookRegistry;

export type ParsedPluginActivationEvent =
  | { kind: "startup" }
  | { kind: "hook"; name: PluginHookName }
  | { kind: "rpc"; method: string }
  | { kind: "provider"; providerId: string }
  | { kind: "usageSource"; sourceId: string };

export interface ResolvedPluginRuntimeConfig {
  isolation: PluginRuntimeIsolation;
  activationEvents: readonly ParsedPluginActivationEvent[];
  activatesOnStartup: boolean;
  idleUnloadMs: number | null;
}

const MANIFEST_FILENAME = "paseo-plugin.json";
const ACTIVATION_EVENT_TARGET = /^[a-z][a-z0-9._-]*$/;

function isPluginHookName(name: string): name is PluginHookName {
  return Object.hasOwn(pluginHookRegistry, name);
}

export function parsePluginActivationEvent(raw: string): ParsedPluginActivationEvent | null {
  if (raw === "onStartup") return { kind: "startup" };
  const separator = raw.indexOf(":");
  if (separator === -1) return null;
  const prefix = raw.slice(0, separator);
  const target = raw.slice(separator + 1);
  if (prefix === "onHook") {
    if (!isPluginHookName(target)) return null;
    return { kind: "hook", name: target };
  }
  if (!ACTIVATION_EVENT_TARGET.test(target)) return null;
  if (prefix === "onRpc") return { kind: "rpc", method: target };
  if (prefix === "onProvider") return { kind: "provider", providerId: target };
  if (prefix === "onUsageSource") return { kind: "usageSource", sourceId: target };
  return null;
}

const PluginActivationEventSchema = z
  .string()
  .refine(
    (value) => parsePluginActivationEvent(value) !== null,
    "Expected onStartup or an onHook:/onRpc:/onProvider:/onUsageSource: activation event",
  );

const PluginRuntimeSchema = z
  .object({
    isolation: z.enum(PLUGIN_RUNTIME_ISOLATIONS).optional(),
    activationEvents: z.array(PluginActivationEventSchema).min(1).optional(),
    idleUnloadMs: z.number().int().positive().optional(),
  })
  .strict();

const PluginBuildCommandSchema = z
  .array(z.string().refine((argument) => argument.trim().length > 0))
  .min(1);
// Manifest asset paths use forward slashes and stay inside the plugin package.
const PluginAssetPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value === value.trim() &&
      !value.startsWith("/") &&
      !/[\\:?#\p{Cc}]/u.test(value) &&
      !value.split("/").includes("..") &&
      !value.endsWith("/") &&
      value.split("/").at(-1) !== ".",
    "Expected a relative file path inside the plugin package",
  );
export const PluginManifestSchema = z.object({
  id: PluginIdSchema,
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
  icon: PluginAssetPathSchema.refine(
    (value) => /\.png$/i.test(value),
    "Expected a relative path to a PNG",
  ).optional(),
  media: z.array(z.union([PluginAssetPathSchema, z.url({ protocol: /^https$/ })])).optional(),
  // A misspelled requirement must not silently disable compatibility checks.
  requirements: PluginRequirementsSchema.strict().optional(),
  build: z.array(PluginBuildCommandSchema).min(1).optional(),
  // A misspelled runtime option must not silently change isolation or activation semantics.
  runtime: PluginRuntimeSchema.optional(),
});

export type PluginRuntimeManifest = z.infer<typeof PluginRuntimeSchema>;
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export function resolvePluginRuntimeConfig(
  runtime: PluginRuntimeManifest | undefined,
): ResolvedPluginRuntimeConfig {
  const isolation: PluginRuntimeIsolation = runtime?.isolation ?? "shared";
  const rawEvents = runtime?.activationEvents;
  const activationEvents: ParsedPluginActivationEvent[] = [];
  if (rawEvents) {
    for (const raw of rawEvents) {
      const parsed = parsePluginActivationEvent(raw);
      if (!parsed) throw new Error(`Invalid plugin activation event: ${raw}`);
      activationEvents.push(parsed);
    }
  } else {
    activationEvents.push({ kind: "startup" });
  }
  const activatesOnStartup = activationEvents.some((event) => event.kind === "startup");
  const idleUnloadMs = activatesOnStartup ? null : (runtime?.idleUnloadMs ?? null);
  return { isolation, activationEvents, activatesOnStartup, idleUnloadMs };
}

export async function readPluginManifest(directory: string): Promise<PluginManifest> {
  const manifestPath = path.join(directory, MANIFEST_FILENAME);
  const info = await stat(manifestPath).catch(() => null);
  if (!info?.isFile()) throw new Error(`Plugin manifest is missing: ${manifestPath}`);
  const manifest = PluginManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
  validatePluginRequirements(manifest.requirements);
  return manifest;
}
