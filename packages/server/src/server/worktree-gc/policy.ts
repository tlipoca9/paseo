export const DEFAULT_WORKTREE_GC_IDLE_DAYS = 14;
export const DEFAULT_WORKTREE_GC_STARTUP_DELAY_MS = 60_000;
export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 24 * 60 * 60_000;
export const MS_PER_DAY = 24 * 60 * 60_000;

export type WorktreeGcSkipReason =
  | "not_paseo_owned"
  | "active_workspace"
  | "below_idle_threshold"
  | "dirty"
  | "unpushed_commits"
  | "missing_git_metadata"
  | "inspection_error";

export interface WorktreeGcCandidateFacts {
  path: string;
  mainRepoRoot: string | null;
  headSha: string | null;
  sizeBytes: number;
  isPaseoOwned: boolean;
  hasActiveWorkspaceReference: boolean;
  lastWorkspaceActivityAtMs: number | null;
  directoryModifiedAtMs: number;
  isDirty: boolean | null;
  hasUnpushedCommits: boolean | null;
  inspectionError: string | null;
}

export interface WorktreeGcEligibleEvaluation {
  eligible: true;
  path: string;
  mainRepoRoot: string | null;
  headSha: string | null;
  sizeBytes: number;
  lastActivityAtMs: number;
  idleMs: number;
}

export interface WorktreeGcSkippedEvaluation {
  eligible: false;
  path: string;
  mainRepoRoot: string | null;
  headSha: string | null;
  sizeBytes: number;
  lastActivityAtMs: number;
  idleMs: number;
  skipReason: WorktreeGcSkipReason;
  detail?: string;
}

export type WorktreeGcEvaluation = WorktreeGcEligibleEvaluation | WorktreeGcSkippedEvaluation;

export interface EvaluateWorktreeGcOptions {
  nowMs: number;
  minIdleDays: number;
}

function skipEvaluation(
  facts: WorktreeGcCandidateFacts,
  lastActivityAtMs: number,
  idleMs: number,
  skipReason: WorktreeGcSkipReason,
  detail?: string,
): WorktreeGcSkippedEvaluation {
  return {
    eligible: false,
    path: facts.path,
    mainRepoRoot: facts.mainRepoRoot,
    headSha: facts.headSha,
    sizeBytes: facts.sizeBytes,
    lastActivityAtMs,
    idleMs,
    skipReason,
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function evaluateWorktreeGcCandidate(
  facts: WorktreeGcCandidateFacts,
  options: EvaluateWorktreeGcOptions,
): WorktreeGcEvaluation {
  const lastActivityAtMs = Math.max(
    facts.lastWorkspaceActivityAtMs ?? 0,
    facts.directoryModifiedAtMs,
  );
  const idleMs = Math.max(0, options.nowMs - lastActivityAtMs);
  const minIdleMs = Math.max(0, options.minIdleDays) * MS_PER_DAY;

  if (!facts.isPaseoOwned) {
    return skipEvaluation(facts, lastActivityAtMs, idleMs, "not_paseo_owned");
  }
  if (facts.hasActiveWorkspaceReference) {
    return skipEvaluation(facts, lastActivityAtMs, idleMs, "active_workspace");
  }
  if (idleMs < minIdleMs) {
    return skipEvaluation(facts, lastActivityAtMs, idleMs, "below_idle_threshold");
  }
  if (facts.inspectionError !== null) {
    return skipEvaluation(
      facts,
      lastActivityAtMs,
      idleMs,
      "inspection_error",
      facts.inspectionError,
    );
  }
  if (facts.isDirty === null || facts.hasUnpushedCommits === null) {
    return skipEvaluation(facts, lastActivityAtMs, idleMs, "missing_git_metadata");
  }
  if (facts.isDirty) {
    return skipEvaluation(facts, lastActivityAtMs, idleMs, "dirty");
  }
  if (facts.hasUnpushedCommits) {
    return skipEvaluation(facts, lastActivityAtMs, idleMs, "unpushed_commits");
  }

  return {
    eligible: true,
    path: facts.path,
    mainRepoRoot: facts.mainRepoRoot,
    headSha: facts.headSha,
    sizeBytes: facts.sizeBytes,
    lastActivityAtMs,
    idleMs,
  };
}
