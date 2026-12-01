import type { NativeEngineError } from "./errors.js";

export type FocusTier = "focused" | "warm" | "cold";

export type NativeFileChangeType = "create" | "update" | "delete";

export interface NativeFileChange {
  path: string;
  type: NativeFileChangeType;
}

export interface NativeEngineInfo {
  name: string;
  napiVersion: number;
  platform: string;
  arch: string;
}

export interface FocusTierCounts {
  focused: number;
  warm: number;
  cold: number;
}

export interface NativeEngineDiagnostics {
  activeSubscriptionCount: number;
  nativeHandleCount: number;
  nativeTrackedFileCount: number;
  pendingEventCount: number;
  nativeEventCount: number;
  coalescedEventCount: number;
  deliveredEventCount: number;
  deliveredBatchCount: number;
  ignoredEventCount: number;
  observerFailureCount: number;
  focusTierCounts: FocusTierCounts;
}

export interface NativeWatchSubscribeOptions {
  directory: string;
  tier?: FocusTier;
  ignore?: string[];
  respectGitignore?: boolean;
  pruneDefaultArtifacts?: boolean;
  coalesceWindowMs?: number;
}

export type NativeWatchCallback = (
  error: NativeEngineError | null,
  events: NativeFileChange[],
) => void;

export interface NativeWatchSubscription {
  readonly id: number;
  readonly directory: string;
  getTier(): FocusTier;
  setFocusTier(tier: FocusTier): Promise<void>;
  updateIgnore(paths: string[]): Promise<void>;
  unsubscribe(): Promise<void>;
}

export interface NativeGitAheadBehind {
  ahead: number;
  behind: number;
}

export type NativeGitFileStatusKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechange"
  | "untracked"
  | "conflicted";

export interface NativeGitStatusEntry {
  path: string;
  oldPath: string | null;
  indexStatus: NativeGitFileStatusKind | null;
  worktreeStatus: NativeGitFileStatusKind | null;
}

export interface NativeGitStatusOptions {
  baseRef?: string;
  includeUntracked?: boolean;
  maxEntries?: number;
}

export interface NativeGitStatus {
  isGit: true;
  repoRoot: string;
  gitDir: string;
  commonDir: string;
  mainRepoRoot: string | null;
  headSha: string | null;
  currentBranch: string | null;
  isDetached: boolean;
  upstreamRef: string | null;
  aheadBehind: NativeGitAheadBehind | null;
  baseRef: string | null;
  baseAheadBehind: NativeGitAheadBehind | null;
  remoteUrl: string | null;
  isDirty: boolean;
  hasUnpushedCommits: boolean;
  entries: NativeGitStatusEntry[];
}

export interface NativeNotGitStatus {
  isGit: false;
}

export type NativeGitStatusResult = NativeNotGitStatus | NativeGitStatus;

export interface NativeGitLogOptions {
  revision?: string;
  excludeRevision?: string;
  maxCount?: number;
  includeFiles?: boolean;
}

export type NativeGitCommitFileStatus = "added" | "modified" | "deleted" | "renamed" | "typechange";

export interface NativeGitCommitFile {
  path: string;
  oldPath: string | null;
  status: NativeGitCommitFileStatus;
}

export interface NativeGitCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authorTimestamp: number;
  authorDate: string;
  parentShas: string[];
  files: NativeGitCommitFile[];
}

export type NativeGitDiffMode = "uncommitted" | "staged" | "unstaged" | "range";

export interface NativeGitDiffOptions {
  mode?: NativeGitDiffMode;
  baseRef?: string;
  headRef?: string;
  paths?: string[];
  contextLines?: number;
  maxFileBytes?: number;
  includeUntracked?: boolean;
}

export type NativeGitDiffLineKind = "context" | "add" | "remove";

export interface NativeGitDiffLine {
  type: NativeGitDiffLineKind;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
}

export interface NativeGitDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: NativeGitDiffLine[];
}

export type NativeGitDiffFileStatus = "ok" | "binary" | "too_large";
export type NativeGitDiffChangeKind = "added" | "modified" | "deleted" | "renamed" | "typechange";

export interface NativeGitDiffFile {
  path: string;
  oldPath: string | null;
  status: NativeGitDiffFileStatus;
  change: NativeGitDiffChangeKind;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  hunks: NativeGitDiffHunk[];
}

