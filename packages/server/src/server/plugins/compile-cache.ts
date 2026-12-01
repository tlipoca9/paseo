import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import { z, ZodError } from "zod";
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../private-files.js";
import { CLIENT_HOST_MODULES, SERVER_HOST_MODULES } from "./compiler-esbuild.js";
import { PluginManifestSchema, type PluginManifest } from "./manifest.js";
import { PLUGIN_SDK_SPECIFIERS } from "./plugin-sdk-specifiers.js";

export const COMPILE_CACHE_FORMAT_VERSION = 1;
export const DEFAULT_COMPILE_CACHE_MAX_BYTES = 128 * 1024 * 1024;

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const INDEX_FILENAME = "index.json";
const ENTRIES_DIRNAME = "entries";
const META_FILENAME = "meta.json";
const CLIENT_BUNDLE_FILENAME = "client.cjs";
const SERVER_BUNDLE_FILENAME = "server.cjs";
const SERVER_BYTECODE_FILENAME = "server.v8cache";

const ROOT_PROBE_FILENAMES = [
  "index.client.ts",
  "index.client.tsx",
  "index.server.ts",
  "index.server.tsx",
  "package.json",
  "tsconfig.json",
] as const;

const ROOT_CONFIG_FILENAMES = ["package.json", "tsconfig.json"] as const;

export interface CompileMerkleFileEntry {
  path: string;
  contentHash: string;
}

export interface CompileMerkleProbeEntry {
  name: string;
  exists: boolean;
}

export interface CompileMerkleInput {
  daemonVersion: string;
  sdkBoundaryFingerprint: string;
  runtimeAbiVersion: string;
  builtinId: string | null;
  manifestHash: string;
  rootProbes: readonly CompileMerkleProbeEntry[];
  files: readonly CompileMerkleFileEntry[];
}

export interface RuntimeAbiEnvironment {
  modules?: string;
  v8?: string;
  electron?: string;
  arch?: string;
}

export interface CompileCacheIndexEntry {
  merkleHash: string;
  sizeBytes: number;
  createdAt: number;
  lastAccessedAt: number;
  accessSeq: number;
}

export interface SelectLruEvictionsInput {
  entries: readonly CompileCacheIndexEntry[];
  maxBytes: number;
  pinnedHashes?: ReadonlySet<string>;
}

