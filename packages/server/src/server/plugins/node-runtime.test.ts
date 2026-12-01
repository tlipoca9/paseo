import { describe, expect, it } from "vitest";
import {
  MIN_SHARED_HOST_NODE_VERSION,
  SHARED_HOST_V8_EXEC_ARGV,
  buildSharedHostEnv,
  isAsarArchivePath,
  resolveSharedHostLaunchSpec,
  rewriteAsarToUnpacked,
  type NodeBinaryProbeResult,
  type SharedHostRuntimePort,
} from "./node-runtime.js";

function createFakeRuntimePort(options: {
  isElectron: boolean;
  execPath: string;
  nodeVersion?: string;
  modulePath: string;
  existingPaths?: readonly string[];
  pathEnv?: string;
  probes?: Record<string, NodeBinaryProbeResult | null>;
  platform?: NodeJS.Platform;
}): SharedHostRuntimePort {
  const existing = new Set(options.existingPaths ?? []);
  const probes = options.probes ?? {};
  return {
    isElectron: options.isElectron,
    currentExecPath: options.execPath,
    currentNodeVersion: options.nodeVersion ?? "22.16.0",
    currentRuntimeAbiVersion: "abi:modules=127:v8=12.4:electron=44.0.0:arch=arm64",
    modulePath: options.modulePath,
    platform: options.platform ?? "darwin",
    env: { PATH: options.pathEnv ?? "" },
    fileExists: async (filePath) => existing.has(filePath),
    probeNodeBinary: async (candidate) => probes[candidate] ?? null,
  };
}

