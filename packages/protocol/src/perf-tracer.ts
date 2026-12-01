export type PerfTraceKind = "session_switch" | "panel_open" | "cold_boot" | (string & {});

export const DEFAULT_PERF_TRACE_THRESHOLDS_MS = Object.freeze({
  session_switch: 50,
  panel_open: 100,
  cold_boot: 350,
} as const);

export const DEFAULT_PERF_TRACE_FALLBACK_THRESHOLD_MS = 100;
export const DEFAULT_PERF_TRACE_RING_CAPACITY = 128;

export type PerfTraceMetadataValue = string | number | boolean | null;
export type PerfTraceMetadata = Readonly<Record<string, PerfTraceMetadataValue>>;

export interface PerfTraceSpan {
  readonly name: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly metadata?: PerfTraceMetadata;
}

export interface PerfTraceRecord {
  readonly traceId: string;
  readonly kind: PerfTraceKind;
  readonly startedAt: string;
  readonly totalDurationMs: number;
  readonly thresholdMs: number;
  readonly spans: readonly PerfTraceSpan[];
  readonly metadata?: PerfTraceMetadata;
}

export interface PerfTraceSpanHandle {
  end(metadata?: PerfTraceMetadata): PerfTraceSpan;
}

export interface PerfTraceHandle {
  readonly traceId: string;
  readonly kind: PerfTraceKind;
  readonly thresholdMs: number;
  startSpan(name: string, metadata?: PerfTraceMetadata): PerfTraceSpanHandle;
  recordSpan(name: string, durationMs: number, metadata?: PerfTraceMetadata): PerfTraceSpan;
  finish(metadata?: PerfTraceMetadata): PerfTraceRecord | null;
}

export interface StartPerfTraceOptions {
  readonly traceId?: string;
  readonly thresholdMs?: number;
  readonly startedAtMs?: number;
  readonly metadata?: PerfTraceMetadata;
}

export interface CreatePerfTracerOptions {
  readonly now?: () => number;
  readonly wallClock?: () => number;
  readonly prefix?: string;
  readonly thresholdsMs?: Readonly<Record<string, number>>;
  readonly ringCapacity?: number;
  readonly onSlowTrace?: (record: PerfTraceRecord) => void;
}

export interface PerfTracer {
  nextTraceId(): string;
  resolveThresholdMs(kind: PerfTraceKind, overrideMs?: number): number;
  startTrace(kind: PerfTraceKind, options?: StartPerfTraceOptions): PerfTraceHandle;
  recordCompletedTrace(input: {
    readonly traceId?: string;
    readonly kind: PerfTraceKind;
    readonly totalDurationMs: number;
    readonly thresholdMs?: number;
    readonly startedAt?: string;
    readonly spans?: readonly PerfTraceSpan[];
    readonly metadata?: PerfTraceMetadata;
  }): PerfTraceRecord | null;
  getSlowTraces(): readonly PerfTraceRecord[];
  clearSlowTraces(): void;
}

