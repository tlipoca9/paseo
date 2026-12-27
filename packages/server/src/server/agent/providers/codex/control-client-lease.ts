import type { Logger } from "pino";

import {
  type CodexAppServerClient,
  CodexAppServerClosedError,
  CodexAppServerExitError,
  CodexAppServerResponseTooLargeError,
  CodexAppServerRpcError,
} from "./app-server-transport.js";

export const DEFAULT_CODEX_CONTROL_CLIENT_IDLE_TTL_MS = 5_000;

const LEASE_SHUTDOWN_MESSAGE = "Codex control client lease is shut down";

export interface CodexControlClient {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  isAlive(): boolean;
  setUnexpectedTerminationHandler(handler: ((error: Error) => void) | null): void;
  dispose(): Promise<void>;
}

export interface CodexControlClientLeaseOptions<
  TClient extends CodexControlClient = CodexAppServerClient,
> {
  startClient: (options: { signal: AbortSignal }) => Promise<TClient>;
  logger: Pick<Logger, "debug" | "warn">;
  idleTtlMs?: number;
}

export function isRetryableCodexTransportError(error: unknown): boolean {
  if (
    error instanceof CodexAppServerRpcError ||
    error instanceof CodexAppServerResponseTooLargeError
  ) {
    return false;
  }
  if (error instanceof CodexAppServerExitError || error instanceof CodexAppServerClosedError) {
    return true;
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
  }
  return false;
}

export class CodexControlClientLease<TClient extends CodexControlClient = CodexAppServerClient> {
  private readonly startClient: (options: { signal: AbortSignal }) => Promise<TClient>;
  private readonly logger: Pick<Logger, "debug" | "warn">;
  private readonly idleTtlMs: number;
  private readonly shutdownController = new AbortController();
  private readonly disposedClients = new WeakSet<TClient>();
  private readonly activeDisposals = new Set<Promise<void>>();

  private client: TClient | null = null;
  private starting: Promise<TClient> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightCount = 0;
  private closed = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: CodexControlClientLeaseOptions<TClient>) {
    this.startClient = options.startClient;
    this.logger = options.logger;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_CODEX_CONTROL_CLIENT_IDLE_TTL_MS;
  }

  async withClient<T>(operation: (client: TClient) => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new CodexAppServerClosedError(LEASE_SHUTDOWN_MESSAGE);
    }

    this.inFlightCount += 1;
    this.clearIdleTimer();

    try {
      return await this.runWithRetry(operation);
    } finally {
      this.inFlightCount -= 1;
      if (this.inFlightCount === 0 && !this.closed && this.client) {
        this.armIdleTimer();
      }
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async runWithRetry<T>(operation: (client: TClient) => Promise<T>): Promise<T> {
    const { client, reused } = await this.acquireClient();
    try {
      return await operation(client);
    } catch (error) {
      if (!isRetryableCodexTransportError(error)) {
        throw error;
      }

      this.evictClient(client);
      if (!reused || this.closed) {
        throw error;
      }

      this.logger.debug(
        { err: error },
        "Retrying Codex control RPC once on a fresh client after transport failure",
      );
      const retry = await this.acquireClient();
      try {
        return await operation(retry.client);
      } catch (retryError) {
        if (isRetryableCodexTransportError(retryError)) {
          this.evictClient(retry.client);
        }
        throw retryError;
      }
    }
  }

  private async acquireClient(): Promise<{ client: TClient; reused: boolean }> {
    if (this.closed) {
      throw new CodexAppServerClosedError(LEASE_SHUTDOWN_MESSAGE);
    }

    if (this.client) {
      if (this.client.isAlive()) {
        return { client: this.client, reused: true };
      }
      this.evictClient(this.client);
    }

    if (this.starting) {
      const client = await this.starting;
      if (this.closed) {
        throw new CodexAppServerClosedError(LEASE_SHUTDOWN_MESSAGE);
      }
      return { client, reused: false };
    }

    const starting = (async () => {
      const client = await this.startClient({ signal: this.shutdownController.signal });
      if (this.closed) {
        this.disposeClient(client);
        throw new CodexAppServerClosedError(LEASE_SHUTDOWN_MESSAGE);
      }
      client.setUnexpectedTerminationHandler(() => {
        this.evictClient(client);
      });
      if (client.isAlive()) {
        this.client = client;
      }
      return client;
    })();

    this.starting = starting;
    try {
      const client = await starting;
      if (this.closed) {
        throw new CodexAppServerClosedError(LEASE_SHUTDOWN_MESSAGE);
      }
      return { client, reused: false };
    } finally {
      if (this.starting === starting) {
        this.starting = null;
      }
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) {
        this.idleTimer = null;
      }
      if (this.inFlightCount === 0 && this.client) {
        this.logger.debug({ idleTtlMs: this.idleTtlMs }, "Disposing idle Codex control client");
        this.evictClient(this.client);
      }
    }, this.idleTtlMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  private evictClient(client: TClient): void {
    if (this.client === client) {
      this.client = null;
      this.clearIdleTimer();
    }
    this.disposeClient(client);
  }

  private disposeClient(client: TClient): void {
    if (this.disposedClients.has(client)) {
      return;
    }
    this.disposedClients.add(client);
    client.setUnexpectedTerminationHandler(null);

    let disposalPromise: Promise<void>;
    try {
      disposalPromise = Promise.resolve(client.dispose());
    } catch (error) {
      disposalPromise = Promise.reject(error);
    }

    const tracked = disposalPromise
      .catch((error: unknown) => {
        this.logger.warn({ err: error }, "Failed to dispose Codex control client");
      })
      .finally(() => {
        this.activeDisposals.delete(tracked);
      });
    this.activeDisposals.add(tracked);
  }

  private async performShutdown(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort(new CodexAppServerClosedError(LEASE_SHUTDOWN_MESSAGE));
    }

    const pendingStart = this.starting;
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }

    if (this.client) {
      this.evictClient(this.client);
    }

    while (this.activeDisposals.size > 0) {
      await Promise.all(this.activeDisposals);
    }
  }
}
