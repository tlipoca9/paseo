import path from "node:path";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  AgentMetric,
  AgentProvider,
  AgentTimelineItem,
  CompactionTimelineItem,
  ProviderSwitchContextSummary,
  ToolCallDetail,
  ToolCallTimelineItem,
} from "../../agent-sdk-types.js";
import type {
  TimelineDeferredPayloadMeta,
  TimelinePayloadMode,
} from "../../agent-timeline-store-types.js";
import type {
  ProjectedTimelineRow,
  TimelineProjectionKind,
  TimelineSeqRange,
} from "../../timeline-projection.js";
import { TimelineBlobCorruptionError } from "./blob-store.js";

const SUMMARY_MAX_BYTES = 48;
const SKELETON_SOFT_MAX_BYTES = 140;
const TOOL_NAME_SKELETON_MAX_BYTES = 48;

const TOOL_CALL_BASE_KEYS = new Set([
  "type",
  "callId",
  "name",
  "status",
  "error",
  "detail",
  "metadata",
  "agentMessage",
]);

const COMPACTION_BASE_KEYS = new Set(["type", "status", "trigger", "preTokens"]);
const PLUGIN_BASE_KEYS = new Set(["type", "id", "pluginId", "kind", "version", "data"]);

const COLLAPSED_BY_DEFAULT_TYPES = new Set(["tool_call", "plugin"]);

export interface StoredRowRecord {
  seq_start: number;
  seq_end: number;
  identity: string | null;
  turn_id: string | null;
  item_type: string;
  client_message_id: string | null;
  row: string;
  timestamp: string | null;
  summary: string | null;
  payload_raw_bytes: number;
  payload_blob_hash: string | null;
  inline_payload: string | null;
}

export interface EncodeV3RowOptions {
  hasTextChunks?: boolean;
  omitPayload?: boolean;
}

export interface EncodedV3Row {
  skeletonJson: string;
  timestamp: string;
  summary: string;
  payloadJson: string | null;
  payloadBytes: number;
}

export interface DecodeStoredRowOptions {
  blobs?: ReadonlyMap<string, Uint8Array>;
  textChunks?: readonly string[];
  hydrate: boolean;
}

export interface DecodedStoredRow {
  row: ProjectedTimelineRow;
  deferred?: TimelineDeferredPayloadMeta;
}

export interface HydrateRowDecisionInput {
  itemType: string;
  seqStart: number;
  mode: TimelinePayloadMode;
  hasBlob: boolean;
  expandedSeqStarts?: ReadonlySet<number>;
}

interface SpilledEnvelope {
  name?: string;
  provider?: AgentProvider;
  providerMessageId?: string;
  messageId?: string;
  sourceSeqRanges?: TimelineSeqRange[];
  collapsed?: TimelineProjectionKind[];
  turnMetrics?: AgentMetric[];
}

interface V3RowSkeleton {
  v: 3;
  p?: AgentProvider;
  pm?: string;
  mi?: string;
  rj?: 1;
  sr?: Array<[number, number]>;
  co?: TimelineProjectionKind[];
  tm?: AgentMetric[];
  hc?: 1;
  sp?: 1;
  n?: string;
  s?: string;
  dt?: ToolCallDetail["type"];
  pk?: string;
  pd?: string;
  pv?: number;
  nl?: "info" | "warning" | "error";
  ct?: "auto" | "manual";
  cp?: number;
  ps?: [string, string];
}

interface StoredPayloadEnvelope {
  env?: SpilledEnvelope;
  detail?: ToolCallDetail;
  error?: unknown;
  errorUndefined?: boolean;
  metadata?: Record<string, unknown>;
  agentMessage?: ToolCallTimelineItem["agentMessage"];
  extra?: Record<string, unknown>;
  text?: string;
  providerPromptText?: string;
  data?: JsonValue;
  items?: Extract<AgentTimelineItem, { type: "todo" }>["items"];
  message?: string;
  fromModel?: string | null;
  toModel?: string | null;
  fromSessionId?: string | null;
  toSessionId?: string | null;
  context?: ProviderSwitchContextSummary;
}

