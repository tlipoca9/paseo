import { MuxResetReason } from "./stream-mux.js";

export const MUX_SOFT_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const MUX_HARD_BACKPRESSURE_BYTES = 64 * 1024 * 1024;
export const MUX_DEFAULT_INITIAL_CREDIT_BYTES = MUX_SOFT_BACKPRESSURE_BYTES;
export const MUX_CREDIT_REPLENISH_THRESHOLD_BYTES = 512 * 1024;

export interface MuxFlowControlConfig {
  readonly softLimitBytes?: number;
  readonly hardLimitBytes?: number;
}

export interface QueuedMuxFrame<TFrame = Uint8Array> {
  readonly frame: TFrame;
  readonly bytes: number;
  readonly lowPriority: boolean;
}

export type MuxFlowEnqueueDecision<TFrame = Uint8Array> =
  | {
      readonly action: "send";
      readonly frame: TFrame;
      readonly bytes: number;
      readonly paused: boolean;
    }
  | {
      readonly action: "pause";
      readonly inFlightBytes: number;
      readonly queuedBytes: number;
    }
  | {
      readonly action: "reset";
      readonly reasonCode: typeof MuxResetReason.BackpressureLimitExceeded;
      readonly totalPendingBytes: number;
      readonly droppedFrames: readonly QueuedMuxFrame<TFrame>[];
    }
  | {
      readonly action: "closed";
    };

export interface MuxFlowCreditDecision<TFrame = Uint8Array> {
  readonly framesToSend: readonly QueuedMuxFrame<TFrame>[];
  readonly paused: boolean;
  readonly inFlightBytes: number;
  readonly queuedBytes: number;
}

export interface MuxChannelFlowSnapshot {
  readonly inFlightBytes: number;
  readonly queuedBytes: number;
  readonly totalPendingBytes: number;
  readonly availableCreditBytes: number;
  readonly paused: boolean;
  readonly closed: boolean;
}

export interface MuxCreditAccumulatorConfig {
  readonly replenishThresholdBytes?: number;
}

