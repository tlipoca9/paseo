import type { DaemonDatabase } from "../../database/index.js";
import { AgentTimeline } from "./internal/agent-timeline.js";
import {
  SqliteTimelineBackend,
  type SqliteTimelineBackendOptions,
} from "./internal/sqlite-backend.js";

export {
  ACTIVE_TIMELINE_RING_CAPACITY,
  ActiveTimelineRingBuffer,
  AgentTimeline,
  TimelineClosedError,
  TimelineProviderSwitchPendingError,
  TimelineRewindBoundaryError,
  TimelineRewindPendingError,
  TimelineRewindSegmentBoundaryError,
  TimelineRewindTargetError,
  type TimelineAppendResult,
  type TimelineChild,
  type TimelineCommit,
  type TimelineEntry,
  type TimelineHead,
  type TimelineImportResult,
  type TimelinePrompts,
  type TimelineIngestResult,
  type TimelineProviderSwitchCommit,
  type TimelineProviderSwitchIntent,
  type TimelineReconcileResult,
  type TimelineRetirement,
  type TimelineRetirementCommit,
  type TimelineRewindCompletion,
  type TimelineRewindIntent,
  type TimelineRewindVerdict,
  type TimelineRingFrame,
  type TimelineRingMetadata,
  type TimelineScope,
  type TimelineSeed,
} from "./internal/agent-timeline.js";
export {
  DEFAULT_TIMELINE_BLOB_DICT_VERSION,
  TIMELINE_BLOB_DICT_BYTES,
  TIMELINE_BLOB_DICT_MAGIC,
  createTimelineBlobDictionaryRegistry,
  loadBundledTimelineBlobDictionaries,
  resolveBundledTimelineBlobDictionaryPath,
  type TimelineBlobDictionaryRegistry,
  type TimelineBlobDictionaryRegistryInput,
} from "./internal/blob-dictionary.js";
export {
  DEFAULT_ZSTD_COMPRESSION_LEVEL,
  TIMELINE_BLOB_INLINE_THRESHOLD_BYTES,
  TIMELINE_BLOBS_TABLE_SQL,
  TimelineBlobCorruptionError,
  TimelineBlobStore,
  TimelineBlobUnknownDictionaryError,
  hashBlobPayload,
  shouldExternalizePayload,
  type InlineTimelinePayload,
  type StoredTimelineBlobRef,
  type TimelineBlobCorruptionReason,
  type TimelineBlobEncoding,
  type TimelineBlobGcOptions,
  type TimelineBlobGcResult,
  type TimelineBlobPutResult,
  type TimelineBlobReferenceColumn,
  type TimelineBlobStoreOptions,
} from "./internal/blob-store.js";
export {
  UnsupportedLegacyTimelineSchemaError,
  timelineSchema,
  type SqliteTimelineBackendOptions,
  type TimelineBlobGcCoordinatorOptions,
  type TimelineBlobGcRunOptions,
  type UnsupportedLegacyTimelineSchemaReason,
} from "./internal/sqlite-backend.js";
export { UnsupportedLegacyTimelineRowError } from "./internal/timeline-v3-codec.js";

/** The daemon's timeline, stored in the daemon database. Open the database with `timelineSchema`. */
export function createStoredAgentTimeline(
  database: DaemonDatabase,
  options?: SqliteTimelineBackendOptions,
): AgentTimeline {
  return new AgentTimeline(new SqliteTimelineBackend(database, options));
}
