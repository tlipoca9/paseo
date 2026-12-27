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

const EMPTY_SWITCH_CONTEXT: ProviderSwitchContextSummary = {
  includedItems: 0,
  truncated: false,
  charCount: 0,
  budgetChars: 0,
};

/** Thrown when a stored `timeline_rows.row` JSON is not a valid numeric v3 skeleton. */
export class UnsupportedLegacyTimelineRowError extends Error {
  constructor(
    readonly seqStart: number,
    readonly itemType: string,
    detail: string,
  ) {
    super(
      `Unsupported non-v3 timeline row at seq_start=${seqStart} (${itemType}): ${detail}. ` +
        "Migrate or reset legacy pre-v3 timeline rows before reading with the v3 codec.",
    );
    this.name = "UnsupportedLegacyTimelineRowError";
  }
}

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
  /** Optional pre-parsed skeleton to avoid double-parsing `record.row`. */
  skeleton?: V3RowSkeleton;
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
  hasSpilledEnvelope?: boolean;
  toolStatus?: string;
  toolName?: string;
  hydrateToolNames?: ReadonlySet<string>;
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

export interface V3RowSkeleton {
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
  images?: Extract<AgentTimelineItem, { type: "user_message" }>["images"];
  data?: JsonValue;
  items?: Extract<AgentTimelineItem, { type: "todo" }>["items"];
  message?: string;
  fromModel?: string | null;
  toModel?: string | null;
  fromSessionId?: string | null;
  toSessionId?: string | null;
  context?: ProviderSwitchContextSummary;
}

interface ItemCodec<T extends AgentTimelineItem = AgentTimelineItem> {
  summary(item: T): string;
  encode(
    row: ProjectedTimelineRow,
    item: T,
    skeleton: V3RowSkeleton,
    omitText: boolean,
  ): StoredPayloadEnvelope | null;
  hydrate(
    record: StoredRowRecord,
    skeleton: V3RowSkeleton,
    payload: StoredPayloadEnvelope | null,
    chunks?: readonly string[],
  ): T;
  skeletonFromV3(record: StoredRowRecord, skeleton: V3RowSkeleton, summary: string): T;
  skeletonFromFull(item: T, summary: string): T;
}

