import { EventEmitter } from "node:events";
import {
  MUX_DEFAULT_INITIAL_CREDIT_BYTES,
  MUX_HARD_BACKPRESSURE_BYTES,
  MUX_SOFT_BACKPRESSURE_BYTES,
  MuxChannelFlowControl,
  MuxCreditAccumulator,
  resolveMuxReplenishThreshold,
} from "@getpaseo/protocol/binary-frames/mux-flow-control";
import {
  BinaryStreamCodecError,
  BinaryStreamMuxOpcode,
  decodeMuxFrame,
  decodeMuxTextPayload,
  encodeMuxFrame,
  MuxResetReason,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import { TerminalStreamOpcode } from "@getpaseo/protocol/binary-frames/terminal-wire";

const MAX_MUX_CHANNELS = 512;
const VIRTUAL_MUX_MAX_FRAME_BYTES = 512 * 1024;
const JSON_AGENT_STREAM_PREFIX = '{"type":"session","message":{"type":"agent_stream"';

export interface MuxPhysicalSocket {
  readyState: number;
  bufferedAmount?: number;
  send: (
    data: string | Uint8Array | ArrayBuffer,
    callback?: (error?: Error) => void,
  ) => void | Promise<void>;
  close: (code?: number, reason?: string) => void;
  terminate?: () => void;
  on: (event: "message" | "close" | "error", listener: (...args: unknown[]) => void) => void;
  once: (event: "close" | "error", listener: (...args: unknown[]) => void) => void;
}

export interface LocalMuxEndpointOptions {
  readonly physicalSocket: MuxPhysicalSocket;
  readonly admitChannel: (socket: VirtualMuxSocket) => void | Promise<void>;
  readonly onClose?: () => void;
  readonly softLimitBytes?: number;
  readonly hardLimitBytes?: number;
}

interface PendingMuxEnvelope {
  readonly payload: string | Uint8Array;
  readonly payloadKind: "text" | "binary";
  readonly lowPriority: boolean;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

interface MuxChannelEntry {
  readonly channelId: number;
  readonly socket: VirtualMuxSocket;
  readonly flowControl: MuxChannelFlowControl<PendingMuxEnvelope>;
  readonly creditAccumulator: MuxCreditAccumulator;
  outboundSeq: number;
  bootstrapPlainFirstFrame: boolean;
  admitted: boolean;
  pendingInbound: Array<string | Uint8Array>;
}

function isLowPriorityOutboundFrame(data: string | Uint8Array): boolean {
  if (typeof data === "string") {
    return data.startsWith(JSON_AGENT_STREAM_PREFIX);
  }
  const opcode = data[0];
  return opcode === BinaryStreamMuxOpcode.AgentStream || opcode === TerminalStreamOpcode.Output;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    const buffers: Buffer[] = [];
    for (const part of data) {
      if (Buffer.isBuffer(part)) {
        buffers.push(part);
      } else if (part instanceof Uint8Array) {
        buffers.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
      } else if (part instanceof ArrayBuffer) {
        buffers.push(Buffer.from(part));
      } else {
        return null;
      }
    }
    return Buffer.concat(buffers);
  }
  return null;
}

function normalizeOutboundData(data: string | Uint8Array | ArrayBuffer): string | Uint8Array {
  if (typeof data === "string" || data instanceof Uint8Array) {
    return data;
  }
  return new Uint8Array(data);
}

function frameByteLength(data: string | Uint8Array): number {
  return typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
}

function writePhysicalFrame(socket: MuxPhysicalSocket, frame: string | Uint8Array): Promise<void> {
  if (socket.readyState !== 1) {
    return Promise.reject(new Error("Physical mux socket is closed"));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const result = socket.send(frame, finish);
    if (result && typeof result.then === "function") {
      result.then(
        () => finish(),
        (error: unknown) => {
          finish(error instanceof Error ? error : new Error(String(error)));
        },
      );
    } else if (socket.send.length < 2) {
      finish();
    }
  });
}

export class VirtualMuxSocket extends EventEmitter {
  readonly channelId: number;
  readonly maxFrameBytes = VIRTUAL_MUX_MAX_FRAME_BYTES;
  readonly supportsConcurrentWrites = true;
  readyState = 1;

  constructor(
    channelId: number,
    private readonly onOutbound: (data: string | Uint8Array) => Promise<void>,
    private readonly onLocalClose: (code: number, reason: string) => void,
    private readonly readBufferedAmount: () => number,
  ) {
    super();
    this.channelId = channelId;
  }

