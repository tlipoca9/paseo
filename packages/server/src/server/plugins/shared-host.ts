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
  shuttingDown: boolean;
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
      this.host.finalizeSlotClose(this.slotId, null, "SIGTERM");
      return;
    }
    if (!this.terminateTimer) {
      this.terminateTimer = setTimeout(() => {
        this.host.finalizeSlotClose(this.slotId, null, "SIGTERM");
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
  private readonly slots = new Map<string, SharedPluginChild>();
  private readonly inFlightCounts = new Map<string, number>();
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
    return this.slots.size;
  }

  beginInFlight(pluginId: string): () => void {
    this.inFlightCounts.set(pluginId, (this.inFlightCounts.get(pluginId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.inFlightCounts.get(pluginId) ?? 1) - 1;
      if (count <= 0) this.inFlightCounts.delete(pluginId);
      else this.inFlightCounts.set(pluginId, count);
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
    this.slots.set(input.slotId, child);
    return child;
  }

  sendToHost(
    targetState: HostProcessState,
    message: SharedHostRequest,
    callback?: (error: Error | null) => void,
  ): boolean {
    if (this.hostState !== targetState || !targetState.channel.isConnected()) {
      callback?.(new Error("Shared plugin host is disconnected"));
      return false;
    }
    return targetState.channel.send(message, callback);
  }

  finalizeSlotClose(slotId: string, code: number | null, signal: NodeJS.Signals | null): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    this.slots.delete(slotId);
    slot.finishClose(code, signal);
    if (this.slots.size === 0) {
      this.scheduleIdleShutdown();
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
    if (this.hostState && !this.hostState.shuttingDown && this.hostState.channel.isConnected()) {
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
        this.logger.warn({ pid: child.pid, err: error }, "Shared plugin host channel error");
      },
    });

    const readyInfo = await new Promise<SharedHostInfo>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        onReadyMessage = null;
        channel.close();
        child.kill("SIGKILL");
        reject(new Error("Shared plugin host failed to become ready"));
      }, HOST_READY_TIMEOUT_MS);

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        onReadyMessage = null;
        clearTimeout(timeout);
        channel.close();
        reject(error);
      };

      onReadyMessage = (raw: unknown): void => {
        if (!isSharedHostMessage(raw) || raw.type !== "host.ready") return;
        if (settled) return;
        settled = true;
        onReadyMessage = null;
        clearTimeout(timeout);
        resolve({
          pid: raw.pid,
          runtimeKind: raw.runtimeKind,
          nodeVersion: raw.nodeVersion,
          runtimeAbiVersion: raw.runtimeAbiVersion,
        });
      };

      child.once("error", (error) => fail(error));
      child.once("close", (code, signal) => {
        resolveExited();
        fail(
          new Error(
            `Shared plugin host exited before ready (code=${String(code)}, signal=${String(signal)})`,
          ),
        );
      });
    });

    const state: HostProcessState = {
      child,
      channel,
      info: readyInfo,
      shuttingDown: false,
      exited,
    };
    attachedState = state;
    this.hostState = state;

    child.once("close", (code, signal) => {
      resolveExited();
      this.handleHostClose(state, code, signal);
    });

    this.logger.info(
      {
        pid: readyInfo.pid,
        runtimeKind: readyInfo.runtimeKind,
        nodeVersion: readyInfo.nodeVersion,
      },
      "Started shared plugin host",
    );
    return state;
  }

  private handleHostMessage(state: HostProcessState, raw: unknown): void {
    if (this.hostState !== state) return;
    if (!isSharedHostMessage(raw)) return;
    this.dispatchHostMessage(raw);
  }

  private dispatchHostMessage(message: SharedHostMessage): void {
    if (message.type === "host.ready") return;
    if (message.type === "compartment.message") {
      this.slots.get(message.slotId)?.deliverMessage(message.payload);
      return;
    }
    if (message.type === "compartment.log") {
      this.slots.get(message.slotId)?.deliverLog(message.stream, message.chunk);
      return;
    }
    if (message.type === "compartment.closed") {
      this.finalizeSlotClose(message.slotId, message.code, message.signal);
    }
  }

  private handleHostClose(
    state: HostProcessState,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    state.channel.close();
    if (this.hostState === state) {
      this.hostState = null;
    }
    this.clearIdleTimer();

    const affectedSlots = [...this.slots.values()];
    this.slots.clear();
    const affectedPluginIds = [...new Set(affectedSlots.map((slot) => slot.pluginId))];
    const inFlightPluginIds = [...this.inFlightCounts.keys()];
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

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    const state = this.hostState;
    if (!state || state.shuttingDown || this.slots.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.slots.size > 0 || this.hostState !== state) return;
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
    this.clearIdleTimer();
    if (this.hostState === state) {
      this.hostState = null;
    }
    const openSlots = [...this.slots.values()];
    this.slots.clear();
    if (state.channel.isConnected()) {
      state.channel.send({ type: "host.shutdown" } satisfies SharedHostRequest, () => undefined);
    }
    let killTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!state.child.killed) state.child.kill("SIGKILL");
    }, HOST_SHUTDOWN_FORCE_MS);
    killTimer.unref();
    try {
      await state.exited;
    } finally {
      if (killTimer) clearTimeout(killTimer);
      state.channel.close();
    }
    for (const slot of openSlots) {
      slot.finishClose(0, null);
    }
  }
}
