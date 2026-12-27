import path from "node:path";
import type { AgentMetric, AgentTimelineItem } from "../agent/agent-sdk-types.js";

const MAX_COMMAND_CHARS = 72;
const MAX_DETAIL_CHARS = 72;
const MAX_ERROR_CHARS = 80;
const MAX_LABEL_CHARS = 80;
const MAX_RECENT_TOOL_LINES = 5;
const MAX_SUMMARY_TEXT_CHARS = 600;

export const LIVE_STATUS_BANNER_TOOLS: ReadonlySet<string> = new Set([
  "codex_retry",
  "antigravity_quota_wait",
]);

export interface MobileTimelineEntryShape<TRange = { startSeq: number; endSeq: number }> {
  item: AgentTimelineItem;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges: TRange[];
  turnId?: string;
  turnMetrics?: AgentMetric[];
}

export interface MobileToolStepRecord {
  key: string;
  headline: string;
  status: "running" | "completed" | "failed" | "canceled";
  line: string;
}

export interface MobileTailGroupState {
  groupId: string;
  turnId?: string;
  startedAtMs: number;
  hasThinking: boolean;
  steps: MobileToolStepRecord[];
  lastSignature: string;
}

export interface CompactedMobileTimelineResult<T> {
  entries: T[];
  tailGroup: MobileTailGroupState | null;
}

export interface CompactMobileTimelineOptions {
  agentIsRunning?: boolean;
}

export interface MobileSettledItem {
  item: Extract<AgentTimelineItem, { type: "tool_call" }>;
  turnId?: string;
}

export interface MobileLiveStreamCompactorOptions {
  now?: () => number;
}

export type MobileLiveTransformResult =
  | { action: "drop" }
  | {
      action: "emit";
      item: AgentTimelineItem;
      turnId?: string;
      settledBefore?: MobileSettledItem;
    };

function truncate(value: string, maxChars: number): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function shortFileName(filePath: string | undefined): string {
  const trimmed = filePath?.trim();
  if (!trimmed) return "file";
  const base = path.basename(trimmed);
  return base || trimmed;
}

function formatErrorBrief(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return truncate(error, MAX_ERROR_CHARS);
  if (typeof error === "object") {
    if ("message" in error && typeof (error as { message?: unknown }).message === "string") {
      return truncate((error as { message: string }).message, MAX_ERROR_CHARS);
    }
    if ("error" in error && typeof (error as { error?: unknown }).error === "string") {
      return truncate((error as { error: string }).error, MAX_ERROR_CHARS);
    }
  }
  return "";
}

function statusSuffix(status: MobileToolStepRecord["status"], error?: unknown): string {
  if (status === "running") return " (running)";
  if (status === "canceled") return " (canceled)";
  if (status === "failed") {
    const brief = formatErrorBrief(error);
    return brief ? ` (failed: ${brief})` : " (failed)";
  }
  return "";
}

