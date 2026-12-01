import { isAbsolute, normalize, resolve, sep } from "node:path";
import {
  isDegradableWatchError,
  isUnsupportedGitExtensionError,
  NativeEngineError,
  parseNativeError,
  type NativeEngineErrorCode,
  type NativeEngineErrorOptions,
} from "./errors.js";
import {
  decodeRoleName,
  decodeSpansForText,
  HIGHLIGHT_ROLE_TABLE,
  HIGHLIGHT_SPAN_STRIDE,
  sliceLineSpans,
  type DecodedHighlightSpan,
  type HighlightRoleName,
} from "./highlight.js";
import {
  getNativeBinaryFilename,
  loadNativeEngineAddon,
  resolveNativeBinaryCandidates,
  tryLoadNativeEngineAddon,
  type LoadNativeAddonOptions,
  type NativeEngineLoadFailure,
  type NativeEngineLoadResult,
  type NativeEngineLoadSuccess,
  type ResolveBinaryCandidatesOptions,
} from "./loader.js";
import type {
  FocusTier,
  FocusTierCounts,
  NativeEngineAddon,
  NativeEngineDiagnostics,
  NativeEngineInfo,
  NativeFileChange,
  NativeFileChangeType,
  NativeGitAheadBehind,
  NativeGitCommit,
  NativeGitCommitFile,
  NativeGitCommitFileStatus,
  NativeGitDiffChangeKind,
  NativeGitDiffFile,
  NativeGitDiffFileStatus,
  NativeGitDiffHunk,
  NativeGitDiffLine,
  NativeGitDiffLineKind,
  NativeGitDiffMode,
  NativeGitDiffOptions,
  NativeGitDiffResult,
  NativeGitFileStatusKind,
  NativeGitLogOptions,
  NativeGitStatus,
  NativeGitStatusEntry,
  NativeGitStatusOptions,
  NativeGitStatusResult,
  NativeHighlightDiffLinesOptions,
  NativeHighlightDiffLinesResult,
  NativeHighlightFileOptions,
  NativeHighlightFileResult,
  NativeNotGitStatus,
  NativeWatchCallback,
  NativeWatchSubscribeOptions,
  NativeWatchSubscription,
  RawNativeEngineHandle,
  RawNativeGitCommit,
  RawNativeGitDiffResult,
  RawNativeGitStatus,
  RawNativeWatchDelivery,
} from "./types.js";

export {
  decodeRoleName,
  decodeSpansForText,
  getNativeBinaryFilename,
  HIGHLIGHT_ROLE_TABLE,
  HIGHLIGHT_SPAN_STRIDE,
  isDegradableWatchError,
  isUnsupportedGitExtensionError,
  loadNativeEngineAddon,
  NativeEngineError,
  parseNativeError,
  resolveNativeBinaryCandidates,
  sliceLineSpans,
  tryLoadNativeEngineAddon,
};

export type {
  DecodedHighlightSpan,
  FocusTier,
  FocusTierCounts,
  HighlightRoleName,
  LoadNativeAddonOptions,
  NativeEngineAddon,
  NativeEngineDiagnostics,
  NativeEngineErrorCode,
  NativeEngineErrorOptions,
  NativeEngineInfo,
  NativeEngineLoadFailure,
  NativeEngineLoadResult,
  NativeEngineLoadSuccess,
  NativeFileChange,
  NativeFileChangeType,
  NativeGitAheadBehind,
  NativeGitCommit,
  NativeGitCommitFile,
  NativeGitCommitFileStatus,
  NativeGitDiffChangeKind,
  NativeGitDiffFile,
  NativeGitDiffFileStatus,
  NativeGitDiffHunk,
  NativeGitDiffLine,
  NativeGitDiffLineKind,
  NativeGitDiffMode,
  NativeGitDiffOptions,
  NativeGitDiffResult,
  NativeGitFileStatusKind,
  NativeGitLogOptions,
  NativeGitStatus,
  NativeGitStatusEntry,
  NativeGitStatusOptions,
  NativeGitStatusResult,
  NativeHighlightDiffLinesOptions,
  NativeHighlightDiffLinesResult,
  NativeHighlightFileOptions,
  NativeHighlightFileResult,
  NativeNotGitStatus,
  NativeWatchCallback,
  NativeWatchSubscribeOptions,
  NativeWatchSubscription,
  ResolveBinaryCandidatesOptions,
};