export function isTextTimelineItemType(type: string): type is "assistant_message" | "reasoning" {
  return type === "assistant_message" || type === "reasoning";
}

export function isV3RowSkeletonJson(raw: string): boolean {
  return raw.startsWith('{"v":3');
}

export function hasV3TextChunks(rawRowJson: string): boolean {
  if (!isV3RowSkeletonJson(rawRowJson)) return true;
  return rawRowJson.includes('"hc":1');
}

export function isDefaultExpandedItemType(itemType: string): boolean {
  return !COLLAPSED_BY_DEFAULT_TYPES.has(itemType);
}

/**
 * Pure policy decision for whether a stored row should decompress its externalized payload.
 */
export function shouldHydrateStoredRow(input: HydrateRowDecisionInput): boolean {
  if (input.mode === "full") return true;
  if (input.expandedSeqStarts?.has(input.seqStart)) return true;
  if (input.mode === "skeleton") return false;
  if (isDefaultExpandedItemType(input.itemType)) return true;
  return !input.hasBlob;
}

/**
 * Splits a projected row into a compact `< 300 B` v3 skeleton and a content-addressed payload JSON
 * string that omits row-unique sequence numbers, callIds, and timestamps for SHA-256 deduplication.
 */
export function encodeV3Row(
  row: ProjectedTimelineRow,
  options: EncodeV3RowOptions = {},
): EncodedV3Row {
  const skeleton: V3RowSkeleton = { v: 3 };
  if (row.provider !== undefined) skeleton.p = row.provider;
  if (row.providerMessageId !== undefined) skeleton.pm = row.providerMessageId;
  if (row.rejected) skeleton.rj = 1;
  if (!isDefaultSingleRange(row.sourceSeqRanges, row.seqStart, row.seqEnd)) {
    skeleton.sr = row.sourceSeqRanges.map((range) => [range.startSeq, range.endSeq]);
  }
  if (row.collapsed.length > 0) skeleton.co = [...row.collapsed];
  if (row.turnMetrics !== undefined) skeleton.tm = row.turnMetrics;
  if (options.hasTextChunks) skeleton.hc = 1;

  const payload = extractPayloadAndPopulateSkeleton(row, skeleton, options.omitPayload === true);
  const spilled = enforceSkeletonBudget(row, skeleton);
  const finalPayload = attachSpilledEnvelope(payload, spilled);
  const skeletonJson = JSON.stringify(skeleton);
  const payloadJson = finalPayload === null ? null : JSON.stringify(finalPayload);
  const payloadBytes = payloadJson === null ? 0 : Buffer.byteLength(payloadJson, "utf8");

  return {
    skeletonJson,
    timestamp: row.timestamp,
    summary: extractRowSummary(row.item),
    payloadJson,
    payloadBytes,
  };
}

/**
 * Single storage-shape routing point: decodes either a legacy v1/v2 inline JSON row or a v3
 * skeleton + inline/externalized payload record.
 */
export function decodeStoredRow(
  record: StoredRowRecord,
  options: DecodeStoredRowOptions,
): DecodedStoredRow {
  const parsed: unknown = JSON.parse(record.row);
  if (isV3Skeleton(parsed)) {
    return decodeV3Record(record, parsed, options);
  }
  return decodeLegacyRecord(parsed as ProjectedTimelineRow, options);
}

/**
 * Builds a lightweight skeleton projection for an in-memory row (used by `MemoryTimelineBackend`
 * and legacy unmigrated rows when fetched in `"skeleton"` or `"expanded"` mode).
 */
export function projectRowToSkeleton(row: ProjectedTimelineRow): DecodedStoredRow {
  const summary = extractRowSummary(row.item);
  const rawBytes = Buffer.byteLength(JSON.stringify(row.item), "utf8");
  const skeletonItem = buildSkeletonItemFromFull(row.item, summary);
  const skeletonRow: ProjectedTimelineRow = {
    ...row,
    item: skeletonItem,
  };
  if (skeletonRow.providerPromptText !== undefined) {
    delete skeletonRow.providerPromptText;
  }
  return {
    row: skeletonRow,
    deferred: {
      seqStart: row.seqStart,
      rawBytes,
      blobHash: null,
      summary,
    },
  };
}