const ITEM_CODECS: {
  [K in AgentTimelineItem["type"]]: ItemCodec<Extract<AgentTimelineItem, { type: K }>>;
} = {
  tool_call: {
    summary: (item) => extractToolSummary(item),
    encode(_row, item, skeleton) {
      skeleton.n = item.name;
      skeleton.s = item.status;
      skeleton.dt = item.detail.type;
      const payload: StoredPayloadEnvelope = { detail: item.detail };
      if (item.error === undefined) payload.errorUndefined = true;
      else if (item.error !== null) payload.error = item.error;
      if (item.metadata !== undefined) payload.metadata = item.metadata;
      if (item.agentMessage !== undefined) payload.agentMessage = item.agentMessage;
      const extra = extractExtraKeys(item, TOOL_CALL_BASE_KEYS);
      if (extra !== undefined) payload.extra = extra;
      return payload;
    },
    hydrate(record, skeleton, payload) {
      const item: Record<string, unknown> = {
        ...payload?.extra,
        type: "tool_call",
        callId: identitySuffix(record.identity, "tool_call:") ?? "",
        name: payload?.env?.name ?? skeleton.n ?? "",
        status: (skeleton.s ?? "completed") as ToolCallTimelineItem["status"],
        error: payload?.errorUndefined ? undefined : (payload?.error ?? null),
        detail:
          payload?.detail ??
          buildSkeletonToolDetail(skeleton.dt ?? "unknown", record.summary ?? ""),
      };
      if (payload?.metadata !== undefined) item.metadata = payload.metadata;
      if (payload?.agentMessage !== undefined) item.agentMessage = payload.agentMessage;
      return item as ToolCallTimelineItem;
    },
    skeletonFromV3: (record, skeleton, summary) =>
      ({
        type: "tool_call",
        callId: identitySuffix(record.identity, "tool_call:") ?? "",
        name: skeleton.n ?? "",
        status: (skeleton.s ?? "completed") as ToolCallTimelineItem["status"],
        error: null,
        detail: buildSkeletonToolDetail(skeleton.dt ?? "unknown", summary),
      }) as ToolCallTimelineItem,
    skeletonFromFull: (item, summary) =>
      ({
        type: "tool_call",
        callId: item.callId,
        name: item.name,
        status: item.status,
        error: null,
        detail: buildSkeletonToolDetail(item.detail.type, summary),
      }) as ToolCallTimelineItem,
  },
  plugin: {
    summary: (item) => (item.kind ? `${item.pluginId}/${item.kind}` : item.pluginId),
    encode(_row, item, skeleton) {
      skeleton.pk = item.pluginId;
      if (item.kind !== undefined) skeleton.pd = item.kind;
      if (item.version !== undefined) skeleton.pv = item.version;
      const payload: StoredPayloadEnvelope = {};
      if (item.data !== undefined) payload.data = item.data;
      const extra = extractExtraKeys(item as unknown as Record<string, unknown>, PLUGIN_BASE_KEYS);
      if (extra !== undefined) payload.extra = extra;
      return Object.keys(payload).length > 0 ? payload : null;
    },
    hydrate(record, skeleton, payload) {
      const pluginId = skeleton.pk ?? "";
      const item: Record<string, unknown> = {
        ...payload?.extra,
        type: "plugin",
        id: identitySuffix(record.identity, `plugin:${pluginId}/`) ?? "",
        pluginId,
      };
      if (skeleton.pd !== undefined) item.kind = skeleton.pd;
      if (skeleton.pv !== undefined) item.version = skeleton.pv;
      if (payload !== null && "data" in payload) item.data = payload.data;
      return item as unknown as Extract<AgentTimelineItem, { type: "plugin" }>;
    },
    skeletonFromV3(record, skeleton) {
      const pluginId = skeleton.pk ?? "";
      return {
        type: "plugin",
        id: identitySuffix(record.identity, `plugin:${pluginId}/`) ?? "",
        pluginId,
        kind: skeleton.pd ?? "",
        version: skeleton.pv ?? 1,
        data: null,
      };
    },
    skeletonFromFull: (item) => ({
      type: "plugin",
      id: item.id,
      pluginId: item.pluginId,
      kind: item.kind,
      version: item.version,
      data: null,
    }),
  },
  user_message: {
    summary: (item) => item.text,
    encode(row, item, skeleton) {
      if (item.messageId === "") skeleton.mi = "";
      const payload: StoredPayloadEnvelope = { text: item.text };
      if (row.providerPromptText !== undefined) payload.providerPromptText = row.providerPromptText;
      if (item.images && item.images.length > 0) payload.images = item.images;
      return payload;
    },
    hydrate(record, skeleton, payload) {
      const messageId =
        identitySuffix(record.identity, "user_message:") ?? payload?.env?.messageId ?? skeleton.mi;
      return {
        type: "user_message",
        text: payload?.text ?? "",
        ...(messageId !== undefined ? { messageId } : {}),
        ...(record.client_message_id !== null ? { clientMessageId: record.client_message_id } : {}),
        ...(payload?.images && payload.images.length > 0 ? { images: payload.images } : {}),
      };
    },
    skeletonFromV3(record, skeleton, summary) {
      const messageId = identitySuffix(record.identity, "user_message:") ?? skeleton.mi;
      return {
        type: "user_message",
        text: summary,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(record.client_message_id !== null ? { clientMessageId: record.client_message_id } : {}),
      };
    },
    skeletonFromFull: (item, summary) => ({
      type: "user_message",
      text: summary,
      ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
      ...(item.clientMessageId !== undefined ? { clientMessageId: item.clientMessageId } : {}),
    }),
  },
  assistant_message: {
    summary: (item) => item.text,
    encode(_row, item, skeleton, omitText) {
      if (item.messageId !== undefined) skeleton.mi = item.messageId;
      return omitText ? null : { text: item.text };
    },
    hydrate(_record, skeleton, payload, chunks) {
      const messageId = payload?.env?.messageId ?? skeleton.mi;
      return {
        type: "assistant_message",
        text: combineText(payload?.text, chunks),
        ...(messageId !== undefined ? { messageId } : {}),
      };
    },
    skeletonFromV3: (_record, skeleton, summary) => ({
      type: "assistant_message",
      text: summary,
      ...(skeleton.mi !== undefined ? { messageId: skeleton.mi } : {}),
    }),
    skeletonFromFull: (item, summary) => ({
      type: "assistant_message",
      text: summary,
      ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
    }),
  },
  reasoning: {
    summary: (item) => item.text,
    encode: (_row, item, _skeleton, omitText) => (omitText ? null : { text: item.text }),
    hydrate: (_record, _skeleton, payload, chunks) => ({
      type: "reasoning",
      text: combineText(payload?.text, chunks),
    }),
    skeletonFromV3: (_record, _skeleton, summary) => ({ type: "reasoning", text: summary }),
    skeletonFromFull: (_item, summary) => ({ type: "reasoning", text: summary }),
  },
  compaction: {
    summary: (item) => item.status,
    encode(_row, item, skeleton) {
      skeleton.s = item.status;
      if (item.trigger !== undefined) skeleton.ct = item.trigger;
      if (item.preTokens !== undefined) skeleton.cp = item.preTokens;
      const extra = extractExtraKeys(item, COMPACTION_BASE_KEYS);
      return extra === undefined ? null : { extra };
    },
    hydrate: (_record, skeleton, payload) =>
      ({
        ...payload?.extra,
        type: "compaction",
        status: (skeleton.s ?? "completed") as CompactionTimelineItem["status"],
        ...(skeleton.ct !== undefined ? { trigger: skeleton.ct } : {}),
        ...(skeleton.cp !== undefined ? { preTokens: skeleton.cp } : {}),
      }) as CompactionTimelineItem,
    skeletonFromV3: (_record, skeleton) =>
      ITEM_CODECS.compaction.hydrate({} as StoredRowRecord, skeleton, null),
    skeletonFromFull: (item) => ({
      type: "compaction",
      status: item.status,
      ...(item.trigger !== undefined ? { trigger: item.trigger } : {}),
      ...(item.preTokens !== undefined ? { preTokens: item.preTokens } : {}),
    }),
  },
  provider_switch: {
    summary: (item) => `${item.fromProvider} -> ${item.toProvider}`,
    encode(_row, item, skeleton) {
      skeleton.ps = [item.fromProvider, item.toProvider];
      return {
        fromModel: item.fromModel,
        toModel: item.toModel,
        fromSessionId: item.fromSessionId,
        toSessionId: item.toSessionId,
        context: item.context,
      };
    },
    hydrate(_record, skeleton, payload) {
      const [fromProvider, toProvider] = skeleton.ps ?? ["", ""];
      return {
        type: "provider_switch",
        fromProvider,
        toProvider,
        fromModel: payload?.fromModel ?? null,
        toModel: payload?.toModel ?? null,
        fromSessionId: payload?.fromSessionId ?? null,
        toSessionId: payload?.toSessionId ?? null,
        context: payload?.context ?? { ...EMPTY_SWITCH_CONTEXT },
      };
    },
    skeletonFromV3: (_record, skeleton) =>
      ITEM_CODECS.provider_switch.hydrate({} as StoredRowRecord, skeleton, null),
    skeletonFromFull: (item) => ({
      type: "provider_switch",
      fromProvider: item.fromProvider,
      toProvider: item.toProvider,
      fromModel: null,
      toModel: null,
      fromSessionId: null,
      toSessionId: null,
      context: { ...EMPTY_SWITCH_CONTEXT },
    }),
  },
  notification: {
    summary: (item) => item.message,
    encode(_row, item, skeleton) {
      skeleton.nl = item.level;
      return { message: item.message };
    },
    hydrate: (_record, skeleton, payload) => ({
      type: "notification",
      level: skeleton.nl ?? "info",
      message: payload?.message ?? "",
    }),
    skeletonFromV3: (_record, skeleton, summary) => ({
      type: "notification",
      level: skeleton.nl ?? "info",
      message: summary,
    }),
    skeletonFromFull: (item, summary) => ({
      type: "notification",
      level: item.level,
      message: summary,
    }),
  },
  todo: {
    summary: (item) => `${item.items.length} tasks`,
    encode: (_row, item) => ({ items: item.items }),
    hydrate: (_record, _skeleton, payload) => ({ type: "todo", items: payload?.items ?? [] }),
    skeletonFromV3: () => ({ type: "todo", items: [] }),
    skeletonFromFull: () => ({ type: "todo", items: [] }),
  },
  error: {
    summary: (item) => item.message,
    encode: (_row, item) => ({ message: item.message }),
    hydrate: (_record, _skeleton, payload) => ({ type: "error", message: payload?.message ?? "" }),
    skeletonFromV3: (_record, _skeleton, summary) => ({ type: "error", message: summary }),
    skeletonFromFull: (_item, summary) => ({ type: "error", message: summary }),
  },
};

