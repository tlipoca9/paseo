import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import { assertPluginCompatibility } from "@getpaseo/protocol/plugin-requirements";
import {
  probePluginRootFiles,
  ROOT_CONFIG_FILENAMES,
  toDependencyRelPath,
  type CompileCacheDependencyEntry,
  type CompileCacheRootProbe,
  type CompileCacheVerifiedInputs,
} from "./compile-cache.js";
import { createPluginImportReader, type PluginImportKind } from "./compiler-imports.js";
import type { Loader, Metafile, OnResolveResult, Plugin } from "esbuild";
import {
  isPluginClientOnlySdkSpecifier,
  isPluginServerOnlySdkSpecifier,
  PLUGIN_SDK_SPECIFIERS,
} from "./plugin-sdk-specifiers.js";
import { CLIENT_HOST_MODULES, loadEsbuild, SERVER_HOST_MODULES } from "./compiler-esbuild.js";

export const SERVER_BUNDLE_SCRIPT_FILENAME = "paseo-plugin-server.cjs";

const NATIVE_ADDON_LOADER_PACKAGES: ReadonlySet<string> = new Set([
  "node-gyp-build",
  "bindings",
  "node-pre-gyp",
  "@mapbox/node-pre-gyp",
]);

const ONLOAD_LOCAL_FILE_FILTER = /\.(?:[cm]?[jt]sx?|json|svg|css)$/i;

type PluginBuildTarget = "client" | "server";

type PluginModuleLocation = PluginBuildTarget | "shared" | "invalid";

interface FileSnapshot {
  lexicalPath: string;
  realpath: string;
  contentSha256: string;
}

interface TargetCompilationTracker {
  hasNativeAddon: boolean;
  dependencyFiles: Set<string>;
  onLoadInputs: Map<string, FileSnapshot>;
  onLoadCanonicalPaths: Set<string>;
  nonOnLoadPreSnapshots: Map<string, FileSnapshot>;
  cacheable: boolean;
}

interface CompiledTarget {
  code: string;
  hasNativeAddon: boolean;
  dependencyFiles: string[];
  onLoadInputs: FileSnapshot[];
  nonOnLoadPreSnapshots: FileSnapshot[];
  cacheable: boolean;
}

export interface CompiledPluginEntries {
  clientBundle: string | null;
  serverBundle: string | null;
  hasNativeAddon: boolean;
  dependencyFiles: string[];
  onLoadInputs: FileSnapshot[];
  nonOnLoadPreSnapshots: FileSnapshot[];
  cacheable: boolean;
}

export interface CompiledDirectoryPluginBuild {
  manifest: PluginManifest;
  clientBundle: string | null;
  clientBundleHash: string | null;
  serverBundle: string | null;
  serverBytecode: Uint8Array | null;
  hasNativeAddon: boolean;
  dependencyFiles: string[];
  cacheable: boolean;
  cacheInputs: CompileCacheVerifiedInputs;
}

export interface CompileDirectoryBuildOptions {
  compileEntries?: (entryPaths: {
    client: string | null;
    server: string | null;
  }) => Promise<CompiledPluginEntries>;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function inferEsbuildLoader(filePath: string): Loader {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".tsx":
      return "tsx";
    case ".ts":
    case ".mts":
    case ".cts":
      return "ts";
    case ".jsx":
      return "jsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "js";
    case ".json":
      return "json";
    case ".svg":
    case ".css":
      return "text";
    default:
      return "js";
  }
}

async function snapshotExistingFile(lexicalPath: string): Promise<FileSnapshot | null> {
  try {
    const [resolvedPath, bytes] = await Promise.all([realpath(lexicalPath), readFile(lexicalPath)]);
    return {
      lexicalPath,
      realpath: resolvedPath,
      contentSha256: sha256Hex(bytes),
    };
  } catch {
    return null;
  }
}

function snapshotExistingFileSync(lexicalPath: string): FileSnapshot | null {
  try {
    const resolvedPath = realpathSync.native(lexicalPath);
    const bytes = readFileSync(lexicalPath);
    return {
      lexicalPath,
      realpath: resolvedPath,
      contentSha256: sha256Hex(bytes),
    };
  } catch {
    return null;
  }
}

