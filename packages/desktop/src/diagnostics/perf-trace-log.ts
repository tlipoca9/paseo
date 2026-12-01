import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import {
  formatSlowTraceJsonl,
  isSlowPerfTraceRecord,
  type PerfTraceRecord,
} from "@getpaseo/protocol/perf-tracer";

export const DEFAULT_PERF_SLOW_TRACE_MAX_BYTES = 10 * 1024 * 1024;

export interface PerfSlowTraceWriterOptions {
  readonly logPath: string;
  readonly maxBytes?: number;
}

export interface PerfSlowTraceWriter {
  readonly logPath: string;
  writeIfSlow(record: PerfTraceRecord): Promise<boolean>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parsePerfTraceRecord(raw: unknown): PerfTraceRecord | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.traceId !== "string" ||
    typeof raw.kind !== "string" ||
    typeof raw.startedAt !== "string" ||
    typeof raw.totalDurationMs !== "number" ||
    typeof raw.thresholdMs !== "number" ||
    !Array.isArray(raw.spans)
  ) {
    return null;
  }
  return raw as unknown as PerfTraceRecord;
}

/**
 * Threshold-gated JSONL writer for slow performance traces.
 * Performs zero filesystem operations (not even directory creation) unless a trace
 * strictly exceeds its configured slow threshold.
 */
export function createPerfSlowTraceWriter(
  options: PerfSlowTraceWriterOptions,
): PerfSlowTraceWriter {
  const maxBytes = Math.max(
    1024,
    Math.floor(options.maxBytes ?? DEFAULT_PERF_SLOW_TRACE_MAX_BYTES),
  );
  let writeChain = Promise.resolve();

  return {
    logPath: options.logPath,
    async writeIfSlow(record) {
      if (!isSlowPerfTraceRecord(record)) {
        return false;
      }
      const line = `${formatSlowTraceJsonl(record)}\n`;
      const task = writeChain.then(async () => {
        await mkdir(path.dirname(options.logPath), { recursive: true });
        try {
          const info = await stat(options.logPath);
          if (info.size >= maxBytes) {
            await rename(options.logPath, `${options.logPath}.1`);
          }
        } catch {
          // File does not exist yet.
        }
        await appendFile(options.logPath, line, "utf8");
        return undefined;
      });
      writeChain = task.catch(() => undefined);
      await task;
      return true;
    },
  };
}
