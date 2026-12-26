import { randomUUID } from "node:crypto";
import type pino from "pino";
import type {
  PluginTurnFinishDecision,
  PluginTurnFinishEvent,
} from "@getpaseo/plugin/server";
import type { PluginRequirements } from "@getpaseo/protocol/messages";
import { ContentAddressedCompileCache } from "./compile-cache.js";
import { compileDirectoryPlugin, type CompiledDirectoryPluginResult } from "./compiler.js";
import { CircuitBreakerStore, resolveExecutionTier } from "./execution-tier.js";
import {
  resolvePluginRuntimeConfig,
  type PluginHookName,
  type PluginManifest,
  type ResolvedPluginRuntimeConfig,
} from "./manifest.js";
import type { SharedHostRuntimePort } from "./node-runtime.js";
import {
  PluginProcessMessageSchema,
  type PluginProcessMessage,
  type PluginProviderMetadata,
  type PluginUsageSourceMetadata,
} from "./plugin-process-protocol.js";
import type { PluginChild } from "./runtime.js";
import type {
  PluginRuntimeSubscription,
  PluginSubscriptionSink,
} from "./runtime-subscription.js";
import { SharedPluginHost, type SharedHostCrashEvent, type SharedHostInfo } from "./shared-host.js";

export type { ContentAddressedCompileCache } from "./compile-cache.js";
export type { CircuitBreakerStore } from "./execution-tier.js";
export type { SharedHostRuntimePort } from "./node-runtime.js";
export type { SharedHostInfo } from "./shared-host.js";

const UNATTRIBUTED_CRASH_LOOP_WINDOW_MS = 30_000;
const MAX_UNATTRIBUTED_CRASHES_IN_WINDOW = 5;

export type PluginExecutionTier = "builtin" | "client_only" | "shared" | "process";

export interface PluginExecutionState {
  status: "active" | "dormant" | "stopped";
  tier: PluginExecutionTier | null;
  pid: number | null;
  downgraded: boolean;
}

export interface PublishLease {
  readonly pluginId: string;
  readonly generation: number;
  canCommit(): boolean;
}

export interface ExternalPluginSpec {
  pluginId: string;
  directory: string;
  manifest: PluginManifest;
  runtimeConfig: ResolvedPluginRuntimeConfig;
  clientBundle: string;
  clientBundleHash: string;
  serverBundle: string;
  serverBytecode: Uint8Array | null;
  hasNativeAddon: boolean;
  canPublish: () => boolean;
}

export interface DormantCatalogEntry {
  id: string;
  clientBundle: string;
  clientBundleHash: string;
  requirements?: PluginRequirements;
}

export type ActivationTrigger =
  | { kind: "rpc"; target: string }
  | { kind: "provider"; target: string }
  | { kind: "usage"; target: string }
  | { kind: "hook"; target: PluginHookName };

export interface SupervisorTimerPort {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(handle: number): void;
}