describe("resolveSharedHostLaunchSpec", () => {
  it("reuses process.execPath directly when daemon already runs under pure Node >= 22.16", async () => {
    const port = createFakeRuntimePort({
      isElectron: false,
      execPath: "/opt/homebrew/bin/node",
      nodeVersion: "24.1.0",
      modulePath: "/repo/packages/server/dist/server/server/plugins/shared-host.js",
      existingPaths: [
        "/repo/packages/server/dist/server/plugin-shared-host/shared-plugin-host.mjs",
      ],
    });

    const spec = await resolveSharedHostLaunchSpec(port);
    expect(spec).toEqual({
      kind: "node",
      execPath: "/opt/homebrew/bin/node",
      entryPath: "/repo/packages/server/dist/server/plugin-shared-host/shared-plugin-host.mjs",
      execArgv: [...SHARED_HOST_V8_EXEC_ARGV],
      nodeVersion: "24.1.0",
      runtimeAbiVersion: "abi:modules=127:v8=12.4:electron=44.0.0:arch=arm64",
    });
  });

  it("prefers compatible pure system Node >= 22.16 with unpacked bundle under packaged Electron", async () => {
    const unpackedBundle =
      "/Applications/Paseo.app/Contents/Resources/app.asar.unpacked/node_modules/@getpaseo/server/dist/server/plugin-shared-host/shared-plugin-host.mjs";
    const port = createFakeRuntimePort({
      isElectron: true,
      execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
      modulePath:
        "/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/server/dist/server/server/plugins/shared-host.js",
      existingPaths: [unpackedBundle, "/usr/local/bin/node", "/opt/homebrew/bin/node"],
      pathEnv: "/usr/local/bin:/usr/bin",
      probes: {
        "/usr/local/bin/node": {
          nodeVersion: "20.18.0",
          electronVersion: "",
          runtimeAbiVersion: "abi:modules=115:v8=11.3:electron=:arch=arm64",
        },
        "/opt/homebrew/bin/node": {
          nodeVersion: MIN_SHARED_HOST_NODE_VERSION,
          electronVersion: "",
          runtimeAbiVersion: "abi:modules=127:v8=12.4:electron=:arch=arm64",
        },
      },
    });

    const spec = await resolveSharedHostLaunchSpec(port);
    expect(spec).toEqual({
      kind: "node",
      execPath: "/opt/homebrew/bin/node",
      entryPath: unpackedBundle,
      execArgv: [...SHARED_HOST_V8_EXEC_ARGV],
      nodeVersion: MIN_SHARED_HOST_NODE_VERSION,
      runtimeAbiVersion: "abi:modules=127:v8=12.4:electron=:arch=arm64",
    });
  });

  it("falls back to single Electron host when no pure Node >= 22.16 is installed", async () => {
    const unpackedBundle =
      "/Applications/Paseo.app/Contents/Resources/app.asar.unpacked/node_modules/@getpaseo/server/dist/server/plugin-shared-host/shared-plugin-host.mjs";
    const port = createFakeRuntimePort({
      isElectron: true,
      execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
      nodeVersion: "22.16.0",
      modulePath:
        "/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/server/dist/server/server/plugins/shared-host.js",
      existingPaths: [unpackedBundle, "/usr/bin/node"],
      pathEnv: "/usr/bin",
      probes: {
        "/usr/bin/node": {
          nodeVersion: "22.15.9",
          electronVersion: "",
          runtimeAbiVersion: "abi:old",
        },
      },
    });

    const spec = await resolveSharedHostLaunchSpec(port);
    expect(spec.kind).toBe("electron");
    expect(spec.execPath).toBe("/Applications/Paseo.app/Contents/MacOS/Paseo");
    expect(spec.entryPath).toBe(unpackedBundle);
  });

  it("falls back to Electron when packaged inside app.asar without an unpacked bundle", async () => {
    const asarEntry =
      "/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/server/dist/server/server/plugins/shared-host-process.js";
    const port = createFakeRuntimePort({
      isElectron: true,
      execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
      modulePath:
        "/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/server/dist/server/server/plugins/shared-host.js",
      existingPaths: ["/opt/homebrew/bin/node"],
      probes: {
        "/opt/homebrew/bin/node": {
          nodeVersion: "24.0.0",
          electronVersion: "",
          runtimeAbiVersion: "abi:pure-node",
        },
      },
    });

    const spec = await resolveSharedHostLaunchSpec(port);
    expect(spec.kind).toBe("electron");
    expect(spec.execPath).toBe("/Applications/Paseo.app/Contents/MacOS/Paseo");
    expect(spec.entryPath).toBe(asarEntry);
  });

  it("rejects candidate binaries that report an Electron version", async () => {
    const unpackedBundle = "/app/dist/server/plugin-shared-host/shared-plugin-host.mjs";
    const port = createFakeRuntimePort({
      isElectron: true,
      execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
      modulePath: "/app/dist/server/server/plugins/shared-host.js",
      existingPaths: [unpackedBundle, "/usr/local/bin/node"],
      pathEnv: "/usr/local/bin",
      probes: {
        "/usr/local/bin/node": {
          nodeVersion: "22.20.0",
          electronVersion: "44.0.0",
          runtimeAbiVersion: "abi:electron",
        },
      },
    });

    const spec = await resolveSharedHostLaunchSpec(port);
    expect(spec.kind).toBe("electron");
  });

  it("uses TS loader execArgv when running from TypeScript source", async () => {
    const port = createFakeRuntimePort({
      isElectron: false,
      execPath: "/opt/homebrew/bin/node",
      nodeVersion: "22.16.0",
      modulePath: "/repo/packages/server/src/server/plugins/shared-host.ts",
    });

    const spec = await resolveSharedHostLaunchSpec(port);
    expect(spec.kind).toBe("node");
    expect(spec.entryPath).toBe("/repo/packages/server/src/server/plugins/shared-host-process.ts");
    expect(spec.execArgv.slice(0, SHARED_HOST_V8_EXEC_ARGV.length)).toEqual([
      ...SHARED_HOST_V8_EXEC_ARGV,
    ]);
    expect(spec.execArgv[SHARED_HOST_V8_EXEC_ARGV.length]).toBe("--experimental-strip-types");
    expect(spec.execArgv[SHARED_HOST_V8_EXEC_ARGV.length + 1]).toBe("--import");
  });
});

describe("asar path helpers and environment hygiene", () => {
  it("detects and rewrites app.asar paths to app.asar.unpacked", () => {
    const packed = "/Applications/Paseo.app/Contents/Resources/app.asar/dist/file.mjs";
    const unpacked = "/Applications/Paseo.app/Contents/Resources/app.asar.unpacked/dist/file.mjs";
    expect(isAsarArchivePath(packed)).toBe(true);
    expect(isAsarArchivePath(unpacked)).toBe(false);
    expect(rewriteAsarToUnpacked(packed)).toBe(unpacked);
    expect(rewriteAsarToUnpacked(unpacked)).toBe(unpacked);
  });

  it("strips ELECTRON_RUN_AS_NODE for pure Node and enforces it for Electron fallback", () => {
    const baseEnv = {
      HOME: "/Users/dev",
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_NO_ATTACH_CONSOLE: "1",
    };

    const nodeEnv = buildSharedHostEnv(baseEnv, "node");
    expect(nodeEnv.HOME).toBe("/Users/dev");
    expect(nodeEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(nodeEnv.ELECTRON_NO_ATTACH_CONSOLE).toBeUndefined();

    const electronEnv = buildSharedHostEnv({ HOME: "/Users/dev" }, "electron");
    expect(electronEnv.HOME).toBe("/Users/dev");
    expect(electronEnv.ELECTRON_RUN_AS_NODE).toBe("1");
  });
});
