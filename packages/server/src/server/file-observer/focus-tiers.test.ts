import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createFileObserver, type FileChange, type FileObserver } from "./index.js";

const tempRoots = new Set<string>();
const activeObservers = new Set<FileObserver>();

afterEach(async () => {
  await Promise.all([...activeObservers].map((observer) => observer.close()));
  activeObservers.clear();
  await Promise.all([...tempRoots].map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.clear();
});

async function createTempGitRepo(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `paseo-focus-${name}-`));
  tempRoots.add(root);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  await writeFile(join(root, "tracked.txt"), "initial\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "init"],
    { cwd: root },
  );
  return root;
}

function observedPathsFor(eventsByRepo: ReadonlyMap<string, FileChange[]>, repo: string): string[] {
  const list = eventsByRepo.get(repo);
  if (!list) {
    return [];
  }
  return list.map((event) => event.path);
}

describe("FileObserver macOS native focus tiers", () => {
  test.skipIf(process.platform !== "darwin")(
    "enforces 1 focused + <=3 warm + cold LRU with 0 native tracked files and native artifact pruning",
    async () => {
      const repos = await Promise.all(
        Array.from({ length: 6 }, (_, index) => createTempGitRepo(`r${index}`)),
      );
      const observer = createFileObserver();
      activeObservers.add(observer);

      const eventsByRepo = new Map<string, FileChange[]>();
      for (const repo of repos) {
        const list: FileChange[] = [];
        eventsByRepo.set(repo, list);
        await observer.subscribe(
          repo,
          (error, batch) => {
            expect(error).toBeNull();
            list.push(...batch);
          },
          { focusTier: "cold" },
        );
      }

      expect(observer.getDiagnostics()).toMatchObject({
        activeObservationCount: 6,
        nativeHandleCount: 0,
        nativeTrackedFileCount: 0,
        focusTierCounts: { focused: 0, warm: 0, cold: 6 },
      });

      // Focus repos 0..4 in sequence -> repo4 focused, repos 1..3 warm, repos 0 & 5 cold.
      for (let i = 0; i < 5; i += 1) {
        await observer.setFocusedDirectory?.(repos[i]);
      }

      expect(observer.getDiagnostics()).toMatchObject({
        activeObservationCount: 6,
        nativeHandleCount: 4,
        nativeTrackedFileCount: 0,
        focusTierCounts: { focused: 1, warm: 3, cold: 2 },
      });

      // Clear any startup replay events before testing tier delivery boundaries.
      for (const list of eventsByRepo.values()) {
        list.length = 0;
      }

      // 1. Focused repo receives tracked writes, while node_modules/ is pruned natively in Rust.
      const focusedRepo = repos[4];
      const ignoredDir = join(focusedRepo, "node_modules", "dep");
      await mkdir(ignoredDir, { recursive: true });
      await writeFile(join(ignoredDir, "bundle.js"), "ignored");
      const focusedFile = join(focusedRepo, "tracked.txt");
      await writeFile(focusedFile, "updated-focused\n");

      await expect
        .poll(() => observedPathsFor(eventsByRepo, focusedRepo), {
          timeout: 3_000,
        })
        .toContain(focusedFile);
      expect(
        observedPathsFor(eventsByRepo, focusedRepo).some((path) => path.includes("node_modules")),
      ).toBe(false);

      // 2. Cold repo (evicted repo0) receives zero events.
      const coldRepo = repos[0];
      await writeFile(join(coldRepo, "tracked.txt"), "updated-cold\n");

      // 3. Warm repo (repo3) ignores working-tree writes but observes .git metadata writes.
      const warmRepo = repos[3];
      await writeFile(join(warmRepo, "tracked.txt"), "updated-warm-worktree\n");
      const warmGitRef = join(warmRepo, ".git", "refs", "heads", "warm-branch");
      await writeFile(warmGitRef, "0123456789abcdef0123456789abcdef01234567\n");

      await expect
        .poll(() => observedPathsFor(eventsByRepo, warmRepo), {
          timeout: 3_000,
        })
        .toContain(warmGitRef);
      expect(observedPathsFor(eventsByRepo, warmRepo).includes(join(warmRepo, "tracked.txt"))).toBe(
        false,
      );
      expect(eventsByRepo.get(coldRepo)).toEqual([]);

      expect(observer.getDiagnostics().nativeTrackedFileCount).toBe(0);
    },
  );

  test("keeps the Linux directory-watcher backend unchanged when routing for linux", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-linux-route-"));
    tempRoots.add(root);
    const subDir = join(root, "sub");
    await mkdir(subDir);

    const observer = createFileObserver({ platform: "linux" });
    activeObservers.add(observer);
    const events: FileChange[] = [];
    const sub = await observer.subscribe(root, (error, batch) => {
      expect(error).toBeNull();
      events.push(...batch);
    });

    // Linux backend opens one watcher per watched directory (root + sub = 2) and tracks 0 files.
    expect(observer.getDiagnostics()).toMatchObject({
      activeObservationCount: 1,
      nativeHandleCount: 2,
      nativeTrackedFileCount: 0,
      focusTierCounts: { focused: 1, warm: 0, cold: 0 },
    });

    await sub.unsubscribe();
  });
});