export interface PluginHostSupervisorHost {
  hasActivePlugin(pluginId: string): boolean;
  activePluginIds(): Set<string>;
  getActivePid(pluginId: string): number | null;
  getActiveTierHint(pluginId: string): PluginExecutionTier | null;
  getActiveHookPlugins(hookName: PluginHookName): string[];
  dispatchHook(
    pluginId: string,
    hookName: PluginHookName,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  isPluginBusy(pluginId: string): boolean;
  launchWithLease(input: {
    spec: ExternalPluginSpec;
    child: PluginChild;
    tier: PluginExecutionTier;
    lease: PublishLease;
  }): Promise<boolean>;
  unloadIdlePlugin(pluginId: string): Promise<void>;
  prepareRecovery(pluginId: string): {
    child: PluginChild;
    waitForSessionClose: () => Promise<void>;
  } | null;
  failRecovery(pluginId: string, error: Error): void;
  appendLog(pluginId: string, stream: "stdout" | "stderr", message: string): void;
  trackPendingEvent(promise: Promise<void>): void;
  onRegistrationsChanged?: (pluginId: string) => void;
}

export interface PluginHostSupervisorOptions {
  logger: pino.Logger;
  daemonVersion: string;
  host: PluginHostSupervisorHost;
  spawnChild: () => PluginChild;
  useCustomChildSpawner: boolean;
  compileCacheDirectory?: string;
  compileCache?: ContentAddressedCompileCache;
  circuitBreakerPath?: string;
  circuitBreakerStore?: CircuitBreakerStore;
  sharedHostIdleGraceMs?: number;
  sharedHostRuntimePort?: SharedHostRuntimePort;
  timers?: SupervisorTimerPort;
  clock?: () => number;
}

function createNodeTimerPort(): SupervisorTimerPort {
  let nextId = 1;
  const handles = new Map<number, ReturnType<typeof setTimeout>>();
  return {
    setTimeout(callback, delayMs) {
      const id = nextId++;
      const timer = setTimeout(() => {
        handles.delete(id);
        callback();
      }, delayMs);
      timer.unref();
      handles.set(id, timer);
      return id;
    },
    clearTimeout(handle) {
      const timer = handles.get(handle);
      if (!timer) return;
      handles.delete(handle);
      clearTimeout(timer);
    },
  };
}

function addToSetMap<Key>(map: Map<Key, Set<string>>, key: Key, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function removeFromSetMap<Key>(map: Map<Key, Set<string>>, key: Key, value: string): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parsePluginProcessMessage(
  raw: unknown,
): { success: true; data: PluginProcessMessage } | { success: false; error: { message: string } } {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    if (keys.length === 3) {
      const type: unknown = Reflect.get(raw, "type");
      if (type === "result") {
        const requestId: unknown = Reflect.get(raw, "requestId");
        if (typeof requestId === "string" && requestId.length > 0 && "output" in raw) {
          return {
            success: true,
            data: { type: "result", requestId, output: Reflect.get(raw, "output") },
          };
        }
      } else if (type === "subscription.event") {
        const subscriptionId: unknown = Reflect.get(raw, "subscriptionId");
        if (typeof subscriptionId === "string" && subscriptionId.length > 0 && "event" in raw) {
          return {
            success: true,
            data: {
              type: "subscription.event",
              subscriptionId,
              event: Reflect.get(raw, "event"),
            },
          };
        }
      }
    }
  }
  return PluginProcessMessageSchema.safeParse(raw);
}

export class PluginHostSupervisor {
  private readonly logger: pino.Logger;
  private readonly daemonVersion: string;
  private readonly host: PluginHostSupervisorHost;
  private readonly childSpawner: () => PluginChild;
  private readonly useCustomChildSpawner: boolean;
  private readonly sharedHost: SharedPluginHost | null;
  private readonly circuitBreaker: CircuitBreakerStore;
  private readonly compileCache: ContentAddressedCompileCache | null;
  private readonly timers: SupervisorTimerPort;
  private readonly clock: () => number;

  private readonly generations = new Map<string, number>();
  private readonly lazyRegistrations = new Map<string, ExternalPluginSpec>();
  private readonly activeLazyPlugins = new Set<string>();
  private readonly activeTiers = new Map<string, PluginExecutionTier>();
  private readonly activeSpecs = new Map<string, ExternalPluginSpec>();
  private readonly hookIndex = new Map<PluginHookName, Set<string>>();
  private readonly rpcIndex = new Map<string, Set<string>>();
  private readonly providerIndex = new Map<string, Set<string>>();
  private readonly usageSourceIndex = new Map<string, Set<string>>();
  private readonly inFlightActivations = new Map<string, Promise<void>>();
  private readonly idleTimers = new Map<string, number>();
  private readonly lastActivityAt = new Map<string, number>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private readonly recoveringChildren = new WeakSet<PluginChild>();
  private readonly unattributedCrashTimestamps: number[] = [];

  constructor(options: PluginHostSupervisorOptions) {
    this.logger = options.logger;
    this.daemonVersion = options.daemonVersion;
    this.host = options.host;
    this.childSpawner = options.spawnChild;
    this.useCustomChildSpawner = options.useCustomChildSpawner;
    this.timers = options.timers ?? createNodeTimerPort();
    this.clock = options.clock ?? Date.now;
    this.circuitBreaker =
      options.circuitBreakerStore ??
      new CircuitBreakerStore({
        filePath: options.circuitBreakerPath,
        onCorruptFile: (error) => {
          this.logger.warn(
            { err: error, filePath: options.circuitBreakerPath },
            "Corrupt plugin circuit-breaker state file; starting fresh",
          );
        },
      });
    this.sharedHost = this.useCustomChildSpawner
      ? null
      : new SharedPluginHost({
          logger: this.logger,
          idleGraceMs: options.sharedHostIdleGraceMs,
          runtimePort: options.sharedHostRuntimePort,
          onHostCrash: (event) => this.handleSharedHostCrash(event),
        });
    this.compileCache =
      options.compileCache ??
      (options.compileCacheDirectory
        ? new ContentAddressedCompileCache({ cacheDirectory: options.compileCacheDirectory })
        : null);
  }