export function isTextTimelineItemType(type: string): type is "assistant_message" | "reasoning" {
  return type === "assistant_message" || type === "reasoning";
}

export function isV3RowSkeletonJson(raw: string): boolean {
  return raw.startsWith('{"v":3');
}

export function hasV3TextChunks(rawRowJson: string): boolean {
  return rawRowJson.includes('"hc":1');
}

export function isDefaultExpandedItemType(itemType: string): boolean {
  return !COLLAPSED_BY_DEFAULT_TYPES.has(itemType);
}

/** Pure policy decision for whether a stored row should decompress its externalized payload. */
export function shouldHydrateStoredRow(input: HydrateRowDecisionInput): boolean {
  if (input.mode === "full" || input.expandedSeqStarts?.has(input.seqStart)) return true;
  if (input.mode === "skeleton") return false;
  if (input.mode === "mobile_digest") {
    if (input.hasSpilledEnvelope) return true;
    if (input.itemType === "reasoning") return false;
    if (input.itemType === "tool_call") {
      return (
        input.toolStatus === "failed" ||
        (input.toolStatus === "running" &&
          input.toolName !== undefined &&
          input.hydrateToolNames?.has(input.toolName) === true)
      );
    }
    return true;
  }
  return isDefaultExpandedItemType(input.itemType) || !input.hasBlob;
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

  const payload = getItemCodec(row.item.type).encode(
    row,
    row.item,
    skeleton,
    options.omitPayload === true,
  );
  const spilled = enforceSkeletonBudget(row, skeleton);
  let finalPayload: StoredPayloadEnvelope | null;
  if (spilled === undefined) {
    finalPayload = payload;
  } else if (payload === null) {
    finalPayload = { env: spilled };
  } else {
    finalPayload = { ...payload, env: spilled };
  }
  const payloadJson = finalPayload === null ? null : JSON.stringify(finalPayload);
  return {
    skeletonJson: JSON.stringify(skeleton),
    timestamp: row.timestamp,
    summary: extractRowSummary(row.item),
    payloadJson,
    payloadBytes: payloadJson === null ? 0 : Buffer.byteLength(payloadJson, "utf8"),
  };
}

