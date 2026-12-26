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
import { branchNameFromRef, readPaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import type { DiffHunk, DiffLine, ParsedDiffFile } from "./utils/diff-highlighter.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

const UNSUPPORTED_REPO_CACHE_MAX = 512;
const MAX_HIGHLIGHT_LINE_CHARS = 10_000;
const DIFF_LINE_PREFIX: Record<"add" | "remove" | "context", string> = {
  add: "+",
  remove: "-",
  context: " ",
};
const DEFAULT_BASE_PACKED_REFS = [
  "refs/remotes/origin/main",
  "refs/remotes/origin/master",
  "refs/heads/main",
  "refs/heads/master",
] as const;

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
  readCheckoutShortstat(
    cwd: string,
    status: Pick<WorkspaceGitRuntimeSnapshot["git"], "isDirty" | "comparisonBaseRef" | "aheadBehind">,
  ): Promise<NativeGitAdapterResult<{ additions: number; deletions: number }>>;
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

async function resolveDefaultBaseRefNative(commonDir: string): Promise<string | null> {
  try {
    const originHead = (
      await readFile(join(commonDir, "refs", "remotes", "origin", "HEAD"), "utf8")
    ).trim();
    if (originHead.startsWith("ref:")) {
      const refTarget = originHead.slice(4).trim();
      if (refTarget.length > 0) return refTarget;
    }
  } catch {
    // Fall through to local default branch checks.
  }

  for (const candidate of ["refs/heads/main", "refs/heads/master"]) {
    try {
      await access(join(commonDir, candidate));
      return candidate;
    } catch {
      // Try next candidate.
    }
  }

  const packed = new Set<string>();
  try {
    const content = await readFile(join(commonDir, "packed-refs"), "utf8");
    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const spaceIndex = line.indexOf(" ");
      if (spaceIndex > 0) packed.add(line.slice(spaceIndex + 1).trim());
    }
  } catch {
    // Missing packed-refs is normal on freshly created repositories.
  }
  return DEFAULT_BASE_PACKED_REFS.find((ref) => packed.has(ref)) ?? null;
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
  const tracked = status.aheadBehind !== null;
  return {
    upstreamStatus: tracked
      ? { state: "tracked", ref: fullRef, aheadBehind: status.aheadBehind! }
      : { state: "gone", ref: fullRef },
    upstreamRef: status.upstreamRef,
    aheadOfOrigin: tracked ? status.aheadBehind!.ahead : null,
    behindOfOrigin: tracked ? status.aheadBehind!.behind : null,
    upstreamState: tracked ? "tracked" : "gone",
    pullRemote,
  };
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
    if (file.isNew) lines.push("new file mode 100644");
    else if (file.isDeleted) lines.push("deleted file mode 100644");

    if (file.status === "binary") {
      lines.push(`Binary files a/${oldPath} and b/${file.path} differ`);
    } else if (file.status === "too_large") {
      lines.push(`--- a/${oldPath}`, `+++ b/${file.path}`);
    } else {
      lines.push(file.isNew ? "--- /dev/null" : `--- a/${oldPath}`);
      lines.push(file.isDeleted ? "+++ /dev/null" : `+++ b/${file.path}`);
      for (const hunk of file.hunks) {
        lines.push(hunk.header);
        for (const line of hunk.lines) lines.push(`${DIFF_LINE_PREFIX[line.type]}${line.content}`);
      }
    }
    const chunk = `${lines.join("\n")}\n`;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (totalBytes + chunkBytes > TOTAL_DIFF_MAX_BYTES) return { diff: "", tooLarge: true };
    diffText += chunk;
    totalBytes += chunkBytes;
  }
  return { diff: diffText, tooLarge: false };
}