  getSharedHostInfo(): SharedHostInfo | null {
    return this.sharedHost?.getHostInfo() ?? null;
  }

  resetCircuitBreaker(pluginId: string): boolean {
    return this.circuitBreaker.clear(pluginId);
  }

  isCircuitBreakerDowngraded(pluginId: string): boolean {
    return this.circuitBreaker.isDowngraded(pluginId);
  }

  recordCrash(pluginId: string) {
    return this.circuitBreaker.recordCrash(pluginId);
  }

  getExecutionState(pluginId: string): PluginExecutionState {
    const downgraded = this.circuitBreaker.isDowngraded(pluginId);
    if (this.host.hasActivePlugin(pluginId)) {
      const tier = this.activeTiers.get(pluginId) ?? this.host.getActiveTierHint(pluginId);
      const pid = tier === "builtin" ? process.pid : this.host.getActivePid(pluginId);
      return { status: "active", tier, pid, downgraded };
    }
    if (this.isDormant(pluginId)) {
      return { status: "dormant", tier: null, pid: null, downgraded };
    }
    return { status: "stopped", tier: null, pid: null, downgraded };
  }

  compileDirectory(
    directory: string,
    builtinId?: string,
  ): Promise<CompiledDirectoryPluginResult> {
    return compileDirectoryPlugin(directory, this.daemonVersion, builtinId, {
      cache: this.compileCache,
    });
  }

  hasRegisteredPlugin(pluginId: string): boolean {
    return this.host.hasActivePlugin(pluginId) || this.lazyRegistrations.has(pluginId);
  }

  isActivePlugin(pluginId: string): boolean {
    return this.host.hasActivePlugin(pluginId);
  }

  activePluginIds(): Set<string> {
    return this.host.activePluginIds();
  }

  isDormant(pluginId: string): boolean {
    return this.lazyRegistrations.has(pluginId) && !this.activeLazyPlugins.has(pluginId);
  }

  isRecoveringChild(child: PluginChild | null): boolean {
    return child !== null && this.recoveringChildren.has(child);
  }

  beginStart(pluginId: string, externalCanPublish: () => boolean): PublishLease {
    const generation = this.bumpGeneration(pluginId);
    return this.createLease(pluginId, generation, externalCanPublish);
  }

  recordActiveTier(
    pluginId: string,
    tier: PluginExecutionTier,
    spec: ExternalPluginSpec | null,
  ): void {
    this.activeTiers.set(pluginId, tier);
    if (spec) this.activeSpecs.set(pluginId, spec);
    else this.activeSpecs.delete(pluginId);
  }

  registerLazy(spec: ExternalPluginSpec): PublishLease {
    this.unregisterPlugin(spec.pluginId);
    const generation = this.bumpGeneration(spec.pluginId);
    this.lazyRegistrations.set(spec.pluginId, spec);
    for (const event of spec.runtimeConfig.activationEvents) {
      if (event.kind === "hook") addToSetMap(this.hookIndex, event.name, spec.pluginId);
      else if (event.kind === "rpc") addToSetMap(this.rpcIndex, spec.pluginId, event.method);
      else if (event.kind === "provider")
        addToSetMap(this.providerIndex, spec.pluginId, event.providerId);
      else if (event.kind === "usageSource")
        addToSetMap(this.usageSourceIndex, spec.pluginId, event.sourceId);
    }
    return this.createLease(spec.pluginId, generation, spec.canPublish);
  }

  unregisterPlugin(pluginId: string): boolean {
    this.cancelIdleTimer(pluginId);
    const wasLazy = this.lazyRegistrations.has(pluginId);
    this.bumpGeneration(pluginId);
    const existing = this.lazyRegistrations.get(pluginId);
    if (existing) {
      for (const event of existing.runtimeConfig.activationEvents) {
        if (event.kind === "hook") removeFromSetMap(this.hookIndex, event.name, pluginId);
      }
      this.lazyRegistrations.delete(pluginId);
    }
    this.rpcIndex.delete(pluginId);
    this.providerIndex.delete(pluginId);
    this.usageSourceIndex.delete(pluginId);
    this.activeLazyPlugins.delete(pluginId);
    this.inFlightActivations.delete(pluginId);
    this.activeTiers.delete(pluginId);
    this.activeSpecs.delete(pluginId);
    this.lastActivityAt.delete(pluginId);
    this.recoveries.delete(pluginId);
    return wasLazy;
  }