/**
 * Decodes a v3 stored row into either a skeleton or hydrated `ProjectedTimelineRow`.
 * Strictly requires numeric `v === 3`, throwing `UnsupportedLegacyTimelineRowError` otherwise.
 */
export function decodeStoredRow(
  record: StoredRowRecord,
  options: DecodeStoredRowOptions,
): DecodedStoredRow {
  const skeleton = options.skeleton ?? parseV3Skeleton(record);
  const codec = getItemCodec(record.item_type);
  const hasPayloadData =
    record.payload_blob_hash !== null || record.inline_payload !== null || skeleton.hc === 1;
  if (!options.hydrate) {
    const row = assembleProjectedRow(
      record,
      skeleton,
      codec.skeletonFromV3(record, skeleton, record.summary ?? ""),
      undefined,
    );
    if (!hasPayloadData) return { row };
    return {
      row,
      deferred: {
        seqStart: record.seq_start,
        rawBytes: record.payload_raw_bytes,
        blobHash: record.payload_blob_hash,
        summary: record.summary,
      },
    };
  }
  const payload = parseStoredPayload(record, options.blobs);
  return {
    row: assembleProjectedRow(
      record,
      skeleton,
      codec.hydrate(record, skeleton, payload, options.textChunks),
      payload,
    ),
  };
}

/** Builds a lightweight skeleton projection for an in-memory row (`MemoryTimelineBackend`). */
export function projectRowToSkeleton(row: ProjectedTimelineRow): DecodedStoredRow {
  const summary = extractRowSummary(row.item);
  const rawBytes = Buffer.byteLength(JSON.stringify(row.item), "utf8");
  const skeletonRow: ProjectedTimelineRow = {
    ...row,
    item: getItemCodec(row.item.type).skeletonFromFull(row.item, summary),
  };
  if (skeletonRow.providerPromptText !== undefined) delete skeletonRow.providerPromptText;
  return {
    row: skeletonRow,
    deferred: { seqStart: row.seqStart, rawBytes, blobHash: null, summary },
  };
}

