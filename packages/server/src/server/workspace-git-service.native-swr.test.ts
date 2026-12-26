import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ForgeService } from "../services/forge-service.js";
import { createForgeResolver } from "../services/forge-resolver.js";
import { CIRCUIT_BREAKER_MAX_BACKOFF_MS } from "./remote-circuit-breaker.js";
import {
  FORGE_PR_STATUS_POLL_ERROR_BACKOFF_CAP_MS,
  WorkspaceGitServiceImpl,
} from "./workspace-git-service.js";

const tempDirs = new Set<string>();
const services = new Set<WorkspaceGitServiceImpl>();

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([...services].map((service) => service.dispose()));
  services.clear();
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.clear();
});

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function createTempGitRepo(
  name: string,
): Promise<{ root: string; repo: string; home: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `paseo-swr-git-${name}-`)));
  tempDirs.add(root);
  const repo = join(root, "repo");
  const home = join(root, "home");
  await mkdir(repo, { recursive: true });
  await mkdir(home, { recursive: true });
  runGit(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "README.md"), "# initial\n");
  runGit(repo, "add", "README.md");
  runGit(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
  );
  return { root, repo, home };
}

function noopWorkspaceListener(): void {}

function createFakeForgeService(
  getCurrentPullRequestStatus: ForgeService["getCurrentPullRequestStatus"],
): ForgeService {
  const unimplemented = async (): Promise<never> => {
    throw new Error("Unused fake forge method");
  };
  return {
    authProbeCanThrow: false,
    isAuthenticated: async () => true,
    getCurrentPullRequestStatus,
    listPullRequests: unimplemented,
    listIssues: unimplemented,
    getPullRequest: unimplemented,
    getPullRequestHeadRef: unimplemented,
    getPullRequestCheckoutTarget: unimplemented,
    getPullRequestTimeline: unimplemented,
    getCheckDetails: unimplemented,
    searchIssuesAndPrs: unimplemented,
    createPullRequest: unimplemented,
    mergePullRequest: unimplemented,
    enablePullRequestAutoMerge: unimplemented,
    disablePullRequestAutoMerge: unimplemented,
    invalidate: () => {},
  };
}

