import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  computeExponentialBackoffMs,
  createPersistedJsonStore,
  createSingleflightGroup,
  evaluateSwrFreshness,
} from "./swr-cache.js";

function createTestLogger() {
  return {
    warn: vi.fn(),
    debug: vi.fn(),
  };
}

describe("evaluateSwrFreshness", () => {
  it("evaluates exclusive boundaries by default (catalog-cache semantics)", () => {
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 5_999,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
      }),
    ).toBe("fresh");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 6_000,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
      }),
    ).toBe("stale");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 10_999,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
      }),
    ).toBe("stale");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 11_000,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
      }),
    ).toBe("expired");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 999_999,
        freshWindowMs: 5_000,
        maxStaleMs: Number.POSITIVE_INFINITY,
      }),
    ).toBe("stale");
  });

  it("evaluates inclusive boundaries when inclusiveBoundary is true (git-swr semantics)", () => {
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 6_000,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
        inclusiveBoundary: true,
      }),
    ).toBe("fresh");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 11_000,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
        inclusiveBoundary: true,
      }),
    ).toBe("stale");
    expect(
      evaluateSwrFreshness({
        savedAtMs: 1_000,
        nowMs: 11_001,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
        inclusiveBoundary: true,
      }),
    ).toBe("expired");
  });

  it("clamps future clock skew to age 0 and expires invalid/NaN/negative timestamps", () => {
    expect(
      evaluateSwrFreshness({
        savedAtMs: 2_000,
        nowMs: 1_000,
        freshWindowMs: 5_000,
        maxStaleMs: 10_000,
      }),
    ).toBe("fresh");

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      expect(
        evaluateSwrFreshness({
          savedAtMs: bad,
          nowMs: 1_000,
          freshWindowMs: 5_000,
          maxStaleMs: 10_000,
        }),
      ).toBe("expired");
      expect(
        evaluateSwrFreshness({
          savedAtMs: 1_000,
          nowMs: bad,
          freshWindowMs: 5_000,
          maxStaleMs: 10_000,
        }),
      ).toBe("expired");
    }
  });
});