  listDormantCatalog(): DormantCatalogEntry[] {
    const entries: DormantCatalogEntry[] = [];
    for (const reg of this.lazyRegistrations.values()) {
      if (this.activeLazyPlugins.has(reg.pluginId)) continue;
      entries.push({
        id: reg.pluginId,
        clientBundle: reg.clientBundle,
        clientBundleHash: reg.clientBundleHash,
        requirements: reg.manifest.requirements,
      });
    }
    return entries.sort((left, right) => left.id.localeCompare(right.id));
  }

  mergeCatalog(activeEntries: DormantCatalogEntry[]): DormantCatalogEntry[] {
    const activeIds = new Set(activeEntries.map((entry) => entry.id));
    const merged = [...activeEntries];
    for (const dormant of this.listDormantCatalog()) {
      if (!activeIds.has(dormant.id)) merged.push(dormant);
    }
    return merged.sort((left, right) => left.id.localeCompare(right.id));
  }

  listDormantProviders(pluginId: string): PluginProviderMetadata[] {
    const reg = this.lazyRegistrations.get(pluginId);
    const ids = this.providerIndex.get(pluginId);
    if (!reg || !ids || this.activeLazyPlugins.has(pluginId)) return [];
    const labelFallback = reg.manifest.name;
    const description = reg.manifest.description;
    return [...ids].sort().map((providerId) => ({
      id: providerId,
      label: labelFallback ?? providerId,
      ...(description !== undefined ? { description } : {}),
    }));
  }

  listDormantUsageSources(pluginId: string): PluginUsageSourceMetadata[] {
    const reg = this.lazyRegistrations.get(pluginId);
    const ids = this.usageSourceIndex.get(pluginId);
    if (!reg || !ids || this.activeLazyPlugins.has(pluginId)) return [];
    const labelFallback = reg.manifest.name;
    return [...ids].sort().map((sourceId) => ({
      id: sourceId,
      label: labelFallback ?? sourceId,
    }));
  }

  getProviderRegistrations(
    pluginId: string,
    getActive: () => readonly PluginProviderMetadata[],
  ): readonly PluginProviderMetadata[] {
    return this.host.hasActivePlugin(pluginId) ? getActive() : this.listDormantProviders(pluginId);
  }

  getUsageSourceRegistrations(
    pluginId: string,
    getActive: () => readonly PluginUsageSourceMetadata[],
  ): readonly PluginUsageSourceMetadata[] {
    return this.host.hasActivePlugin(pluginId)
      ? getActive()
      : this.listDormantUsageSources(pluginId);
  }

  hasBeforeTurnFinishHooks(): boolean {
    return (
      this.hasDormantHook("agent.turn.finish.before") ||
      this.host.getActiveHookPlugins("agent.turn.finish.before").length > 0
    );
  }

  async runBeforeTurnFinish(
    event: PluginTurnFinishEvent,
    validateDecision: (output: unknown) => PluginTurnFinishDecision,
    signal?: AbortSignal,
  ): Promise<PluginTurnFinishDecision> {
    await this.ensureTurnFinishReady((pluginId, error) => {
      const message = describeError(error);
      this.logger.warn(
        { pluginId, agentId: event.agent.id, turnId: event.turnId, err: error },
        "Lazy plugin activation for agent.turn.finish.before failed; failing open",
      );
      this.host.appendLog(
        pluginId,
        "stderr",
        `Lifecycle hook agent.turn.finish.before failed: ${message}`,
      );
    }, signal);

    for (const pluginId of this.host.getActiveHookPlugins("agent.turn.finish.before")) {
      signal?.throwIfAborted();
      try {
        const output = await this.host.dispatchHook(
          pluginId,
          "agent.turn.finish.before",
          event,
          signal,
        );
        const decision = validateDecision(output);
        if (decision.action !== "finish") return decision;
      } catch (error) {
        if (signal?.aborted) throw error;
        const message = describeError(error);
        this.logger.warn(
          { pluginId, agentId: event.agent.id, turnId: event.turnId, err: error },
          "Plugin agent.turn.finish.before hook failed; failing open",
        );
        this.host.appendLog(
          pluginId,
          "stderr",
          `Lifecycle hook agent.turn.finish.before failed: ${message}`,
        );
      }
    }
    return { action: "finish" };
  }

