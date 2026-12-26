import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContentAddressedCompileCache,
  DEFAULT_COMPILE_CACHE_MAX_BYTES,
  computeCompileCacheKey,
  getCompilerVersion,
  getRuntimeAbiVersion,
  getSdkBoundaryFingerprint,
  type CompileCacheArtifact,
  type CompileCacheKeyInput,
} from "./compile-cache.js";
import { createServerBytecodeCache, hashClientBundle } from "./compiler-build.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createSamplePluginDir(id: string): Promise<{
  directory: string;
  manifestPath: string;
  serverEntry: string;
  helperPath: string;
}> {
  const directory = await makeTempDir(`paseo-cache-plugin-${id}-`);
  await mkdir(path.join(directory, "server"), { recursive: true });
  const manifestPath = path.join(directory, "paseo-plugin.json");
  const serverEntry = path.join(directory, "index.server.ts");
  const helperPath = path.join(directory, "server", "helper.ts");
  await Promise.all([
    writeFile(manifestPath, JSON.stringify({ id })),
    writeFile(helperPath, `export const value = "${id}";`),
    writeFile(
      serverEntry,
      `import { value } from "./server/helper";\nexport default function contribute() { return value; }`,
    ),
  ]);
  return { directory, manifestPath, serverEntry, helperPath };
}

function makeSampleArtifact(id: string, paddingBytes = 0): CompileCacheArtifact {
  const pad = "x".repeat(paddingBytes);
  const clientBundle = `(function(require){return {default:function(){return ${JSON.stringify(id + pad)};}};})`;
  const serverBundle = `(function(require){\nconst module = { exports: {} };\nconst exports = module.exports;\nexports.default = function(){ return ${JSON.stringify(id + pad)}; };\nreturn module.exports;\n})`;
  return {
    manifest: { id },
    clientBundle,
    clientBundleHash: hashClientBundle(clientBundle),
    serverBundle,
    serverBytecode: createServerBytecodeCache(serverBundle),
    hasNativeAddon: false,
  };
}

function baseCacheKeyInput(): CompileCacheKeyInput {
  return {
    daemonVersion: "0.18.2",
    compilerVersion: "esbuild:0.25.0",
    builtinId: null,
    sdkBoundaryHash: "sdk-fingerprint-v1",
    compileRuntimeAbiVersion: "abi:modules=147:v8=14.6:electron=:arch=arm64",
    manifest: { id: "demo" },
    rootProbes: [
      { name: "index.client.tsx", exists: true, realpath: "/p/index.client.tsx" },
      { name: "index.server.ts", exists: true, realpath: "/p/index.server.ts" },
      { name: "tsconfig.json", exists: false, realpath: null },
    ],
    dependencies: [
      { relPath: "index.server.ts", realpath: "/p/index.server.ts", contentSha256: "1".repeat(64) },
      { relPath: "server/handler.ts", realpath: "/p/server/handler.ts", contentSha256: "2".repeat(64) },
      { relPath: "shared/labels.ts", realpath: "/p/shared/labels.ts", contentSha256: "3".repeat(64) },
    ],
  };
}