  get bufferedAmount(): number {
    return this.readBufferedAmount();
  }

  feed(data: string | Uint8Array): void {
    if (this.readyState !== 1) {
      return;
    }
    const payload =
      typeof data === "string" ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.emit("message", payload);
  }

  async send(data: string | Uint8Array | ArrayBuffer): Promise<void> {
    if (this.readyState !== 1) {
      throw new Error("Mux channel closed");
    }
    await this.onOutbound(normalizeOutboundData(data));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState !== 1) {
      return;
    }
    this.readyState = 3;
    this.onLocalClose(code, reason);
    this.emit("close", code, reason);
  }

  terminate(): void {
    this.close(1006, "Mux channel terminated");
  }

  closeFromRemote(code: number, reason: string): void {
    if (this.readyState !== 1) {
      return;
    }
    this.readyState = 3;
    this.emit("close", code, reason);
  }
}

export class LocalMuxEndpoint {
  private readonly physicalSocket: MuxPhysicalSocket;
  private readonly admitChannel: (socket: VirtualMuxSocket) => void | Promise<void>;
  private readonly onCloseCallback: (() => void) | undefined;
  private readonly defaultSoftLimitBytes: number;
  private readonly defaultHardLimitBytes: number;
  private readonly channels = new Map<number, MuxChannelEntry>();
  private closed = false;

  constructor(options: LocalMuxEndpointOptions) {
    this.physicalSocket = options.physicalSocket;
    this.admitChannel = options.admitChannel;
    this.onCloseCallback = options.onClose;
    this.defaultSoftLimitBytes = options.softLimitBytes ?? MUX_SOFT_BACKPRESSURE_BYTES;
    this.defaultHardLimitBytes = options.hardLimitBytes ?? MUX_HARD_BACKPRESSURE_BYTES;

    this.physicalSocket.on("message", (...args: unknown[]) => {
      this.handlePhysicalMessage(args[0]);
    });
    this.physicalSocket.on("close", (...args: unknown[]) => {
      const code = typeof args[0] === "number" ? args[0] : 1006;
      const reason = args[1] !== undefined ? String(args[1]) : "";
      this.handlePhysicalDisconnect(code, reason);
    });
    this.physicalSocket.on("error", () => {
      this.handlePhysicalDisconnect(1006, "Physical mux transport error");
    });
  }

  get channelCount(): number {
    return this.channels.size;
  }

  openBootstrapChannel(initialCreditBytes = MUX_DEFAULT_INITIAL_CREDIT_BYTES): VirtualMuxSocket {
    const entry = this.createChannelEntry({
      channelId: 1,
      initialCreditBytes,
      bootstrapPlainFirstFrame: true,
      admitted: true,
    });
    this.channels.set(1, entry);
    return entry.socket;
  }

  close(code = 1001, reason = "Server shutting down"): void {
    this.handlePhysicalDisconnect(code, reason);
    if (this.physicalSocket.readyState === 1 || this.physicalSocket.readyState === 0) {
      try {
        this.physicalSocket.close(code, reason);
      } catch {
        // Best-effort close on shutdown.
      }
    }
  }

  private createChannelEntry(input: {
    channelId: number;
    initialCreditBytes: number;
    bootstrapPlainFirstFrame: boolean;
    admitted: boolean;
  }): MuxChannelEntry {
    const clampedSoftLimit =
      input.initialCreditBytes > 0
        ? Math.min(input.initialCreditBytes, this.defaultHardLimitBytes)
        : this.defaultSoftLimitBytes;
    const flowControl = new MuxChannelFlowControl<PendingMuxEnvelope>({
      softLimitBytes: Math.min(clampedSoftLimit, this.defaultSoftLimitBytes),
      hardLimitBytes: this.defaultHardLimitBytes,
    });
    const creditAccumulator = new MuxCreditAccumulator({
      replenishThresholdBytes: resolveMuxReplenishThreshold(flowControl.softLimitBytes),
    });

    const entry: MuxChannelEntry = {
      channelId: input.channelId,
      socket: new VirtualMuxSocket(
        input.channelId,
        (data) => this.sendChannelData(entry, data),
        (code, reason) => this.handleLocalChannelClose(entry, code, reason),
        () => flowControl.snapshot().totalPendingBytes,
      ),
      flowControl,
      creditAccumulator,
      outboundSeq: 0,
      bootstrapPlainFirstFrame: input.bootstrapPlainFirstFrame,
      admitted: input.admitted,
      pendingInbound: [],
    };
    return entry;
  }