  hasDormantHook(hookName: PluginHookName): boolean {
    const set = this.hookIndex.get(hookName);
    return set !== undefined && set.size > 0;
  }

  getDormantHookPlugins(hookName: PluginHookName): string[] {
    const set = this.hookIndex.get(hookName);
    return set ? [...set].sort() : [];
  }

  matchesTrigger(pluginId: string, trigger: ActivationTrigger): boolean {
    if (trigger.kind === "rpc") return this.rpcIndex.get(pluginId)?.has(trigger.target) ?? false;
    if (trigger.kind === "provider")
      return this.providerIndex.get(pluginId)?.has(trigger.target) ?? false;
    if (trigger.kind === "usage")
      return this.usageSourceIndex.get(pluginId)?.has(trigger.target) ?? false;
    return this.hookIndex.get(trigger.target)?.has(pluginId) ?? false;
  }

  prepareCall(
    pluginId: string,
    kind: "rpc" | "provider" | "usage",
    target: string,
  ): Promise<void> | null {
    if (!this.recoveries.has(pluginId) && this.host.hasActivePlugin(pluginId)) {
      return null;
    }
    if (!this.recoveries.has(pluginId) && !this.matchesTrigger(pluginId, { kind, target })) {
      return null;
    }
    return this.ensureActivated(pluginId, { kind, target });
  }

  async ensureActivated(pluginId: string, trigger: ActivationTrigger): Promise<void> {
    await this.waitForRecovery(pluginId);
    if (this.host.hasActivePlugin(pluginId)) {
      this.touchActivity(pluginId);
      return;
    }
    if (!this.matchesTrigger(pluginId, trigger)) return;
    await this.activateLazyPlugin(pluginId);
  }

  async ensureHookActivated(hookName: PluginHookName): Promise<void> {
    const candidates = this.getDormantHookPlugins(hookName).filter(
      (pluginId) => !this.host.hasActivePlugin(pluginId),
    );
    if (candidates.length === 0) return;
    await Promise.all(candidates.map((pluginId) => this.activateLazyPlugin(pluginId)));
  }

  async ensureTurnFinishReady(
    onActivationError: (pluginId: string, error: unknown) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.waitForAllRecoveries();
    if (!this.hasDormantHook("agent.turn.finish.before")) return;
    for (const pluginId of this.getDormantHookPlugins("agent.turn.finish.before")) {
      if (this.host.hasActivePlugin(pluginId)) continue;
      signal?.throwIfAborted();
      try {
        await this.activateLazyPlugin(pluginId);
      } catch (error) {
        if (signal?.aborted) throw error;
        onActivationError(pluginId, error);
      }
    }
  }

  emitDormantHook(
    hookName: PluginHookName,
    activeIds: ReadonlySet<string>,
    payload: unknown,
  ): void {
    for (const pluginId of this.getDormantHookPlugins(hookName)) {
      if (activeIds.has(pluginId)) continue;
      const task = (async () => {
        try {
          await this.activateLazyPlugin(pluginId);
          if (!this.host.getActiveHookPlugins(hookName).includes(pluginId)) return;
          await this.host.dispatchHook(pluginId, hookName, payload);
        } catch (error) {
          this.host.appendLog(
            pluginId,
            "stderr",
            `Lifecycle hook ${hookName} failed: ${describeError(error)}`,
          );
        }
      })();
      this.host.trackPendingEvent(task);
    }
  }

  startLazySubscription(
    pluginId: string,
    method: string,
    openActive: () => PluginRuntimeSubscription,
  ): PluginRuntimeSubscription {
    if (!this.matchesTrigger(pluginId, { kind: "rpc", target: method })) {
      throw new Error(`Plugin is not available: ${pluginId}`);
    }
    let inner: PluginRuntimeSubscription | null = null;
    let pendingSink: PluginSubscriptionSink | null = null;
    let released = false;
    const ready = (async () => {
      await this.ensureActivated(pluginId, { kind: "rpc", target: method });
      if (released) return;
      inner = openActive();
      if (pendingSink) inner.attach(pendingSink);
      await inner.ready;
      if (released) inner.release();
    })();
    return {
      ready,
      attach: (sink) => {
        if (inner) inner.attach(sink);
        else pendingSink = sink;
      },
      release: () => {
        released = true;
        inner?.release();
      },
    };
  }

