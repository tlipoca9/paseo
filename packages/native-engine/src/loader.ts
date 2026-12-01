import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NativeEngineError } from "./errors.js";
import type { NativeEngineAddon } from "./types.js";

const BINARY_BASE_NAME = "paseo-native-engine";
const ASAR_SEGMENT = "app.asar";
const ASAR_UNPACKED_SEGMENT = "app.asar.unpacked";

export interface ResolveBinaryCandidatesOptions {
  moduleDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  explicitPath?: string;
}

export interface LoadNativeAddonOptions {
  explicitPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

export interface NativeEngineLoadSuccess {
  ok: true;
  addon: NativeEngineAddon;
  binaryPath: string;
}

export interface NativeEngineLoadFailure {
  ok: false;
  error: NativeEngineError;
}

export type NativeEngineLoadResult = NativeEngineLoadSuccess | NativeEngineLoadFailure;

interface LoadAttempt {
  target: string;
  reason: string;
}

let cachedResult: NativeEngineLoadSuccess | null = null;

export function getNativeBinaryFilename(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `${BINARY_BASE_NAME}.${platform}-${arch}.node`;
}

function toUnpackedAsarPath(candidatePath: string): string | null {
  const forwardNeedle = `/${ASAR_SEGMENT}/`;
  if (candidatePath.includes(forwardNeedle)) {
    return candidatePath.replace(forwardNeedle, `/${ASAR_UNPACKED_SEGMENT}/`);
  }
  const backwardNeedle = `\\${ASAR_SEGMENT}\\`;
  if (candidatePath.includes(backwardNeedle)) {
    return candidatePath.replace(backwardNeedle, `\\${ASAR_UNPACKED_SEGMENT}\\`);
  }
  return null;
}

function appendUnique(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

export function resolveNativeBinaryCandidates(
  options: ResolveBinaryCandidatesOptions = {},
): string[] {
  const moduleDir = options.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const filename = getNativeBinaryFilename(platform, arch);

  if (options.explicitPath) {
    return [resolve(options.explicitPath)];
  }

  const candidates: string[] = [];
  const envOverride = process.env.PASEO_NATIVE_ENGINE_PATH;
  if (envOverride) {
    appendUnique(candidates, resolve(envOverride));
  }

  // Compiled dist/loader.js -> dist/native/<filename>
  const distSibling = join(moduleDir, "native", filename);
  // Source src/loader.ts (Vitest/tsx) -> ../dist/native/<filename>
  const fromSource = join(moduleDir, "..", "dist", "native", filename);

  for (const baseCandidate of [distSibling, fromSource]) {
    const unpacked = toUnpackedAsarPath(baseCandidate);
    if (unpacked) {
      appendUnique(candidates, unpacked);
    }
    appendUnique(candidates, baseCandidate);
  }

  return candidates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNativeEngineAddon(value: unknown): value is NativeEngineAddon {
  return (
    isRecord(value) &&
    typeof value.getEngineInfo === "function" &&
    typeof value.NativeEngineHandle === "function" &&
    typeof value.gitStatus === "function" &&
    typeof value.gitLog === "function" &&
    typeof value.gitDiff === "function" &&
    typeof value.highlightFile === "function" &&
    typeof value.highlightDiffLines === "function"
  );
}

function formatAttemptError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildUnavailableError(
  attempts: LoadAttempt[],
  platform: NodeJS.Platform,
  arch: string,
): NativeEngineError {
  const lines = attempts.map((attempt) => `- ${attempt.target}: ${attempt.reason}`);
  const summary = [
    `Native workspace engine binary unavailable for ${platform}-${arch} (Node ${process.version}, N-API ${process.versions.napi ?? "unknown"}, ABI ${process.versions.modules ?? "unknown"}).`,
    "Load attempts:",
    ...(lines.length > 0 ? lines : ["- (no candidate paths)"]),
  ].join("\n");
  return new NativeEngineError("NATIVE_ADDON_UNAVAILABLE", summary, {
    detail: lines.join("; "),
  });
}

export function tryLoadNativeEngineAddon(
  options: LoadNativeAddonOptions = {},
): NativeEngineLoadResult {
  const usesDefaults =
    options.explicitPath === undefined &&
    options.platform === undefined &&
    options.arch === undefined &&
    !process.env.PASEO_NATIVE_ENGINE_PATH;

  if (usesDefaults && cachedResult) {
    return cachedResult;
  }

  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const candidates = resolveNativeBinaryCandidates({
    explicitPath: options.explicitPath,
    platform,
    arch,
  });
  const requireFromHere = createRequire(import.meta.url);
  const attempts: LoadAttempt[] = [];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      attempts.push({ target: candidate, reason: "file not found" });
      continue;
    }
    try {
      const loaded: unknown = requireFromHere(candidate);
      if (!isNativeEngineAddon(loaded)) {
        attempts.push({
          target: candidate,
          reason: "loaded module missing expected NativeEngineAddon exports",
        });
        continue;
      }
      const success: NativeEngineLoadSuccess = {
        ok: true,
        addon: loaded,
        binaryPath: candidate,
      };
      if (usesDefaults) {
        cachedResult = success;
      }
      return success;
    } catch (error) {
      attempts.push({ target: candidate, reason: formatAttemptError(error) });
    }
  }

  return {
    ok: false,
    error: buildUnavailableError(attempts, platform, arch),
  };
}

export function loadNativeEngineAddon(options: LoadNativeAddonOptions = {}): NativeEngineAddon {
  const loaded = tryLoadNativeEngineAddon(options);
  if (!loaded.ok) {
    throw loaded.error;
  }
  return loaded.addon;
}