describe("compile-cache flat canonical key", () => {
  it("computes a deterministic 64-hex hash invariant to file and probe ordering", () => {
    const input = baseCacheKeyInput();
    const reversed: CompileCacheKeyInput = {
      ...input,
      rootProbes: input.rootProbes.toReversed(),
      dependencies: input.dependencies.toReversed(),
    };
    const hashA = computeCompileCacheKey(input);
    const hashB = computeCompileCacheKey(reversed);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashB).toBe(hashA);
  });

  it("invalidates when any input dimension changes", () => {
    const baseline = computeCompileCacheKey(baseCacheKeyInput());

    const variants: Array<{
      label: string;
      mutate: (input: CompileCacheKeyInput) => CompileCacheKeyInput;
    }> = [
      {
        label: "dependency file content",
        mutate: (input) => ({
          ...input,
          dependencies: input.dependencies.map((entry, idx) =>
            idx === 1 ? { ...entry, contentSha256: "f".repeat(64) } : entry,
          ),
        }),
      },
      {
        label: "dependency realpath",
        mutate: (input) => ({
          ...input,
          dependencies: input.dependencies.map((entry, idx) =>
            idx === 1 ? { ...entry, realpath: "/other/handler.ts" } : entry,
          ),
        }),
      },
      {
        label: "added dependency file",
        mutate: (input) => ({
          ...input,
          dependencies: [
            ...input.dependencies,
            { relPath: "server/extra.ts", realpath: "/p/server/extra.ts", contentSha256: "4".repeat(64) },
          ],
        }),
      },
      {
        label: "manifest",
        mutate: (input) => ({ ...input, manifest: { id: "demo", runtime: { isolation: "process" } } }),
      },
      {
        label: "daemon version",
        mutate: (input) => ({ ...input, daemonVersion: "0.19.0" }),
      },
      {
        label: "compiler version",
        mutate: (input) => ({ ...input, compilerVersion: "esbuild:0.26.0" }),
      },
      {
        label: "SDK boundary hash",
        mutate: (input) => ({ ...input, sdkBoundaryHash: "sdk-fingerprint-v2" }),
      },
      {
        label: "runtime ABI version",
        mutate: (input) => ({
          ...input,
          compileRuntimeAbiVersion: "abi:modules=148:v8=14.7:electron=:arch=arm64",
        }),
      },
      {
        label: "builtinId",
        mutate: (input) => ({ ...input, builtinId: "worktree-include" }),
      },
      {
        label: "root probe presence",
        mutate: (input) => ({
          ...input,
          rootProbes: input.rootProbes.map((probe) =>
            probe.name === "tsconfig.json"
              ? { ...probe, exists: true, realpath: "/p/tsconfig.json" }
              : probe,
          ),
        }),
      },
    ];

    const seen = new Set<string>([baseline]);
    for (const variant of variants) {
      const hash = computeCompileCacheKey(variant.mutate(baseCacheKeyInput()));
      expect(hash, `variant "${variant.label}" must differ from baseline`).not.toBe(baseline);
      seen.add(hash);
    }
    expect(seen.size).toBe(variants.length + 1);
  });

  it("derives distinct runtime ABI strings and valid SDK/compiler versions", () => {
    const nodeAbi = getRuntimeAbiVersion({
      modules: "147",
      v8: "14.6.202.34-node.40",
      arch: "arm64",
    });
    const electronAbi = getRuntimeAbiVersion({
      modules: "145",
      v8: "14.2.100.1-electron.0",
      electron: "44.2.0",
      arch: "arm64",
    });
    expect(nodeAbi).not.toBe(electronAbi);
    expect(getSdkBoundaryFingerprint()).toMatch(/^[0-9a-f]{64}$/);
    expect(getCompilerVersion()).toMatch(/^esbuild:/);
    expect(DEFAULT_COMPILE_CACHE_MAX_BYTES).toBe(128 * 1024 * 1024);
  });
});

