import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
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
  computeCompileMerkleHash,
  getRuntimeAbiVersion,
  getSdkBoundaryFingerprint,
  selectLruEvictions,
  type CompileCacheArtifact,
  type CompileCacheIndexEntry,
  type CompileMerkleInput,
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

function baseMerkleInput(): CompileMerkleInput {
  return {
    daemonVersion: "0.18.2",
    sdkBoundaryFingerprint: "sdk-fingerprint-v1",
    runtimeAbiVersion: "abi:modules=147:v8=14.6:electron=:arch=arm64",
    builtinId: null,
    manifestHash: "a".repeat(64),
    rootProbes: [
      { name: "index.client.tsx", exists: true },
      { name: "index.server.ts", exists: true },
      { name: "tsconfig.json", exists: false },
    ],
    files: [
      { path: "rel:index.server.ts", contentHash: "1".repeat(64) },
      { path: "rel:server/handler.ts", contentHash: "2".repeat(64) },
      { path: "rel:shared/labels.ts", contentHash: "3".repeat(64) },
    ],
  };
}

describe("compile-cache pure Merkle hash", () => {
  it("computes a deterministic 64-hex hash invariant to file and probe ordering", () => {
    const input = baseMerkleInput();
    const reversed: CompileMerkleInput = {
      ...input,
      rootProbes: input.rootProbes.toReversed(),
      files: input.files.toReversed(),
    };
    const hashA = computeCompileMerkleHash(input);
    const hashB = computeCompileMerkleHash(reversed);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashB).toBe(hashA);
  });

  it("invalidates when any input dimension changes", () => {
    const baseline = computeCompileMerkleHash(baseMerkleInput());

    const variants: Array<{
      label: string;
      mutate: (input: CompileMerkleInput) => CompileMerkleInput;
    }> = [
      {
        label: "dependency file content",
        mutate: (input) => ({
          ...input,
          files: input.files.map((entry, idx) =>
            idx === 1 ? { ...entry, contentHash: "f".repeat(64) } : entry,
          ),
        }),
      },
      {
        label: "added dependency file",
        mutate: (input) => ({
          ...input,
          files: [...input.files, { path: "rel:server/extra.ts", contentHash: "4".repeat(64) }],
        }),
      },
      {
        label: "manifest hash",
        mutate: (input) => ({ ...input, manifestHash: "b".repeat(64) }),
      },
      {
        label: "daemon version",
        mutate: (input) => ({ ...input, daemonVersion: "0.19.0" }),
      },
      {
        label: "SDK boundary fingerprint",
        mutate: (input) => ({ ...input, sdkBoundaryFingerprint: "sdk-fingerprint-v2" }),
      },
      {
        label: "runtime ABI version",
        mutate: (input) => ({
          ...input,
          runtimeAbiVersion: "abi:modules=148:v8=14.7:electron=:arch=arm64",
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
            probe.name === "tsconfig.json" ? { ...probe, exists: true } : probe,
          ),
        }),
      },
    ];

    const seen = new Set<string>([baseline]);
    for (const variant of variants) {
      const hash = computeCompileMerkleHash(variant.mutate(baseMerkleInput()));
      expect(hash, `variant "${variant.label}" must differ from baseline`).not.toBe(baseline);
      seen.add(hash);
    }
    expect(seen.size).toBe(variants.length + 1);
  });

  it("derives distinct runtime ABI strings for Node vs Electron and across ABI bumps", () => {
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
  });
});