export interface NativeWorkspaceEngineOptions {
  addon?: NativeEngineAddon;
  defaultCoalesceWindowMs?: number;
}

interface SubscriptionRecord {
  id: number;
  directory: string;
  tier: FocusTier;
  callback: NativeWatchCallback;
  ignoredRoots: string[];
  closed: boolean;
  barrierTail: Promise<void>;
}

function normalizeIgnoreRoots(rootDirectory: string, ignorePaths: string[]): string[] {
  const normalizedRoot = normalize(rootDirectory);
  const results: string[] = [];
  for (const raw of ignorePaths) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const resolvedPath = isAbsolute(trimmed)
      ? normalize(trimmed)
      : resolve(normalizedRoot, trimmed);
    if (!results.includes(resolvedPath)) {
      results.push(resolvedPath);
    }
  }
  return results;
}

function isPathIgnoredByRoots(candidatePath: string, ignoredRoots: string[]): boolean {
  if (ignoredRoots.length === 0) {
    return false;
  }
  const normalizedCandidate = normalize(candidatePath);
  for (const root of ignoredRoots) {
    if (normalizedCandidate === root || normalizedCandidate.startsWith(`${root}${sep}`)) {
      return true;
    }
  }
  return false;
}

function parseDeliveryError(delivery: RawNativeWatchDelivery): NativeEngineError | null {
  if (!delivery.errorCode && !delivery.errorMessage) {
    return null;
  }
  const prefixed = delivery.errorCode
    ? `[${delivery.errorCode}] ${delivery.errorMessage ?? delivery.errorCode}`
    : (delivery.errorMessage ?? "Native watcher error");
  return parseNativeError(new Error(prefixed), "NATIVE_WATCHER_ERROR");
}