export function extractRowSummary(item: AgentTimelineItem): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return sanitizeSummary(item.text);
    case "tool_call":
      return sanitizeSummary(extractToolSummary(item));
    case "error":
    case "notification":
      return sanitizeSummary(item.message);
    case "todo":
      return sanitizeSummary(`${item.items.length} tasks`);
    case "compaction":
      return sanitizeSummary(item.status);
    case "plugin":
      return sanitizeSummary(item.kind ? `${item.pluginId}/${item.kind}` : item.pluginId);
    case "provider_switch":
      return sanitizeSummary(`${item.fromProvider} -> ${item.toProvider}`);
  }
}

function firstNonEmpty(fallback: string, ...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    if (candidate) return candidate;
  }
  return fallback;
}

function extractToolSummary(item: ToolCallTimelineItem): string {
  const detail = item.detail;
  switch (detail.type) {
    case "shell":
      return `$ ${firstNonEmpty(item.name, detail.command)}`;
    case "read":
      return `Read ${shortBaseName(detail.filePath)}`;
    case "edit":
      return `Edit ${shortBaseName(detail.filePath)}`;
    case "write":
      return `Write ${shortBaseName(detail.filePath)}`;
    case "search":
      return `Search ${firstNonEmpty(item.name, detail.query)}`;
    case "fetch":
      return `Fetch ${firstNonEmpty(item.name, detail.url)}`;
    case "worktree_setup":
      return `Setup ${firstNonEmpty(item.name, detail.branchName)}`;
    case "sub_agent":
      return firstNonEmpty(item.name, detail.description, detail.subAgentType);
    case "plain_text":
      return firstNonEmpty(item.name, detail.label, detail.text);
    case "plan":
      return firstNonEmpty(item.name, detail.text);
    case "unknown":
      return item.name;
  }
}

function shortBaseName(filePath: string): string {
  const base = path.basename(filePath);
  return base || filePath;
}

function isCollapsibleCharCode(code: number): boolean {
  return code <= 0x20 || code === 0x7f;
}

function sanitizeSummary(raw: string): string {
  const cleaned = normalizeSummaryText(raw);
  if (Buffer.byteLength(cleaned, "utf8") <= SUMMARY_MAX_BYTES) return cleaned;
  let bytes = 0;
  let index = 0;
  while (index < cleaned.length) {
    const codePoint = cleaned.codePointAt(index)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const charBytes = utf8CodePointLength(codePoint);
    if (bytes + charBytes > SUMMARY_MAX_BYTES) break;
    bytes += charBytes;
    index += step;
  }
  return cleaned.slice(0, index);
}

function normalizeSummaryText(text: string): string {
  let result = "";
  let pendingSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isCollapsibleCharCode(code)) {
      if (result.length > 0) pendingSpace = true;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (pendingSpace) {
          result += " ";
          pendingSpace = false;
        }
        result += text[i] + text[i + 1];
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (pendingSpace) {
      result += " ";
      pendingSpace = false;
    }
    result += text[i];
  }
  return result;
}

function utf8CodePointLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function isDefaultSingleRange(
  ranges: readonly TimelineSeqRange[],
  seqStart: number,
  seqEnd: number,
): boolean {
  return ranges.length === 1 && ranges[0].startSeq === seqStart && ranges[0].endSeq === seqEnd;
}

function extractExtraKeys(
  record: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  let extra: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(record)) {
    if (knownKeys.has(key)) continue;
    if (extra === undefined) extra = {};
    extra[key] = value;
  }
  return extra;
}

