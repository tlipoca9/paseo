import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { LRUCache } from "lru-cache";
import type pino from "pino";
import type { HighlightStyle, HighlightToken } from "@getpaseo/highlight";
import {
  decodeSpansForText,
  isUnsupportedGitExtensionError,
  sliceLineSpans,
  type NativeGitCommit,
  type NativeGitDiffFile,
  type NativeGitDiffOptions,
  type NativeGitDiffResult,
  type NativeGitLogOptions,
  type NativeGitStatus,
  type NativeGitStatusOptions,
  type NativeGitStatusResult,
  type NativeHighlightDiffLinesOptions,
  type NativeHighlightDiffLinesResult,
} from "@getpaseo/native-engine";
import {
  TOTAL_DIFF_MAX_BYTES,
  type CheckoutDiffCompare,
  type CheckoutDiffResult,
  type CheckoutSnapshotFacts,
  type CheckoutWorktreeState,
  type UpstreamStatus,
} from "../utils/checkout-git.js";
import { isPaseoOwnedWorktreeCwd } from "../utils/worktree.js";
import {
  branchNameFromRef,
  readPaseoWorktreeMetadata,
  type PaseoWorktreeMetadata,
} from "../utils/worktree-metadata.js";
import type { DiffHunk, DiffLine, ParsedDiffFile } from "./utils/diff-highlighter.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

const UNSUPPORTED_REPO_CACHE_MAX = 512;
const MAX_HIGHLIGHT_LINE_CHARS = 10_000;

export interface NativeGitBackend {
  gitStatus(cwd: string, options?: NativeGitStatusOptions): Promise<NativeGitStatusResult>;
  gitLog(cwd: string, options?: NativeGitLogOptions): Promise<NativeGitCommit[]>;
  gitDiff(cwd: string, options?: NativeGitDiffOptions): Promise<NativeGitDiffResult>;
  highlightDiffLines(
    options: NativeHighlightDiffLinesOptions,
  ): Promise<NativeHighlightDiffLinesResult>;
}

export type NativeGitFallbackReason =
  | "unavailable"
  | "unsupported_extension"
  | "unsupported_option"
  | "native_error";

export type NativeGitAdapterResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "fallback"; reason: NativeGitFallbackReason; error?: unknown };

export interface NativeCheckoutSnapshotReadOptions {
  paseoHome?: string;
  worktreesRoot?: string;
  refreshWorktree?: boolean;
}

export interface NativeCheckoutSnapshotPayload {
  facts: CheckoutSnapshotFacts;
  git: WorkspaceGitRuntimeSnapshot["git"];
}

export interface NativeGitAdapter {
  readCheckoutSnapshot(
    cwd: string,
    options?: NativeCheckoutSnapshotReadOptions,
  ): Promise<NativeGitAdapterResult<NativeCheckoutSnapshotPayload>>;
  readWorktreeState(cwd: string): Promise<NativeGitAdapterResult<CheckoutWorktreeState>>;
  readCheckoutDiff(
    cwd: string,
    compare: CheckoutDiffCompare,
    options?: NativeCheckoutSnapshotReadOptions,
  ): Promise<NativeGitAdapterResult<CheckoutDiffResult>>;
  readCommitLog(
    cwd: string,
    options?: NativeGitLogOptions,
  ): Promise<NativeGitAdapterResult<NativeGitCommit[]>>;
  isMarkedUnsupported(cwd: string): boolean;
  clearUnsupportedMark(cwd: string): void;
}

export interface CreateNativeGitAdapterOptions {
  backend: NativeGitBackend | null;
  logger?: Pick<pino.Logger, "debug" | "info" | "warn">;
}

function buildNotGitPayload(): NativeCheckoutSnapshotPayload {
  return {
    facts: { isGit: false },
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      upstreamState: "none",
      hasRemote: false,
      pullRemote: null,
      pushRemote: null,
      firstPushRemote: null,
      diffStat: null,
    },
  };
}