function runSerialized<T>(record: SubscriptionRecord, operation: () => Promise<T>): Promise<T> {
  const next = record.barrierTail.then(operation, operation);
  record.barrierTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export class NativeWorkspaceEngine {
  private readonly addon: NativeEngineAddon;
  private readonly handle: RawNativeEngineHandle;
  private readonly defaultCoalesceWindowMs: number;
  private readonly subscriptions = new Map<number, SubscriptionRecord>();
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: NativeWorkspaceEngineOptions = {}) {
    this.addon = options.addon ?? loadNativeEngineAddon();
    this.defaultCoalesceWindowMs = options.defaultCoalesceWindowMs ?? 100;
    this.handle = new this.addon.NativeEngineHandle((delivery) => {
      this.dispatchDelivery(delivery);
    });
  }

  getEngineInfo(): NativeEngineInfo {
    return this.addon.getEngineInfo();
  }

  getDiagnostics(): NativeEngineDiagnostics {
    return this.handle.getDiagnostics();
  }

  async gitStatus(cwd: string, options?: NativeGitStatusOptions): Promise<NativeGitStatusResult> {
    this.ensureOpen();
    let raw: RawNativeGitStatus;
    try {
      raw = await this.addon.gitStatus(normalize(cwd), options);
    } catch (error) {
      throw parseNativeError(error, "NATIVE_GIT_IO_ERROR");
    }
    return normalizeGitStatus(raw);
  }

  async gitLog(cwd: string, options?: NativeGitLogOptions): Promise<NativeGitCommit[]> {
    this.ensureOpen();
    let raw: RawNativeGitCommit[];
    try {
      raw = await this.addon.gitLog(normalize(cwd), options);
    } catch (error) {
      throw parseNativeError(error, "NATIVE_GIT_IO_ERROR");
    }
    return raw.map(normalizeGitCommit);
  }

  async gitDiff(cwd: string, options?: NativeGitDiffOptions): Promise<NativeGitDiffResult> {
    this.ensureOpen();
    let raw: RawNativeGitDiffResult;
    try {
      raw = await this.addon.gitDiff(normalize(cwd), options);
    } catch (error) {
      throw parseNativeError(error, "NATIVE_GIT_IO_ERROR");
    }
    return normalizeGitDiff(raw);
  }

  async highlightFile(options: NativeHighlightFileOptions): Promise<NativeHighlightFileResult> {
    this.ensureOpen();
    try {
      const raw = await this.addon.highlightFile(options);
      return {
        language: raw.language ?? null,
        spans: raw.spans,
      };
    } catch (error) {
      throw parseNativeError(error, "NATIVE_HIGHLIGHT_ERROR");
    }
  }

  async highlightDiffLines(
    options: NativeHighlightDiffLinesOptions,
  ): Promise<NativeHighlightDiffLinesResult> {
    this.ensureOpen();
    try {
      const raw = await this.addon.highlightDiffLines(options);
      return {
        language: raw.language ?? null,
        spans: raw.spans,
        lineSpanOffsets: raw.lineSpanOffsets,
      };
    } catch (error) {
      throw parseNativeError(error, "NATIVE_HIGHLIGHT_ERROR");
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new NativeEngineError("NATIVE_ENGINE_CLOSED", "NativeWorkspaceEngine is closed");
    }
  }

  async subscribe(
    options: NativeWatchSubscribeOptions,
    callback: NativeWatchCallback,
  ): Promise<NativeWatchSubscription> {
    if (this.closed) {
      throw new NativeEngineError("NATIVE_ENGINE_CLOSED", "NativeWorkspaceEngine is closed");
    }

    const tier: FocusTier = options.tier ?? "cold";
    const ignorePaths = options.ignore ?? [];
    const normalizedDirectory = normalize(options.directory);
    const ignoredRoots = normalizeIgnoreRoots(normalizedDirectory, ignorePaths);

    let result;
    try {
      result = await this.handle.subscribe({
        directory: normalizedDirectory,
        tier,
        ignore: ignorePaths,
        respectGitignore: options.respectGitignore ?? true,
        pruneDefaultArtifacts: options.pruneDefaultArtifacts ?? true,
        coalesceWindowMs: options.coalesceWindowMs ?? this.defaultCoalesceWindowMs,
      });
    } catch (error) {
      throw parseNativeError(error, "NATIVE_WATCHER_ERROR");
    }

    if (this.closed) {
      await this.handle.unsubscribe(result.subscriptionId);
      throw new NativeEngineError("NATIVE_ENGINE_CLOSED", "NativeWorkspaceEngine is closed");
    }

    const record: SubscriptionRecord = {
      id: result.subscriptionId,
      directory: normalizedDirectory,
      tier,
      callback,
      ignoredRoots,
      closed: false,
      barrierTail: Promise.resolve(),
    };
    this.subscriptions.set(record.id, record);

    return {
      id: record.id,
      directory: record.directory,
      getTier: () => record.tier,
      setFocusTier: (nextTier) => this.setFocusTier(record.id, nextTier),
      updateIgnore: (paths) => this.updateIgnore(record.id, paths),
      unsubscribe: () => this.unsubscribe(record.id),
    };
  }

  async setFocusTier(subscriptionId: number, tier: FocusTier): Promise<void> {
    const record = this.subscriptions.get(subscriptionId);
    if (!record || record.closed) {
      return;
    }
    await runSerialized(record, async () => {
      if (record.closed || this.closed) {
        return;
      }
      if (tier === "cold") {
        // Flip local tier immediately so in-flight TSFN callbacks do not deliver after demotion.
        record.tier = "cold";
      }
      try {
        await this.handle.setFocusTier(subscriptionId, tier);
        record.tier = tier;
      } catch (error) {
        throw parseNativeError(error, "NATIVE_WATCHER_ERROR");
      }
    });
  }

  async updateIgnore(subscriptionId: number, paths: string[]): Promise<void> {
    const record = this.subscriptions.get(subscriptionId);
    if (!record || record.closed) {
      return;
    }
    await runSerialized(record, async () => {
      if (record.closed || this.closed) {
        return;
      }
      const nextIgnoredRoots = normalizeIgnoreRoots(record.directory, paths);
      try {
        await this.handle.updateIgnore(subscriptionId, paths);
      } catch (error) {
        throw parseNativeError(error, "NATIVE_WATCHER_ERROR");
      }
      // Update JS-side barrier filter immediately upon Rust barrier completion so
      // any already-enqueued TSFN batch from before the barrier cannot leak ignored paths.
      record.ignoredRoots = nextIgnoredRoots;
    });
  }

  async unsubscribe(subscriptionId: number): Promise<void> {
    const record = this.subscriptions.get(subscriptionId);
    if (!record) {
      return;
    }
    // Mark closed synchronously so no queued TSFN batch fires after unsubscribe begins.
    record.closed = true;
    await runSerialized(record, async () => {
      this.subscriptions.delete(subscriptionId);
      try {
        await this.handle.unsubscribe(subscriptionId);
      } catch (error) {
        throw parseNativeError(error, "NATIVE_WATCHER_ERROR");
      }
    });
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    for (const record of this.subscriptions.values()) {
      record.closed = true;
    }
    this.subscriptions.clear();
    this.closePromise = this.handle.close().catch((error) => {
      throw parseNativeError(error, "NATIVE_WATCHER_ERROR");
    });
    return this.closePromise;
  }

  private dispatchDelivery(delivery: RawNativeWatchDelivery): void {
    if (this.closed) {
      return;
    }
    const record = this.subscriptions.get(delivery.subscriptionId);
    if (!record || record.closed || record.tier === "cold") {
      return;
    }

    const error = parseDeliveryError(delivery);
    if (error) {
      record.callback(error, []);
      return;
    }

    const filtered: NativeFileChange[] = [];
    for (const event of delivery.events) {
      if (!isPathIgnoredByRoots(event.path, record.ignoredRoots)) {
        filtered.push(event);
      }
    }
    if (filtered.length === 0) {
      return;
    }
    record.callback(null, filtered);
  }
}