function extractToolCallPayload(
  item: ToolCallTimelineItem,
  skeleton: V3RowSkeleton,
): StoredPayloadEnvelope {
  skeleton.n = item.name;
  skeleton.s = item.status;
  skeleton.dt = item.detail.type;
  const payload: StoredPayloadEnvelope = { detail: item.detail };
  if (item.error === undefined) {
    payload.errorUndefined = true;
  } else if (item.error !== null) {
    payload.error = item.error;
  }
  if (item.metadata !== undefined) payload.metadata = item.metadata;
  if (item.agentMessage !== undefined) payload.agentMessage = item.agentMessage;
  const extra = extractExtraKeys(item, TOOL_CALL_BASE_KEYS);
  if (extra !== undefined) payload.extra = extra;
  return payload;
}

function extractPluginPayload(
  item: Extract<AgentTimelineItem, { type: "plugin" }>,
  skeleton: V3RowSkeleton,
): StoredPayloadEnvelope | null {
  skeleton.pk = item.pluginId;
  if (item.kind !== undefined) skeleton.pd = item.kind;
  if (item.version !== undefined) skeleton.pv = item.version;
  const payload: StoredPayloadEnvelope = {};
  if (item.data !== undefined) payload.data = item.data;
  const extra = extractExtraKeys(item as unknown as Record<string, unknown>, PLUGIN_BASE_KEYS);
  if (extra !== undefined) payload.extra = extra;
  return Object.keys(payload).length > 0 ? payload : null;
}

function extractCompactionPayload(
  item: CompactionTimelineItem,
  skeleton: V3RowSkeleton,
): StoredPayloadEnvelope | null {
  skeleton.s = item.status;
  if (item.trigger !== undefined) skeleton.ct = item.trigger;
  if (item.preTokens !== undefined) skeleton.cp = item.preTokens;
  const extra = extractExtraKeys(item, COMPACTION_BASE_KEYS);
  return extra === undefined ? null : { extra };
}

function extractPayloadAndPopulateSkeleton(
  row: ProjectedTimelineRow,
  skeleton: V3RowSkeleton,
  omitTextPayload: boolean,
): StoredPayloadEnvelope | null {
  const item = row.item;
  switch (item.type) {
    case "tool_call":
      return extractToolCallPayload(item, skeleton);
    case "user_message": {
      if (item.messageId === "") skeleton.mi = "";
      const payload: StoredPayloadEnvelope = { text: item.text };
      if (row.providerPromptText !== undefined) {
        payload.providerPromptText = row.providerPromptText;
      }
      return payload;
    }
    case "assistant_message": {
      if (item.messageId !== undefined) skeleton.mi = item.messageId;
      return omitTextPayload ? null : { text: item.text };
    }
    case "reasoning":
      return omitTextPayload ? null : { text: item.text };
    case "plugin":
      return extractPluginPayload(item, skeleton);
    case "todo":
      return { items: item.items };
    case "error":
      return { message: item.message };
    case "notification": {
      skeleton.nl = item.level;
      return { message: item.message };
    }
    case "compaction":
      return extractCompactionPayload(item, skeleton);
    case "provider_switch": {
      skeleton.ps = [item.fromProvider, item.toProvider];
      return {
        fromModel: item.fromModel,
        toModel: item.toModel,
        fromSessionId: item.fromSessionId,
        toSessionId: item.toSessionId,
        context: item.context,
      };
    }
  }
}