function storedBaseRefFromMetadata(metadata: PaseoWorktreeMetadata | null): string | null {
  return metadata?.baseRef ?? metadata?.baseRefName ?? null;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readPackedRefNames(commonDir: string): Promise<Set<string>> {
  const names = new Set<string>();
  try {
    const content = await readFile(join(commonDir, "packed-refs"), "utf8");
    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("^")) {
        continue;
      }
      const spaceIndex = line.indexOf(" ");
      if (spaceIndex > 0) {
        names.add(line.slice(spaceIndex + 1).trim());
      }
    }
  } catch {
    // Missing packed-refs is normal on freshly created repositories.
  }
  return names;
}

async function resolveDefaultBaseRefNative(commonDir: string): Promise<string | null> {
  try {
    const originHead = (
      await readFile(join(commonDir, "refs", "remotes", "origin", "HEAD"), "utf8")
    ).trim();
    if (originHead.startsWith("ref:")) {
      const refTarget = originHead.slice(4).trim();
      if (refTarget.length > 0) {
        return refTarget;
      }
    }
  } catch {
    // Fall through to local default branch checks.
  }

  for (const candidate of ["refs/heads/main", "refs/heads/master"]) {
    if (await fileExists(join(commonDir, candidate))) {
      return candidate;
    }
  }

  const packed = await readPackedRefNames(commonDir);
  if (packed.has("refs/remotes/origin/main")) {
    return "refs/remotes/origin/main";
  }
  if (packed.has("refs/remotes/origin/master")) {
    return "refs/remotes/origin/master";
  }
  if (packed.has("refs/heads/main")) {
    return "refs/heads/main";
  }
  if (packed.has("refs/heads/master")) {
    return "refs/heads/master";
  }
  return null;
}

function resolveUpstreamProjection(status: NativeGitStatus): {
  upstreamStatus: UpstreamStatus;
  upstreamRef: string | null;
  aheadOfOrigin: number | null;
  behindOfOrigin: number | null;
  upstreamState: WorkspaceGitRuntimeSnapshot["git"]["upstreamState"];
  pullRemote: string | null;
} {
  if (!status.upstreamRef) {
    return {
      upstreamStatus: { state: "none" },
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      upstreamState: "none",
      pullRemote: null,
    };
  }
  const slashIndex = status.upstreamRef.indexOf("/");
  const pullRemote = slashIndex > 0 ? status.upstreamRef.slice(0, slashIndex) : null;
  const fullRef = status.upstreamRef.startsWith("refs/remotes/")
    ? status.upstreamRef
    : `refs/remotes/${status.upstreamRef}`;
  if (status.aheadBehind) {
    return {
      upstreamStatus: {
        state: "tracked",
        ref: fullRef,
        aheadBehind: status.aheadBehind,
      },
      upstreamRef: status.upstreamRef,
      aheadOfOrigin: status.aheadBehind.ahead,
      behindOfOrigin: status.aheadBehind.behind,
      upstreamState: "tracked",
      pullRemote,
    };
  }
  return {
    upstreamStatus: { state: "gone", ref: fullRef },
    upstreamRef: status.upstreamRef,
    aheadOfOrigin: null,
    behindOfOrigin: null,
    upstreamState: "gone",
    pullRemote,
  };
}

function diffLinePrefix(type: "add" | "remove" | "context"): string {
  if (type === "add") {
    return "+";
  }
  if (type === "remove") {
    return "-";
  }
  return " ";
}

function resolveReportedMainRepoRoot(input: {
  isPaseoOwnedWorktree: boolean;
  mainRepoRoot: string | null;
  worktreeRoot: string;
}): string | null {
  if (input.isPaseoOwnedWorktree) {
    return input.mainRepoRoot ?? input.worktreeRoot;
  }
  if (input.mainRepoRoot && resolve(input.mainRepoRoot) !== resolve(input.worktreeRoot)) {
    return input.mainRepoRoot;
  }
  return null;
}

