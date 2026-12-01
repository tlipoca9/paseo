import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { promisify } from "node:util";
import pino from "pino";
import { buildCheckoutStatusPayloadFromSnapshot } from "../src/server/checkout/status-projection.js";
import { createFileObserver } from "../src/server/file-observer/index.js";
import { WorkspaceGitServiceImpl } from "../src/server/workspace-git-service.js";

const execFileAsync = promisify(execFile);

const REPO_COUNT = 24;
const TOTAL_MUTATIONS = 10_000;
const COLD_SWITCH_SAMPLE_COUNT = 6;
const EVENT_LOOP_MONITOR_RESOLUTION_MS = 10;
const EVENT_LOOP_DELAY_P99_THRESHOLD_MS = 2;
const CACHED_CHECKOUT_STATUS_P99_THRESHOLD_MS = 2;
const COLD_SWITCH_RECOMPUTE_THRESHOLD_MS = 15;
const NATIVE_TRACKED_FILE_COUNT_THRESHOLD = 0;

interface LatencySummary {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

interface SloCheckResult {
  name: string;
  passed: boolean;
  actual: number;
  threshold: number;
  unit: string;
}

interface BenchFsChurnReport {
  suite: "bench:fs-churn";
  platform: NodeJS.Platform;
  arch: string;
  passed: boolean;
  thresholds: {
    eventLoopDelayP99Ms: number;
    nativeTrackedFileCount: number;
    cachedCheckoutStatusP99Ms: number;
    coldSwitchRecomputeMs: number;
  };
  workload: {
    repoCount: number;
    mutationsExecuted: number;
    branchSwitchesExecuted: number;
    focusedNotificationsObserved: number;
    focusTiers: {
      focused: number;
      warm: number;
      cold: number;
    };
  };
  metrics: {
    eventLoopDelayMs: {
      resolutionMs: number;
      rawP99Ms: number;
      p50Ms: number;
      p95Ms: number;
      p99Ms: number;
      maxMs: number;
    };
    nativeTrackedFileCount: {
      maxDuringChurn: number;
      final: number;
    };
    cachedCheckoutStatusMs: {
      warm: LatencySummary;
      postRestartSwr: LatencySummary;
    };
    coldSwitchRecomputeMs: LatencySummary;
    totalDurationMs: number;
  };
  checks: SloCheckResult[];
  failures: string[];
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function summarizeLatencies(samples: number[]): LatencySummary {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms: roundMs(percentile(sorted, 95)),
    p99Ms: roundMs(percentile(sorted, 99)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function createFixtureRepo(repoDir: string, index: number): Promise<void> {
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "user.name", "Paseo Bench"]);
  await runGit(repoDir, ["config", "user.email", "bench@paseo.test"]);
  await writeFile(path.join(repoDir, ".gitignore"), "node_modules/\ndist/\ntarget/\n", "utf8");
  await writeFile(
    path.join(repoDir, "src", "index.ts"),
    `export const repoIndex = ${index};\n`,
    "utf8",
  );
  await writeFile(
    path.join(repoDir, "src", "utils.ts"),
    `export function label(): string {\n  return "repo-${index}";\n}\n`,
    "utf8",
  );
  await writeFile(path.join(repoDir, "README.md"), `# Repo ${index}\n`, "utf8");
  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, ["commit", "-m", "initial commit"]);
  await runGit(repoDir, ["checkout", "-b", "feature"]);
  await writeFile(
    path.join(repoDir, "src", "feature.ts"),
    `export const featureBranch = ${index};\n`,
    "utf8",
  );
  await runGit(repoDir, ["add", "."]);
  await runGit(repoDir, ["commit", "-m", "feature commit"]);
  await runGit(repoDir, ["checkout", "main"]);
}

async function createAllFixtureRepos(reposRoot: string, count: number): Promise<string[]> {
  const repoDirs = Array.from({ length: count }, (_, index) =>
    path.join(reposRoot, `repo-${String(index).padStart(2, "0")}`),
  );
  const concurrency = 6;
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (nextIndex < repoDirs.length) {
      const current = nextIndex;
      nextIndex += 1;
      const repoDir = repoDirs[current];
      if (repoDir) {
        await createFixtureRepo(repoDir, current);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return repoDirs;
}

interface ChurnWorkerResult {
  mutationsExecuted: number;
  branchSwitchesExecuted: number;
}

function runExternalChurnWorker(
  repoDirs: string[],
  totalMutations: number,
): Promise<ChurnWorkerResult> {
  const workerScript = `
    const { execFileSync } = require("node:child_process");
    const fs = require("node:fs");
    const path = require("node:path");

    const repoDirs = JSON.parse(process.argv[1]);
    const totalMutations = Number(process.argv[2]);
    let mutationsExecuted = 0;
    let branchSwitchesExecuted = 0;

    for (const repoDir of repoDirs) {
      fs.mkdirSync(path.join(repoDir, "node_modules", "pkg-a"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "dist"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "target", "debug"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "src", "churn"), { recursive: true });
    }

    const switchTargets = [0, 1, 2, 3, 4, 8, 12, 16, 20];
    for (const idx of switchTargets) {
      const repoDir = repoDirs[idx];
      if (!repoDir) continue;
      execFileSync("git", ["checkout", "-q", "feature"], { cwd: repoDir, stdio: "ignore" });
      branchSwitchesExecuted += 1;
    }

    const ignoredTargets = [
      ["node_modules", "pkg-a", "mod-"],
      ["dist", "chunk-"],
      ["target", "debug", "obj-"],
    ];

    for (let i = 0; i < totalMutations; i += 1) {
      const repoDir = repoDirs[i % repoDirs.length];
      if (i % 5 === 0) {
        const slot = i % 24;
        const filePath = path.join(repoDir, "src", "churn", "file-" + slot + ".ts");
        fs.writeFileSync(filePath, "export const v = " + i + ";\\n");
      } else {
        const group = ignoredTargets[i % ignoredTargets.length];
        const slot = i % 40;
        const filePath = path.join(repoDir, ...group.slice(0, -1), group[group.length - 1] + slot + ".js");
        fs.writeFileSync(filePath, "module.exports = " + i + ";\\n");
      }
      mutationsExecuted += 1;
    }

    for (const idx of switchTargets) {
      const repoDir = repoDirs[idx];
      if (!repoDir) continue;
      execFileSync("git", ["checkout", "-q", "main"], { cwd: repoDir, stdio: "ignore" });
      branchSwitchesExecuted += 1;
    }

    process.stdout.write(JSON.stringify({ mutationsExecuted, branchSwitchesExecuted }));
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-e", workerScript, JSON.stringify(repoDirs), String(totalMutations)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Churn worker exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      const parsed: unknown = JSON.parse(stdout.trim());
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("mutationsExecuted" in parsed) ||
        !("branchSwitchesExecuted" in parsed) ||
        typeof parsed.mutationsExecuted !== "number" ||
        typeof parsed.branchSwitchesExecuted !== "number"
      ) {
        reject(new Error(`Unexpected churn worker payload: ${stdout}`));
        return;
      }
      resolve({
        mutationsExecuted: parsed.mutationsExecuted,
        branchSwitchesExecuted: parsed.branchSwitchesExecuted,
      });
    });
  });
}

async function measureCachedCheckoutStatus(
  service: WorkspaceGitServiceImpl,
  repoDirs: string[],
  prefix: string,
): Promise<LatencySummary> {
  const samples: number[] = [];
  for (let index = 0; index < repoDirs.length; index += 1) {
    const repoDir = repoDirs[index];
    if (!repoDir) {
      continue;
    }
    const startedAt = performance.now();
    const snapshot = await service.getSnapshot(repoDir, {
      includeForge: false,
      reason: `${prefix}-${index}`,
    });
    const payload = buildCheckoutStatusPayloadFromSnapshot({
      cwd: repoDir,
      requestId: `${prefix}-${index}`,
      snapshot,
    });
    const elapsedMs = performance.now() - startedAt;
    if (!payload.isGit) {
      throw new Error(`Expected git checkout_status payload for ${repoDir}`);
    }
    samples.push(elapsedMs);
  }
  return summarizeLatencies(samples);
}

async function runBenchmark(): Promise<BenchFsChurnReport> {
  const startedAllAt = performance.now();
  const rootDir = await mkdtemp(path.join(tmpdir(), "paseo-bench-fs-churn-"));
  const paseoHome = path.join(rootDir, "paseo-home");
  const reposRoot = path.join(rootDir, "repos");
  const logger = pino({ level: "silent" });

  let fileObserver1 = createFileObserver();
  let service1: WorkspaceGitServiceImpl | null = null;
  let fileObserver2: ReturnType<typeof createFileObserver> | null = null;
  let service2: WorkspaceGitServiceImpl | null = null;

  try {
    await mkdir(paseoHome, { recursive: true });
    await mkdir(reposRoot, { recursive: true });

    const repoDirs = await createAllFixtureRepos(reposRoot, REPO_COUNT);

    service1 = new WorkspaceGitServiceImpl({
      logger,
      paseoHome,
      fileObserver: fileObserver1,
    });

    const subscriptions: Array<{ unsubscribe: () => void }> = [];
    let focusedNotificationsObserved = 0;

    for (let index = 0; index < repoDirs.length; index += 1) {
      const repoDir = repoDirs[index];
      if (!repoDir) {
        continue;
      }
      const subscription = service1.registerWorkspace({ cwd: repoDir }, () => {
        if (index === 0) {
          focusedNotificationsObserved += 1;
        }
      });
      subscriptions.push(subscription);
    }

    // Prime snapshots for all 24 repos so persisted SWR cache is warm.
    await Promise.all(
      repoDirs.map((repoDir) =>
        service1?.getSnapshot(repoDir, {
          includeForge: false,
          reason: "bench-prime",
        }),
      ),
    );

    // Establish LRU focus tiers: repo-00 focused (1), repo-01..03 warm (3), repo-04..23 cold (20).
    for (const focusIdx of [3, 2, 1, 0]) {
      const repoDir = repoDirs[focusIdx];
      if (repoDir) {
        await service1.setFocusedWorkspace(repoDir);
      }
    }

    const focusTiers = { focused: 0, warm: 0, cold: 0 };
    for (const repoDir of repoDirs) {
      const tier = service1.getFocusTier(repoDir);
      if (tier === "focused") {
        focusTiers.focused += 1;
      } else if (tier === "warm") {
        focusTiers.warm += 1;
      } else {
        focusTiers.cold += 1;
      }
    }

    // Allow initial setup events to settle before starting churn telemetry.
    await sleep(300);

    let maxNativeTrackedFileCount = fileObserver1.getDiagnostics().nativeTrackedFileCount;
    const pollTimer = setInterval(() => {
      const tracked = fileObserver1.getDiagnostics().nativeTrackedFileCount;
      if (tracked > maxNativeTrackedFileCount) {
        maxNativeTrackedFileCount = tracked;
      }
    }, 50);

    const loopMonitor = monitorEventLoopDelay({ resolution: EVENT_LOOP_MONITOR_RESOLUTION_MS });
    loopMonitor.enable();

    const churnResult = await runExternalChurnWorker(repoDirs, TOTAL_MUTATIONS);

    // Keep monitoring briefly so trailing FSEvents bursts and coalesced callbacks are captured.
    await sleep(350);

    loopMonitor.disable();
    clearInterval(pollTimer);

    const finalNativeTrackedFileCount = fileObserver1.getDiagnostics().nativeTrackedFileCount;
    if (finalNativeTrackedFileCount > maxNativeTrackedFileCount) {
      maxNativeTrackedFileCount = finalNativeTrackedFileCount;
    }

    // Node's ELDHistogram records `resolution + delay`; subtract `resolution` to obtain event-loop lag.
    const rawP99Ms = roundMs(loopMonitor.percentile(99) / 1e6);
    const eventLoopDelayMs = {
      resolutionMs: EVENT_LOOP_MONITOR_RESOLUTION_MS,
      rawP99Ms,
      p50Ms: roundMs(
        Math.max(0, loopMonitor.percentile(50) / 1e6 - EVENT_LOOP_MONITOR_RESOLUTION_MS),
      ),
      p95Ms: roundMs(
        Math.max(0, loopMonitor.percentile(95) / 1e6 - EVENT_LOOP_MONITOR_RESOLUTION_MS),
      ),
      p99Ms: roundMs(
        Math.max(0, loopMonitor.percentile(99) / 1e6 - EVENT_LOOP_MONITOR_RESOLUTION_MS),
      ),
      maxMs: roundMs(Math.max(0, loopMonitor.max / 1e6 - EVENT_LOOP_MONITOR_RESOLUTION_MS)),
    };

    // Measure warm in-memory cached checkout_status hits across all 24 repos.
    const warmCachedSummary = await measureCachedCheckoutStatus(service1, repoDirs, "warm-hit");

    // Persist snapshots and simulate daemon restart to verify persisted SWR < 2 ms hits.
    await service1.flushPersistedSnapshots();
    for (const subscription of subscriptions) {
      subscription.unsubscribe();
    }
    await service1.dispose();
    service1 = null;
    await fileObserver1.close();

    fileObserver2 = createFileObserver();
    service2 = new WorkspaceGitServiceImpl({
      logger,
      paseoHome,
      fileObserver: fileObserver2,
    });
    await service2.waitForSnapshotHydration();

    const postRestartSwrSummary = await measureCachedCheckoutStatus(
      service2,
      repoDirs,
      "restart-swr",
    );

    // Mutate cold repos outside observation, then measure cold-to-focused switch recompute latency.
    const coldSwitchSamples: number[] = [];
    const coldStartIndex = REPO_COUNT - COLD_SWITCH_SAMPLE_COUNT;
    for (let index = coldStartIndex; index < REPO_COUNT; index += 1) {
      const repoDir = repoDirs[index];
      if (!repoDir) {
        continue;
      }
      await writeFile(
        path.join(repoDir, "src", "cold-switch-dirty.ts"),
        `export const coldDirty = ${index};\n`,
        "utf8",
      );
      const startedAt = performance.now();
      await service2.setFocusedWorkspace(repoDir);
      const recomputed = await service2.getSnapshot(repoDir, {
        force: true,
        includeForge: false,
        reason: `cold-switch-${index}`,
      });
      const payload = buildCheckoutStatusPayloadFromSnapshot({
        cwd: repoDir,
        requestId: `cold-switch-${index}`,
        snapshot: recomputed,
      });
      const elapsedMs = performance.now() - startedAt;
      if (!payload.isGit || payload.isDirty !== true) {
        throw new Error(`Expected dirty recomputed checkout_status on cold switch for ${repoDir}`);
      }
      coldSwitchSamples.push(elapsedMs);
    }

    const coldSwitchSummary = summarizeLatencies(coldSwitchSamples);
    const cachedWorstP99Ms = Math.max(warmCachedSummary.p99Ms, postRestartSwrSummary.p99Ms);

    const checks: SloCheckResult[] = [
      {
        name: "eventLoopDelayP99Ms",
        passed: eventLoopDelayMs.p99Ms < EVENT_LOOP_DELAY_P99_THRESHOLD_MS,
        actual: eventLoopDelayMs.p99Ms,
        threshold: EVENT_LOOP_DELAY_P99_THRESHOLD_MS,
        unit: "ms",
      },
      {
        name: "nativeTrackedFileCount",
        passed: maxNativeTrackedFileCount === NATIVE_TRACKED_FILE_COUNT_THRESHOLD,
        actual: maxNativeTrackedFileCount,
        threshold: NATIVE_TRACKED_FILE_COUNT_THRESHOLD,
        unit: "files",
      },
      {
        name: "cachedCheckoutStatusP99Ms",
        passed: cachedWorstP99Ms < CACHED_CHECKOUT_STATUS_P99_THRESHOLD_MS,
        actual: cachedWorstP99Ms,
        threshold: CACHED_CHECKOUT_STATUS_P99_THRESHOLD_MS,
        unit: "ms",
      },
      {
        name: "coldSwitchRecomputeP95Ms",
        passed: coldSwitchSummary.p95Ms < COLD_SWITCH_RECOMPUTE_THRESHOLD_MS,
        actual: coldSwitchSummary.p95Ms,
        threshold: COLD_SWITCH_RECOMPUTE_THRESHOLD_MS,
        unit: "ms",
      },
    ];

    const failures = checks
      .filter((check) => !check.passed)
      .map(
        (check) =>
          `${check.name} failed: actual=${check.actual}${check.unit}, threshold=${check.threshold}${check.unit}`,
      );

    if (focusTiers.focused !== 1 || focusTiers.warm !== 3 || focusTiers.cold !== REPO_COUNT - 4) {
      failures.push(
        `Unexpected focus tier counts: focused=${focusTiers.focused}, warm=${focusTiers.warm}, cold=${focusTiers.cold}`,
      );
    }

    return {
      suite: "bench:fs-churn",
      platform: process.platform,
      arch: process.arch,
      passed: failures.length === 0,
      thresholds: {
        eventLoopDelayP99Ms: EVENT_LOOP_DELAY_P99_THRESHOLD_MS,
        nativeTrackedFileCount: NATIVE_TRACKED_FILE_COUNT_THRESHOLD,
        cachedCheckoutStatusP99Ms: CACHED_CHECKOUT_STATUS_P99_THRESHOLD_MS,
        coldSwitchRecomputeMs: COLD_SWITCH_RECOMPUTE_THRESHOLD_MS,
      },
      workload: {
        repoCount: REPO_COUNT,
        mutationsExecuted: churnResult.mutationsExecuted,
        branchSwitchesExecuted: churnResult.branchSwitchesExecuted,
        focusedNotificationsObserved,
        focusTiers,
      },
      metrics: {
        eventLoopDelayMs,
        nativeTrackedFileCount: {
          maxDuringChurn: maxNativeTrackedFileCount,
          final: finalNativeTrackedFileCount,
        },
        cachedCheckoutStatusMs: {
          warm: warmCachedSummary,
          postRestartSwr: postRestartSwrSummary,
        },
        coldSwitchRecomputeMs: coldSwitchSummary,
        totalDurationMs: roundMs(performance.now() - startedAllAt),
      },
      checks,
      failures,
    };
  } finally {
    if (service1) {
      await service1.dispose();
    }
    if (service2) {
      await service2.dispose();
    }
    await fileObserver1.close();
    if (fileObserver2) {
      await fileObserver2.close();
    }
    await rm(rootDir, { recursive: true, force: true });
  }
}

const report = await runBenchmark();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exitCode = report.passed ? 0 : 1;