function parseTimestampMs(timestamp: string | undefined): number | null {
  if (!timestamp) return null;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatElapsed(startedAtMs: number, endedAtMs: number): string {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) return "";
  const elapsedMs = Math.max(0, endedAtMs - startedAtMs);
  if (elapsedMs < 1000) return "";
  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function normalizeTurnId(turnId: string | undefined): string | undefined {
  return turnId ? turnId : undefined;
}

/**
 * Returns true for process items (reasoning and regular tool_calls) that should be
 * compacted into a lightweight mobile_steps progress-bar card.
 * Assistant messages (including blank/whitespace ones) and active live status banners
 * are never compacted.
 */
export function isMobileCompactableItem(item: AgentTimelineItem): boolean {
  if (item.type === "reasoning") return true;
  if (item.type === "assistant_message") return false;
  if (item.type !== "tool_call") return false;
  if (item.status === "running" && LIVE_STATUS_BANNER_TOOLS.has(item.name)) {
    return false;
  }
  return true;
}

function formatShellHeadline(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
  command: string,
  exitCode: number | null | undefined,
): string {
  const cmd = truncate(command.trim() || item.name, MAX_COMMAND_CHARS);
  const exitSuffix =
    typeof exitCode === "number" && item.status !== "running" ? ` (exit ${exitCode})` : "";
  return `$ ${cmd}${exitSuffix}`;
}

function formatPlainTextHeadline(
  label: string | undefined,
  text: string | undefined,
  fallbackName: string,
): string {
  const parts: string[] = [];
  const trimmedLabel = label?.trim();
  if (trimmedLabel) parts.push(trimmedLabel);
  if (text?.trim()) parts.push(truncate(text, MAX_DETAIL_CHARS));
  return truncate(parts.join(" · ") || fallbackName, MAX_DETAIL_CHARS);
}

function formatDefaultToolHeadline(name: string): string {
  const isMcp = name.startsWith("mcp__") || name.startsWith("mcp_");
  const raw = isMcp ? name.replace(/^mcp_+/, "").replace(/__+/g, " / ") : name;
  return truncate(raw, MAX_DETAIL_CHARS);
}

function summarizeToolHeadline(item: Extract<AgentTimelineItem, { type: "tool_call" }>): string {
  const detail = item.detail;
  switch (detail.type) {
    case "shell":
      return formatShellHeadline(item, detail.command, detail.exitCode);
    case "read":
      return `Read ${shortFileName(detail.filePath)}`;
    case "write":
      return `Write ${shortFileName(detail.filePath)}`;
    case "edit":
      return `Edit ${shortFileName(detail.filePath)}`;
    case "search":
      return `Search ${truncate(detail.query.trim() || item.name, MAX_DETAIL_CHARS)}`;
    case "fetch":
      return `Fetch ${truncate(detail.url.trim() || item.name, MAX_DETAIL_CHARS)}`;
    case "worktree_setup":
      return `Setup ${truncate(detail.branchName.trim() || item.name, MAX_DETAIL_CHARS)}`;
    case "sub_agent":
      return truncate(
        detail.description?.trim() || detail.subAgentType?.trim() || item.name,
        MAX_DETAIL_CHARS,
      );
    case "plan":
      return truncate(detail.text.trim() || item.name, MAX_DETAIL_CHARS);
    case "plain_text":
      return formatPlainTextHeadline(detail.label, detail.text, item.name);
    default:
      return formatDefaultToolHeadline(item.name);
  }
}

function toToolStepRecord(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
  fallbackKey: string,
): MobileToolStepRecord {
  const headline = summarizeToolHeadline(item);
  const status: MobileToolStepRecord["status"] =
    item.status === "running" || item.status === "failed" || item.status === "canceled"
      ? item.status
      : "completed";
  return {
    key: `tool:${item.callId || fallbackKey}`,
    headline,
    status,
    line: `${headline}${statusSuffix(status, item.error)}`,
  };
}

function latestHeadlineForRunningLabel(steps: readonly MobileToolStepRecord[]): string {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]!.status === "running") {
      return steps[i]!.headline;
    }
  }
  return steps[steps.length - 1]!.headline;
}

function buildCompactLabel(
  steps: readonly MobileToolStepRecord[],
  isRunning: boolean,
  elapsed: string,
): string {
  const toolCount = steps.length;
  if (toolCount === 0) {
    const base = isRunning ? "Thinking" : "Thought";
    return truncate(elapsed ? `${base} · ${elapsed}` : base, MAX_LABEL_CHARS);
  }

  const unit = toolCount === 1 ? "step" : "steps";
  if (isRunning) {
    const parts = [`${toolCount} ${unit}`];
    if (elapsed) parts.push(elapsed);
    parts.push(latestHeadlineForRunningLabel(steps));
    return truncate(parts.join(" · "), MAX_LABEL_CHARS);
  }

  const failedCount = steps.filter((step) => step.status === "failed").length;
  const parts = [`${toolCount} ${unit}`];
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (elapsed) parts.push(elapsed);
  return truncate(parts.join(" · "), MAX_LABEL_CHARS);
}

function buildCompactDetailText(steps: readonly MobileToolStepRecord[]): string | undefined {
  if (steps.length === 0) return undefined;

  const failedIndices: number[] = [];
  const nonFailedIndices: number[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    if (steps[i]!.status === "failed") {
      failedIndices.push(i);
    } else {
      nonFailedIndices.push(i);
    }
  }

  let keptNonFailedCount = Math.min(nonFailedIndices.length, MAX_RECENT_TOOL_LINES);

  const render = (nonFailedCount: number): string => {
    const keptNonFailed =
      nonFailedCount > 0 ? nonFailedIndices.slice(nonFailedIndices.length - nonFailedCount) : [];
    const omittedCount = nonFailedIndices.length - keptNonFailed.length;
    const keptSet = new Set<number>([...failedIndices, ...keptNonFailed]);
    const lines: string[] = [];
    if (omittedCount > 0) {
      lines.push(`… ${omittedCount} earlier ${omittedCount === 1 ? "step" : "steps"}`);
    }
    for (let i = 0; i < steps.length; i += 1) {
      if (keptSet.has(i)) {
        lines.push(`• ${steps[i]!.line}`);
      }
    }
    return lines.join("\n");
  };

  let text = render(keptNonFailedCount);
  while (text.length > MAX_SUMMARY_TEXT_CHARS && keptNonFailedCount > 0) {
    keptNonFailedCount -= 1;
    text = render(keptNonFailedCount);
  }

  if (text.length > MAX_SUMMARY_TEXT_CHARS) {
    text = `${text.slice(0, MAX_SUMMARY_TEXT_CHARS - 1)}…`;
  }
  return text;
}

