import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isUnsupportedGitExtensionError, NativeEngineError } from "./errors.js";
import { NativeWorkspaceEngine } from "./workspace-engine.js";

const isMacArm64 = process.platform === "darwin" && process.arch === "arm64";
const createdDirs = new Set<string>();
const engines = new Set<NativeWorkspaceEngine>();

async function createTempDir(prefix = "paseo-native-git-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  createdDirs.add(dir);
  return dir;
}

function createEngine(): NativeWorkspaceEngine {
  const engine = new NativeWorkspaceEngine();
  engines.add(engine);
  return engine;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.name", "Paseo Test"]);
  git(cwd, ["config", "user.email", "test@paseo.sh"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
}

afterEach(async () => {
  await Promise.all([...engines].map((engine) => engine.close()));
  engines.clear();
  await Promise.all([...createdDirs].map((dir) => rm(dir, { recursive: true, force: true })));
  createdDirs.clear();
});

describe.skipIf(!isMacArm64)("NativeWorkspaceEngine read-only Git (gix + imara-diff)", () => {
  it("returns { isGit: false } for non-git directories", async () => {
    const dir = await createTempDir();
    const engine = createEngine();

    const status = await engine.gitStatus(dir);
    expect(status).toEqual({ isGit: false });
  });

  it("handles unborn HEAD and detached HEAD cleanly", async () => {
    const repoDir = await createTempDir("paseo-unborn-");
    initRepo(repoDir);
    await writeFile(join(repoDir, "first.txt"), "staged before first commit\n");
    git(repoDir, ["add", "first.txt"]);
    await writeFile(join(repoDir, "extra.txt"), "untracked\n");

    const engine = createEngine();
    const unbornStatus = await engine.gitStatus(repoDir);
    expect(unbornStatus.isGit).toBe(true);
    if (unbornStatus.isGit) {
      expect(unbornStatus.currentBranch).toBe("main");
      expect(unbornStatus.headSha).toBeNull();
      expect(unbornStatus.isDetached).toBe(false);
      expect(unbornStatus.isDirty).toBe(true);
      expect(unbornStatus.hasUnpushedCommits).toBe(false);
    }
    expect(await engine.gitLog(repoDir)).toEqual([]);

    git(repoDir, ["commit", "-m", "Root commit"]);
    git(repoDir, ["checkout", "--detach", "HEAD"]);
    const detachedStatus = await engine.gitStatus(repoDir);
    expect(detachedStatus.isGit).toBe(true);
    if (detachedStatus.isGit) {
      expect(detachedStatus.currentBranch).toBeNull();
      expect(detachedStatus.isDetached).toBe(true);
      expect(detachedStatus.headSha).toBe(git(repoDir, ["rev-parse", "HEAD"]));
    }
  });

  it("reads branch, HEAD, dirty status, upstream ahead/behind, unpushed commits, and linked worktrees via gix", async () => {
    const remoteDir = await createTempDir("paseo-native-remote-");
    git(remoteDir, ["init", "--bare", "-b", "main"]);

    const repoDir = await createTempDir("paseo-native-repo-");
    initRepo(repoDir);
    git(repoDir, ["remote", "add", "origin", remoteDir]);

    await writeFile(join(repoDir, ".gitignore"), "ignored.log\n");
    await writeFile(join(repoDir, "alpha.txt"), "line 1\nline 2\n");
    await writeFile(join(repoDir, "remove-me.txt"), "bye\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "Initial commit"]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    const engine = createEngine();
    const cleanStatus = await engine.gitStatus(repoDir);
    const expectedHead = git(repoDir, ["rev-parse", "HEAD"]);
    const canonicalRepo = await realpath(repoDir);

    expect(cleanStatus.isGit).toBe(true);
    if (!cleanStatus.isGit) return;

    expect(cleanStatus.repoRoot).toBe(canonicalRepo);
    expect(cleanStatus.mainRepoRoot).toBeNull();
    expect(cleanStatus.currentBranch).toBe("main");
    expect(cleanStatus.isDetached).toBe(false);
    expect(cleanStatus.headSha).toBe(expectedHead);
    expect(cleanStatus.isDirty).toBe(false);
    expect(cleanStatus.hasUnpushedCommits).toBe(false);
    expect(cleanStatus.upstreamRef).toBe("origin/main");
    expect(cleanStatus.aheadBehind).toEqual({ ahead: 0, behind: 0 });
    expect(cleanStatus.remoteUrl).toBe(remoteDir);
    expect(cleanStatus.entries).toEqual([]);

    // Create a local unpushed commit on a feature branch, plus staged/unstaged/untracked/deleted/ignored changes.
    git(repoDir, ["checkout", "-b", "feature/native"]);
    await writeFile(join(repoDir, "feature.txt"), "feature content\n");
    git(repoDir, ["add", "feature.txt"]);
    git(repoDir, ["commit", "-m", "Add feature file"]);

    await writeFile(join(repoDir, "staged.txt"), "staged\n");
    git(repoDir, ["add", "staged.txt"]);
    await writeFile(join(repoDir, "alpha.txt"), "line 1\nline 2 modified\n");
    await rm(join(repoDir, "remove-me.txt"));
    await writeFile(join(repoDir, "untracked.txt"), "new untracked\n");
    await writeFile(join(repoDir, "ignored.log"), "should not appear\n");

    const dirtyStatus = await engine.gitStatus(repoDir, { baseRef: "main" });
    expect(dirtyStatus.isGit).toBe(true);
    if (!dirtyStatus.isGit) return;

    expect(dirtyStatus.currentBranch).toBe("feature/native");
    expect(dirtyStatus.isDirty).toBe(true);
    expect(dirtyStatus.hasUnpushedCommits).toBe(true);
    expect(dirtyStatus.baseRef).toBe("main");
    expect(dirtyStatus.baseAheadBehind).toEqual({ ahead: 1, behind: 0 });

    const byPath = new Map(dirtyStatus.entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("staged.txt")?.indexStatus).toBe("added");
    expect(byPath.get("alpha.txt")?.worktreeStatus).toBe("modified");
    expect(byPath.get("remove-me.txt")?.worktreeStatus).toBe("deleted");
    expect(byPath.get("untracked.txt")?.worktreeStatus).toBe("untracked");
    expect(byPath.has("ignored.log")).toBe(false);

    // Linked worktree detection.
    const wtParent = await createTempDir("paseo-native-wt-");
    const wtDir = join(wtParent, "linked");
    git(repoDir, ["worktree", "add", "-b", "wt-branch", wtDir, "main"]);

    const wtStatus = await engine.gitStatus(wtDir);
    expect(wtStatus.isGit).toBe(true);
    if (!wtStatus.isGit) return;

    expect(wtStatus.currentBranch).toBe("wt-branch");
    expect(wtStatus.mainRepoRoot).toBe(canonicalRepo);
    expect(wtStatus.gitDir).not.toBe(wtStatus.commonDir);
    expect(wtStatus.isDirty).toBe(false);
    expect(wtStatus.hasUnpushedCommits).toBe(false);
  });

  it("reads commit log matching git log ordering, range exclusion, and changed files", async () => {
    const repoDir = await createTempDir();
    initRepo(repoDir);

    await writeFile(join(repoDir, "a.txt"), "one\n");
    git(repoDir, ["add", "a.txt"]);
    git(repoDir, ["commit", "-m", "Commit 1"]);

    await writeFile(join(repoDir, "b.txt"), "two\n");
    git(repoDir, ["add", "b.txt"]);
    git(repoDir, ["commit", "-m", "Commit 2"]);

    git(repoDir, ["checkout", "-b", "topic"]);
    await writeFile(join(repoDir, "a.txt"), "one updated\n");
    await writeFile(join(repoDir, "c.txt"), "three\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "Commit 3 on topic"]);

    const engine = createEngine();
    const allCommits = await engine.gitLog(repoDir, { maxCount: 10, includeFiles: true });
    const cliShas = git(repoDir, ["log", "--format=%H"]).split("\n");

    expect(allCommits.map((commit) => commit.sha)).toEqual(cliShas);
    expect(allCommits[0]?.subject).toBe("Commit 3 on topic");
    expect(allCommits[0]?.authorName).toBe("Paseo Test");
    expect(allCommits[0]?.authorEmail).toBe("test@paseo.sh");
    expect(allCommits[0]?.shortSha).toBe(cliShas[0]?.slice(0, 7));
    expect(allCommits[0]?.files).toEqual([
      { path: "a.txt", oldPath: null, status: "modified" },
      { path: "c.txt", oldPath: null, status: "added" },
    ]);

    const topicOnly = await engine.gitLog(repoDir, {
      revision: "HEAD",
      excludeRevision: "main",
      includeFiles: false,
    });
    expect(topicOnly.map((commit) => commit.subject)).toEqual(["Commit 3 on topic"]);
  });

  it("computes uncommitted, staged, unstaged, and range diffs with imara-diff including binary and size caps", async () => {
    const repoDir = await createTempDir();
    initRepo(repoDir);

    const baseLines = ["line1", "line2", "line3", "line4", "line5", "line6"].join("\n") + "\n";
    await writeFile(join(repoDir, "code.ts"), baseLines);
    await writeFile(join(repoDir, "keep.txt"), "stable\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "Base"]);

    // Stage a modification to keep.txt.
    await writeFile(join(repoDir, "keep.txt"), "stable\nstaged line\n");
    git(repoDir, ["add", "keep.txt"]);

    // Make an unstaged modification to code.ts, add an untracked text file and binary file.
    const editedLines =
      ["line1", "line2", "line3-edited", "line4", "line5", "line6", "line7"].join("\n") + "\n";
    await writeFile(join(repoDir, "code.ts"), editedLines);
    await writeFile(join(repoDir, "brand-new.ts"), "export const fresh = 42;\n");
    await writeFile(join(repoDir, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    const engine = createEngine();

    // Uncommitted diff (HEAD vs worktree + untracked).
    const uncommitted = await engine.gitDiff(repoDir, { mode: "uncommitted" });
    const codeFile = uncommitted.files.find((f) => f.path === "code.ts");
    const keepFile = uncommitted.files.find((f) => f.path === "keep.txt");
    const newFile = uncommitted.files.find((f) => f.path === "brand-new.ts");
    const binFile = uncommitted.files.find((f) => f.path === "blob.bin");

    expect(codeFile).toBeDefined();
    expect(codeFile?.status).toBe("ok");
    expect(codeFile?.additions).toBe(2);
    expect(codeFile?.deletions).toBe(1);
    expect(codeFile?.hunks.length).toBeGreaterThanOrEqual(1);
    const diffLines = codeFile?.hunks.flatMap((h) => h.lines) ?? [];
    expect(diffLines).toContainEqual({
      type: "remove",
      oldLineNumber: 3,
      newLineNumber: null,
      content: "line3",
    });
    expect(diffLines).toContainEqual({
      type: "add",
      oldLineNumber: null,
      newLineNumber: 3,
      content: "line3-edited",
    });
    expect(diffLines).toContainEqual({
      type: "add",
      oldLineNumber: null,
      newLineNumber: 7,
      content: "line7",
    });

    expect(keepFile?.additions).toBe(1);
    expect(newFile?.isNew).toBe(true);
    expect(newFile?.additions).toBe(1);
    expect(binFile?.status).toBe("binary");
    expect(binFile?.hunks).toEqual([]);

    // Staged-only diff sees only keep.txt.
    const staged = await engine.gitDiff(repoDir, { mode: "staged" });
    expect(staged.files.map((f) => f.path)).toEqual(["keep.txt"]);

    // Path-filtered unstaged diff sees only code.ts.
    const filtered = await engine.gitDiff(repoDir, {
      mode: "unstaged",
      paths: ["code.ts"],
    });
    expect(filtered.files.map((f) => f.path)).toEqual(["code.ts"]);

    // Oversized file cap.
    const capped = await engine.gitDiff(repoDir, {
      mode: "uncommitted",
      paths: ["code.ts"],
      maxFileBytes: 10,
    });
    expect(capped.files[0]?.status).toBe("too_large");
    expect(capped.files[0]?.hunks).toEqual([]);

    // Range diff across commits.
    git(repoDir, ["add", "code.ts", "brand-new.ts"]);
    git(repoDir, ["commit", "-m", "Second commit"]);
    const range = await engine.gitDiff(repoDir, {
      mode: "range",
      baseRef: "HEAD~1",
      headRef: "HEAD",
    });
    expect(range.files.map((f) => f.path).sort()).toEqual(["brand-new.ts", "code.ts", "keep.txt"]);
  });

  it("returns structured NATIVE_GIT_UNSUPPORTED_EXTENSION for custom filters, unknown extensions, sparse checkout, and malformed shallow files", async () => {
    const engine = createEngine();

    // 1. Custom clean/smudge filter configured.
    const filterRepo = await createTempDir("paseo-filter-");
    initRepo(filterRepo);
    await writeFile(join(filterRepo, "tracked.txt"), "hello\n");
    await writeFile(join(filterRepo, ".gitattributes"), "*.txt filter=custom\n");
    git(filterRepo, ["config", "filter.custom.clean", "cat"]);
    git(filterRepo, ["add", "."]);
    git(filterRepo, ["commit", "-m", "init"]);

    let filterError: unknown = null;
    try {
      await engine.gitStatus(filterRepo);
    } catch (error) {
      filterError = error;
    }
    expect(isUnsupportedGitExtensionError(filterError)).toBe(true);
    expect(filterError).toBeInstanceOf(NativeEngineError);

    // 2. Unknown repository extension with repositoryformatversion = 1.
    const extRepo = await createTempDir("paseo-ext-");
    initRepo(extRepo);
    await writeFile(join(extRepo, "f.txt"), "hi\n");
    git(extRepo, ["add", "."]);
    git(extRepo, ["commit", "-m", "init"]);
    git(extRepo, ["config", "core.repositoryformatversion", "1"]);
    git(extRepo, ["config", "extensions.paseoFutureFeature", "true"]);

    let extError: unknown = null;
    try {
      await engine.gitDiff(extRepo);
    } catch (error) {
      extError = error;
    }
    expect(isUnsupportedGitExtensionError(extError)).toBe(true);

    // 3. Sparse checkout enabled.
    const sparseRepo = await createTempDir("paseo-sparse-");
    initRepo(sparseRepo);
    await writeFile(join(sparseRepo, "f.txt"), "hi\n");
    git(sparseRepo, ["add", "."]);
    git(sparseRepo, ["commit", "-m", "init"]);
    git(sparseRepo, ["config", "core.sparseCheckout", "true"]);

    let sparseError: unknown = null;
    try {
      await engine.gitStatus(sparseRepo);
    } catch (error) {
      sparseError = error;
    }
    expect(isUnsupportedGitExtensionError(sparseError)).toBe(true);

    // 4. Malformed .git/shallow layout.
    const shallowRepo = await createTempDir("paseo-shallow-");
    initRepo(shallowRepo);
    await writeFile(join(shallowRepo, "f.txt"), "hi\n");
    git(shallowRepo, ["add", "."]);
    git(shallowRepo, ["commit", "-m", "init"]);
    await mkdir(join(shallowRepo, ".git"), { recursive: true });
    await writeFile(join(shallowRepo, ".git", "shallow"), "not-a-valid-sha\n");

    let shallowError: unknown = null;
    try {
      await engine.gitLog(shallowRepo);
    } catch (error) {
      shallowError = error;
    }
    expect(isUnsupportedGitExtensionError(shallowError)).toBe(true);
  });
});