function enforceSkeletonBudget(
  row: ProjectedTimelineRow,
  skeleton: V3RowSkeleton,
): SpilledEnvelope | undefined {
  let spilled: SpilledEnvelope | undefined;
  const ensureSpilled = (): SpilledEnvelope => {
    if (spilled === undefined) spilled = {};
    skeleton.sp = 1;
    return spilled;
  };

  if (
    skeleton.n !== undefined &&
    Buffer.byteLength(skeleton.n, "utf8") > TOOL_NAME_SKELETON_MAX_BYTES
  ) {
    ensureSpilled().name = skeleton.n;
    skeleton.n = sanitizeSummary(skeleton.n);
  }

  if (Buffer.byteLength(JSON.stringify(skeleton), "utf8") <= SKELETON_SOFT_MAX_BYTES) {
    return spilled;
  }

  if (skeleton.sr !== undefined) {
    ensureSpilled().sourceSeqRanges = row.sourceSeqRanges;
    delete skeleton.sr;
  }
  if (Buffer.byteLength(JSON.stringify(skeleton), "utf8") <= SKELETON_SOFT_MAX_BYTES) {
    return spilled;
  }

  if (skeleton.tm !== undefined) {
    ensureSpilled().turnMetrics = row.turnMetrics;
    delete skeleton.tm;
  }
  if (Buffer.byteLength(JSON.stringify(skeleton), "utf8") <= SKELETON_SOFT_MAX_BYTES) {
    return spilled;
  }

  if (skeleton.pm !== undefined) {
    ensureSpilled().providerMessageId = row.providerMessageId;
    delete skeleton.pm;
  }
  if (skeleton.co !== undefined) {
    ensureSpilled().collapsed = [...row.collapsed];
    delete skeleton.co;
  }
  if (skeleton.mi !== undefined) {
    ensureSpilled().messageId = skeleton.mi;
    delete skeleton.mi;
  }
  if (skeleton.p !== undefined && Buffer.byteLength(skeleton.p, "utf8") > 24) {
    ensureSpilled().provider = row.provider;
    delete skeleton.p;
  }

  return spilled;
}

function attachSpilledEnvelope(
  payload: StoredPayloadEnvelope | null,
  spilled: SpilledEnvelope | undefined,
): StoredPayloadEnvelope | null {
  if (spilled === undefined) return payload;
  if (payload === null) return { env: spilled };
  return { ...payload, env: spilled };
}

function isV3Skeleton(value: unknown): value is V3RowSkeleton {
  return (
    typeof value === "object" && value !== null && "v" in value && (value as { v: unknown }).v === 3
  );
}

function decodeV3Record(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  options: DecodeStoredRowOptions,
): DecodedStoredRow {
  const hasPayloadData =
    record.payload_blob_hash !== null || record.inline_payload !== null || skeleton.hc === 1;

  if (!options.hydrate) {
    const item = buildSkeletonItemFromV3(record, skeleton);
    const row = assembleProjectedRow(record, skeleton, item, undefined);
    const deferred: TimelineDeferredPayloadMeta | undefined = hasPayloadData
      ? {
          seqStart: record.seq_start,
          rawBytes: record.payload_raw_bytes,
          blobHash: record.payload_blob_hash,
          summary: record.summary,
        }
      : undefined;
    return deferred === undefined ? { row } : { row, deferred };
  }

  const payload = parseStoredPayload(record, options.blobs);
  const item = hydrateV3Item(record, skeleton, payload, options.textChunks);
  const row = assembleProjectedRow(record, skeleton, item, payload);
  return { row };
}

function parseStoredPayload(
  record: StoredRowRecord,
  blobs: ReadonlyMap<string, Uint8Array> | undefined,
): StoredPayloadEnvelope | null {
  if (record.payload_blob_hash !== null) {
    const bytes = blobs?.get(record.payload_blob_hash);
    if (bytes === undefined) {
      throw new TimelineBlobCorruptionError({
        hash: record.payload_blob_hash,
        reason: "decompress_failed",
        detail: `missing externalized blob for timeline row seq_start=${record.seq_start}`,
      });
    }
    return JSON.parse(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"),
    ) as StoredPayloadEnvelope;
  }
  if (record.inline_payload !== null) {
    return JSON.parse(record.inline_payload) as StoredPayloadEnvelope;
  }
  return null;
}

function resolveRowRanges(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  env: SpilledEnvelope | undefined,
): TimelineSeqRange[] {
  if (env?.sourceSeqRanges !== undefined) return env.sourceSeqRanges;
  if (skeleton.sr !== undefined) {
    return skeleton.sr.map(([startSeq, endSeq]) => ({ startSeq, endSeq }));
  }
  return [{ startSeq: record.seq_start, endSeq: record.seq_end }];
}