function buildCompactGroupToolCall(
  groupId: string,
  steps: readonly MobileToolStepRecord[],
  options: {
    forceRunning: boolean;
    startedAtMs: number;
    endedAtMs: number;
  },
): Extract<AgentTimelineItem, { type: "tool_call" }> {
  const runningCount = steps.filter((step) => step.status === "running").length;
  const isRunning = options.forceRunning || runningCount > 0;
  const elapsed = formatElapsed(options.startedAtMs, options.endedAtMs);
  const label = buildCompactLabel(steps, isRunning, elapsed);
  const text = buildCompactDetailText(steps);

  return {
    type: "tool_call",
    callId: groupId,
    name: "mobile_steps",
    status: isRunning ? "running" : "completed",
    error: null,
    detail: {
      type: "plain_text",
      label,
      ...(text !== undefined ? { text } : {}),
      icon: steps.length === 0 ? "brain" : "wrench",
    },
  };
}

function buildSignature(item: Extract<AgentTimelineItem, { type: "tool_call" }>): string {
  return `${item.status}|${item.detail.type === "plain_text" ? `${item.detail.label ?? ""}|${item.detail.text ?? ""}` : ""}`;
}

function settleRunningSteps(steps: Iterable<MobileToolStepRecord>): void {
  for (const step of steps) {
    if (step.status === "running") {
      step.status = "completed";
      step.line = step.headline;
    }
  }
}

function collectPendingGroupData<TRange, T extends MobileTimelineEntryShape<TRange>>(
  pending: readonly T[],
): {
  hasThinking: boolean;
  lastTurnMetrics?: AgentMetric[];
  steps: MobileToolStepRecord[];
  startedAtMs: number;
  endedAtMs: number;
} {
  let hasThinking = false;
  let lastTurnMetrics: AgentMetric[] | undefined;
  const stepMap = new Map<string, MobileToolStepRecord>();

  for (let i = 0; i < pending.length; i += 1) {
    const entry = pending[i]!;
    if (entry.turnMetrics && entry.turnMetrics.length > 0) {
      lastTurnMetrics = entry.turnMetrics;
    }
    if (entry.item.type === "reasoning") {
      hasThinking = true;
    } else if (entry.item.type === "tool_call") {
      const step = toToolStepRecord(entry.item, `${entry.seqStart}:${i}`);
      stepMap.set(step.key, step);
    }
  }

  const firstMs = parseTimestampMs(pending[0]!.timestamp);
  const lastMs = parseTimestampMs(pending[pending.length - 1]!.timestamp);
  const startedAtMs = firstMs ?? lastMs ?? 0;
  const endedAtMs = firstMs !== null && lastMs !== null ? lastMs : startedAtMs;
  return {
    hasThinking,
    ...(lastTurnMetrics !== undefined ? { lastTurnMetrics } : {}),
    steps: [...stepMap.values()],
    startedAtMs,
    endedAtMs,
  };
}

/**
 * Compact a historical timeline page for mobile clients by collapsing consecutive
 * same-turn reasoning and tool_call items into a compact mobile_steps progress-bar card.
 * Emits a running card and seedable tailGroup ONLY for the trailing group when the
 * caller marks the page as actively running (`agentIsRunning: true`); all non-trailing
 * and idle/historical groups settle running steps to completed so no orphaned spinner
 * can remain in the unmodified official App.
 */
export function compactMobileTimelineEntriesWithState<
  TRange,
  T extends MobileTimelineEntryShape<TRange>,
