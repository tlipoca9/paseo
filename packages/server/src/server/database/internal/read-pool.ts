import { Worker } from "node:worker_threads";
import type { Logger } from "pino";
import type { SQLInputValue } from "node:sqlite";

const DEFAULT_MAX_WORKERS = 2;
const STOP_TIMEOUT_MS = 2000;
const WORKER_CACHE_SIZE_KIB = -8192;
const WORKER_MMAP_SIZE_BYTES = 256 * 1024 * 1024;
const MAX_CACHED_STATEMENTS = 256;

const WORKER_OPEN = 0;
const WORKER_CLOSED = 1;

export interface AsyncReadQuery {
  sql: string;
  params?: readonly SQLInputValue[];
}

interface PendingBatch {
  id: number;
  queries: readonly AsyncReadQuery[];
  resolve: (batches: unknown[][]) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  state: Int32Array;
  inFlight: PendingBatch | null;
  exited: boolean;
}

type WorkerResponse =
  | { type: "result"; id: number; batches: unknown[][] }
  | { type: "error"; id: number; message: string }
  | { type: "init_error"; message: string };

const READ_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const state = new Int32Array(workerData.state);
const statements = new Map();
let connection;

function markClosed() {
  Atomics.store(state, 0, ${WORKER_CLOSED});
  Atomics.notify(state, 0);
}

function getStatement(sql) {
  let prepared = statements.get(sql);
  if (!prepared) {
    if (statements.size >= ${MAX_CACHED_STATEMENTS}) {
      const oldest = statements.keys().next().value;
      if (oldest !== undefined) statements.delete(oldest);
    }
    prepared = connection.prepare(sql);
    statements.set(sql, prepared);
  }
  return prepared;
}

function collectTransferables(batches) {
  const seen = new Set();
  const list = [];
  for (const rows of batches) {
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      for (const value of Object.values(row)) {
        if (
          value instanceof Uint8Array &&
          value.byteOffset === 0 &&
          value.byteLength === value.buffer.byteLength &&
          !(value.buffer instanceof SharedArrayBuffer) &&
          !seen.has(value.buffer)
        ) {
          seen.add(value.buffer);
          list.push(value.buffer);
        }
      }
    }
  }
  return list;
}

function executeBatch(queries) {
  if (queries.length === 0) return [];
  if (queries.length === 1) {
    const query = queries[0];
    const params = query.params || [];
    return [getStatement(query.sql).all(...params)];
  }
  connection.exec("BEGIN");
  try {
    const batches = [];
    for (const query of queries) {
      const params = query.params || [];
      batches.push(getStatement(query.sql).all(...params));
    }
    connection.exec("COMMIT");
    return batches;
  } catch (error) {
    if (connection.isTransaction) connection.exec("ROLLBACK");
    throw error;
  }
}

try {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  connection = new DatabaseSync(workerData.path, {
    readOnly: true,
    timeout: workerData.busyTimeoutMs,
  });
  connection.exec(
    [
      "PRAGMA query_only = ON",
      "PRAGMA cache_size = ${WORKER_CACHE_SIZE_KIB}",
      "PRAGMA mmap_size = ${WORKER_MMAP_SIZE_BYTES}",
      "PRAGMA temp_store = MEMORY",
    ].join(";"),
  );
} catch (error) {
  const message = error && error.message ? String(error.message) : String(error);
  parentPort.postMessage({ type: "init_error", message });
  markClosed();
  process.exit(1);
}

