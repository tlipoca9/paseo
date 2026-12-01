/**
 * Unified 5-suite Paseo Performance SLO runner.
 *
 * Orchestrates all five end-state SLO benchmarks sequentially, parses their JSON reports,
 * emits a single aggregated JSON verdict to stdout (and optional `--out=<file>`), and exits
 * with a hard non-zero exit code if any suite fails its SLO thresholds.
 *
 * Suites:
 *   1. `boot`      (`npm run --silent bench:boot`)
 *   2. `stream`    (`npm run --silent bench:stream`)
 *   3. `idle`      (`npm run --silent bench:idle`)
 *   4. `switch`    (`npm run --silent bench:switch`)
 *   5. `fs-churn`  (`npm run --silent bench:fs-churn`)
 *
 * Usage:
 *   npm run bench:slo
 *   npm run bench:slo -- --suites=boot,stream,switch,fs-churn --out=/tmp/slo-report.json
 *   npm run bench:slo -- --idle-full
 */

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type SloSuiteName = "boot" | "stream" | "idle" | "switch" | "fs-churn";

const ALL_SUITES: readonly SloSuiteName[] = ["boot", "stream", "idle", "switch", "fs-churn"];

interface SuiteSpec {
  readonly name: SloSuiteName;
  readonly npmScript: string;
  readonly extraArgs: (options: CliOptions) => string[];
}

interface CliOptions {
  readonly suites: SloSuiteName[];
  readonly failFast: boolean;
  readonly skipElectron: boolean;
  readonly idleFull: boolean;
  readonly idleDurationSec: number | null;
  readonly outPath: string | null;
}

export interface SloSuiteExecutionResult {
  readonly suite: SloSuiteName;
  readonly npmScript: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly report: Record<string, unknown> | null;
  readonly error?: string;
}

const SUITE_SPECS: Readonly<Record<SloSuiteName, SuiteSpec>> = {
  boot: {
    name: "boot",
    npmScript: "bench:boot",
    extraArgs: (options) => (options.skipElectron ? ["--skip-electron"] : []),
  },
  stream: {
    name: "stream",
    npmScript: "bench:stream",
    extraArgs: () => [],
  },
  idle: {
    name: "idle",
    npmScript: "bench:idle",
    extraArgs: (options) => {
      const args: string[] = [];
      if (options.idleFull) args.push("--full");
      if (options.idleDurationSec !== null) args.push(`--duration-sec=${options.idleDurationSec}`);
      return args;
    },
  },
  switch: {
    name: "switch",
    npmScript: "bench:switch",
    extraArgs: () => [],
  },
  "fs-churn": {
    name: "fs-churn",
    npmScript: "bench:fs-churn",
    extraArgs: () => [],
  },
};

function parseCliOptions(argv: readonly string[]): CliOptions {
  let suites: SloSuiteName[] = [...ALL_SUITES];
  let failFast = false;
  let skipElectron = false;
  let idleFull = false;
  let idleDurationSec: number | null = null;
  let outPath: string | null = null;

  for (const arg of argv) {
    if (arg.startsWith("--suites=")) {
      const requested = arg
        .slice("--suites=".length)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      const valid: SloSuiteName[] = [];
      for (const name of requested) {
        if ((ALL_SUITES as readonly string[]).includes(name)) {
          valid.push(name as SloSuiteName);
        } else {
          throw new Error(`Unknown SLO suite: ${name}. Valid suites: ${ALL_SUITES.join(", ")}`);
        }
      }
      if (valid.length === 0) {
        throw new Error("--suites must include at least one valid suite");
      }
      suites = valid;
    } else if (arg === "--fail-fast") {
      failFast = true;
    } else if (arg === "--skip-electron") {
      skipElectron = true;
    } else if (arg === "--idle-full") {
      idleFull = true;
    } else if (arg.startsWith("--idle-duration-sec=")) {
      idleDurationSec = Math.max(2, Number.parseFloat(arg.slice("--idle-duration-sec=".length)));
    } else if (arg.startsWith("--out=")) {
      outPath = arg.slice("--out=".length).trim() || null;
    }
  }

  return { suites, failFast, skipElectron, idleFull, idleDurationSec, outPath };
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Extracts the last top-level JSON object printed to stdout by a benchmark child process. */
export function parseBenchmarkJsonOutput(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Fall through to scanning for the final top-level JSON block if pino/logs preceded it.
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as unknown;
      if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function runSuite(spec: SuiteSpec, options: CliOptions): Promise<SloSuiteExecutionResult> {
  const startedAt = performance.now();
  const extra = spec.extraArgs(options);
  const npmArgs = ["run", "--silent", spec.npmScript];
  if (extra.length > 0) {
    npmArgs.push("--", ...extra);
  }

  return await new Promise<SloSuiteExecutionResult>((resolve) => {
    const child = spawn("npm", npmArgs, {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      resolve({
        suite: spec.name,
        npmScript: spec.npmScript,
        ok: false,
        exitCode: 1,
        durationMs: roundMs(performance.now() - startedAt),
        report: null,
        error: String(error),
      });
    });
    child.on("close", (code) => {
      const exitCode = code ?? 1;
      const report = parseBenchmarkJsonOutput(stdout);
      const reportPassed =
        report !== null &&
        (report.ok === true || report.passed === true) &&
        report.ok !== false &&
        report.passed !== false;
      const ok = exitCode === 0 && reportPassed;
      resolve({
        suite: spec.name,
        npmScript: spec.npmScript,
        ok,
        exitCode,
        durationMs: roundMs(performance.now() - startedAt),
        report,
        ...(!ok && stderr.trim() ? { error: stderr.trim().slice(-2000) } : {}),
      });
    });
  });
}

async function main(): Promise<void> {
  const startedAllAt = performance.now();
  const options = parseCliOptions(process.argv.slice(2));
  const results: SloSuiteExecutionResult[] = [];

  for (const suiteName of options.suites) {
    const spec = SUITE_SPECS[suiteName];
    const result = await runSuite(spec, options);
    results.push(result);
    if (!result.ok && options.failFast) {
      break;
    }
  }

  const passedSuites = results.filter((entry) => entry.ok).map((entry) => entry.suite);
  const failedSuites = results.filter((entry) => !entry.ok).map((entry) => entry.suite);
  const ok = failedSuites.length === 0 && results.length === options.suites.length;

  const summary = {
    suite: "bench:slo",
    ok,
    passed: ok,
    platform: process.platform,
    arch: process.arch,
    requestedSuites: options.suites,
    passedSuites,
    failedSuites,
    totalDurationMs: roundMs(performance.now() - startedAllAt),
    results,
  };

  const serialized = JSON.stringify(summary, null, 2);
  if (options.outPath) {
    await mkdir(path.dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, `${serialized}\n`, "utf8");
  }
  process.stdout.write(`${serialized}\n`);
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ suite: "bench:slo", ok: false, passed: false, error: String(error) })}\n`,
  );
  process.exit(1);
});