describe("compile-cache pure metadata-indexed LRU eviction", () => {
  it("defaults max cache size to 128 MiB", () => {
    expect(DEFAULT_COMPILE_CACHE_MAX_BYTES).toBe(128 * 1024 * 1024);
  });

  it("evicts least recently accessed entries by metadata timestamp and accessSeq, respecting pins", () => {
    const entries: CompileCacheIndexEntry[] = [
      { merkleHash: "a", sizeBytes: 40, createdAt: 10, lastAccessedAt: 100, accessSeq: 1 },
      { merkleHash: "b", sizeBytes: 40, createdAt: 20, lastAccessedAt: 100, accessSeq: 2 },
      { merkleHash: "c", sizeBytes: 40, createdAt: 30, lastAccessedAt: 200, accessSeq: 3 },
      { merkleHash: "d", sizeBytes: 40, createdAt: 40, lastAccessedAt: 50, accessSeq: 4 },
    ];

    expect(selectLruEvictions({ entries, maxBytes: 160 })).toEqual([]);
    expect(selectLruEvictions({ entries, maxBytes: 100 })).toEqual(["d", "a"]);
    expect(selectLruEvictions({ entries, maxBytes: 80, pinnedHashes: new Set(["d"]) })).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("ContentAddressedCompileCache disk persistence", () => {
  it("persists bundles, client SHA-256, native flag, and valid V8 bytecode atomically across restarts", async () => {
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

    // Verify no leftover temp files exist in cache root or entries directory.
    const rootEntries = await readdir(cacheDirectory);
    expect(rootEntries.filter((name) => name.startsWith("."))).toEqual([]);
    const entryDirNames = await readdir(path.join(cacheDirectory, "entries"));
    expect(entryDirNames).toEqual([hash]);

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
      artifact: {
        ...serverArtifact,
        clientBundle: null,
        clientBundleHash: null,
      },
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
      artifact: {
        ...clientArtifact,
        serverBundle: null,
        serverBytecode: null,
      },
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

  it("invalidates cache hits on source edit, symlink retarget, manifest edit, root probe addition, version, SDK, or ABI change", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-invalidation-");
    const plugin = await createSamplePluginDir("sample-inv");
    const targetA = path.join(plugin.directory, "server", "target-a.ts");
    const targetB = path.join(plugin.directory, "server", "target-b.ts");
    const linkPath = path.join(plugin.directory, "server", "linked.ts");
    await writeFile(targetA, 'export const v = "a";');
    await writeFile(targetB, 'export const v = "b";');
    await symlink(targetA, linkPath);

    const cache = new ContentAddressedCompileCache({
      cacheDirectory,
      runtimeAbiVersion: "abi-v1",
      sdkBoundaryFingerprint: "sdk-v1",
    });
    const artifact = makeSampleArtifact("sample-inv");
    await cache.put({
      directory: plugin.directory,
      daemonVersion: "0.18.2",
      artifact,
      dependencyFiles: [plugin.manifestPath, plugin.serverEntry, plugin.helperPath, linkPath],
    });
    expect(
      await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();

    // Daemon version change -> miss
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.3" })).toBeNull();

    // Builtin ID change -> miss
    expect(
      await cache.get({
        directory: plugin.directory,
        daemonVersion: "0.18.2",
        builtinId: "sample-inv",
      }),
    ).toBeNull();

    // ABI change -> miss
    const abiChangedCache = new ContentAddressedCompileCache({
      cacheDirectory,
      runtimeAbiVersion: "abi-v2",
      sdkBoundaryFingerprint: "sdk-v1",
    });
    expect(
      await abiChangedCache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).toBeNull();

    // SDK boundary fingerprint change -> miss
    const sdkChangedCache = new ContentAddressedCompileCache({
      cacheDirectory,
      runtimeAbiVersion: "abi-v1",
      sdkBoundaryFingerprint: "sdk-v2",
    });
    expect(
      await sdkChangedCache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).toBeNull();

    // Adding a previously absent root probe file (tsconfig.json) -> miss
    const tsconfigPath = path.join(plugin.directory, "tsconfig.json");
    await writeFile(tsconfigPath, "{}");
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    await rm(tsconfigPath);
    expect(
      await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();

    // Retargeting a symlink dependency -> miss
    await rm(linkPath);
    await symlink(targetB, linkPath);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    await rm(linkPath);
    await symlink(targetA, linkPath);
    expect(
      await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();

    // Editing a transitive source dependency -> miss
    await writeFile(plugin.helperPath, 'export const value = "edited";');
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();

    // Reverting back to original bytes hits again cleanly; editing manifest invalidates
    await writeFile(plugin.helperPath, 'export const value = "sample-inv";');
    expect(
      await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();
    await writeFile(
      plugin.manifestPath,
      JSON.stringify({ id: "sample-inv", runtime: { isolation: "process" } }),
    );
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
  });

  it("self-heals when index.json, meta.json, or artifact files are corrupted or missing", async () => {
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

    // 1. Corrupt index.json
    await populate();
    await writeFile(path.join(cacheDirectory, "index.json"), "{not-valid-json");
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    const hash = await populate();
    expect(
      await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();

    // 2. Corrupt meta.json
    await writeFile(
      path.join(cacheDirectory, "entries", hash, "meta.json"),
      '{"formatVersion":99}',
    );
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);

    // 3. Flip 1 byte in server.cjs
    await populate();
    const serverFile = path.join(cacheDirectory, "entries", hash, "server.cjs");
    const serverContent = await readFile(serverFile, "utf8");
    await writeFile(serverFile, `${serverContent} `);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);

    // 4. Flip 1 byte in server.v8cache
    await populate();
    const bytecodeFile = path.join(cacheDirectory, "entries", hash, "server.v8cache");
    const rawBytecode = await readFile(bytecodeFile);
    rawBytecode[0] = (rawBytecode[0]! + 1) & 0xff;
    await writeFile(bytecodeFile, rawBytecode);
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);

    // 5. Missing client.cjs
    await populate();
    await rm(path.join(cacheDirectory, "entries", hash, "client.cjs"));
    expect(await cache.get({ directory: plugin.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(await readdir(path.join(cacheDirectory, "entries"))).toEqual([]);
  });

  it("evicts least recently accessed entries using index metadata without relying on filesystem atime", async () => {
    const cacheDirectory = await makeTempDir("paseo-compile-cache-lru-");
    let now = 1_000;
    const pluginA = await createSamplePluginDir("lru-a");
    const pluginB = await createSamplePluginDir("lru-b");
    const pluginC = await createSamplePluginDir("lru-c");

    const artifactA = makeSampleArtifact("lru-a", 4_000);
    const artifactB = makeSampleArtifact("lru-b", 4_000);
    const artifactC = makeSampleArtifact("lru-c", 4_000);

    // Measure single entry size to pick a deterministic 2-entry budget.
    const sizingCache = new ContentAddressedCompileCache({ cacheDirectory, clock: () => now });
    const hashA = await sizingCache.put({
      directory: pluginA.directory,
      daemonVersion: "0.18.2",
      artifact: artifactA,
      dependencyFiles: [pluginA.manifestPath, pluginA.serverEntry, pluginA.helperPath],
    });
    const singleEntrySize = (await sizingCache.inspectIndex()).totalBytes;
    const twoEntryBudget = Math.floor(singleEntrySize * 2.4);

    const cache = new ContentAddressedCompileCache({
      cacheDirectory,
      maxBytes: twoEntryBudget,
      clock: () => now,
    });

    now = 2_000;
    const hashB = await cache.put({
      directory: pluginB.directory,
      daemonVersion: "0.18.2",
      artifact: artifactB,
      dependencyFiles: [pluginB.manifestPath, pluginB.serverEntry, pluginB.helperPath],
    });

    // Access A at t=3000 so B becomes the least recently used entry by metadata.
    now = 3_000;
    expect(
      await cache.get({ directory: pluginA.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();

    // Deliberately backdate A's filesystem atime/mtime to 1990 and advance B's to 2099
    // to prove eviction ignores filesystem atime completely.
    const oldTime = new Date("1990-01-01T00:00:00Z");
    const futureTime = new Date("2099-01-01T00:00:00Z");
    await utimes(path.join(cacheDirectory, "entries", hashA, "meta.json"), oldTime, oldTime);
    await utimes(path.join(cacheDirectory, "entries", hashB, "meta.json"), futureTime, futureTime);

    // Insert C at t=4000 -> exceeds twoEntryBudget -> must evict B (not A!).
    now = 4_000;
    const hashC = await cache.put({
      directory: pluginC.directory,
      daemonVersion: "0.18.2",
      artifact: artifactC,
      dependencyFiles: [pluginC.manifestPath, pluginC.serverEntry, pluginC.helperPath],
    });

    const snapshot = await cache.inspectIndex();
    expect(snapshot.totalBytes).toBeLessThanOrEqual(twoEntryBudget);
    expect(snapshot.entries.map((entry) => entry.merkleHash).sort()).toEqual([hashA, hashC].sort());
    expect((await readdir(path.join(cacheDirectory, "entries"))).sort()).toEqual(
      [hashA, hashC].sort(),
    );
    expect(await cache.get({ directory: pluginB.directory, daemonVersion: "0.18.2" })).toBeNull();
    expect(
      await cache.get({ directory: pluginA.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();
    expect(
      await cache.get({ directory: pluginC.directory, daemonVersion: "0.18.2" }),
    ).not.toBeNull();
  });
});