describe("createSingleflightGroup", () => {
  it("deduplicates concurrent in-flight callers and cleans up on resolve", async () => {
    const group = createSingleflightGroup<string, number>();
    let calls = 0;
    let resolveTask!: (value: number) => void;
    const taskPromise = new Promise<number>((resolve) => {
      resolveTask = resolve;
    });

    const p1 = group.run("k1", () => {
      calls += 1;
      return taskPromise;
    });
    const p2 = group.run("k1", () => {
      calls += 1;
      return Promise.resolve(999);
    });

    expect(calls).toBe(1);
    expect(group.has("k1")).toBe(true);
    expect(group.has("k2")).toBe(false);
    expect(group.inFlightCount()).toBe(1);

    resolveTask(42);
    await expect(Promise.all([p1, p2])).resolves.toEqual([42, 42]);
    expect(group.has("k1")).toBe(false);
    expect(group.inFlightCount()).toBe(0);
  });

  it("cleans up on async rejection and synchronous throw so subsequent calls retry", async () => {
    const group = createSingleflightGroup<string, string>();
    const boom = new Error("transient failure");

    await expect(
      group.run("k1", async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(group.has("k1")).toBe(false);
    expect(group.inFlightCount()).toBe(0);

    const syncError = new Error("sync failure");
    await expect(
      group.run("k1", () => {
        throw syncError;
      }),
    ).rejects.toBe(syncError);
    expect(group.has("k1")).toBe(false);
    expect(group.inFlightCount()).toBe(0);

    await expect(group.run("k1", async () => "recovered")).resolves.toBe("recovered");
  });
});

describe("computeExponentialBackoffMs", () => {
  it("scales exponentially from baseMs up to maxMs and returns 0 when failures <= 0", () => {
    expect(computeExponentialBackoffMs({ failures: 0, baseMs: 30_000, maxMs: 300_000 })).toBe(0);
    expect(computeExponentialBackoffMs({ failures: -2, baseMs: 30_000, maxMs: 300_000 })).toBe(0);
    expect(computeExponentialBackoffMs({ failures: 1, baseMs: 30_000, maxMs: 300_000 })).toBe(
      30_000,
    );
    expect(computeExponentialBackoffMs({ failures: 2, baseMs: 30_000, maxMs: 300_000 })).toBe(
      60_000,
    );
    expect(computeExponentialBackoffMs({ failures: 3, baseMs: 30_000, maxMs: 300_000 })).toBe(
      120_000,
    );
    expect(computeExponentialBackoffMs({ failures: 4, baseMs: 30_000, maxMs: 300_000 })).toBe(
      240_000,
    );
    expect(computeExponentialBackoffMs({ failures: 5, baseMs: 30_000, maxMs: 300_000 })).toBe(
      300_000,
    );
    expect(computeExponentialBackoffMs({ failures: 50, baseMs: 30_000, maxMs: 300_000 })).toBe(
      300_000,
    );
  });
});

describe("createPersistedJsonStore", () => {
  const SnapshotSchema = z.object({
    version: z.literal(1),
    entries: z.record(z.string(), z.string()),
  });
  type Snapshot = z.infer<typeof SnapshotSchema>;

  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-swr-cache-"));
  });
  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("preserves sibling disk keys on cold-start partial-key interleaving and writes 0o600", async () => {
    const filePath = path.join(directory, "cache.json");
    const diskInitial: Snapshot = { version: 1, entries: { A: "A_old", B: "B_disk" } };
    await fs.writeFile(filePath, JSON.stringify(diskInitial), { encoding: "utf8", mode: 0o644 });

    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    const memory = new Map<string, string>();
    const dirtyKeys = new Set<string>();
    const events: string[] = [];

    const hydratePromise = store.hydrate((loaded) => {
      events.push("mergeLoaded");
      if (!loaded) return;
      for (const [key, value] of Object.entries(loaded.entries)) {
        if (!dirtyKeys.has(key)) {
          memory.set(key, value);
        }
      }
    });

    // Mutate key A and schedule a write BEFORE hydrate() resolves.
    memory.set("A", "A_new");
    dirtyKeys.add("A");
    store.scheduleSave(() => {
      events.push("readSnapshot");
      return { version: 1, entries: Object.fromEntries(memory) };
    }, 0);

    await hydratePromise;
    await store.flush();

    expect(events).toEqual(["mergeLoaded", "readSnapshot"]);
    expect(Object.fromEntries(memory)).toEqual({ A: "A_new", B: "B_disk" });

    const persisted = JSON.parse(await fs.readFile(filePath, "utf8")) as Snapshot;
    expect(persisted).toEqual({ version: 1, entries: { A: "A_new", B: "B_disk" } });
    if (process.platform !== "win32") {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    }

    await store.dispose();
  });

  it("falls back to null on corrupt JSON and schema mismatch without deleting the file", async () => {
    const corruptPath = path.join(directory, "corrupt.json");
    await fs.writeFile(corruptPath, "{not valid json", "utf8");

    const logger = createTestLogger();
    const corruptStore = createPersistedJsonStore({
      filePath: corruptPath,
      schema: SnapshotSchema,
      logger,
    });

    const seen: Array<Snapshot | null> = [];
    await corruptStore.hydrate((snapshot) => seen.push(snapshot));
    expect(seen).toEqual([null]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(corruptPath, "utf8")).toBe("{not valid json");
    await corruptStore.dispose();

    const invalidSchemaPath = path.join(directory, "bad-schema.json");
    await fs.writeFile(invalidSchemaPath, JSON.stringify({ version: 99, entries: {} }), "utf8");
    const schemaLogger = createTestLogger();
    const schemaStore = createPersistedJsonStore({
      filePath: invalidSchemaPath,
      schema: SnapshotSchema,
      logger: schemaLogger,
    });

    const schemaSeen: Array<Snapshot | null> = [];
    await schemaStore.hydrate((snapshot) => schemaSeen.push(snapshot));
    expect(schemaSeen).toEqual([null]);
    expect(schemaLogger.warn).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(invalidSchemaPath, "utf8")).toBe(
      JSON.stringify({ version: 99, entries: {} }),
    );
    await schemaStore.dispose();
  });

  it("recovers the serialization tail cleanly after a failed write", async () => {
    const filePath = path.join(directory, "target.json");
    // Occupy target path with a directory so atomic rename fails deterministically.
    await fs.mkdir(filePath);

    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    await expect(store.save(() => ({ version: 1, entries: { a: "1" } }))).rejects.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Clear the conflicting directory; subsequent saves must succeed on the recovered tail.
    await fs.rmdir(filePath);
    await store.save(() => ({ version: 1, entries: { a: "2" } }));
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: 1,
      entries: { a: "2" },
    });

    await store.dispose();
  });

  it("coalesces debounced writes, flushes pending saves immediately, and ignores post-dispose writes", async () => {
    const filePath = path.join(directory, "coalesced.json");
    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    let readCount = 0;
    store.scheduleSave(() => {
      readCount += 1;
      return { version: 1, entries: { step: "1" } };
    }, 5_000);
    store.scheduleSave(() => {
      readCount += 1;
      return { version: 1, entries: { step: "2" } };
    }, 5_000);

    await store.flush();
    expect(readCount).toBe(1);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: 1,
      entries: { step: "2" },
    });

    // Pending debounced save cancelled by dispose() must not write.
    store.scheduleSave(() => {
      readCount += 1;
      return { version: 1, entries: { step: "cancelled" } };
    }, 5_000);
    await store.dispose();
    expect(readCount).toBe(1);

    // Post-dispose save() and scheduleSave() must be ignored.
    await store.save(() => {
      readCount += 1;
      return { version: 1, entries: { step: "after-dispose" } };
    });
    store.scheduleSave(() => {
      readCount += 1;
      return { version: 1, entries: { step: "after-dispose-scheduled" } };
    }, 0);
    await store.flush();
    expect(readCount).toBe(1);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: 1,
      entries: { step: "2" },
    });
  });

  it("awaits in-flight writes during dispose() before resolving", async () => {
    const filePath = path.join(directory, "inflight.json");
    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    const savePromise = store.save(() => ({ version: 1, entries: { ok: "yes" } }));
    await store.dispose();
    await savePromise;

    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: 1,
      entries: { ok: "yes" },
    });
  });

  it("treats hydrate() as one-time idempotent load and handles cold ENOENT without warning", async () => {
    const filePath = path.join(directory, "missing.json");
    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    let calls = 0;
    const p1 = store.hydrate((loaded) => {
      calls += 1;
      expect(loaded).toBeNull();
    });
    const p2 = store.hydrate(() => {
      calls += 1;
    });
    expect(p2).toBe(p1);
    await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(logger.warn).not.toHaveBeenCalled();

    await store.dispose();
  });

  it("allows debounced scheduleSave timer to fire on its own and recover from write failure", async () => {
    const filePath = path.join(directory, "debounced.json");
    await fs.mkdir(filePath);
    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    let resolveFirstAttempt!: () => void;
    const firstAttempt = new Promise<void>((resolve) => {
      resolveFirstAttempt = resolve;
    });
    store.scheduleSave(() => {
      resolveFirstAttempt();
      return { version: 1, entries: { fail: "1" } };
    }, 0);
    await firstAttempt;
    await store.flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await fs.rmdir(filePath);
    let resolveSecondAttempt!: () => void;
    const secondAttempt = new Promise<void>((resolve) => {
      resolveSecondAttempt = resolve;
    });
    store.scheduleSave(() => {
      resolveSecondAttempt();
      return { version: 1, entries: { ok: "2" } };
    }, 0);
    await secondAttempt;
    await store.flush();
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: 1,
      entries: { ok: "2" },
    });

    await store.dispose();
  });

  it("propagates readSnapshot() error through flush() after hydration and recovers tail", async () => {
    const filePath = path.join(directory, "flush-throw.json");
    await fs.writeFile(filePath, JSON.stringify({ version: 1, entries: { B: "disk" } }), "utf8");
    const logger = createTestLogger();
    const store = createPersistedJsonStore({
      filePath,
      schema: SnapshotSchema,
      logger,
    });

    const boom = new Error("snapshot boom");
    const hydratePromise = store.hydrate(() => undefined);
    store.scheduleSave(() => {
      throw boom;
    }, 5_000);

    await expect(store.flush()).rejects.toBe(boom);
    await hydratePromise;
    expect(logger.warn).toHaveBeenCalledTimes(1);

    await store.save(() => ({ version: 1, entries: { B: "recovered" } }));
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: 1,
      entries: { B: "recovered" },
    });

    await store.dispose();
  });
});
