import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";
import type { WSOutboundMessage } from "../messages.js";

const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;

export type MobileOutboundLane = 0 | 1;

/**
 * Explicit 4-type allowlist for stateless bulk background messages on mobile sockets.
 * Everything else (including binary frames, interactive/timeline/stream/directory/control
 * frames, and unlisted messages) defaults to strict FIFO Lane 0.
 */
export const MOBILE_BULK_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "get_providers_snapshot_response",
  "plugin.catalog.get.response",
  "usage.list_reports.update",
  "usage.list_reports.response",
]);

export function classifyMobileOutboundLane(message?: WSOutboundMessage): MobileOutboundLane {
  if (message?.type === "session" && MOBILE_BULK_MESSAGE_TYPES.has(message.message.type)) {
    return 1;
  }
  return 0;
}

export interface MobileTransportSocket {
  readyState?: number;
  maxFrameBytes?: number;
}

export interface MobileTransportControllerOptions<TSocket extends MobileTransportSocket> {
  ensureCapacity: (ws: TSocket, bytes: number) => boolean;
  sendFrame: (
    ws: TSocket,
    frame: string | Uint8Array,
    bytes: number,
    waitForDrain: boolean,
  ) => Promise<void>;
}

interface QueuedOutboundFrame {
  readonly frame: string | Uint8Array;
  readonly bytes: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

class FifoQueue<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  get size(): number {
    return this.items.length - this.head;
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.items[this.head] = undefined;
    this.head += 1;
    if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  drain(visitor: (item: T) => void): void {
    while (this.head < this.items.length) {
      const item = this.items[this.head];
      this.items[this.head] = undefined;
      this.head += 1;
      if (item !== undefined) visitor(item);
    }
    this.items.length = 0;
    this.head = 0;
  }
}

interface MobileSocketQueue {
  readonly lane0: FifoQueue<QueuedOutboundFrame>;
  readonly lane1: FifoQueue<QueuedOutboundFrame>;
  queuedBytes: number;
  pumping: boolean;
  detached: boolean;
  active: QueuedOutboundFrame | null;
}

function settleOk(entry: QueuedOutboundFrame): void {
  if (entry.settled) return;
  entry.settled = true;
  entry.resolve();
}

function settleErr(entry: QueuedOutboundFrame, error: unknown): void {
  if (entry.settled) return;
  entry.settled = true;
  entry.reject(error);
}

function toDetachError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) return new Error(reason);
  return new Error("Source is closed");
}

/**
 * Causal-safe 2-lane outbound scheduler bound exclusively to mobile sockets.
 * Unbound (non-mobile) sockets bypass queueing entirely with direct passthrough.
 */
export class MobileTransportController<TSocket extends MobileTransportSocket> {
  private readonly queues = new Map<TSocket, MobileSocketQueue>();

  constructor(private readonly io: MobileTransportControllerOptions<TSocket>) {}

  /**
   * Bind a socket once per lifetime (strictly after `server_info` has been sent
   * synchronously and `ChunkedTransport.enabled` has been configured).
   */
  bind(ws: TSocket, isMobile: boolean): void {
    if (!isMobile) return;
    if (ws.readyState !== undefined && ws.readyState !== 1) return;
    if (this.queues.has(ws)) return;
    this.queues.set(ws, {
      lane0: new FifoQueue<QueuedOutboundFrame>(),
      lane1: new FifoQueue<QueuedOutboundFrame>(),
      queuedBytes: 0,
      pumping: false,
      detached: false,
      active: null,
    });
  }

  isBound(ws: TSocket): boolean {
    return this.queues.has(ws);
  }

  queuedByteLength(ws: TSocket): number {
    return this.queues.get(ws)?.queuedBytes ?? 0;
  }

  send(
    ws: TSocket,
    frame: string | Uint8Array,
    bytes: number,
    waitForDrain = false,
    message?: WSOutboundMessage,
  ): Promise<void> {
    const queue = this.queues.get(ws);
    if (!queue) {
      return this.io.sendFrame(ws, frame, bytes, waitForDrain);
    }

    if (bytes > MAX_WEBSOCKET_MESSAGE_BYTES) {
      return Promise.reject(new Error("Logical message too large"));
    }

    const admittedBytes =
      queue.pumping || queue.queuedBytes > 0
        ? bytes
        : Math.min(bytes, ws.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
    if (!this.io.ensureCapacity(ws, admittedBytes) || queue.detached) {
      return Promise.reject(new Error("Source is closed"));
    }

    const lane = classifyMobileOutboundLane(message);
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    const entry: QueuedOutboundFrame = {
      frame,
      bytes,
      resolve,
      reject,
      settled: false,
    };

    if (lane === 1) {
      queue.lane1.push(entry);
    } else {
      queue.lane0.push(entry);
    }
    queue.queuedBytes += bytes;

    if (!queue.pumping) {
      this.pump(ws, queue);
    }

    return promise;
  }

  detach(ws: TSocket, reason?: unknown): void {
    const queue = this.queues.get(ws);
    if (!queue) return;
    this.queues.delete(ws);
    queue.detached = true;
    queue.queuedBytes = 0;

    const error = toDetachError(reason);
    if (queue.active) {
      const active = queue.active;
      queue.active = null;
      settleErr(active, error);
    }
    queue.lane0.drain((entry) => settleErr(entry, error));
    queue.lane1.drain((entry) => settleErr(entry, error));
  }

  private pump(ws: TSocket, queue: MobileSocketQueue): void {
    if (queue.pumping || queue.detached) return;
    const next = queue.lane0.shift() ?? queue.lane1.shift();
    if (!next) return;

    queue.pumping = true;
    queue.active = next;
    // Decrement queuedBytes BEFORE calling sendFrame so the dequeued active frame
    // is never double-counted in socketBufferedAmount(ws) + admittedBytes.
    queue.queuedBytes -= next.bytes;

    void this.drainFrame(ws, queue, next);
  }

  private async drainFrame(
    ws: TSocket,
    queue: MobileSocketQueue,
    next: QueuedOutboundFrame,
  ): Promise<void> {
    try {
      await this.io.sendFrame(ws, next.frame, next.bytes, true);
      if (queue.active === next) queue.active = null;
      settleOk(next);
    } catch (err) {
      if (queue.active === next) queue.active = null;
      settleErr(next, err);
    } finally {
      queue.pumping = false;
      if (!queue.detached) {
        this.pump(ws, queue);
      }
    }
  }
}