>(entries: readonly T[], options?: CompactMobileTimelineOptions): CompactedMobileTimelineResult<T> {
  const result: T[] = [];
  let pending: T[] = [];
  let tailGroup: MobileTailGroupState | null = null;

  const flush = (isEnd: boolean) => {
    if (pending.length === 0) return;
    const first = pending[0]!;
    const last = pending[pending.length - 1]!;
    const collected = collectPendingGroupData(pending);
    if (!collected.hasThinking && collected.steps.length === 0) {
      pending = [];
      return;
    }

    const groupId = `mobile-group:${first.seqStart}`;
    const canRemainRunning = isEnd && options?.agentIsRunning === true;
    if (!canRemainRunning) {
      settleRunningSteps(collected.steps);
    }

    const item = buildCompactGroupToolCall(groupId, collected.steps, {
      forceRunning: canRemainRunning,
      startedAtMs: collected.startedAtMs,
      endedAtMs: collected.endedAtMs,
    });
    const compactedEntry: T = {
      ...first,
      item,
      seqStart: first.seqStart,
      seqEnd: last.seqEnd,
      sourceSeqRanges: pending.flatMap((entry) => entry.sourceSeqRanges),
    };
    if (collected.lastTurnMetrics !== undefined) {
      compactedEntry.turnMetrics = collected.lastTurnMetrics;
    }
    result.push(compactedEntry);

    if (canRemainRunning && item.status === "running") {
      const turnId = normalizeTurnId(first.turnId);
      tailGroup = {
        groupId,
        ...(turnId !== undefined ? { turnId } : {}),
        startedAtMs: collected.startedAtMs,
        hasThinking: collected.hasThinking,
        steps: collected.steps,
        lastSignature: buildSignature(item),
      };
    } else if (isEnd) {
      tailGroup = null;
    }

    pending = [];
  };

  for (const entry of entries) {
    if (isMobileCompactableItem(entry.item)) {
      if (
        pending.length > 0 &&
        normalizeTurnId(entry.turnId) !== normalizeTurnId(pending[0]!.turnId)
      ) {
        flush(false);
      }
      pending.push(entry);
    } else {
      flush(false);
      tailGroup = null;
      result.push(entry);
    }
  }
  flush(true);

  return { entries: result, tailGroup };
}

export function stitchMobileHistoryGroup<TRange, T extends MobileTimelineEntryShape<TRange>>(
  entries: T[],
  compacted: CompactedMobileTimelineResult<T>,
  previousGroup: { groupId: string; turnId?: string } | null,
  allowNonLeadingTailStitch: boolean,
): CompactedMobileTimelineResult<T> {
  const tailGroup = compacted.tailGroup;
  const sameTurn =
    previousGroup?.turnId !== undefined &&
    tailGroup?.turnId !== undefined &&
    previousGroup.turnId === tailGroup.turnId;
  const isLeadingTailGroup =
    entries.length === 1 &&
    entries[0]?.item.type === "tool_call" &&
    entries[0].item.name === "mobile_steps" &&
    entries[0].item.callId === tailGroup?.groupId;

  if (
    !previousGroup ||
    !tailGroup ||
    !sameTurn ||
    (!allowNonLeadingTailStitch && !isLeadingTailGroup)
  ) {
    return { entries, tailGroup: compacted.tailGroup };
  }

  const nextEntries = entries.map((entry) =>
    entry.item.type === "tool_call" &&
    entry.item.name === "mobile_steps" &&
    entry.item.callId === tailGroup.groupId
      ? { ...entry, item: { ...entry.item, callId: previousGroup.groupId } }
      : entry,
  );
  return {
    entries: nextEntries,
    tailGroup: { ...tailGroup, groupId: previousGroup.groupId },
  };
}

interface LiveMobileGroupState {
  groupId: string;
  readonly turnId?: string;
  startedAtMs: number;
  hasThinking: boolean;
  steps: Map<string, MobileToolStepRecord>;
  lastSignature: string;
}

/**
 * Per-client live stream compactor that collapses consecutive reasoning and tool_call
 * stream updates into one lightweight in-place mobile_steps progress-bar card per turn
 * phase while strictly preserving sequence contiguity and frozen per-group turnId identity.
 */
export class MobileLiveStreamCompactor {
  private readonly activeGroups = new Map<string, LiveMobileGroupState>();
  private readonly now: () => number;
  private seqCounter = 0;

  constructor(options?: MobileLiveStreamCompactorOptions) {
    this.now = options?.now ?? (() => Date.now());
  }

  seedTailGroup(agentId: string, tailGroup: MobileTailGroupState | null): void {
    if (!tailGroup) {
      this.activeGroups.delete(agentId);
      return;
    }
    const steps = new Map<string, MobileToolStepRecord>();
    for (const step of tailGroup.steps) {
      steps.set(step.key, { ...step });
    }
    const turnId = normalizeTurnId(tailGroup.turnId);
    const startedAtMs =
      Number.isFinite(tailGroup.startedAtMs) && tailGroup.startedAtMs > 0
        ? tailGroup.startedAtMs
        : this.now();
    this.activeGroups.set(agentId, {
      groupId: tailGroup.groupId,
      ...(turnId !== undefined ? { turnId } : {}),
      startedAtMs,
      hasThinking: tailGroup.hasThinking,
      steps,
      lastSignature: tailGroup.lastSignature,
    });
  }

