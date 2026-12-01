import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { NativeEngineError, NativeWorkspaceEngine } from "@getpaseo/native-engine";
import { getCheckoutStatus } from "../utils/checkout-git.js";
import { writePaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import { createNativeGitAdapter, type NativeGitBackend } from "./git-native-adapter.js";
import { tryCreateNativeWorkspaceEngine } from "./native-engine-runtime.js";

const tempDirs = new Set<string>();
const engines = new Set<NativeWorkspaceEngine>();

afterEach(async () => {
  await Promise.all([...engines].map((engine) => engine.close()));
  engines.clear();
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.clear();
});

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function createTempRepo(): Promise<{ root: string; repo: string; home: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-native-git-adapter-")));
  tempDirs.add(root);
  const repo = join(root, "repo");
  const home = join(root, "home");
  await mkdir(repo, { recursive: true });
  await mkdir(home, { recursive: true });

  runGit(repo, "init", "-q", "-b", "main");
  await writeFile(
    join(repo, "app.ts"),
    "export function greet(name: string) {\n  return `hi ${name}`;\n}\n",
  );
  runGit(repo, "add", "app.ts");
  runGit(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "initial",
  );
  return { root, repo, home };
}

describe("NativeGitAdapter", () => {
  test.skipIf(process.platform !== "darwin")(
    "matches CLI checkout status on clean, dirty, and Paseo worktree repos and computes native diffs",
    async () => {
      const engine = tryCreateNativeWorkspaceEngine();
      expect(engine).not.toBeNull();
      if (!engine) return;
      engines.add(engine);

      const { repo, home } = await createTempRepo();
      const adapter = createNativeGitAdapter({ backend: engine });

      // 1. Clean repo matches CLI status
      const nativeClean = await adapter.readCheckoutSnapshot(repo, { paseoHome: home });
      const cliClean = await getCheckoutStatus(repo, { paseoHome: home });
      expect(nativeClean.kind).toBe("ok");
      if (nativeClean.kind !== "ok") return;
      expect(cliClean.isGit).toBe(true);
      if (!cliClean.isGit) return;

      expect(nativeClean.value.git.isGit).toBe(true);
      expect(nativeClean.value.git.currentBranch).toBe(cliClean.currentBranch);
      expect(nativeClean.value.git.isDirty).toBe(false);
      expect(nativeClean.value.git.diffStat).toEqual({ additions: 0, deletions: 0 });

      // 2. Dirty repo (modified tracked + untracked file) matches CLI status & native diff
      await writeFile(
        join(repo, "app.ts"),
        "export function greet(name: string) {\n  return `hello 🚀 ${name}`;\n}\n",
      );
      await writeFile(join(repo, "extra.ts"), "export const extra = 1;\n");

      const nativeDirty = await adapter.readCheckoutSnapshot(repo, { paseoHome: home });
      expect(nativeDirty.kind).toBe("ok");
      if (nativeDirty.kind !== "ok") return;
      expect(nativeDirty.value.git.isDirty).toBe(true);
      expect(nativeDirty.value.git.diffStat).toEqual({ additions: 2, deletions: 1 });

      const nativeDiff = await adapter.readCheckoutDiff(repo, {
        mode: "uncommitted",
        includeStructured: true,
      });
      expect(nativeDiff.kind).toBe("ok");
      if (nativeDiff.kind !== "ok") return;
      expect(nativeDiff.value.diff).toContain("app.ts");
      expect(nativeDiff.value.diff).toContain("extra.ts");
      expect(nativeDiff.value.structured?.length).toBe(2);
      const appFile = nativeDiff.value.structured?.find((file) => file.path === "app.ts");
      expect(appFile?.additions).toBe(1);
      expect(appFile?.deletions).toBe(1);

      // 3. Paseo-owned linked worktree reports mainRepoRoot, baseRef, aheadBehind
      const worktreePath = join(home, "worktrees", "proj", "topic");
      await mkdir(join(home, "worktrees", "proj"), { recursive: true });
      runGit(repo, "worktree", "add", "-b", "topic", worktreePath);
      await writePaseoWorktreeMetadata(worktreePath, { baseRefName: "main" });
      await writeFile(join(worktreePath, "topic.txt"), "commit on topic\n");
      runGit(worktreePath, "add", "topic.txt");
      runGit(
        worktreePath,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "topic commit",
      );

      const nativeWt = await adapter.readCheckoutSnapshot(worktreePath, { paseoHome: home });
      expect(nativeWt.kind).toBe("ok");
      if (nativeWt.kind !== "ok") return;
      expect(nativeWt.value.git.isPaseoOwnedWorktree).toBe(true);
      expect(nativeWt.value.git.mainRepoRoot).toBe(repo);
      expect(nativeWt.value.git.currentBranch).toBe("topic");
      expect(nativeWt.value.git.baseRef).toBe("main");
      expect(nativeWt.value.git.aheadBehind).toEqual({ ahead: 1, behind: 0 });
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "returns unsupported_extension fallback for repos with custom clean/smudge filters",
    async () => {
      const engine = tryCreateNativeWorkspaceEngine();
      expect(engine).not.toBeNull();
      if (!engine) return;
      engines.add(engine);

      const { repo, home } = await createTempRepo();
      runGit(repo, "config", "filter.custom.clean", "cat");
      await writeFile(join(repo, ".gitattributes"), "*.ts filter=custom\n");

      const adapter = createNativeGitAdapter({ backend: engine });
      const res = await adapter.readCheckoutSnapshot(repo, { paseoHome: home });
      expect(res.kind).toBe("fallback");
      if (res.kind === "fallback") {
        expect(res.reason).toBe("unsupported_extension");
      }
    },
  );

  test("caches unsupported_extension fallback per repo using an injectable fake backend", async () => {
    let calls = 0;
    const fakeBackend: NativeGitBackend = {
      async gitStatus() {
        calls += 1;
        throw new NativeEngineError(
          "NATIVE_GIT_UNSUPPORTED_EXTENSION",
          "Custom clean filter requires git CLI fallback",
        );
      },
      async gitDiff() {
        throw new Error("should not be called");
      },
      async gitLog() {
        return [];
      },
      async highlightDiffLines() {
        return { language: null, spans: new Uint32Array(0), lineSpanOffsets: new Uint32Array(0) };
      },
    };
    const adapter = createNativeGitAdapter({ backend: fakeBackend });

    const first = await adapter.readCheckoutSnapshot("/repo/filtered", { paseoHome: "/tmp/home" });
    const second = await adapter.readCheckoutSnapshot("/repo/filtered", { paseoHome: "/tmp/home" });

    expect(first).toMatchObject({ kind: "fallback", reason: "unsupported_extension" });
    expect(second).toMatchObject({ kind: "fallback", reason: "unsupported_extension" });
    expect(calls).toBe(1);
  });
});