export interface ContentAddressedCompileCacheOptions {
  cacheDirectory: string;
  maxBytes?: number;
  clock?: () => number;
  runtimeAbiVersion?: string;
  sdkBoundaryFingerprint?: string;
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

export interface CompileCacheStoreInput extends CompileCacheLookupKey {
  artifact: CompileCacheArtifact;
  dependencyFiles: readonly string[];
}

export interface CompileCacheIndexSnapshot {
  entryCount: number;
  totalBytes: number;
  entries: CompileCacheIndexEntry[];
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
    formatVersion: z.literal(COMPILE_CACHE_FORMAT_VERSION),
    merkleHash: z.string().regex(HEX_SHA256),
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

const DirectoryDependencyPointerSchema = z
  .object({
    merkleHash: z.string().regex(HEX_SHA256),
    dependencyFiles: z.array(z.string()),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

const CacheIndexEntrySchema = z
  .object({
    merkleHash: z.string().regex(HEX_SHA256),
    sizeBytes: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    lastAccessedAt: z.number().int().nonnegative(),
    accessSeq: z.number().int().nonnegative(),
  })
  .strict();

const CompileCacheIndexSchema = z
  .object({
    formatVersion: z.literal(COMPILE_CACHE_FORMAT_VERSION),
    nextAccessSeq: z.number().int().nonnegative(),
    entries: z.record(z.string(), CacheIndexEntrySchema),
    directories: z.record(z.string(), DirectoryDependencyPointerSchema),
  })
  .strict();

type CompileCacheIndex = z.infer<typeof CompileCacheIndexSchema>;

class CorruptCacheEntryError extends Error {
  constructor(
    public readonly merkleHash: string,
    message: string,
  ) {
    super(message);
    this.name = "CorruptCacheEntryError";
  }
}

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

function isRecoverableCacheError(error: unknown): boolean {
  if (
    error instanceof CorruptCacheEntryError ||
    error instanceof SyntaxError ||
    error instanceof ZodError
  ) {
    return true;
  }
  const code = getErrnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function isContainsPath(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function toPosixRelative(directory: string, target: string): string {
  return path.relative(directory, target).split(path.sep).join("/");
}

function isNativeAddonFile(filePath: string): boolean {
  return /\.node$/i.test(filePath);
}

function emptyIndex(): CompileCacheIndex {
  return {
    formatVersion: COMPILE_CACHE_FORMAT_VERSION,
    nextAccessSeq: 0,
    entries: {},
    directories: {},
  };
}

function directoryPointerKey(canonicalDirectory: string, builtinId: string | null): string {
  return sha256Hex(`${canonicalDirectory}\0${builtinId ?? ""}`);
}

export function getRuntimeAbiVersion(env: RuntimeAbiEnvironment = {}): string {
  const modules = env.modules ?? process.versions.modules ?? "";
  const v8 = env.v8 ?? process.versions.v8 ?? "";
  const electron = env.electron ?? process.versions.electron ?? "";
  const arch = env.arch ?? process.arch;
  return `abi:modules=${modules}:v8=${v8}:electron=${electron}:arch=${arch}`;
}

let cachedSdkBoundaryFingerprint: string | null = null;

export function getSdkBoundaryFingerprint(): string {
  if (cachedSdkBoundaryFingerprint !== null) return cachedSdkBoundaryFingerprint;
  const payload = JSON.stringify({
    formatVersion: COMPILE_CACHE_FORMAT_VERSION,
    sdkSpecifiers: [...PLUGIN_SDK_SPECIFIERS],
    serverHostModules: [...SERVER_HOST_MODULES],
    clientHostModules: [...CLIENT_HOST_MODULES],
  });
  cachedSdkBoundaryFingerprint = sha256Hex(payload);
  return cachedSdkBoundaryFingerprint;
}

function normalizeMerkleFiles(files: readonly CompileMerkleFileEntry[]): CompileMerkleFileEntry[] {
  const byPath = new Map<string, string>();
  for (const entry of files) {
    const existing = byPath.get(entry.path);
    if (existing !== undefined && existing !== entry.contentHash) {
      throw new Error(`Conflicting content hashes for dependency path: ${entry.path}`);
    }
    byPath.set(entry.path, entry.contentHash);
  }
  const paths = [...byPath.keys()].sort(compareLexical);
  return paths.map((entryPath) => ({ path: entryPath, contentHash: byPath.get(entryPath)! }));
}

function foldMerkleTree(leaves: readonly string[]): string {
  let level = [...leaves];
  while (level.length > 1) {
    const nextLevel: string[] = [];
    for (let index = 0; index < level.length; index += 2) {
      const left = level[index]!;
      const right = level[index + 1];
      if (right !== undefined) {
        nextLevel.push(sha256Hex(`node\0${left}\0${right}`));
      } else {
        nextLevel.push(sha256Hex(`node:odd\0${left}`));
      }
    }
    level = nextLevel;
  }
  return level[0]!;
}

export function computeCompileMerkleHash(input: CompileMerkleInput): string {
  const sortedProbes = [...input.rootProbes].sort((left, right) =>
    compareLexical(left.name, right.name),
  );
  const sortedFiles = normalizeMerkleFiles(input.files);

  const metaLeaf = sha256Hex(
    `leaf:meta\0${JSON.stringify({
      formatVersion: COMPILE_CACHE_FORMAT_VERSION,
      daemonVersion: input.daemonVersion,
      sdkBoundaryFingerprint: input.sdkBoundaryFingerprint,
      runtimeAbiVersion: input.runtimeAbiVersion,
      builtinId: input.builtinId,
      manifestHash: input.manifestHash,
      rootProbes: sortedProbes,
    })}`,
  );

  const fileLeaves = sortedFiles.map((entry) =>
    sha256Hex(`leaf:file\0${entry.path}\0${entry.contentHash}`),
  );

  return foldMerkleTree([metaLeaf, ...fileLeaves]);
}

export function selectLruEvictions(input: SelectLruEvictionsInput): string[] {
  let totalBytes = 0;
  for (const entry of input.entries) {
    totalBytes += entry.sizeBytes;
  }
  if (totalBytes <= input.maxBytes) return [];

  const pinned = input.pinnedHashes;
  const candidates = input.entries
    .filter((entry) => !pinned?.has(entry.merkleHash))
    .sort((left, right) => {
      if (left.lastAccessedAt !== right.lastAccessedAt) {
        return left.lastAccessedAt - right.lastAccessedAt;
      }
      if (left.accessSeq !== right.accessSeq) {
        return left.accessSeq - right.accessSeq;
      }
      return compareLexical(left.merkleHash, right.merkleHash);
    });

  const evicted: string[] = [];
  for (const candidate of candidates) {
    if (totalBytes <= input.maxBytes) break;
    evicted.push(candidate.merkleHash);
    totalBytes -= candidate.sizeBytes;
  }
  return evicted;
}

function normalizeDependencyPath(
  filePath: string,
  originalDirectory: string,
  canonicalDirectory: string,
): string {
  const resolved = path.resolve(filePath);
  if (isContainsPath(originalDirectory, resolved)) {
    return path.join(canonicalDirectory, path.relative(originalDirectory, resolved));
  }
  return resolved;
}

function encodeTargetKey(canonicalPath: string, canonicalDirectory: string): string {
  if (isNativeAddonFile(canonicalPath)) return `native:${canonicalPath}`;
  if (isContainsPath(canonicalDirectory, canonicalPath)) {
    return `rel:${toPosixRelative(canonicalDirectory, canonicalPath)}`;
  }
  return `ext:${canonicalPath}`;
}

function encodeDependencyLeafPath(
  lexicalPath: string,
  canonicalPath: string,
  canonicalDirectory: string,
): string {
  const targetKey = encodeTargetKey(canonicalPath, canonicalDirectory);
  if (lexicalPath !== canonicalPath && isContainsPath(canonicalDirectory, lexicalPath)) {
    return `link:${toPosixRelative(canonicalDirectory, lexicalPath)}->${targetKey}`;
  }
  return targetKey;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

async function writeFileAtomic(filePath: string, data: string | Uint8Array): Promise<void> {
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}`,
  );
  try {
    await writeFile(temporaryPath, data, { mode: PRIVATE_FILE_MODE });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export class ContentAddressedCompileCache {
  readonly cacheDirectory: string;
  readonly maxBytes: number;
  private readonly entriesDirectory: string;
  private readonly indexPath: string;
  private readonly clock: () => number;
  private readonly runtimeAbiVersion: string;
  private readonly sdkBoundaryFingerprint: string;
  private readonly indexLock = pLimit(1);
  private directoriesReady = false;

  constructor(options: ContentAddressedCompileCacheOptions) {
    this.cacheDirectory = path.resolve(options.cacheDirectory);
    this.entriesDirectory = path.join(this.cacheDirectory, ENTRIES_DIRNAME);
    this.indexPath = path.join(this.cacheDirectory, INDEX_FILENAME);
    this.maxBytes = options.maxBytes ?? DEFAULT_COMPILE_CACHE_MAX_BYTES;
    this.clock = options.clock ?? Date.now;
    this.runtimeAbiVersion = options.runtimeAbiVersion ?? getRuntimeAbiVersion();
    this.sdkBoundaryFingerprint = options.sdkBoundaryFingerprint ?? getSdkBoundaryFingerprint();
  }

  async get(key: CompileCacheLookupKey): Promise<CompileCacheArtifact | null> {
    const canonicalDirectory = await this.resolveExistingDirectory(key.directory);
    if (canonicalDirectory === null) return null;

    const index = await this.readIndexOrHeal();
    const pointerKey = directoryPointerKey(canonicalDirectory, key.builtinId ?? null);
    const pointer = index.directories[pointerKey];
    if (!pointer) return null;

    const merkleHash = await this.computeDirectoryMerkleHash({
      originalDirectory: path.resolve(key.directory),
      canonicalDirectory,
      daemonVersion: key.daemonVersion,
      builtinId: key.builtinId ?? null,
      dependencyFiles: pointer.dependencyFiles,
    });
    if (merkleHash === null) return null;
    if (!Object.hasOwn(index.entries, merkleHash)) return null;

    const entryDir = path.join(this.entriesDirectory, merkleHash);
    try {
      const artifact = await this.readVerifiedEntry(entryDir, merkleHash);
      await this.touchEntry(merkleHash, pointerKey, pointer.dependencyFiles);
      return artifact;
    } catch (error) {
      if (!isRecoverableCacheError(error)) throw error;
      await this.evictCorruptEntry(merkleHash);
      return null;
    }
  }

  async put(input: CompileCacheStoreInput): Promise<string> {
    await this.ensureCacheDirectories();
    const originalDirectory = path.resolve(input.directory);
    const canonicalDirectory = await realpath(originalDirectory);
    const normalizedDependencies = [
      ...new Set(
        input.dependencyFiles.map((filePath) =>
          normalizeDependencyPath(filePath, originalDirectory, canonicalDirectory),
        ),
      ),
    ].sort(compareLexical);

    const merkleHash = await this.computeDirectoryMerkleHash({
      originalDirectory,
      canonicalDirectory,
      daemonVersion: input.daemonVersion,
      builtinId: input.builtinId ?? null,
      dependencyFiles: normalizedDependencies,
    });
    if (merkleHash === null) {
      throw new Error(`Cannot compute compile cache hash for directory: ${input.directory}`);
    }

    const sizeBytes = await this.writeEntryAtomically(merkleHash, input.artifact);
    const pointerKey = directoryPointerKey(canonicalDirectory, input.builtinId ?? null);

    await this.indexLock(async () => {
      const index = await this.readIndexOrHeal();
      const now = Math.max(0, Math.trunc(this.clock()));
      index.nextAccessSeq += 1;
      const existing = index.entries[merkleHash];
      index.entries[merkleHash] = {
        merkleHash,
        sizeBytes,
        createdAt: existing?.createdAt ?? now,
        lastAccessedAt: now,
        accessSeq: index.nextAccessSeq,
      };
      index.directories[pointerKey] = {
        merkleHash,
        dependencyFiles: normalizedDependencies,
        updatedAt: now,
      };
      const evictedHashes = selectLruEvictions({
        entries: Object.values(index.entries),
        maxBytes: this.maxBytes,
        pinnedHashes: new Set([merkleHash]),
      });
      if (evictedHashes.length > 0) {
        const evictedSet = new Set(evictedHashes);
        await Promise.all(
          evictedHashes.map((hash) =>
            rm(path.join(this.entriesDirectory, hash), { recursive: true, force: true }),
          ),
        );
        for (const hash of evictedHashes) {
          delete index.entries[hash];
        }
        for (const [dirKey, pointer] of Object.entries(index.directories)) {
          if (evictedSet.has(pointer.merkleHash)) {
            delete index.directories[dirKey];
          }
        }
      }
      await writeFileAtomic(this.indexPath, JSON.stringify(index));
    });

    return merkleHash;
  }

  async inspectIndex(): Promise<CompileCacheIndexSnapshot> {
    const index = await this.readIndexOrHeal();
    const entries = Object.values(index.entries);
    let totalBytes = 0;
    for (const entry of entries) {
      totalBytes += entry.sizeBytes;
    }
    return {
      entryCount: entries.length,
      totalBytes,
      entries,
    };
  }

  private async ensureCacheDirectories(): Promise<void> {
    if (this.directoriesReady) return;
    await mkdir(this.entriesDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    this.directoriesReady = true;
  }

  private async resolveExistingDirectory(directory: string): Promise<string | null> {
    try {
      return await realpath(path.resolve(directory));
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
  }

  private async computeDirectoryMerkleHash(input: {
    originalDirectory: string;
    canonicalDirectory: string;
    daemonVersion: string;
    builtinId: string | null;
    dependencyFiles: readonly string[];
  }): Promise<string | null> {
    const manifestPath = path.join(input.canonicalDirectory, "paseo-plugin.json");
    let manifestBytes: Buffer;
    try {
      manifestBytes = await readFile(manifestPath);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
      throw error;
    }
    const manifestHash = sha256Hex(manifestBytes);

    const probeResults = await Promise.all(
      ROOT_PROBE_FILENAMES.map(async (name) => ({
        name,
        exists: await fileExists(path.join(input.canonicalDirectory, name)),
      })),
    );

    const filePaths = new Set<string>(
      input.dependencyFiles.map((filePath) =>
        normalizeDependencyPath(filePath, input.originalDirectory, input.canonicalDirectory),
      ),
    );
    filePaths.add(manifestPath);
    for (const configName of ROOT_CONFIG_FILENAMES) {
      const probe = probeResults.find((entry) => entry.name === configName);
      if (probe?.exists) {
        filePaths.add(path.join(input.canonicalDirectory, configName));
      }
    }

    const hashedEntries: CompileMerkleFileEntry[] = [];
    const results = await Promise.all(
      [...filePaths].map(async (lexicalPath) => {
        try {
          const [canonicalPath, content] = await Promise.all([
            realpath(lexicalPath),
            readFile(lexicalPath),
          ]);
          return {
            path: encodeDependencyLeafPath(lexicalPath, canonicalPath, input.canonicalDirectory),
            contentHash: sha256Hex(content),
          };
        } catch (error) {
          const code = getErrnoCode(error);
          if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
          throw error;
        }
      }),
    );

    for (const entry of results) {
      if (entry === null) return null;
      hashedEntries.push(entry);
    }

    return computeCompileMerkleHash({
      daemonVersion: input.daemonVersion,
      sdkBoundaryFingerprint: this.sdkBoundaryFingerprint,
      runtimeAbiVersion: this.runtimeAbiVersion,
      builtinId: input.builtinId,
      manifestHash,
      rootProbes: probeResults,
      files: hashedEntries,
    });
  }

  private async readIndexOrHeal(): Promise<CompileCacheIndex> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      return CompileCacheIndexSchema.parse(JSON.parse(raw));
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === "ENOENT") return emptyIndex();
      if (error instanceof SyntaxError || error instanceof ZodError) {
        await rm(this.indexPath, { force: true });
        return emptyIndex();
      }
      throw error;
    }
  }

  private async readVerifiedEntry(
    entryDir: string,
    expectedHash: string,
  ): Promise<CompileCacheArtifact> {
    const rawMeta = await readFile(path.join(entryDir, META_FILENAME), "utf8");
    const meta: CachedEntryMeta = CachedEntryMetaSchema.parse(JSON.parse(rawMeta));
    if (meta.merkleHash !== expectedHash) {
      throw new CorruptCacheEntryError(expectedHash, "Cache entry hash mismatch");
    }
    if ((meta.clientBundleHash === null) !== (meta.files.clientBundle === null)) {
      throw new CorruptCacheEntryError(expectedHash, "Cache entry clientBundleHash mismatch");
    }
    if (
      meta.clientBundleHash !== null &&
      meta.files.clientBundle !== null &&
      meta.clientBundleHash !== meta.files.clientBundle.sha256
    ) {
      throw new CorruptCacheEntryError(
        expectedHash,
        "Cache entry clientBundleHash digest mismatch",
      );
    }

    const [clientBundle, serverBundle, serverBytecode] = await Promise.all([
      meta.files.clientBundle
        ? this.readVerifiedUtf8File(entryDir, meta.files.clientBundle, expectedHash)
        : Promise.resolve(null),
      meta.files.serverBundle
        ? this.readVerifiedUtf8File(entryDir, meta.files.serverBundle, expectedHash)
        : Promise.resolve(null),
      meta.files.serverBytecode
        ? this.readVerifiedBinaryFile(entryDir, meta.files.serverBytecode, expectedHash)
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

  private async readVerifiedUtf8File(
    entryDir: string,
    descriptor: { filename: string; sha256: string; bytes: number },
    merkleHash: string,
  ): Promise<string> {
    const bytes = await readFile(path.join(entryDir, descriptor.filename));
    if (bytes.byteLength !== descriptor.bytes || sha256Hex(bytes) !== descriptor.sha256) {
      throw new CorruptCacheEntryError(merkleHash, `Corrupt cache artifact ${descriptor.filename}`);
    }
    return bytes.toString("utf8");
  }

  private async readVerifiedBinaryFile(
    entryDir: string,
    descriptor: { filename: string; sha256: string; bytes: number },
    merkleHash: string,
  ): Promise<Uint8Array> {
    const bytes = await readFile(path.join(entryDir, descriptor.filename));
    if (bytes.byteLength !== descriptor.bytes || sha256Hex(bytes) !== descriptor.sha256) {
      throw new CorruptCacheEntryError(merkleHash, `Corrupt cache artifact ${descriptor.filename}`);
    }
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private async writeEntryAtomically(
    merkleHash: string,
    artifact: CompileCacheArtifact,
  ): Promise<number> {
    const entryDir = path.join(this.entriesDirectory, merkleHash);
    const stagingDir = path.join(
      this.entriesDirectory,
      `.tmp-${merkleHash}-${process.pid}-${randomUUID()}`,
    );
    await mkdir(stagingDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

    try {
      const clientBytes =
        artifact.clientBundle !== null ? Buffer.from(artifact.clientBundle, "utf8") : null;
      const serverBytes =
        artifact.serverBundle !== null ? Buffer.from(artifact.serverBundle, "utf8") : null;
      const bytecodeBytes = artifact.serverBytecode;

      const meta: CachedEntryMeta = {
        formatVersion: COMPILE_CACHE_FORMAT_VERSION,
        merkleHash,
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

      await this.commitStagingDirectory(stagingDir, entryDir);

      return (
        metaBytes.byteLength +
        (clientBytes?.byteLength ?? 0) +
        (serverBytes?.byteLength ?? 0) +
        (bytecodeBytes?.byteLength ?? 0)
      );
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true });
      throw error;
    }
  }

  private async commitStagingDirectory(stagingDir: string, entryDir: string): Promise<void> {
    try {
      await rename(stagingDir, entryDir);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") {
        throw error;
      }
      // Replace any stale or previously corrupted directory with the freshly verified staging tree.
      await rm(entryDir, { recursive: true, force: true });
      await rename(stagingDir, entryDir);
    }
  }

  private async touchEntry(
    merkleHash: string,
    pointerKey: string,
    dependencyFiles: readonly string[],
  ): Promise<void> {
    await this.indexLock(async () => {
      const index = await this.readIndexOrHeal();
      const entry = index.entries[merkleHash];
      if (!entry) return;
      const now = Math.max(0, Math.trunc(this.clock()));
      index.nextAccessSeq += 1;
      entry.lastAccessedAt = now;
      entry.accessSeq = index.nextAccessSeq;
      index.directories[pointerKey] = {
        merkleHash,
        dependencyFiles: [...dependencyFiles],
        updatedAt: now,
      };
      await writeFileAtomic(this.indexPath, JSON.stringify(index));
    });
  }

  private async evictCorruptEntry(merkleHash: string): Promise<void> {
    await rm(path.join(this.entriesDirectory, merkleHash), { recursive: true, force: true });
    await this.indexLock(async () => {
      const index = await this.readIndexOrHeal();
      let changed = false;
      if (Object.hasOwn(index.entries, merkleHash)) {
        delete index.entries[merkleHash];
        changed = true;
      }
      for (const [dirKey, pointer] of Object.entries(index.directories)) {
        if (pointer.merkleHash === merkleHash) {
          delete index.directories[dirKey];
          changed = true;
        }
      }
      if (changed) {
        await this.ensureCacheDirectories();
        await writeFileAtomic(this.indexPath, JSON.stringify(index));
      }
    });
  }
}