export function extractRowSummary(item: AgentTimelineItem): string {
  return sanitizeSummary(getItemCodec(item.type).summary(item));
}

function getItemCodec(itemType: string): ItemCodec {
  const codec = (ITEM_CODECS as Record<string, ItemCodec | undefined>)[itemType];
  if (!codec) throw new Error(`Unsupported timeline item type '${itemType}'`);
  return codec;
}

export function parseV3Skeleton(record: StoredRowRecord): V3RowSkeleton {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.row);
  } catch (error) {
    throw new UnsupportedLegacyTimelineRowError(
      record.seq_start,
      record.item_type,
      `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { v?: unknown }).v !== "number" ||
    (parsed as { v: number }).v !== 3
  ) {
    const got =
      typeof parsed === "object" && parsed !== null && "v" in parsed
        ? JSON.stringify((parsed as { v: unknown }).v)
        : "missing";
    throw new UnsupportedLegacyTimelineRowError(
      record.seq_start,
      record.item_type,
      `expected numeric v=3, got ${got}`,
    );
  }
  return parsed as V3RowSkeleton;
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
  return record.inline_payload !== null
    ? (JSON.parse(record.inline_payload) as StoredPayloadEnvelope)
    : null;
}

function applyOptionalProjectedRowFields(
  row: ProjectedTimelineRow,
  record: StoredRowRecord,
  skeleton: V3RowSkeleton,
  payload: StoredPayloadEnvelope | null | undefined,
): void {
  const env = payload?.env;
  const provider = env?.provider ?? skeleton.p;
  const providerMessageId = env?.providerMessageId ?? skeleton.pm;
  const turnMetrics = env?.turnMetrics ?? skeleton.tm;
  if (provider !== undefined) row.provider = provider;
  if (record.turn_id !== null) row.turnId = record.turn_id;
  if (providerMessageId !== undefined) row.providerMessageId = providerMessageId;
  if (payload?.providerPromptText !== undefined) {
    row.providerPromptText = payload.providerPromptText;
  }
  if (skeleton.rj === 1) row.rejected = true;
  if (turnMetrics !== undefined) row.turnMetrics = turnMetrics;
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
    sourceSeqRanges: env?.sourceSeqRanges ??
      skeleton.sr?.map(([startSeq, endSeq]) => ({ startSeq, endSeq })) ?? [
        { startSeq: record.seq_start, endSeq: record.seq_end },
      ],
    collapsed: env?.collapsed ?? skeleton.co ?? [],
  };
  applyOptionalProjectedRowFields(row, record, skeleton, payload);
  return row;
}

function enforceSkeletonBudget(
  row: ProjectedTimelineRow,
  skeleton: V3RowSkeleton,
): SpilledEnvelope | undefined {
  let spilled: SpilledEnvelope | undefined;
  const spill = (): SpilledEnvelope => ((skeleton.sp = 1), (spilled ??= {}));
  const fits = () => Buffer.byteLength(JSON.stringify(skeleton), "utf8") <= SKELETON_SOFT_MAX_BYTES;
  if (
    skeleton.n !== undefined &&
    Buffer.byteLength(skeleton.n, "utf8") > TOOL_NAME_SKELETON_MAX_BYTES
  ) {
    spill().name = skeleton.n;
    skeleton.n = sanitizeSummary(skeleton.n);
  }
  if (fits()) return spilled;
  if (skeleton.sr !== undefined) {
    spill().sourceSeqRanges = row.sourceSeqRanges;
    delete skeleton.sr;
  }
  if (fits()) return spilled;
  if (skeleton.tm !== undefined) {
    spill().turnMetrics = row.turnMetrics;
    delete skeleton.tm;
  }
  if (fits()) return spilled;
  if (skeleton.pm !== undefined) {
    spill().providerMessageId = row.providerMessageId;
    delete skeleton.pm;
  }
  if (skeleton.co !== undefined) {
    spill().collapsed = [...row.collapsed];
    delete skeleton.co;
  }
  if (skeleton.mi !== undefined) {
    spill().messageId = skeleton.mi;
    delete skeleton.mi;
  }
  if (skeleton.p !== undefined && Buffer.byteLength(skeleton.p, "utf8") > 24) {
    spill().provider = row.provider;
    delete skeleton.p;
  }
  return spilled;
}

const TOOL_SUMMARY_EXTRACTORS: {
  [K in ToolCallDetail["type"]]: (
    detail: Extract<ToolCallDetail, { type: K }>,
    name: string,
  ) => string;
} = {
  shell: (detail, name) => `$ ${detail.command || name}`,
  read: (detail) => `Read ${path.basename(detail.filePath) || detail.filePath}`,
  edit: (detail) => `Edit ${path.basename(detail.filePath) || detail.filePath}`,
  write: (detail) => `Write ${path.basename(detail.filePath) || detail.filePath}`,
  search: (detail, name) => `Search ${detail.query || name}`,
  fetch: (detail, name) => `Fetch ${detail.url || name}`,
  worktree_setup: (detail, name) => `Setup ${detail.branchName || name}`,
  sub_agent: (detail, name) => detail.description || detail.subAgentType || name,
  plain_text: (detail, name) => detail.label || detail.text || name,
  plan: (detail, name) => detail.text || name,
  unknown: (_detail, name) => name,
};

function extractToolSummary(item: ToolCallTimelineItem): string {
  const extractor = TOOL_SUMMARY_EXTRACTORS[item.detail.type] as (
    detail: ToolCallDetail,
    name: string,
  ) => string;
  return extractor(item.detail, item.name);
}

function buildSkeletonToolDetail(type: ToolCallDetail["type"], summary: string): ToolCallDetail {
  const strip = (prefix: string) =>
    summary.startsWith(prefix) ? summary.slice(prefix.length) : summary;
  switch (type) {
    case "shell":
      return { type: "shell", command: strip("$ ") };
    case "read":
      return { type: "read", filePath: strip("Read ") };
    case "edit":
      return { type: "edit", filePath: strip("Edit ") };
    case "write":
      return { type: "write", filePath: strip("Write ") };
    case "search":
      return { type: "search", query: strip("Search ") };
    case "fetch":
      return { type: "fetch", url: strip("Fetch ") };
    case "worktree_setup":
      return {
        type: "worktree_setup",
        worktreePath: "",
        branchName: strip("Setup "),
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

function sanitizeSummary(raw: string): string {
  let cleaned = "";
  let pendingSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      if (cleaned.length > 0) pendingSpace = true;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (pendingSpace) {
          cleaned += " ";
          pendingSpace = false;
        }
        cleaned += raw[i] + raw[i + 1];
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (pendingSpace) {
      cleaned += " ";
      pendingSpace = false;
    }
    cleaned += raw[i];
  }
  if (Buffer.byteLength(cleaned, "utf8") <= SUMMARY_MAX_BYTES) return cleaned;
  let bytes = 0;
  let index = 0;
  while (index < cleaned.length) {
    const cp = cleaned.codePointAt(index)!;
    const charBytes = utf8CodePointByteLength(cp);
    if (bytes + charBytes > SUMMARY_MAX_BYTES) break;
    bytes += charBytes;
    index += cp > 0xffff ? 2 : 1;
  }
  return cleaned.slice(0, index);
}

function utf8CodePointByteLength(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function isDefaultSingleRange(
  ranges: readonly TimelineSeqRange[],
  seqStart: number,
  seqEnd: number,
): boolean {
  return ranges.length === 1 && ranges[0]!.startSeq === seqStart && ranges[0]!.endSeq === seqEnd;
}

function extractExtraKeys(
  record: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  let extra: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(record)) {
    if (knownKeys.has(key)) continue;
    (extra ??= {})[key] = value;
  }
  return extra;
}

function identitySuffix(identity: string | null, prefix: string): string | undefined {
  return identity !== null && identity.startsWith(prefix)
    ? identity.slice(prefix.length)
    : undefined;
}

function combineText(baseText: string | undefined, chunks: readonly string[] | undefined): string {
  const base = baseText ?? "";
  return chunks === undefined || chunks.length === 0 ? base : base + chunks.join("");
}