export interface NativeGitDiffResult {
  files: NativeGitDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface NativeHighlightFileOptions {
  content: string;
  filePath: string;
  language?: string;
}

export interface NativeHighlightFileResult {
  language: string | null;
  spans: Uint32Array;
}

export interface NativeHighlightDiffLinesOptions {
  filePath: string;
  language?: string;
  lines: string[];
  fullContent?: string;
  lineNumbers?: number[];
}

export interface NativeHighlightDiffLinesResult {
  language: string | null;
  spans: Uint32Array;
  lineSpanOffsets: Uint32Array;
}

export interface RawNativeHighlightFileResult {
  language?: string | null;
  spans: Uint32Array;
}

export interface RawNativeHighlightDiffLinesResult {
  language?: string | null;
  spans: Uint32Array;
  lineSpanOffsets: Uint32Array;
}

export interface RawNativeWatchDelivery {
  subscriptionId: number;
  generation: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  events: NativeFileChange[];
}

export interface RawNativeSubscribeOptions {
  directory: string;
  tier?: FocusTier;
  ignore?: string[];
  respectGitignore?: boolean;
  pruneDefaultArtifacts?: boolean;
  coalesceWindowMs?: number;
}

export interface RawNativeSubscribeResult {
  subscriptionId: number;
  generation: number;
}

export interface RawNativeGitStatusEntry {
  path: string;
  oldPath?: string | null;
  indexStatus?: NativeGitFileStatusKind | null;
  worktreeStatus?: NativeGitFileStatusKind | null;
}

export interface RawNativeGitStatus {
  isGit: boolean;
  repoRoot?: string | null;
  gitDir?: string | null;
  commonDir?: string | null;
  mainRepoRoot?: string | null;
  headSha?: string | null;
  currentBranch?: string | null;
  isDetached: boolean;
  upstreamRef?: string | null;
  aheadBehind?: NativeGitAheadBehind | null;
  baseRef?: string | null;
  baseAheadBehind?: NativeGitAheadBehind | null;
  remoteUrl?: string | null;
  isDirty: boolean;
  hasUnpushedCommits: boolean;
  entries: RawNativeGitStatusEntry[];
}

export interface RawNativeGitCommitFile {
  path: string;
  oldPath?: string | null;
  status: NativeGitCommitFileStatus;
}

export interface RawNativeGitCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authorTimestamp: number;
  authorDate: string;
  parentShas: string[];
  files: RawNativeGitCommitFile[];
}

export interface RawNativeGitDiffLine {
  type: NativeGitDiffLineKind;
  oldLineNumber?: number | null;
  newLineNumber?: number | null;
  content: string;
}

export interface RawNativeGitDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: RawNativeGitDiffLine[];
}

export interface RawNativeGitDiffFile {
  path: string;
  oldPath?: string | null;
  status: NativeGitDiffFileStatus;
  change: NativeGitDiffChangeKind;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  hunks: RawNativeGitDiffHunk[];
}

export interface RawNativeGitDiffResult {
  files: RawNativeGitDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface RawNativeEngineHandle {
  subscribe(options: RawNativeSubscribeOptions): Promise<RawNativeSubscribeResult>;
  setFocusTier(subscriptionId: number, tier: FocusTier): Promise<number>;
  updateIgnore(subscriptionId: number, ignorePaths: string[]): Promise<number>;
  unsubscribe(subscriptionId: number): Promise<void>;
  getDiagnostics(): NativeEngineDiagnostics;
  close(): Promise<void>;
}

export type RawNativeEngineHandleConstructor = new (
  callback: (delivery: RawNativeWatchDelivery) => void,
) => RawNativeEngineHandle;

export interface NativeEngineAddon {
  getEngineInfo(): NativeEngineInfo;
  NativeEngineHandle: RawNativeEngineHandleConstructor;
  gitStatus(cwd: string, options?: NativeGitStatusOptions): Promise<RawNativeGitStatus>;
  gitLog(cwd: string, options?: NativeGitLogOptions): Promise<RawNativeGitCommit[]>;
  gitDiff(cwd: string, options?: NativeGitDiffOptions): Promise<RawNativeGitDiffResult>;
  highlightFile(options: NativeHighlightFileOptions): Promise<RawNativeHighlightFileResult>;
  highlightDiffLines(
    options: NativeHighlightDiffLinesOptions,
  ): Promise<RawNativeHighlightDiffLinesResult>;
}