function assembleProjectedRow(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  item: AgentTimelineItem,
  payload: StoredPayloadEnvelope | null | undefined,
): ProjectedTimelineRow {
  const env = payload?.env;
  const row: ProjectedTimelineRow = {
    seq: record.seq_end,
    seqStart: record.seq_start,
    seqEnd: record.seq_end,
    timestamp: record.timestamp ?? "",
    item,
    sourceSeqRanges: resolveRowRanges(record, skeleton, env),
    collapsed: env?.collapsed ?? skeleton.co ?? [],
  };
  const provider = env?.provider ?? skeleton.p;
  const providerMessageId = env?.providerMessageId ?? skeleton.pm;
  const turnMetrics = env?.turnMetrics ?? skeleton.tm;
  if (provider !== undefined) row.provider = provider;
  if (record.turn_id !== null) row.turnId = record.turn_id;
  if (providerMessageId !== undefined) row.providerMessageId = providerMessageId;
  if (payload?.providerPromptText !== undefined)
    row.providerPromptText = payload.providerPromptText;
  if (skeleton.rj === 1) row.rejected = true;
  if (turnMetrics !== undefined) row.turnMetrics = turnMetrics;
  return row;
}

function identitySuffix(identity: string | null, prefix: string): string | undefined {
  if (identity === null || !identity.startsWith(prefix)) return undefined;
  return identity.slice(prefix.length);
}

function combineText(baseText: string | undefined, chunks: readonly string[] | undefined): string {
  const base = baseText ?? "";
  if (chunks === undefined || chunks.length === 0) return base;
  return base + chunks.join("");
}

function hydrateToolCall(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
): ToolCallTimelineItem {
  const callId = identitySuffix(record.identity, "tool_call:") ?? "";
  const name = payload?.env?.name ?? skeleton.n ?? "";
  const status = (skeleton.s ?? "completed") as ToolCallTimelineItem["status"];
  const detail =
    payload?.detail ?? buildSkeletonToolDetail(skeleton.dt ?? "unknown", record.summary ?? "");
  const error = payload?.errorUndefined ? undefined : (payload?.error ?? null);
  const item: Record<string, unknown> = {
    ...payload?.extra,
    type: "tool_call",
    callId,
    name,
    status,
    error,
    detail,
  };
  if (payload?.metadata !== undefined) item.metadata = payload.metadata;
  if (payload?.agentMessage !== undefined) item.agentMessage = payload.agentMessage;
  return item as ToolCallTimelineItem;
}

function hydratePluginItem(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
): AgentTimelineItem {
  const pluginId = skeleton.pk ?? "";
  const id = identitySuffix(record.identity, `plugin:${pluginId}/`) ?? "";
  const item: Record<string, unknown> = {
    ...payload?.extra,
    type: "plugin",
    id,
    pluginId,
  };
  if (skeleton.pd !== undefined) item.kind = skeleton.pd;
  if (skeleton.pv !== undefined) item.version = skeleton.pv;
  if (payload !== null && "data" in payload) item.data = payload.data;
  return item as unknown as AgentTimelineItem;
}

function hydrateUserMessage(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
): AgentTimelineItem {
  const messageId =
    identitySuffix(record.identity, "user_message:") ?? payload?.env?.messageId ?? skeleton.mi;
  const item: Extract<AgentTimelineItem, { type: "user_message" }> = {
    type: "user_message",
    text: payload?.text ?? "",
  };
  if (messageId !== undefined) item.messageId = messageId;
  if (record.client_message_id !== null) item.clientMessageId = record.client_message_id;
  return item;
}

function hydrateCompaction(
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
): CompactionTimelineItem {
  const item: CompactionTimelineItem = {
    ...payload?.extra,
    type: "compaction",
    status: (skeleton.s ?? "completed") as CompactionTimelineItem["status"],
  };
  if (skeleton.ct !== undefined) item.trigger = skeleton.ct;
  if (skeleton.cp !== undefined) item.preTokens = skeleton.cp;
  return item;
}

function hydrateProviderSwitch(
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
): AgentTimelineItem {
  const [fromProvider, toProvider] = skeleton.ps ?? ["", ""];
  return {
    type: "provider_switch",
    fromProvider,
    toProvider,
    fromModel: payload?.fromModel ?? null,
    toModel: payload?.toModel ?? null,
    fromSessionId: payload?.fromSessionId ?? null,
    toSessionId: payload?.toSessionId ?? null,
    context: payload?.context ?? {
      includedItems: 0,
      truncated: false,
      charCount: 0,
      budgetChars: 0,
    },
  };
}