function roundMs(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function isSlowPerfTraceRecord(record: PerfTraceRecord): boolean {
  return (
    Number.isFinite(record.totalDurationMs) &&
    Number.isFinite(record.thresholdMs) &&
    record.totalDurationMs > record.thresholdMs
  );
}

export function formatSlowTraceJsonl(record: PerfTraceRecord): string {
  return JSON.stringify(record);
}

/**
 * Lightweight monotonic trace ID & threshold-gated slow trace recorder.
 * Fast interactions produce zero slow-trace callbacks and zero disk I/O; only traces
 * strictly exceeding their kind threshold are retained in the ring buffer and forwarded
 * to `onSlowTrace`.
 */
export function createPerfTracer(options: CreatePerfTracerOptions = {}): PerfTracer {
  const now = options.now ?? defaultNow;
  const wallClock = options.wallClock ?? Date.now;
  const prefix = options.prefix ?? "trace";
  const ringCapacity = Math.max(
    1,
    Math.floor(options.ringCapacity ?? DEFAULT_PERF_TRACE_RING_CAPACITY),
  );
  const thresholds: Record<string, number> = {
    ...DEFAULT_PERF_TRACE_THRESHOLDS_MS,
    ...options.thresholdsMs,
  };

  let sequence = 0;
  const ring: PerfTraceRecord[] = [];

  const nextTraceId = (): string => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };

  const resolveThresholdMs = (kind: PerfTraceKind, overrideMs?: number): number => {
    if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs >= 0) {
      return overrideMs;
    }
    const configured = thresholds[kind];
    if (configured !== undefined && Number.isFinite(configured) && configured >= 0) {
      return configured;
    }
    return DEFAULT_PERF_TRACE_FALLBACK_THRESHOLD_MS;
  };

  const commitIfSlow = (record: PerfTraceRecord): PerfTraceRecord | null => {
    if (!isSlowPerfTraceRecord(record)) {
      return null;
    }
    if (ring.length >= ringCapacity) {
      ring.shift();
    }
    ring.push(record);
    options.onSlowTrace?.(record);
    return record;
  };

  return {
    nextTraceId,
    resolveThresholdMs,

    startTrace(kind, startOptions = {}) {
      const traceId = startOptions.traceId ?? nextTraceId();
      const thresholdMs = resolveThresholdMs(kind, startOptions.thresholdMs);
      const originNow = startOptions.startedAtMs ?? now();
      const startedAtIso = new Date(wallClock()).toISOString();
      const spans: PerfTraceSpan[] = [];
      let finished = false;

      return {
        traceId,
        kind,
        thresholdMs,

        startSpan(name, spanMetadata) {
          const spanStart = now();
          let endedSpan: PerfTraceSpan | null = null;
          return {
            end(endMetadata) {
              if (endedSpan) {
                return endedSpan;
              }
              const durationMs = roundMs(now() - spanStart);
              const merged =
                spanMetadata || endMetadata
                  ? Object.freeze({ ...spanMetadata, ...endMetadata })
                  : undefined;
              endedSpan = Object.freeze({
                name,
                startOffsetMs: roundMs(spanStart - originNow),
                durationMs,
                ...(merged ? { metadata: merged } : {}),
              });
              if (!finished) {
                spans.push(endedSpan);
              }
              return endedSpan;
            },
          };
        },

        recordSpan(name, durationMs, spanMetadata) {
          const span: PerfTraceSpan = Object.freeze({
            name,
            startOffsetMs: roundMs(now() - originNow),
            durationMs: roundMs(durationMs),
            ...(spanMetadata ? { metadata: Object.freeze({ ...spanMetadata }) } : {}),
          });
          if (!finished) {
            spans.push(span);
          }
          return span;
        },

        finish(finishMetadata) {
          if (finished) {
            return null;
          }
          finished = true;
          const totalDurationMs = roundMs(now() - originNow);
          const mergedMetadata =
            startOptions.metadata || finishMetadata
              ? Object.freeze({ ...startOptions.metadata, ...finishMetadata })
              : undefined;
          const record: PerfTraceRecord = Object.freeze({
            traceId,
            kind,
            startedAt: startedAtIso,
            totalDurationMs,
            thresholdMs,
            spans: Object.freeze([...spans]),
            ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
          });
          return commitIfSlow(record);
        },
      };
    },

    recordCompletedTrace(input) {
      const traceId = input.traceId ?? nextTraceId();
      const thresholdMs = resolveThresholdMs(input.kind, input.thresholdMs);
      const record: PerfTraceRecord = Object.freeze({
        traceId,
        kind: input.kind,
        startedAt: input.startedAt ?? new Date(wallClock()).toISOString(),
        totalDurationMs: roundMs(input.totalDurationMs),
        thresholdMs,
        spans: Object.freeze([...(input.spans ?? [])]),
        ...(input.metadata ? { metadata: Object.freeze({ ...input.metadata }) } : {}),
      });
      return commitIfSlow(record);
    },

    getSlowTraces() {
      return [...ring];
    },

    clearSlowTraces() {
      ring.length = 0;
    },
  };
}
