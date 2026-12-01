#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, "..");
const rustDir = join(packageRoot, "rust");
const manifestPath = join(rustDir, "Cargo.toml");
const outDir = join(packageRoot, "dist", "native");

const platform = process.platform;
const arch = process.arch;
const forceBuild = process.env.PASEO_FORCE_NATIVE_BUILD === "1";

function isSupportedBuildHost() {
  return platform === "darwin" && arch === "arm64";
}

function getCompiledLibraryFilename() {
  if (platform === "darwin") {
    return "libpaseo_native_engine.dylib";
  }
  if (platform === "win32") {
    return "paseo_native_engine.dll";
  }
  return "libpaseo_native_engine.so";
}

function main() {
  if (!isSupportedBuildHost() && !forceBuild) {
    console.log(
      `[native-engine] Skipping Rust N-API build on ${platform}-${arch} (native engine targets darwin-arm64).`,
    );
    return;
  }

  const profile = process.env.PASEO_NATIVE_PROFILE === "debug" ? "debug" : "release";
  const cargoArgs = ["build", "--manifest-path", manifestPath];
  if (profile === "release") {
    cargoArgs.push("--release");
  }

  const build = spawnSync("cargo", cargoArgs, {
    cwd: packageRoot,
    stdio: "inherit",
  });

  if (build.error) {
    throw new Error(`Failed to invoke cargo: ${build.error.message}`, { cause: build.error });
  }
  if (build.status !== 0) {
    throw new Error(`cargo build exited with status ${build.status}`);
  }

  const compiledPath = join(rustDir, "target", profile, getCompiledLibraryFilename());
  if (!existsSync(compiledPath)) {
    throw new Error(`Expected compiled cdylib at ${compiledPath}, but file was not found`);
  }

  mkdirSync(outDir, { recursive: true });
  const targetNodePath = join(outDir, `paseo-native-engine.${platform}-${arch}.node`);
  copyFileSync(compiledPath, targetNodePath);
  console.log(`[native-engine] Built ${targetNodePath}`);
}

main();
