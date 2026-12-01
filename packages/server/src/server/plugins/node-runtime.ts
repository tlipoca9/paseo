import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import semver from "semver";
import { z } from "zod";
import { getRuntimeAbiVersion } from "./compile-cache.js";

export const MIN_SHARED_HOST_NODE_VERSION = "22.16.0";
export const SHARED_PLUGIN_HOST_BUNDLE_FILENAME = "shared-plugin-host.mjs";
/**
 * Keep the shared plugin host's young-generation nursery compact so 4+ isolated compartments
 * stay well under the < 35 MB pure-Node RSS budget while off-heap Uint8Array binary frames keep
 * full zero-copy streaming throughput.
 */
export const SHARED_HOST_V8_EXEC_ARGV = ["--max-semi-space-size=1"] as const;

const execFileAsync = promisify(execFile);
const NODE_PROBE_TIMEOUT_MS = 2_000;
const UNIX_FALLBACK_NODE_PATHS = [
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "/usr/bin/node",
] as const;

const ASAR_SEGMENT_PATTERN = /(^|[\\/])app\.asar([\\/]|$)/;

const NodeProbeOutputSchema = z.object({
  node: z.string().min(1),
  modules: z.string(),
  v8: z.string(),
  electron: z.string(),
  arch: z.string().min(1),
});

export type SharedHostRuntimeKind = "node" | "electron";

export interface NodeBinaryProbeResult {
  nodeVersion: string;
  electronVersion: string;
  runtimeAbiVersion: string;
}

export interface SharedHostRuntimePort {
  readonly isElectron: boolean;
  readonly currentExecPath: string;
  readonly currentNodeVersion: string;
  readonly currentRuntimeAbiVersion: string;
  readonly modulePath: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  fileExists(filePath: string): Promise<boolean>;
  probeNodeBinary(candidatePath: string): Promise<NodeBinaryProbeResult | null>;
}

export interface SharedHostLaunchSpec {
  kind: SharedHostRuntimeKind;
  execPath: string;
  entryPath: string;
  execArgv: string[];
  nodeVersion: string | null;
  runtimeAbiVersion: string | null;
}

export function isAsarArchivePath(filePath: string): boolean {
  return ASAR_SEGMENT_PATTERN.test(filePath);
}

export function rewriteAsarToUnpacked(filePath: string): string {
  return filePath.replace(ASAR_SEGMENT_PATTERN, "$1app.asar.unpacked$2");
}

