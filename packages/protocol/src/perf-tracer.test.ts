import { describe, expect, it } from "vitest";
import {
  createPerfTracer,
  DEFAULT_PERF_TRACE_THRESHOLDS_MS,
  formatSlowTraceJsonl,
  type PerfTraceRecord,
} from "./perf-tracer.js";

describe("PerfTracer", () => {
  it("exposes default slow thresholds for session_switch, panel_open, and cold_boot", () => {
    expect(DEFAULT_PERF_TRACE_THRESHOLDS_MS).toEqual({
      session_switch: 50,
      panel_open: 100,
      cold_boot: 350,
    });
  });

  it("emits zero slow traces at or below threshold and writes only traces above threshold", () => {
    let clock = 1_000;
    const emitted: PerfTraceRecord[] = [];
    const tracer = createPerfTracer({
      now: () => clock,
      wallClock: () => 1_700_000_000_000 + clock,
      prefix: "paseo",
      onSlowTrace: (record) => emitted.push(record),
    });

    // Fast session switch (50ms == threshold -> not slow).
    const fastSwitch = tracer.startTrace("session_switch", { metadata: { agentId: "a1" } });
    expect(fastSwitch.traceId).toBe("paseo-1");
    const s1 = fastSwitch.startSpan("daemon.sqlite");
    clock += 12;
    s1.end();
    clock += 38;
    expect(fastSwitch.finish()).toBeNull();
    expect(emitted).toHaveLength(0);
    expect(tracer.getSlowTraces()).toHaveLength(0);

    // Slow session switch (51ms > 50ms -> recorded and emitted).
    const slowSwitch = tracer.startTrace("session_switch", { metadata: { agentId: "a2" } });
    expect(slowSwitch.traceId).toBe("paseo-2");
    const ipcSpan = slowSwitch.startSpan("messageport.uds");
    clock += 8;
    ipcSpan.end();
    const dbSpan = slowSwitch.startSpan("daemon.sqlite");
    clock += 29;
    dbSpan.end();
    const paintSpan = slowSwitch.startSpan("renderer.paint");
    clock += 14;
    paintSpan.end();
    const slowRecord = slowSwitch.finish({ rows: 120 });

    expect(slowRecord).not.toBeNull();
    expect(slowRecord?.traceId).toBe("paseo-2");
    expect(slowRecord?.totalDurationMs).toBe(51);
    expect(slowRecord?.thresholdMs).toBe(50);
    expect(slowRecord?.spans.map((span) => span.name)).toEqual([
      "messageport.uds",
      "daemon.sqlite",
      "renderer.paint",
    ]);
    expect(emitted).toHaveLength(1);
    expect(JSON.parse(formatSlowTraceJsonl(slowRecord!))).toEqual(slowRecord);
  });

  it("bounds the in-memory slow-trace ring buffer to ringCapacity", () => {
    const tracer = createPerfTracer({ ringCapacity: 3 });
    for (let i = 1; i <= 5; i += 1) {
      tracer.recordCompletedTrace({
        kind: "panel_open",
        totalDurationMs: 100 + i,
      });
    }
    const retained = tracer.getSlowTraces();
    expect(retained).toHaveLength(3);
    expect(retained.map((entry) => entry.traceId)).toEqual(["trace-3", "trace-4", "trace-5"]);
  });

  it("enforces cold_boot 350ms threshold accurately", () => {
    const emitted: PerfTraceRecord[] = [];
    const tracer = createPerfTracer({ onSlowTrace: (record) => emitted.push(record) });

    expect(tracer.recordCompletedTrace({ kind: "cold_boot", totalDurationMs: 349.9 })).toBeNull();
    expect(tracer.recordCompletedTrace({ kind: "cold_boot", totalDurationMs: 350 })).toBeNull();
    const slow = tracer.recordCompletedTrace({ kind: "cold_boot", totalDurationMs: 350.5 });
    expect(slow).not.toBeNull();
    expect(emitted).toHaveLength(1);
  });
});