parentPort.on("message", (message) => {
  if (message.type === "close") {
    statements.clear();
    try { connection && connection.close(); } catch {}
    markClosed();
    parentPort.close();
    return;
  }
  if (message.type === "batch") {
    try {
      const batches = executeBatch(message.queries);
      const transferList = collectTransferables(batches);
      parentPort.postMessage({ type: "result", id: message.id, batches }, transferList);
    } catch (error) {
      const text = error && error.message ? String(error.message) : String(error);
      parentPort.postMessage({ type: "error", id: message.id, message: text });
    }
  }
});
`;

/**
 * Bounded pool of worker-thread read-only SQLite connections. Workers spawn lazily on the first
 * async read, run queries off the daemon event loop against the WAL snapshot, and close cleanly on
 * database shutdown so the final WAL truncate checkpoint is never blocked.
 */
export class SqliteReadPool {
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: PendingBatch[] = [];
  private readonly path: string;
  private readonly busyTimeoutMs: number;
  private readonly maxWorkers: number;
  private readonly logger: Logger;
  private readonly closedError: () => Error;
  private nextRequestId = 1;
  private closed = false;

  constructor(input: {
    path: string;
    busyTimeoutMs: number;
    logger: Logger;
    closedError: () => Error;
    maxWorkers?: number;
  }) {
    this.path = input.path;
    this.busyTimeoutMs = input.busyTimeoutMs;
    this.logger = input.logger;
    this.closedError = input.closedError;
    this.maxWorkers = input.maxWorkers ?? DEFAULT_MAX_WORKERS;
  }

  executeBatch(queries: readonly AsyncReadQuery[]): Promise<unknown[][]> {
    if (this.closed) return Promise.reject(this.closedError());
    return new Promise<unknown[][]>((resolve, reject) => {
      this.queue.push({
        id: this.nextRequestId++,
        queries,
        resolve,
        reject,
      });
      this.dispatch();
    });
  }

  /**
   * Rejects pending reads and closes every spawned worker connection, waiting up to two seconds
   * per worker before forcing termination.
   */
  close(): boolean {
    if (this.closed) return true;
    this.closed = true;

    const queued = this.queue.splice(0);
    for (const pending of queued) pending.reject(this.closedError());

    const liveSlots = this.slots.splice(0);
    for (const slot of liveSlots) {
      if (slot.inFlight) {
        const pending = slot.inFlight;
        slot.inFlight = null;
        pending.reject(this.closedError());
      }
      if (!slot.exited) {
        slot.worker.postMessage({ type: "close" }, []);
      }
    }

    let allClosed = true;
    for (const slot of liveSlots) {
      if (!slot.exited) {
        const waited = Atomics.wait(slot.state, 0, WORKER_OPEN, STOP_TIMEOUT_MS);
        if (waited === "timed-out") allClosed = false;
      }
      void slot.worker.terminate();
    }
    return allClosed;
  }

  private dispatch(): void {
    while (this.queue.length > 0 && !this.closed) {
      let idle = this.slots.find((slot) => !slot.exited && slot.inFlight === null);
      if (!idle && this.slots.length < this.maxWorkers) {
        idle = this.spawnSlot();
      }
      if (!idle) return;

      const task = this.queue.shift();
      if (!task) return;

      idle.inFlight = task;
      idle.worker.ref();
      idle.worker.postMessage(
        {
          type: "batch",
          id: task.id,
          queries: task.queries.map((query) => ({
            sql: query.sql,
            params: query.params ? [...query.params] : [],
          })),
        },
        [],
      );
    }
  }

  private spawnSlot(): WorkerSlot {
    const state = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(READ_WORKER_SOURCE, {
      eval: true,
      workerData: {
        path: this.path,
        busyTimeoutMs: this.busyTimeoutMs,
        state: state.buffer,
      },
      // Suppress repeated node:sqlite experimental warnings in worker threads on Node 22.
      stderr: true,
    });
    worker.stderr.resume();
    worker.unref();

    const slot: WorkerSlot = { worker, state, inFlight: null, exited: false };
    this.slots.push(slot);

    worker.on("message", (message: WorkerResponse) => {
      this.handleWorkerMessage(slot, message);
    });
    worker.on("error", (error) => {
      this.handleWorkerFailure(slot, error);
    });
    worker.on("exit", (code) => {
      this.handleWorkerExit(slot, code);
    });

    return slot;
  }

  private handleWorkerMessage(slot: WorkerSlot, message: WorkerResponse): void {
    if (message.type === "init_error") {
      this.handleWorkerFailure(slot, new Error(message.message));
      return;
    }
    const pending = slot.inFlight;
    if (!pending || pending.id !== message.id) return;

    slot.inFlight = null;
    slot.worker.unref();
    if (message.type === "result") {
      pending.resolve(message.batches);
    } else {
      pending.reject(new Error(message.message));
    }
    this.dispatch();
  }

  private handleWorkerFailure(slot: WorkerSlot, error: Error): void {
    if (!this.closed) {
      this.logger.warn({ err: error }, "Database async read worker failed");
    }
    this.removeSlot(slot);
    const pending = slot.inFlight;
    slot.inFlight = null;
    if (pending) pending.reject(error);
    this.dispatch();
  }

  private handleWorkerExit(slot: WorkerSlot, code: number): void {
    slot.exited = true;
    this.removeSlot(slot);
    const pending = slot.inFlight;
    slot.inFlight = null;
    if (pending) {
      if (this.closed) {
        pending.reject(this.closedError());
      } else {
        pending.reject(new Error(`Database async read worker exited unexpectedly (code ${code})`));
      }
    }
    this.dispatch();
  }

  private removeSlot(slot: WorkerSlot): void {
    const index = this.slots.indexOf(slot);
    if (index >= 0) this.slots.splice(index, 1);
  }
}