describe("WorkspaceGitService native engine, persistent SWR, circuit breaker, and focus tiers", () => {
  test("persists SWR snapshots across daemon restarts (< 2ms hit) and revalidates in background", async () => {
    const { repo, home } = await createTempGitRepo("persist");
    const logger = pino({ enabled: false });

    const firstService = new WorkspaceGitServiceImpl({ logger, paseoHome: home });
    services.add(firstService);
    const initial = await firstService.getSnapshot(repo, { includeForge: false });
    expect(initial.git.isGit).toBe(true);
    expect(initial.git.currentBranch).toBe("main");
    expect(initial.git.isDirty).toBe(false);
    await firstService.dispose();
    services.delete(firstService);

    // Mutate repo while daemon is stopped.
    await writeFile(join(repo, "README.md"), "# changed offline\n");

    const restarted = new WorkspaceGitServiceImpl({ logger, paseoHome: home });
    services.add(restarted);
    // Let startup hydration finish before timing steady-state SWR read latency.
    await restarted.waitForSnapshotHydration?.();

    const startMs = performance.now();
    const cachedHit = await restarted.getSnapshot(repo, { includeForge: false });
    const elapsedMs = performance.now() - startMs;

    // Immediate SWR hit returns persisted snapshot in < 2ms.
    expect(cachedHit.git.isGit).toBe(true);
    expect(cachedHit.git.currentBranch).toBe("main");
    expect(cachedHit.git.isDirty).toBe(false);
    expect(elapsedMs).toBeLessThan(2);

    // Background Singleflight revalidation picks up the offline edit automatically.
    await expect
      .poll(async () => (await restarted.getSnapshot(repo, { includeForge: false })).git.isDirty, {
        timeout: 5_000,
      })
      .toBe(true);
  });

  test("falls back safely to git CLI when a repository uses an unsupported custom filter", async () => {
    const { repo, home } = await createTempGitRepo("fallback");
    runGit(repo, "config", "filter.secret.clean", "cat");
    await writeFile(join(repo, ".gitattributes"), "*.md filter=secret\n");
    await writeFile(join(repo, "README.md"), "# modified with custom filter\n");

    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: home,
    });
    services.add(service);

    const snapshot = await service.getSnapshot(repo, { includeForge: false });
    expect(snapshot.git.isGit).toBe(true);
    expect(snapshot.git.currentBranch).toBe("main");
    expect(snapshot.git.isDirty).toBe(true);

    const diff = await service.getCheckoutDiff(repo, { mode: "uncommitted" });
    expect(diff.diff).toContain("modified with custom filter");
  });

  test("applies 1-hour circuit-breaker backoff for offline Forge errors and clears immediately on manual refresh", async () => {
    expect(FORGE_PR_STATUS_POLL_ERROR_BACKOFF_CAP_MS).toBe(CIRCUIT_BREAKER_MAX_BACKOFF_MS);
    vi.useFakeTimers();

    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    let forgeAttempts = 0;
    let shouldFailOffline = true;

    const fakeForge = createFakeForgeService(async () => {
      forgeAttempts += 1;
      if (shouldFailOffline) {
        throw new Error("getaddrinfo ENOTFOUND gitlab.com");
      }
      return {
        number: 42,
        url: "https://gitlab.com/org/repo/-/merge_requests/42",
        title: "Recovered MR",
        state: "OPEN",
        baseRefName: "main",
        headRefName: "feature/test",
        isMerged: false,
      };
    });

    const forgeResolver = createForgeResolver({
      createService: () => fakeForge,
    });

    const repoCwd = "/virtual/offline-forge-repo";
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: "/tmp/paseo-nonexistent-forge-test",
      deps: {
        forgeResolver,
        now: () => new Date(nowMs),
        workspaceFolderExists: async () => true,
        subscribe: async () => ({ updateIgnore: async () => {}, unsubscribe: async () => {} }),
        resolveAbsoluteGitDir: async () => `${repoCwd}/.git`,
        hasOriginRemote: async () => true,
        runGitFetch: async () => ({ changes: [], error: null }),
        getCheckoutSnapshotFacts: async () => ({
          isGit: true,
          worktreeRoot: repoCwd,
          currentBranch: "feature/test",
          remoteUrl: "https://gitlab.com/org/repo.git",
          absoluteGitDir: `${repoCwd}/.git`,
          gitCommonDir: `${repoCwd}/.git`,
          paseoWorktree: { isPaseoOwnedWorktree: false, worktreeRoot: repoCwd },
          storedBaseRef: null,
          resolvedBaseRef: "main",
          mainRepoRoot: null,
          comparisonBaseRef: "main",
          branchRemoteName: "origin",
          branchMergeRef: "refs/heads/feature/test",
          upstreamStatus: { state: "none" },
          pushTarget: null,
          pullRequestLookupTarget: { headRef: "feature/test" },
        }),
        getCheckoutStatus: async () => ({
          isGit: true,
          repoRoot: repoCwd,
          mainRepoRoot: null,
          currentBranch: "feature/test",
          isDirty: false,
          baseRef: "main",
          baseRefExact: "main",
          comparisonBaseRef: "main",
          aheadBehind: { ahead: 1, behind: 0 },
          upstreamRef: null,
          aheadOfOrigin: null,
          behindOfOrigin: null,
          upstreamState: "none",
          hasRemote: true,
          pullRemote: "origin",
          pushRemote: "origin",
          firstPushRemote: "origin",
          remoteUrl: "https://gitlab.com/org/repo.git",
          isPaseoOwnedWorktree: false,
        }),
        getCheckoutShortstat: async () => ({ additions: 0, deletions: 0 }),
        getPullRequestStatus: async (cwd, forgeService, options) => {
          const status = await forgeService.getCurrentPullRequestStatus({
            cwd,
            headRef: "feature/test",
            force: options?.force,
            reason: options?.reason,
          });
          return { authState: "authenticated", status };
        },
      },
    });
    services.add(service);

    // 1. First read attempts Forge and trips the offline circuit breaker (60s backoff).
    const first = await service.getSnapshot(repoCwd, { includeForge: true });
    expect(forgeAttempts).toBe(1);
    expect(first.forge.error?.message).toContain("ENOTFOUND");

    // 2. Registering a listener during the backoff window must NOT immediately hammer the offline Forge.
    const sub = service.registerWorkspace({ cwd: repoCwd }, () => {});
    nowMs += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forgeAttempts).toBe(1);

    // 3. Manual forced refresh immediately clears the circuit breaker and recovers.
    shouldFailOffline = false;
    const recovered = await service.getSnapshot(repoCwd, {
      force: true,
      includeForge: true,
      reason: "manual-refresh",
    });
    expect(forgeAttempts).toBe(2);
    expect(recovered.forge.pullRequest?.number).toBe(42);
    expect(recovered.forge.error).toBeNull();
    sub.unsubscribe();
  });

  test("shares offline host circuit breaker across repos to prevent startup fetch storms", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    let fetchCalls = 0;

    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: "/tmp/paseo-nonexistent-fetch-storm-test",
      deps: {
        now: () => new Date(nowMs),
        workspaceFolderExists: async () => true,
        subscribe: async () => ({ updateIgnore: async () => {}, unsubscribe: async () => {} }),
        createWatcherLivenessCanary: () => ({
          path: "",
          filterEvents: (events) => events,
          verify: async () => {},
        }),
        resolveAbsoluteGitDir: async (cwd) => `${cwd}/.git`,
        hasOriginRemote: async () => true,
        runGitFetch: async () => {
          fetchCalls += 1;
          return {
            changes: [],
            error: new Error(
              "fatal: unable to access 'https://github.com/org/repo.git/': Could not resolve host: github.com",
            ),
          };
        },
        getCheckoutSnapshotFacts: async (cwd) => ({
          isGit: true,
          worktreeRoot: cwd,
          currentBranch: "main",
          remoteUrl: `https://github.com/org/${cwd.split("/").pop()}.git`,
          absoluteGitDir: `${cwd}/.git`,
          gitCommonDir: `${cwd}/.git`,
          paseoWorktree: { isPaseoOwnedWorktree: false, worktreeRoot: cwd },
          storedBaseRef: null,
          resolvedBaseRef: "main",
          mainRepoRoot: null,
          comparisonBaseRef: null,
          branchRemoteName: "origin",
          branchMergeRef: "refs/heads/main",
          upstreamStatus: { state: "none" },
          pushTarget: null,
          pullRequestLookupTarget: { headRef: "main" },
        }),
        getCheckoutStatus: async (cwd) => ({
          isGit: true,
          repoRoot: cwd,
          mainRepoRoot: null,
          currentBranch: "main",
          isDirty: false,
          baseRef: "main",
          baseRefExact: "main",
          comparisonBaseRef: null,
          aheadBehind: null,
          upstreamRef: null,
          aheadOfOrigin: null,
          behindOfOrigin: null,
          upstreamState: "none",
          hasRemote: true,
          pullRemote: "origin",
          pushRemote: "origin",
          firstPushRemote: "origin",
          remoteUrl: `https://github.com/org/${cwd.split("/").pop()}.git`,
          isPaseoOwnedWorktree: false,
        }),
        getCheckoutShortstat: async () => ({ additions: 0, deletions: 0 }),
      },
    });
    services.add(service);

    // Register first repo -> fetch fails offline and trips fetch:host:github.com.
    const sub1 = service.registerWorkspace({ cwd: "/virtual/storm-1" }, () => {});
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(1);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });

    // Register 5 more repos on the same offline host -> must NOT spawn redundant fetches.
    const moreSubs = [2, 3, 4, 5, 6].map((index) =>
      service.registerWorkspace({ cwd: `/virtual/storm-${index}` }, noopWorkspaceListener),
    );
    await vi.waitFor(() => {
      expect(service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    });
    expect(fetchCalls).toBe(1);

    // Manual force refresh clears the host breaker and allows immediate retry.
    nowMs += 5_000;
    await service.getSnapshot("/virtual/storm-1", {
      force: true,
      includeForge: false,
      reason: "manual-refresh",
    });
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(2);
    });

    sub1.unsubscribe();
    for (const sub of moreSubs) {
      sub.unsubscribe();
    }
  });

  test.skipIf(process.platform !== "darwin")(
    "uses default real NativeGitAdapter with zero JS producer overrides and zero fallbacks on a real git repo",
    async () => {
      const { repo, home } = await createTempGitRepo("real-native-proof");
      const service = new WorkspaceGitServiceImpl({
        logger: pino({ enabled: false }),
        paseoHome: home,
      });
      services.add(service);

      // Verify default native engine adapter is active (not null).
      expect(service.getNativeGitStats().active).toBe(true);

      // 1. Clean snapshot via real native path with zero fallbacks.
      const clean = await service.getSnapshot(repo, { includeForge: false });
      expect(clean.git.isGit).toBe(true);
      expect(clean.git.currentBranch).toBe("main");
      expect(clean.git.isDirty).toBe(false);
      expect(clean.git.diffStat).toEqual({ additions: 0, deletions: 0 });

      // 2. Dirty snapshot + structured uncommitted diff via real native path with zero fallbacks.
      await writeFile(join(repo, "README.md"), "# initial\n+ real native edit\n");
      const dirty = await service.getSnapshot(repo, {
        force: true,
        includeForge: false,
        reason: "native-proof-dirty",
      });
      expect(dirty.git.isDirty).toBe(true);
      expect(dirty.git.diffStat).toEqual({ additions: 1, deletions: 0 });

      const diff = await service.getCheckoutDiff(repo, {
        mode: "uncommitted",
        includeStructured: true,
      });
      expect(diff.diff).toContain("+ real native edit");
      expect(diff.structured?.length).toBe(1);

      const stats = service.getNativeGitStats();
      expect(stats.active).toBe(true);
      expect(stats.hits).toBeGreaterThanOrEqual(5);
      expect(stats.fallbacks).toBe(0);
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "tracks focus tiers across registered workspaces with zero tracked files on macOS",
    async () => {
      const repos = await Promise.all(
        Array.from({ length: 6 }, (_, index) => createTempGitRepo(`tier-${index}`)),
      );
      const service = new WorkspaceGitServiceImpl({
        logger: pino({ enabled: false }),
        paseoHome: repos[0].home,
      });
      services.add(service);

      const subs = repos.map(({ repo }) =>
        service.registerWorkspace({ cwd: repo }, noopWorkspaceListener),
      );

      // Wait for initial observation setup to settle.
      await expect
        .poll(() => service.getMetrics().workspaceObservationSetupInFlightCount, {
          timeout: 10_000,
        })
        .toBe(0);

      // Switch focus to repo 5 -> repo 5 focused, at most 3 warm, rest cold, 0 tracked files.
      await service.setFocusedWorkspace?.(repos[5].repo);
      expect(service.getFocusTier?.(repos[5].repo)).toBe("focused");

      const metrics = service.getMetrics();
      expect(metrics.fileObserver.nativeTrackedFileCount).toBe(0);

      for (const sub of subs) {
        sub.unsubscribe();
      }
    },
  );
});
