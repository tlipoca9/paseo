import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { resolveConfigFromPersisted } from "../config.js";
import { PersistedConfigSchema } from "../persisted-config.js";
import { writePaseoWorktreeMetadata } from "../../utils/worktree-metadata.js";
import { MS_PER_DAY } from "./policy.js";
import {
  createFsWorktreeGcAdapter,
  createWorktreeGcService,
  type WorktreeGcAdapter,
  type WorktreeGcService,
} from "./service.js";

const tempDirs = new Set<string>();
const services = new Set<WorktreeGcService>();

afterEach(async () => {
  await Promise.all([...services].map((service) => service.close()));
  services.clear();
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.clear();
});

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function setMtimeDaysAgo(dirPath: string, nowMs: number, daysAgo: number): Promise<void> {
  const target = new Date(nowMs - daysAgo * MS_PER_DAY);
  await utimes(dirPath, target, target);
}

function makeWorkspaceRecord(
  overrides: Partial<PersistedWorkspaceRecord>,
): PersistedWorkspaceRecord {
  return {
    workspaceId: "ws-1",
    projectId: "proj-1",
    cwd: "/tmp/ws",
    kind: "worktree",
    displayName: "ws",
    title: null,
    branch: "main",
    worktreeRoot: null,
    baseBranch: "main",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
    metadata: {},
    background: false,
    ...overrides,
  };
}

