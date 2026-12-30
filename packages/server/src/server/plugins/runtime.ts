import { validateWorktreePath } from "../../utils/worktree-path.js";
import type { PluginHookPayload } from "@getpaseo/plugin/server";
import type { PluginLifecycleBeforeName, PluginWireBeforeRequests } from "./lifecycle/index.js";
import { SessionAttachments, type SessionOpenPlugin } from "./session-attachments.js";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import {
  ProviderInspectionSchema,
  ProviderUpdateCheckSchema,
  ProviderUpdateResultSchema,
  ProviderStatusSchema,
  type ProviderInspection,
  type ProviderUpdateCheck,
  type ProviderUpdateContext,
  type ProviderUpdateReport,
  type ProviderUpdateResult,
  type ProviderInstallationContext,
  type ProviderUpdateCheckContext,
  type ProviderStatus,
  type ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";
import type {
  PluginHookEvents,
  PluginHookAgent,
  PluginServerPaseoApi,
  PluginTurnFinishDecision,
  PluginTurnFinishEvent,
  AgentToolResult,
  PluginWorktreeCreateInput,
  PluginWorktreeRemoveRequest,
  PluginWorktreeRestoreRequest,
  TunnelEvent,
  TunnelProviderStatus,
  TunnelTarget,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  validateBeforeRequest,
  validateBeforeResult,
  validateTurnFinishDecision,
  validateTurnFinishEvent,
} from "./lifecycle/index.js";
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import type pino from "pino";
import {
  PROVIDER_CAPABILITIES,
  requireProviderCapabilities,
  type ProviderConnectRequest,
  type ProviderCatalogOptions,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import type { PluginLogEntry } from "@getpaseo/protocol/messages";
import { compileDirectoryPlugin } from "./compiler.js";
import {
  PluginHostSupervisor,
  parsePluginProcessMessage,
  type CircuitBreakerStore,
  type ContentAddressedCompileCache,
  type PluginExecutionState,
  type PluginExecutionTier,
  type SharedHostInfo,
  type SharedHostRuntimePort,
} from "./host-supervisor.js";
export type { PluginExecutionState, PluginExecutionTier };
import type { PluginRequirements } from "@getpaseo/protocol/messages";
import type {
  PluginProcessMessage,
  PluginProcessRequest,
  PluginProviderMetadata,
  PluginTunnelProviderMetadata,
  PluginUsageSourceMetadata,
  PluginWorktreeManagerCapabilities,
} from "./plugin-process-protocol.js";
import { TunnelProviderStatusSchema } from "./plugin-process-protocol.js";
import {
  BufferedPluginSubscription,
  type PluginRuntimeSubscription,
} from "./runtime-subscription.js";
import { PluginSessionSocket } from "./session-socket.js";
import { InternalPluginChild } from "./internal-child.js";
import { evaluateBundle } from "./bundle-evaluator.js";
import { PluginNotificationDispatcher, type ValidatedPluginNotification } from "./notifications.js";
import type { PluginActivityHostPort } from "../agent-activity/plugin-registry.js";

const REQUEST_TIMEOUT_MS = 30_000;
const ACTIVITY_STOP_TIMEOUT_MS = 15_000;
const MAX_BUFFERED_ACTIVITY_FRAMES = 4_096;
const HANDOFF_HOOK_TIMEOUT_MS = 60_000;
const WORKTREE_MANAGER_TIMEOUT_MS = 120_000;
const TOOL_CALL_TIMEOUT_MS = 10 * 60_000;

type BufferedActivityFrame = Extract<
  PluginProcessMessage,
  { type: "activity.upsert" | "activity.remove" | "activity.clear_agent" }
>;

function isActivityFrame(message: PluginProcessMessage): message is BufferedActivityFrame {
  return (
    message.type === "activity.upsert" ||
    message.type === "activity.remove" ||
    message.type === "activity.clear_agent"
  );
}

const worktreeCreateResultSchema = z
  .object({ type: z.literal("created"), path: z.string().min(1) })
  .strict()
  .nullable();
const worktreeRemoveResultSchema = z
  .object({ type: z.literal("removed") })
  .strict()
  .nullable();
const worktreeRestoreResultSchema = z
  .object({ type: z.literal("restored"), path: z.string().min(1) })
  .strict()
  .nullable();

export interface PluginWorktreeManagerRuntime {
  hasWorktreeManager(options?: {
    operation?: "create" | "remove" | "restore";
    preferredPluginId?: string;
  }): boolean;
  createWorktree(
    request: PluginWorktreeCreateInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ pluginId: string; path: string } | null>;
  removeWorktree(
    request: PluginWorktreeRemoveRequest,
    options?: { preferredPluginId?: string; signal?: AbortSignal },
  ): Promise<{ pluginId: string } | null>;
  restoreWorktree(
    request: PluginWorktreeRestoreRequest,
    options?: { preferredPluginId?: string; signal?: AbortSignal },
  ): Promise<{ pluginId: string; path: string } | null>;
}
const MAX_LOG_ENTRIES = 500;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_LOG_LINE_BYTES = 16 * 1024;
const SOFT_SHUTDOWN_TIMEOUT_MS = 2_000;

interface PluginOutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
}

export interface PluginChild {
  readonly pid?: number;
  connected: boolean;
  killed: boolean;
  stdout?: PluginOutputStream | null;
  stderr?: PluginOutputStream | null;
  send(message: PluginProcessRequest, callback?: (error: Error | null) => void): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  disconnect(): void;
  on(event: "message", listener: (message: unknown) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

interface PendingInvocation {
  resolve: (output: unknown) => void;
  reject: (error: Error) => void;
  /** Absent for requests without a deadline. */
  timeout?: ReturnType<typeof setTimeout>;
  report?: (report: ProviderUpdateReport) => void;
}

interface PluginRequestOptions {
  signal?: AbortSignal;
  /** Receives `provider.installation.report` messages for the request. */
  report?: (report: ProviderUpdateReport) => void;
  /** Overrides the default per-message timeout (e.g. shared budget across serial worktree managers). */
  timeoutMs?: number;
}

interface LoadedPlugin {
  id: string;
  instanceId: string;
  requirements: PluginRequirements | undefined;
  clientBundle: string;
  /** Lets a client that already holds this bundle skip downloading it again. */
  clientBundleHash: string;
  methods: ReadonlySet<string>;
  subscriptionMethods: ReadonlySet<string>;
  subscriptions: Map<string, BufferedPluginSubscription>;
  hooks: string[];
  worktreeManager: PluginWorktreeManagerCapabilities | null;
  providers: readonly PluginProviderMetadata[];
  usageSources: readonly PluginUsageSourceMetadata[];
  tunnelProviders: readonly PluginTunnelProviderMetadata[];
  child: PluginChild | null;
  outputCapture: PluginOutputCapture | null;
  pending: Map<string, PendingInvocation>;
  providerConnections: Map<string, RemoteProviderConnection>;
  providerConnectionTombstones: Set<string>;
  tunnelExposures: Map<string, RemoteTunnelExposure>;
  sessionSocket: PluginSessionSocket | null;
  sessionClosed: Promise<void> | null;
  published: boolean;
  bufferedActivities: BufferedActivityFrame[];
}

/** The session socket a loaded plugin currently speaks through. */
interface PluginSessionBinding {
  socket: PluginSessionSocket;
  reattaching: boolean;
  plugin: LoadedPlugin | null;
}

interface PluginFrameInput {
  session: PluginSessionBinding;
  pluginId: string;
  child: PluginChild;
  sessionHost: PluginPaseoSessionHost;
  frame: string | Uint8Array;
  isBinary: boolean;
}

interface PendingProviderSend {
  input: ProviderInput;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface RemoteProviderConnection {
  request: ProviderConnectRequest;
  capabilities: readonly string[];
  listeners: Set<(event: ProviderEvent) => void>;
  pendingSends: Map<string, PendingProviderSend>;
  sessions: Map<string, readonly string[]>;
  connected: boolean;
  closed: boolean;
  closedPromise: Promise<void>;
  resolveConnected(connection: ProviderConnection): void;
  rejectConnected(error: Error): void;
  resolveClosed(): void;
  rejectClosed(error: Error): void;
}

interface RemoteTunnelExposure {
  onEvent(event: TunnelEvent): void;
  onClosed(error?: string): void;
  closed: boolean;
  closedPromise: Promise<void>;
  resolveClosed(): void;
}

const sessionSearchInput = z
  .object({
    query: z.string().optional(),
    workspaceId: z.string().optional(),
    workspaceIds: z.array(z.string()).optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();

export interface PluginRuntimeDependencies {
  searchSessions?: PluginServerPaseoApi["sessions"]["search"];
  compileCacheDirectory?: string;
  compileCache?: ContentAddressedCompileCache;
  circuitBreakerPath?: string;
  circuitBreakerStore?: CircuitBreakerStore;
  sharedHostIdleGraceMs?: number;
  sharedHostRuntimePort?: SharedHostRuntimePort;
  onRegistrationsChanged?: (pluginId: string) => void;
  settingsDirectory?: string;
  onSettingsChanged?: (pluginId: string, settingsId: string) => void;
  onTunnelProvidersChanged?: (pluginId: string) => void;
  spawnChild?: () => PluginChild;
  sessionHost?: PluginPaseoSessionHost;
  activityRegistry?: PluginActivityHostPort;
  activityStopTimeoutMs?: number;
  deferDaemonReady?: boolean;
}

interface PluginLogTail {
  entries: PluginLogEntry[];
  bytes: number;
  nextSequence: number;
}

class PluginOutputCapture {
  private readonly pending = new Map<PluginLogEntry["stream"], Buffer>([
    ["stdout", Buffer.alloc(0)],
    ["stderr", Buffer.alloc(0)],
  ]);
  private readonly overflowed = new Set<PluginLogEntry["stream"]>();
  private readonly lastActivity = new Map<PluginLogEntry["stream"], number>();
  private activitySequence = 0;
  private flushed = false;

  constructor(
    child: PluginChild,
    private readonly emit: (stream: PluginLogEntry["stream"], message: string) => void,
  ) {
    child.stdout?.on("data", (chunk) => this.write("stdout", chunk));
    child.stderr?.on("data", (chunk) => this.write("stderr", chunk));
    child.on("close", () => this.flush());
  }

  private write(stream: PluginLogEntry["stream"], chunk: Buffer | string): void {
    if (this.flushed) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(0x0a, offset);
      const end = newline === -1 ? data.length : newline;
      this.append(stream, data.subarray(offset, end));
      if (newline === -1) return;
      this.emitLine(stream);
      offset = newline + 1;
    }
  }

  private append(stream: PluginLogEntry["stream"], chunk: Buffer): void {
    if (chunk.length > 0) this.lastActivity.set(stream, ++this.activitySequence);
    const current = this.pending.get(stream) ?? Buffer.alloc(0);
    const remaining = MAX_LOG_LINE_BYTES - current.length;
    if (chunk.length > remaining) this.overflowed.add(stream);
    if (remaining <= 0) return;
    this.pending.set(stream, Buffer.concat([current, chunk.subarray(0, remaining)]));
  }

  private emitLine(stream: PluginLogEntry["stream"]): void {
    let line = this.pending.get(stream) ?? Buffer.alloc(0);
    if (!this.overflowed.has(stream) && line.at(-1) === 0x0d) line = line.subarray(0, -1);
    this.emit(stream, line.toString("utf8"));
    this.pending.set(stream, Buffer.alloc(0));
    this.overflowed.delete(stream);
    this.lastActivity.delete(stream);
  }

  private flush(): void {
    if (this.flushed) return;
    this.flushed = true;
    const pendingStreams = (["stdout", "stderr"] as const)
      .filter(
        (stream) => (this.pending.get(stream)?.length ?? 0) > 0 || this.overflowed.has(stream),
      )
      .sort(
        (left, right) => (this.lastActivity.get(left) ?? 0) - (this.lastActivity.get(right) ?? 0),
      );
    for (const stream of pendingStreams) {
      this.emitLine(stream);
    }
  }
}

export interface PluginPaseoSessionHost {
  attachPluginSocket(
    pluginId: string,
    socket: PluginSessionSocket,
  ): Promise<{ closed: Promise<void> }>;
  sendPluginNotification?(notification: ValidatedPluginNotification): void | Promise<void>;
}

function resolveWorkerUrl(): URL {
  return new URL(
    import.meta.url.endsWith(".ts") ? "./plugin-process.ts" : "./plugin-process.js",
    import.meta.url,
  );
}

function resolveWorkerExecArgv(): string[] {
  if (!import.meta.url.endsWith(".ts")) return [];
  const loaderUrl = new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
  const importSource = [
    'import { register } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
  ].join(" ");
  return [
    "--experimental-strip-types",
    "--import",
    `data:text/javascript,${encodeURIComponent(importSource)}`,
  ];
}

function spawnPluginChild(): PluginChild {
  return fork(fileURLToPath(resolveWorkerUrl()), [], {
    execArgv: resolveWorkerExecArgv(),
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  }) as PluginChild;
}

// Kill only. Node never emits "close" for a child whose IPC channel the parent disconnected, and
// "close" is how the runtime learns that a plugin exited; the channel closes with the process.
function terminatePluginChild(child: PluginChild): void {
  if (!child.killed) child.kill();
}

function hashClientBundle(clientBundle: string): string {
  return createHash("sha256").update(clientBundle).digest("hex");
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonTransportValue<Value>(value: Value): Value {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Provider value is not JSON-serializable");
  return JSON.parse(encoded) as Value;
}

function isInstallationRequest(message: PluginProcessRequest): boolean {
  return (
    message.type === "provider.installation.inspect" ||
    message.type === "provider.installation.check_updates" ||
    message.type === "provider.installation.update"
  );
}

function isWorktreeManagerRequest(message: PluginProcessRequest): boolean {
  return (
    message.type === "worktree.create" ||
    message.type === "worktree.remove" ||
    message.type === "worktree.restore"
  );
}

function requestTimeoutMs(message: PluginProcessRequest): number | null {
  if (message.type === "tool.call") return TOOL_CALL_TIMEOUT_MS;
  if (message.type === "activity.stop") return ACTIVITY_STOP_TIMEOUT_MS;
  if (message.type === "hook" && message.name === "agent.handoff.before") {
    return HANDOFF_HOOK_TIMEOUT_MS;
  }
  if (isWorktreeManagerRequest(message)) return WORKTREE_MANAGER_TIMEOUT_MS;
  // An updater runs as long as it needs; daemon shutdown aborts it.
  if (message.type === "provider.installation.update") return null;
  return REQUEST_TIMEOUT_MS;
}

function send(child: PluginChild, message: PluginProcessRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    child.send(message, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

class CorePluginRuntime {
  protected readonly supervisor: PluginHostSupervisor;
  private readonly plugins = new Map<string, LoadedPlugin>();
  private readonly liveChildren = new Set<PluginChild>();
  private daemonReady: boolean;
  private readonly pendingEvents = new Set<Promise<void>>();
  private readonly logTails = new Map<string, PluginLogTail>();
  private readonly logger: pino.Logger;
  private readonly spawnChild: () => PluginChild;
  private sessionHost: PluginPaseoSessionHost | null;
  private activityRegistry: PluginActivityHostPort | null;
  private readonly listeners = new Set<(pluginId: string, error?: string) => void>();
  private readonly notifications: PluginNotificationDispatcher;
  /** What `agent.open.before` plugins attached to each live session. */
  readonly sessionAttachments: SessionAttachments;

  constructor(
    logger: pino.Logger,
    private readonly daemonVersion: string,
    private readonly dependencies: PluginRuntimeDependencies = {},
  ) {
    this.daemonReady = dependencies.deferDaemonReady !== true;
    this.logger = logger.child({ module: "plugins" });
    this.spawnChild = dependencies.spawnChild ?? spawnPluginChild;
    this.supervisor = new PluginHostSupervisor({
      logger: this.logger,
      daemonVersion,
      spawnChild: this.spawnChild,
      useCustomChildSpawner: dependencies.spawnChild !== undefined,
      compileCacheDirectory: dependencies.compileCacheDirectory,
      compileCache: dependencies.compileCache,
      circuitBreakerPath: dependencies.circuitBreakerPath,
      circuitBreakerStore: dependencies.circuitBreakerStore,
      sharedHostIdleGraceMs: dependencies.sharedHostIdleGraceMs,
      sharedHostRuntimePort: dependencies.sharedHostRuntimePort,
      host: {
        hasActivePlugin: (id) => this.plugins.has(id),
        activePluginIds: () => new Set(this.plugins.keys()),
        getActivePid: (id) => this.plugins.get(id)?.child?.pid ?? null,
        getActiveTierHint: (id) => {
          const p = this.plugins.get(id);
          return !p
            ? null
            : p.child === null
              ? "client_only"
              : p.child instanceof InternalPluginChild
                ? "builtin"
                : "process";
        },
        getActiveHookPlugins: (h) =>
          [...this.plugins.values()]
            .filter((p) => p.hooks.includes(h))
            .map((p) => p.id)
            .sort((a, b) => a.localeCompare(b)),
        dispatchHook: (id, name, input, signal) => {
          const p = this.plugins.get(id);
          return p
            ? this.request(p, { type: "hook", requestId: randomUUID(), name, input }, { signal })
            : Promise.resolve(undefined);
        },
        isPluginBusy: (id) => {
          const p = this.plugins.get(id);
          return (
            p !== undefined &&
            (p.pending.size > 0 ||
              p.subscriptions.size > 0 ||
              p.providerConnections.size > 0 ||
              p.tunnelExposures.size > 0 ||
              this.sessionAttachments.hasAttachedPlugin(id) ||
              (this.activityRegistry?.hasBusyEntries(id) ?? false))
          );
        },
        launchWithLease: async ({ spec, child, lease }) => {
          const loaded = await this.launchPlugin({
            pluginId: spec.pluginId,
            pluginDirectory: spec.directory,
            requirements: spec.manifest.requirements,
            child,
            bundle: spec.serverBundle,
            clientBundle: spec.clientBundle,
          });
          if (!lease.canCommit()) {
            await this.stopPlugin(loaded);
            return false;
          }
          this.publishPlugin(loaded);
          return true;
        },
        unloadIdlePlugin: async (id) => {
          const p = this.plugins.get(id);
          if (!p) return;
          this.plugins.delete(id);
          this.notifications.clearPlugin(id);
          this.activityRegistry?.clearPlugin(p.id, p.instanceId);
          this.appendLog(id, "stdout", "[paseo] Unloading idle plugin");
          await this.stopPlugin(p);
        },
        prepareRecovery: (id) => {
          const p = this.plugins.get(id);
          if (!p?.child) return null;
          p.sessionSocket?.peerClosed();
          return {
            child: p.child,
            waitForSessionClose: async () => {
              await p.sessionClosed;
            },
          };
        },
        failRecovery: (id, err) => {
          const p = this.plugins.get(id);
          this.plugins.delete(id);
          this.activityRegistry?.clearPlugin(id, p?.instanceId);
          this.appendLog(id, "stderr", `[paseo] Plugin recovery failed: ${describeError(err)}`);
          this.notify(id, `Plugin recovery failed: ${describeError(err)}`);
        },
        appendLog: (id, s, m) => this.appendLog(id, s, m),
        trackPendingEvent: (p) => {
          this.pendingEvents.add(p);
          void p.finally(() => this.pendingEvents.delete(p));
        },
        onRegistrationsChanged: dependencies.onRegistrationsChanged,
      },
    });
    this.sessionHost = dependencies.sessionHost ?? null;
    this.activityRegistry = dependencies.activityRegistry ?? null;
    this.notifications = new PluginNotificationDispatcher({
      deliver: (notification) => this.sessionHost?.sendPluginNotification?.(notification),
    });
    this.sessionAttachments = new SessionAttachments(
      {
        activateSessionOpenPlugins: () => this.supervisor.ensureHookActivated("agent.open.before"),
        sessionOpenPlugins: () => this.sessionOpenPlugins(),
        detachEverywhere: (agentId) => this.detachTools(agentId),
      },
      this.logger,
    );
  }

  bindPaseoSessionHost(sessionHost: PluginPaseoSessionHost): void {
    if (this.plugins.size > 0)
      throw new Error("Cannot replace the plugin session host while running");
    this.sessionHost = sessionHost;
  }

  bindActivityRegistry(registry: PluginActivityHostPort): void {
    if (this.plugins.size > 0)
      throw new Error("Cannot replace the plugin activity registry while running");
    this.activityRegistry = registry;
  }

  subscribe(listener: (pluginId: string, error?: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async startPlugin(
    pluginId: string,
    configuredPath: string,
    canPublish: () => boolean = () => true,
  ): Promise<void> {
    if (this.plugins.has(pluginId)) throw new Error(`Plugin is already running: ${pluginId}`);
    this.appendLog(pluginId, "stdout", "[paseo] Loading plugin");
    const loaded = await this.loadDirectoryPlugin(pluginId, configuredPath, canPublish).catch(
      (error) => {
        this.appendLog(
          pluginId,
          "stderr",
          `[paseo] Plugin failed to load: ${describeError(error)}`,
        );
        throw error;
      },
    );
    if (!loaded) {
      this.appendLog(pluginId, "stdout", "[paseo] Plugin ready");
      return;
    }
    if (!canPublish()) {
      await this.stopPlugin(loaded);
      throw new Error(`Plugin start cancelled: ${pluginId}`);
    }
    this.publishPlugin(loaded);
    this.appendLog(pluginId, "stdout", "[paseo] Plugin ready");
  }

  async startBuiltinPlugin(input: { id: string; directory: string }): Promise<void> {
    if (this.plugins.has(input.id)) throw new Error(`Plugin is already running: ${input.id}`);
    this.appendLog(input.id, "stdout", "[paseo] Loading plugin");
    const directory = path.resolve(input.directory);
    const bundles = await this.supervisor.compileDirectory(directory, input.id);
    const { manifest } = bundles;
    if (!bundles.serverBundle) throw new Error(`Built-in plugin ${input.id} needs a server entry`);
    const loaded = await this.launchPlugin({
      pluginId: input.id,
      pluginDirectory: directory,
      requirements: manifest.requirements,
      child: new InternalPluginChild(evaluateBundle(bundles.serverBundle)),
      bundle: "",
      clientBundle: bundles.clientBundle ?? "",
    });
    this.publishPlugin(loaded);
    this.appendLog(input.id, "stdout", "[paseo] Plugin ready");
  }

  async validatePlugin(configuredPath: string): Promise<void> {
    await compileDirectoryPlugin(path.resolve(configuredPath), this.daemonVersion);
  }

  async stopPluginById(pluginId: string): Promise<boolean> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) return false;
    this.plugins.delete(pluginId);
    this.notifications.clearPlugin(pluginId);
    this.activityRegistry?.clearPlugin(loaded.id, loaded.instanceId);
    this.rejectPending(loaded, `Plugin stopped: ${pluginId}`);
    await this.stopPlugin(loaded);
    return true;
  }

  async stopPluginActivity(
    pluginId: string,
    agentId: string,
    itemId?: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded?.child) throw new Error(`Plugin is not available: ${pluginId}`);
    await this.request(
      loaded,
      {
        type: "activity.stop",
        requestId: randomUUID(),
        agentId,
        ...(itemId !== undefined ? { id: itemId } : {}),
      },
      {
        signal: options?.signal,
        timeoutMs:
          options?.timeoutMs ?? this.dependencies.activityStopTimeoutMs ?? ACTIVITY_STOP_TIMEOUT_MS,
      },
    );
  }

  catalog(): Array<{
    id: string;
    clientBundle: string;
    clientBundleHash: string;
    requirements?: PluginRequirements;
  }> {
    return [...this.plugins.values()]
      .map(({ id, clientBundle, clientBundleHash, requirements }) => ({
        id,
        clientBundle,
        clientBundleHash,
        requirements,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  getProviderRegistrations(pluginId: string): readonly PluginProviderMetadata[] {
    return this.plugins.get(pluginId)?.providers ?? [];
  }

  getUsageSourceRegistrations(pluginId: string): readonly PluginUsageSourceMetadata[] {
    return this.plugins.get(pluginId)?.usageSources ?? [];
  }

  getTunnelProviderRegistrations(pluginId: string): readonly PluginTunnelProviderMetadata[] {
    return this.plugins.get(pluginId)?.tunnelProviders ?? [];
  }

  async getTunnelProviderStatus(
    pluginId: string,
    providerId: string,
    options?: { signal?: AbortSignal },
  ): Promise<TunnelProviderStatus> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.tunnelProviders.some((provider) => provider.id === providerId)) {
      throw new Error(`Plugin ${pluginId} does not contribute tunnel provider ${providerId}`);
    }
    return TunnelProviderStatusSchema.parse(
      await this.request(
        loaded,
        { type: "tunnel.status", requestId: randomUUID(), providerId },
        { signal: options?.signal },
      ),
    );
  }

  openTunnel(
    pluginId: string,
    providerId: string,
    exposureId: string,
    target: TunnelTarget,
    callbacks: {
      onEvent(event: TunnelEvent): void;
      onClosed(error?: string): void;
    },
  ): { close(): Promise<void> } {
    const loaded = this.plugins.get(pluginId);
    if (!loaded?.child) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.tunnelProviders.some((provider) => provider.id === providerId)) {
      throw new Error(`Plugin ${pluginId} does not contribute tunnel provider ${providerId}`);
    }
    if (loaded.tunnelExposures.has(exposureId)) {
      throw new Error(`Duplicate tunnel exposure: ${exposureId}`);
    }
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const state: RemoteTunnelExposure = {
      onEvent: callbacks.onEvent,
      onClosed: callbacks.onClosed,
      closed: false,
      closedPromise,
      resolveClosed,
    };
    const finish = (error?: string) => {
      if (state.closed) return;
      state.closed = true;
      loaded.tunnelExposures.delete(exposureId);
      state.resolveClosed();
      state.onClosed(error);
    };
    loaded.tunnelExposures.set(exposureId, state);
    void send(loaded.child, {
      type: "tunnel.open",
      exposureId,
      providerId,
      target,
    }).catch((error) => {
      finish(describeError(error));
    });
    return {
      close: async () => {
        if (state.closed) return;
        if (loaded.child?.connected) {
          await send(loaded.child, { type: "tunnel.close", exposureId }).catch(() => undefined);
        } else {
          finish();
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            state.closedPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                finish();
                resolve();
              }, 5_000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    };
  }

  fetchUsage(pluginId: string, sourceId: string, input: unknown): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return this.request(loaded, { type: "usage.fetch", requestId: randomUUID(), sourceId, input });
  }

  discoverUsage(pluginId: string, sourceId: string, scope: UsageScope): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return this.request(loaded, {
      type: "usage.discover",
      requestId: randomUUID(),
      sourceId,
      scope,
    });
  }

  async getProviderStatus(
    pluginId: string,
    providerId: string,
    request: ProviderStatusRequest,
  ): Promise<ProviderStatus> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderStatusSchema.parse(
      await this.request(loaded, {
        type: "provider.status",
        requestId: randomUUID(),
        providerId,
        request,
      }),
    );
  }

  async inspectProviderInstallation(
    pluginId: string,
    providerId: string,
    context: ProviderInstallationContext,
  ): Promise<ProviderInspection> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderInspectionSchema.parse(
      await this.request(
        loaded,
        {
          type: "provider.installation.inspect",
          requestId: randomUUID(),
          providerId,
          request: { launch: context.launch },
        },
        { signal: context.signal },
      ),
    );
  }

  async checkProviderUpdates(
    pluginId: string,
    providerId: string,
    context: ProviderUpdateCheckContext,
  ): Promise<ProviderUpdateCheck> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderUpdateCheckSchema.parse(
      await this.request(
        loaded,
        {
          type: "provider.installation.check_updates",
          requestId: randomUUID(),
          providerId,
          request: { launch: context.launch, installedVersion: context.installedVersion },
        },
        { signal: context.signal },
      ),
    );
  }

  async updateProvider(
    pluginId: string,
    providerId: string,
    context: ProviderUpdateContext,
  ): Promise<ProviderUpdateResult> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderUpdateResultSchema.parse(
      await this.request(
        loaded,
        {
          type: "provider.installation.update",
          requestId: randomUUID(),
          providerId,
          request: { launch: context.launch },
        },
        { signal: context.signal, report: (report) => context.report(report) },
      ),
    );
  }

  async connectProvider(
    pluginId: string,
    providerId: string,
    request: ProviderConnectRequest,
  ): Promise<ProviderConnection> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded?.child) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.providers.some((provider) => provider.id === providerId)) {
      throw new Error(`Plugin ${pluginId} does not contribute provider ${providerId}`);
    }
    const connectionId = randomUUID();
    let resolveConnected!: (connection: ProviderConnection) => void;
    let rejectConnected!: (error: Error) => void;
    let resolveClosed!: () => void;
    let rejectClosed!: (error: Error) => void;
    const connected = new Promise<ProviderConnection>((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    const closed = new Promise<void>((resolve, reject) => {
      resolveClosed = resolve;
      rejectClosed = reject;
    });
    void closed.catch(() => undefined);
    const state: RemoteProviderConnection = {
      request,
      capabilities: [],
      listeners: new Set(),
      pendingSends: new Map(),
      sessions: new Map(),
      connected: false,
      closed: false,
      closedPromise: closed,
      resolveConnected,
      rejectConnected,
      resolveClosed,
      rejectClosed,
    };
    loaded.providerConnections.set(connectionId, state);
    const timeout = setTimeout(() => {
      if (state.connected) return;
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider connection timed out: ${pluginId}.${providerId}`),
      );
    }, REQUEST_TIMEOUT_MS);
    void send(loaded.child, {
      type: "provider.connect",
      providerId,
      connectionId,
      request,
    }).catch((error) => {
      clearTimeout(timeout);
      this.abandonProviderConnect(loaded, connectionId, state, error);
    });
    return connected.finally(() => clearTimeout(timeout));
  }

  getLogs(pluginId: string): PluginLogEntry[] {
    return (
      this.logTails.get(pluginId)?.entries.map((entry) => ({
        sequence: entry.sequence,
        timestamp: entry.timestamp,
        stream: entry.stream,
        message: entry.message,
      })) ?? []
    );
  }

  clearLogs(pluginId: string): void {
    this.logTails.delete(pluginId);
  }

  async invoke(pluginId: string, method: string, input: unknown): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.methods.has(method))
      throw new Error(`Plugin ${pluginId} does not contribute RPC ${method}`);
    return this.request(loaded, { type: "invoke", requestId: randomUUID(), method, input });
  }

  /** Starts one subscriber's handler in the plugin process. */
  startSubscription(pluginId: string, method: string, input: unknown): PluginRuntimeSubscription {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.subscriptionMethods.has(method))
      throw new Error(`Plugin ${pluginId} does not contribute subscription ${method}`);
    const subscriptionId = randomUUID();
    const subscription = new BufferedPluginSubscription();
    loaded.subscriptions.set(subscriptionId, subscription);
    const ready = this.request(loaded, {
      type: "subscribe",
      requestId: randomUUID(),
      subscriptionId,
      method,
      input,
    }).then(
      () => undefined,
      (error: unknown) => {
        loaded.subscriptions.delete(subscriptionId);
        throw error;
      },
    );
    return {
      ready,
      attach: (sink) => subscription.attach(sink),
      release: () => {
        subscription.released();
        if (!loaded.subscriptions.delete(subscriptionId)) return;
        if (loaded.child?.connected)
          void send(loaded.child, { type: "unsubscribe", subscriptionId }).catch(() => undefined);
      },
    };
  }

  emit<Name extends keyof PluginHookEvents>(name: Name, event: PluginHookEvents[Name]): void {
    for (const loaded of this.plugins.values()) {
      if (!loaded.hooks.includes(name)) {
        continue;
      }
      const request = this.request(loaded, {
        type: "hook",
        requestId: randomUUID(),
        name,
        input: wireEvent(name, event),
      })
        .then(() => undefined)
        .catch((error) => {
          this.appendLog(
            loaded.id,
            "stderr",
            `Lifecycle hook ${name} failed: ${describeError(error)}`,
          );
        });
      this.pendingEvents.add(request);
      void request.finally(() => this.pendingEvents.delete(request));
    }
  }

  async drainEvents(): Promise<void> {
    await Promise.all(this.pendingEvents);
  }

  async wait(
    name: "worktree.create.after",
    payload: PluginHookPayload<"worktree.create.after">,
  ): Promise<void> {
    const plugins = [...this.plugins.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    );
    for (const loaded of plugins) {
      if (!loaded.hooks.includes(name)) continue;
      try {
        await this.request(loaded, { type: "hook", requestId: randomUUID(), name, input: payload });
      } catch (error) {
        throw new Error(`Plugin ${loaded.id} ${name} failed: ${describeError(error)}`, {
          cause: error,
        });
      }
    }
  }

  async before<Name extends PluginLifecycleBeforeName>(
    name: Name,
    input: PluginWireBeforeRequests[Name],
  ): Promise<PluginWireBeforeRequests[Name]> {
    let request = validateBeforeRequest(name, input);
    const plugins = [...this.plugins.values()].sort((left, right) => {
      return left.id.localeCompare(right.id);
    });
    for (const loaded of plugins) {
      if (!loaded.hooks.includes(name)) {
        continue;
      }
      try {
        const output = await this.request(loaded, {
          type: "hook",
          requestId: randomUUID(),
          name,
          input: request,
        });
        request = await validateBeforeResult(name, request, output);
        if (name === "worktree.create.before") {
          const worktree = request as PluginWireBeforeRequests["worktree.create.before"];
          worktree.path = await validateWorktreePath({
            candidate: worktree.path,
            repoPath: worktree.repoRoot,
          });
        }
      } catch (error) {
        throw new Error(`Plugin ${loaded.id} ${name} failed: ${describeError(error)}`, {
          cause: error,
        });
      }
    }
    return request;
  }

  hasWorktreeManager(options?: {
    operation?: "create" | "remove" | "restore";
    preferredPluginId?: string;
  }): boolean {
    const operation = options?.operation ?? "create";
    const supports = (manager: PluginWorktreeManagerCapabilities | null): boolean => {
      if (!manager) return false;
      if (operation === "remove") return manager.hasRemove;
      if (operation === "restore") return manager.hasRestore;
      return true;
    };
    if (options?.preferredPluginId) {
      return supports(this.plugins.get(options.preferredPluginId)?.worktreeManager ?? null);
    }
    for (const loaded of this.plugins.values()) {
      if (supports(loaded.worktreeManager)) return true;
    }
    return false;
  }

  async createWorktree(
    request: PluginWorktreeCreateInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ pluginId: string; path: string } | null> {
    const plugins = [...this.plugins.values()]
      .filter((plugin) => plugin.worktreeManager !== null)
      .sort((left, right) => left.id.localeCompare(right.id));
    // All create callbacks share one timeout budget.
    const deadline = Date.now() + WORKTREE_MANAGER_TIMEOUT_MS;
    for (const loaded of plugins) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error("Worktree creation manager budget expired");
      }
      try {
        const raw = await this.request(
          loaded,
          { type: "worktree.create", requestId: randomUUID(), request },
          { signal: options?.signal, timeoutMs: remainingMs },
        );
        const parsed = worktreeCreateResultSchema.parse(raw ?? null);
        if (parsed !== null) {
          return { pluginId: loaded.id, path: parsed.path };
        }
      } catch (error) {
        throw new Error(`Plugin ${loaded.id} worktree.create failed: ${describeError(error)}`, {
          cause: error,
        });
      }
    }
    return null;
  }

  async removeWorktree(
    request: PluginWorktreeRemoveRequest,
    options?: { preferredPluginId?: string; signal?: AbortSignal },
  ): Promise<{ pluginId: string } | null> {
    if (!options?.preferredPluginId) return null;
    const loaded = this.plugins.get(options.preferredPluginId);
    if (!loaded?.worktreeManager?.hasRemove) return null;
    try {
      const raw = await this.request(
        loaded,
        { type: "worktree.remove", requestId: randomUUID(), request },
        { signal: options.signal },
      );
      const parsed = worktreeRemoveResultSchema.parse(raw ?? null);
      if (parsed !== null) {
        return { pluginId: loaded.id };
      }
      return null;
    } catch (error) {
      throw new Error(`Plugin ${loaded.id} worktree.remove failed: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  async restoreWorktree(
    request: PluginWorktreeRestoreRequest,
    options?: { preferredPluginId?: string; signal?: AbortSignal },
  ): Promise<{ pluginId: string; path: string } | null> {
    if (!options?.preferredPluginId) return null;
    const loaded = this.plugins.get(options.preferredPluginId);
    if (!loaded?.worktreeManager?.hasRestore) return null;
    try {
      const raw = await this.request(
        loaded,
        { type: "worktree.restore", requestId: randomUUID(), request },
        { signal: options.signal },
      );
      const parsed = worktreeRestoreResultSchema.parse(raw ?? null);
      if (parsed !== null) {
        return { pluginId: loaded.id, path: parsed.path };
      }
      return null;
    } catch (error) {
      throw new Error(`Plugin ${loaded.id} worktree.restore failed: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  async getProviderCatalogCacheKey(
    pluginId: string,
    providerId: string,
    options: ProviderCatalogOptions,
  ): Promise<string | undefined> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    const output = await this.request(loaded, {
      type: "provider.catalog_key",
      requestId: randomUUID(),
      providerId,
      options,
    });
    if (output !== undefined && typeof output !== "string")
      throw new Error("Invalid catalogue key from plugin");
    return output;
  }

  isToolPluginAvailable(pluginId: string, pluginInstanceId: string): boolean {
    return this.plugins.get(pluginId)?.instanceId === pluginInstanceId;
  }

  private sessionOpenPlugins(): SessionOpenPlugin[] {
    return [...this.plugins.values()]
      .filter((loaded) => loaded.child && loaded.hooks.includes("agent.open.before"))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((loaded) => ({
        id: loaded.id,
        instanceId: loaded.instanceId,
        open: async (input) => {
          const output = await this.request(loaded, {
            type: "hook",
            requestId: randomUUID(),
            name: "agent.open.before",
            input,
          });
          return validateBeforeResult("agent.open.before", input, output);
        },
        detach: (agentId) => {
          if (loaded.child)
            void send(loaded.child, { type: "tools.detach", agentId }).catch(() => {});
        },
      }));
  }

  private detachTools(agentId: string): void {
    for (const loaded of this.plugins.values()) {
      if (loaded.child) void send(loaded.child, { type: "tools.detach", agentId }).catch(() => {});
    }
  }

  async callTool(
    pluginId: string,
    pluginInstanceId: string,
    agent: PluginHookAgent,
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded || loaded.instanceId !== pluginInstanceId)
      return { isError: true, text: `Plugin is not available: ${pluginId}` };
    const requestId = randomUUID();
    try {
      return (await this.request(
        loaded,
        { type: "tool.call", requestId, agent, name, input },
        { signal },
      )) as AgentToolResult;
    } catch (error) {
      if (signal?.aborted) throw error;
      return { isError: true, text: describeError(error) };
    }
  }

  private request(
    loaded: LoadedPlugin,
    message: Extract<PluginProcessRequest, { requestId: string }>,
    options: PluginRequestOptions = {},
  ): Promise<unknown> {
    const { signal, report } = options;
    const child = loaded.child;
    const pluginId = loaded.id;
    if (!child) throw new Error(`Plugin ${pluginId} has no server entry`);
    const requestId = message.requestId;
    signal?.throwIfAborted();
    const endRequest = this.supervisor.beginRequest(pluginId);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timeout);
        loaded.pending.delete(requestId);
        if (message.type === "tool.call")
          void send(child, { type: "tool.cancel", requestId }).catch(() => {});
        if (message.type === "hook")
          void send(child, { type: "hook.cancel", requestId }).catch(() => {});
        if (isWorktreeManagerRequest(message))
          void send(child, { type: "worktree.cancel", requestId }).catch(() => {});
        if (isInstallationRequest(message))
          void send(child, { type: "provider.installation.cancel", requestId }).catch(() => {});
        if (message.type === "tunnel.status")
          void send(child, { type: "tunnel.status.cancel", requestId }).catch(() => {});
        signal?.removeEventListener("abort", cancel);
        reject(signal?.reason ?? new Error("Plugin request canceled"));
      };
      const timeoutMs = options.timeoutMs ?? requestTimeoutMs(message);
      const timeout =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              loaded.pending.delete(requestId);
              signal?.removeEventListener("abort", cancel);
              if (message.type === "tool.call")
                void send(child, { type: "tool.cancel", requestId }).catch(() => {});
              if (message.type === "hook") {
                void send(child, { type: "hook.cancel", requestId }).catch(() => {});
              }
              if (isWorktreeManagerRequest(message)) {
                void send(child, { type: "worktree.cancel", requestId }).catch(() => {});
              }
              // The handler may still start after the daemon gave up on it.
              if (message.type === "subscribe") {
                const { subscriptionId } = message;
                void send(child, { type: "unsubscribe", subscriptionId }).catch(() => {});
              }
              if (isInstallationRequest(message))
                void send(child, { type: "provider.installation.cancel", requestId }).catch(
                  () => {},
                );
              if (message.type === "tunnel.status")
                void send(child, { type: "tunnel.status.cancel", requestId }).catch(() => {});
              reject(new Error(`Plugin RPC timed out: ${pluginId}.${message.type}`));
            }, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      loaded.pending.set(requestId, {
        resolve: (value) => {
          signal?.removeEventListener("abort", cancel);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", cancel);
          reject(error);
        },
        timeout,
        report,
      });
      void send(child, message).catch((error) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        loaded.pending.delete(requestId);
        reject(error);
      });
    }).finally(endRequest);
  }

  markDaemonReady(): void {
    if (this.daemonReady) return;
    this.daemonReady = true;
    for (const child of this.liveChildren) {
      if (!child.killed && child.connected) {
        void send(child, { type: "daemon_ready" }).catch(() => undefined);
      }
    }
  }

  async stopAll(): Promise<void> {
    const loaded = [...this.plugins.values()];
    this.plugins.clear();
    this.notifications.clearAll();
    for (const plugin of loaded) {
      this.activityRegistry?.clearPlugin(plugin.id, plugin.instanceId);
      this.rejectPending(plugin, `Plugin stopped: ${plugin.id}`);
    }
    await Promise.all(loaded.map((plugin) => this.stopPlugin(plugin)));
  }

  private publishPlugin(loaded: LoadedPlugin): void {
    this.plugins.set(loaded.id, loaded);
    loaded.published = true;
    const buffered = loaded.bufferedActivities.splice(0);
    if (this.activityRegistry) {
      this.activityRegistry.activateInstance(loaded.id, loaded.instanceId);
      for (const frame of buffered) {
        if (this.plugins.get(loaded.id) !== loaded) break;
        this.applyActivityFrame(loaded, frame);
      }
    }
  }

  private applyActivityFrame(loaded: LoadedPlugin, message: BufferedActivityFrame): void {
    const registry = this.activityRegistry;
    if (!registry) return;
    if (message.type === "activity.upsert") {
      registry.upsert(loaded.id, loaded.instanceId, message.entry);
    } else if (message.type === "activity.remove") {
      registry.remove(loaded.id, loaded.instanceId, message.agentId, message.id);
    } else {
      registry.clearAgent(loaded.id, loaded.instanceId, message.agentId);
    }
  }

  private async loadDirectoryPlugin(
    pluginId: string,
    configuredPath: string,
    canPublish: () => boolean,
  ): Promise<LoadedPlugin | null> {
    const directory = path.resolve(configuredPath);
    const bundles = await this.supervisor.compileDirectory(directory);
    const { manifest } = bundles;
    if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
    const serverBundle = bundles.serverBundle;
    if (!serverBundle) {
      const clientBundle = bundles.clientBundle ?? "";
      return {
        id: pluginId,
        instanceId: randomUUID(),
        clientBundle,
        clientBundleHash: hashClientBundle(clientBundle),
        requirements: manifest.requirements,
        methods: new Set(),
        subscriptionMethods: new Set(),
        subscriptions: new Map(),
        hooks: [],
        worktreeManager: null,
        providers: [],
        usageSources: [],
        tunnelProviders: [],
        child: null,
        outputCapture: null,
        pending: new Map(),
        providerConnections: new Map(),
        providerConnectionTombstones: new Set(),
        tunnelExposures: new Map(),
        sessionSocket: null,
        sessionClosed: null,
        published: false,
        bufferedActivities: [],
      };
    }
    return this.supervisor.startServerBundle({ pluginId, directory, bundles, canPublish });
  }

  private async launchPlugin(input: {
    pluginId: string;
    pluginDirectory: string;
    requirements: PluginRequirements | undefined;
    child: PluginChild;
    bundle: string;
    clientBundle: string;
  }): Promise<LoadedPlugin> {
    const { pluginId, requirements, child, bundle, clientBundle } = input;
    const sessionHost = this.sessionHost;
    if (!sessionHost) throw new Error("Plugin Paseo session host is not attached");
    const outputCapture = new PluginOutputCapture(child, (stream, message) => {
      this.appendLog(pluginId, stream, message);
    });
    const session: PluginSessionBinding = {
      socket: new PluginSessionSocket(child),
      reattaching: false,
      plugin: null,
    };
    const pending = new Map<string, PendingInvocation>();
    const sessionAttachment = await sessionHost
      .attachPluginSocket(pluginId, session.socket)
      .catch((error) => {
        terminatePluginChild(child);
        throw error;
      });
    const instanceId = randomUUID();
    const preReadyActivityBuffer: BufferedActivityFrame[] = [];
    let loaded: LoadedPlugin | null = null;
    let ready: Extract<PluginProcessMessage, { type: "ready" }>;
    try {
      ready = await new Promise<Extract<PluginProcessMessage, { type: "ready" }>>(
        (resolve, reject) => {
          let settled = false;
          const timeout = setTimeout(
            () => fail(new Error(`Plugin ${pluginId} did not initialize`)),
            REQUEST_TIMEOUT_MS,
          );
          const fail = (error: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(error);
          };
          child.on("message", (rawMessage) => {
            const parsed = parsePluginProcessMessage(rawMessage);
            if (!parsed.success) {
              const error = new Error(
                `Plugin ${pluginId} sent an invalid message: ${parsed.error.message}`,
              );
              if (loaded) this.handleMalformedChildMessage(loaded, rawMessage, error);
              else fail(error);
              return;
            }
            const message = parsed.data;
            if (message.type === "paseo_frame") {
              this.routePluginFrame({
                session,
                pluginId,
                child,
                sessionHost,
                frame: message.data,
                isBinary: message.isBinary,
              });
            } else if (message.type === "paseo_close") {
              session.socket.peerClosed();
            } else if (message.type === "ready") {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              resolve(message);
            } else if (message.type === "fatal") {
              fail(new Error(message.error));
            } else if (loaded) {
              this.handleChildMessage(loaded, message);
            } else if (isActivityFrame(message)) {
              if (preReadyActivityBuffer.length < MAX_BUFFERED_ACTIVITY_FRAMES) {
                preReadyActivityBuffer.push(message);
              }
            }
          });
          child.on("close", () => {
            this.liveChildren.delete(child);
            session.socket.peerClosed();
            if (!loaded) {
              preReadyActivityBuffer.length = 0;
              fail(new Error(`Plugin ${pluginId} exited during initialization`));
              return;
            }
            void this.handleChildClose(loaded);
          });
          const daemonReadyAtInit = this.daemonReady;
          this.liveChildren.add(child);
          void send(child, {
            type: "initialize",
            pluginId,
            pluginDirectory: input.pluginDirectory,
            appVersion: this.daemonVersion,
            bundle,
            settingsDirectory: this.dependencies.settingsDirectory
              ? path.join(this.dependencies.settingsDirectory, pluginId)
              : undefined,
            daemonReady: daemonReadyAtInit,
          }).catch(fail);
          if (!daemonReadyAtInit && this.daemonReady && !child.killed && child.connected) {
            void send(child, { type: "daemon_ready" }).catch(() => undefined);
          }
        },
      );
    } catch (error) {
      this.liveChildren.delete(child);
      preReadyActivityBuffer.length = 0;
      session.socket.close();
      await sessionAttachment.closed;
      terminatePluginChild(child);
      throw error;
    }
    loaded = {
      id: pluginId,
      instanceId,
      clientBundle,
      clientBundleHash: hashClientBundle(clientBundle),
      requirements,
      methods: new Set(ready.methods),
      subscriptionMethods: new Set(ready.subscriptions ?? []),
      subscriptions: new Map(),
      hooks: ready.hooks ?? [],
      worktreeManager: ready.worktreeManager ?? null,
      providers: ready.providers ?? [],
      usageSources: ready.usageSources ?? [],
      tunnelProviders: ready.tunnelProviders ?? [],
      child,
      outputCapture,
      pending,
      providerConnections: new Map(),
      providerConnectionTombstones: new Set(),
      tunnelExposures: new Map(),
      sessionSocket: session.socket,
      sessionClosed: sessionAttachment.closed,
      published: false,
      bufferedActivities: preReadyActivityBuffer,
    };
    session.plugin = loaded;
    this.logger.info(
      { pluginId, methods: ready.methods, providers: ready.providers },
      "Loaded plugin",
    );
    return loaded;
  }

  /**
   * Frames still in flight belong to the closed session; only a fresh hello
   * means the child redialled and wants a new one. Attaching on the close
   * instead would leave a socket nobody speaks to until the host's hello
   * timeout closed it, and that close would attach another.
   */
  private routePluginFrame(input: PluginFrameInput): void {
    const { session, frame, isBinary } = input;
    if (session.socket.readyState === 1) {
      session.socket.receive(frame, isBinary);
      return;
    }
    if (session.reattaching || !isSessionHelloFrame({ frame, isBinary })) return;
    if (!this.canReattachPluginSession(input)) return;
    session.reattaching = true;
    void this.reattachPluginSession(input).finally(() => {
      session.reattaching = false;
    });
  }

  private async reattachPluginSession(input: PluginFrameInput): Promise<void> {
    const { session, pluginId, sessionHost, child, frame, isBinary } = input;
    const replacement = new PluginSessionSocket(child);
    try {
      const attachment = await sessionHost.attachPluginSocket(pluginId, replacement);
      if (!this.canReattachPluginSession(input)) {
        replacement.close();
        return;
      }
      session.socket = replacement;
      if (session.plugin) {
        session.plugin.sessionSocket = replacement;
        session.plugin.sessionClosed = attachment.closed;
      }
      replacement.receive(frame, isBinary);
      this.appendLog(pluginId, "stdout", "[paseo] Re-attached plugin session");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.appendLog(pluginId, "stderr", `[paseo] Failed to re-attach plugin session: ${reason}`);
      this.logger.warn({ pluginId, err: error }, "Failed to re-attach a plugin session");
      this.notify(pluginId, `Plugin session could not be re-attached: ${pluginId}`);
    }
  }

  /**
   * A published plugin whose process is still up. Anything else is either still
   * loading or being torn down, and must not get a new session.
   */
  private canReattachPluginSession(input: {
    session: PluginSessionBinding;
    pluginId: string;
    child: PluginChild;
  }): boolean {
    const { session, pluginId, child } = input;
    return (
      session.plugin !== null && this.plugins.get(pluginId) === session.plugin && child.connected
    );
  }

  private handleChildMessage(loaded: LoadedPlugin, message: PluginProcessMessage): void {
    if (message.type === "hooks.changed") {
      loaded.hooks = message.hooks;
      return;
    }
    if (message.type === "worktree_manager.changed") {
      loaded.worktreeManager = message.worktreeManager;
      return;
    }
    if (this.handleTunnelMessage(loaded, message)) return;
    if (message.type === "settings.changed") {
      this.dependencies.onSettingsChanged?.(loaded.id, message.settingsId);
      return;
    }
    if (message.type === "provider.installation.report") {
      loaded.pending.get(message.requestId)?.report?.(message.report);
      return;
    }
    if (message.type.startsWith("provider.")) {
      this.handleProviderMessage(loaded, message);
      return;
    }
    if (message.type === "subscription.event") {
      loaded.subscriptions.get(message.subscriptionId)?.event(message.event);
      return;
    }
    if (message.type === "subscription.closed") {
      const subscription = loaded.subscriptions.get(message.subscriptionId);
      loaded.subscriptions.delete(message.subscriptionId);
      subscription?.closed(message.error);
      return;
    }
    if (message.type === "sessions.search") {
      void this.handleSessionSearch(loaded, message);
      return;
    }
    if (message.type === "notification.send") {
      void this.handleNotificationSend(loaded, message);
      return;
    }
    if (isActivityFrame(message)) {
      if (!loaded.published) {
        if (loaded.bufferedActivities.length < MAX_BUFFERED_ACTIVITY_FRAMES) {
          loaded.bufferedActivities.push(message);
        }
        return;
      }
      if (this.plugins.get(loaded.id) !== loaded) return;
      this.applyActivityFrame(loaded, message);
      return;
    }
    if (message.type === "activity.stop.result" || message.type === "activity.stop.error") {
      const pending = loaded.pending.get(message.requestId);
      if (!pending) return;
      loaded.pending.delete(message.requestId);
      clearTimeout(pending.timeout);
      if (message.type === "activity.stop.result") pending.resolve(undefined);
      else pending.reject(new Error(message.error));
      return;
    }
    if (message.type !== "result" && message.type !== "error") return;
    const pending = loaded.pending.get(message.requestId);
    if (!pending) return;
    loaded.pending.delete(message.requestId);
    clearTimeout(pending.timeout);
    if (message.type === "result") pending.resolve(message.output);
    else pending.reject(new Error(message.error));
  }

  private handleTunnelMessage(loaded: LoadedPlugin, message: PluginProcessMessage): boolean {
    if (message.type === "tunnel_providers.changed") {
      loaded.tunnelProviders = message.tunnelProviders;
      this.dependencies.onTunnelProvidersChanged?.(loaded.id);
      return true;
    }
    if (message.type === "tunnel.event") {
      const exposure = loaded.tunnelExposures.get(message.exposureId);
      if (exposure && !exposure.closed) exposure.onEvent(message.event);
      return true;
    }
    if (message.type === "tunnel.closed") {
      const exposure = loaded.tunnelExposures.get(message.exposureId);
      if (exposure && !exposure.closed) {
        exposure.closed = true;
        loaded.tunnelExposures.delete(message.exposureId);
        exposure.resolveClosed();
        exposure.onClosed(message.error);
      }
      return true;
    }
    return false;
  }

  private async handleSessionSearch(
    loaded: LoadedPlugin,
    { requestId, input }: Extract<PluginProcessMessage, { type: "sessions.search" }>,
  ): Promise<void> {
    const child = loaded.child;
    if (!child?.connected) return;
    let reply: PluginProcessRequest;
    try {
      const search = this.dependencies.searchSessions;
      if (!search) throw new Error("Session recall is unavailable");
      const result = await search(sessionSearchInput.parse(input));
      reply = { type: "sessions.result", requestId, result };
    } catch (error) {
      reply = { type: "sessions.error", requestId, error: describeError(error) };
    }
    if (child.connected) await send(child, reply).catch(() => undefined);
  }

  private async handleNotificationSend(
    loaded: LoadedPlugin,
    message: Extract<PluginProcessMessage, { type: "notification.send" }>,
  ): Promise<void> {
    try {
      const result = await this.notifications.dispatch(loaded.id, message.input);
      if (loaded.child?.connected) {
        await send(loaded.child, {
          type: "notification.result",
          requestId: message.requestId,
          result,
        }).catch(() => undefined);
      }
    } catch (error) {
      if (loaded.child?.connected) {
        await send(loaded.child, {
          type: "notification.error",
          requestId: message.requestId,
          error: describeError(error),
        }).catch(() => undefined);
      }
    }
  }

  private handleProviderMessage(loaded: LoadedPlugin, message: PluginProcessMessage): void {
    if (!("connectionId" in message)) return;
    const state = loaded.providerConnections.get(message.connectionId);
    if (!state) {
      if (!loaded.providerConnectionTombstones.has(message.connectionId)) return;
      if (message.type === "provider.connected" && loaded.child?.connected) {
        void send(loaded.child, {
          type: "provider.close",
          connectionId: message.connectionId,
        }).catch(() => undefined);
      }
      if (message.type === "provider.closed" || message.type === "provider.connect_failed") {
        loaded.providerConnectionTombstones.delete(message.connectionId);
      }
      return;
    }
    if (message.type === "provider.connected") {
      this.finishProviderConnect(loaded, message.connectionId, state, message);
      return;
    }
    if (message.type === "provider.connect_failed") {
      this.abandonProviderConnect(loaded, message.connectionId, state, new Error(message.error));
      return;
    }
    if (message.type === "provider.accepted" || message.type === "provider.rejected") {
      const pending = state.pendingSends.get(message.acceptanceId);
      if (!pending) return;
      state.pendingSends.delete(message.acceptanceId);
      if (message.type === "provider.accepted") {
        this.trackAcceptedProviderInput(state, pending.input);
        pending.resolve();
      } else pending.reject(new Error(message.error));
      return;
    }
    if (message.type === "provider.event") {
      this.publishProviderEvent(loaded, message.connectionId, state, message.event);
      return;
    }
    if (message.type === "provider.closed") {
      loaded.providerConnections.delete(message.connectionId);
      if (message.error) {
        this.failRemoteProviderConnection(state, new Error(message.error));
        return;
      }
      state.closed = true;
      this.rejectProviderSends(state, "Provider connection closed");
      state.resolveClosed();
    }
  }

  private finishProviderConnect(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    message: Extract<PluginProcessMessage, { type: "provider.connected" }>,
  ): void {
    if (!Number.isInteger(message.version) || message.version < 1) {
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider selected invalid version: ${message.version}`),
      );
      return;
    }
    if (!state.request.versions.includes(message.version)) {
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider selected an unoffered version: ${message.version}`),
      );
      return;
    }
    const knownCapabilities = new Set<string>(PROVIDER_CAPABILITIES);
    const invalidCapability = message.capabilities.find(
      (capability) =>
        knownCapabilities.has(capability) && !state.request.capabilities.includes(capability),
    );
    if (invalidCapability) {
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider selected an unoffered capability: ${invalidCapability}`),
      );
      return;
    }
    const capabilities = PROVIDER_CAPABILITIES.filter((capability) =>
      message.capabilities.includes(capability),
    );
    const connection: ProviderConnection = {
      version: message.version,
      capabilities,
      send: (input) => this.sendProviderInput(loaded, connectionId, state, input),
      onEvent(listener) {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      close: () => this.closeProviderConnection(loaded, connectionId, state),
    };
    state.capabilities = capabilities;
    state.connected = true;
    state.resolveConnected(connection);
  }

  private abandonProviderConnect(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    error: Error,
  ): void {
    if (state.connected || state.closed) return;
    loaded.providerConnections.delete(connectionId);
    loaded.providerConnectionTombstones.add(connectionId);
    state.closed = true;
    state.rejectConnected(error);
    state.rejectClosed(error);
    if (loaded.child?.connected) {
      void send(loaded.child, { type: "provider.close", connectionId }).catch(() => undefined);
    }
  }

  private sendProviderInput(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    input: ProviderInput,
  ): Promise<void> {
    if (state.closed) return Promise.reject(new Error("Provider connection is closed"));
    try {
      if (input.type === "session.open" || !("sessionId" in input)) {
        requireProviderCapabilities(state.capabilities, input);
      } else {
        const capabilities = state.sessions.get(input.sessionId);
        if (!capabilities) throw new Error(`Unknown provider session: ${input.sessionId}`);
        requireProviderCapabilities(capabilities, input);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    const child = loaded.child;
    if (!child) return Promise.reject(new Error(`Plugin has no server entry: ${loaded.id}`));
    const acceptanceId = randomUUID();
    return new Promise((resolve, reject) => {
      state.pendingSends.set(acceptanceId, { input, resolve, reject });
      void send(child, {
        type: "provider.send",
        connectionId,
        acceptanceId,
        input: jsonTransportValue(input),
      }).catch((error) => {
        state.pendingSends.delete(acceptanceId);
        reject(error);
      });
    });
  }

  private async closeProviderConnection(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
  ): Promise<void> {
    if (state.closed) return;
    const child = loaded.child;
    if (!child) throw new Error(`Plugin has no server entry: ${loaded.id}`);
    await send(child, { type: "provider.close", connectionId });
    await state.closedPromise;
  }

  private publishProviderEvent(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    event: ProviderEvent,
  ): void {
    if (
      event.type === "timeline.item" &&
      event.item.type === "plugin" &&
      event.item.pluginId !== loaded.id
    ) {
      this.failProviderConnection(
        loaded,
        connectionId,
        state,
        new Error(
          `Provider plugin ${loaded.id} cannot emit timeline items for ${event.item.pluginId}`,
        ),
      );
      return;
    }
    if (event.type === "session.opened") {
      const knownCapabilities = new Set<string>(PROVIDER_CAPABILITIES);
      const invalidCapability = event.capabilities.find(
        (capability) =>
          knownCapabilities.has(capability) && !state.capabilities.includes(capability),
      );
      if (invalidCapability) {
        this.failProviderConnection(
          loaded,
          connectionId,
          state,
          new Error(`Provider session selected an unoffered capability: ${invalidCapability}`),
        );
        return;
      }
      const selectedCapabilities = event.capabilities;
      event = {
        ...event,
        capabilities: PROVIDER_CAPABILITIES.filter((capability) =>
          selectedCapabilities.includes(capability),
        ),
      };
      if (
        event.parentSessionId &&
        !state.sessions.get(event.parentSessionId)?.includes("session.subsession")
      ) {
        this.failProviderConnection(
          loaded,
          connectionId,
          state,
          new Error(`Provider parent session did not negotiate session.subsession`),
        );
        return;
      }
    }
    if (event.type === "session.opened") {
      state.sessions.set(event.sessionId, event.capabilities);
    }
    for (const listener of state.listeners) listener(event);
    if (event.type === "session.closed") state.sessions.delete(event.sessionId);
  }

  private failProviderConnection(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    error: Error,
  ): void {
    loaded.providerConnections.delete(connectionId);
    this.failRemoteProviderConnection(state, error);
    if (loaded.child?.connected) {
      void send(loaded.child, { type: "provider.close", connectionId }).catch(() => undefined);
    }
  }

  private trackAcceptedProviderInput(state: RemoteProviderConnection, input: ProviderInput): void {
    if (input.type === "session.open" && !state.sessions.has(input.sessionId)) {
      state.sessions.set(input.sessionId, []);
    }
    if (input.type === "session.close") state.sessions.delete(input.sessionId);
  }

  private handleMalformedChildMessage(
    loaded: LoadedPlugin,
    rawMessage: unknown,
    error: Error,
  ): void {
    const connectionId = readConnectionId(rawMessage);
    const state = connectionId ? loaded.providerConnections.get(connectionId) : undefined;
    if (!connectionId || !state) {
      this.appendLog(loaded.id, "stderr", `[paseo] ${error.message}`);
      terminatePluginChild(loaded.child!);
      return;
    }
    this.failProviderConnection(loaded, connectionId, state, error);
  }

  private failRemoteProviderConnection(state: RemoteProviderConnection, error: Error): void {
    if (state.closed) return;
    for (const sessionId of state.sessions.keys()) {
      const event: ProviderEvent = {
        type: "session.runtime_failed",
        sessionId,
        error: { message: error.message },
      };
      for (const listener of state.listeners) listener(event);
    }
    state.closed = true;
    state.rejectConnected(error);
    this.rejectProviderSends(state, error.message);
    state.rejectClosed(error);
  }

  private rejectProviderSends(state: RemoteProviderConnection, message: string): void {
    for (const pending of state.pendingSends.values()) pending.reject(new Error(message));
    state.pendingSends.clear();
  }

  private async handleChildClose(loaded: LoadedPlugin): Promise<void> {
    loaded.sessionSocket?.peerClosed();
    loaded.bufferedActivities.length = 0;
    this.activityRegistry?.clearPlugin(loaded.id, loaded.instanceId);
    const recovering = this.supervisor.isRecoveringChild(loaded.child);
    const wasPublished = !recovering && this.plugins.get(loaded.id) === loaded;
    if (wasPublished) {
      this.plugins.delete(loaded.id);
      this.supervisor.unregisterPlugin(loaded.id);
    }
    if (!recovering) this.notifications.clearPlugin(loaded.id);
    this.rejectPending(loaded, `Plugin process exited: ${loaded.id}`);
    for (const state of loaded.providerConnections.values()) {
      this.failRemoteProviderConnection(state, new Error(`Plugin process exited: ${loaded.id}`));
    }
    loaded.providerConnections.clear();
    const exposures = [...loaded.tunnelExposures.values()];
    loaded.tunnelExposures.clear();
    for (const exposure of exposures) {
      if (exposure.closed) continue;
      exposure.closed = true;
      exposure.resolveClosed();
      exposure.onClosed(`Plugin process exited: ${loaded.id}`);
    }
    await loaded.sessionClosed;
    if (wasPublished) this.notify(loaded.id, `Plugin process exited: ${loaded.id}`);
  }

  private async stopPlugin(loaded: LoadedPlugin): Promise<void> {
    loaded.bufferedActivities.length = 0;
    this.activityRegistry?.clearPlugin(loaded.id, loaded.instanceId);
    this.appendLog(loaded.id, "stdout", "[paseo] Stopping plugin");
    for (const [connectionId, state] of loaded.providerConnections) {
      if (state.connected) continue;
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin stopped: ${loaded.id}`),
      );
    }
    const { child, sessionSocket, sessionClosed } = loaded;
    if (!child || !sessionSocket || !sessionClosed) {
      this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
      return;
    }
    if (child.killed) {
      sessionSocket.peerClosed();
      await sessionClosed;
      this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
      return;
    }
    const closed = new Promise<void>((resolve) =>
      child.on("close", () => {
        resolve();
      }),
    );
    if (child.connected) {
      await send(child, { type: "shutdown" }).catch(() => undefined);
    }
    let forceTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!child.killed) child.kill("SIGTERM");
      forceTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, SOFT_SHUTDOWN_TIMEOUT_MS);
    }, SOFT_SHUTDOWN_TIMEOUT_MS);
    await closed.finally(() => {
      if (forceTimer) clearTimeout(forceTimer);
    });
    sessionSocket.peerClosed();
    await sessionClosed;
    this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
  }

  /** Rejects in-flight requests and closes open subscriptions with the reason. */
  private rejectPending(loaded: LoadedPlugin, message: string): void {
    for (const invocation of loaded.pending.values()) {
      clearTimeout(invocation.timeout);
      invocation.reject(new Error(message));
    }
    loaded.pending.clear();
    const subscriptions = [...loaded.subscriptions.values()];
    loaded.subscriptions.clear();
    for (const subscription of subscriptions) subscription.closed(message);
  }

  private appendLog(pluginId: string, stream: PluginLogEntry["stream"], message: string): void {
    const boundedMessage = Buffer.from(message).subarray(0, MAX_LOG_LINE_BYTES).toString("utf8");
    let tail = this.logTails.get(pluginId);
    if (!tail) {
      tail = { entries: [], bytes: 0, nextSequence: 1 };
      this.logTails.set(pluginId, tail);
    }
    const entry: PluginLogEntry = {
      sequence: tail.nextSequence++,
      timestamp: new Date().toISOString(),
      stream,
      message: boundedMessage,
    };
    tail.entries.push(entry);
    tail.bytes += Buffer.byteLength(boundedMessage);
    while (tail.entries.length > MAX_LOG_ENTRIES || tail.bytes > MAX_LOG_BYTES) {
      const removed = tail.entries.shift();
      if (!removed) break;
      tail.bytes -= Buffer.byteLength(removed.message);
    }
    this.logger.info({ pluginId, ...entry }, "Plugin output");
  }

  private notify(pluginId: string, error?: string): void {
    for (const listener of this.listeners) listener(pluginId, error);
  }
}

function isSessionHelloFrame(input: { frame: string | Uint8Array; isBinary: boolean }): boolean {
  const { frame, isBinary } = input;
  if (isBinary || typeof frame !== "string") return false;
  try {
    return (JSON.parse(frame) as { type?: unknown }).type === "hello";
  } catch {
    return false;
  }
}

function readConnectionId(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const connectionId = Reflect.get(value, "connectionId");
  return typeof connectionId === "string" ? connectionId : null;
}

// COMPAT(pluginTurnTimeline): added in v0.16.0-beta.3; plugins built before the field left the SDK type read `timeline`; remove after 2027-05-31
function wireEvent<Name extends keyof PluginHookEvents>(
  name: Name,
  event: PluginHookEvents[Name],
): PluginHookEvents[Name] {
  return name === "agent.turn.after" ? { ...event, timeline: [] } : event;
}

export class PluginRuntime extends CorePluginRuntime {
  getSharedHostInfo(): SharedHostInfo | null {
    return this.supervisor.getSharedHostInfo();
  }
  resetPluginCircuitBreaker(pluginId: string): boolean {
    return this.supervisor.resetCircuitBreaker(pluginId);
  }
  isPluginCircuitBreakerDowngraded(pluginId: string): boolean {
    return this.supervisor.isCircuitBreakerDowngraded(pluginId);
  }
  getPluginExecutionState(pluginId: string): PluginExecutionState {
    return this.supervisor.getExecutionState(pluginId);
  }
  override startPlugin(id: string, configuredPath: string, canPublish: () => boolean = () => true) {
    if (this.supervisor.hasRegisteredPlugin(id))
      return Promise.reject(new Error(`Plugin is already running: ${id}`));
    return super.startPlugin(id, configuredPath, canPublish);
  }
  override validatePlugin(configuredPath: string) {
    return this.supervisor.compileDirectory(path.resolve(configuredPath)).then(() => undefined);
  }
  override async stopPluginById(id: string) {
    const lazy = this.supervisor.unregisterPlugin(id);
    return (await super.stopPluginById(id)) || lazy;
  }
  override async stopAll() {
    this.supervisor.clearAllState();
    await super.stopAll();
    await this.supervisor.dispose();
  }
  override catalog() {
    return this.supervisor.mergeCatalog(super.catalog());
  }
  override getProviderRegistrations(id: string) {
    return this.supervisor.getProviderRegistrations(id, () => super.getProviderRegistrations(id));
  }
  override getUsageSourceRegistrations(id: string) {
    return this.supervisor.getUsageSourceRegistrations(id, () =>
      super.getUsageSourceRegistrations(id),
    );
  }
  private callWithPrep<T>(
    id: string,
    kind: "rpc" | "provider" | "usage",
    target: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prep = this.supervisor.prepareCall(id, kind, target);
    return prep ? prep.then(fn) : fn();
  }
  override fetchUsage(id: string, sourceId: string, input: unknown) {
    return this.callWithPrep(id, "usage", sourceId, () => super.fetchUsage(id, sourceId, input));
  }
  override discoverUsage(id: string, sourceId: string, scope: UsageScope) {
    return this.callWithPrep(id, "usage", sourceId, () => super.discoverUsage(id, sourceId, scope));
  }
  override getProviderStatus(id: string, providerId: string, req: ProviderStatusRequest) {
    return this.callWithPrep(id, "provider", providerId, () =>
      super.getProviderStatus(id, providerId, req),
    );
  }
  override inspectProviderInstallation(
    id: string,
    providerId: string,
    ctx: ProviderInstallationContext,
  ) {
    return this.callWithPrep(id, "provider", providerId, () =>
      super.inspectProviderInstallation(id, providerId, ctx),
    );
  }
  override checkProviderUpdates(id: string, providerId: string, ctx: ProviderUpdateCheckContext) {
    return this.callWithPrep(id, "provider", providerId, () =>
      super.checkProviderUpdates(id, providerId, ctx),
    );
  }
  override updateProvider(id: string, providerId: string, ctx: ProviderUpdateContext) {
    return this.callWithPrep(id, "provider", providerId, () =>
      super.updateProvider(id, providerId, ctx),
    );
  }
  override connectProvider(id: string, providerId: string, req: ProviderConnectRequest) {
    return this.callWithPrep(id, "provider", providerId, () =>
      super.connectProvider(id, providerId, req),
    );
  }
  override getProviderCatalogCacheKey(
    id: string,
    providerId: string,
    opts: ProviderCatalogOptions,
  ) {
    return this.callWithPrep(id, "provider", providerId, () =>
      super.getProviderCatalogCacheKey(id, providerId, opts),
    );
  }
  override invoke(id: string, method: string, input: unknown) {
    return this.callWithPrep(id, "rpc", method, () => super.invoke(id, method, input));
  }
  override startSubscription(id: string, method: string, input: unknown) {
    return this.supervisor.isActivePlugin(id)
      ? super.startSubscription(id, method, input)
      : this.supervisor.startLazySubscription(id, method, () =>
          super.startSubscription(id, method, input),
        );
  }
  override emit<Name extends keyof PluginHookEvents>(name: Name, event: PluginHookEvents[Name]) {
    const activeIds = this.supervisor.activePluginIds();
    super.emit(name, event);
    this.supervisor.emitDormantHook(name, activeIds, wireEvent(name, event));
  }
  override async wait(
    name: "worktree.create.after",
    payload: PluginHookPayload<"worktree.create.after">,
  ) {
    await this.supervisor.ensureHookActivated(name);
    return super.wait(name, payload);
  }
  override async before<Name extends PluginLifecycleBeforeName>(
    name: Name,
    input: PluginWireBeforeRequests[Name],
  ) {
    await this.supervisor.ensureHookActivated(name);
    return super.before(name, input);
  }
  hasBeforeTurnFinishHooks(): boolean {
    return this.supervisor.hasBeforeTurnFinishHooks();
  }
  beforeTurnFinish(
    input: PluginTurnFinishEvent,
    options?: { signal?: AbortSignal },
  ): Promise<PluginTurnFinishDecision> {
    return this.supervisor.runBeforeTurnFinish(
      validateTurnFinishEvent(input),
      validateTurnFinishDecision,
      options?.signal,
    );
  }
}
