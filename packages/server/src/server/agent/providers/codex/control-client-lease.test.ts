import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  CodexAppServerClient,
  CodexAppServerClosedError,
  CodexAppServerExitError,
  CodexAppServerResponseTooLargeError,
  CodexAppServerRpcError,
} from "./app-server-transport.js";
import {
  type CodexControlClient,
  CodexControlClientLease,
  DEFAULT_CODEX_CONTROL_CLIENT_IDLE_TTL_MS,
  isRetryableCodexTransportError,
} from "./control-client-lease.js";
import { createFakeCodexAppServer } from "./test-utils/fake-app-server.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeControlClient extends CodexControlClient {
  readonly id: string;
  alive: boolean;
  readonly requestMock: ReturnType<typeof vi.fn>;
  readonly disposeMock: ReturnType<typeof vi.fn>;
  readonly setHandlerMock: ReturnType<typeof vi.fn>;
  triggerUnexpectedTermination(error?: Error): void;
}

function createFakeControlClient(
  id: string,
  options: {
    requestImpl?: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
    disposeImpl?: () => Promise<void>;
  } = {},
): FakeControlClient {
  let terminationHandler: ((error: Error) => void) | null = null;

  const requestMock = vi.fn(
    options.requestImpl ??
      (async (method: string) => ({
        clientId: id,
        method,
      })),
  );
  const disposeMock = vi.fn(async () => {
    client.alive = false;
    if (options.disposeImpl) {
      await options.disposeImpl();
    }
  });
  const setHandlerMock = vi.fn((handler: ((error: Error) => void) | null) => {
    terminationHandler = handler;
  });

  const client: FakeControlClient = {
    id,
    alive: true,
    requestMock,
    disposeMock,
    setHandlerMock,
    request: (method, params, timeoutMs) => requestMock(method, params, timeoutMs),
    isAlive: () => client.alive,
    setUnexpectedTerminationHandler: (handler) => setHandlerMock(handler),
    dispose: () => disposeMock(),
    triggerUnexpectedTermination(
      error = new CodexAppServerExitError({ exitCode: 1, exitSignal: null, stderr: "boom" }),
    ) {
      client.alive = false;
      terminationHandler?.(error);
    },
  };
  return client;
}

function createErrnoError(code: string, message = code): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isRetryableCodexTransportError", () => {
  test("classifies retryable vs non-retryable errors accurately", () => {
    expect(
      isRetryableCodexTransportError(
        new CodexAppServerExitError({ exitCode: 1, exitSignal: null, stderr: "crashed" }),
      ),
    ).toBe(true);
    expect(isRetryableCodexTransportError(new CodexAppServerClosedError())).toBe(true);
    expect(isRetryableCodexTransportError(createErrnoError("EPIPE"))).toBe(true);
    expect(isRetryableCodexTransportError(createErrnoError("ERR_STREAM_DESTROYED"))).toBe(true);

    expect(
      isRetryableCodexTransportError(new CodexAppServerRpcError("invalid params", -32602, null)),
    ).toBe(false);
    expect(
      isRetryableCodexTransportError(new CodexAppServerResponseTooLargeError("thread/read", 1024)),
    ).toBe(false);
    expect(isRetryableCodexTransportError(createErrnoError("ENOENT"))).toBe(false);
    expect(isRetryableCodexTransportError(new Error("generic failure"))).toBe(false);
    expect(isRetryableCodexTransportError("EPIPE")).toBe(false);
    expect(isRetryableCodexTransportError({ code: "EPIPE" })).toBe(false);
  });
});

