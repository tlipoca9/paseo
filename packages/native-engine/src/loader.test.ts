import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NativeEngineError } from "./errors.js";
import {
  getNativeBinaryFilename,
  loadNativeEngineAddon,
  resolveNativeBinaryCandidates,
  tryLoadNativeEngineAddon,
} from "./loader.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "..", "..");

describe("native engine N-API loader", () => {
  it("computes deterministic platform-arch binary filenames", () => {
    expect(getNativeBinaryFilename("darwin", "arm64")).toBe(
      "paseo-native-engine.darwin-arm64.node",
    );
    expect(getNativeBinaryFilename("linux", "x64")).toBe("paseo-native-engine.linux-x64.node");
  });

  it("includes app.asar.unpacked candidates when running from an asar archive", () => {
    const candidates = resolveNativeBinaryCandidates({
      moduleDir:
        "/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/native-engine/dist",
      platform: "darwin",
      arch: "arm64",
    });

    expect(candidates).toContain(
      "/Applications/Paseo.app/Contents/Resources/app.asar.unpacked/node_modules/@getpaseo/native-engine/dist/native/paseo-native-engine.darwin-arm64.node",
    );
  });

  it("returns a typed NativeEngineError when the binary path does not exist", () => {
    const missingPath = resolve(packageRoot, "dist", "native", "nonexistent-addon.node");
    const result = tryLoadNativeEngineAddon({ explicitPath: missingPath });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(NativeEngineError);
      expect(result.error.code).toBe("NATIVE_ADDON_UNAVAILABLE");
    }
  });

  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
    "loads the compiled macOS arm64 N-API v9 addon via createRequire in Node",
    () => {
      const addon = loadNativeEngineAddon();
      const info = addon.getEngineInfo();

      expect(info).toEqual({
        name: "paseo-native-engine",
        napiVersion: 9,
        platform: "darwin",
        arch: "arm64",
      });
    },
  );

  it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
    "loads the exact same N-API v9 binary inside Electron 44 (ELECTRON_RUN_AS_NODE=1)",
    () => {
      const electronBinary = resolve(
        repoRoot,
        "node_modules",
        "electron",
        "dist",
        "Electron.app",
        "Contents",
        "MacOS",
        "Electron",
      );
      expect(existsSync(electronBinary)).toBe(true);

      const loaded = tryLoadNativeEngineAddon();
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        return;
      }

      const probeScript = [
        'const { createRequire } = require("node:module");',
        `const req = createRequire(${JSON.stringify(loaded.binaryPath)});`,
        `const addon = req(${JSON.stringify(loaded.binaryPath)});`,
        "console.log(JSON.stringify({ info: addon.getEngineInfo(), electron: process.versions.electron, modules: process.versions.modules, napi: process.versions.napi }));",
      ].join("\n");

      const run = spawnSync(electronBinary, ["-e", probeScript], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        encoding: "utf8",
      });

      expect(run.status, run.stderr).toBe(0);
      const parsed: unknown = JSON.parse(run.stdout.trim());
      expect(parsed).toEqual({
        info: {
          name: "paseo-native-engine",
          napiVersion: 9,
          platform: "darwin",
          arch: "arm64",
        },
        electron: expect.stringMatching(/^44\./),
        modules: expect.any(String),
        napi: expect.any(String),
      });
      if (typeof parsed === "object" && parsed !== null && "modules" in parsed) {
        expect(parsed.modules).not.toBe(process.versions.modules);
      }
    },
  );
});
