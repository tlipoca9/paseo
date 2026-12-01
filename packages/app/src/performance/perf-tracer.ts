import {
  createPerfTracer,
  type PerfTraceHandle,
  type PerfTraceKind,
  type PerfTraceMetadata,
  type PerfTraceRecord,
  type PerfTracer,
  type StartPerfTraceOptions,
} from "@getpaseo/protocol/perf-tracer";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import { isElectronRuntime } from "@/desktop/host";

function forwardSlowTraceToDesktop(record: PerfTraceRecord): void {
  if (!isElectronRuntime()) {
    return;
  }
  void invokeDesktopCommand("perf_record_slow_trace", { record }).catch(() => undefined);
}

const rendererPerfTracer: PerfTracer = createPerfTracer({
  prefix: "renderer",
  onSlowTrace: forwardSlowTraceToDesktop,
});

if (typeof globalThis !== "undefined") {
  Reflect.set(globalThis, "__PASEO_PERF_TRACER__", rendererPerfTracer);
}

export function getRendererPerfTracer(): PerfTracer {
  return rendererPerfTracer;
}

export function startPerfTrace(
  kind: PerfTraceKind,
  options?: StartPerfTraceOptions,
): PerfTraceHandle {
  return rendererPerfTracer.startTrace(kind, options);
}

export function startSessionSwitchTrace(metadata?: PerfTraceMetadata): PerfTraceHandle {
  return rendererPerfTracer.startTrace("session_switch", { metadata });
}

export function startPanelOpenTrace(metadata?: PerfTraceMetadata): PerfTraceHandle {
  return rendererPerfTracer.startTrace("panel_open", { metadata });
}

/**
 * Records cold-boot Time to Interactive (from document navigation origin `0` to first
 * interactive paint). Persists to the slow-trace log only if TTI exceeds 350ms.
 */
export function recordColdBootInteractive(metadata?: PerfTraceMetadata): {
  readonly ttiMs: number;
  readonly slowRecord: PerfTraceRecord | null;
} {
  const ttiMs =
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : 0;
  if (typeof globalThis !== "undefined") {
    Reflect.set(globalThis, "__PASEO_TTI_MS__", Math.round(ttiMs * 1000) / 1000);
  }
  const slowRecord = rendererPerfTracer.recordCompletedTrace({
    kind: "cold_boot",
    totalDurationMs: ttiMs,
    spans: [
      {
        name: "renderer.first_interactive_paint",
        startOffsetMs: 0,
        durationMs: ttiMs,
      },
    ],
    metadata,
  });
  return { ttiMs, slowRecord };
}
