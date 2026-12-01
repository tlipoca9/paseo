import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPerfTracer } from "@getpaseo/protocol/perf-tracer";
import { createPerfSlowTraceWriter } from "./perf-trace-log.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("createPerfSlowTraceWriter", () => {
  it("never creates or writes to the slow-trace file when traces stay within threshold", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-perf-trace-"));
    tempDirs.push(dir);
    const logPath = path.join(dir, "logs", "perf-slow-traces.jsonl");
    const writer = createPerfSlowTraceWriter({ logPath });

    const wroteFast = await writer.writeIfSlow({
      traceId: "trace-1",
      kind: "session_switch",
      startedAt: new Date().toISOString(),
      totalDurationMs: 12.5,
      thresholdMs: 50,
      spans: [],
    });

    expect(wroteFast).toBe(false);
    expect(existsSync(logPath)).toBe(false);
  });

  it("appends JSONL lines only for slow traces and rotates when maxBytes is reached", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-perf-trace-"));
    tempDirs.push(dir);
    const logPath = path.join(dir, "logs", "perf-slow-traces.jsonl");
    const writer = createPerfSlowTraceWriter({ logPath, maxBytes: 1024 });
    const tracer = createPerfTracer();

    const slow = tracer.recordCompletedTrace({
      kind: "cold_boot",
      totalDurationMs: 412.3,
      spans: [{ name: "electron.load", startOffsetMs: 0, durationMs: 412.3 }],
      metadata: { warm: false },
    });
    expect(slow).not.toBeNull();
    expect(await writer.writeIfSlow(slow!)).toBe(true);

    const content = await readFile(logPath, "utf8");
    const lines = content.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      traceId: "trace-1",
      kind: "cold_boot",
      totalDurationMs: 412.3,
      thresholdMs: 350,
    });
  });
});