function normalizeGitStatus(raw: RawNativeGitStatus): NativeGitStatusResult {
  if (!raw.isGit) {
    return { isGit: false };
  }
  return {
    isGit: true,
    repoRoot: raw.repoRoot ?? "",
    gitDir: raw.gitDir ?? "",
    commonDir: raw.commonDir ?? "",
    mainRepoRoot: raw.mainRepoRoot ?? null,
    headSha: raw.headSha ?? null,
    currentBranch: raw.currentBranch ?? null,
    isDetached: raw.isDetached,
    upstreamRef: raw.upstreamRef ?? null,
    aheadBehind: raw.aheadBehind ?? null,
    baseRef: raw.baseRef ?? null,
    baseAheadBehind: raw.baseAheadBehind ?? null,
    remoteUrl: raw.remoteUrl ?? null,
    isDirty: raw.isDirty,
    hasUnpushedCommits: raw.hasUnpushedCommits,
    entries: raw.entries.map((entry) => ({
      path: entry.path,
      oldPath: entry.oldPath ?? null,
      indexStatus: entry.indexStatus ?? null,
      worktreeStatus: entry.worktreeStatus ?? null,
    })),
  };
}

function normalizeGitCommit(raw: RawNativeGitCommit): NativeGitCommit {
  return {
    sha: raw.sha,
    shortSha: raw.shortSha,
    subject: raw.subject,
    body: raw.body,
    authorName: raw.authorName,
    authorEmail: raw.authorEmail,
    authorTimestamp: raw.authorTimestamp,
    authorDate: raw.authorDate,
    parentShas: raw.parentShas,
    files: raw.files.map((file) => ({
      path: file.path,
      oldPath: file.oldPath ?? null,
      status: file.status,
    })),
  };
}

function normalizeGitDiff(raw: RawNativeGitDiffResult): NativeGitDiffResult {
  return {
    files: raw.files.map((file) => ({
      path: file.path,
      oldPath: file.oldPath ?? null,
      status: file.status,
      change: file.change,
      isNew: file.isNew,
      isDeleted: file.isDeleted,
      additions: file.additions,
      deletions: file.deletions,
      hunks: file.hunks.map((hunk) => ({
        oldStart: hunk.oldStart,
        oldCount: hunk.oldCount,
        newStart: hunk.newStart,
        newCount: hunk.newCount,
        header: hunk.header,
        lines: hunk.lines.map((line) => ({
          type: line.type,
          oldLineNumber: line.oldLineNumber ?? null,
          newLineNumber: line.newLineNumber ?? null,
          content: line.content,
        })),
      })),
    })),
    totalAdditions: raw.totalAdditions,
    totalDeletions: raw.totalDeletions,
  };
}
