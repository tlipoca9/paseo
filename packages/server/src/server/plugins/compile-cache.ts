import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z, ZodError } from "zod";
import { writeFileAtomic } from "../atomic-file.js";
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../private-files.js";
import { CLIENT_HOST_MODULES, SERVER_HOST_MODULES } from "./compiler-esbuild.js";
import { PluginManifestSchema, type PluginManifest } from "./manifest.js";
import { PLUGIN_SDK_SPECIFIERS } from "./plugin-sdk-specifiers.js";

export const COMPILE_CACHE_SCHEMA_VERSION = 2;
export const DEFAULT_COMPILE_CACHE_MAX_BYTES = 128 * 1024 * 1024;

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const ENTRIES_DIRNAME = "entries";
const POINTERS_DIRNAME = "pointers";
const META_FILENAME = "meta.json";
const CLIENT_BUNDLE_FILENAME = "client.js";
const SERVER_BUNDLE_FILENAME = "server.js";
const SERVER_BYTECODE_FILENAME = "server.bytecode";

export const ROOT_PROBE_FILENAMES = [
  "index.client.ts",
  "index.client.tsx",
  "index.server.ts",
  "index.server.tsx",
  "package.json",
  "paseo-plugin.json",
  "tsconfig.json",
] as const;

export const ROOT_CONFIG_FILENAMES = [
  "package.json",
  "paseo-plugin.json",
  "tsconfig.json",
] as const;

export interface CompileCacheRootProbe {
  name: string;
  exists: boolean;
  realpath: string | null;
}

export interface CompileCacheDependencyEntry {
  relPath: string;
  realpath: string;
  contentSha256: string;
}

export interface CompileCacheKeyInput {
  daemonVersion: string;
  compilerVersion: string;
  builtinId: string | null;
  sdkBoundaryHash: string;
  compileRuntimeAbiVersion: string;
  manifest: unknown;
  rootProbes: readonly CompileCacheRootProbe[];
  dependencies: readonly CompileCacheDependencyEntry[];
}

export interface RuntimeAbiEnvironment {
  modules?: string;
  v8?: string;
  electron?: string;
  arch?: string;
}

export interface ContentAddressedCompileCacheOptions {
  cacheDirectory: string;
  maxBytes?: number;
  clock?: () => number;
  runtimeAbiVersion?: string;
  sdkBoundaryFingerprint?: string;
  compilerVersion?: string;
}

export interface CompileCacheLookupKey {
  directory: string;
  daemonVersion: string;
  builtinId?: string;
}

export interface CompileCacheArtifact {
  manifest: PluginManifest;
  clientBundle: string | null;
  clientBundleHash: string | null;
  serverBundle: string | null;
  serverBytecode: Uint8Array | null;
  hasNativeAddon: boolean;
}

export interface CompileCacheVerifiedInputs {
  rootProbes: readonly CompileCacheRootProbe[];
  dependencies: readonly CompileCacheDependencyEntry[];
}

export interface CompileCacheStoreInput extends CompileCacheLookupKey {
  artifact: CompileCacheArtifact;
  dependencyFiles: readonly string[];
  verifiedInputs?: CompileCacheVerifiedInputs;
}