function hydrateAssistantMessage(
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
  textChunks: readonly string[] | undefined,
): AgentTimelineItem {
  const messageId = payload?.env?.messageId ?? skeleton.mi;
  const item: Extract<AgentTimelineItem, { type: "assistant_message" }> = {
    type: "assistant_message",
    text: combineText(payload?.text, textChunks),
  };
  if (messageId !== undefined) item.messageId = messageId;
  return item;
}

function hydrateNotification(skeleton: V3RowSkeleton, message: string): AgentTimelineItem {
  return {
    type: "notification",
    level: skeleton.nl ?? "info",
    message,
  };
}

function hydrateV3Item(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null,
  textChunks: readonly string[] | undefined,
): AgentTimelineItem {
  switch (record.item_type) {
    case "tool_call":
      return hydrateToolCall(record, skeleton, payload);
    case "user_message":
      return hydrateUserMessage(record, skeleton, payload);
    case "assistant_message":
      return hydrateAssistantMessage(skeleton, payload, textChunks);
    case "reasoning":
      return { type: "reasoning", text: combineText(payload?.text, textChunks) };
    case "plugin":
      return hydratePluginItem(record, skeleton, payload);
    case "todo":
      return { type: "todo", items: payload?.items ?? [] };
    case "error":
      return { type: "error", message: payload?.message ?? "" };
    case "notification":
      return hydrateNotification(skeleton, payload?.message ?? "");
    case "compaction":
      return hydrateCompaction(skeleton, payload);
    case "provider_switch":
      return hydrateProviderSwitch(skeleton, payload);
    default:
      throw new Error(`Unsupported timeline item type '${record.item_type}'`);
  }
}

function buildSkeletonToolCall(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  summary: string,
): ToolCallTimelineItem {
  return {
    type: "tool_call",
    callId: identitySuffix(record.identity, "tool_call:") ?? "",
    name: skeleton.n ?? "",
    status: (skeleton.s ?? "completed") as ToolCallTimelineItem["status"],
    error: null,
    detail: buildSkeletonToolDetail(skeleton.dt ?? "unknown", summary),
  } as ToolCallTimelineItem;
}

function buildSkeletonPlugin(record: StoredRowRecord, skeleton: V3RowSkeleton): AgentTimelineItem {
  const pluginId = skeleton.pk ?? "";
  return {
    type: "plugin",
    id: identitySuffix(record.identity, `plugin:${pluginId}/`) ?? "",
    pluginId,
    kind: skeleton.pd ?? "",
    version: skeleton.pv ?? 1,
    data: null,
  };
}

function buildSkeletonUserMessage(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  summary: string,
): AgentTimelineItem {
  const messageId = identitySuffix(record.identity, "user_message:") ?? skeleton.mi;
  const item: Extract<AgentTimelineItem, { type: "user_message" }> = {
    type: "user_message",
    text: summary,
  };
  if (messageId !== undefined) item.messageId = messageId;
  if (record.client_message_id !== null) item.clientMessageId = record.client_message_id;
  return item;
}

function buildSkeletonAssistantMessage(
  skeleton: V3RowSkeleton,
  summary: string,
): AgentTimelineItem {
  const item: Extract<AgentTimelineItem, { type: "assistant_message" }> = {
    type: "assistant_message",
    text: summary,
  };
  if (skeleton.mi !== undefined) item.messageId = skeleton.mi;
  return item;
}

