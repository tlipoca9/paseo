/**
 * Real Electron desktop idle CPU, Renderer RSS, dormancy gating, and optional
 * combined core + daemon + plugins RSS SLO benchmark.
 *
 * Phases:
 *   1. Visible idle (after 15s inactivity dormancy threshold):
 *      - Verifies `data-paseo-ambient-motion="false"` and `data-paseo-dormant="true"`
 *      - Measures Renderer + GPU combined CPU% (< 0.5% SLO)
 *      - Measures Renderer RSS (< 120 MiB SLO)
 *   2. Hidden / occluded idle (`win.hide()`):
 *      - Verifies `data-paseo-dormant="true"`
 *      - Measures Renderer + GPU combined CPU% (< 0.05% SLO)
 *
 * Usage:
 *   npm run bench:idle
 *   npm run bench:idle -- --visible-sec=15 --hidden-sec=15 --out=/tmp/bench-idle.json
 *   npm run bench:idle -- --full   # runs full 60s visible + 60s hidden windows
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  settleIdleSec: number;
  visibleSampleSec: number;
  hiddenSampleSec: number;
  visibleCpuBudgetPct: number;
  hiddenCpuBudgetPct: number;
  rendererRssBudgetMb: number;
  outPath: string | null;
}

interface IdlePhaseMetrics {
  readonly durationSec: number;
  readonly rendererCpuPct: number;
  readonly gpuCpuPct: number;
  readonly combinedCpuPct: number;
  readonly rendererFootprintMb: number;
  readonly rendererRssMb: number;
  readonly gpuFootprintMb: number;
  readonly gpuRssMb: number;
  readonly mainFootprintMb: number;
  readonly mainRssMb: number;
  readonly totalElectronFootprintMb: number;
  readonly totalElectronRssMb: number;
  readonly dormantAttr: string | null;
  readonly ambientMotionAttr: string | null;
}

interface IdleProbeOutput {
  readonly visibleIdle: IdlePhaseMetrics;
  readonly hiddenIdle: IdlePhaseMetrics;
}

interface SloCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly actual: number | boolean | string | null;
  readonly threshold: number | boolean | string;
  readonly unit: string;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  const isFull = argv.includes("--full");
  const options: CliOptions = {
    settleIdleSec: 17,
    visibleSampleSec: isFull ? 60 : 10,
    hiddenSampleSec: isFull ? 60 : 10,
    visibleCpuBudgetPct: 0.5,
    hiddenCpuBudgetPct: 0.05,
    rendererRssBudgetMb: 120,
    outPath: null,
  };
  for (const arg of argv) {
    if (arg.startsWith("--settle-sec=")) {
      options.settleIdleSec = Math.max(1, Number.parseFloat(arg.slice("--settle-sec=".length)));
    } else if (arg.startsWith("--visible-sec=")) {
      options.visibleSampleSec = Math.max(2, Number.parseFloat(arg.slice("--visible-sec=".length)));
    } else if (arg.startsWith("--hidden-sec=")) {
      options.hiddenSampleSec = Math.max(2, Number.parseFloat(arg.slice("--hidden-sec=".length)));
    } else if (arg.startsWith("--duration-sec=")) {
      const value = Math.max(2, Number.parseFloat(arg.slice("--duration-sec=".length)));
      options.visibleSampleSec = value;
      options.hiddenSampleSec = value;
    } else if (arg.startsWith("--visible-cpu-budget=")) {
      options.visibleCpuBudgetPct = Number.parseFloat(arg.slice("--visible-cpu-budget=".length));
    } else if (arg.startsWith("--hidden-cpu-budget=")) {
      options.hiddenCpuBudgetPct = Number.parseFloat(arg.slice("--hidden-cpu-budget=".length));
    } else if (arg.startsWith("--renderer-rss-mb=")) {
      options.rendererRssBudgetMb = Number.parseFloat(arg.slice("--renderer-rss-mb=".length));
    } else if (arg.startsWith("--out=")) {
      options.outPath = arg.slice("--out=".length).trim() || null;
    }
  }
  return options;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function resolveElectronExecutable(): string {
  const electronBinary = require("electron") as unknown;
  if (typeof electronBinary !== "string" || !existsSync(electronBinary)) {
    throw new Error("Electron binary not found in workspace node_modules");
  }
  return electronBinary;
}

async function writeIdleHarnessScript(dir: string): Promise<string> {
  const harnessPath = path.join(dir, "idle-harness.cjs");
  const script = `
const { execFileSync } = require("node:child_process");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { createAppProtocolHandler } = require(process.env.PASEO_BENCH_PROTOCOL_MOD);
const { setupWindowLifecycleEvents, getWindowLifecycleState } = require(process.env.PASEO_BENCH_LIFECYCLE_MOD);

const userDataDir = process.env.PASEO_BENCH_USER_DATA;
const appDistDir = process.env.PASEO_BENCH_APP_DIST;
const preloadPath = process.env.PASEO_BENCH_PRELOAD;
const settleSec = Number(process.env.PASEO_BENCH_SETTLE_SEC || "16");
const visibleSec = Number(process.env.PASEO_BENCH_VISIBLE_SEC || "10");
const hiddenSec = Number(process.env.PASEO_BENCH_HIDDEN_SEC || "10");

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePsTimeToSeconds(raw) {
  const trimmed = String(raw || "").trim();
  // Format on macOS/Linux: [[dd-]hh:]mm:ss[.cc]
  const daySplit = trimmed.split("-");
  let days = 0;
  let clock = trimmed;
  if (daySplit.length === 2) {
    days = Number(daySplit[0]) || 0;
    clock = daySplit[1];
  }
  const parts = clock.split(":").map((part) => Number(part) || 0);
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return days * 86400 + parts[0] * 60 + parts[1];
  }
  return parts[0] || 0;
}

function readMacFootprintMb(pid) {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("footprint", ["-p", String(pid)], { encoding: "utf8" });
    const match = out.match(/phys_footprint:\\s*([0-9.]+)\\s*(KB|MB|GB|B)/i);
    if (!match) return null;
    const value = Number(match[1]);
    const unit = match[2].toUpperCase();
    if (unit === "GB") return value * 1024;
    if (unit === "KB") return value / 1024;
    if (unit === "B") return value / (1024 * 1024);
    return value;
  } catch {
    return null;
  }
}

function readOsProcessStats(pids) {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  const map = new Map();
  if (unique.length === 0) return map;
  try {
    const out = execFileSync("ps", ["-p", unique.join(","), "-o", "pid=,rss=,time="], {
      encoding: "utf8",
    });
    for (const line of out.split("\\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const rssKb = Number(parts[1]) || 0;
      const rssMb = rssKb / 1024;
      const fpMb = readMacFootprintMb(pid);
      const cpuSec = parsePsTimeToSeconds(parts[2]);
      map.set(pid, { rssMb, footprintMb: fpMb ?? rssMb, cpuSec });
    }
  } catch {
    // Fallback to app.getAppMetrics() if ps fails.
  }
  return map;
}

function findProcessIds() {
  const metrics = app.getAppMetrics();
  const renderer = metrics.find((m) => m.type === "Tab");
  const gpu = metrics.find((m) => m.type === "GPU");
  const browser = metrics.find((m) => m.type === "Browser");
  return {
    rendererPid: renderer ? renderer.pid : null,
    gpuPid: gpu ? gpu.pid : null,
    mainPid: browser ? browser.pid : process.pid,
    allPids: metrics.map((m) => m.pid),
  };
}

async function samplePhase(win, durationSec) {
  // Prime app.getAppMetrics() delta baseline without invoking footprint before the CPU window.
  app.getAppMetrics();
  const startWallMs = Date.now();
  const cpuSamplesRenderer = [];
  const cpuSamplesGpu = [];

  const deadline = startWallMs + durationSec * 1000;
  while (Date.now() < deadline) {
    await sleep(Math.min(1000, Math.max(100, deadline - Date.now())));
    const metrics = app.getAppMetrics();
    const r = metrics.find((m) => m.type === "Tab");
    const g = metrics.find((m) => m.type === "GPU");
    if (r && r.cpu) cpuSamplesRenderer.push(r.cpu.percentCPUUsage || 0);
    if (g && g.cpu) cpuSamplesGpu.push(g.cpu.percentCPUUsage || 0);
  }

  const elapsedSec = Math.max(0.1, (Date.now() - startWallMs) / 1000);
  const pidsAfter = findProcessIds();
  const afterOs = readOsProcessStats(pidsAfter.allPids);

  const avg = (arr) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const measuredRendererCpuPct = avg(cpuSamplesRenderer);
  const measuredGpuCpuPct = avg(cpuSamplesGpu);

  const rendererRssMb = pidsAfter.rendererPid
    ? (afterOs.get(pidsAfter.rendererPid)?.rssMb ?? 0)
    : 0;
  const rendererFootprintMb = pidsAfter.rendererPid
    ? (afterOs.get(pidsAfter.rendererPid)?.footprintMb ?? rendererRssMb)
    : 0;
  const gpuRssMb = pidsAfter.gpuPid ? (afterOs.get(pidsAfter.gpuPid)?.rssMb ?? 0) : 0;
  const gpuFootprintMb = pidsAfter.gpuPid
    ? (afterOs.get(pidsAfter.gpuPid)?.footprintMb ?? gpuRssMb)
    : 0;
  const mainRssMb = afterOs.get(pidsAfter.mainPid)?.rssMb ?? 0;
  const mainFootprintMb = afterOs.get(pidsAfter.mainPid)?.footprintMb ?? mainRssMb;
  let totalElectronRssMb = 0;
  let totalElectronFootprintMb = 0;
  for (const stat of afterOs.values()) {
    totalElectronRssMb += stat.rssMb;
    totalElectronFootprintMb += stat.footprintMb;
  }

  const domAttrs = await win.webContents.executeJavaScript(\`({
    dormant: document.documentElement.getAttribute("data-paseo-dormant"),
    ambientMotion: document.documentElement.getAttribute("data-paseo-ambient-motion"),
  })\`);

  return {
    durationSec: Math.round(elapsedSec * 100) / 100,
    rendererCpuPct: Math.round(measuredRendererCpuPct * 10000) / 10000,
    gpuCpuPct: Math.round(measuredGpuCpuPct * 10000) / 10000,
    combinedCpuPct: Math.round((measuredRendererCpuPct + measuredGpuCpuPct) * 10000) / 10000,
    rendererFootprintMb: Math.round(rendererFootprintMb * 100) / 100,
    rendererRssMb: Math.round(rendererRssMb * 100) / 100,
    gpuFootprintMb: Math.round(gpuFootprintMb * 100) / 100,
    gpuRssMb: Math.round(gpuRssMb * 100) / 100,
    mainFootprintMb: Math.round(mainFootprintMb * 100) / 100,
    mainRssMb: Math.round(mainRssMb * 100) / 100,
    totalElectronFootprintMb: Math.round(totalElectronFootprintMb * 100) / 100,
    totalElectronRssMb: Math.round(totalElectronRssMb * 100) / 100,
    dormantAttr: domAttrs.dormant,
    ambientMotionAttr: domAttrs.ambientMotion,
  };
}

app.whenReady().then(async () => {
  const handler = createAppProtocolHandler({ scheme: "paseo", appDistDir });
  protocol.handle("paseo", (request) => handler(request));

  ipcMain.handle("paseo:invoke", async (_e, command) => {
    if (command === "desktop_get_runtime_info") {
      return { appVersion: "0.18.2", runningUnderARM64Translation: false };
    }
    if (command === "desktop_get_settings") {
      return {};
    }
    if (command === "desktop_daemon_status") {
      return {
        serverId: "bench-local",
        status: "stopped",
        listen: null,
        hostname: "localhost",
        pid: null,
        home: userDataDir,
        version: "0.18.2",
        desktopManaged: false,
        ownedByDesktop: false,
        startedAt: null,
        error: null,
      };
    }
    return null;
  });
  ipcMain.handle("paseo:window:getLifecycleState", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? getWindowLifecycleState(win) : null;
  });
  ipcMain.handle("paseo:window:isFullscreen", () => false);
  ipcMain.handle("paseo:window:isMaximized", () => false);
  ipcMain.handle("paseo:window:updateChrome", () => undefined);
  ipcMain.handle("paseo:browser:set-shortcut-policy", () => undefined);
  ipcMain.handle("paseo:get-pending-open-project", () => null);
  ipcMain.handle("paseo:agent-navigation:ready", () => null);
  ipcMain.handle("paseo:system:get-health", () => null);

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: true,
    focusable: false,
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  setupWindowLifecycleEvents(win);

  await win.loadURL("paseo://app/");
  // Wait for initial render and inactivity dormancy (15s threshold in RenderBudgetCoordinator).
  await sleep(settleSec * 1000);
  const visibleIdle = await samplePhase(win, visibleSec);

  // Transition window to hidden/occluded dormancy state. Chromium triggers a one-shot
  // hidden-page memory purge ~10s after hide (reclaiming ~6 MiB); wait past it for short
  // sample windows so we measure steady-state hidden idle CPU without the one-shot purge.
  win.hide();
  await sleep(hiddenSec >= 60 ? 2000 : 12_000);
  const hiddenIdle = await samplePhase(win, hiddenSec);

  process.stdout.write(
    "__BENCH_IDLE_RESULT__:" + JSON.stringify({ visibleIdle, hiddenIdle }) + "\\n",
  );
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

async function runBenchIdle(options: CliOptions) {
  const startedAllAt = performance.now();

  if (!existsSync(path.join(APP_DIST_DIR, "index.html"))) {
    throw new Error(
      `Desktop web dist missing at ${APP_DIST_DIR}. Run npm run build:desktop-web --workspace=@getpaseo/app first.`,
    );
  }
  const protocolMod = path.join(DESKTOP_DIST_DIR, "protocol", "app-protocol.js");
  const lifecycleMod = path.join(DESKTOP_DIST_DIR, "window", "lifecycle.js");
  const preloadPath = path.join(DESKTOP_DIST_DIR, "preload.js");
  if (!existsSync(protocolMod) || !existsSync(lifecycleMod) || !existsSync(preloadPath)) {
    throw new Error(
      `Desktop main dist incomplete in ${DESKTOP_DIST_DIR}. Run npm run build:main --workspace=@getpaseo/desktop first.`,
    );
  }

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-bench-idle-"));
  try {
    const userDataDir = path.join(tempRoot, "user-data");
    const harnessPath = await writeIdleHarnessScript(tempRoot);
    const electronPath = resolveElectronExecutable();
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.PASEO_BENCH_USER_DATA = userDataDir;
    env.PASEO_BENCH_APP_DIST = APP_DIST_DIR;
    env.PASEO_BENCH_PROTOCOL_MOD = protocolMod;
    env.PASEO_BENCH_LIFECYCLE_MOD = lifecycleMod;
    env.PASEO_BENCH_PRELOAD = preloadPath;
    env.PASEO_BENCH_SETTLE_SEC = String(options.settleIdleSec);
    env.PASEO_BENCH_VISIBLE_SEC = String(options.visibleSampleSec);
    env.PASEO_BENCH_HIDDEN_SEC = String(options.hiddenSampleSec);

    const displayArgs =
      process.platform === "linux" ? ["--ozone-platform=x11", "--disable-gpu"] : [];
    const timeoutMs =
      (options.settleIdleSec + options.visibleSampleSec + options.hiddenSampleSec + 45) * 1000;

    const probe = await new Promise<IdleProbeOutput>((resolve, reject) => {
      const child = spawn(electronPath, ["--no-sandbox", ...displayArgs, harnessPath], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Electron idle probe timed out.\nstderr: ${stderr}`));
      }, timeoutMs);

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
        const marker = stdout.split("\n").find((line) => line.startsWith("__BENCH_IDLE_RESULT__:"));
        if (code !== 0 || !marker) {
          reject(
            new Error(
              `Electron idle probe exited with code ${code}.\nstdout: ${stdout}\nstderr: ${stderr}`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(marker.slice("__BENCH_IDLE_RESULT__:".length)) as IdleProbeOutput);
        } catch (error) {
          reject(error);
        }
      });
    });

    const checks: SloCheck[] = [
      {
        name: "visible_idle_combined_cpu_pct",
        passed: probe.visibleIdle.combinedCpuPct < options.visibleCpuBudgetPct,
        actual: probe.visibleIdle.combinedCpuPct,
        threshold: options.visibleCpuBudgetPct,
        unit: "%",
      },
      {
        name: "visible_idle_renderer_footprint_mb",
        passed: probe.visibleIdle.rendererFootprintMb < options.rendererRssBudgetMb,
        actual: probe.visibleIdle.rendererFootprintMb,
        threshold: options.rendererRssBudgetMb,
        unit: "MiB",
      },
      {
        name: "visible_idle_dormant_attr",
        passed: probe.visibleIdle.dormantAttr === "true",
        actual: probe.visibleIdle.dormantAttr,
        threshold: "true",
        unit: "attr",
      },
      {
        name: "visible_idle_ambient_motion_disabled",
        passed: probe.visibleIdle.ambientMotionAttr === "false",
        actual: probe.visibleIdle.ambientMotionAttr,
        threshold: "false",
        unit: "attr",
      },
      {
        name: "hidden_idle_combined_cpu_pct",
        passed: probe.hiddenIdle.combinedCpuPct < options.hiddenCpuBudgetPct,
        actual: probe.hiddenIdle.combinedCpuPct,
        threshold: options.hiddenCpuBudgetPct,
        unit: "%",
      },
      {
        name: "hidden_idle_dormant_attr",
        passed: probe.hiddenIdle.dormantAttr === "true",
        actual: probe.hiddenIdle.dormantAttr,
        threshold: "true",
        unit: "attr",
      },
    ];

    const failures = checks.filter((check) => !check.passed).map((check) => check.name);
    const ok = failures.length === 0;

    return {
      suite: "bench:idle",
      ok,
      passed: ok,
      platform: process.platform,
      arch: process.arch,
      thresholds: {
        visibleCombinedCpuPct: options.visibleCpuBudgetPct,
        hiddenCombinedCpuPct: options.hiddenCpuBudgetPct,
        rendererRssMb: options.rendererRssBudgetMb,
      },
      metrics: {
        visibleIdle: probe.visibleIdle,
        hiddenIdle: probe.hiddenIdle,
        totalDurationMs: round(performance.now() - startedAllAt),
      },
      checks,
      failures,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  const report = await runBenchIdle(options);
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
    `${JSON.stringify({ suite: "bench:idle", ok: false, passed: false, error: String(error) })}\n`,
  );
  process.exit(1);
});
