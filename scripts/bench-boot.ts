/**
 * Desktop ESM cold/warm boot TTI, bundle budget, and V8 bytecode cache SLO benchmark.
 *
 * Verifies:
 *   1. Desktop ESM entry chunk <= 1.2 MiB uncompressed and <= 350 KiB brotli
 *      (plus standalone mermaid-sandbox.html and lazy chunks).
 *   2. `paseo://app` static protocol handler returns immutable Cache-Control + deterministic
 *      ETag + 304 revalidation for hashed assets, and `no-cache` for `index.html`.
 *   3. Real Electron cold boot TTI < 350 ms (navigation start -> first interactive paint)
 *      and warm boot against persisted `userData/Code Cache/js` proving Chromium V8
 *      bytecode caching activates on `paseo://app`.
 *
 * Usage:
 *   npm run bench:boot
 *   npm run bench:boot -- --tti-budget-ms=350 --out=/tmp/bench-boot.json
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIST_DIR = path.join(REPO_ROOT, "packages", "app", "dist");
const DESKTOP_DIST_DIR = path.join(REPO_ROOT, "packages", "desktop", "dist");

interface CliOptions {
  ttiBudgetMs: number;
  skipElectron: boolean;
  outPath: string | null;
}

interface ElectronBootMeasurement {
  readonly run: "cold" | "warm";
  readonly ttiMs: number;
  readonly domContentLoadedMs: number;
  readonly loadEventMs: number;
  readonly rootChildCount: number;
  readonly rendererRssMb: number;
  readonly codeCacheFiles: number;
  readonly codeCacheBytes: number;
}

interface SloCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly actual: number | boolean;
  readonly threshold: number | boolean;
  readonly unit: string;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    ttiBudgetMs: 350,
    skipElectron: false,
    outPath: null,
  };
  for (const arg of argv) {
    if (arg.startsWith("--tti-budget-ms=")) {
      options.ttiBudgetMs = Number.parseFloat(arg.slice("--tti-budget-ms=".length));
    } else if (arg === "--skip-electron") {
      options.skipElectron = true;
    } else if (arg.startsWith("--out=")) {
      options.outPath = arg.slice("--out=".length).trim() || null;
    }
  }
  return options;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

async function measureDirectoryStats(dirPath: string): Promise<{ files: number; bytes: number }> {
  if (!existsSync(dirPath)) {
    return { files: 0, bytes: 0 };
  }
  let files = 0;
  let bytes = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const child = await measureDirectoryStats(fullPath);
      files += child.files;
      bytes += child.bytes;
    } else if (entry.isFile()) {
      const info = await stat(fullPath);
      files += 1;
      bytes += info.size;
    }
  }
  return { files, bytes };
}

function resolveElectronExecutable(): string {
  const electronBinary = require("electron") as unknown;
  if (typeof electronBinary !== "string" || !existsSync(electronBinary)) {
    throw new Error("Electron binary not found in workspace node_modules");
  }
  return electronBinary;
}

async function runElectronBootProbe(input: {
  run: "cold" | "warm";
  userDataDir: string;
  harnessPath: string;
}): Promise<ElectronBootMeasurement> {
  const electronPath = resolveElectronExecutable();
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.PASEO_BENCH_RUN = input.run;
  env.PASEO_BENCH_USER_DATA = input.userDataDir;
  env.PASEO_BENCH_APP_DIST = APP_DIST_DIR;
  env.PASEO_BENCH_PROTOCOL_MOD = path.join(DESKTOP_DIST_DIR, "protocol", "app-protocol.js");

  const displayArgs = process.platform === "linux" ? ["--ozone-platform=x11", "--disable-gpu"] : [];

  return await new Promise<ElectronBootMeasurement>((resolve, reject) => {
    const child = spawn(electronPath, ["--no-sandbox", ...displayArgs, input.harnessPath], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Electron ${input.run} boot probe timed out after 30s.\nstderr: ${stderr}`));
    }, 30_000);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const marker = stdout.split("\n").find((line) => line.startsWith("__BENCH_BOOT_RESULT__:"));
      if (code !== 0 || !marker) {
        reject(
          new Error(
            `Electron ${input.run} boot probe exited with code ${code}.\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(
          marker.slice("__BENCH_BOOT_RESULT__:".length),
        ) as ElectronBootMeasurement;
        resolve(parsed);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function writeBootHarnessScript(dir: string): Promise<string> {
  const harnessPath = path.join(dir, "boot-harness.cjs");
  const script = `
const path = require("node:path");
const { app, BrowserWindow, protocol, session } = require("electron");
const { createAppProtocolHandler } = require(process.env.PASEO_BENCH_PROTOCOL_MOD);

const runMode = process.env.PASEO_BENCH_RUN || "cold";
const userDataDir = process.env.PASEO_BENCH_USER_DATA;
const appDistDir = process.env.PASEO_BENCH_APP_DIST;

app.setPath("userData", userDataDir);
app.commandLine.appendSwitch("js-flags", "--optimize-for-size");
protocol.registerSchemesAsPrivileged([
  {
    scheme: "paseo",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      codeCache: true,
    },
  },
]);

app.whenReady().then(async () => {
  const handler = createAppProtocolHandler({ scheme: "paseo", appDistDir });
  protocol.handle("paseo", (request) => handler(request));

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await win.loadURL("paseo://app/");
  const metrics = await win.webContents.executeJavaScript(\`
    new Promise((resolve) => {
      const startedWait = performance.now();
      const poll = () => {
        const root = document.getElementById("root");
        const tti = globalThis.__PASEO_TTI_MS__;
        if (typeof tti === "number" && root && root.childElementCount > 0) {
          const nav = performance.getEntriesByType("navigation")[0];
          resolve({
            ttiMs: tti,
            domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : tti,
            loadEventMs: nav ? nav.loadEventEnd : tti,
            rootChildCount: root.childElementCount,
          });
          return;
        }
        if (performance.now() - startedWait > 15000) {
          const nav = performance.getEntriesByType("navigation")[0];
          resolve({
            ttiMs: typeof tti === "number" ? tti : performance.now(),
            domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : 0,
            loadEventMs: nav ? nav.loadEventEnd : 0,
            rootChildCount: root ? root.childElementCount : 0,
          });
          return;
        }
        setTimeout(poll, 16);
      };
      poll();
    })
  \`);

  // Wait briefly so Chromium flushes V8 code cache entries to disk cleanly on cold boot.
  await new Promise((r) => setTimeout(r, runMode === "cold" ? 400 : 150));

  const appMetrics = app.getAppMetrics();
  const rendererMetric = appMetrics.find((m) => m.type === "Tab") || appMetrics[0];
  const rendererRssMb = rendererMetric ? Math.round((rendererMetric.memory.workingSetSize / 1024) * 100) / 100 : 0;

  process.stdout.write(
    "__BENCH_BOOT_RESULT__:" +
      JSON.stringify({
        run: runMode,
        ttiMs: Math.round(metrics.ttiMs * 1000) / 1000,
        domContentLoadedMs: Math.round(metrics.domContentLoadedMs * 1000) / 1000,
        loadEventMs: Math.round(metrics.loadEventMs * 1000) / 1000,
        rootChildCount: metrics.rootChildCount,
        rendererRssMb,
        codeCacheFiles: 0,
        codeCacheBytes: 0,
      }) +
      "\\n",
  );
  await session.defaultSession.flushStorageData();
  win.destroy();
  app.quit();
}).catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + "\\n");
  app.exit(1);
});
`;
  await writeFile(harnessPath, script, "utf8");
  return harnessPath;
}

async function runBenchBoot(options: CliOptions) {
  const startedAllAt = performance.now();

  if (!existsSync(path.join(APP_DIST_DIR, "index.html"))) {
    throw new Error(
      `Desktop web dist missing at ${APP_DIST_DIR}. Run npm run build:desktop-web --workspace=@getpaseo/app first.`,
    );
  }
  const protocolModPath = path.join(DESKTOP_DIST_DIR, "protocol", "app-protocol.js");
  if (!existsSync(protocolModPath)) {
    throw new Error(
      `Desktop main dist missing at ${protocolModPath}. Run npm run build:main --workspace=@getpaseo/desktop first.`,
    );
  }

  const {
    analyzeDesktopBundle,
    DESKTOP_ENTRY_MAX_BROTLI_BYTES,
    DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES,
  } = await import(
    path.join(REPO_ROOT, "packages", "app", "scripts", "verify-desktop-bundle-budget.mjs")
  );
  const bundleReport = analyzeDesktopBundle(APP_DIST_DIR);

  const { createAppProtocolHandler, IMMUTABLE_ASSET_CACHE_CONTROL, REVALIDATE_CACHE_CONTROL } =
    await import(protocolModPath);
  const protocolHandler = createAppProtocolHandler({ scheme: "paseo", appDistDir: APP_DIST_DIR });

  const indexResp = await protocolHandler(new Request("paseo://app/"));
  const indexCacheControl = indexResp.headers.get("cache-control");
  const indexEtag = indexResp.headers.get("etag");

  const entryUrl = `paseo://app/${bundleReport.entryFile}`;
  const assetResp = await protocolHandler(new Request(entryUrl));
  const assetCacheControl = assetResp.headers.get("cache-control");
  const assetEtag = assetResp.headers.get("etag");
  const assetNotModifiedResp = assetEtag
    ? await protocolHandler(new Request(entryUrl, { headers: { "if-none-match": assetEtag } }))
    : null;

  const protocolHeadersOk =
    indexResp.status === 200 &&
    indexCacheControl === REVALIDATE_CACHE_CONTROL &&
    typeof indexEtag === "string" &&
    indexEtag.length > 0 &&
    assetResp.status === 200 &&
    assetCacheControl === IMMUTABLE_ASSET_CACHE_CONTROL &&
    typeof assetEtag === "string" &&
    assetEtag.length > 0 &&
    assetNotModifiedResp?.status === 304;

  let coldBoot: ElectronBootMeasurement | null = null;
  let warmBoot: ElectronBootMeasurement | null = null;
  let electronSkippedReason: string | null = null;

  if (options.skipElectron) {
    electronSkippedReason = "--skip-electron";
  } else {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-bench-boot-"));
    try {
      const userDataDir = path.join(tempRoot, "user-data");
      const harnessPath = await writeBootHarnessScript(tempRoot);

      const coldRaw = await runElectronBootProbe({ run: "cold", userDataDir, harnessPath });
      const codeCacheDir = path.join(userDataDir, "Code Cache", "js");
      const afterColdCache = await measureDirectoryStats(codeCacheDir);
      coldBoot = {
        ...coldRaw,
        codeCacheFiles: afterColdCache.files,
        codeCacheBytes: afterColdCache.bytes,
      };

      const warmRaw = await runElectronBootProbe({ run: "warm", userDataDir, harnessPath });
      const afterWarmCache = await measureDirectoryStats(codeCacheDir);
      warmBoot = {
        ...warmRaw,
        codeCacheFiles: afterWarmCache.files,
        codeCacheBytes: afterWarmCache.bytes,
      };
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const checks: SloCheck[] = [
    {
      name: "entry_uncompressed_bytes",
      passed: bundleReport.entryUncompressedBytes <= DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES,
      actual: bundleReport.entryUncompressedBytes,
      threshold: DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES,
      unit: "bytes",
    },
    {
      name: "entry_brotli_bytes",
      passed: bundleReport.entryBrotliBytes <= DESKTOP_ENTRY_MAX_BROTLI_BYTES,
      actual: bundleReport.entryBrotliBytes,
      threshold: DESKTOP_ENTRY_MAX_BROTLI_BYTES,
      unit: "bytes",
    },
    {
      name: "standalone_mermaid_sandbox",
      passed: bundleReport.hasMermaidSandboxHtml === true,
      actual: bundleReport.hasMermaidSandboxHtml === true,
      threshold: true,
      unit: "boolean",
    },
    {
      name: "no_forbidden_entry_markers",
      passed: bundleReport.forbiddenMatches.length === 0,
      actual: bundleReport.forbiddenMatches.length,
      threshold: 0,
      unit: "count",
    },
    {
      name: "protocol_v8_cache_headers",
      passed: protocolHeadersOk,
      actual: protocolHeadersOk,
      threshold: true,
      unit: "boolean",
    },
  ];

  if (coldBoot && warmBoot) {
    checks.push(
      {
        name: "cold_boot_tti_ms",
        passed: coldBoot.ttiMs < options.ttiBudgetMs,
        actual: coldBoot.ttiMs,
        threshold: options.ttiBudgetMs,
        unit: "ms",
      },
      {
        name: "warm_boot_tti_ms",
        passed: warmBoot.ttiMs < options.ttiBudgetMs,
        actual: warmBoot.ttiMs,
        threshold: options.ttiBudgetMs,
        unit: "ms",
      },
      {
        name: "v8_bytecode_cache_populated",
        passed: warmBoot.codeCacheFiles > 0 && warmBoot.codeCacheBytes > 0,
        actual: warmBoot.codeCacheFiles,
        threshold: 1,
        unit: "files",
      },
    );
  }

  const failures = checks.filter((check) => !check.passed).map((check) => check.name);
  const ok = failures.length === 0;

  return {
    suite: "bench:boot",
    ok,
    passed: ok,
    platform: process.platform,
    arch: process.arch,
    thresholds: {
      maxEntryUncompressedBytes: DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES,
      maxEntryBrotliBytes: DESKTOP_ENTRY_MAX_BROTLI_BYTES,
      coldBootTtiBudgetMs: options.ttiBudgetMs,
    },
    metrics: {
      bundle: {
        entryFile: bundleReport.entryFile,
        entryUncompressedBytes: bundleReport.entryUncompressedBytes,
        entryBrotliBytes: bundleReport.entryBrotliBytes,
        lazyChunkCount: bundleReport.lazyChunkCount,
        hasMermaidSandboxHtml: bundleReport.hasMermaidSandboxHtml,
        forbiddenMatches: bundleReport.forbiddenMatches,
      },
      protocolHeaders: {
        indexCacheControl,
        assetCacheControl,
        assetEtagPresent: typeof assetEtag === "string" && assetEtag.length > 0,
        conditional304Status: assetNotModifiedResp?.status ?? null,
      },
      coldBoot,
      warmBoot,
      electronSkippedReason,
      totalDurationMs: roundMs(performance.now() - startedAllAt),
    },
    checks,
    failures,
  };
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  const report = await runBenchBoot(options);
  const serialized = JSON.stringify(report, null, 2);
  if (options.outPath) {
    await mkdir(path.dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, `${serialized}\n`, "utf8");
  }
  process.stdout.write(`${serialized}\n`);
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ suite: "bench:boot", ok: false, passed: false, error: String(error) })}\n`,
  );
  process.exit(1);
});
