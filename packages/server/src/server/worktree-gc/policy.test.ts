import { describe, expect, test } from "vitest";
import {
  DEFAULT_WORKTREE_GC_IDLE_DAYS,
  evaluateWorktreeGcCandidate,
  MS_PER_DAY,
  type WorktreeGcCandidateFacts,
} from "./policy.js";

const NOW_MS = Date.parse("2026-04-20T00:00:00.000Z");

function makeBaseFacts(
  overrides: Partial<WorktreeGcCandidateFacts> = {},
): WorktreeGcCandidateFacts {
  return {
    path: "/home/user/.paseo/worktrees/abc123/old-topic",
    mainRepoRoot: "/home/user/code/repo",
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    sizeBytes: 4_096,
    isPaseoOwned: true,
    hasActiveWorkspaceReference: false,
    lastWorkspaceActivityAtMs: NOW_MS - 20 * MS_PER_DAY,
    directoryModifiedAtMs: NOW_MS - 18 * MS_PER_DAY,
    isDirty: false,
    hasUnpushedCommits: false,
    inspectionError: null,
    ...overrides,
  };
}

describe("evaluateWorktreeGcCandidate", () => {
  test("marks a clean, pushed, unreferenced Paseo worktree idle >= 14d as eligible", () => {
    expect(DEFAULT_WORKTREE_GC_IDLE_DAYS).toBe(14);
    const result = evaluateWorktreeGcCandidate(makeBaseFacts(), {
      nowMs: NOW_MS,
      minIdleDays: DEFAULT_WORKTREE_GC_IDLE_DAYS,
    });
    expect(result).toEqual({
      eligible: true,
      path: "/home/user/.paseo/worktrees/abc123/old-topic",
      mainRepoRoot: "/home/user/code/repo",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      sizeBytes: 4_096,
      lastActivityAtMs: NOW_MS - 18 * MS_PER_DAY,
      idleMs: 18 * MS_PER_DAY,
    });
  });

  test.each([
    ["user-created worktree", { isPaseoOwned: false }, "not_paseo_owned"],
    ["active workspace reference", { hasActiveWorkspaceReference: true }, "active_workspace"],
    [
      "recent directory mtime despite old workspace activity",
      {
        lastWorkspaceActivityAtMs: NOW_MS - 30 * MS_PER_DAY,
        directoryModifiedAtMs: NOW_MS - 5 * MS_PER_DAY,
      },
      "below_idle_threshold",
    ],
    [
      "recent workspace activity despite old directory mtime",
      {
        lastWorkspaceActivityAtMs: NOW_MS - 2 * MS_PER_DAY,
        directoryModifiedAtMs: NOW_MS - 30 * MS_PER_DAY,
      },
      "below_idle_threshold",
    ],
    ["dirty worktree", { isDirty: true }, "dirty"],
    ["unpushed commits", { hasUnpushedCommits: true }, "unpushed_commits"],
    ["unknown git state (fail closed)", { isDirty: null }, "missing_git_metadata"],
    ["inspection error (fail closed)", { inspectionError: "git error" }, "inspection_error"],
  ] as const)("skips %s with reason %s", (_label, overrides, expectedReason) => {
    const result = evaluateWorktreeGcCandidate(makeBaseFacts(overrides), {
      nowMs: NOW_MS,
      minIdleDays: DEFAULT_WORKTREE_GC_IDLE_DAYS,
    });
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.skipReason).toBe(expectedReason);
    }
  });
});