  private sendControlFrame(frame: Uint8Array): void {
    if (this.closed || this.physicalSocket.readyState !== 1) {
      return;
    }
    void writePhysicalFrame(this.physicalSocket, frame).catch(() => undefined);
  }

  private transmitEnvelope(entry: MuxChannelEntry, pending: PendingMuxEnvelope): void {
    entry.outboundSeq = (entry.outboundSeq + 1) >>> 0;
    const wire = encodeMuxFrame({
      opcode: BinaryStreamMuxOpcode.MuxEnvelope,
      channelId: entry.channelId,
      seq: entry.outboundSeq,
      payloadKind: pending.payloadKind,
      lowPriority: pending.lowPriority,
      payload: pending.payload,
    });
    void writePhysicalFrame(this.physicalSocket, wire).then(pending.resolve, pending.reject);
  }

  private sendChannelData(entry: MuxChannelEntry, data: string | Uint8Array): Promise<void> {
    if (this.closed || this.channels.get(entry.channelId) !== entry) {
      return Promise.reject(new Error("Mux channel closed"));
    }

    if (entry.bootstrapPlainFirstFrame) {
      entry.bootstrapPlainFirstFrame = false;
      return writePhysicalFrame(this.physicalSocket, data);
    }

    const payloadKind = typeof data === "string" ? "text" : "binary";
    const lowPriority = isLowPriorityOutboundFrame(data);
    const bytes = frameByteLength(data);

    return new Promise<void>((resolve, reject) => {
      const pending: PendingMuxEnvelope = {
        payload: data,
        payloadKind,
        lowPriority,
        resolve,
        reject,
      };
      const decision = entry.flowControl.enqueue({
        frame: pending,
        bytes,
        lowPriority,
      });

      if (decision.action === "send") {
        this.transmitEnvelope(entry, pending);
        return;
      }
      if (decision.action === "pause") {
        return;
      }
      if (decision.action === "closed") {
        reject(new Error("Mux channel closed"));
        return;
      }

      // Single-channel hard limit exceeded: reset ONLY this channel.
      this.channels.delete(entry.channelId);
      const resetError = new Error("Channel backpressure limit exceeded");
      for (const dropped of decision.droppedFrames) {
        dropped.frame.reject(resetError);
      }
      reject(resetError);
      this.sendControlFrame(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxReset,
          channelId: entry.channelId,
          reasonCode: decision.reasonCode,
          reason: resetError.message,
        }),
      );
      entry.socket.closeFromRemote(1009, resetError.message);
    });
  }

  private handleLocalChannelClose(entry: MuxChannelEntry, code: number, reason: string): void {
    if (this.channels.get(entry.channelId) !== entry) {
      return;
    }
    this.channels.delete(entry.channelId);
    const dropped = entry.flowControl.close();
    const closeError = new Error("Mux channel closed");
    for (const item of dropped) {
      item.frame.reject(closeError);
    }
    this.sendControlFrame(
      encodeMuxFrame({
        opcode: BinaryStreamMuxOpcode.MuxClose,
        channelId: entry.channelId,
        code: Math.max(0, Math.min(0xffff, code)),
        ...(reason ? { reason } : {}),
      }),
    );
  }

  private handlePhysicalMessage(rawData: unknown): void {
    if (this.closed) {
      return;
    }
    const bytes = toUint8Array(rawData);
    if (!bytes) {
      this.closePhysicalWithProtocolError("Expected binary mux frame");
      return;
    }

    let frame;
    try {
      frame = decodeMuxFrame(bytes);
    } catch (error) {
      if (error instanceof BinaryStreamCodecError) {
        this.closePhysicalWithProtocolError(error.message);
        return;
      }
      throw error;
    }

    switch (frame.opcode) {
      case BinaryStreamMuxOpcode.MuxOpen:
        this.handleMuxOpen(frame.channelId, frame.initialCreditBytes);
        return;
      case BinaryStreamMuxOpcode.MuxEnvelope:
        this.handleMuxEnvelope(frame.channelId, frame.payloadKind, frame.payload);
        return;
      case BinaryStreamMuxOpcode.MuxClose:
        this.handleMuxRemoteClose(frame.channelId, frame.code, frame.reason ?? "");
        return;
      case BinaryStreamMuxOpcode.MuxReset:
        this.handleMuxRemoteClose(frame.channelId, 1006, frame.reason ?? "Mux channel reset");
        return;
      case BinaryStreamMuxOpcode.MuxCredit:
        this.handleMuxCredit(frame.channelId, frame.creditBytes);
        return;
    }
  }

  private handleMuxOpen(channelId: number, initialCreditBytes: number): void {
    if (this.channels.has(channelId)) {
      this.sendControlFrame(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxReset,
          channelId,
          reasonCode: MuxResetReason.ProtocolError,
          reason: "Duplicate mux channelId",
        }),
      );
      return;
    }
    if (this.channels.size >= MAX_MUX_CHANNELS) {
      this.sendControlFrame(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxReset,
          channelId,
          reasonCode: MuxResetReason.BackpressureLimitExceeded,
          reason: "Too many mux channels",
        }),
      );
      return;
    }

    const entry = this.createChannelEntry({
      channelId,
      initialCreditBytes,
      bootstrapPlainFirstFrame: false,
      admitted: false,
    });
    this.channels.set(channelId, entry);

    const markAdmitted = () => {
      if (this.channels.get(channelId) !== entry) {
        return;
      }
      entry.admitted = true;
      const queued = entry.pendingInbound.splice(0);
      for (const payload of queued) {
        entry.socket.feed(payload);
      }
    };

    try {
      const admission = this.admitChannel(entry.socket);
      if (admission && typeof admission.then === "function") {
        void admission.then(markAdmitted, () => {
          this.handleMuxRemoteClose(channelId, 1011, "Failed to admit mux channel");
        });
      } else {
        markAdmitted();
      }
    } catch {
      this.handleMuxRemoteClose(channelId, 1011, "Failed to admit mux channel");
    }
  }

  private handleMuxEnvelope(
    channelId: number,
    payloadKind: "text" | "binary",
    payload: Uint8Array,
  ): void {
    const entry = this.channels.get(channelId);
    if (!entry) {
      this.sendControlFrame(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxReset,
          channelId,
          reasonCode: MuxResetReason.ChannelNotFound,
          reason: "Mux channel not found",
        }),
      );
      return;
    }

    let decodedPayload: string | Uint8Array;
    if (payloadKind === "text") {
      try {
        decodedPayload = decodeMuxTextPayload(payload);
      } catch (error) {
        if (error instanceof BinaryStreamCodecError) {
          this.handleMuxRemoteClose(channelId, 1007, error.message);
          this.sendControlFrame(
            encodeMuxFrame({
              opcode: BinaryStreamMuxOpcode.MuxReset,
              channelId,
              reasonCode: MuxResetReason.ProtocolError,
              reason: error.message,
            }),
          );
          return;
        }
        throw error;
      }
    } else {
      decodedPayload = payload;
    }

    const creditToSend = entry.creditAccumulator.recordConsumed(payload.byteLength);
    if (creditToSend !== null) {
      this.sendControlFrame(
        encodeMuxFrame({
          opcode: BinaryStreamMuxOpcode.MuxCredit,
          channelId,
          creditBytes: creditToSend,
        }),
      );
    }

    if (entry.admitted) {
      entry.socket.feed(decodedPayload);
    } else {
      entry.pendingInbound.push(decodedPayload);
    }
  }

  private handleMuxRemoteClose(channelId: number, code: number, reason: string): void {
    const entry = this.channels.get(channelId);
    if (!entry) {
      return;
    }
    this.channels.delete(channelId);
    const dropped = entry.flowControl.close();
    const closeError = new Error(reason || "Mux channel closed");
    for (const item of dropped) {
      item.frame.reject(closeError);
    }
    entry.socket.closeFromRemote(code, reason);
  }

  private handleMuxCredit(channelId: number, creditBytes: number): void {
    const entry = this.channels.get(channelId);
    if (!entry) {
      return;
    }
    const decision = entry.flowControl.applyCredit(creditBytes);
    for (const queued of decision.framesToSend) {
      this.transmitEnvelope(entry, queued.frame);
    }
  }

  private closePhysicalWithProtocolError(reason: string): void {
    this.handlePhysicalDisconnect(1002, reason);
    try {
      this.physicalSocket.close(1002, reason);
    } catch {
      // Best-effort close.
    }
  }

  private handlePhysicalDisconnect(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const entries = Array.from(this.channels.values());
    this.channels.clear();
    const disconnectError = new Error(reason || "Physical mux connection closed");
    for (const entry of entries) {
      const dropped = entry.flowControl.close();
      for (const item of dropped) {
        item.frame.reject(disconnectError);
      }
      entry.socket.closeFromRemote(code, reason);
    }
    this.onCloseCallback?.();
  }
}