function formatUnifiedDiffText(files: readonly NativeGitDiffFile[]): {
  diff: string;
  tooLarge: boolean;
} {
  let diffText = "";
  let totalBytes = 0;

  for (const file of files) {
    const oldPath = file.oldPath ?? file.path;
    const lines: string[] = [`diff --git a/${oldPath} b/${file.path}`];
    if (file.isNew) {
      lines.push("new file mode 100644");
    } else if (file.isDeleted) {
      lines.push("deleted file mode 100644");
    }
    if (file.status === "binary") {
      lines.push(`Binary files a/${oldPath} and b/${file.path} differ`);
    } else if (file.status === "too_large") {
      lines.push(`--- a/${oldPath}`);
      lines.push(`+++ b/${file.path}`);
    } else {
      lines.push(file.isNew ? "--- /dev/null" : `--- a/${oldPath}`);
      lines.push(file.isDeleted ? "+++ /dev/null" : `+++ b/${file.path}`);
      for (const hunk of file.hunks) {
        lines.push(hunk.header);
        for (const line of hunk.lines) {
          lines.push(`${diffLinePrefix(line.type)}${line.content}`);
        }
      }
    }
    const chunk = `${lines.join("\n")}\n`;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (totalBytes + chunkBytes > TOTAL_DIFF_MAX_BYTES) {
      return { diff: "", tooLarge: true };
    }
    diffText += chunk;
    totalBytes += chunkBytes;
  }

  return { diff: diffText, tooLarge: false };
}

function buildLineTokensFromNativeSpans(
  lineText: string,
  lineSpans: Uint32Array,
): HighlightToken[] {
  if (lineSpans.length === 0 || lineText.length === 0) {
    return lineText.length === 0 ? [] : [{ text: lineText, style: null }];
  }
  const decoded = decodeSpansForText(lineText, lineSpans);
  const tokens: HighlightToken[] = [];
  let cursor = 0;
  for (const span of decoded) {
    if (span.startUtf16 > cursor) {
      tokens.push({ text: lineText.slice(cursor, span.startUtf16), style: null });
    }
    const end = Math.min(lineText.length, span.startUtf16 + span.lenUtf16);
    if (end > span.startUtf16) {
      const style: HighlightStyle | null = span.role;
      tokens.push({ text: lineText.slice(span.startUtf16, end), style });
      cursor = end;
    }
  }
  if (cursor < lineText.length) {
    tokens.push({ text: lineText.slice(cursor), style: null });
  }
  return tokens;
}

async function convertNativeDiffFilesToStructured(
  files: readonly NativeGitDiffFile[],
  backend: NativeGitBackend,
): Promise<ParsedDiffFile[]> {
  const structured: ParsedDiffFile[] = [];

  for (const file of files) {
    if (file.status !== "ok") {
      structured.push({
        path: file.path,
        isNew: file.isNew,
        isDeleted: file.isDeleted,
        additions: file.additions,
        deletions: file.deletions,
        hunks: [],
        status: file.status,
      });
      continue;
    }

    const lineContents: string[] = [];
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        lineContents.push(line.content.length <= MAX_HIGHLIGHT_LINE_CHARS ? line.content : "");
      }
    }

    let highlightResult: NativeHighlightDiffLinesResult | null = null;
    if (lineContents.length > 0) {
      try {
        highlightResult = await backend.highlightDiffLines({
          filePath: file.path,
          lines: lineContents,
        });
      } catch {
        highlightResult = null;
      }
    }

    let flatIndex = 0;
    const hunks: DiffHunk[] = [];
    for (const hunk of file.hunks) {
      const lines: DiffLine[] = [];
      for (const line of hunk.lines) {
        const lineSpans =
          highlightResult && line.content.length <= MAX_HIGHLIGHT_LINE_CHARS
            ? sliceLineSpans(highlightResult, flatIndex)
            : new Uint32Array(0);
        flatIndex += 1;
        lines.push({
          type: line.type,
          content: line.content,
          ...(lineSpans.length > 0
            ? { tokens: buildLineTokensFromNativeSpans(line.content, lineSpans) }
            : {}),
        });
      }
      hunks.push({
        oldStart: hunk.oldStart,
        oldCount: hunk.oldCount,
        newStart: hunk.newStart,
        newCount: hunk.newCount,
        lines,
      });
    }

    structured.push({
      path: file.path,
      isNew: file.isNew,
      isDeleted: file.isDeleted,
      additions: file.additions,
      deletions: file.deletions,
      hunks,
      status: "ok",
    });
  }

  return structured;
}