describe("WorktreeGcService", () => {
  test("cleans only idle clean pushed Paseo-owned worktrees and writes refs/paseo/kept-commits/<sha>", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-wt-gc-")));
    tempDirs.add(root);
    const home = join(root, "home");
    const bareRemote = join(root, "origin.git");
    const mainRepo = join(root, "repo");
    const projectWorktreesDir = join(home, "worktrees", "projhash1");
    await mkdir(bareRemote, { recursive: true });
    await mkdir(mainRepo, { recursive: true });
    await mkdir(projectWorktreesDir, { recursive: true });

    runGit(bareRemote, "init", "--bare", "-q");
    runGit(mainRepo, "init", "-q", "-b", "main");
    await writeFile(join(mainRepo, "README.md"), "# repo\n");
    runGit(mainRepo, "add", "README.md");
    runGit(
      mainRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "init",
    );
    runGit(mainRepo, "remote", "add", "origin", bareRemote);
    runGit(mainRepo, "push", "-qu", "origin", "main");

    const nowMs = Date.now();

    // 1. Eligible idle clean pushed Paseo worktree
    const idleClean = join(projectWorktreesDir, "idle-clean");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "topic-clean", idleClean, "origin/main");
    await writePaseoWorktreeMetadata(idleClean, { baseRefName: "main" });
    const idleCleanHead = runGit(idleClean, "rev-parse", "HEAD");
    await setMtimeDaysAgo(idleClean, nowMs, 20);

    // 2. Active workspace reference (must be skipped)
    const idleActive = join(projectWorktreesDir, "idle-active");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "topic-active", idleActive, "origin/main");
    await writePaseoWorktreeMetadata(idleActive, { baseRefName: "main" });
    await setMtimeDaysAgo(idleActive, nowMs, 20);

    // 3. Dirty worktree (must be skipped)
    const idleDirty = join(projectWorktreesDir, "idle-dirty");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "topic-dirty", idleDirty, "origin/main");
    await writePaseoWorktreeMetadata(idleDirty, { baseRefName: "main" });
    await writeFile(join(idleDirty, "uncommitted.txt"), "dirty\n");
    await setMtimeDaysAgo(idleDirty, nowMs, 20);

    // 4. Unpushed commit worktree (must be skipped)
    const idleUnpushed = join(projectWorktreesDir, "idle-unpushed");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "topic-unpushed", idleUnpushed, "origin/main");
    await writePaseoWorktreeMetadata(idleUnpushed, { baseRefName: "main" });
    await writeFile(join(idleUnpushed, "local.txt"), "local commit\n");
    runGit(idleUnpushed, "add", "local.txt");
    runGit(
      idleUnpushed,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "unpushed local commit",
    );
    await setMtimeDaysAgo(idleUnpushed, nowMs, 20);

    // 5. Recent clean Paseo worktree (< 14 days, must be skipped)
    const recentClean = join(projectWorktreesDir, "recent-clean");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "topic-recent", recentClean, "origin/main");
    await writePaseoWorktreeMetadata(recentClean, { baseRefName: "main" });
    await setMtimeDaysAgo(recentClean, nowMs, 2);

    // 6. User-created worktree inside worktrees dir WITHOUT paseo/worktree.json or workspace record
    const userInside = join(projectWorktreesDir, "user-manual");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "user-inside", userInside, "origin/main");
    await setMtimeDaysAgo(userInside, nowMs, 20);

    // 7. User-created worktree outside Paseo worktrees dir
    const userOutside = join(root, "user-outside-wt");
    runGit(mainRepo, "worktree", "add", "-q", "-b", "user-outside", userOutside, "origin/main");
    await setMtimeDaysAgo(userOutside, nowMs, 20);

    const activeWorkspaceRecord = makeWorkspaceRecord({
      workspaceId: "ws-active",
      cwd: idleActive,
      worktreeRoot: idleActive,
      mainRepoRoot: mainRepo,
      isPaseoOwnedWorktree: true,
      archivedAt: null,
      updatedAt: new Date(nowMs - 20 * MS_PER_DAY).toISOString(),
    });

    const adapter = createFsWorktreeGcAdapter({
      paseoHome: home,
      listWorkspaces: async () => [activeWorkspaceRecord],
    });
    const service = createWorktreeGcService({
      adapter,
      config: { enabled: false, idleDays: 14 },
      logger: pino({ enabled: false }),
      now: () => nowMs,
    });
    services.add(service);

    // Dry-run preview must identify ONLY idleClean as eligible without deleting anything.
    const dryRun = await service.run({ dryRun: true, extraCandidatePaths: [userOutside] });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.reclaimableCount).toBe(1);
    expect(dryRun.reclaimableBytes).toBeGreaterThan(0);
    expect(dryRun.removed).toEqual([]);
    expect(await exists(idleClean)).toBe(true);

    const skipByPath = new Map(dryRun.skipped.map((entry) => [entry.path, entry.skipReason]));
    expect(skipByPath.get(idleActive)).toBe("active_workspace");
    expect(skipByPath.get(idleDirty)).toBe("dirty");
    expect(skipByPath.get(idleUnpushed)).toBe("unpushed_commits");
    expect(skipByPath.get(recentClean)).toBe("below_idle_threshold");
    expect(skipByPath.get(userInside)).toBe("not_paseo_owned");
    expect(skipByPath.get(userOutside)).toBe("not_paseo_owned");

    // Real GC run deletes ONLY idleClean after creating refs/paseo/kept-commits/<sha>.
    const executed = await service.run({ dryRun: false, extraCandidatePaths: [userOutside] });
    expect(executed.dryRun).toBe(false);
    expect(executed.failures).toEqual([]);
    expect(executed.removed).toHaveLength(1);
    expect(executed.removed[0]).toMatchObject({
      path: idleClean,
      mainRepoRoot: mainRepo,
      headSha: idleCleanHead,
      keptCommitRef: `refs/paseo/kept-commits/${idleCleanHead}`,
    });
    expect(executed.reclaimedBytes).toBeGreaterThan(0);

    // Verify safety anchor exists in main repo and points to exact HEAD SHA.
    const keptSha = runGit(mainRepo, "rev-parse", `refs/paseo/kept-commits/${idleCleanHead}`);
    expect(keptSha).toBe(idleCleanHead);

    // Verify ONLY idleClean was removed; all 6 other worktrees remain intact.
    expect(await exists(idleClean)).toBe(false);
    expect(await exists(idleActive)).toBe(true);
    expect(await exists(idleDirty)).toBe(true);
    expect(await exists(idleUnpushed)).toBe(true);
    expect(await exists(recentClean)).toBe(true);
    expect(await exists(userInside)).toBe(true);
    expect(await exists(userOutside)).toBe(true);

    expect(service.getLastSummary()).toEqual(executed);
  });

  test("honors enabled config toggle and serializes concurrent runs using an in-memory adapter", async () => {
    const scheduledTimeouts: Array<{ fn: () => void; delayMs: number }> = [];
    const scheduledIntervals: Array<{ fn: () => void; intervalMs: number }> = [];
    const removedPaths: string[] = [];
    const keptAnchors: string[] = [];
    const nowMs = Date.parse("2026-04-20T00:00:00.000Z");

    const fakeAdapter: WorktreeGcAdapter = {
      discoverCandidateDirectories: async () => [
        { path: "/home/.paseo/worktrees/p1/old", directoryModifiedAtMs: nowMs - 15 * MS_PER_DAY },
      ],
      listWorkspaces: async () => [],
      checkOwnership: async () => ({
        isPaseoOwned: true,
        mainRepoRoot: "/repo",
        worktreeRoot: "/home/.paseo/worktrees/p1",
      }),
      inspectGitState: async () => ({
        mainRepoRoot: "/repo",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        isDirty: false,
        hasUnpushedCommits: false,
      }),
      measureDirectoryBytes: async () => 10_000,
      writeKeptCommitAnchor: async ({ headSha }) => {
        keptAnchors.push(`refs/paseo/kept-commits/${headSha}`);
      },
      removeCleanWorktree: async ({ worktreePath }) => {
        removedPaths.push(worktreePath);
      },
    };

    const service = createWorktreeGcService({
      adapter: fakeAdapter,
      config: { enabled: true, idleDays: 14 },
      logger: pino({ enabled: false }),
      now: () => nowMs,
      scheduleTimeout: (fn, delayMs) => {
        scheduledTimeouts.push({ fn, delayMs });
        return () => {};
      },
      scheduleInterval: (fn, intervalMs) => {
        scheduledIntervals.push({ fn, intervalMs });
        return () => {};
      },
    });
    services.add(service);

    expect(scheduledTimeouts).toHaveLength(1);
    expect(scheduledIntervals).toHaveLength(1);

    // Disable automatic sweeps -> scheduled tick becomes a no-op.
    service.updateConfig({ enabled: false });
    scheduledTimeouts[0]?.fn();
    await new Promise((resolve) => setImmediate(resolve));
    expect(removedPaths).toEqual([]);

    // Re-enable and invoke concurrent runs -> singleflight lock ensures single removal.
    service.updateConfig({ enabled: true });
    const [first, second] = await Promise.all([service.run(), service.run()]);
    expect(first).toEqual(second);
    expect(keptAnchors).toEqual([
      "refs/paseo/kept-commits/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ]);
    expect(removedPaths).toEqual(["/home/.paseo/worktrees/p1/old"]);
  });

  test("resolves worktree GC settings from host config schema and environment overrides", () => {
    const parsedDefault = PersistedConfigSchema.parse({});
    const resolvedDefault = resolveConfigFromPersisted("/tmp/paseo-gc-config", parsedDefault, {
      env: {},
    });
    expect(resolvedDefault.worktreeGc).toEqual({ enabled: true, idleDays: 14 });

    const parsedCustom = PersistedConfigSchema.parse({
      worktrees: { gc: { enabled: false, idleDays: 30 } },
    });
    const resolvedCustom = resolveConfigFromPersisted("/tmp/paseo-gc-config", parsedCustom, {
      env: {},
    });
    expect(resolvedCustom.worktreeGc).toEqual({ enabled: false, idleDays: 30 });

    const resolvedEnv = resolveConfigFromPersisted("/tmp/paseo-gc-config", parsedCustom, {
      env: { PASEO_WORKTREE_GC_ENABLED: "true", PASEO_WORKTREE_GC_IDLE_DAYS: "7" },
    });
    expect(resolvedEnv.worktreeGc).toEqual({ enabled: true, idleDays: 7 });
  });
});