function buildLineTokensFromNativeSpans(lineText: string, lineSpans: Uint32Array): HighlightToken[] {
  if (lineSpans.length === 0 || lineText.length === 0) {
    return lineText.length === 0 ? [] : [{ text: lineText, style: null }];
  }
  const tokens: HighlightToken[] = [];
  let cursor = 0;
  for (const span of decodeSpansForText(lineText, lineSpans)) {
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
  if (cursor < lineText.length) tokens.push({ text: lineText.slice(cursor), style: null });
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
    const lineContents = file.hunks.flatMap((hunk) =>
      hunk.lines.map((line) => (line.content.length <= MAX_HIGHLIGHT_LINE_CHARS ? line.content : "")),
    );
    let highlightResult: NativeHighlightDiffLinesResult | null = null;
    if (lineContents.length > 0) {
      try {
        highlightResult = await backend.highlightDiffLines({ filePath: file.path, lines: lineContents });
      } catch {
        highlightResult = null;
      }
    }
    let flatIndex = 0;
    const hunks: DiffHunk[] = file.hunks.map((hunk) => ({
      oldStart: hunk.oldStart,
      oldCount: hunk.oldCount,
      newStart: hunk.newStart,
      newCount: hunk.newCount,
      lines: hunk.lines.map((line): DiffLine => {
        const lineSpans =
          highlightResult && line.content.length <= MAX_HIGHLIGHT_LINE_CHARS
            ? sliceLineSpans(highlightResult, flatIndex)
            : new Uint32Array(0);
        flatIndex += 1;
        return {
          type: line.type,
          content: line.content,
          ...(lineSpans.length > 0 ? { tokens: buildLineTokensFromNativeSpans(line.content, lineSpans) } : {}),
        };
      }),
    }));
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

function projectNativeCheckoutSnapshot(input: {
  effectiveStatus: NativeGitStatus;
  worktreeRoot: string;
  ownershipAllowed: boolean;
  storedBaseRef: string | null;
  resolvedBaseRef: string | null;
  needsBaseComparison: boolean;
  diffStat: { additions: number; deletions: number } | null;
}): NativeCheckoutSnapshotPayload {
  const { effectiveStatus, worktreeRoot, ownershipAllowed, storedBaseRef, resolvedBaseRef, needsBaseComparison, diffStat } = input;
  const upstream = resolveUpstreamProjection(effectiveStatus);
  const hasRemote = effectiveStatus.remoteUrl !== null;
  const pushRemote = upstream.pullRemote ?? (hasRemote ? "origin" : null);
  const firstPushRemote = pushRemote === "origin" ? "origin" : null;
  const isPaseoOwnedWorktree = ownershipAllowed && resolvedBaseRef !== null;
  const displayBaseRef = resolvedBaseRef ? branchNameFromRef(resolvedBaseRef) : null;
  const mainRepoRoot = effectiveStatus.mainRepoRoot;
  const reportedMainRepoRoot = isPaseoOwnedWorktree
    ? (mainRepoRoot ?? worktreeRoot)
    : mainRepoRoot && resolve(mainRepoRoot) !== resolve(worktreeRoot)
      ? mainRepoRoot
      : null;
  const { currentBranch, headSha, remoteUrl } = effectiveStatus;
  const comparisonBaseRef = needsBaseComparison ? resolvedBaseRef : null;

  return {
    facts: {
      isGit: true,
      worktreeRoot,
      currentBranch,
      remoteUrl,
      absoluteGitDir: effectiveStatus.gitDir,
      gitCommonDir: effectiveStatus.commonDir,
      paseoWorktree: { isPaseoOwnedWorktree: ownershipAllowed, worktreeRoot },
      storedBaseRef,
      resolvedBaseRef,
      mainRepoRoot,
      comparisonBaseRef,
      branchRemoteName: upstream.pullRemote,
      branchMergeRef: currentBranch ? `refs/heads/${currentBranch}` : null,
      upstreamStatus: upstream.upstreamStatus,
      pushTarget:
        pushRemote && currentBranch
          ? { kind: upstream.pullRemote ? "upstream" : "configured", remoteName: pushRemote, headRef: currentBranch }
          : null,
      pullRequestLookupTarget: currentBranch ? { headRef: currentBranch, ...(headSha ? { headSha } : {}) } : null,
    },
    git: {
      isGit: true,
      repoRoot: worktreeRoot,
      mainRepoRoot: reportedMainRepoRoot,
      currentBranch,
      ...(headSha ? { headSha } : {}),
      remoteUrl,
      isPaseoOwnedWorktree,
      isDirty: effectiveStatus.isDirty,
      baseRef: isPaseoOwnedWorktree ? (displayBaseRef ?? resolvedBaseRef) : displayBaseRef,
      baseRefExact: resolvedBaseRef,
      comparisonBaseRef,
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
    },
  };
}

export function createNativeGitAdapter(options: CreateNativeGitAdapterOptions): NativeGitAdapter {
  const { backend, logger } = options;
  const unsupportedRepos = new LRUCache<string, true>({ max: UNSUPPORTED_REPO_CACHE_MAX });

  async function withBackend<T>(
    cwd: string,
    run: (activeBackend: NativeGitBackend, normalizedCwd: string) => Promise<NativeGitAdapterResult<T>>,
  ): Promise<NativeGitAdapterResult<T>> {
    if (!backend) return { kind: "fallback", reason: "unavailable" };
    const normalizedCwd = resolve(cwd);
    if (unsupportedRepos.has(normalizedCwd)) return { kind: "fallback", reason: "unsupported_extension" };
    try {
      return await run(backend, normalizedCwd);
    } catch (error) {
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
  }

  async function readShortstatWithBackend(
    activeBackend: NativeGitBackend,
    normalizedCwd: string,
    isDirty: boolean | null,
    comparisonBaseRef: string | null | undefined,
    aheadBehind: { ahead: number; behind: number } | null | undefined,
  ): Promise<NativeGitAdapterResult<{ additions: number; deletions: number }>> {
    if (isDirty) {
      const diff = await activeBackend.gitDiff(normalizedCwd, { mode: "uncommitted", includeUntracked: true });
      return { kind: "ok", value: { additions: diff.totalAdditions, deletions: diff.totalDeletions } };
    }
    if (!comparisonBaseRef || !aheadBehind || aheadBehind.ahead <= 0) {
      return { kind: "ok", value: { additions: 0, deletions: 0 } };
    }
    try {
      const range = await activeBackend.gitDiff(normalizedCwd, {
        mode: "range",
        baseRef: comparisonBaseRef,
        headRef: "HEAD",
      });
      return { kind: "ok", value: { additions: range.totalAdditions, deletions: range.totalDeletions } };
    } catch {
      return { kind: "ok", value: { additions: 0, deletions: 0 } };
    }
  }

  return {
    isMarkedUnsupported: (cwd) => unsupportedRepos.has(resolve(cwd)),
    clearUnsupportedMark: (cwd) => {
      unsupportedRepos.delete(resolve(cwd));
    },

    readCheckoutSnapshot(cwd, readOptions = {}) {
      return withBackend(cwd, async (activeBackend, normalizedCwd) => {
        const status = await activeBackend.gitStatus(normalizedCwd, { includeUntracked: true });
        if (!status.isGit) return { kind: "ok", value: buildNotGitPayload() };

        const worktreeRoot = status.repoRoot || normalizedCwd;
        const ownership = await isPaseoOwnedWorktreeCwd(normalizedCwd, {
          paseoHome: readOptions.paseoHome,
          worktreesRoot: readOptions.worktreesRoot,
          knownGitCommonDir: status.commonDir,
        });
        const metadata = ownership.allowed ? await readPaseoWorktreeMetadata(worktreeRoot) : null;
        const storedBaseRef = metadata?.baseRef ?? metadata?.baseRefName ?? null;
        const resolvedBaseRef = storedBaseRef ?? (await resolveDefaultBaseRefNative(status.commonDir));

        let effectiveStatus: NativeGitStatus = status;
        const needsBaseComparison =
          resolvedBaseRef !== null &&
          status.currentBranch !== null &&
          branchNameFromRef(resolvedBaseRef) !== status.currentBranch;
        if (needsBaseComparison && resolvedBaseRef) {
          const withBase = await activeBackend.gitStatus(normalizedCwd, {
            baseRef: resolvedBaseRef,
            includeUntracked: true,
          });
          if (withBase.isGit) effectiveStatus = withBase;
        }

        let diffStat: { additions: number; deletions: number } | null = null;
        if (readOptions.refreshWorktree !== false) {
          const diffResult = await readShortstatWithBackend(
            activeBackend,
            normalizedCwd,
            effectiveStatus.isDirty,
            needsBaseComparison ? resolvedBaseRef : null,
            needsBaseComparison ? effectiveStatus.baseAheadBehind : null,
          );
          if (diffResult.kind === "fallback") return diffResult;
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
      });
    },

    readCheckoutShortstat(cwd, status) {
      return withBackend(cwd, (activeBackend, normalizedCwd) =>
        readShortstatWithBackend(
          activeBackend,
          normalizedCwd,
          status.isDirty,
          status.comparisonBaseRef,
          status.aheadBehind,
        ),
      );
    },

    readWorktreeState(cwd) {
      return withBackend<CheckoutWorktreeState>(cwd, async (activeBackend, normalizedCwd) => {
        const status = await activeBackend.gitStatus(normalizedCwd, { includeUntracked: true });
        if (!status.isGit) return { kind: "fallback", reason: "native_error" };
        if (!status.isDirty) {
          return { kind: "ok", value: { isDirty: false, diffStat: { additions: 0, deletions: 0 } } };
        }
        const diff = await activeBackend.gitDiff(normalizedCwd, { mode: "uncommitted", includeUntracked: true });
        return {
          kind: "ok",
          value: { isDirty: true, diffStat: { additions: diff.totalAdditions, deletions: diff.totalDeletions } },
        };
      });
    },

    readCheckoutDiff(cwd, compare) {
      if (compare.ignoreWhitespace === true || compare.mode === "all" || (compare.mode === "base" && !compare.baseRef)) {
        return Promise.resolve({ kind: "fallback", reason: "unsupported_option" });
      }
      const diffOptions: NativeGitDiffOptions =
        compare.mode === "uncommitted"
          ? { mode: "uncommitted", includeUntracked: true }
          : { mode: "range", baseRef: compare.baseRef, headRef: "HEAD" };

      return withBackend<CheckoutDiffResult>(cwd, async (activeBackend, normalizedCwd) => {
        const nativeDiff = await activeBackend.gitDiff(normalizedCwd, diffOptions);
        const formatted = formatUnifiedDiffText(nativeDiff.files);
        if (formatted.tooLarge) return { kind: "ok", value: { diff: "", structured: [], diffTooLarge: true } };
        if (compare.includeStructured) {
          return {
            kind: "ok",
            value: { diff: formatted.diff, structured: await convertNativeDiffFilesToStructured(nativeDiff.files, activeBackend) },
          };
        }
        return { kind: "ok", value: { diff: formatted.diff } };
      });
    },

    readCommitLog(cwd, logOptions) {
      return withBackend(cwd, async (activeBackend, normalizedCwd) => ({
        kind: "ok",
        value: await activeBackend.gitLog(normalizedCwd, logOptions),
      }));
    },
  };
}