export function createNativeGitAdapter(options: CreateNativeGitAdapterOptions): NativeGitAdapter {
  const backend = options.backend;
  const logger = options.logger;
  const unsupportedRepos = new LRUCache<string, true>({ max: UNSUPPORTED_REPO_CACHE_MAX });

  function isMarkedUnsupported(cwd: string): boolean {
    return unsupportedRepos.has(resolve(cwd));
  }

  function clearUnsupportedMark(cwd: string): void {
    unsupportedRepos.delete(resolve(cwd));
  }

  function classifyErrorFallback<T>(
    normalizedCwd: string,
    error: unknown,
  ): NativeGitAdapterResult<T> {
    if (isUnsupportedGitExtensionError(error)) {
      unsupportedRepos.set(normalizedCwd, true);
      logger?.info(
        { cwd: normalizedCwd, detail: error.message },
        "Repository uses unsupported git extension; falling back to git CLI",
      );
      return { kind: "fallback", reason: "unsupported_extension", error };
    }
    logger?.debug({ cwd: normalizedCwd, err: error }, "Native git read fell back to git CLI");
    return { kind: "fallback", reason: "native_error", error };
  }

  async function readSnapshotDiffStat(input: {
    normalizedCwd: string;
    effectiveStatus: NativeGitStatus;
    needsBaseComparison: boolean;
    resolvedBaseRef: string | null;
  }): Promise<NativeGitAdapterResult<{ additions: number; deletions: number }>> {
    if (!backend) {
      return { kind: "fallback", reason: "unavailable" };
    }
    const { normalizedCwd, effectiveStatus, needsBaseComparison, resolvedBaseRef } = input;
    if (effectiveStatus.isDirty) {
      try {
        const uncommitted = await backend.gitDiff(normalizedCwd, {
          mode: "uncommitted",
          includeUntracked: true,
        });
        return {
          kind: "ok",
          value: {
            additions: uncommitted.totalAdditions,
            deletions: uncommitted.totalDeletions,
          },
        };
      } catch (error) {
        return classifyErrorFallback(normalizedCwd, error);
      }
    }

    const hasAheadCommits =
      needsBaseComparison &&
      resolvedBaseRef !== null &&
      effectiveStatus.baseAheadBehind !== null &&
      effectiveStatus.baseAheadBehind.ahead > 0;
    if (!hasAheadCommits || !resolvedBaseRef) {
      return { kind: "ok", value: { additions: 0, deletions: 0 } };
    }

    try {
      const rangeDiff = await backend.gitDiff(normalizedCwd, {
        mode: "range",
        baseRef: resolvedBaseRef,
        headRef: "HEAD",
      });
      return {
        kind: "ok",
        value: {
          additions: rangeDiff.totalAdditions,
          deletions: rangeDiff.totalDeletions,
        },
      };
    } catch {
      return { kind: "ok", value: { additions: 0, deletions: 0 } };
    }
  }

  function projectNativeCheckoutSnapshot(input: {
    effectiveStatus: NativeGitStatus;
    worktreeRoot: string;
    ownershipAllowed: boolean;
    storedBaseRef: string | null;
    resolvedBaseRef: string | null;
    needsBaseComparison: boolean;
    diffStat: { additions: number; deletions: number } | null;
  }): NativeCheckoutSnapshotPayload {
    const {
      effectiveStatus,
      worktreeRoot,
      ownershipAllowed,
      storedBaseRef,
      resolvedBaseRef,
      needsBaseComparison,
      diffStat,
    } = input;
    const upstream = resolveUpstreamProjection(effectiveStatus);
    const hasRemote = effectiveStatus.remoteUrl !== null;
    const pushRemote = upstream.pullRemote ?? (hasRemote ? "origin" : null);
    const firstPushRemote = pushRemote === "origin" ? "origin" : null;
    const isPaseoOwnedWorktree = ownershipAllowed && resolvedBaseRef !== null;
    const displayBaseRef = resolvedBaseRef ? branchNameFromRef(resolvedBaseRef) : null;
    const mainRepoRoot = effectiveStatus.mainRepoRoot;
    const reportedMainRepoRoot = resolveReportedMainRepoRoot({
      isPaseoOwnedWorktree,
      mainRepoRoot,
      worktreeRoot,
    });
    const currentBranch = effectiveStatus.currentBranch;
    const headSha = effectiveStatus.headSha;
    const pushTarget =
      pushRemote && currentBranch
        ? {
            kind: upstream.pullRemote ? ("upstream" as const) : ("configured" as const),
            remoteName: pushRemote,
            headRef: currentBranch,
          }
        : null;
    const pullRequestLookupTarget = currentBranch
      ? { headRef: currentBranch, ...(headSha ? { headSha } : {}) }
      : null;

    const facts: CheckoutSnapshotFacts = {
      isGit: true,
      worktreeRoot,
      currentBranch,
      remoteUrl: effectiveStatus.remoteUrl,
      absoluteGitDir: effectiveStatus.gitDir,
      gitCommonDir: effectiveStatus.commonDir,
      paseoWorktree: {
        isPaseoOwnedWorktree: ownershipAllowed,
        worktreeRoot,
      },
      storedBaseRef,
      resolvedBaseRef,
      mainRepoRoot,
      comparisonBaseRef: needsBaseComparison ? resolvedBaseRef : null,
      branchRemoteName: upstream.pullRemote,
      branchMergeRef: currentBranch ? `refs/heads/${currentBranch}` : null,
      upstreamStatus: upstream.upstreamStatus,
      pushTarget,
      pullRequestLookupTarget,
    };

    const git: WorkspaceGitRuntimeSnapshot["git"] = {
      isGit: true,
      repoRoot: worktreeRoot,
      mainRepoRoot: reportedMainRepoRoot,
      currentBranch,
      ...(headSha ? { headSha } : {}),
      remoteUrl: effectiveStatus.remoteUrl,
      isPaseoOwnedWorktree,
      isDirty: effectiveStatus.isDirty,
      baseRef: isPaseoOwnedWorktree ? (displayBaseRef ?? resolvedBaseRef) : displayBaseRef,
      baseRefExact: resolvedBaseRef,
      comparisonBaseRef: needsBaseComparison ? resolvedBaseRef : null,
      aheadBehind: needsBaseComparison ? effectiveStatus.baseAheadBehind : null,
      upstreamRef: upstream.upstreamRef,
      aheadOfOrigin: upstream.aheadOfOrigin,
      behindOfOrigin: upstream.behindOfOrigin,
      upstreamState: upstream.upstreamState,
      hasRemote,
      pullRemote: upstream.pullRemote,
      pushRemote,
      firstPushRemote,
      diffStat,
    };

    return { facts, git };
  }

  async function readCheckoutSnapshot(
    cwd: string,
    readOptions: NativeCheckoutSnapshotReadOptions = {},
  ): Promise<NativeGitAdapterResult<NativeCheckoutSnapshotPayload>> {
    if (!backend) {
      return { kind: "fallback", reason: "unavailable" };
    }
    const normalizedCwd = resolve(cwd);
    if (unsupportedRepos.has(normalizedCwd)) {
      return { kind: "fallback", reason: "unsupported_extension" };
    }

    let status: NativeGitStatusResult;
    try {
      status = await backend.gitStatus(normalizedCwd, { includeUntracked: true });
    } catch (error) {
      return classifyErrorFallback(normalizedCwd, error);
    }

    if (!status.isGit) {
      return { kind: "ok", value: buildNotGitPayload() };
    }

    const worktreeRoot = status.repoRoot || normalizedCwd;
    const ownership = await isPaseoOwnedWorktreeCwd(normalizedCwd, {
      paseoHome: readOptions.paseoHome,
      worktreesRoot: readOptions.worktreesRoot,
      knownGitCommonDir: status.commonDir,
    });
    const metadata = ownership.allowed ? await readPaseoWorktreeMetadata(worktreeRoot) : null;
    const storedBaseRef = storedBaseRefFromMetadata(metadata);
    const resolvedBaseRef = storedBaseRef ?? (await resolveDefaultBaseRefNative(status.commonDir));

    let effectiveStatus: NativeGitStatus = status;
    const needsBaseComparison =
      resolvedBaseRef !== null &&
      status.currentBranch !== null &&
      branchNameFromRef(resolvedBaseRef) !== status.currentBranch;

    if (needsBaseComparison && resolvedBaseRef) {
      try {
        const withBase = await backend.gitStatus(normalizedCwd, {
          baseRef: resolvedBaseRef,
          includeUntracked: true,
        });
        if (withBase.isGit) {
          effectiveStatus = withBase;
        }
      } catch (error) {
        return classifyErrorFallback(normalizedCwd, error);
      }
    }

    let diffStat: { additions: number; deletions: number } | null = null;
    if (readOptions.refreshWorktree !== false) {
      const diffResult = await readSnapshotDiffStat({
        normalizedCwd,
        effectiveStatus,
        needsBaseComparison,
        resolvedBaseRef,
      });
      if (diffResult.kind === "fallback") {
        return diffResult;
      }
      diffStat = diffResult.value;
    }

    return {
      kind: "ok",
      value: projectNativeCheckoutSnapshot({
        effectiveStatus,
        worktreeRoot,
        ownershipAllowed: ownership.allowed,
        storedBaseRef,
        resolvedBaseRef,
        needsBaseComparison,
        diffStat,
      }),
    };
  }

  async function readWorktreeState(
    cwd: string,
  ): Promise<NativeGitAdapterResult<CheckoutWorktreeState>> {
    if (!backend) {
      return { kind: "fallback", reason: "unavailable" };
    }
    const normalizedCwd = resolve(cwd);
    if (unsupportedRepos.has(normalizedCwd)) {
      return { kind: "fallback", reason: "unsupported_extension" };
    }

    try {
      const status = await backend.gitStatus(normalizedCwd, { includeUntracked: true });
      if (!status.isGit) {
        return { kind: "fallback", reason: "native_error" };
      }
      if (!status.isDirty) {
        return { kind: "ok", value: { isDirty: false, diffStat: { additions: 0, deletions: 0 } } };
      }
      const diff = await backend.gitDiff(normalizedCwd, {
        mode: "uncommitted",
        includeUntracked: true,
      });
      return {
        kind: "ok",
        value: {
          isDirty: true,
          diffStat: { additions: diff.totalAdditions, deletions: diff.totalDeletions },
        },
      };
    } catch (error) {
      return classifyErrorFallback(normalizedCwd, error);
    }
  }

  async function readCheckoutDiff(
    cwd: string,
    compare: CheckoutDiffCompare,
  ): Promise<NativeGitAdapterResult<CheckoutDiffResult>> {
    if (!backend) {
      return { kind: "fallback", reason: "unavailable" };
    }
    if (compare.ignoreWhitespace === true || compare.mode === "all") {
      return { kind: "fallback", reason: "unsupported_option" };
    }
    const normalizedCwd = resolve(cwd);
    if (unsupportedRepos.has(normalizedCwd)) {
      return { kind: "fallback", reason: "unsupported_extension" };
    }

    const diffOptions: NativeGitDiffOptions =
      compare.mode === "uncommitted"
        ? { mode: "uncommitted", includeUntracked: true }
        : { mode: "range", baseRef: compare.baseRef, headRef: "HEAD" };

    if (compare.mode === "base" && !compare.baseRef) {
      return { kind: "fallback", reason: "unsupported_option" };
    }

    let nativeDiff: NativeGitDiffResult;
    try {
      nativeDiff = await backend.gitDiff(normalizedCwd, diffOptions);
    } catch (error) {
      return classifyErrorFallback(normalizedCwd, error);
    }

    const formatted = formatUnifiedDiffText(nativeDiff.files);
    if (formatted.tooLarge) {
      return { kind: "ok", value: { diff: "", structured: [], diffTooLarge: true } };
    }

    if (compare.includeStructured) {
      const structured = await convertNativeDiffFilesToStructured(nativeDiff.files, backend);
      return {
        kind: "ok",
        value: {
          diff: formatted.diff,
          structured,
        },
      };
    }

    return { kind: "ok", value: { diff: formatted.diff } };
  }

  async function readCommitLog(
    cwd: string,
    logOptions?: NativeGitLogOptions,
  ): Promise<NativeGitAdapterResult<NativeGitCommit[]>> {
    if (!backend) {
      return { kind: "fallback", reason: "unavailable" };
    }
    const normalizedCwd = resolve(cwd);
    if (unsupportedRepos.has(normalizedCwd)) {
      return { kind: "fallback", reason: "unsupported_extension" };
    }

    try {
      const commits = await backend.gitLog(normalizedCwd, logOptions);
      return { kind: "ok", value: commits };
    } catch (error) {
      return classifyErrorFallback(normalizedCwd, error);
    }
  }

  return {
    readCheckoutSnapshot,
    readWorktreeState,
    readCheckoutDiff,
    readCommitLog,
    isMarkedUnsupported,
    clearUnsupportedMark,
  };
}
