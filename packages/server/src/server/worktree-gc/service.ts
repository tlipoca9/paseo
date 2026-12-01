import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type pino from "pino";
import type { NativeWorkspaceEngine } from "@getpaseo/native-engine";
import { READ_ONLY_GIT_ENV } from "../checkout-git-utils.js";
import { tryCreateNativeWorkspaceEngine } from "../native-engine-runtime.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { areEquivalentPaths } from "../../utils/path.js";
import { runGitCommand, type RunGitCommand } from "../../utils/run-git-command.js";
import {
  deletePaseoWorktree,
  isPaseoOwnedWorktreeCwd,
  resolvePaseoWorktreesBaseRoot,
} from "../../utils/worktree.js";
import { hasPaseoWorktreeMetadata } from "../../utils/worktree-metadata.js";
import {
  DEFAULT_WORKTREE_GC_IDLE_DAYS,
  DEFAULT_WORKTREE_GC_INTERVAL_MS,
  DEFAULT_WORKTREE_GC_STARTUP_DELAY_MS,
  evaluateWorktreeGcCandidate,
  type WorktreeGcCandidateFacts,
  type WorktreeGcEvaluation,
  type WorktreeGcSkippedEvaluation,
} from "./policy.js";

const MAX_DIR_MEASURE_ENTRIES = 100_000;

export interface WorktreeGcConfig {
  enabled: boolean;
  idleDays: number;
}

export interface DiscoveredWorktreeDirectory {
  path: string;
  directoryModifiedAtMs: number;
}

export interface WorktreeOwnershipCheck {
  isPaseoOwned: boolean;
  mainRepoRoot: string | null;
  worktreeRoot: string | null;
}

export interface WorktreeGitInspection {
  mainRepoRoot: string | null;
  headSha: string | null;
  isDirty: boolean;
  hasUnpushedCommits: boolean;
}

export interface WorktreeGcAdapter {
  discoverCandidateDirectories(
    extraCandidatePaths?: readonly string[],
  ): Promise<DiscoveredWorktreeDirectory[]>;
  listWorkspaces(): Promise<readonly PersistedWorkspaceRecord[]>;
  checkOwnership(
    worktreePath: string,
    workspaces: readonly PersistedWorkspaceRecord[],
  ): Promise<WorktreeOwnershipCheck>;
  inspectGitState(worktreePath: string): Promise<WorktreeGitInspection>;
  measureDirectoryBytes(worktreePath: string): Promise<number>;
  writeKeptCommitAnchor(input: {
    worktreePath: string;
    mainRepoRoot: string | null;
    headSha: string;
  }): Promise<void>;
  removeCleanWorktree(input: {
    worktreePath: string;
    mainRepoRoot: string | null;
    worktreeRoot: string | null;
  }): Promise<void>;
  close?(): Promise<void>;
}

export interface WorktreeGcInspectOptions {
  idleDays?: number;
  extraCandidatePaths?: readonly string[];
}

export interface WorktreeGcInspectResult {
  inspectedAtMs: number;
  idleDays: number;
  candidates: WorktreeGcEvaluation[];
  reclaimableCount: number;
  reclaimableBytes: number;
  totalScannedBytes: number;
}

export interface WorktreeGcRunOptions {
  dryRun?: boolean;
  idleDays?: number;
  extraCandidatePaths?: readonly string[];
}

export interface WorktreeGcRemovedEntry {
  path: string;
  mainRepoRoot: string | null;
  headSha: string | null;
  keptCommitRef: string | null;
  reclaimedBytes: number;
}

export interface WorktreeGcFailureEntry {
  path: string;
  error: string;
}

export interface WorktreeGcRunResult {
  dryRun: boolean;
  inspectedAtMs: number;
  idleDays: number;
  inspectedCount: number;
  reclaimableCount: number;
  reclaimableBytes: number;
  removed: WorktreeGcRemovedEntry[];
  skipped: WorktreeGcSkippedEvaluation[];
  failures: WorktreeGcFailureEntry[];
  reclaimedBytes: number;
}

export interface WorktreeGcService {
  inspect(options?: WorktreeGcInspectOptions): Promise<WorktreeGcInspectResult>;
  run(options?: WorktreeGcRunOptions): Promise<WorktreeGcRunResult>;
  getLastSummary(): WorktreeGcRunResult | null;
  getConfig(): WorktreeGcConfig;
  updateConfig(patch: Partial<WorktreeGcConfig>): void;
  close(): Promise<void>;
}