export interface CompileCacheInspectionEntry {
  cacheKey: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface CompileCacheInspectionSnapshot {
  entryCount: number;
  totalBytes: number;
  entries: CompileCacheInspectionEntry[];
}

const ArtifactFileDescriptorSchema = z
  .object({
    filename: z.string().min(1),
    sha256: z.string().regex(HEX_SHA256),
    bytes: z.number().int().nonnegative(),
  })
  .strict();

const CachedEntryMetaSchema = z
  .object({
    schemaVersion: z.literal(COMPILE_CACHE_SCHEMA_VERSION),
    cacheKey: z.string().regex(HEX_SHA256),
    manifest: PluginManifestSchema,
    clientBundleHash: z.string().regex(HEX_SHA256).nullable(),
    hasNativeAddon: z.boolean(),
    files: z
      .object({
        clientBundle: ArtifactFileDescriptorSchema.nullable(),
        serverBundle: ArtifactFileDescriptorSchema.nullable(),
        serverBytecode: ArtifactFileDescriptorSchema.nullable(),
      })
      .strict(),
  })
  .strict();

type CachedEntryMeta = z.infer<typeof CachedEntryMetaSchema>;

const RootProbeSchema = z
  .object({
    name: z.string().min(1),
    exists: z.boolean(),
    realpath: z.string().nullable(),
  })
  .strict();

const TargetPointerSchema = z
  .object({
    schemaVersion: z.literal(COMPILE_CACHE_SCHEMA_VERSION),
    cacheKey: z.string().regex(HEX_SHA256),
    dependencyFiles: z.array(z.string()),
    rootProbes: z.array(RootProbeSchema),
  })
  .strict();

type TargetPointer = z.infer<typeof TargetPointerSchema>;

class CorruptCacheEntryError extends Error {
  constructor(
    public readonly cacheKey: string,
    message: string,
  ) {
    super(message);
    this.name = "CorruptCacheEntryError";
  }
}

const nodeRequire = createRequire(import.meta.url);
let cachedSdkBoundaryFingerprint: string | null = null;
let cachedCompilerVersion: string | null = null;

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function compareLexical(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function getErrnoCode(error: unknown): string | null {
  if (!(error instanceof Error) || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

function isMissingFileError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function isRecoverableCorruptError(error: unknown): boolean {
  return (
    error instanceof CorruptCacheEntryError ||
    error instanceof SyntaxError ||
    error instanceof ZodError
  );
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => compareLexical(left, right));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

function targetPointerHash(canonicalDirectory: string, builtinId: string | null): string {
  return sha256Hex(`${canonicalDirectory}\0${builtinId ?? ""}`);
}

export function toDependencyRelPath(canonicalDirectory: string, filePath: string): string {
  const relative = path.relative(canonicalDirectory, filePath);
  return relative.split(path.sep).join("/");
}

function normalizeDependencyPath(
  filePath: string,
  originalDirectory: string,
  canonicalDirectory: string,
): string {
  const resolved = path.resolve(filePath);
  const relative = path.relative(originalDirectory, resolved);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return path.join(canonicalDirectory, relative);
  }
  return resolved;
}

export function getRuntimeAbiVersion(env: RuntimeAbiEnvironment = {}): string {
  const modules = env.modules ?? process.versions.modules ?? "";
  const v8 = env.v8 ?? process.versions.v8 ?? "";
  const electron = env.electron ?? process.versions.electron ?? "";
  const arch = env.arch ?? process.arch;
  return `abi:modules=${modules}:v8=${v8}:electron=${electron}:arch=${arch}`;
}

export function getSdkBoundaryFingerprint(): string {
  if (cachedSdkBoundaryFingerprint !== null) return cachedSdkBoundaryFingerprint;
  cachedSdkBoundaryFingerprint = sha256Hex(
    canonicalJson({
      schemaVersion: COMPILE_CACHE_SCHEMA_VERSION,
      sdkSpecifiers: [...PLUGIN_SDK_SPECIFIERS],
      serverHostModules: [...SERVER_HOST_MODULES],
      clientHostModules: [...CLIENT_HOST_MODULES],
    }),
  );
  return cachedSdkBoundaryFingerprint;
}

export function getCompilerVersion(): string {
  if (cachedCompilerVersion !== null) return cachedCompilerVersion;
  try {
    const pkg = nodeRequire("esbuild/package.json") as { version?: unknown };
    const version = typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "unknown";
    cachedCompilerVersion = `esbuild:${version}`;
  } catch {
    cachedCompilerVersion = "esbuild:unknown";
  }
  return cachedCompilerVersion;
}

export async function probePluginRootFiles(
  canonicalDirectory: string,
): Promise<CompileCacheRootProbe[]> {
  const probes = await Promise.all(
    ROOT_PROBE_FILENAMES.map(async (name): Promise<CompileCacheRootProbe> => {
      const targetPath = path.join(canonicalDirectory, name);
      try {
        const info = await stat(targetPath);
        if (!info.isFile()) return { name, exists: false, realpath: null };
        const resolved = await realpath(targetPath);
        return { name, exists: true, realpath: resolved };
      } catch (error) {
        if (isMissingFileError(error)) return { name, exists: false, realpath: null };
        throw error;
      }
    }),
  );
  return probes.sort((left, right) => compareLexical(left.name, right.name));
}

export function computeCompileCacheKey(input: CompileCacheKeyInput): string {
  const sortedProbes = [...input.rootProbes].sort((left, right) =>
    compareLexical(left.name, right.name),
  );
  const dedupedDeps = new Map<string, CompileCacheDependencyEntry>();
  for (const dep of input.dependencies) {
    const mapKey = `${dep.relPath}\0${dep.realpath}`;
    const existing = dedupedDeps.get(mapKey);
    if (existing !== undefined && existing.contentSha256 !== dep.contentSha256) {
      throw new Error(`Conflicting content hashes for dependency: ${dep.relPath}`);
    }
    dedupedDeps.set(mapKey, dep);
  }
  const sortedDependencies = [...dedupedDeps.values()].sort((left, right) => {
    const relOrder = compareLexical(left.relPath, right.relPath);
    if (relOrder !== 0) return relOrder;
    return compareLexical(left.realpath, right.realpath);
  });

  return sha256Hex(
    canonicalJson({
      schemaVersion: COMPILE_CACHE_SCHEMA_VERSION,
      daemonVersion: input.daemonVersion,
      compilerVersion: input.compilerVersion,
      builtinId: input.builtinId,
      sdkBoundaryHash: input.sdkBoundaryHash,
      compileRuntimeAbiVersion: input.compileRuntimeAbiVersion,
      manifest: input.manifest,
      rootProbes: sortedProbes,
      dependencies: sortedDependencies,
    }),
  );
}

export class ContentAddressedCompileCache {
  readonly cacheDirectory: string;
  readonly maxBytes: number;
  private readonly entriesDirectory: string;
  private readonly pointersDirectory: string;
  private readonly clock: () => number;
  private readonly runtimeAbiVersion: string;
  private readonly sdkBoundaryFingerprint: string;
  private readonly compilerVersion: string;
  private directoriesReady = false;

  constructor(options: ContentAddressedCompileCacheOptions) {
    this.cacheDirectory = path.resolve(options.cacheDirectory);
    this.entriesDirectory = path.join(this.cacheDirectory, ENTRIES_DIRNAME);
    this.pointersDirectory = path.join(this.cacheDirectory, POINTERS_DIRNAME);
    this.maxBytes = options.maxBytes ?? DEFAULT_COMPILE_CACHE_MAX_BYTES;
    this.clock = options.clock ?? Date.now;
    this.runtimeAbiVersion = options.runtimeAbiVersion ?? getRuntimeAbiVersion();
    this.sdkBoundaryFingerprint = options.sdkBoundaryFingerprint ?? getSdkBoundaryFingerprint();
    this.compilerVersion = options.compilerVersion ?? getCompilerVersion();
  }

  async get(key: CompileCacheLookupKey): Promise<CompileCacheArtifact | null> {
    const canonicalDirectory = await this.resolveExistingDirectory(key.directory);
    if (canonicalDirectory === null) return null;

    const pointerPath = path.join(
      this.pointersDirectory,
      `${targetPointerHash(canonicalDirectory, key.builtinId ?? null)}.json`,
    );
    const pointer = await this.readPointer(pointerPath);
    if (!pointer) return null;

    const snapshot = await this.hashDirectoryInputs({
      originalDirectory: path.resolve(key.directory),
      canonicalDirectory,
      dependencyFiles: pointer.dependencyFiles,
    });
    if (!snapshot) return null;

    const cacheKey = computeCompileCacheKey({
      daemonVersion: key.daemonVersion,
      compilerVersion: this.compilerVersion,
      builtinId: key.builtinId ?? null,
      sdkBoundaryHash: this.sdkBoundaryFingerprint,
      compileRuntimeAbiVersion: this.runtimeAbiVersion,
      manifest: snapshot.manifest,
      rootProbes: snapshot.rootProbes,
      dependencies: snapshot.dependencies,
    });

    const entryDir = path.join(this.entriesDirectory, cacheKey);
    const metaPath = path.join(entryDir, META_FILENAME);
    let rawMeta: string;
    try {
      rawMeta = await readFile(metaPath, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }

    try {
      const artifact = await this.readVerifiedEntry(entryDir, rawMeta, cacheKey);
      const now = new Date(Math.max(0, Math.trunc(this.clock())));
      await utimes(metaPath, now, now).catch(() => undefined);
      return artifact;
    } catch (error) {
      if (isMissingFileError(error) || isRecoverableCorruptError(error)) {
        await rm(entryDir, { recursive: true, force: true }).catch(() => undefined);
        return null;
      }
      throw error;
    }
  }

  async put(input: CompileCacheStoreInput): Promise<string> {
    await this.ensureCacheDirectories();
    const originalDirectory = path.resolve(input.directory);
    const canonicalDirectory = await realpath(originalDirectory);

    let rootProbes: readonly CompileCacheRootProbe[];
    let dependencies: readonly CompileCacheDependencyEntry[];
    let manifest: unknown;
    let storedDependencyFiles: string[];

    if (input.verifiedInputs) {
      rootProbes = input.verifiedInputs.rootProbes;
      dependencies = input.verifiedInputs.dependencies;
      manifest = input.artifact.manifest;
      storedDependencyFiles = [
        ...new Set(
          input.verifiedInputs.dependencies.map((dep) =>
            path.resolve(canonicalDirectory, dep.relPath),
          ),
        ),
      ].sort(compareLexical);
    } else {
      storedDependencyFiles = [
        ...new Set(
          input.dependencyFiles.map((filePath) =>
            normalizeDependencyPath(filePath, originalDirectory, canonicalDirectory),
          ),
        ),
      ].sort(compareLexical);
      const hashed = await this.hashDirectoryInputs({
        originalDirectory,
        canonicalDirectory,
        dependencyFiles: storedDependencyFiles,
      });
      if (!hashed) {
        throw new Error(`Cannot compute compile cache key for directory: ${input.directory}`);
      }
      rootProbes = hashed.rootProbes;
      dependencies = hashed.dependencies;
      manifest = hashed.manifest;
    }

    const cacheKey = computeCompileCacheKey({
      daemonVersion: input.daemonVersion,
      compilerVersion: this.compilerVersion,
      builtinId: input.builtinId ?? null,
      sdkBoundaryHash: this.sdkBoundaryFingerprint,
      compileRuntimeAbiVersion: this.runtimeAbiVersion,
      manifest,
      rootProbes,
      dependencies,
    });

    await this.writeEntryAtomically(cacheKey, input.artifact);

    const pointer: TargetPointer = {
      schemaVersion: COMPILE_CACHE_SCHEMA_VERSION,
      cacheKey,
      dependencyFiles: storedDependencyFiles,
      rootProbes: [...rootProbes].sort((left, right) => compareLexical(left.name, right.name)),
    };
    const pointerPath = path.join(
      this.pointersDirectory,
      `${targetPointerHash(canonicalDirectory, input.builtinId ?? null)}.json`,
    );
    await writeFileAtomic(pointerPath, JSON.stringify(pointer));

    await this.pruneToBudget(cacheKey);
    return cacheKey;
  }

  async inspectCache(): Promise<CompileCacheInspectionSnapshot> {
    const entries = await this.scanEntries();
    let totalBytes = 0;
    for (const entry of entries) totalBytes += entry.sizeBytes;
    return {
      entryCount: entries.length,
      totalBytes,
      entries,
    };
  }

  private async ensureCacheDirectories(): Promise<void> {
    if (this.directoriesReady) return;
    await Promise.all([
      mkdir(this.entriesDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE }),
      mkdir(this.pointersDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE }),
    ]);
    this.directoriesReady = true;
  }

  private async resolveExistingDirectory(directory: string): Promise<string | null> {
    try {
      return await realpath(path.resolve(directory));
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
  }

  private async readPointer(pointerPath: string): Promise<TargetPointer | null> {
    try {
      const raw = await readFile(pointerPath, "utf8");
      return TargetPointerSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (isMissingFileError(error)) return null;
      if (error instanceof SyntaxError || error instanceof ZodError) {
        await rm(pointerPath, { force: true }).catch(() => undefined);
        return null;
      }
      throw error;
    }
  }

  private async hashDirectoryInputs(input: {
    originalDirectory: string;
    canonicalDirectory: string;
    dependencyFiles: readonly string[];
  }): Promise<{
    manifest: PluginManifest;
    rootProbes: CompileCacheRootProbe[];
    dependencies: CompileCacheDependencyEntry[];
  } | null> {
    const manifestPath = path.join(input.canonicalDirectory, "paseo-plugin.json");
    let manifest: PluginManifest;
    try {
      const rawManifest = await readFile(manifestPath, "utf8");
      manifest = PluginManifestSchema.parse(JSON.parse(rawManifest));
    } catch (error) {
      if (isMissingFileError(error) || error instanceof SyntaxError || error instanceof ZodError) {
        return null;
      }
      throw error;
    }

    const rootProbes = await probePluginRootFiles(input.canonicalDirectory);
    const filePaths = new Set<string>(
      input.dependencyFiles.map((filePath) =>
        normalizeDependencyPath(filePath, input.originalDirectory, input.canonicalDirectory),
      ),
    );
    filePaths.add(manifestPath);
    for (const configName of ROOT_CONFIG_FILENAMES) {
      const probe = rootProbes.find((entry) => entry.name === configName);
      if (probe?.exists) {
        filePaths.add(path.join(input.canonicalDirectory, configName));
      }
    }

    const hashed = await Promise.all(
      [...filePaths].map(async (lexicalPath): Promise<CompileCacheDependencyEntry | null> => {
        try {
          const [resolvedPath, bytes] = await Promise.all([
            realpath(lexicalPath),
            readFile(lexicalPath),
          ]);
          return {
            relPath: toDependencyRelPath(input.canonicalDirectory, lexicalPath),
            realpath: resolvedPath,
            contentSha256: sha256Hex(bytes),
          };
        } catch (error) {
          if (isMissingFileError(error)) return null;
          throw error;
        }
      }),
    );

    const dependencies: CompileCacheDependencyEntry[] = [];
    for (const entry of hashed) {
      if (entry === null) return null;
      dependencies.push(entry);
    }

    return { manifest, rootProbes, dependencies };
  }

  private async readVerifiedEntry(
    entryDir: string,
    rawMeta: string,
    expectedKey: string,
  ): Promise<CompileCacheArtifact> {
    const meta: CachedEntryMeta = CachedEntryMetaSchema.parse(JSON.parse(rawMeta));
    if (meta.cacheKey !== expectedKey) {
      throw new CorruptCacheEntryError(expectedKey, "Cache entry key mismatch");
    }
    if ((meta.clientBundleHash === null) !== (meta.files.clientBundle === null)) {
      throw new CorruptCacheEntryError(expectedKey, "Cache entry clientBundleHash mismatch");
    }
    if (
      meta.clientBundleHash !== null &&
      meta.files.clientBundle !== null &&
      meta.clientBundleHash !== meta.files.clientBundle.sha256
    ) {
      throw new CorruptCacheEntryError(expectedKey, "Cache entry clientBundleHash digest mismatch");
    }

    const [clientBundle, serverBundle, serverBytecode] = await Promise.all([
      meta.files.clientBundle
        ? this.readVerifiedFile(entryDir, meta.files.clientBundle, expectedKey).then((b) =>
            b.toString("utf8"),
          )
        : Promise.resolve(null),
      meta.files.serverBundle
        ? this.readVerifiedFile(entryDir, meta.files.serverBundle, expectedKey).then((b) =>
            b.toString("utf8"),
          )
        : Promise.resolve(null),
      meta.files.serverBytecode
        ? this.readVerifiedFile(entryDir, meta.files.serverBytecode, expectedKey).then(
            (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
          )
        : Promise.resolve(null),
    ]);

    return {
      manifest: meta.manifest,
      clientBundle,
      clientBundleHash: meta.clientBundleHash,
      serverBundle,
      serverBytecode,
      hasNativeAddon: meta.hasNativeAddon,
    };
  }

  private async readVerifiedFile(
    entryDir: string,
    descriptor: { filename: string; sha256: string; bytes: number },
    cacheKey: string,
  ): Promise<Buffer> {
    const bytes = await readFile(path.join(entryDir, descriptor.filename));
    if (bytes.byteLength !== descriptor.bytes || sha256Hex(bytes) !== descriptor.sha256) {
      throw new CorruptCacheEntryError(cacheKey, `Corrupt cache artifact ${descriptor.filename}`);
    }
    return bytes;
  }

  private async writeEntryAtomically(
    cacheKey: string,
    artifact: CompileCacheArtifact,
  ): Promise<void> {
    const entryDir = path.join(this.entriesDirectory, cacheKey);
    const stagingDir = path.join(
      this.entriesDirectory,
      `.tmp-${cacheKey}-${process.pid}-${randomUUID()}`,
    );
    await mkdir(stagingDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

    try {
      const clientBytes =
        artifact.clientBundle !== null ? Buffer.from(artifact.clientBundle, "utf8") : null;
      const serverBytes =
        artifact.serverBundle !== null ? Buffer.from(artifact.serverBundle, "utf8") : null;
      const bytecodeBytes = artifact.serverBytecode;

      const meta: CachedEntryMeta = {
        schemaVersion: COMPILE_CACHE_SCHEMA_VERSION,
        cacheKey,
        manifest: artifact.manifest,
        clientBundleHash: artifact.clientBundleHash,
        hasNativeAddon: artifact.hasNativeAddon,
        files: {
          clientBundle: clientBytes
            ? {
                filename: CLIENT_BUNDLE_FILENAME,
                sha256: sha256Hex(clientBytes),
                bytes: clientBytes.byteLength,
              }
            : null,
          serverBundle: serverBytes
            ? {
                filename: SERVER_BUNDLE_FILENAME,
                sha256: sha256Hex(serverBytes),
                bytes: serverBytes.byteLength,
              }
            : null,
          serverBytecode: bytecodeBytes
            ? {
                filename: SERVER_BYTECODE_FILENAME,
                sha256: sha256Hex(bytecodeBytes),
                bytes: bytecodeBytes.byteLength,
              }
            : null,
        },
      };
      const metaBytes = Buffer.from(JSON.stringify(meta), "utf8");

      const writes: Promise<void>[] = [
        writeFile(path.join(stagingDir, META_FILENAME), metaBytes, { mode: PRIVATE_FILE_MODE }),
      ];
      if (clientBytes) {
        writes.push(
          writeFile(path.join(stagingDir, CLIENT_BUNDLE_FILENAME), clientBytes, {
            mode: PRIVATE_FILE_MODE,
          }),
        );
      }
      if (serverBytes) {
        writes.push(
          writeFile(path.join(stagingDir, SERVER_BUNDLE_FILENAME), serverBytes, {
            mode: PRIVATE_FILE_MODE,
          }),
        );
      }
      if (bytecodeBytes) {
        writes.push(
          writeFile(path.join(stagingDir, SERVER_BYTECODE_FILENAME), bytecodeBytes, {
            mode: PRIVATE_FILE_MODE,
          }),
        );
      }
      await Promise.all(writes);

      const now = new Date(Math.max(0, Math.trunc(this.clock())));
      await utimes(path.join(stagingDir, META_FILENAME), now, now).catch(() => undefined);

      try {
        await rename(stagingDir, entryDir);
      } catch (error) {
        const code = getErrnoCode(error);
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") {
          throw error;
        }
        // Concurrent identical-key put succeeded first: keep existing dir idempotently unless missing meta.json.
        const existingMetaPath = path.join(entryDir, META_FILENAME);
        const existingOk = await stat(existingMetaPath).then(
          (info) => info.isFile(),
          () => false,
        );
        if (existingOk) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          await utimes(existingMetaPath, now, now).catch(() => undefined);
        } else {
          await rm(entryDir, { recursive: true, force: true });
          await rename(stagingDir, entryDir);
        }
      }
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async scanEntries(): Promise<CompileCacheInspectionEntry[]> {
    let dirNames: string[];
    try {
      dirNames = await readdir(this.entriesDirectory);
    } catch (error) {
      if (isMissingFileError(error)) return [];
      throw error;
    }

    const entries: CompileCacheInspectionEntry[] = [];
    await Promise.all(
      dirNames
        .filter((name) => !name.startsWith("."))
        .map(async (cacheKey) => {
          const entryDir = path.join(this.entriesDirectory, cacheKey);
          const metaPath = path.join(entryDir, META_FILENAME);
          try {
            const [metaStat, rawMeta] = await Promise.all([
              stat(metaPath),
              readFile(metaPath, "utf8"),
            ]);
            const meta = CachedEntryMetaSchema.parse(JSON.parse(rawMeta));
            const sizeBytes =
              metaStat.size +
              (meta.files.clientBundle?.bytes ?? 0) +
              (meta.files.serverBundle?.bytes ?? 0) +
              (meta.files.serverBytecode?.bytes ?? 0);
            entries.push({ cacheKey, sizeBytes, mtimeMs: metaStat.mtimeMs });
          } catch (error) {
            if (isMissingFileError(error)) return;
            if (isRecoverableCorruptError(error)) {
              await rm(entryDir, { recursive: true, force: true }).catch(() => undefined);
            }
          }
        }),
    );

    return entries.sort((left, right) => {
      if (left.mtimeMs !== right.mtimeMs) return left.mtimeMs - right.mtimeMs;
      return compareLexical(left.cacheKey, right.cacheKey);
    });
  }

  private async pruneToBudget(pinnedKey: string): Promise<void> {
    const entries = await this.scanEntries();
    let totalBytes = 0;
    for (const entry of entries) totalBytes += entry.sizeBytes;
    if (totalBytes <= this.maxBytes) return;

    const toEvict: string[] = [];
    for (const entry of entries) {
      if (totalBytes <= this.maxBytes) break;
      if (entry.cacheKey === pinnedKey) continue;
      toEvict.push(entry.cacheKey);
      totalBytes -= entry.sizeBytes;
    }
    if (toEvict.length === 0) return;
    await Promise.all(
      toEvict.map((cacheKey) =>
        rm(path.join(this.entriesDirectory, cacheKey), { recursive: true, force: true }).catch(
          () => undefined,
        ),
      ),
    );
  }
}
