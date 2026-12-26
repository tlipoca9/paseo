import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import type pino from "pino";
import { attributeSharedHostCrash, type CrashAttribution } from "./execution-tier.js";
import {
  buildSharedHostEnv,
  createDefaultSharedHostRuntimePort,
  resolveSharedHostLaunchSpec,
  type SharedHostLaunchSpec,
  type SharedHostRuntimeKind,
  type SharedHostRuntimePort,
} from "./node-runtime.js";
import type { PluginProcessRequest } from "./plugin-process-protocol.js";
import type { PluginChild } from "./runtime.js";
import { SharedHostFrameChannel } from "./shared-host-channel.js";
import {
  isSharedHostMessage,
  type SharedHostMessage,
  type SharedHostRequest,
} from "./shared-host-protocol.js";

const DEFAULT_IDLE_GRACE_MS = 5_000;
const HOST_READY_TIMEOUT_MS = 10_000;
const HOST_SHUTDOWN_FORCE_MS = 2_000;
const TERMINATE_FALLBACK_MS = 250;

export interface SharedHostInfo {
  pid: number;
  runtimeKind: SharedHostRuntimeKind;
  nodeVersion: string;
  runtimeAbiVersion: string;
}

export interface SharedHostCrashEvent {
  attribution: CrashAttribution;
  affectedPluginIds: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface SharedPluginHostOptions {
  logger: pino.Logger;
  idleGraceMs?: number;
  runtimePort?: SharedHostRuntimePort;
  onHostCrash?: (event: SharedHostCrashEvent) => void;
}

export interface OpenSharedSlotInput {
  pluginId: string;
  slotId: string;
  serverBytecode?: Uint8Array | null;
}

interface HostProcessState {
  child: ChildProcess;
  channel: SharedHostFrameChannel;
  info: SharedHostInfo;
  slots: Map<string, SharedPluginChild>;
  inFlightCounts: Map<string, number>;
  shuttingDown: boolean;
  closed: boolean;
  exited: Promise<void>;
}

class SharedPluginChild extends EventEmitter implements PluginChild {
  connected = true;
  killed = false;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pluginId: string;
  readonly slotId: string;

  private readonly host: SharedPluginHost;
  private readonly hostState: HostProcessState;
  private readonly serverBytecode: Uint8Array | null;
  private closed = false;
  private terminateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(input: {
    host: SharedPluginHost;
    hostState: HostProcessState;
    pluginId: string;
    slotId: string;
    serverBytecode: Uint8Array | null;
  }) {
    super();
    this.host = input.host;
    this.hostState = input.hostState;
    this.pluginId = input.pluginId;
    this.slotId = input.slotId;
    this.serverBytecode = input.serverBytecode;
  }

  get pid(): number {
    return this.hostState.info.pid;
  }

  send(message: PluginProcessRequest, callback?: (error: Error | null) => void): boolean {
    if (!this.connected || this.closed) {
      callback?.(new Error(`Shared plugin slot is disconnected: ${this.pluginId}`));
      return false;
    }
    if (message.type === "initialize") {
      return this.host.sendToHost(
        this.hostState,
        {
          type: "compartment.open",
          slotId: this.slotId,
          pluginId: this.pluginId,
          request: message,
          serverBytecode: this.serverBytecode,
        },
        callback,
      );
    }
    return this.host.sendToHost(
      this.hostState,
      {
        type: "compartment.message",
        slotId: this.slotId,
        payload: message,
      },
      callback,
    );
  }

  kill(_signal?: NodeJS.Signals): boolean {
    if (this.killed && this.closed) return false;
    this.killed = true;
    this.requestTerminate();
    return true;
  }

  disconnect(): void {
    this.requestTerminate();
  }

  deliverMessage(payload: unknown): void {
    if (this.closed) return;
    this.emit("message", payload);
  }

  deliverLog(stream: "stdout" | "stderr", chunk: string | Uint8Array): void {
    if (this.closed) return;
    if (stream === "stdout") this.stdout.write(chunk);
    else this.stderr.write(chunk);
  }

  finishClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    if (this.terminateTimer) {
      clearTimeout(this.terminateTimer);
      this.terminateTimer = null;
    }
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }

  private requestTerminate(): void {
    if (this.closed) return;
    this.connected = false;
    if (this.hostState.channel.isConnected()) {
      this.host.sendToHost(this.hostState, {
        type: "compartment.terminate",
        slotId: this.slotId,
      });
    } else {
      this.host.finalizeSlotClose(this.hostState, this.slotId, null, "SIGTERM");
      return;
    }
    if (!this.terminateTimer) {
      this.terminateTimer = setTimeout(() => {
        this.host.finalizeSlotClose(this.hostState, this.slotId, null, "SIGTERM");
      }, TERMINATE_FALLBACK_MS);
      this.terminateTimer.unref();
    }
  }
}

export class SharedPluginHost {
  private readonly logger: pino.Logger;
  private readonly idleGraceMs: number;
  private readonly runtimePort: SharedHostRuntimePort;
  private readonly onHostCrash?: (event: SharedHostCrashEvent) => void;
  private cachedLaunchSpec: Promise<SharedHostLaunchSpec> | null = null;
  private hostState: HostProcessState | null = null;
  private startingHost: Promise<HostProcessState> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SharedPluginHostOptions) {
    this.logger = options.logger.child({ module: "shared-plugin-host" });
    this.idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
    this.runtimePort = options.runtimePort ?? createDefaultSharedHostRuntimePort(import.meta.url);
    this.onHostCrash = options.onHostCrash;
  }

  getHostInfo(): SharedHostInfo | null {
    return this.hostState ? { ...this.hostState.info } : null;
  }

  activeSlotCount(): number {
    return this.hostState?.slots.size ?? 0;
  }

  beginInFlight(pluginId: string): () => void {
    const targetState = this.hostState;
    if (!targetState || targetState.closed) {
      return () => undefined;
    }
    targetState.inFlightCounts.set(
      pluginId,
      (targetState.inFlightCounts.get(pluginId) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (targetState.inFlightCounts.get(pluginId) ?? 1) - 1;
      if (count <= 0) targetState.inFlightCounts.delete(pluginId);
      else targetState.inFlightCounts.set(pluginId, count);
    };
  }

  async openSlot(input: OpenSharedSlotInput): Promise<PluginChild> {
    this.clearIdleTimer();
    const state = await this.ensureHostStarted();
    const child = new SharedPluginChild({
      host: this,
      hostState: state,
      pluginId: input.pluginId,
      slotId: input.slotId,
      serverBytecode: input.serverBytecode ?? null,
    });
    state.slots.set(input.slotId, child);
    return child;
  }

  sendToHost(
    targetState: HostProcessState,
    message: SharedHostRequest,
    callback?: (error: Error | null) => void,
  ): boolean {
    if (this.hostState !== targetState || targetState.closed || !targetState.channel.isConnected()) {
      callback?.(new Error("Shared plugin host is disconnected"));
      return false;
    }
    return targetState.channel.send(message, callback);
  }

  finalizeSlotClose(
    targetState: HostProcessState,
    slotId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const slot = targetState.slots.get(slotId);
    if (!slot) return;
    targetState.slots.delete(slotId);
    slot.finishClose(code, signal);
    if (this.hostState === targetState && targetState.slots.size === 0) {
      this.scheduleIdleShutdown(targetState);
    }
  }

  async dispose(): Promise<void> {
    this.clearIdleTimer();
    const pendingStart = this.startingHost;
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    const state = this.hostState;
    if (!state) return;
    await this.shutdownHostState(state);
  }

  private async ensureHostStarted(): Promise<HostProcessState> {
    if (
      this.hostState &&
      !this.hostState.shuttingDown &&
      !this.hostState.closed &&
      this.hostState.channel.isConnected()
    ) {
      return this.hostState;
    }
    if (this.startingHost) return this.startingHost;
    const pending = this.spawnHostProcess().finally(() => {
      if (this.startingHost === pending) this.startingHost = null;
    });
    this.startingHost = pending;
    return pending;
  }

  private async resolveLaunchSpec(): Promise<SharedHostLaunchSpec> {
    if (!this.cachedLaunchSpec) {
      this.cachedLaunchSpec = resolveSharedHostLaunchSpec(this.runtimePort);
    }
    return this.cachedLaunchSpec;
  }

  private async spawnHostProcess(): Promise<HostProcessState> {
    const spec = await this.resolveLaunchSpec();
    const env = buildSharedHostEnv(this.runtimePort.env, spec.kind);
    // Use dedicated binary-framed pipes (fd 0 parent->child, fd 3 child->parent) instead of Node's
    // V8 serialization:"advanced" IPC so an Electron daemon can safely host pure system Node of
    // any >= 22.16 version without V8 structured-clone format mismatches.
    const child = spawn(spec.execPath, [...spec.execArgv, spec.entryPath], {
      env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

    const stdin = child.stdin;
    const frameReadable = child.stdio[3];
    if (!stdin || !(frameReadable instanceof Readable)) {
      child.kill("SIGKILL");
      throw new Error("Shared plugin host binary frame pipes are unavailable");
    }

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString().trim();
      if (text.length > 0) {
        this.logger.warn({ pid: child.pid, stderr: text }, "Shared plugin host stderr");
      }
    });

    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    let attachedState: HostProcessState | null = null;
    let onReadyMessage: ((raw: unknown) => void) | null = null;
    let failPendingReady: ((error: Error) => void) | null = null;

    const handleChannelFailure = (error: Error | null): void => {
      if (failPendingReady) {
        if (!child.killed) child.kill("SIGKILL");
        failPendingReady(error ?? new Error("Shared plugin host channel closed before ready"));
        return;
      }
      if (!attachedState || attachedState.shuttingDown || attachedState.closed) return;
      if (error) {
        this.logger.warn({ pid: child.pid, err: error }, "Shared plugin host channel error");
      } else {
        this.logger.warn({ pid: child.pid }, "Shared plugin host channel closed unexpectedly");
      }
      if (!attachedState.child.killed) attachedState.child.kill("SIGKILL");
      const code = attachedState.child.exitCode;
      const signal = attachedState.child.signalCode ?? "SIGKILL";
      this.handleHostClose(attachedState, code, signal);
    };

    const channel = new SharedHostFrameChannel({
      readable: frameReadable,
      writable: stdin,
      onMessage: (raw) => {
        if (onReadyMessage) {
          onReadyMessage(raw);
          return;
        }
        if (attachedState) {
          this.handleHostMessage(attachedState, raw);
        }
      },
      onError: (error) => {
        handleChannelFailure(error);
      },
      onClose: () => {
        handleChannelFailure(null);
      },
    });

    const state = await new Promise<HostProcessState>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        onReadyMessage = null;
        failPendingReady = null;
        clearTimeout(timeout);
        channel.close();
        if (!child.killed) child.kill("SIGKILL");
        reject(error);
      };
      failPendingReady = fail;

      const timeout = setTimeout(() => {
        fail(new Error("Shared plugin host failed to become ready"));
      }, HOST_READY_TIMEOUT_MS);

      onReadyMessage = (raw: unknown): void => {
        if (!isSharedHostMessage(raw) || raw.type !== "host.ready") return;
        if (settled) return;
        settled = true;
        onReadyMessage = null;
        failPendingReady = null;
        clearTimeout(timeout);
        const readyState: HostProcessState = {
          child,
          channel,
          info: {
            pid: raw.pid,
            runtimeKind: raw.runtimeKind,
            nodeVersion: raw.nodeVersion,
            runtimeAbiVersion: raw.runtimeAbiVersion,
          },
          slots: new Map(),
          inFlightCounts: new Map(),
          shuttingDown: false,
          closed: false,
          exited,
        };
        attachedState = readyState;
        this.hostState = readyState;
        resolve(readyState);
      };

      child.once("error", (error) => {
        if (attachedState) {
          this.handleHostClose(attachedState, null, "SIGKILL");
        } else {
          fail(error);
        }
      });
      child.once("close", (code, signal) => {
        resolveExited();
        if (attachedState) {
          this.handleHostClose(attachedState, code, signal);
        } else {
          fail(
            new Error(
              `Shared plugin host exited before ready (code=${String(code)}, signal=${String(signal)})`,
            ),
          );
        }
      });
    });

    this.logger.info(
      {
        pid: state.info.pid,
        runtimeKind: state.info.runtimeKind,
        nodeVersion: state.info.nodeVersion,
      },
      "Started shared plugin host",
    );
    return state;
  }

  private handleHostMessage(state: HostProcessState, raw: unknown): void {
    if (this.hostState !== state || state.closed) return;
    if (!isSharedHostMessage(raw)) return;
    this.dispatchHostMessage(state, raw);
  }

  private dispatchHostMessage(state: HostProcessState, message: SharedHostMessage): void {
    if (message.type === "host.ready") return;
    if (message.type === "compartment.message") {
      state.slots.get(message.slotId)?.deliverMessage(message.payload);
      return;
    }
    if (message.type === "compartment.log") {
      state.slots.get(message.slotId)?.deliverLog(message.stream, message.chunk);
      return;
    }
    if (message.type === "compartment.closed") {
      this.finalizeSlotClose(state, message.slotId, message.code, message.signal);
    }
  }

  private handleHostClose(
    state: HostProcessState,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (state.closed) return;
    state.closed = true;
    state.channel.close();
    if (this.hostState === state) {
      this.hostState = null;
      this.clearIdleTimer();
    }

    const affectedSlots = [...state.slots.values()];
    state.slots.clear();
    const affectedPluginIds = [...new Set(affectedSlots.map((slot) => slot.pluginId))];
    const inFlightPluginIds = [...state.inFlightCounts.keys()];
    state.inFlightCounts.clear();
    const wasCrash = !state.shuttingDown && affectedSlots.length > 0;

    if (wasCrash) {
      const attribution = attributeSharedHostCrash(inFlightPluginIds);
      this.logger.warn(
        {
          pid: state.info.pid,
          code,
          signal,
          attribution,
          affectedPluginIds,
        },
        "Shared plugin host crashed unexpectedly",
      );
      this.onHostCrash?.({
        attribution,
        affectedPluginIds,
        code,
        signal,
      });
    }

    for (const slot of affectedSlots) {
      slot.finishClose(code, signal);
    }
  }

  private scheduleIdleShutdown(state: HostProcessState): void {
    this.clearIdleTimer();
    if (this.hostState !== state || state.shuttingDown || state.closed || state.slots.size > 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.hostState !== state || state.slots.size > 0 || state.closed) return;
      void this.shutdownHostState(state);
    }, this.idleGraceMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async shutdownHostState(state: HostProcessState): Promise<void> {
    if (state.shuttingDown) {
      await state.exited;
      return;
    }
    state.shuttingDown = true;
    if (this.hostState === state) {
      this.hostState = null;
      this.clearIdleTimer();
    }
    const openSlots = [...state.slots.values()];
    state.slots.clear();
    state.inFlightCounts.clear();
    if (state.channel.isConnected()) {
      state.channel.send({ type: "host.shutdown" } satisfies SharedHostRequest, () => undefined);
    }
    const killTimer = setTimeout(() => {
      if (!state.child.killed) state.child.kill("SIGKILL");
    }, HOST_SHUTDOWN_FORCE_MS);
    killTimer.unref();
    try {
      await state.exited;
    } finally {
      clearTimeout(killTimer);
      state.channel.close();
    }
    for (const slot of openSlots) {
      slot.finishClose(0, null);
    }
  }
}