export interface CreateFsWorktreeGcAdapterOptions {
  paseoHome: string;
  worktreesRoot?: string;
  listWorkspaces: () => Promise<readonly PersistedWorkspaceRecord[]>;
  runGit?: RunGitCommand;
  nativeEngine?: NativeWorkspaceEngine | null;
}

export interface CreateWorktreeGcServiceOptions {
  adapter: WorktreeGcAdapter;
  config?: Partial<WorktreeGcConfig>;
  logger: Pick<pino.Logger, "debug" | "info" | "warn">;
  now?: () => number;
  startupDelayMs?: number;
  intervalMs?: number;
  scheduleTimeout?: (fn: () => void, delayMs: number) => () => void;
  scheduleInterval?: (fn: () => void, intervalMs: number) => () => void;
}

async function normalizeCandidatePath(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return resolve(candidate);
  }
}

async function measureDirectoryBytesOnDisk(rootPath: string): Promise<number> {
  let totalBytes = 0;
  let visited = 0;
  const pending = [rootPath];

  while (pending.length > 0 && visited < MAX_DIR_MEASURE_ENTRIES) {
    const current = pending.pop();
    if (!current) {
      break;
    }
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited >= MAX_DIR_MEASURE_ENTRIES) {
        break;
      }
      visited += 1;
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
        continue;
      }
      try {
        const stats = await lstat(entryPath);
        totalBytes += stats.size;
      } catch {
        // Ignore entries removed concurrently while measuring.
      }
    }
  }
  return totalBytes;
}

