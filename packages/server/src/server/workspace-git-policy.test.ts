import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createWorkspaceGitPolicy,
  type PersistedWorkspaceGitSnapshotRecord,
  type PolicyRepoTargetView,
  type PolicyWorkingTreeTargetView,
  type WorkspaceGitSnapshotStore,
} from "./workspace-git-policy.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

const tempDirs = new Set<string>();

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.clear();
});

function makeSnapshot(cwd: string, branch: string, dirty = false): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: branch,
      headSha: "1234567890abcdef1234567890abcdef12345678",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
      isDirty: dirty,
      baseRef: "main",
      aheadBehind: { ahead: 0, behind: 0 },
      upstreamRef: "origin/main",
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      upstreamState: "tracked",
      hasRemote: true,
      pullRemote: "origin",
      pushRemote: "origin",
      firstPushRemote: "origin",
      diffStat: { additions: 0, deletions: 0 },
    },
    forge: {
      featuresEnabled: true,
      authState: "authenticated",
      forge: "github",
      pullRequest: null,
      error: null,
    },
  };
}

describe("WorkspaceGitPolicy", () => {
  test("merges early in-memory updates and tombstones during hydration without losing untouched persisted repos", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-git-policy-hydrate-"));
    tempDirs.add(home);
    const repoA = join(home, "repo-a");
    const repoB = join(home, "repo-b");
    const repoC = join(home, "repo-c");
    const repoMissing = join(home, "repo-deleted");
    await Promise.all([
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
      mkdir(repoC, { recursive: true }),
    ]);

    const cacheFile = join(home, "cache", "workspace-git-snapshots.json");
    await mkdir(join(home, "cache"), { recursive: true });
    await writeFile(
      cacheFile,
      JSON.stringify({
        version: 1,
        snapshots: [
          { cwd: repoA, snapshot: makeSnapshot(repoA, "old-a", false), savedAtMs: 1_000 },
          { cwd: repoB, snapshot: makeSnapshot(repoB, "persisted-b", false), savedAtMs: 2_000 },
          { cwd: repoC, snapshot: makeSnapshot(repoC, "persisted-c", false), savedAtMs: 3_000 },
          {
            cwd: repoMissing,
            snapshot: makeSnapshot(repoMissing, "deleted-branch", false),
            savedAtMs: 4_000,
          },
        ],
      }),
      "utf8",
    );

    const hydrated = new Map<string, WorkspaceGitRuntimeSnapshot>();
    const policy = createWorkspaceGitPolicy({
      paseoHome: home,
      logger: pino({ enabled: false }),
      now: () => 10_000,
      fetchBaseDelayMs: 60_000,
      fetchIntervalMs: 180_000,
      nativeGitBackend: null,
      onHydratedRecord: (cwd, snapshot) => {
        hydrated.set(cwd, snapshot);
      },
    });

    // Mutate repoA and delete repoC BEFORE hydration settles.
    policy.recordPersistedSnapshot(repoA, makeSnapshot(repoA, "fresh-a", true));
    policy.deletePersistedSnapshot(repoC);

    await policy.waitForHydration();
    await policy.flushPersistedSnapshots();
    await policy.dispose();

    // Hydrated callback received untouched existing repoB, skipped dirty repoA, tombstoned repoC, and pruned repoMissing.
    expect(hydrated.has(resolve(repoB))).toBe(true);
    expect(hydrated.get(resolve(repoB))?.git.currentBranch).toBe("persisted-b");
    expect(hydrated.has(resolve(repoA))).toBe(false);
    expect(hydrated.has(resolve(repoC))).toBe(false);
    expect(hydrated.has(resolve(repoMissing))).toBe(false);

    // Persisted file contains fresh-a AND untouched persisted-b, without tombstoned repoC or deleted repoMissing.
    const raw = JSON.parse(await readFile(cacheFile, "utf8")) as {
      version: number;
      snapshots: PersistedWorkspaceGitSnapshotRecord[];
    };
    expect(raw.version).toBe(1);
    const byCwd = new Map(raw.snapshots.map((entry) => [entry.cwd, entry]));
    expect([...byCwd.keys()].sort()).toEqual([resolve(repoA), resolve(repoB)].sort());
    expect(byCwd.get(resolve(repoA))?.snapshot.git.currentBranch).toBe("fresh-a");
    expect(byCwd.get(resolve(repoA))?.snapshot.git.isDirty).toBe(true);
    expect(byCwd.get(resolve(repoB))?.snapshot.git.currentBranch).toBe("persisted-b");

    // Private 0o600 permissions preserved by createPersistedJsonStore.
    const mode = (await stat(cacheFile)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("enforces maxPersistedSnapshots capacity trimming by newest savedAtMs", async () => {
    const savedBatches: PersistedWorkspaceGitSnapshotRecord[][] = [];
    const customStore: WorkspaceGitSnapshotStore = {
      async load() {
        return [
          { cwd: "/repo/old", snapshot: makeSnapshot("/repo/old", "old"), savedAtMs: 100 },
          { cwd: "/repo/mid", snapshot: makeSnapshot("/repo/mid", "mid"), savedAtMs: 200 },
        ];
      },
      async save(records) {
        savedBatches.push([...records]);
      },
    };

    let nowMs = 300;
    const policy = createWorkspaceGitPolicy({
      paseoHome: "/tmp/nonexistent-custom-store",
      logger: pino({ enabled: false }),
      now: () => nowMs,
      maxPersistedSnapshots: 2,
      snapshotStore: customStore,
      fetchBaseDelayMs: 60_000,
      fetchIntervalMs: 180_000,
      nativeGitBackend: null,
    });

    await policy.waitForHydration();
    policy.recordPersistedSnapshot("/repo/new", makeSnapshot("/repo/new", "new"), false);
    nowMs = 400;
    await policy.flushPersistedSnapshots();
    await policy.dispose();

    expect(savedBatches).toHaveLength(1);
    expect(savedBatches[0]?.map((entry) => entry.cwd)).toEqual([
      resolve("/repo/new"),
      resolve("/repo/mid"),
    ]);
  });

  test("coordinates focus-tier LRU slots, updates watcher subscriptions, and triggers cold-promotion callback", async () => {
    const tierUpdates: Array<{ target: string; tier: string }> = [];
    const promotedFromCold: string[] = [];

    const makeWt = (cwd: string): PolicyWorkingTreeTargetView => ({
      cwd,
      watchPath: cwd,
      closed: false,
      listeners: new Set(),
      workspaceKeys: new Set([cwd]),
      subscription: {
        updateIgnore: async () => {},
        unsubscribe: async () => {},
        setFocusTier: async (tier) => {
          tierUpdates.push({ target: `wt:${cwd}`, tier });
        },
      },
    });
    const makeRepo = (cwd: string): PolicyRepoTargetView => ({
      repoGitRoot: `${cwd}/.git`,
      cwd,
      closed: false,
      workspaceKeys: new Set([cwd]),
      subscription: {
        updateIgnore: async () => {},
        unsubscribe: async () => {},
        setFocusTier: async (tier) => {
          tierUpdates.push({ target: `repo:${cwd}`, tier });
        },
      },
      fetchState: { kind: "idle", remoteUrl: "https://github.com/acme/repo.git" },
    });

    const cwds = Array.from({ length: 6 }, (_, i) => resolve(`/virtual/ws-${i}`));
    const wtMap = new Map(cwds.map((cwd) => [cwd, makeWt(cwd)]));
    const repoMap = new Map(cwds.map((cwd) => [`${cwd}/.git`, makeRepo(cwd)]));

    const policy = createWorkspaceGitPolicy({
      paseoHome: "/tmp/nonexistent-focus-test",
      logger: pino({ enabled: false }),
      now: () => 1_000,
      fetchBaseDelayMs: 60_000,
      fetchIntervalMs: 180_000,
      nativeGitBackend: null,
      getWorkspaceTarget: (cwd) => ({
        cwd,
        closed: false,
        folderMissing: false,
        repoGitRoot: `${cwd}/.git`,
        latestGit: null,
        workingTreeWatchTarget: wtMap.get(cwd) ?? null,
      }),
      getRepoTargetByGitRoot: (root) => repoMap.get(root) ?? null,
      onFocusPromotedFromCold: (cwd) => promotedFromCold.push(cwd),
    });

    for (const cwd of cwds) {
      policy.registerFocusSlot(cwd);
    }
    expect(policy.getFocusTier(cwds[0]!)).toBe("focused");
    expect(policy.getFocusTier(cwds[1]!)).toBe("warm");
    expect(policy.getFocusTier(cwds[2]!)).toBe("warm");
    expect(policy.getFocusTier(cwds[3]!)).toBe("warm");
    expect(policy.getFocusTier(cwds[4]!)).toBe("cold");
    expect(policy.getFocusTier(cwds[5]!)).toBe("cold");

    // Initial idle fetch for cold repo defers to fetchIntervalMs.
    const coldDecision = policy.evaluateFetchAttempt(
      repoMap.get(`${cwds[5]!}/.git`)!,
      "https://github.com/acme/repo.git",
      true,
      0,
    );
    expect(coldDecision).toEqual({ kind: "defer", consecutiveErrors: 0, delayMs: 180_000 });

    // Promoting cold ws-5 to focused updates watchers and fires cold-promotion callback.
    await policy.setFocusedWorkspace(cwds[5]!);
    expect(policy.getFocusTier(cwds[5]!)).toBe("focused");
    expect(promotedFromCold).toEqual([cwds[5]!]);
    expect(tierUpdates.some((u) => u.target === `wt:${cwds[5]!}` && u.tier === "focused")).toBe(
      true,
    );
    expect(tierUpdates.some((u) => u.target === `repo:${cwds[5]!}` && u.tier === "focused")).toBe(
      true,
    );

    await policy.dispose();
  });

  test("enforces host-wide fetch offline circuit breaker and forge offline/auth backoff without tripping on transient errors", async () => {
    let nowMs = 10_000;
    const policy = createWorkspaceGitPolicy({
      paseoHome: "/tmp/nonexistent-breaker-test",
      logger: pino({ enabled: false }),
      now: () => nowMs,
      fetchBaseDelayMs: 60_000,
      fetchIntervalMs: 180_000,
      nativeGitBackend: null,
    });

    const repoTarget: PolicyRepoTargetView = {
      repoGitRoot: "/virtual/r2/.git",
      cwd: "/virtual/r2",
      closed: false,
      workspaceKeys: new Set(["/virtual/r2"]),
      subscription: null,
      fetchState: { kind: "idle", remoteUrl: "https://github.com/acme/r2.git" },
    };

    // Offline fetch failure on r1 defers r2 on the same host.
    policy.recordFetchOutcome(
      "/virtual/r1/.git",
      "https://github.com/acme/r1.git",
      new Error("Could not resolve host: github.com"),
    );
    const deferred = policy.evaluateFetchAttempt(
      repoTarget,
      "https://github.com/acme/r2.git",
      false,
      0,
    );
    expect(deferred).toEqual({ kind: "defer", consecutiveErrors: 1, delayMs: 60_000 });

    // Force refresh clears the host breaker immediately.
    policy.onForceRefresh("/virtual/r2", "/virtual/r2/.git", "https://github.com/acme/r2.git");
    expect(
      policy.evaluateFetchAttempt(repoTarget, "https://github.com/acme/r2.git", false, 0),
    ).toEqual({ kind: "run" });

    // Transient Forge error does NOT open the host-wide circuit breaker.
    let forgeLoads = 0;
    const transient = await policy.loadGuardedForgeSnapshot({
      cwd: "/virtual/r2",
      forge: "github",
      remoteUrl: "https://github.com/acme/r2.git",
      force: false,
      previousPullRequest: null,
      invalidateForgeService: () => {},
      load: async () => {
        forgeLoads += 1;
        return {
          featuresEnabled: true,
          authState: "authenticated",
          pullRequest: null,
          error: { message: "HTTP 429 Too Many Requests" },
        };
      },
    });
    expect(transient?.error?.message).toContain("429");

    // Next attempt is still allowed immediately after transient error, and offline failure preserves previousPullRequest.
    const previousPr = {
      number: 7,
      url: "https://github.com/acme/r2/pull/7",
      title: "Keep SWR PR",
      state: "open" as const,
      baseRefName: "main",
      headRefName: "feat",
      isMerged: false,
    };
    const offline = await policy.loadGuardedForgeSnapshot({
      cwd: "/virtual/r2",
      forge: "github",
      remoteUrl: "https://github.com/acme/r2.git",
      force: false,
      previousPullRequest: previousPr,
      invalidateForgeService: () => {},
      load: async () => {
        forgeLoads += 1;
        return {
          featuresEnabled: true,
          authState: "authenticated",
          pullRequest: null,
          error: { message: "getaddrinfo ENOTFOUND github.com" },
        };
      },
    });
    expect(forgeLoads).toBe(2);
    expect(offline?.pullRequest).toEqual(previousPr);

    // Subsequent non-forced call during offline backoff returns null without calling load().
    nowMs += 10_000;
    const blocked = await policy.loadGuardedForgeSnapshot({
      cwd: "/virtual/r2",
      forge: "github",
      remoteUrl: "https://github.com/acme/r2.git",
      force: false,
      previousPullRequest: previousPr,
      invalidateForgeService: () => {},
      load: async () => {
        forgeLoads += 1;
        throw new Error("should not execute during backoff");
      },
    });
    expect(blocked).toBeNull();
    expect(forgeLoads).toBe(2);

    await policy.dispose();
  });
});
