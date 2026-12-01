import { performance } from "node:perf_hooks";
import { expect, onTestFinished, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  computeWarmPoolBackoffMs,
  computeWarmShellFingerprint,
  createWarmProviderPool,
  DEFAULT_WARM_POOL_PROVIDERS,
  hasCustomLaunchEnv,
  normalizeWarmPoolProviders,
  type WarmProviderAdapter,
  type WarmShellHandle,
} from "./warm-provider-pool.js";

interface FakeShellPayload {
  id: number;
  provider: string;
}

interface FakeShellControl {
  id: number;
  payload: FakeShellPayload;
  fingerprint: string;
  disposed: boolean;
  healthy: boolean;
  triggerCrash(reason: string): void;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function createFakeClock() {
  let current = 1_000;
  let nextTimerId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  return {
    now: () => current,
    scheduleTimeout: (callback: () => void, delayMs: number) => {
      const id = nextTimerId++;
      timers.set(id, { runAt: current + delayMs, callback });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms: number) {
      current += ms;
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.runAt <= current) {
          timers.delete(id);
          entry.callback();
        }
      }
    },
    pendingTimerCount: () => timers.size,
  };
}

function createFakeAdapter(provider: string, initialFingerprint: string) {
  let nextId = 1;
  let fingerprint = initialFingerprint;
  const created: FakeShellControl[] = [];
  const spawnGates: Array<ReturnType<typeof deferred<void>>> = [];
  const spawnErrors: Array<Error | null> = [];
  let spawnCalls = 0;

  function makeHandle(id: number, fp: string): WarmShellHandle<FakeShellPayload> {
    const exitListeners = new Set<(reason: string) => void>();
    const control: FakeShellControl = {
      id,
      payload: { id, provider },
      fingerprint: fp,
      disposed: false,
      healthy: true,
      triggerCrash(reason: string) {
        control.healthy = false;
        for (const listener of Array.from(exitListeners)) {
          listener(reason);
        }
      },
    };
    created.push(control);
    return {
      payload: control.payload,
      fingerprint: fp,
      isHealthy: () => control.healthy && !control.disposed,
      onUnexpectedExit(listener) {
        exitListeners.add(listener);
        return () => {
          exitListeners.delete(listener);
        };
      },
      async dispose() {
        control.disposed = true;
        control.healthy = false;
        exitListeners.clear();
      },
    };
  }

  const adapter: WarmProviderAdapter<FakeShellPayload> = {
    provider,
    async spawnWarmShell(signal: AbortSignal) {
      spawnCalls++;
      const gate = spawnGates.shift();
      const failure = spawnErrors.shift();
      if (gate) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const onAbort = () => reject(new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          void gate.promise.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
            return undefined;
          });
        });
      }
      if (failure) {
        throw failure;
      }
      const id = nextId++;
      return makeHandle(id, fingerprint);
    },
  };

  return {
    adapter,
    created,
    get spawnCalls() {
      return spawnCalls;
    },
    setFingerprint(next: string) {
      fingerprint = next;
    },
    enqueueGate() {
      const gate = deferred<void>();
      spawnGates.push(gate);
      return gate;
    },
    enqueueError(error: Error) {
      spawnErrors.push(error);
    },
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

test("default pool warms cursor and codex, hands off in O(1), replenishes asynchronously, and never blocks a second concurrent claim", async () => {
  expect(DEFAULT_WARM_POOL_PROVIDERS).toEqual(["cursor", "codex"]);
  const clock = createFakeClock();
  const pool = createWarmProviderPool<FakeShellPayload>({
    logger: createTestLogger(),
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
  });
  onTestFinished(() => pool.shutdown());

  const cursorFp = computeWarmShellFingerprint({
    provider: "cursor",
    command: "/usr/local/bin/cursor-agent",
    args: ["acp"],
    binaryFingerprint: "100:2048",
    env: { PATH: "/usr/local/bin" },
  });
  const codexFp = computeWarmShellFingerprint({
    provider: "codex",
    command: "/usr/local/bin/codex",
    args: ["app-server"],
    binaryFingerprint: "200:4096",
    env: { PATH: "/usr/local/bin" },
  });

  const cursorFake = createFakeAdapter("cursor", cursorFp);
  const codexFake = createFakeAdapter("codex", codexFp);

  pool.registerProvider(cursorFake.adapter);
  pool.registerProvider(codexFake.adapter);
  pool.warmConfiguredProviders();
  await flushMicrotasks();

  expect(cursorFake.spawnCalls).toBe(1);
  expect(codexFake.spawnCalls).toBe(1);
  expect(pool.getStats().slots.cursor?.state).toBe("ready");
  expect(pool.getStats().slots.codex?.state).toBe("ready");

  // Gate the replenishment shell so we can verify non-blocking handoff + second claim miss.
  const replenishGate = cursorFake.enqueueGate();

  const startedAt = performance.now();
  const first = pool.claim({
    provider: "cursor",
    fingerprint: cursorFp,
  });
  const elapsedMs = performance.now() - startedAt;

  expect(first).toEqual({ id: 1, provider: "cursor" });
  expect(elapsedMs).toBeLessThan(30);

  // Second concurrent claim before replenishment finishes returns null immediately.
  const second = pool.claim({
    provider: "cursor",
    fingerprint: cursorFp,
  });
  expect(second).toBeNull();
  expect(pool.getStats().slots.cursor?.state).toBe("warming");
  expect(pool.getStats().slots.cursor?.hits).toBe(1);
  expect(pool.getStats().slots.cursor?.misses).toBe(1);

  replenishGate.resolve();
  await flushMicrotasks();

  expect(cursorFake.spawnCalls).toBe(2);
  expect(pool.getStats().slots.cursor?.state).toBe("ready");
  const third = pool.claim({
    provider: "cursor",
    fingerprint: cursorFp,
  });
  expect(third).toEqual({ id: 2, provider: "cursor" });
});

test.each([
  {
    name: "binary fingerprint mismatch",
    requestOverride: { binaryFingerprint: "999:999" },
  },
  {
    name: "provider version mismatch",
    requestOverride: { providerVersion: "2.0.0" },
  },
  {
    name: "command mismatch",
    requestOverride: { command: "/opt/cursor-agent" },
  },
  {
    name: "args mismatch",
    requestOverride: { args: ["acp", "--experimental"] as const },
  },
  {
    name: "launch env mismatch",
    requestOverride: { env: { PATH: "/usr/local/bin", CURSOR_PROFILE: "alt" } },
  },
  {
    name: "extra config mismatch",
    requestOverride: { extra: { clientCapabilities: { terminal: false } } },
  },
])(
  "fingerprint mismatch ($name) misses, evicts stale shell, and replenishes",
  async ({ requestOverride }) => {
    const clock = createFakeClock();
    const pool = createWarmProviderPool<FakeShellPayload>({
      logger: createTestLogger(),
      now: clock.now,
      scheduleTimeout: clock.scheduleTimeout,
      providers: ["cursor"],
    });
    onTestFinished(() => pool.shutdown());

    const baseInput = {
      provider: "cursor",
      command: "/usr/local/bin/cursor-agent",
      args: ["acp"] as const,
      binaryFingerprint: "100:2048",
      providerVersion: "1.0.0",
      env: { PATH: "/usr/local/bin" },
      extra: { clientCapabilities: { terminal: true } },
    };
    const baseFp = computeWarmShellFingerprint(baseInput);
    const mismatchedFp = computeWarmShellFingerprint({
      ...baseInput,
      ...requestOverride,
    });
    expect(mismatchedFp).not.toBe(baseFp);

    const fake = createFakeAdapter("cursor", baseFp);
    pool.registerProvider(fake.adapter);
    pool.warmConfiguredProviders();
    await flushMicrotasks();

    expect(fake.created).toHaveLength(1);
    const firstShell = fake.created[0]!;
    expect(firstShell.disposed).toBe(false);

    fake.setFingerprint(mismatchedFp);
    const claimed = pool.claim({ provider: "cursor", fingerprint: mismatchedFp });
    expect(claimed).toBeNull();
    await flushMicrotasks();

    expect(firstShell.disposed).toBe(true);
    expect(fake.spawnCalls).toBe(2);
    expect(pool.getStats().slots.cursor?.evictions).toBe(1);
    expect(pool.getStats().slots.cursor?.state).toBe("ready");

    // Next claim with the updated fingerprint hits the replenished shell.
    expect(pool.claim({ provider: "cursor", fingerprint: mismatchedFp })).toEqual({
      id: 2,
      provider: "cursor",
    });
  },
);

test("session identity env keys do not perturb fingerprint or count as custom launch env", () => {
  expect(hasCustomLaunchEnv(undefined)).toBe(false);
  expect(
    hasCustomLaunchEnv({
      PASEO_AGENT_ID: "agent-1",
      PASEO_AGENT_CWD: "/repo/a",
      PASEO_WORKSPACE_ID: "ws-1",
    }),
  ).toBe(false);
  expect(
    hasCustomLaunchEnv({
      PASEO_AGENT_ID: "agent-1",
      CUSTOM_SECRET: "token",
    }),
  ).toBe(true);

  const fpA = computeWarmShellFingerprint({
    provider: "codex",
    command: "/usr/local/bin/codex",
    args: ["app-server"],
    env: { PATH: "/usr/local/bin", PASEO_AGENT_ID: "agent-a", PASEO_AGENT_CWD: "/repo/a" },
  });
  const fpB = computeWarmShellFingerprint({
    provider: "codex",
    command: "/usr/local/bin/codex",
    args: ["app-server"],
    env: {
      PATH: "/usr/local/bin",
      PASEO_AGENT_ID: "agent-b",
      PASEO_AGENT_CWD: "/repo/b",
      PASEO_WORKSPACE_ID: "ws-b",
    },
  });
  expect(fpA).toBe(fpB);
});

test.each([
  {
    name: "launchWrap",
    requestExtra: { wrap: ["/usr/bin/env", "sandbox"] as const },
  },
  {
    name: "custom launch env",
    requestExtra: { hasCustomLaunchEnv: true },
  },
])(
  "fail-closed bypass on $name returns null and leaves ready warm shell untouched",
  async ({ requestExtra }) => {
    const clock = createFakeClock();
    const pool = createWarmProviderPool<FakeShellPayload>({
      logger: createTestLogger(),
      now: clock.now,
      scheduleTimeout: clock.scheduleTimeout,
      providers: ["cursor"],
    });
    onTestFinished(() => pool.shutdown());

    const fp = computeWarmShellFingerprint({
      provider: "cursor",
      command: "/usr/local/bin/cursor-agent",
      args: ["acp"],
      env: { PATH: "/usr/local/bin" },
    });
    const fake = createFakeAdapter("cursor", fp);
    pool.registerProvider(fake.adapter);
    pool.warmConfiguredProviders();
    await flushMicrotasks();

    const bypassed = pool.claim({
      provider: "cursor",
      fingerprint: fp,
      ...requestExtra,
    });
    expect(bypassed).toBeNull();
    expect(fake.created[0]?.disposed).toBe(false);
    expect(pool.getStats().slots.cursor?.bypasses).toBe(1);
    expect(pool.getStats().slots.cursor?.state).toBe("ready");

    // Subsequent clean session still receives the untouched warm shell.
    expect(pool.claim({ provider: "cursor", fingerprint: fp })).toEqual({
      id: 1,
      provider: "cursor",
    });
  },
);

test("crashed warm shell is evicted, disposed, and rebuilt with exponential backoff", async () => {
  expect(computeWarmPoolBackoffMs(1, 2_000, 300_000)).toBe(2_000);
  expect(computeWarmPoolBackoffMs(2, 2_000, 300_000)).toBe(4_000);
  expect(computeWarmPoolBackoffMs(3, 2_000, 300_000)).toBe(8_000);

  const clock = createFakeClock();
  const pool = createWarmProviderPool<FakeShellPayload>({
    logger: createTestLogger(),
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    providers: ["codex"],
    baseBackoffMs: 2_000,
    maxBackoffMs: 30_000,
  });
  onTestFinished(() => pool.shutdown());

  const fp = computeWarmShellFingerprint({
    provider: "codex",
    command: "/usr/local/bin/codex",
    args: ["app-server"],
    env: { PATH: "/usr/local/bin" },
  });
  const fake = createFakeAdapter("codex", fp);
  pool.registerProvider(fake.adapter);
  pool.warmConfiguredProviders();
  await flushMicrotasks();

  expect(pool.getStats().slots.codex?.state).toBe("ready");
  const firstShell = fake.created[0]!;

  // Crash #1 while parked -> backoff 2s. Queue a spawn failure for retry #1 -> backoff 4s.
  fake.enqueueError(new Error("codex init crash"));
  firstShell.triggerCrash("SIGSEGV");
  await flushMicrotasks();

  expect(firstShell.disposed).toBe(true);
  expect(pool.getStats().slots.codex?.state).toBe("idle");
  expect(pool.getStats().slots.codex?.crashes).toBe(1);
  expect(pool.getStats().slots.codex?.consecutiveFailures).toBe(1);
  expect(pool.getStats().slots.codex?.nextRetryAt).toBe(clock.now() + 2_000);

  // Claims during backoff miss transparently without respawning early.
  expect(pool.claim({ provider: "codex", fingerprint: fp })).toBeNull();
  expect(fake.spawnCalls).toBe(1);

  // Advance 2s -> retry #1 runs and throws -> consecutiveFailures = 2, backoff = 4s.
  clock.advance(2_000);
  await flushMicrotasks();
  expect(fake.spawnCalls).toBe(2);
  expect(pool.getStats().slots.codex?.consecutiveFailures).toBe(2);
  expect(pool.getStats().slots.codex?.nextRetryAt).toBe(clock.now() + 4_000);

  // Advance 3_999ms -> still in backoff.
  clock.advance(3_999);
  await flushMicrotasks();
  expect(fake.spawnCalls).toBe(2);

  // Advance 1ms -> retry #2 succeeds -> ready and consecutiveFailures reset to 0.
  clock.advance(1);
  await flushMicrotasks();
  expect(fake.spawnCalls).toBe(3);
  expect(pool.getStats().slots.codex?.state).toBe("ready");
  expect(pool.getStats().slots.codex?.consecutiveFailures).toBe(0);
  expect(pool.claim({ provider: "codex", fingerprint: fp })).toEqual({
    id: 2,
    provider: "codex",
  });
});

test("live configure and invalidate dispose removed slots and warm added providers", async () => {
  expect(normalizeWarmPoolProviders([" cursor ", "codex", "cursor", ""])).toEqual([
    "cursor",
    "codex",
  ]);
  const clock = createFakeClock();
  const pool = createWarmProviderPool<FakeShellPayload>({
    logger: createTestLogger(),
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    providers: ["cursor"],
  });
  onTestFinished(() => pool.shutdown());

  const cursorFp = computeWarmShellFingerprint({
    provider: "cursor",
    command: "cursor-agent",
    args: ["acp"],
    env: {},
  });
  const codexFp = computeWarmShellFingerprint({
    provider: "codex",
    command: "codex",
    args: ["app-server"],
    env: {},
  });

  const cursorFake = createFakeAdapter("cursor", cursorFp);
  const codexFake = createFakeAdapter("codex", codexFp);
  pool.registerProvider(cursorFake.adapter);
  pool.registerProvider(codexFake.adapter);
  pool.warmConfiguredProviders();
  await flushMicrotasks();

  expect(cursorFake.created).toHaveLength(1);
  expect(codexFake.created).toHaveLength(0);

  // Switch configured providers from ["cursor"] -> ["codex"].
  await pool.configure({ providers: ["codex"] });
  await flushMicrotasks();
  expect(cursorFake.created[0]?.disposed).toBe(true);
  expect(codexFake.created).toHaveLength(1);
  expect(pool.getStats().slots.codex?.state).toBe("ready");

  // Disable pool completely -> codex shell disposed.
  await pool.configure({ enabled: false });
  expect(codexFake.created[0]?.disposed).toBe(true);
  expect(pool.claim({ provider: "codex", fingerprint: codexFp })).toBeNull();
});

test("shutdown aborts in-flight warmups, disposes ready shells, cancels retry timers, and leaves zero orphans", async () => {
  const clock = createFakeClock();
  const pool = createWarmProviderPool<FakeShellPayload>({
    logger: createTestLogger(),
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    providers: ["cursor", "codex"],
  });

  const cursorFp = computeWarmShellFingerprint({
    provider: "cursor",
    command: "cursor-agent",
    args: ["acp"],
    env: {},
  });
  const codexFp = computeWarmShellFingerprint({
    provider: "codex",
    command: "codex",
    args: ["app-server"],
    env: {},
  });

  const cursorFake = createFakeAdapter("cursor", cursorFp);
  const codexFake = createFakeAdapter("codex", codexFp);
  const codexGate = codexFake.enqueueGate();

  pool.registerProvider(cursorFake.adapter);
  pool.registerProvider(codexFake.adapter);
  pool.warmConfiguredProviders();
  await flushMicrotasks();

  expect(pool.getStats().slots.cursor?.state).toBe("ready");
  expect(pool.getStats().slots.codex?.state).toBe("warming");

  await pool.shutdown();

  expect(cursorFake.created[0]?.disposed).toBe(true);
  expect(pool.getStats().slots.cursor?.state).toBe("disposed");
  expect(pool.getStats().slots.codex?.state).toBe("disposed");
  expect(clock.pendingTimerCount()).toBe(0);

  // Even if the aborted spawn resolves late, no shell is installed or leaked.
  codexGate.resolve();
  await flushMicrotasks();
  expect(codexFake.created).toHaveLength(0);
  expect(pool.claim({ provider: "cursor", fingerprint: cursorFp })).toBeNull();
  pool.warmProvider("cursor");
  await flushMicrotasks();
  expect(cursorFake.spawnCalls).toBe(1);
});

test("shutdown disposes a warm shell whose spawn resolves after shutdown begins", async () => {
  const clock = createFakeClock();
  const pool = createWarmProviderPool<FakeShellPayload>({
    logger: createTestLogger(),
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    providers: ["cursor"],
  });

  const fp = computeWarmShellFingerprint({
    provider: "cursor",
    command: "cursor-agent",
    args: ["acp"],
    env: {},
  });
  const gate = deferred<void>();
  let disposed = false;

  pool.registerProvider({
    provider: "cursor",
    async spawnWarmShell() {
      await gate.promise;
      return {
        payload: { id: 99, provider: "cursor" },
        fingerprint: fp,
        isHealthy: () => !disposed,
        onUnexpectedExit: () => () => {},
        async dispose() {
          disposed = true;
        },
      };
    },
  });

  pool.warmConfiguredProviders();
  await flushMicrotasks();

  const shutdownPromise = pool.shutdown();
  gate.resolve();
  await shutdownPromise;

  expect(disposed).toBe(true);
  expect(pool.getStats().slots.cursor?.state).toBe("disposed");
});