async function inspectGitStateViaCli(
  worktreePath: string,
  runGit: RunGitCommand,
): Promise<WorktreeGitInspection> {
  const statusResult = await runGit(
    ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
    { cwd: worktreePath, envOverlay: READ_ONLY_GIT_ENV },
  );
  const isDirty = statusResult.stdout.trim().length > 0;

  const headResult = await runGit(["rev-parse", "--verify", "HEAD"], {
    cwd: worktreePath,
    envOverlay: READ_ONLY_GIT_ENV,
  }).catch(() => null);
  const headSha = headResult?.stdout.trim() || null;

  const commonDirResult = await runGit(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: worktreePath, envOverlay: READ_ONLY_GIT_ENV },
  ).catch(() => null);
  const commonDirRaw = commonDirResult?.stdout.trim() || null;
  let mainRepoRoot: string | null = null;
  if (commonDirRaw) {
    const normalizedCommon = await normalizeCandidatePath(commonDirRaw);
    mainRepoRoot =
      basename(normalizedCommon) === ".git" ? dirname(normalizedCommon) : normalizedCommon;
  }

  let hasUnpushedCommits = false;
  if (headSha) {
    const remotesResult = await runGit(["for-each-ref", "--format=%(refname)", "refs/remotes/"], {
      cwd: worktreePath,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const hasRemoteRefs = remotesResult.stdout.trim().length > 0;
    if (!hasRemoteRefs) {
      hasUnpushedCommits = true;
    } else {
      const unpushedResult = await runGit(["rev-list", "--count", headSha, "--not", "--remotes"], {
        cwd: worktreePath,
        envOverlay: READ_ONLY_GIT_ENV,
      });
      hasUnpushedCommits = Number(unpushedResult.stdout.trim()) > 0;
    }
  }

  return {
    mainRepoRoot,
    headSha,
    isDirty,
    hasUnpushedCommits,
  };
}

export function createFsWorktreeGcAdapter(
  options: CreateFsWorktreeGcAdapterOptions,
): WorktreeGcAdapter {
  const runGit = options.runGit ?? runGitCommand;
  const ownedEngine = options.nativeEngine === undefined ? tryCreateNativeWorkspaceEngine() : null;
  const nativeEngine = options.nativeEngine ?? ownedEngine;

  async function discoverCandidateDirectories(
    extraCandidatePaths: readonly string[] = [],
  ): Promise<DiscoveredWorktreeDirectory[]> {
    const baseRoot = resolvePaseoWorktreesBaseRoot({
      paseoHome: options.paseoHome,
      worktreesRoot: options.worktreesRoot,
    });
    const seen = new Set<string>();
    const discovered: DiscoveredWorktreeDirectory[] = [];

    async function recordCandidate(candidatePath: string): Promise<void> {
      const normalized = await normalizeCandidatePath(candidatePath);
      if (seen.has(normalized)) {
        return;
      }
      try {
        const stats = await lstat(normalized);
        if (!stats.isDirectory()) {
          return;
        }
        seen.add(normalized);
        discovered.push({
          path: normalized,
          directoryModifiedAtMs: stats.mtimeMs,
        });
      } catch {
        // Skip disappearing or unreadable paths.
      }
    }

    try {
      const projectDirs = await readdir(baseRoot, { withFileTypes: true });
      for (const projectEntry of projectDirs) {
        if (!projectEntry.isDirectory()) {
          continue;
        }
        const projectPath = join(baseRoot, projectEntry.name);
        let slugEntries;
        try {
          slugEntries = await readdir(projectPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const slugEntry of slugEntries) {
          if (!slugEntry.isDirectory()) {
            continue;
          }
          await recordCandidate(join(projectPath, slugEntry.name));
        }
      }
    } catch {
      // Missing base worktrees directory simply means zero candidates.
    }

    for (const extraPath of extraCandidatePaths) {
      await recordCandidate(extraPath);
    }

    return discovered;
  }

  async function checkOwnership(
    worktreePath: string,
    workspaces: readonly PersistedWorkspaceRecord[],
  ): Promise<WorktreeOwnershipCheck> {
    const ownership = await isPaseoOwnedWorktreeCwd(worktreePath, {
      paseoHome: options.paseoHome,
      worktreesRoot: options.worktreesRoot,
    });
    if (!ownership.allowed) {
      return {
        isPaseoOwned: false,
        mainRepoRoot: ownership.repoRoot ?? null,
        worktreeRoot: null,
      };
    }

    const hasMetadataMarker = await hasPaseoWorktreeMetadata(worktreePath).catch(() => false);
    const hasOwnedWorkspaceRecord = workspaces.some(
      (record) =>
        record.isPaseoOwnedWorktree &&
        (areEquivalentPaths(record.cwd, worktreePath) ||
          (record.worktreeRoot !== null && areEquivalentPaths(record.worktreeRoot, worktreePath))),
    );

    if (!hasMetadataMarker && !hasOwnedWorkspaceRecord) {
      return {
        isPaseoOwned: false,
        mainRepoRoot: ownership.repoRoot ?? null,
        worktreeRoot: null,
      };
    }

    return {
      isPaseoOwned: true,
      mainRepoRoot: ownership.repoRoot ?? null,
      worktreeRoot: ownership.worktreeRoot ?? null,
    };
  }

  async function inspectGitState(worktreePath: string): Promise<WorktreeGitInspection> {
    if (nativeEngine) {
      try {
        const status = await nativeEngine.gitStatus(worktreePath, { includeUntracked: true });
        if (status.isGit) {
          return {
            mainRepoRoot: status.mainRepoRoot,
            headSha: status.headSha,
            isDirty: status.isDirty,
            hasUnpushedCommits: status.hasUnpushedCommits,
          };
        }
      } catch {
        // Fall through to safe git CLI inspection.
      }
    }
    return inspectGitStateViaCli(worktreePath, runGit);
  }

  async function writeKeptCommitAnchor(input: {
    worktreePath: string;
    mainRepoRoot: string | null;
    headSha: string;
  }): Promise<void> {
    await runGit(["update-ref", `refs/paseo/kept-commits/${input.headSha}`, input.headSha], {
      cwd: input.mainRepoRoot ?? input.worktreePath,
    });
  }

  async function removeCleanWorktree(input: {
    worktreePath: string;
    mainRepoRoot: string | null;
    worktreeRoot: string | null;
  }): Promise<void> {
    await deletePaseoWorktree({
      cwd: input.mainRepoRoot,
      worktreePath: input.worktreePath,
      worktreesRoot: input.worktreeRoot ?? undefined,
      paseoHome: options.paseoHome,
      worktreesBaseRoot: options.worktreesRoot,
      force: false,
      removeReason: "archive",
    });
  }

  async function close(): Promise<void> {
    if (ownedEngine) {
      await ownedEngine.close();
    }
  }

  return {
    discoverCandidateDirectories,
    listWorkspaces: options.listWorkspaces,
    checkOwnership,
    inspectGitState,
    measureDirectoryBytes: measureDirectoryBytesOnDisk,
    writeKeptCommitAnchor,
    removeCleanWorktree,
    close,
  };
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function findMatchingWorkspaces(
  worktreePath: string,
  workspaces: readonly PersistedWorkspaceRecord[],
): PersistedWorkspaceRecord[] {
  const matches: PersistedWorkspaceRecord[] = [];
  for (const record of workspaces) {
    if (
      areEquivalentPaths(record.cwd, worktreePath) ||
      (record.worktreeRoot !== null && areEquivalentPaths(record.worktreeRoot, worktreePath))
    ) {
      matches.push(record);
    }
  }
  return matches;
}

export function createWorktreeGcService(
  options: CreateWorktreeGcServiceOptions,
): WorktreeGcService {
  const now = options.now ?? Date.now;
  let config: WorktreeGcConfig = {
    enabled: options.config?.enabled ?? true,
    idleDays: options.config?.idleDays ?? DEFAULT_WORKTREE_GC_IDLE_DAYS,
  };
  let stopped = false;
  let activeRun: Promise<WorktreeGcRunResult> | null = null;
  let lastSummary: WorktreeGcRunResult | null = null;

  async function evaluateCandidates(inspectOptions: WorktreeGcInspectOptions = {}): Promise<{
    inspectedAtMs: number;
    idleDays: number;
    evaluations: Array<{
      evaluation: WorktreeGcEvaluation;
      worktreeRoot: string | null;
    }>;
  }> {
    const inspectedAtMs = now();
    const idleDays = inspectOptions.idleDays ?? config.idleDays;
    const [directories, workspaces] = await Promise.all([
      options.adapter.discoverCandidateDirectories(inspectOptions.extraCandidatePaths),
      options.adapter.listWorkspaces(),
    ]);

    const evaluations: Array<{
      evaluation: WorktreeGcEvaluation;
      worktreeRoot: string | null;
    }> = [];

    for (const dir of directories) {
      const matchingWorkspaces = findMatchingWorkspaces(dir.path, workspaces);
      const hasActiveWorkspaceReference = matchingWorkspaces.some(
        (record) => record.archivedAt === null,
      );
      let lastWorkspaceActivityAtMs: number | null = null;
      for (const record of matchingWorkspaces) {
        const updatedMs = parseTimestampMs(record.updatedAt);
        const createdMs = parseTimestampMs(record.createdAt);
        const latestRecordMs = Math.max(updatedMs ?? 0, createdMs ?? 0);
        if (latestRecordMs > 0) {
          lastWorkspaceActivityAtMs =
            lastWorkspaceActivityAtMs === null
              ? latestRecordMs
              : Math.max(lastWorkspaceActivityAtMs, latestRecordMs);
        }
      }

      const ownership = await options.adapter.checkOwnership(dir.path, workspaces);
      const sizeBytes = await options.adapter.measureDirectoryBytes(dir.path);

      let mainRepoRoot = ownership.mainRepoRoot;
      let headSha: string | null = null;
      let isDirty: boolean | null = null;
      let hasUnpushedCommits: boolean | null = null;
      let inspectionError: string | null = null;

      if (ownership.isPaseoOwned && !hasActiveWorkspaceReference) {
        try {
          const gitState = await options.adapter.inspectGitState(dir.path);
          mainRepoRoot = gitState.mainRepoRoot ?? mainRepoRoot;
          headSha = gitState.headSha;
          isDirty = gitState.isDirty;
          hasUnpushedCommits = gitState.hasUnpushedCommits;
        } catch (error) {
          inspectionError = error instanceof Error ? error.message : String(error);
        }
      }

      const facts: WorktreeGcCandidateFacts = {
        path: dir.path,
        mainRepoRoot,
        headSha,
        sizeBytes,
        isPaseoOwned: ownership.isPaseoOwned,
        hasActiveWorkspaceReference,
        lastWorkspaceActivityAtMs,
        directoryModifiedAtMs: dir.directoryModifiedAtMs,
        isDirty,
        hasUnpushedCommits,
        inspectionError,
      };
      const evaluation = evaluateWorktreeGcCandidate(facts, {
        nowMs: inspectedAtMs,
        minIdleDays: idleDays,
      });
      evaluations.push({ evaluation, worktreeRoot: ownership.worktreeRoot });
    }

    return { inspectedAtMs, idleDays, evaluations };
  }

  async function inspect(
    inspectOptions: WorktreeGcInspectOptions = {},
  ): Promise<WorktreeGcInspectResult> {
    const { inspectedAtMs, idleDays, evaluations } = await evaluateCandidates(inspectOptions);
    const candidates = evaluations.map((entry) => entry.evaluation);
    let reclaimableCount = 0;
    let reclaimableBytes = 0;
    let totalScannedBytes = 0;
    for (const candidate of candidates) {
      totalScannedBytes += candidate.sizeBytes;
      if (candidate.eligible) {
        reclaimableCount += 1;
        reclaimableBytes += candidate.sizeBytes;
      }
    }
    return {
      inspectedAtMs,
      idleDays,
      candidates,
      reclaimableCount,
      reclaimableBytes,
      totalScannedBytes,
    };
  }

  async function executeRun(runOptions: WorktreeGcRunOptions = {}): Promise<WorktreeGcRunResult> {
    const dryRun = runOptions.dryRun === true;
    const { inspectedAtMs, idleDays, evaluations } = await evaluateCandidates({
      idleDays: runOptions.idleDays,
      extraCandidatePaths: runOptions.extraCandidatePaths,
    });

    const removed: WorktreeGcRemovedEntry[] = [];
    const skipped: WorktreeGcSkippedEvaluation[] = [];
    const failures: WorktreeGcFailureEntry[] = [];
    let reclaimableCount = 0;
    let reclaimableBytes = 0;
    let reclaimedBytes = 0;

    for (const { evaluation, worktreeRoot } of evaluations) {
      if (!evaluation.eligible) {
        skipped.push(evaluation);
        continue;
      }
      reclaimableCount += 1;
      reclaimableBytes += evaluation.sizeBytes;

      if (dryRun) {
        continue;
      }

      try {
        let keptCommitRef: string | null = null;
        if (evaluation.headSha) {
          await options.adapter.writeKeptCommitAnchor({
            worktreePath: evaluation.path,
            mainRepoRoot: evaluation.mainRepoRoot,
            headSha: evaluation.headSha,
          });
          keptCommitRef = `refs/paseo/kept-commits/${evaluation.headSha}`;
        }
        await options.adapter.removeCleanWorktree({
          worktreePath: evaluation.path,
          mainRepoRoot: evaluation.mainRepoRoot,
          worktreeRoot,
        });
        reclaimedBytes += evaluation.sizeBytes;
        removed.push({
          path: evaluation.path,
          mainRepoRoot: evaluation.mainRepoRoot,
          headSha: evaluation.headSha,
          keptCommitRef,
          reclaimedBytes: evaluation.sizeBytes,
        });
        options.logger.info(
          {
            worktreePath: evaluation.path,
            reclaimedBytes: evaluation.sizeBytes,
            keptCommitRef,
          },
          "Removed idle clean Paseo worktree",
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push({ path: evaluation.path, error: message });
        options.logger.warn(
          { err: error, worktreePath: evaluation.path },
          "Failed to clean idle Paseo worktree",
        );
      }
    }

    const summary: WorktreeGcRunResult = {
      dryRun,
      inspectedAtMs,
      idleDays,
      inspectedCount: evaluations.length,
      reclaimableCount,
      reclaimableBytes,
      removed,
      skipped,
      failures,
      reclaimedBytes,
    };
    lastSummary = summary;
    return summary;
  }

  function run(runOptions: WorktreeGcRunOptions = {}): Promise<WorktreeGcRunResult> {
    if (activeRun) {
      return activeRun;
    }
    activeRun = executeRun(runOptions).finally(() => {
      activeRun = null;
    });
    return activeRun;
  }

  const scheduleTimeout =
    options.scheduleTimeout ??
    ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(fn, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });

  const scheduleInterval =
    options.scheduleInterval ??
    ((fn: () => void, intervalMs: number) => {
      const timer = setInterval(fn, intervalMs);
      timer.unref?.();
      return () => clearInterval(timer);
    });

  function triggerScheduledSweep(): void {
    if (stopped || !config.enabled) {
      return;
    }
    void run({ dryRun: false }).catch((error) => {
      options.logger.warn({ err: error }, "Scheduled worktree GC sweep failed");
    });
  }

  const cancelStartup = scheduleTimeout(
    triggerScheduledSweep,
    options.startupDelayMs ?? DEFAULT_WORKTREE_GC_STARTUP_DELAY_MS,
  );
  const cancelRecurring = scheduleInterval(
    triggerScheduledSweep,
    options.intervalMs ?? DEFAULT_WORKTREE_GC_INTERVAL_MS,
  );

  return {
    inspect,
    run,
    getLastSummary: () => lastSummary,
    getConfig: () => ({ ...config }),
    updateConfig(patch: Partial<WorktreeGcConfig>) {
      config = {
        enabled: patch.enabled ?? config.enabled,
        idleDays: patch.idleDays ?? config.idleDays,
      };
    },
    async close() {
      stopped = true;
      cancelStartup();
      cancelRecurring();
      if (activeRun) {
        await activeRun.catch(() => undefined);
      }
      await options.adapter.close?.();
    },
  };
}