function buildSkeletonItemFromV3(
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
): AgentTimelineItem {
  const summary = record.summary ?? "";
  switch (record.item_type) {
    case "tool_call":
      return buildSkeletonToolCall(record, skeleton, summary);
    case "user_message":
      return buildSkeletonUserMessage(record, skeleton, summary);
    case "assistant_message":
      return buildSkeletonAssistantMessage(skeleton, summary);
    case "reasoning":
      return { type: "reasoning", text: summary };
    case "plugin":
      return buildSkeletonPlugin(record, skeleton);
    case "todo":
      return { type: "todo", items: [] };
    case "error":
      return { type: "error", message: summary };
    case "notification":
      return hydrateNotification(skeleton, summary);
    case "compaction":
      return hydrateCompaction(skeleton, null);
    case "provider_switch":
      return hydrateProviderSwitch(skeleton, null);
    default:
      throw new Error(`Unsupported timeline item type '${record.item_type}'`);
  }
}

function buildSkeletonItemFromFull(item: AgentTimelineItem, summary: string): AgentTimelineItem {
  switch (item.type) {
    case "tool_call":
      return {
        type: "tool_call",
        callId: item.callId,
        name: item.name,
        status: item.status,
        error: null,
        detail: buildSkeletonToolDetail(item.detail.type, summary),
      } as ToolCallTimelineItem;
    case "user_message":
      return {
        type: "user_message",
        text: summary,
        ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
        ...(item.clientMessageId !== undefined ? { clientMessageId: item.clientMessageId } : {}),
      };
    case "assistant_message":
      return {
        type: "assistant_message",
        text: summary,
        ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
      };
    case "reasoning":
      return { type: "reasoning", text: summary };
    case "plugin":
      return {
        type: "plugin",
        id: item.id,
        pluginId: item.pluginId,
        kind: item.kind,
        version: item.version,
        data: null,
      };
    case "todo":
      return { type: "todo", items: [] };
    case "error":
      return { type: "error", message: summary };
    case "notification":
      return { type: "notification", level: item.level, message: summary };
    case "compaction":
      return {
        type: "compaction",
        status: item.status,
        ...(item.trigger !== undefined ? { trigger: item.trigger } : {}),
        ...(item.preTokens !== undefined ? { preTokens: item.preTokens } : {}),
      };
    case "provider_switch":
      return {
        type: "provider_switch",
        fromProvider: item.fromProvider,
        toProvider: item.toProvider,
        fromModel: null,
        toModel: null,
        fromSessionId: null,
        toSessionId: null,
        context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 0 },
      };
  }
}

function buildSkeletonToolDetail(type: ToolCallDetail["type"], summary: string): ToolCallDetail {
  switch (type) {
    case "shell":
      return { type: "shell", command: summary.startsWith("$ ") ? summary.slice(2) : summary };
    case "read":
      return { type: "read", filePath: summary.startsWith("Read ") ? summary.slice(5) : summary };
    case "edit":
      return { type: "edit", filePath: summary.startsWith("Edit ") ? summary.slice(5) : summary };
    case "write":
      return { type: "write", filePath: summary.startsWith("Write ") ? summary.slice(6) : summary };
    case "search":
      return { type: "search", query: summary.startsWith("Search ") ? summary.slice(7) : summary };
    case "fetch":
      return { type: "fetch", url: summary.startsWith("Fetch ") ? summary.slice(6) : summary };
    case "worktree_setup":
      return {
        type: "worktree_setup",
        worktreePath: "",
        branchName: summary.startsWith("Setup ") ? summary.slice(6) : summary,
        log: "",
        commands: [],
      };
    case "sub_agent":
      return { type: "sub_agent", description: summary };
    case "plain_text":
      return { type: "plain_text", label: summary };
    case "plan":
      return { type: "plan", text: summary };
    case "unknown":
      return { type: "unknown", input: null, output: null };
  }
}

function decodeLegacyRecord(
  legacyRow: ProjectedTimelineRow,
  options: DecodeStoredRowOptions,
): DecodedStoredRow {
  if (!options.hydrate) {
    return projectRowToSkeleton(legacyRow);
  }
  if (
    (legacyRow.item.type === "assistant_message" || legacyRow.item.type === "reasoning") &&
    options.textChunks !== undefined
  ) {
    return {
      row: {
        ...legacyRow,
        item: { ...legacyRow.item, text: options.textChunks.join("") },
      },
    };
  }
  return { row: legacyRow };
}