function assertPositiveByteLimit(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer, got ${value}`);
  }
  return value;
}

export class MuxChannelFlowControl<TFrame = Uint8Array> {
  readonly softLimitBytes: number;
  readonly hardLimitBytes: number;

  private inFlightBytes = 0;
  private queuedBytes = 0;
  private closed = false;
  private queue: QueuedMuxFrame<TFrame>[] = [];
  private queueHead = 0;

  constructor(config?: MuxFlowControlConfig) {
    const hardLimitBytes = assertPositiveByteLimit(
      config?.hardLimitBytes ?? MUX_HARD_BACKPRESSURE_BYTES,
      "hardLimitBytes",
    );
    const softLimitBytes = assertPositiveByteLimit(
      config?.softLimitBytes ?? MUX_SOFT_BACKPRESSURE_BYTES,
      "softLimitBytes",
    );
    if (softLimitBytes > hardLimitBytes) {
      throw new RangeError(
        `softLimitBytes (${softLimitBytes}) cannot exceed hardLimitBytes (${hardLimitBytes})`,
      );
    }
    this.softLimitBytes = softLimitBytes;
    this.hardLimitBytes = hardLimitBytes;
  }

  private hasQueuedFrames(): boolean {
    return this.queueHead < this.queue.length;
  }

  private isPaused(): boolean {
    return this.inFlightBytes >= this.softLimitBytes || this.hasQueuedFrames();
  }

  private drainQueue(): QueuedMuxFrame<TFrame>[] {
    const remaining = this.queue.slice(this.queueHead);
    this.queue = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
    return remaining;
  }

  private compactQueueIfNeeded(): void {
    if (this.queueHead === this.queue.length) {
      this.queue = [];
      this.queueHead = 0;
    } else if (this.queueHead >= 64 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  enqueue(input: QueuedMuxFrame<TFrame>): MuxFlowEnqueueDecision<TFrame> {
    if (this.closed) {
      return { action: "closed" };
    }
    if (!Number.isInteger(input.bytes) || input.bytes < 0) {
      throw new RangeError(`Frame byte length must be a non-negative integer, got ${input.bytes}`);
    }

    const nextTotal = this.inFlightBytes + this.queuedBytes + input.bytes;
    if (nextTotal > this.hardLimitBytes) {
      this.closed = true;
      const droppedFrames = this.drainQueue();
      return {
        action: "reset",
        reasonCode: MuxResetReason.BackpressureLimitExceeded,
        totalPendingBytes: nextTotal,
        droppedFrames,
      };
    }

    if (input.lowPriority) {
      const mustPause =
        this.hasQueuedFrames() ||
        (this.inFlightBytes > 0 && this.inFlightBytes + input.bytes > this.softLimitBytes);
      if (mustPause) {
        this.queue.push(input);
        this.queuedBytes += input.bytes;
        return {
          action: "pause",
          inFlightBytes: this.inFlightBytes,
          queuedBytes: this.queuedBytes,
        };
      }
    }

    this.inFlightBytes += input.bytes;
    return {
      action: "send",
      frame: input.frame,
      bytes: input.bytes,
      paused: this.isPaused(),
    };
  }

  applyCredit(creditBytes: number): MuxFlowCreditDecision<TFrame> {
    if (this.closed || !Number.isInteger(creditBytes) || creditBytes <= 0) {
      return {
        framesToSend: [],
        paused: !this.closed && this.isPaused(),
        inFlightBytes: this.inFlightBytes,
        queuedBytes: this.queuedBytes,
      };
    }

    this.inFlightBytes = Math.max(0, this.inFlightBytes - creditBytes);
    const framesToSend: QueuedMuxFrame<TFrame>[] = [];

    while (this.queueHead < this.queue.length) {
      const next = this.queue[this.queueHead];
      if (!next) {
        break;
      }
      const fitsWindow =
        this.inFlightBytes === 0 || this.inFlightBytes + next.bytes <= this.softLimitBytes;
      if (!fitsWindow) {
        break;
      }
      this.queueHead += 1;
      this.queuedBytes -= next.bytes;
      this.inFlightBytes += next.bytes;
      framesToSend.push(next);
    }

    this.compactQueueIfNeeded();

    return {
      framesToSend,
      paused: this.isPaused(),
      inFlightBytes: this.inFlightBytes,
      queuedBytes: this.queuedBytes,
    };
  }

  close(): readonly QueuedMuxFrame<TFrame>[] {
    if (this.closed) {
      return [];
    }
    this.closed = true;
    return this.drainQueue();
  }

  snapshot(): MuxChannelFlowSnapshot {
    return {
      inFlightBytes: this.inFlightBytes,
      queuedBytes: this.queuedBytes,
      totalPendingBytes: this.inFlightBytes + this.queuedBytes,
      availableCreditBytes: this.closed ? 0 : Math.max(0, this.softLimitBytes - this.inFlightBytes),
      paused: !this.closed && this.isPaused(),
      closed: this.closed,
    };
  }
}

export class MuxCreditAccumulator {
  readonly replenishThresholdBytes: number;
  private unackedBytes = 0;

  constructor(config?: MuxCreditAccumulatorConfig) {
    this.replenishThresholdBytes = assertPositiveByteLimit(
      config?.replenishThresholdBytes ?? MUX_CREDIT_REPLENISH_THRESHOLD_BYTES,
      "replenishThresholdBytes",
    );
  }

  get pendingBytes(): number {
    return this.unackedBytes;
  }

  recordConsumed(bytes: number): number | null {
    if (!Number.isInteger(bytes) || bytes <= 0) {
      return null;
    }
    this.unackedBytes += bytes;
    if (this.unackedBytes < this.replenishThresholdBytes) {
      return null;
    }
    const credit = this.unackedBytes;
    this.unackedBytes = 0;
    return credit;
  }

  flush(): number | null {
    if (this.unackedBytes <= 0) {
      return null;
    }
    const credit = this.unackedBytes;
    this.unackedBytes = 0;
    return credit;
  }
}

export function resolveMuxReplenishThreshold(softLimitBytes: number): number {
  const quarter = Math.floor(softLimitBytes / 4);
  return Math.min(MUX_CREDIT_REPLENISH_THRESHOLD_BYTES, Math.max(1, quarter));
}