  async startServerBundle(input: {
    pluginId: string;
    directory: string;
    bundles: CompiledDirectoryPluginResult;
    canPublish: () => boolean;
  }): Promise<null> {
    const { pluginId, directory, bundles, canPublish } = input;
    const lease = this.beginStart(pluginId, canPublish);
    await this.circuitBreaker.ensureLoaded();
    if (!lease.canCommit()) throw new Error(`Plugin start cancelled: ${pluginId}`);
    const clientBundle = bundles.clientBundle ?? "";
    const spec: ExternalPluginSpec = {
      pluginId,
      directory,
      manifest: bundles.manifest,
      runtimeConfig: resolvePluginRuntimeConfig(bundles.manifest.runtime),
      clientBundle,
      clientBundleHash: bundles.clientBundleHash ?? "",
      serverBundle: bundles.serverBundle!,
      serverBytecode: bundles.serverBytecode,
      hasNativeAddon: bundles.hasNativeAddon,
      canPublish,
    };
    if (!spec.runtimeConfig.activatesOnStartup) {
      if (!lease.canCommit()) throw new Error(`Plugin start cancelled: ${pluginId}`);
      this.registerLazy(spec);
      return null;
    }
    if (!(await this.launchExternal(spec, lease))) {
      throw new Error(`Plugin start cancelled: ${pluginId}`);
    }
    return null;
  }

  async spawnPluginChild(
    pluginId: string,
    spec: ExternalPluginSpec,
  ): Promise<{ child: PluginChild; tier: PluginExecutionTier }> {
    await this.circuitBreaker.ensureLoaded();
    if (this.useCustomChildSpawner || !this.sharedHost) {
      return { child: this.childSpawner(), tier: "process" };
    }
    const decision = resolveExecutionTier({
      manifestIsolation: spec.runtimeConfig.isolation,
      hasNativeAddon: spec.hasNativeAddon,
      circuitBreakerDowngraded: this.circuitBreaker.isDowngraded(pluginId),
    });
    if (decision.tier === "shared") {
      const child = await this.sharedHost.openSlot({
        pluginId,
        slotId: randomUUID(),
        serverBytecode: spec.serverBytecode,
      });
      return { child, tier: "shared" };
    }
    this.logger.info(
      { pluginId, tier: decision.tier, reason: decision.reason },
      "Routing plugin to isolated Tier 2 process",
    );
    return { child: this.childSpawner(), tier: "process" };
  }

  async launchExternal(spec: ExternalPluginSpec, lease: PublishLease): Promise<boolean> {
    const { child, tier } = await this.spawnPluginChild(spec.pluginId, spec);
    const endInFlight =
      tier === "shared" ? this.sharedHost?.beginInFlight(spec.pluginId) : undefined;
    try {
      const committed = await this.host.launchWithLease({ spec, child, tier, lease });
      if (committed && lease.canCommit()) {
        this.recordActiveTier(spec.pluginId, tier, spec);
        return true;
      }
      return false;
    } finally {
      endInFlight?.();
    }
  }

  beginRequest(pluginId: string): () => void {
    this.touchActivity(pluginId);
    const tier = this.activeTiers.get(pluginId);
    const endInFlight = tier === "shared" ? this.sharedHost?.beginInFlight(pluginId) : undefined;
    return () => {
      endInFlight?.();
      this.touchActivity(pluginId);
      this.scheduleIdleUnload(pluginId);
    };
  }

  touchActivity(pluginId: string): void {
    if (!this.lazyRegistrations.has(pluginId)) return;
    this.lastActivityAt.set(pluginId, this.clock());
  }

  scheduleIdleUnload(pluginId: string): void {
    const reg = this.lazyRegistrations.get(pluginId);
    if (!reg || !this.activeLazyPlugins.has(pluginId)) return;
    const idleUnloadMs = reg.runtimeConfig.idleUnloadMs;
    if (idleUnloadMs === null) return;
    if (this.idleTimers.has(pluginId)) return;
    const expectedGeneration = this.generations.get(pluginId) ?? 0;
    this.armIdleTimer(pluginId, expectedGeneration, idleUnloadMs, idleUnloadMs);
  }