  activeGroup(agentId: string): { groupId: string; turnId?: string } | null {
    const group = this.activeGroups.get(agentId);
    return group
      ? { groupId: group.groupId, ...(group.turnId !== undefined ? { turnId: group.turnId } : {}) }
      : null;
  }

  private closeActiveGroup(agentId: string): MobileSettledItem | null {
    const group = this.activeGroups.get(agentId);
    this.activeGroups.delete(agentId);
    if (!group || (!group.hasThinking && group.steps.size === 0)) return null;

    settleRunningSteps(group.steps.values());

    const settled = buildCompactGroupToolCall(group.groupId, [...group.steps.values()], {
      forceRunning: false,
      startedAtMs: group.startedAtMs,
      endedAtMs: this.now(),
    });
    if (buildSignature(settled) === group.lastSignature) {
      return null;
    }
    return {
      item: settled,
      ...(group.turnId !== undefined ? { turnId: group.turnId } : {}),
    };
  }

  /**
   * Settle any active running group into a completed summary before closing the group
   * (on explicit turn boundaries: turn_completed / turn_failed / turn_canceled).
   */
  settleAgent(agentId: string): MobileSettledItem | null {
    return this.closeActiveGroup(agentId);
  }

  resetAgent(agentId: string): void {
    this.activeGroups.delete(agentId);
  }

  clear(): void {
    this.activeGroups.clear();
  }

  private resolveLiveGroup(
    agentId: string,
    seq: number | undefined,
    normalizedTurnId: string | undefined,
  ): { group: LiveMobileGroupState; settledBefore?: MobileSettledItem } {
    let settledBefore: MobileSettledItem | undefined;
    let group = this.activeGroups.get(agentId);
    if (group && group.turnId !== normalizedTurnId) {
      settledBefore = this.closeActiveGroup(agentId) ?? undefined;
      group = undefined;
    }
    if (!group) {
      this.seqCounter += 1;
      group = {
        groupId: `mobile-live:${seq ?? this.seqCounter}`,
        ...(normalizedTurnId !== undefined ? { turnId: normalizedTurnId } : {}),
        startedAtMs: this.now(),
        hasThinking: false,
        steps: new Map(),
        lastSignature: "",
      };
      this.activeGroups.set(agentId, group);
    }
    return { group, ...(settledBefore ? { settledBefore } : {}) };
  }

  private recordLiveItem(
    group: LiveMobileGroupState,
    item: AgentTimelineItem,
    seq: number | undefined,
  ): void {
    if (item.type === "reasoning") {
      group.hasThinking = true;
      return;
    }
    if (item.type === "tool_call") {
      const fallbackKey =
        item.callId || (seq !== undefined ? String(seq) : String((this.seqCounter += 1)));
      const step = toToolStepRecord(item, fallbackKey);
      group.steps.set(step.key, step);
    }
  }

  /**
   * Transform a live timeline item for mobile delivery.
   * Never returns `{ action: "drop" }` when `seq` is numeric so the client never observes
   * a sequence gap. Blank/whitespace assistant messages pass through untouched without
   * closing or fabricating a mobile_steps group.
   */
  transformTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
    seq?: number,
    turnId?: string,
  ): MobileLiveTransformResult {
    if (item.type === "assistant_message" && item.text.trim().length === 0) {
      return { action: "emit", item };
    }

    if (!isMobileCompactableItem(item)) {
      const settledBefore = this.closeActiveGroup(agentId) ?? undefined;
      return { action: "emit", item, ...(settledBefore ? { settledBefore } : {}) };
    }

    const { group, settledBefore } = this.resolveLiveGroup(agentId, seq, normalizeTurnId(turnId));
    this.recordLiveItem(group, item, seq);

    const compacted = buildCompactGroupToolCall(group.groupId, [...group.steps.values()], {
      forceRunning: true,
      startedAtMs: group.startedAtMs,
      endedAtMs: this.now(),
    });
    const signature = buildSignature(compacted);
    if (typeof seq !== "number" && signature === group.lastSignature && !settledBefore) {
      return { action: "drop" };
    }
    group.lastSignature = signature;
    return {
      action: "emit",
      item: compacted,
      ...(group.turnId !== undefined ? { turnId: group.turnId } : {}),
      ...(settledBefore ? { settledBefore } : {}),
    };
  }
}