function recordFileSnapshot(
  map: Map<string, FileSnapshot>,
  snapshot: FileSnapshot,
): boolean {
  const existing = map.get(snapshot.lexicalPath);
  if (existing) {
    return (
      existing.realpath === snapshot.realpath &&
      existing.contentSha256 === snapshot.contentSha256
    );
  }
  map.set(snapshot.lexicalPath, snapshot);
  return true;
}

function rootProbesEqual(
  left: readonly CompileCacheRootProbe[],
  right: readonly CompileCacheRootProbe[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.name !== b.name || a.exists !== b.exists || a.realpath !== b.realpath) {
      return false;
    }
  }
  return true;
}

export function hashClientBundle(clientBundle: string): string {
  return createHash("sha256").update(clientBundle).digest("hex");
}

export function createServerBytecodeCache(serverBundle: string): Uint8Array | null {
  const script = new vm.Script(serverBundle, { filename: SERVER_BUNDLE_SCRIPT_FILENAME });
  const cachedData = script.createCachedData();
  if (cachedData.byteLength === 0) return null;
  return new Uint8Array(cachedData);
}

function isNativeAddonPath(filePath: string): boolean {
  const stripped = filePath.split(/[?#]/, 1)[0];
  return /\.node$/i.test(stripped);
}

function isNativeAddonLoaderPackage(specifier: string): boolean {
  return NATIVE_ADDON_LOADER_PACKAGES.has(dependencyName(specifier));
}

function isHostProvidedSpecifier(specifier: string, packageSpecifier: string): boolean {
  return (
    (PLUGIN_SDK_SPECIFIERS as readonly string[]).includes(specifier) ||
    /^(zod|react|react-native|@tanstack\/react-query)(\/|$)/.test(specifier) ||
    isNodeSpecifier(specifier) ||
    packageSpecifier === "@types/node"
  );
}

function nativeAddonDisallowedError(
  owner: PluginBuildTarget | "shared",
  subject: string,
  file: string,
): OnResolveResult {
  return {
    errors: [{ text: `${subject} cannot be used in the plugin ${owner} bundle: ${file}` }],
  };
}

function directoryTarget(filePath: string, pluginDirectory: string): PluginModuleLocation | null {
  const relative = path.relative(pluginDirectory, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return "invalid";
  const segments = relative.split(path.sep);
  if (segments.includes("node_modules")) return null;
  if (segments[0] === "client") return "client";
  if (segments[0] === "server") return "server";
  if (segments[0] === "shared") return "shared";
  if (/^index\.client\.tsx?$/.test(relative)) return "client";
  if (/^index\.server\.tsx?$/.test(relative)) return "server";
  return "invalid";
}

function containsPath(directory: string, filePath: string): boolean {
  const relative = path.relative(directory, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// @types/node can declare builtins newer than the host Node (node:stream/iter on Node 24).
function isNodeSpecifier(specifier: string): boolean {
  return isBuiltin(specifier) || specifier.startsWith("node:") || specifier === "@types/node";
}

function declaredPackage(input: {
  specifier: string;
  kind: PluginImportKind;
  typeOnly: boolean;
}): string {
  const { specifier, kind, typeOnly } = input;
  if (kind === "type-reference") return `@types/${specifier.replace(/^@/, "").replace("/", "__")}`;
  // Declarations load Node's ambient types with `import "node"`.
  if (typeOnly && specifier === "node") return "@types/node";
  return specifier;
}

function dependencyName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}

function findDependencyRoot(
  resolvedPath: string,
  specifier: string,
  pluginDirectory: string,
): string | null {
  const expectedName = dependencyName(specifier);
  const ambientName = `@types/${expectedName.replace(/^@/, "").replace("/", "__")}`;
  let directory = path.dirname(resolvedPath);
  for (;;) {
    const manifestPath = path.join(directory, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
      if (manifest.name === expectedName || manifest.name === ambientName) {
        if (containsPath(pluginDirectory, directory) || containsPath(directory, pluginDirectory)) {
          return null;
        }
        return directory;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function moduleBoundaryError(
  moduleLocation: PluginModuleLocation | null,
  target: PluginBuildTarget | "shared",
  filePath: string,
): OnResolveResult | null {
  if (moduleLocation === "invalid") {
    return {
      errors: [{ text: `Plugin modules belong in client/, server/, or shared/: ${filePath}` }],
    };
  }
  if (moduleLocation === null || moduleLocation === "shared" || moduleLocation === target) {
    return null;
  }
  return {
    errors: [
      {
        text: `${moduleLocation}-only module cannot be imported into the plugin ${target} bundle: ${filePath}`,
      },
    ],
  };
}

function lexicalBoundaryError(
  specifier: string,
  resolveDirectory: string,
  pluginDirectory: string,
  target: PluginBuildTarget | "shared",
): OnResolveResult | null {
  if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) return null;
  const lexicalPath = path.resolve(resolveDirectory, specifier);
  if (containsPath(pluginDirectory, lexicalPath)) {
    return moduleBoundaryError(directoryTarget(lexicalPath, pluginDirectory), target, lexicalPath);
  }
  // Normalize only a containing root alias. Resolving the whole import would erase
  // an authored server/ or client/ location when the final file is a symlink.
  for (let ancestor = path.dirname(lexicalPath); ; ancestor = path.dirname(ancestor)) {
    if (existsSync(ancestor) && realpathSync.native(ancestor) === pluginDirectory) {
      const ownedPath = path.join(pluginDirectory, path.relative(ancestor, lexicalPath));
      return moduleBoundaryError(directoryTarget(ownedPath, pluginDirectory), target, lexicalPath);
    }
    if (path.dirname(ancestor) === ancestor) return null;
  }
}

function createRuntimeBoundaryPlugin(
  target: PluginBuildTarget,
  pluginDirectory: string,
  tracker: TargetCompilationTracker,
): Plugin {
  const boundaryResolution = {};
  const linkedDependencyRoots = new Set<string>();
  const recordNonOnLoad = (filePath: string): void => {
    const snap = snapshotExistingFileSync(filePath);
    if (!snap) {
      tracker.cacheable = false;
      return;
    }
    if (!recordFileSnapshot(tracker.nonOnLoadPreSnapshots, snap)) {
      tracker.cacheable = false;
    }
  };
  return {
    name: `paseo-plugin-${target}-runtime-boundary`,
    setup(buildContext) {
      const checked = new Set<string>();
      const imports = createPluginImportReader(pluginDirectory);
      if (imports.configFile) {
        tracker.dependencyFiles.add(imports.configFile);
        recordNonOnLoad(imports.configFile);
      }
      function resolvedBoundaryError(
        resolvedFile: string,
        specifier: string,
        importer: string,
        owner: PluginBuildTarget | "shared",
      ) {
        const file = realpathSync.native(resolvedFile);
        const location = directoryTarget(file, pluginDirectory);
        if (location === "invalid") {
          if (
            [...linkedDependencyRoots].some(
              (root) => containsPath(root, importer) && containsPath(root, file),
            )
          )
            return null;
          if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) {
            const root = findDependencyRoot(file, specifier, pluginDirectory);
            if (root) {
              linkedDependencyRoots.add(root);
              return null;
            }
          }
        }
        return moduleBoundaryError(location, owner, file);
      }
      async function resolveImportFiles(
        file: string,
        specifier: string,
        kind: PluginImportKind,
        typeOnly: boolean,
      ): Promise<Set<string>> {
        const declaration = imports.resolve(specifier, file, kind);
        const dependencyFiles = new Set<string>();
        if (declaration && (typeOnly || /\.d\.[cm]?ts$/.test(declaration))) {
          dependencyFiles.add(declaration);
          recordNonOnLoad(declaration);
        }
        if (typeOnly && !declaration) {
          throw new Error(`Could not resolve type dependency "${specifier}" imported by ${file}`);
        }
        if (!typeOnly && kind !== "type-reference") {
          const resolution = await buildContext.resolve(specifier, {
            importer: file,
            resolveDir: path.dirname(file),
            kind,
          });
          // esbuild owns missing-runtime errors: erased imports and guarded optional
          // requires are legal. Inspect every dependency that actually resolves.
          if (!resolution.errors.length && !resolution.external && resolution.namespace === "file")
            dependencyFiles.add(realpathSync.native(resolution.path));
        }
        return dependencyFiles;
      }
      async function checkSourceImports(
        sourcePath: string,
        inheritedOwner: PluginBuildTarget | "shared",
      ): Promise<OnResolveResult | null> {
        const file = realpathSync.native(sourcePath);
        tracker.dependencyFiles.add(file);
        const owner =
          directoryTarget(file, pluginDirectory) === "shared" ? "shared" : inheritedOwner;
        const key = `${owner}:${file}`;
        if (checked.has(key) || !/\.[cm]?[jt]sx?$/.test(file)) return null;
        checked.add(key);
        const analysis = imports.read(file);
        if (analysis.hasNativeAddonCall) {
          if (owner !== "server") {
            return nativeAddonDisallowedError(owner, "native addon loader", file);
          }
          tracker.hasNativeAddon = true;
        }
        for (const { specifier, kind, typeOnly } of analysis.imports) {
          const packageSpecifier = declaredPackage({ specifier, kind, typeOnly });
          const error =
            runtimeSpecifierError(specifier, owner, file) ??
            runtimeSpecifierError(packageSpecifier, owner, file) ??
            lexicalBoundaryError(specifier, path.dirname(file), pluginDirectory, owner);
          if (error) return error;
          const isRuntimeNativeReference =
            !typeOnly &&
            owner === "server" &&
            (isNativeAddonPath(specifier) || isNativeAddonLoaderPackage(specifier));
          if (isRuntimeNativeReference) tracker.hasNativeAddon = true;
          // Protocol types are shared host contracts, also exposed by the SDK's peer
          // dependency during development. Erased imports need no plugin-local install;
          // runtime imports still go through normal dependency resolution below.
          if (typeOnly && specifier.startsWith("@getpaseo/protocol/")) continue;
          // Host modules have separately enforced SDK boundaries and need no local installation.
          if (isHostProvidedSpecifier(specifier, packageSpecifier)) continue;
          const dependencyFiles = await resolveImportFiles(file, specifier, kind, typeOnly);
          for (const dependencyFile of dependencyFiles) {
            tracker.dependencyFiles.add(dependencyFile);
            const boundaryError = resolvedBoundaryError(dependencyFile, specifier, file, owner);
            if (boundaryError) return boundaryError;
            const dependencyError = await checkSourceImports(dependencyFile, owner);
            if (dependencyError) return dependencyError;
          }
        }
        return null;
      }
      // Single-read onLoad hook guarantees esbuild compiles the exact bytes hashed for CompileCache.
      buildContext.onLoad({ filter: ONLOAD_LOCAL_FILE_FILTER, namespace: "file" }, async (args) => {
        if (/\.[cm]?[jt]sx?$/i.test(args.path)) {
          const boundaryError = await checkSourceImports(args.path, target);
          if (boundaryError) return boundaryError;
        }
        const contents = await readFile(args.path);
        const canonicalPath = realpathSync.native(args.path);
        const snapshot: FileSnapshot = {
          lexicalPath: args.path,
          realpath: canonicalPath,
          contentSha256: sha256Hex(contents),
        };
        if (!recordFileSnapshot(tracker.onLoadInputs, snapshot)) {
          tracker.cacheable = false;
        }
        tracker.onLoadCanonicalPaths.add(canonicalPath);
        tracker.dependencyFiles.add(args.path);
        tracker.dependencyFiles.add(canonicalPath);
        return {
          contents,
          loader: inferEsbuildLoader(args.path),
          resolveDir: path.dirname(args.path),
        };
      });
      buildContext.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === "entry-point") return null;
        if (args.pluginData === boundaryResolution) return null;
        const importer =
          args.namespace === "file" ? realpathSync.native(args.importer) : args.importer;
        const resolveDir = args.namespace === "file" ? path.dirname(importer) : args.resolveDir;
        const owner = directoryTarget(importer, pluginDirectory) === "shared" ? "shared" : target;
        const specifierError = runtimeSpecifierError(args.path, owner, importer);
        if (specifierError) return specifierError;
        const lexicalError = lexicalBoundaryError(args.path, resolveDir, pluginDirectory, owner);
        if (lexicalError) return lexicalError;
        const resolution = await buildContext.resolve(args.path, {
          importer,
          namespace: args.namespace,
          resolveDir,
          kind: args.kind,
          pluginData: boundaryResolution,
          with: args.with,
        });
        if (
          resolution.errors.length > 0 ||
          resolution.external ||
          resolution.namespace !== "file"
        ) {
          if (owner === "server" && isNativeAddonPath(args.path)) {
            tracker.hasNativeAddon = true;
          }
          return null;
        }
        const boundaryError = resolvedBoundaryError(resolution.path, args.path, importer, owner);
        if (boundaryError) return boundaryError;
        const canonicalPath = realpathSync.native(resolution.path);
        if (isNativeAddonPath(resolution.path) || isNativeAddonPath(canonicalPath)) {
          if (owner !== "server") {
            return {
              errors: [
                {
                  text: `native addon module cannot be imported into the plugin ${owner} bundle: ${resolution.path}`,
                },
              ],
            };
          }
          tracker.hasNativeAddon = true;
          tracker.dependencyFiles.add(resolution.path);
          tracker.dependencyFiles.add(canonicalPath);
          recordNonOnLoad(resolution.path);
          return { path: canonicalPath, external: true };
        }
        return null;
      });
    },
  };
}

function wrapCommonJsBundle(code: string): string {
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${code}\nreturn module.exports;\n})`;
}

function fixHermesInteropLoopBinding(code: string): string {
  // Hermes evaluates esbuild's CommonJS interop getters from a string with
  // the final loop binding, so every named import can resolve to the last export.
  // Bind each key in its own closure while keeping host module getters lazy so
  // enumerating a host namespace (such as react-native) never triggers unrelated getters.
  return code.replaceAll("get: () => from[key]", "get: ((k) => () => from[k])(key)");
}

async function minifyClientBundle(code: string): Promise<string> {
  const { transform } = loadEsbuild();
  // Minify after the loop-binding rewrite. Whitespace minify rewrites the getter
  // this replace matches, and identifier minify can delete the helper entirely.
  const result = await transform(code, {
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    target: "es2020",
    supported: { "async-await": false },
    charset: "ascii",
    legalComments: "inline",
  });
  return result.code;
}

function runtimeSpecifierError(
  specifier: string,
  target: PluginBuildTarget | "shared",
  importer: string,
): OnResolveResult | null {
  let kind: string | null = null;
  if (specifier === "@getpaseo/plugin/client/host") kind = "host-private";
  else if (
    (specifier === "@getpaseo/plugin" ||
      specifier.startsWith("@getpaseo/plugin/") ||
      specifier === "@paseo/plugin" ||
      specifier.startsWith("@paseo/plugin/")) &&
    !(PLUGIN_SDK_SPECIFIERS as readonly string[]).includes(specifier)
  )
    kind = "Unknown SDK";
  else if (target !== "server" && isNativeAddonPath(specifier)) kind = "native addon";
  else if (target !== "server" && isNodeSpecifier(specifier)) kind = "Node";
  else if (target !== "server" && isPluginServerOnlySdkSpecifier(specifier)) kind = "server-only";
  else if (
    target !== "client" &&
    (isPluginClientOnlySdkSpecifier(specifier) ||
      /^((?:@types\/)?react(?:-dom|-native)?|use-sync-external-store|@tanstack\/react-query)(\/|$)/.test(
        specifier,
      ))
  )
    kind = "client-only";
  return kind
    ? {
        errors: [
          {
            text: `${kind} module cannot be imported into the plugin ${target} bundle: ${specifier} imported by ${importer}`,
          },
        ],
      }
    : null;
}

function checkSharedDependencies(inputs: Metafile["inputs"], pluginDirectory: string): void {
  function inputLocation(file: string): PluginModuleLocation | null {
    const absolutePath = path.resolve(pluginDirectory, file);
    // Metafile keys must stay unchanged for graph traversal. Only filesystem
    // inputs have canonical paths; data URLs and external specifiers do not.
    return directoryTarget(
      existsSync(absolutePath) ? realpathSync.native(absolutePath) : absolutePath,
      pluginDirectory,
    );
  }
  const pending = Object.keys(inputs).filter((file) => inputLocation(file) === "shared");
  const visited = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const dependency of inputs[file]?.imports ?? []) {
      const location = dependency.external ? null : inputLocation(dependency.path);
      const error =
        runtimeSpecifierError(dependency.original ?? dependency.path, "shared", file) ??
        (dependency.external
          ? null
          : moduleBoundaryError(
              location === "invalid" ? null : location,
              "shared",
              dependency.path,
            ));
      if (error?.errors?.length) throw new Error(error.errors[0].text);
      if (!dependency.external) pending.push(dependency.path);
    }
  }
}

function collectMetafileDependencies(
  inputs: Metafile["inputs"],
  pluginDirectory: string,
  tracker: TargetCompilationTracker,
): void {
  for (const inputFile of Object.keys(inputs)) {
    const absolutePath = path.resolve(pluginDirectory, inputFile);
    if (!existsSync(absolutePath)) continue;
    const canonicalPath = realpathSync.native(absolutePath);
    if (containsPath(pluginDirectory, absolutePath)) {
      tracker.dependencyFiles.add(absolutePath);
    }
    tracker.dependencyFiles.add(canonicalPath);
    // If esbuild loaded a filesystem input outside our onLoad hook and without a pre-snapshot,
    // fail closed by marking the compilation non-cacheable.
    if (
      !tracker.onLoadInputs.has(absolutePath) &&
      !tracker.onLoadCanonicalPaths.has(canonicalPath) &&
      !tracker.nonOnLoadPreSnapshots.has(absolutePath) &&
      !tracker.nonOnLoadPreSnapshots.has(canonicalPath)
    ) {
      tracker.cacheable = false;
    }
  }
}

async function compileTarget(
  entryPath: string,
  target: PluginBuildTarget,
): Promise<CompiledTarget> {
  const { build } = loadEsbuild();
  // Use native canonical paths throughout: TypeScript expands Windows short names
  // when resolving type references, while the JS realpath implementation retains them.
  const pluginDirectory = realpathSync.native(path.dirname(entryPath));
  const canonicalEntry = realpathSync.native(entryPath);
  const tracker: TargetCompilationTracker = {
    hasNativeAddon: false,
    dependencyFiles: new Set([canonicalEntry]),
    onLoadInputs: new Map(),
    onLoadCanonicalPaths: new Set(),
    nonOnLoadPreSnapshots: new Map(),
    cacheable: true,
  };
  const result = await build({
    // Keep esbuild's resolver independent of the daemon's launch directory.
    absWorkingDir: pluginDirectory,
    entryPoints: [canonicalEntry],
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    loader: { ".svg": "text", ".css": "text" },
    platform: target === "server" ? "node" : "neutral",
    target: target === "server" ? "node20" : "es2020",
    // The neutral platform reads no package.json entry fields, so packages without
    // `exports` would not resolve. Read the same fields as esbuild's browser platform
    // minus `browser`, since the bundle also runs in React Native.
    mainFields: target === "client" ? ["module", "main"] : undefined,
    // Metro lowers async syntax before Hermes sees app code. Plugin client bundles bypass Metro,
    // so apply the same compatibility transform before the app evaluates them from source.
    supported: target === "client" ? { "async-await": false } : undefined,
    external: target === "client" ? CLIENT_HOST_MODULES : SERVER_HOST_MODULES,
    plugins: [createRuntimeBoundaryPlugin(target, pluginDirectory, tracker)],
    metafile: true,
    logLevel: "silent",
    treeShaking: true,
    write: false,
  });
  checkSharedDependencies(result.metafile.inputs, pluginDirectory);
  collectMetafileDependencies(result.metafile.inputs, pluginDirectory, tracker);
  const output = result.outputFiles[0]?.text;
  if (!output) throw new Error(`Plugin ${target} compilation produced no output`);
  const hermesSafe = fixHermesInteropLoopBinding(output);
  let prepared = hermesSafe;
  if (target === "client") prepared = await minifyClientBundle(hermesSafe);
  return {
    code: wrapCommonJsBundle(prepared),
    hasNativeAddon: target === "server" && tracker.hasNativeAddon,
    dependencyFiles: [...tracker.dependencyFiles].sort(),
    onLoadInputs: [...tracker.onLoadInputs.values()],
    nonOnLoadPreSnapshots: [...tracker.nonOnLoadPreSnapshots.values()],
    cacheable: tracker.cacheable,
  };
}

export async function compilePlugin(entryPaths: {
  client: string | null;
  server: string | null;
}): Promise<CompiledPluginEntries> {
  // Settle both targets before rethrowing so the compiler worker has no build
  // left in flight when it replies with an error and can stay warm for reuse.
  const [clientResult, serverResult] = await Promise.allSettled([
    entryPaths.client ? compileTarget(entryPaths.client, "client") : Promise.resolve(null),
    entryPaths.server ? compileTarget(entryPaths.server, "server") : Promise.resolve(null),
  ]);
  if (clientResult.status === "rejected") throw clientResult.reason;
  if (serverResult.status === "rejected") throw serverResult.reason;
  const dependencyFiles = new Set<string>();
  const mergedOnLoad = new Map<string, FileSnapshot>();
  const mergedNonOnLoad = new Map<string, FileSnapshot>();
  let cacheable = true;

  for (const compiled of [clientResult.value, serverResult.value]) {
    if (!compiled) continue;
    if (!compiled.cacheable) cacheable = false;
    for (const file of compiled.dependencyFiles) dependencyFiles.add(file);
    for (const snap of compiled.onLoadInputs) {
      if (!recordFileSnapshot(mergedOnLoad, snap)) cacheable = false;
    }
    for (const snap of compiled.nonOnLoadPreSnapshots) {
      if (!recordFileSnapshot(mergedNonOnLoad, snap)) cacheable = false;
    }
  }
  return {
    clientBundle: clientResult.value?.code ?? null,
    serverBundle: serverResult.value?.code ?? null,
    hasNativeAddon: serverResult.value?.hasNativeAddon ?? false,
    dependencyFiles: [...dependencyFiles].sort(),
    onLoadInputs: [...mergedOnLoad.values()],
    nonOnLoadPreSnapshots: [...mergedNonOnLoad.values()],
    cacheable,
  };
}

const CLIENT_ENTRY_FILENAMES = ["index.client.ts", "index.client.tsx"] as const;
const SERVER_ENTRY_FILENAMES = ["index.server.ts", "index.server.tsx"] as const;
async function findEntry(directory: string, filenames: readonly string[]): Promise<string | null> {
  for (const filename of filenames) {
    const filePath = path.join(directory, filename);
    const info = await stat(filePath).catch(() => null);
    if (info?.isFile()) return filePath;
  }
  return null;
}

async function resolveEntryPaths(directory: string): Promise<{
  client: string | null;
  server: string | null;
}> {
  const [client, server] = await Promise.all([
    findEntry(directory, CLIENT_ENTRY_FILENAMES),
    findEntry(directory, SERVER_ENTRY_FILENAMES),
  ]);
  if (client || server) return { client, server };
  const legacyEntry = await findEntry(directory, ["index.ts", "index.tsx"]);
  if (legacyEntry) {
    throw new Error(
      "This plugin was made for an older version of Paseo and cannot run on Paseo v0.8. Ask its author to update it. Plugin authors can follow the migration guide: https://paseo.sh/docs/plugins/migration",
    );
  }
  throw new Error(
    `Plugin entry points are missing: expected ${CLIENT_ENTRY_FILENAMES.join(" or ")} and/or ${SERVER_ENTRY_FILENAMES.join(" or ")} in ${directory}`,
  );
}

export async function compileDirectoryPlugin(
  directory: string,
  version: string,
  builtinId?: string,
  options?: CompileDirectoryBuildOptions,
): Promise<CompiledDirectoryPluginBuild> {
  const resolvedDir = path.resolve(directory);
  const canonicalDirectory = await realpath(resolvedDir).catch(() => null);
  const preRootProbes = canonicalDirectory ? await probePluginRootFiles(canonicalDirectory) : [];

  // Pre-snapshot existing root config files before reading manifest / launching esbuild.
  const preRootConfigs = new Map<string, FileSnapshot>();
  if (canonicalDirectory) {
    await Promise.all(
      ROOT_CONFIG_FILENAMES.map(async (configName) => {
        const probe = preRootProbes.find((entry) => entry.name === configName);
        if (!probe?.exists) return;
        const configPath = path.join(canonicalDirectory, configName);
        const snap = await snapshotExistingFile(configPath);
        if (snap) preRootConfigs.set(configPath, snap);
      }),
    );
  }

  const manifest = await readPluginManifest(directory);
  if (builtinId !== undefined && manifest.id !== builtinId) {
    throw new Error(`Built-in plugin ${builtinId} has manifest ID ${manifest.id}`);
  }
  assertPluginCompatibility({ ...manifest, version, runtime: "daemon" });
  if (canonicalDirectory === null) {
    throw new Error(`Plugin directory is unavailable: ${resolvedDir}`);
  }

  const entryPaths = await resolveEntryPaths(canonicalDirectory);
  const runCompile = options?.compileEntries ?? compilePlugin;
  const bundles = await runCompile(entryPaths);

  // Post-build verification: detect any mid-compile root probe or non-onLoad file mutation.
  let cacheable = bundles.cacheable;
  const postRootProbes = await probePluginRootFiles(canonicalDirectory);
  if (!rootProbesEqual(preRootProbes, postRootProbes)) {
    cacheable = false;
  }

  const verifyPostList = new Map<string, FileSnapshot>(preRootConfigs);
  for (const snap of bundles.nonOnLoadPreSnapshots) {
    if (!recordFileSnapshot(verifyPostList, snap)) {
      cacheable = false;
    }
  }
  const postChecks = await Promise.all(
    [...verifyPostList.values()].map(async (pre) => {
      const post = await snapshotExistingFile(pre.lexicalPath);
      return (
        post !== null &&
        post.realpath === pre.realpath &&
        post.contentSha256 === pre.contentSha256
      );
    }),
  );
  if (postChecks.some((matched) => !matched)) {
    cacheable = false;
  }

  // Merge exact onLoad snapshots + verified root configs / non-onLoad snapshots.
  const verifiedByKey = new Map<string, CompileCacheDependencyEntry>();
  const dependencyFiles = new Set<string>(bundles.dependencyFiles);
  const addVerified = (snap: FileSnapshot): void => {
    const relPath = toDependencyRelPath(canonicalDirectory, snap.lexicalPath);
    const mapKey = `${relPath}\0${snap.realpath}`;
    const existing = verifiedByKey.get(mapKey);
    if (existing && existing.contentSha256 !== snap.contentSha256) {
      cacheable = false;
      return;
    }
    verifiedByKey.set(mapKey, {
      relPath,
      realpath: snap.realpath,
      contentSha256: snap.contentSha256,
    });
    dependencyFiles.add(snap.lexicalPath);
  };

  for (const snap of verifyPostList.values()) addVerified(snap);
  for (const snap of bundles.onLoadInputs) addVerified(snap);

  // Check if any symlink in dependencyFiles differs from canonical path (keep both verified).
  const manifestPath = path.join(canonicalDirectory, "paseo-plugin.json");
  dependencyFiles.add(manifestPath);
  if (!preRootConfigs.has(manifestPath)) {
    cacheable = false;
  }

  const clientBundleHash =
    bundles.clientBundle !== null ? hashClientBundle(bundles.clientBundle) : null;
  const serverBytecode =
    bundles.serverBundle !== null ? createServerBytecodeCache(bundles.serverBundle) : null;
  return {
    manifest,
    clientBundle: bundles.clientBundle,
    clientBundleHash,
    serverBundle: bundles.serverBundle,
    serverBytecode,
    hasNativeAddon: bundles.hasNativeAddon,
    dependencyFiles: [...dependencyFiles].sort(),
    cacheable,
    cacheInputs: {
      rootProbes: preRootProbes,
      dependencies: [...verifiedByKey.values()],
    },
  };
}