  scheduleRecovery(
    pluginId: string,
    input: {
      spec: ExternalPluginSpec;
      waitForSessionClose: () => Promise<void>;
    },
  ): Promise<void> {
    this.cancelIdleTimer(pluginId);
    const generation = this.bumpGeneration(pluginId);
    const lease = this.createLease(pluginId, generation, input.spec.canPublish);
    const previous = this.recoveries.get(pluginId) ?? Promise.resolve();
    let current!: Promise<void>;
    current = previous
      .catch(() => undefined)
      .then(async () => {
        await input.waitForSessionClose();
        if (!lease.canCommit()) return;
        this.host.appendLog(
          pluginId,
          "stdout",
          "[paseo] Recovering plugin after shared host crash",
        );
        try {
          const committed = await this.launchExternal(input.spec, lease);
          if (!committed) return;
          if (this.lazyRegistrations.has(pluginId)) {
            this.activeLazyPlugins.add(pluginId);
          }
          this.host.appendLog(pluginId, "stdout", "[paseo] Plugin recovered");
          this.touchActivity(pluginId);
          this.scheduleIdleUnload(pluginId);
        } catch (error) {
          if (!lease.canCommit()) return;
          this.unregisterPlugin(pluginId);
          const normalized = error instanceof Error ? error : new Error(String(error));
          this.host.failRecovery(pluginId, normalized);
        }
      })
      .finally(() => {
        if (this.recoveries.get(pluginId) === current) {
          this.recoveries.delete(pluginId);
        }
      });
    this.recoveries.set(pluginId, current);
    return current;
  }

  async waitForRecovery(pluginId: string): Promise<void> {
    const recovery = this.recoveries.get(pluginId);
    if (recovery) await recovery;
  }

  async waitForAllRecoveries(): Promise<void> {
    if (this.recoveries.size > 0) {
      await Promise.all(this.recoveries.values());
    }
  }

  clearAllState(): void {
    for (const pluginId of [...this.lazyRegistrations.keys()]) {
      this.unregisterPlugin(pluginId);
    }
    for (const pluginId of [...this.activeTiers.keys()]) {
      this.unregisterPlugin(pluginId);
    }
    this.recoveries.clear();
  }

  async dispose(): Promise<void> {
    this.clearAllState();
    await this.sharedHost?.dispose();
    await this.circuitBreaker.flush();
  }

  private bumpGeneration(pluginId: string): number {
    const next = (this.generations.get(pluginId) ?? 0) + 1;
    this.generations.set(pluginId, next);
    return next;
  }

  private createLease(
    pluginId: string,
    generation: number,
    externalCanPublish: () => boolean,
  ): PublishLease {
    return {
      pluginId,
      generation,
      canCommit: () => this.generations.get(pluginId) === generation && externalCanPublish(),
    };
  }

  private async activateLazyPlugin(pluginId: string): Promise<void> {
    await this.waitForRecovery(pluginId);
    if (this.host.hasActivePlugin(pluginId)) {
      this.touchActivity(pluginId);
      return;
    }
    const existing = this.inFlightActivations.get(pluginId);
    if (existing) {
      await existing;
      return;
    }
    const registration = this.lazyRegistrations.get(pluginId);
    if (!registration) {
      throw new Error(`Plugin is not available: ${pluginId}`);
    }
    const expectedGeneration = this.generations.get(pluginId) ?? 0;
    const lease = this.createLease(pluginId, expectedGeneration, registration.canPublish);
    this.cancelIdleTimer(pluginId);

    const pending = (async () => {
      if (!lease.canCommit()) {
        throw new Error(`Plugin is not available: ${pluginId}`);
      }
      this.host.appendLog(pluginId, "stdout", "[paseo] Activating lazy plugin");
      const committed = await this.launchExternal(registration, lease);
      if (!committed || !lease.canCommit()) {
        throw new Error(`Plugin start cancelled: ${pluginId}`);
      }
      this.activeLazyPlugins.add(pluginId);
      this.host.appendLog(pluginId, "stdout", "[paseo] Plugin activated");
      this.host.onRegistrationsChanged?.(pluginId);
    })().finally(() => {
      if (this.inFlightActivations.get(pluginId) === pending) {
        this.inFlightActivations.delete(pluginId);
      }
    });

    this.inFlightActivations.set(pluginId, pending);
    await pending;
    if (this.generations.get(pluginId) === expectedGeneration && this.activeLazyPlugins.has(pluginId)) {
      this.touchActivity(pluginId);
      this.scheduleIdleUnload(pluginId);
    }
  }