export function buildSharedHostEnv(
  baseEnv: NodeJS.ProcessEnv,
  kind: SharedHostRuntimeKind,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (kind === "node") {
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    return env;
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

function isCompatibleNodeVersion(version: string): boolean {
  const coerced = semver.valid(version) ?? semver.coerce(version)?.version;
  if (!coerced) return false;
  return semver.gte(coerced, MIN_SHARED_HOST_NODE_VERSION);
}

function resolveTypeScriptLoaderExecArgv(modulePath: string): string[] {
  const loaderPath = path.resolve(
    path.dirname(modulePath),
    "../../terminal/terminal-ts-loader.mjs",
  );
  const loaderUrl = pathToFileURL(loaderPath).href;
  const importSource = [
    'import { register } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
  ].join(" ");
  return [
    "--experimental-strip-types",
    "--import",
    `data:text/javascript,${encodeURIComponent(importSource)}`,
  ];
}

interface EntryResolution {
  pureNodeEntryPath: string | null;
  fallbackEntryPath: string;
  execArgv: string[];
}

async function resolveEntryPaths(port: SharedHostRuntimePort): Promise<EntryResolution> {
  const moduleDir = path.dirname(port.modulePath);
  if (port.modulePath.endsWith(".ts")) {
    const sourceEntry = path.join(moduleDir, "shared-host-process.ts");
    const execArgv = [
      ...SHARED_HOST_V8_EXEC_ARGV,
      ...resolveTypeScriptLoaderExecArgv(port.modulePath),
    ];
    return {
      pureNodeEntryPath: isAsarArchivePath(sourceEntry) ? null : sourceEntry,
      fallbackEntryPath: sourceEntry,
      execArgv,
    };
  }

  const bundleRelative = path.resolve(
    moduleDir,
    "..",
    "..",
    "plugin-shared-host",
    SHARED_PLUGIN_HOST_BUNDLE_FILENAME,
  );
  const unpackedBundle = rewriteAsarToUnpacked(bundleRelative);
  const regularEntry = path.join(moduleDir, "shared-host-process.js");

  if (!isAsarArchivePath(unpackedBundle) && (await port.fileExists(unpackedBundle))) {
    return {
      pureNodeEntryPath: unpackedBundle,
      fallbackEntryPath: unpackedBundle,
      execArgv: [...SHARED_HOST_V8_EXEC_ARGV],
    };
  }

  if (!isAsarArchivePath(bundleRelative) && (await port.fileExists(bundleRelative))) {
    return {
      pureNodeEntryPath: bundleRelative,
      fallbackEntryPath: bundleRelative,
      execArgv: [...SHARED_HOST_V8_EXEC_ARGV],
    };
  }

  return {
    pureNodeEntryPath: isAsarArchivePath(regularEntry) ? null : regularEntry,
    fallbackEntryPath: regularEntry,
    execArgv: [...SHARED_HOST_V8_EXEC_ARGV],
  };
}

async function collectNodeCandidates(port: SharedHostRuntimePort): Promise<string[]> {
  const executableName = port.platform === "win32" ? "node.exe" : "node";
  const pathDelimiter = port.platform === "win32" ? ";" : ":";
  const rawPath = port.env.PATH ?? "";
  const rawCandidates: string[] = [];
  const seen = new Set<string>();

  function queueCandidate(candidate: string): void {
    if (!candidate || candidate === port.currentExecPath || seen.has(candidate)) return;
    seen.add(candidate);
    rawCandidates.push(candidate);
  }

  for (const segment of rawPath.split(pathDelimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    queueCandidate(path.join(trimmed, executableName));
  }

  if (port.platform !== "win32") {
    for (const fallback of UNIX_FALLBACK_NODE_PATHS) {
      queueCandidate(fallback);
    }
  }

  const candidates: string[] = [];
  for (const candidate of rawCandidates) {
    if (await port.fileExists(candidate)) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

export async function probeSystemNodeBinary(
  candidatePath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<NodeBinaryProbeResult | null> {
  const probeScript =
    'process.stdout.write(JSON.stringify({node:process.versions.node||"",modules:process.versions.modules||"",v8:process.versions.v8||"",electron:process.versions.electron||"",arch:process.arch}))';
  try {
    const { stdout } = await execFileAsync(candidatePath, ["-e", probeScript], {
      env: buildSharedHostEnv(baseEnv, "node"),
      timeout: NODE_PROBE_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
      windowsHide: true,
    });
    const parsed = NodeProbeOutputSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success) return null;
    const { node, modules, v8, electron, arch } = parsed.data;
    return {
      nodeVersion: node,
      electronVersion: electron,
      runtimeAbiVersion: getRuntimeAbiVersion({ modules, v8, electron, arch }),
    };
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
}

function pathExists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

export function createDefaultSharedHostRuntimePort(
  moduleUrl: string = import.meta.url,
): SharedHostRuntimePort {
  return {
    isElectron:
      typeof process.versions.electron === "string" && process.versions.electron.length > 0,
    currentExecPath: process.execPath,
    currentNodeVersion: process.versions.node,
    currentRuntimeAbiVersion: getRuntimeAbiVersion(),
    modulePath: fileURLToPath(moduleUrl),
    platform: process.platform,
    env: process.env,
    fileExists: pathExists,
    probeNodeBinary: (candidate) => probeSystemNodeBinary(candidate, process.env),
  };
}

export async function resolveSharedHostLaunchSpec(
  port: SharedHostRuntimePort = createDefaultSharedHostRuntimePort(),
): Promise<SharedHostLaunchSpec> {
  const entries = await resolveEntryPaths(port);

  if (
    !port.isElectron &&
    entries.pureNodeEntryPath !== null &&
    isCompatibleNodeVersion(port.currentNodeVersion)
  ) {
    return {
      kind: "node",
      execPath: port.currentExecPath,
      entryPath: entries.pureNodeEntryPath,
      execArgv: entries.execArgv,
      nodeVersion: port.currentNodeVersion,
      runtimeAbiVersion: port.currentRuntimeAbiVersion,
    };
  }

  if (entries.pureNodeEntryPath !== null) {
    const candidates = await collectNodeCandidates(port);
    for (const candidate of candidates) {
      const probe = await port.probeNodeBinary(candidate);
      if (!probe) continue;
      if (probe.electronVersion.length > 0) continue;
      if (!isCompatibleNodeVersion(probe.nodeVersion)) continue;
      return {
        kind: "node",
        execPath: candidate,
        entryPath: entries.pureNodeEntryPath,
        execArgv: entries.execArgv,
        nodeVersion: probe.nodeVersion,
        runtimeAbiVersion: probe.runtimeAbiVersion,
      };
    }
  }

  return {
    kind: port.isElectron ? "electron" : "node",
    execPath: port.currentExecPath,
    entryPath: entries.fallbackEntryPath,
    execArgv: entries.execArgv,
    nodeVersion: port.currentNodeVersion,
    runtimeAbiVersion: port.currentRuntimeAbiVersion,
  };
}
