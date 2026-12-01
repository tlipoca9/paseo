import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isDegradableWatchError, NativeEngineError } from "./errors.js";
import type { NativeFileChange } from "./types.js";
import { NativeWorkspaceEngine } from "./workspace-engine.js";

const isMacArm64 = process.platform === "darwin" && process.arch === "arm64";
const createdRoots = new Set<string>();
const engines = new Set<NativeWorkspaceEngine>();

async function createTempDir(prefix = "paseo-native-watch-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  createdRoots.add(dir);
  return dir;
}

function createEngine(): NativeWorkspaceEngine {
  const engine = new NativeWorkspaceEngine();
  engines.add(engine);
  return engine;
}

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@paseo.sh"], { cwd, stdio: "ignore" });
}

function hasPathEvent(events: NativeFileChange[], targetPath: string): boolean {
  return events.some((event) => event.path === targetPath);
}

function lastEventTypeForPath(
  events: NativeFileChange[],
  targetPath: string,
): NativeFileChange["type"] | undefined {
  return events.findLast((event) => event.path === targetPath)?.type;
}

afterEach(async () => {
  await Promise.all([...engines].map((engine) => engine.close()));
  engines.clear();
  for (const dir of createdRoots) {
    // Restore permissions in case a permission-denied test restricted a directory.
    await chmod(dir, 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
  createdRoots.clear();
});

describe.skipIf(!isMacArm64)("NativeWorkspaceEngine three-tier FSEvents observation", () => {
  it("observes create, update, and delete in focused tier with 100ms coalescing and zero tracked files", async () => {
    const root = await createTempDir();
    const engine = createEngine();
    const batches: NativeFileChange[][] = [];
    const events: NativeFileChange[] = [];

    const subscription = await engine.subscribe(
      {
        directory: root,
        tier: "focused",
        coalesceWindowMs: 100,
      },
      (error, batch) => {
        expect(error).toBeNull();
        batches.push(batch);
        events.push(...batch);
      },
    );

    const initialDiag = engine.getDiagnostics();
    expect(initialDiag.activeSubscriptionCount).toBe(1);
    expect(initialDiag.nativeHandleCount).toBe(1);
    expect(initialDiag.nativeTrackedFileCount).toBe(0);
    expect(initialDiag.focusTierCounts).toEqual({ focused: 1, warm: 0, cold: 0 });

    const burstFile = join(root, "burst.txt");
    for (let i = 0; i < 20; i += 1) {
      await writeFile(burstFile, `v-${i}`);
    }

    await expect.poll(() => hasPathEvent(events, burstFile), { timeout: 5_000 }).toBe(true);

    // 20 rapid writes to the same file within one 100ms window must coalesce tightly.
    const burstDeliveries = events.filter((event) => event.path === burstFile);
    expect(burstDeliveries.length).toBeLessThanOrEqual(3);

    await rm(burstFile);
    await expect
      .poll(() => lastEventTypeForPath(events, burstFile), { timeout: 5_000 })
      .toBe("delete");

    const afterDiag = engine.getDiagnostics();
    expect(afterDiag.nativeTrackedFileCount).toBe(0);
    expect(afterDiag.deliveredBatchCount).toBeGreaterThanOrEqual(1);

    await subscription.unsubscribe();
    expect(engine.getDiagnostics().nativeHandleCount).toBe(0);
    expect(engine.getDiagnostics().nativeTrackedFileCount).toBe(0);
  });

  it("holds zero handles in cold tier and transitions cleanly across cold, warm, and focused", async () => {
    const root = await createTempDir();
    initGitRepo(root);
    const engine = createEngine();
    const events: NativeFileChange[] = [];

    const subscription = await engine.subscribe(
      {
        directory: root,
        tier: "cold",
      },
      (error, batch) => {
        expect(error).toBeNull();
        events.push(...batch);
      },
    );

    expect(subscription.getTier()).toBe("cold");
    expect(engine.getDiagnostics()).toMatchObject({
      activeSubscriptionCount: 1,
      nativeHandleCount: 0,
      nativeTrackedFileCount: 0,
      focusTierCounts: { focused: 0, warm: 0, cold: 1 },
    });

    await writeFile(join(root, "cold-write.txt"), "ignored-while-cold");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(events).toEqual([]);

    // Promote to warm: watches .git metadata only, ignores working tree writes and .git/objects.
    await subscription.setFocusTier("warm");
    expect(subscription.getTier()).toBe("warm");
    expect(engine.getDiagnostics()).toMatchObject({
      activeSubscriptionCount: 1,
      nativeHandleCount: 1,
      nativeTrackedFileCount: 0,
      focusTierCounts: { focused: 0, warm: 1, cold: 0 },
    });

    const worktreeFile = join(root, "src-file.ts");
    await writeFile(worktreeFile, "export const x = 1;\n");
    const objectFile = join(root, ".git", "objects", "00", "dummy-obj");
    await mkdir(join(root, ".git", "objects", "00"), { recursive: true });
    await writeFile(objectFile, "blob");

    const refFile = join(root, ".git", "refs", "heads", "warm-branch");
    await writeFile(refFile, "0123456789abcdef0123456789abcdef01234567\n");

    await expect.poll(() => hasPathEvent(events, refFile), { timeout: 5_000 }).toBe(true);
    expect(hasPathEvent(events, worktreeFile)).toBe(false);
    expect(hasPathEvent(events, objectFile)).toBe(false);

    // Promote to focused: working tree writes are now delivered.
    await subscription.setFocusTier("focused");
    expect(engine.getDiagnostics().focusTierCounts).toEqual({ focused: 1, warm: 0, cold: 0 });
    const focusedFile = join(root, "focused-write.ts");
    await writeFile(focusedFile, "export const y = 2;\n");

    await expect.poll(() => hasPathEvent(events, focusedFile), { timeout: 5_000 }).toBe(true);

    // Demote back to cold: drops native handle to 0.
    await subscription.setFocusTier("cold");
    expect(engine.getDiagnostics().nativeHandleCount).toBe(0);
    expect(engine.getDiagnostics().focusTierCounts).toEqual({ focused: 0, warm: 0, cold: 1 });

    await subscription.unsubscribe();
  });

  it("prunes node_modules, target, dist, .git/objects, and .gitignore patterns natively in Rust", async () => {
    const root = await createTempDir();
    initGitRepo(root);
    await writeFile(join(root, ".gitignore"), "generated/\n*.tmp\n");
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(root, "target", "debug"), { recursive: true });
    await mkdir(join(root, "dist"), { recursive: true });
    await mkdir(join(root, "generated"), { recursive: true });
    await mkdir(join(root, "explicit-ignore"), { recursive: true });

    const engine = createEngine();
    const events: NativeFileChange[] = [];

    const subscription = await engine.subscribe(
      {
        directory: root,
        tier: "focused",
        ignore: [join(root, "explicit-ignore")],
      },
      (error, batch) => {
        expect(error).toBeNull();
        events.push(...batch);
      },
    );

    await Promise.all([
      writeFile(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;"),
      writeFile(join(root, "target", "debug", "app"), "bin"),
      writeFile(join(root, "dist", "bundle.js"), "bundle"),
      writeFile(join(root, "generated", "out.ts"), "gen"),
      writeFile(join(root, "scratch.tmp"), "tmp"),
      writeFile(join(root, "explicit-ignore", "secret.txt"), "skip"),
    ]);

    const visibleFile = join(root, "src.ts");
    await writeFile(visibleFile, "export const visible = true;\n");

    await expect.poll(() => hasPathEvent(events, visibleFile), { timeout: 5_000 }).toBe(true);

    // Wait one extra coalescing window to be sure no ignored event leaked through.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const deliveredPaths = events.map((event) => event.path);
    expect(deliveredPaths).toContain(visibleFile);
    expect(deliveredPaths.some((path) => path.includes(`${sep}node_modules${sep}`))).toBe(false);
    expect(deliveredPaths.some((path) => path.includes(`${sep}target${sep}`))).toBe(false);
    expect(deliveredPaths.some((path) => path.includes(`${sep}dist${sep}`))).toBe(false);
    expect(deliveredPaths.some((path) => path.includes(`${sep}generated${sep}`))).toBe(false);
    expect(deliveredPaths.some((path) => path.endsWith(".tmp"))).toBe(false);
    expect(deliveredPaths.some((path) => path.includes(`${sep}explicit-ignore${sep}`))).toBe(false);
    expect(engine.getDiagnostics().ignoredEventCount).toBeGreaterThan(0);

    await subscription.unsubscribe();
  });

  it("enforces wait barriers on updateIgnore and unsubscribe, including deleted-root teardown", async () => {
    const root = await createTempDir();
    const ignoredDir = join(root, "cache-dir");
    await mkdir(ignoredDir);

    const engine = createEngine();
    const delivered: NativeFileChange[] = [];

    const subscription = await engine.subscribe(
      {
        directory: root,
        tier: "focused",
      },
      (error, batch) => {
        expect(error).toBeNull();
        delivered.push(...batch);
      },
    );

    // Write events into cache-dir before the ignore barrier, then updateIgnore concurrently.
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        writeFile(join(ignoredDir, `before-${index}.txt`), `${index}`),
      ),
    );
    await subscription.updateIgnore([ignoredDir]);
    const countAtBarrier = delivered.length;

    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        writeFile(join(ignoredDir, `after-${index}.txt`), `${index}`),
      ),
    );
    const sentinel = join(root, "sentinel.txt");
    await writeFile(sentinel, "ok");

    await expect.poll(() => hasPathEvent(delivered, sentinel), { timeout: 5_000 }).toBe(true);

    const leakedAfterBarrier = delivered
      .slice(countAtBarrier)
      .filter((event) => event.path === ignoredDir || event.path.startsWith(`${ignoredDir}${sep}`));
    expect(leakedAfterBarrier).toEqual([]);

    // Unsubscribe barrier: zero callbacks after unsubscribe resolves.
    await subscription.unsubscribe();
    const countAtUnsubscribe = delivered.length;
    await writeFile(join(root, "after-unsubscribe.txt"), "nope");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(delivered.length).toBe(countAtUnsubscribe);

    // Deleting a watched root cannot wedge idempotent unsubscribe.
    const removableRoot = await createTempDir();
    const sub2 = await engine.subscribe({ directory: removableRoot, tier: "focused" }, () => {
      // No-op callback for teardown safety test.
    });
    await rm(removableRoot, { recursive: true, force: true });
    await expect(sub2.unsubscribe()).resolves.toBeUndefined();
    await expect(sub2.unsubscribe()).resolves.toBeUndefined();
  });

  it("observes moved directories and atomic file replacements", async () => {
    const root = await createTempDir();
    const outside = await createTempDir();
    const preparedDir = join(outside, "prepared");
    await mkdir(preparedDir);
    await writeFile(join(preparedDir, "nested.txt"), "hello");
    const targetFile = join(root, "atomic.txt");
    await writeFile(targetFile, "v1");

    const engine = createEngine();
    const events: NativeFileChange[] = [];

    const subscription = await engine.subscribe(
      { directory: root, tier: "focused" },
      (error, batch) => {
        expect(error).toBeNull();
        events.push(...batch);
      },
    );

    const movedIntoRoot = join(root, "prepared");
    await rename(preparedDir, movedIntoRoot);
    await expect
      .poll(() => hasPathEvent(events, join(movedIntoRoot, "nested.txt")), {
        timeout: 5_000,
      })
      .toBe(true);

    const staging = join(root, "atomic.staging");
    await writeFile(staging, "v2");
    await rename(staging, targetFile);
    await expect.poll(() => hasPathEvent(events, targetFile), { timeout: 5_000 }).toBe(true);

    await subscription.unsubscribe();
  });

  it("surfaces structured NativeEngineError codes for invalid directory paths", async () => {
    const root = await createTempDir();
    const filePath = join(root, "not-a-dir.txt");
    await writeFile(filePath, "plain file");

    const engine = createEngine();

    let caughtError: unknown = null;
    try {
      await engine.subscribe({ directory: filePath, tier: "focused" }, () => undefined);
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(NativeEngineError);
    if (caughtError instanceof NativeEngineError) {
      expect(caughtError.code).toBe("NATIVE_NOT_A_DIRECTORY");
    }
    expect(isDegradableWatchError(caughtError)).toBe(false);

    if (process.getuid && process.getuid() !== 0) {
      const restricted = await createTempDir("paseo-restricted-");
      await chmod(restricted, 0o000);
      let permError: unknown = null;
      try {
        await engine.subscribe({ directory: restricted, tier: "focused" }, () => undefined);
      } catch (error) {
        permError = error;
      }
      expect(permError).toBeInstanceOf(NativeEngineError);
      if (permError instanceof NativeEngineError) {
        expect(permError.code).toBe("NATIVE_PERMISSION_DENIED");
      }
      expect(isDegradableWatchError(permError)).toBe(true);
    }
  });
});