  private cancelIdleTimer(pluginId: string): void {
    const handle = this.idleTimers.get(pluginId);
    if (handle === undefined) return;
    this.idleTimers.delete(pluginId);
    this.timers.clearTimeout(handle);
  }

  private armIdleTimer(
    pluginId: string,
    expectedGeneration: number,
    idleUnloadMs: number,
    delayMs: number,
  ): void {
    this.cancelIdleTimer(pluginId);
    const handle = this.timers.setTimeout(() => {
      this.idleTimers.delete(pluginId);
      if (this.generations.get(pluginId) !== expectedGeneration) return;
      if (!this.activeLazyPlugins.has(pluginId)) return;
      if (this.host.isPluginBusy(pluginId)) {
        this.lastActivityAt.set(pluginId, this.clock());
        this.armIdleTimer(pluginId, expectedGeneration, idleUnloadMs, idleUnloadMs);
        return;
      }
      const elapsed = this.clock() - (this.lastActivityAt.get(pluginId) ?? 0);
      if (elapsed < idleUnloadMs) {
        this.armIdleTimer(
          pluginId,
          expectedGeneration,
          idleUnloadMs,
          Math.max(1, idleUnloadMs - elapsed),
        );
        return;
      }
      this.bumpGeneration(pluginId);
      this.activeLazyPlugins.delete(pluginId);
      this.activeTiers.delete(pluginId);
      this.activeSpecs.delete(pluginId);
      void this.host.unloadIdlePlugin(pluginId).catch(() => undefined);
    }, delayMs);
    this.idleTimers.set(pluginId, handle);
  }

  private handleSharedHostCrash(event: SharedHostCrashEvent): void {
    if (event.attribution.kind === "blamed") {
      const { pluginId } = event.attribution;
      const recorded = this.circuitBreaker.recordCrash(pluginId);
      this.logger.warn(
        {
          pluginId,
          crashCount: recorded.crashCount,
          downgraded: recorded.downgraded,
          code: event.code,
          signal: event.signal,
        },
        "Attributed shared plugin host crash to plugin",
      );
      this.host.appendLog(
        pluginId,
        "stderr",
        `[paseo] Plugin caused shared host crash (${recorded.crashCount}/3 within 10 minutes)`,
      );
      if (recorded.newlyDowngraded) {
        this.logger.warn(
          { pluginId },
          "Plugin reached 3 attributed shared-host crashes in 10 minutes; downgrading to isolated Tier 2 process",
        );
        this.host.appendLog(
          pluginId,
          "stderr",
          "[paseo] Plugin crashed the shared host 3 times in 10 minutes; downgrading to isolated process execution",
        );
      }
    } else {
      this.logger.warn(
        {
          attribution: event.attribution.kind,
          suspects: event.attribution.suspects,
          code: event.code,
          signal: event.signal,
        },
        "Shared plugin host crashed without single-plugin attribution; skipping circuit-breaker strike",
      );
      const now = this.clock();
      const cutoff = now - UNATTRIBUTED_CRASH_LOOP_WINDOW_MS;
      while (
        this.unattributedCrashTimestamps.length > 0 &&
        this.unattributedCrashTimestamps[0]! < cutoff
      ) {
        this.unattributedCrashTimestamps.shift();
      }
      this.unattributedCrashTimestamps.push(now);
      if (this.unattributedCrashTimestamps.length > MAX_UNATTRIBUTED_CRASHES_IN_WINDOW) {
        this.logger.error(
          { count: this.unattributedCrashTimestamps.length },
          "Shared plugin host exceeded unattributed crash recovery limit; halting auto-recovery",
        );
        return;
      }
    }

    for (const pluginId of event.affectedPluginIds) {
      const spec = this.activeSpecs.get(pluginId);
      if (!spec || !spec.canPublish()) continue;
      const prep = this.host.prepareRecovery(pluginId);
      if (!prep) continue;
      this.recoveringChildren.add(prep.child);
      void this.scheduleRecovery(pluginId, {
        spec,
        waitForSessionClose: prep.waitForSessionClose,
      });
    }
  }
}