describe("ContentAddressedCompileCache flat disk persistence", () => {
  it("persists flat entry layout (meta.json, client.js, server.js, server.bytecode) and pointers atomically across restarts", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-");
    const plugin = await createSamplePluginDir("sample-a");
    const artifact = makeSampleArtifact("sample-a");

    const cache1 = new ContentAddressedCompileCache({ cacheDirectory });
    expect(await cache1.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();

    const hash = await cache1.put({
      directory: plugin.directory,
      daemonVersion: "0.18.2",
      artifact,
      dependencyFiles: [plugin.manifestPath, plugin.serverEntry, plugin.helperPath],
    });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const entryDirNames = await readdir(path.join(cacheDirectory, "entries"));
    expect(entryDirNames).toEqual([hash]);
    const entryFiles = (await readdir(path.join(cacheDirectory, "entries", hash))).sort();
    expect(entryFiles).toEqual(["client.js", "meta.json", "server.bytecode", "server.js"]);
    const pointerFiles = await readdir(path.join(cacheDirectory, "pointers"));
    expect(pointerFiles).toHaveLength(1);

    // Fresh instance simulates a daemon restart.
    const cache2 = new ContentAddressedCompileCache({ cacheDirectory });
    const hit = await cache2.get({ directory: plugin.directory, daemonVersion: "0.18.2" });
    expect(hit).not.toBeNull();
    expect(hit!.manifest).toEqual(artifact.manifest);
    expect(hit!.clientBundle).toBe(artifact.clientBundle);
    expect(hit!.clientBundleHash).toBe(artifact.clientBundleHash);
    expect(hit!.serverBundle).toBe(artifact.serverBundle);
    expect(hit!.hasNativeAddon).toBe(false);
    expect(hit!.serverBytecode).toBeInstanceOf(Uint8Array);
    expect(hit!.serverBytecode!.byteLength).toBeGreaterThan(0);

    const script = new vm.Script(hit!.serverBundle!, { cachedData: hit!.serverBytecode! });
    expect(script.cachedDataRejected).toBe(false);
  });

  it("preserves null client or server bundles for single-runtime plugins", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-single-");
    const cache = new ContentAddressedCompileCache({ cacheDirectory });

    const serverOnlyPlugin = await createSamplePluginDir("server-only");
    const serverArtifact = makeSampleArtifact("server-only");
    await cache.put({
      directory: serverOnlyPlugin.directory,
      daemonVersion: "0.18.2",
      artifact: { ...serverArtifact, clientBundle: null, clientBundleHash: null },
      dependencyFiles: [
        serverOnlyPlugin.manifestPath,
        serverOnlyPlugin.serverEntry,
        serverOnlyPlugin.helperPath,
      ],
    });
    const serverHit = await cache.get({
      directory: serverOnlyPlugin.directory,
      daemonVersion: "0.18.2",
    });
    expect(serverHit).toMatchObject({
      manifest: { id: "server-only" },
      clientBundle: null,
      clientBundleHash: null,
      serverBundle: serverArtifact.serverBundle,
      hasNativeAddon: false,
    });
    expect(serverHit!.serverBytecode).toBeInstanceOf(Uint8Array);

    const clientOnlyPlugin = await createSamplePluginDir("client-only");
    const clientArtifact = makeSampleArtifact("client-only");
    await cache.put({
      directory: clientOnlyPlugin.directory,
      daemonVersion: "0.18.2",
      artifact: { ...clientArtifact, serverBundle: null, serverBytecode: null },
      dependencyFiles: [
        clientOnlyPlugin.manifestPath,
        clientOnlyPlugin.serverEntry,
        clientOnlyPlugin.helperPath,
      ],
    });
    const clientHit = await cache.get({
      directory: clientOnlyPlugin.directory,
      daemonVersion: "0.18.2",
    });
    expect(clientHit).toEqual({
      manifest: { id: "client-only" },
      clientBundle: clientArtifact.clientBundle,
      clientBundleHash: clientArtifact.clientBundleHash,
      serverBundle: null,
      serverBytecode: null,
      hasNativeAddon: false,
    });
  });

  it("invalidates on equal-length same-mtime edit (zero false hits), symlink retarget, root probe change, version/SDK/ABI bump, and hits again on content restore", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-invalidation-");
    const plugin = await createSamplePluginDir("sample-inv");
    const targetA = path.join(plugin.directory, "server", "target-a.ts");
    const targetB = path.join(plugin.directory, "server", "target-b.ts");
    const linkPath = path.join(plugin.directory, "server", "linked.ts");
    await writeFile(plugin.helperPath, 'export const value = "AAAA";');
    const fixedTime = new Date(1_700_000_000_000);
    await utimes(plugin.helperPath, fixedTime, fixedTime);
    const originalStat = await stat(plugin.helperPath);
    await writeFile(targetA, 'export const v = "a";');
    await writeFile(targetB, 'export const v = "b";');
    await symlink(targetA, linkPath);

    const cache = new ContentAddressedCompileCache({
      cacheDirectory,
      runtimeAbiVersion: "abi-v1",
      sdkBoundaryFingerprint: "sdk-v1",
      compilerVersion: "esbuild:0.25.0",
    });
    const artifact = makeSampleArtifact("sample-inv");
    await cache.put({
      directory: plugin.directory,
      daemonVersion: "0.18.2",
      artifact,
      dependencyFiles: [plugin.manifestPath, plugin.serverEntry, plugin.helperPath, linkPath],
    });
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // Equal-length, identical mtime/atime edit MUST invalidate (never trusts mtime+size!)
    await writeFile(plugin.helperPath, 'export const value = "BBBB";');
    await utimes(plugin.helperPath, fixedTime, fixedTime);
    const editedStat = await stat(plugin.helperPath);
    expect(editedStat.size).toBe(originalStat.size);
    expect(editedStat.mtimeMs).toBe(originalStat.mtimeMs);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();

    // Restoring original content hits the existing content-addressed entry cleanly!
    await writeFile(plugin.helperPath, 'export const value = "AAAA";');
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // Daemon version, builtinId, ABI, SDK, compiler version changes -> miss
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.3" })).toBeNull();
    expect(
      await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2", builtinId: "sample-inv" }),
    ).toBeNull();
    expect(
      await new ContentAddressedCompileCache({
        cacheDirectory,
        runtimeAbiVersion: "abi-v2",
        sdkBoundaryFingerprint: "sdk-v1",
        compilerVersion: "esbuild:0.25.0",
      }).get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).toBeNull();
    expect(
      await new ContentAddressedCompileCache({
        cacheDirectory,
        runtimeAbiVersion: "abi-v1",
        sdkBoundaryFingerprint: "sdk-v2",
        compilerVersion: "esbuild:0.25.0",
      }).get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).toBeNull();
    expect(
      await new ContentAddressedCompileCache({
        cacheDirectory,
        runtimeAbiVersion: "abi-v1",
        sdkBoundaryFingerprint: "sdk-v1",
        compilerVersion: "esbuild:0.26.0",
      }).get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).toBeNull();

    // Adding tsconfig.json root probe -> miss; removing -> hit again
    const tsconfigPath = path.join(plugin.directory, "tsconfig.json");
    await writeFile(tsconfigPath, "{}");
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    await rm(tsconfigPath);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // Retargeting symlink -> miss; restoring -> hit again
    await rm(linkPath);
    await symlink(targetB, linkPath);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    await rm(linkPath);
    await symlink(targetA, linkPath);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // Editing manifest -> miss
    await writeFile(
      plugin.manifestPath,
      JSON.stringify({ id: "sample-inv", runtime: { isolation: "process" } }),
    );
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
  });

  it("handles concurrent same-key put() idempotently and tolerates concurrent eviction ENOENT as a clean miss", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-concurrent-");
    const plugin = await createSamplePluginDir("sample-conc");
    const artifact = makeSampleArtifact("sample-conc");
    const deps = [plugin.manifestPath, plugin.serverEntry, plugin.helperPath];
    const cache = new ContentAddressedCompileCache({ cacheDirectory });

    const keys = await Promise.all([
      cache.put({ directory: plugin.directory, daemonVersion: "0.18.2", artifact, dependencyFiles: deps }),
      cache.put({ directory: plugin.directory, daemonVersion: "0.18.2", artifact, dependencyFiles: deps }),
      cache.put({ directory: plugin.directory, daemonVersion: "0.18.2", artifact, dependencyFiles: deps }),
    ]);
    expect(new Set(keys).size).toBe(1);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // Simulate concurrent eviction removing the entry dir while the pointer still exists -> clean miss (null)
    await rm(path.join(cacheDirectory, "entries", keys[0]!), { recursive: true, force: true });
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
  });

  it("self-heals when pointer, meta.json, or artifact files are corrupted or missing", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-corrupt-");
    const plugin = await createSamplePluginDir("sample-corrupt");
    const artifact = makeSampleArtifact("sample-corrupt");
    const deps = [plugin.manifestPath, plugin.serverEntry, plugin.helperPath];
    const cache = new ContentAddressedCompileCache({ cacheDirectory });

    const populate = () =>
      cache.put({
        directory: plugin.directory,
        daemonVersion: "0.18.2",
        artifact,
        dependencyFiles: deps,
      });

    // 1. Corrupt pointer file
    await populate();
    const [pointerName] = await readdir(path.join(cacheDirectory, "pointers"));
    await writeFile(path.join(cacheDirectory, "pointers", pointerName!), "{not-valid-json");
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    const hash = await populate();
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // 2. Corrupt meta.json
    await writeFile(path.join(cacheDirectory, "entries", hash, "meta.json"), '{"schemaVersion":99}');
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);

    // 3. Flip 1 byte in server.js
    await populate();
    const serverFile = path.join(cacheDirectory, "entries", hash, "server.js");
    const serverContent = await readFile(serverFile, "utf8");
    await writeFile(serverFile, `${serverContent} `);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);

    // 4. Flip 1 byte in server.bytecode
    await populate();
    const bytecodeFile = path.join(cacheDirectory, "entries", hash, "server.bytecode");
    const rawBytecode = await readFile(bytecodeFile);
    rawBytecode[0] = (rawBytecode[0]! + 1) & 0xff;
    await writeFile(bytecodeFile, rawBytecode);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);

    // 5. Missing client.js
    await populate();
    await rm(path.join(cacheDirectory, "entries", hash, "client.js"));
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);
  });

  it("evicts least recently accessed entries by access-order LRU (utimes on hit) under maxBytes budget", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-lru-");
    let now = 1_000_000_000;
    const pluginA = await createSamplePluginDir("lru-a");
    const pluginB = await createSamplePluginDir("lru-b");
    const pluginC = await createSamplePluginDir("lru-c");

    const artifactA = makeSampleArtifact("lru-a", 4_000);
    const artifactB = makeSampleArtifact("lru-b", 4_000);
    const artifactC = makeSampleArtifact("lru-c", 4_000);

    const sizingCache = new ContentAddressedCompileCache({ cacheDirectory, clock: () => now });
    const hashA = await sizingCache.put({
      directory: pluginA.directory,
      daemonVersion: "0.18.2",
      artifact: artifactA,
      dependencyFiles: [pluginA.manifestPath, pluginA.serverEntry, pluginA.helperPath],
    });
    const singleEntrySize = (await sizingCache.inspectCache()).totalBytes;
    const twoEntryBudget = Math.floor(singleEntrySize * 2.4);

    const cache = new ContentAddressedCompileCache({
      cacheDirectory,
      maxBytes: twoEntryBudget,
      clock: () => now,
    });

    now += 10_000;
    const hashB = await cache.put({
      directory: pluginB.directory,
      daemonVersion: "0.18.2",
      artifact: artifactB,
      dependencyFiles: [pluginB.manifestPath, pluginB.serverEntry, pluginB.helperPath],
    });

    // Access A after B so A's access timestamp is newer than B's -> B becomes LRU!
    now += 10_000;
    expect(await cache.get({ directory: pluginA.directory, daemonVersion: "0.18.2" })).not.toBeNull();

    // Insert C -> exceeds twoEntryBudget -> must evict B (not A!).
    now += 10_000;
    const hashC = await cache.put({
      directory: pluginC.directory,
      daemonVersion: "0.18.2",
      artifact: artifactC,
      dependencyFiles: [pluginC.manifestPath, pluginC.serverEntry, pluginC.helperPath],
    });

    const snapshot = await cache.inspectCache();
    expect(snapshot.totalBytes).toBeLessThanOrEqual(twoEntryBudget);
    expect(snapshot.entries.map((entry) => entry.cacheKey).sort()).toEqual([hashA, hashC].sort());
    expect((await readdir(path.join(cacheDirectory, "entries"))).sort()).toEqual(
      [hashA, hashC].sort(),
    );
    expect(await cache.get({ directory: pluginB.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await cache.get({ directory: pluginA.directory, daemonVersion: "0.18.2" })).not.toBeNull();
    expect(await cache.get({ directory: pluginC.directory, daemonVersion: "0.18.2" })).not.toBeNull();
  });
});
