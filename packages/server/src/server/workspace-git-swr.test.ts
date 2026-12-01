import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";
import {
  createFileWorkspaceGitSnapshotStore,
  createPriorityConcurrencyLimiter,
  createSingleflightGroup,
  evaluateSwrFreshness,
} from "./workspace-git-swr.js";

const tempDirs = new Set<string>();

afterEach(async () => {
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.clear();
});

function makeSnapshot(cwd: string, branch: string): WorkspaceGitRuntimeSnapshot {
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
      isDirty: false,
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

describe("SingleflightGroup", () => {
  test("deduplicates concurrent in-flight requests per key and releases after settle", async () => {
    const group = createSingleflightGroup<string, number>();
    let runs = 0;
    const gate = Promise.withResolvers<number>();

    const first = group.run("repo:/a", () => {
      runs += 1;
      return gate.promise;
    });
    const second = group.run("repo:/a", () => {
      runs += 1;
      return Promise.resolve(999);
    });
    const other = group.run("repo:/b", () => {
      runs += 1;
      return Promise.resolve(42);
    });

    expect(runs).toBe(2);
    expect(group.inFlightCount()).toBe(2);
    expect(await other).toBe(42);

    gate.resolve(7);
    expect(await Promise.all([first, second])).toEqual([7, 7]);
    expect(group.inFlightCount()).toBe(0);

    // Subsequent call executes freshly.
    const third = await group.run("repo:/a", () => {
      runs += 1;
      return Promise.resolve(8);
    });
    expect(third).toBe(8);
    expect(runs).toBe(3);
  });
});

describe("evaluateSwrFreshness", () => {
  test("classifies fresh, stale, and expired windows deterministically", () => {
    expect(
      evaluateSwrFreshness({
        savedAtMs: 10_000,
        nowMs: 11_000,
        freshWindowMs: 5_000,
        maxStaleMs: 60_000,
      }),
    ).toBe("fresh");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 10_000,
        nowMs: 25_000,
        freshWindowMs: 5_000,
        maxStaleMs: 60_000,
      }),
    ).toBe("stale");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 10_000,
        nowMs: 80_000,
        freshWindowMs: 5_000,
        maxStaleMs: 60_000,
      }),
    ).toBe("expired");
  });
});

describe("FileWorkspaceGitSnapshotStore", () => {
  test("persists and reloads snapshots atomically and trims oldest entries beyond maxEntries", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-swr-store-"));
    tempDirs.add(home);
    const filePath = join(home, "cache", "workspace-git-snapshots.json");
    const store = createFileWorkspaceGitSnapshotStore({
      filePath,
      requireParentDir: home,
      maxEntries: 2,
    });

    expect(await store.load()).toEqual([]);

    await store.save([
      { cwd: "/repo/a", snapshot: makeSnapshot("/repo/a", "a"), savedAtMs: 1_000 },
      { cwd: "/repo/b", snapshot: makeSnapshot("/repo/b", "b"), savedAtMs: 3_000 },
      { cwd: "/repo/c", snapshot: makeSnapshot("/repo/c", "c"), savedAtMs: 2_000 },
    ]);

    const loaded = await store.load();
    expect(loaded.map((entry) => entry.cwd)).toEqual(["/repo/b", "/repo/c"]);
    expect(loaded[0]?.snapshot.git.currentBranch).toBe("b");
  });

  test("returns empty list on corrupt file and skips writes when requireParentDir does not exist", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-swr-corrupt-"));
    tempDirs.add(home);
    const filePath = join(home, "snapshots.json");
    await writeFile(filePath, "{not valid json", "utf8");

    const corruptStore = createFileWorkspaceGitSnapshotStore({ filePath });
    expect(await corruptStore.load()).toEqual([]);

    const missingParent = join(home, "does-not-exist");
    const guardedStore = createFileWorkspaceGitSnapshotStore({
      filePath: join(missingParent, "cache", "snapshots.json"),
      requireParentDir: missingParent,
    });
    await guardedStore.save([
      { cwd: "/repo/x", snapshot: makeSnapshot("/repo/x", "main"), savedAtMs: 100 },
    ]);
    expect(await guardedStore.load()).toEqual([]);
  });
});

describe("PriorityConcurrencyLimiter", () => {
  test("executes high-priority and promoted tasks ahead of queued low-priority tasks and rejects cleared entries with AbortError", async () => {
    const limiter = createPriorityConcurrencyLimiter(1);
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];

    const active = limiter.run("high", "active", async () => {
      order.push("active");
      await gate.promise;
      return "active";
    });
    const low1 = limiter.run("low", "low-1", async () => {
      order.push("low-1");
      return "low-1";
    });
    const low2 = limiter.run("low", "low-2", async () => {
      order.push("low-2");
      return "low-2";
    });
    const high1 = limiter.run("high", "high-1", async () => {
      order.push("high-1");
      return "high-1";
    });

    expect(limiter.activeCount).toBe(1);
    expect(limiter.pendingCount).toBe(3);

    // Promoting low-2 moves it into the high lane behind high-1 and ahead of low-1.
    limiter.promote("low-2");
    gate.resolve();

    expect(await Promise.all([active, high1, low2, low1])).toEqual([
      "active",
      "high-1",
      "low-2",
      "low-1",
    ]);
    expect(order).toEqual(["active", "high-1", "low-2", "low-1"]);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);

    // clearQueue rejects queued work with AbortError.
    const gate2 = Promise.withResolvers<void>();
    const running = limiter.run("high", "running", () => gate2.promise);
    const cleared = limiter.run("low", "cleared", () => Promise.resolve("never"));
    limiter.clearQueue();
    await expect(cleared).rejects.toMatchObject({ name: "AbortError" });
    gate2.resolve();
    await running;
  });

  test("reserves high-priority headroom when maxLowConcurrency is configured and starts promoted work immediately", async () => {
    const limiter = createPriorityConcurrencyLimiter(2, { maxLowConcurrency: 1 });
    const lowGate = Promise.withResolvers<void>();
    const started: string[] = [];

    const low1 = limiter.run("low", "low-1", async () => {
      started.push("low-1");
      await lowGate.promise;
    });
    const low2 = limiter.run("low", "low-2", () => {
      started.push("low-2");
    });

    // Only 1 low task runs even though total concurrency is 2.
    await Promise.resolve();
    expect(started).toEqual(["low-1"]);
    expect(limiter.activeCount).toBe(1);
    expect(limiter.pendingCount).toBe(1);

    // Promoting low-2 dispatches it immediately into the reserved high-priority slot.
    limiter.promote("low-2");
    await low2;
    expect(started).toEqual(["low-1", "low-2"]);

    lowGate.resolve();
    await low1;
  });
});