describe("CodexControlClientLease", () => {
  test("shares a single startClient across concurrent callers and reuses within TTL", async () => {
    const startGate = createDeferred<FakeControlClient>();
    const startClient = vi.fn(() => startGate.promise);
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
      idleTtlMs: DEFAULT_CODEX_CONTROL_CLIENT_IDLE_TTL_MS,
    });

    const first = lease.withClient((client) => client.request("model/list"));
    const second = lease.withClient((client) => client.request("thread/read"));
    expect(startClient).toHaveBeenCalledTimes(1);

    const client1 = createFakeControlClient("client-1");
    startGate.resolve(client1);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { clientId: "client-1", method: "model/list" },
      { clientId: "client-1", method: "thread/read" },
    ]);

    const third = await lease.withClient((client) => client.request("skills/list"));
    expect(third).toEqual({ clientId: "client-1", method: "skills/list" });
    expect(startClient).toHaveBeenCalledTimes(1);

    await lease.shutdown();
    expect(client1.disposeMock).toHaveBeenCalledTimes(1);
  });

  test("disposes idle client after TTL with unref'd timer, pauses while in-flight, and resets on new work", async () => {
    vi.useFakeTimers();

    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(callback, delay, ...args);
      const originalUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefSpy();
        originalUnref?.();
        return handle;
      };
      return handle;
    }) as typeof setTimeout);

    const clients = [createFakeControlClient("client-1"), createFakeControlClient("client-2")];
    let index = 0;
    const startClient = vi.fn(async () => clients[index++]!);
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
      idleTtlMs: 1_000,
    });

    // First request finishes -> arms 1000ms idle timer and calls unref().
    await lease.withClient((client) => client.request("first"));
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalled();

    // Advance 600ms (still under TTL), then start a long in-flight request.
    await vi.advanceTimersByTimeAsync(600);
    expect(clients[0]!.disposeMock).not.toHaveBeenCalled();

    const inFlightGate = createDeferred<string>();
    const longRequest = lease.withClient(async () => await inFlightGate.promise);

    // Even after 5000ms while in-flight, the client must NOT be disposed.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(clients[0]!.disposeMock).not.toHaveBeenCalled();

    // Completing the in-flight request resets the idle timer for another 1000ms.
    inFlightGate.resolve("done");
    await expect(longRequest).resolves.toBe("done");
    expect(unrefSpy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(clients[0]!.disposeMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(clients[0]!.disposeMock).toHaveBeenCalledTimes(1);

    // Next request starts a fresh client.
    await expect(lease.withClient((client) => client.request("after-ttl"))).resolves.toEqual({
      clientId: "client-2",
      method: "after-ttl",
    });
    expect(startClient).toHaveBeenCalledTimes(2);

    await lease.shutdown();
    expect(clients[1]!.disposeMock).toHaveBeenCalledTimes(1);
  });

  test("evicts and disposes a dead cached client before reuse without invoking operation on it", async () => {
    const client1 = createFakeControlClient("client-1");
    const client2 = createFakeControlClient("client-2");
    let count = 0;
    const startClient = vi.fn(async () => (count++ === 0 ? client1 : client2));
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
    });

    await lease.withClient((client) => client.request("warm"));
    expect(client1.requestMock).toHaveBeenCalledTimes(1);

    client1.alive = false;

    const seenClients: string[] = [];
    const result = await lease.withClient(async (client) => {
      seenClients.push(client.id);
      return await client.request("next");
    });

    expect(seenClients).toEqual(["client-2"]);
    expect(result).toEqual({ clientId: "client-2", method: "next" });
    expect(client1.requestMock).toHaveBeenCalledTimes(1);
    expect(client1.disposeMock).toHaveBeenCalledTimes(1);
    expect(client1.setHandlerMock).toHaveBeenLastCalledWith(null);

    await lease.shutdown();
  });

  test("unexpected termination evicts cached client immediately and logs disposal failures", async () => {
    const logger = createTestLogger();
    const warnSpy = vi.spyOn(logger, "warn");
    const client1 = createFakeControlClient("client-1", {
      disposeImpl: async () => {
        throw new Error("dispose failed");
      },
    });
    const client2 = createFakeControlClient("client-2");
    let count = 0;
    const startClient = vi.fn(async () => (count++ === 0 ? client1 : client2));
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger,
    });

    await lease.withClient((client) => client.request("warm"));

    client1.triggerUnexpectedTermination();
    // Duplicate termination notification does not double-dispose.
    client1.triggerUnexpectedTermination();
    expect(client1.disposeMock).toHaveBeenCalledTimes(1);

    // Flush microtasks for disposal rejection handling.
    await Promise.resolve();
    await Promise.resolve();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    await expect(lease.withClient((client) => client.request("after-crash"))).resolves.toEqual({
      clientId: "client-2",
      method: "after-crash",
    });
    expect(startClient).toHaveBeenCalledTimes(2);

    await lease.shutdown();
  });

  test.each([
    {
      label: "CodexAppServerExitError",
      makeError: () =>
        new CodexAppServerExitError({ exitCode: 1, exitSignal: null, stderr: "exit" }),
    },
    {
      label: "CodexAppServerClosedError",
      makeError: () => new CodexAppServerClosedError("closed"),
    },
    {
      label: "EPIPE",
      makeError: () => createErrnoError("EPIPE", "write EPIPE"),
    },
    {
      label: "ERR_STREAM_DESTROYED",
      makeError: () => createErrnoError("ERR_STREAM_DESTROYED", "stream destroyed"),
    },
  ])(
    "retries once on a fresh client when a reused client fails with $label",
    async ({ makeError }) => {
      let warmCall = true;
      const client1 = createFakeControlClient("client-1", {
        requestImpl: async (method) => {
          if (warmCall) {
            warmCall = false;
            return { clientId: "client-1", method };
          }
          throw makeError();
        },
      });
      const client2 = createFakeControlClient("client-2");
      let index = 0;
      const startClient = vi.fn(async () => (index++ === 0 ? client1 : client2));
      const lease = new CodexControlClientLease<FakeControlClient>({
        startClient,
        logger: createTestLogger(),
      });

      await lease.withClient((client) => client.request("warm"));

      const result = await lease.withClient((client) => client.request("reused-call"));
      expect(result).toEqual({ clientId: "client-2", method: "reused-call" });
      expect(startClient).toHaveBeenCalledTimes(2);
      expect(client1.disposeMock).toHaveBeenCalledTimes(1);
      expect(client2.disposeMock).not.toHaveBeenCalled();

      await lease.shutdown();
    },
  );

  test("does not retry a second time if the retry client also fails with a transport error", async () => {
    let client1Calls = 0;
    const firstFailure = new CodexAppServerExitError({
      exitCode: 1,
      exitSignal: null,
      stderr: "first",
    });
    const secondFailure = new CodexAppServerExitError({
      exitCode: 2,
      exitSignal: null,
      stderr: "second",
    });

    const client1 = createFakeControlClient("client-1", {
      requestImpl: async () => {
        client1Calls += 1;
        if (client1Calls === 1) {
          return "ok";
        }
        throw firstFailure;
      },
    });
    const client2 = createFakeControlClient("client-2", {
      requestImpl: async () => {
        throw secondFailure;
      },
    });
    const client3 = createFakeControlClient("client-3");
    const clients = [client1, client2, client3];
    let index = 0;
    const startClient = vi.fn(async () => clients[index++]!);
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
    });

    await lease.withClient((client) => client.request("warm"));
    await expect(lease.withClient((client) => client.request("fail-twice"))).rejects.toBe(
      secondFailure,
    );

    expect(startClient).toHaveBeenCalledTimes(2);
    expect(client1.disposeMock).toHaveBeenCalledTimes(1);
    expect(client2.disposeMock).toHaveBeenCalledTimes(1);
    expect(client3.requestMock).not.toHaveBeenCalled();

    await lease.shutdown();
  });

  test("evicts and does NOT retry when a freshly started client fails with CodexAppServerExitError", async () => {
    const exitError = new CodexAppServerExitError({
      exitCode: 1,
      exitSignal: null,
      stderr: "startup crash",
    });
    const client1 = createFakeControlClient("client-1", {
      requestImpl: async () => {
        throw exitError;
      },
    });
    const client2 = createFakeControlClient("client-2");
    let index = 0;
    const startClient = vi.fn(async () => (index++ === 0 ? client1 : client2));
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
    });

    await expect(lease.withClient((client) => client.request("fresh-call"))).rejects.toBe(
      exitError,
    );
    expect(startClient).toHaveBeenCalledTimes(1);
    expect(client1.disposeMock).toHaveBeenCalledTimes(1);

    // Subsequent call starts a new client cleanly.
    await expect(lease.withClient((client) => client.request("next-call"))).resolves.toEqual({
      clientId: "client-2",
      method: "next-call",
    });
    expect(startClient).toHaveBeenCalledTimes(2);

    await lease.shutdown();
  });

  test.each([
    {
      label: "CodexAppServerRpcError",
      error: new CodexAppServerRpcError("thread not found", -32000, { threadId: "t1" }),
    },
    {
      label: "CodexAppServerResponseTooLargeError",
      error: new CodexAppServerResponseTooLargeError("thread/items/list", 1024),
    },
    {
      label: "generic Error",
      error: new Error("application validation failed"),
    },
  ])("never retries and does not evict cached client on $label", async ({ error }) => {
    let callCount = 0;
    const client1 = createFakeControlClient("client-1", {
      requestImpl: async (method) => {
        callCount += 1;
        if (callCount === 2) {
          throw error;
        }
        return { clientId: "client-1", method };
      },
    });
    const startClient = vi.fn(async () => client1);
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
    });

    await lease.withClient((client) => client.request("warm"));
    await expect(lease.withClient((client) => client.request("bad"))).rejects.toBe(error);

    expect(startClient).toHaveBeenCalledTimes(1);
    expect(client1.disposeMock).not.toHaveBeenCalled();

    await expect(lease.withClient((client) => client.request("still-healthy"))).resolves.toEqual({
      clientId: "client-1",
      method: "still-healthy",
    });
    expect(startClient).toHaveBeenCalledTimes(1);

    await lease.shutdown();
  });

  test("shutdown is idempotent, cancels idle timer, disposes active client, and rejects future calls", async () => {
    vi.useFakeTimers();
    const disposeGate = createDeferred<void>();
    const client1 = createFakeControlClient("client-1", {
      disposeImpl: () => disposeGate.promise,
    });
    const startClient = vi.fn(async () => client1);
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
      idleTtlMs: 500,
    });

    await lease.withClient((client) => client.request("warm"));

    const shutdown1 = lease.shutdown();
    const shutdown2 = lease.shutdown();
    expect(shutdown1).toBe(shutdown2);

    // Subsequent withClient rejects immediately without starting a new client.
    await expect(
      lease.withClient((client) => client.request("after-shutdown")),
    ).rejects.toBeInstanceOf(CodexAppServerClosedError);
    expect(startClient).toHaveBeenCalledTimes(1);

    // Idle timer must have been cancelled and must not trigger a second dispose.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client1.disposeMock).toHaveBeenCalledTimes(1);

    disposeGate.resolve();
    await shutdown1;
  });

  test("shutdown aborts in-flight startClient and disposes a late-resolving client that ignores abort", async () => {
    const startGate = createDeferred<FakeControlClient>();
    const disposeGate = createDeferred<void>();
    let observedSignal: AbortSignal | undefined;

    const startClient = vi.fn(({ signal }: { signal: AbortSignal }) => {
      observedSignal = signal;
      return startGate.promise;
    });
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
    });

    const pendingCall = lease.withClient((client) => client.request("model/list"));
    expect(observedSignal?.aborted).toBe(false);

    let shutdownResolved = false;
    const shutdownPromise = (async () => {
      await lease.shutdown();
      shutdownResolved = true;
    })();

    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toBeInstanceOf(CodexAppServerClosedError);

    // Simulate startClient ignoring abort and resolving late.
    const lateClient = createFakeControlClient("late-client", {
      disposeImpl: () => disposeGate.promise,
    });
    startGate.resolve(lateClient);

    await expect(pendingCall).rejects.toBeInstanceOf(CodexAppServerClosedError);
    expect(lateClient.disposeMock).toHaveBeenCalledTimes(1);
    expect(shutdownResolved).toBe(false);

    disposeGate.resolve();
    await shutdownPromise;
    expect(shutdownResolved).toBe(true);
  });

  test("shutdown does not retry in-flight RPCs aborted by disposal", async () => {
    const rpcGate = createDeferred<unknown>();
    let warm = true;
    const client1 = createFakeControlClient("client-1", {
      requestImpl: async (method) => {
        if (warm) {
          warm = false;
          return { ok: true, method };
        }
        return await rpcGate.promise;
      },
      disposeImpl: async () => {
        rpcGate.reject(new CodexAppServerClosedError("disposed"));
      },
    });
    const startClient = vi.fn(async () => client1);
    const lease = new CodexControlClientLease<FakeControlClient>({
      startClient,
      logger: createTestLogger(),
    });

    // Warm the cache so the next call has reused === true.
    await lease.withClient((client) => client.request("warm"));

    const inFlight = lease.withClient((client) => client.request("thread/read"));
    await lease.shutdown();

    await expect(inFlight).rejects.toBeInstanceOf(CodexAppServerClosedError);
    expect(startClient).toHaveBeenCalledTimes(1);
  });

  test("works with a real CodexAppServerClient and retries once after unexpected child exit", async () => {
    const logger = createTestLogger();
    const servers: Array<ReturnType<typeof createFakeCodexAppServer>> = [];
    const startClient = vi.fn(async () => {
      const server = createFakeCodexAppServer({
        "model/list": () => ({ data: [{ id: `model-${servers.length}` }] }),
      });
      servers.push(server);
      return new CodexAppServerClient(server.child, logger);
    });

    const lease = new CodexControlClientLease({
      startClient,
      logger,
      idleTtlMs: 5_000,
    });

    try {
      await expect(lease.withClient((client) => client.request("model/list"))).resolves.toEqual({
        data: [{ id: "model-1" }],
      });
      expect(startClient).toHaveBeenCalledTimes(1);

      // Kill the first app-server child unexpectedly.
      servers[0]!.disconnect();

      // Next call sees the client evicted and transparently starts a second real client.
      await expect(lease.withClient((client) => client.request("model/list"))).resolves.toEqual({
        data: [{ id: "model-2" }],
      });
      expect(startClient).toHaveBeenCalledTimes(2);
      servers.forEach((server) => server.assertNoErrors());
    } finally {
      await lease.shutdown();
    }
  });
});
