import type { PluginRequirements } from "@getpaseo/protocol/messages";
import type { PluginHookName, PluginManifest, ResolvedPluginRuntimeConfig } from "./manifest.js";
import type {
  PluginProviderMetadata,
  PluginUsageSourceMetadata,
} from "./plugin-process-protocol.js";

export interface ActivationTimerPort {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(handle: number): void;
}

export interface LazyPluginRegistration {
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

export interface LazyPluginCatalogEntry {
  id: string;
  clientBundle: string;
  clientBundleHash: string;
  requirements?: PluginRequirements;
}

export interface ScheduleIdleUnloadInput {
  pluginId: string;
  isBusy: () => boolean;
  onUnload: () => Promise<void>;
}

export interface PluginActivationControllerOptions {
  timers?: ActivationTimerPort;
}

function createNodeTimerPort(): ActivationTimerPort {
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

export class PluginActivationController {
  private readonly timers: ActivationTimerPort;
  private readonly registrations = new Map<string, LazyPluginRegistration>();
  private readonly hookIndex = new Map<PluginHookName, Set<string>>();
  private readonly rpcIndex = new Map<string, Set<string>>();
  private readonly providerIndex = new Map<string, Set<string>>();
  private readonly usageSourceIndex = new Map<string, Set<string>>();
  private readonly activePlugins = new Set<string>();
  private readonly inFlightActivations = new Map<string, Promise<void>>();
  private readonly idleTimers = new Map<string, number>();
  private readonly generations = new Map<string, number>();

  constructor(options: PluginActivationControllerOptions = {}) {
    this.timers = options.timers ?? createNodeTimerPort();
  }

  register(entry: LazyPluginRegistration): void {
    this.unregister(entry.pluginId);
    this.registrations.set(entry.pluginId, entry);
    const generation = (this.generations.get(entry.pluginId) ?? 0) + 1;
    this.generations.set(entry.pluginId, generation);

    for (const event of entry.runtimeConfig.activationEvents) {
      if (event.kind === "hook") {
        addToSetMap(this.hookIndex, event.name, entry.pluginId);
      } else if (event.kind === "rpc") {
        addToSetMap(this.rpcIndex, entry.pluginId, event.method);
      } else if (event.kind === "provider") {
        addToSetMap(this.providerIndex, entry.pluginId, event.providerId);
      } else if (event.kind === "usageSource") {
        addToSetMap(this.usageSourceIndex, entry.pluginId, event.sourceId);
      }
    }
  }

  unregister(pluginId: string): void {
    this.cancelIdleTimer(pluginId);
    const existing = this.registrations.get(pluginId);
    if (!existing) return;
    this.generations.set(pluginId, (this.generations.get(pluginId) ?? 0) + 1);
    this.registrations.delete(pluginId);
    this.activePlugins.delete(pluginId);
    this.inFlightActivations.delete(pluginId);

    for (const event of existing.runtimeConfig.activationEvents) {
      if (event.kind === "hook") {
        removeFromSetMap(this.hookIndex, event.name, pluginId);
      }
    }
    this.rpcIndex.delete(pluginId);
    this.providerIndex.delete(pluginId);
    this.usageSourceIndex.delete(pluginId);
  }

  clear(): void {
    for (const pluginId of this.registrations.keys()) {
      this.unregister(pluginId);
    }
  }

  has(pluginId: string): boolean {
    return this.registrations.has(pluginId);
  }

  get(pluginId: string): LazyPluginRegistration | null {
    return this.registrations.get(pluginId) ?? null;
  }

  isDormant(pluginId: string): boolean {
    return this.registrations.has(pluginId) && !this.activePlugins.has(pluginId);
  }

  isActive(pluginId: string): boolean {
    return this.activePlugins.has(pluginId);
  }

  markActive(pluginId: string): void {
    if (!this.registrations.has(pluginId)) return;
    this.activePlugins.add(pluginId);
  }

  markDormant(pluginId: string): void {
    this.cancelIdleTimer(pluginId);
    this.activePlugins.delete(pluginId);
  }

  hasHook(hookName: PluginHookName): boolean {
    const matching = this.hookIndex.get(hookName);
    return matching !== undefined && matching.size > 0;
  }

  getPluginsForHook(hookName: PluginHookName): string[] {
    const matching = this.hookIndex.get(hookName);
    if (!matching) return [];
    return [...matching].sort();
  }

  matchesRpc(pluginId: string, method: string): boolean {
    return this.rpcIndex.get(pluginId)?.has(method) ?? false;
  }

  matchesProvider(pluginId: string, providerId: string): boolean {
    return this.providerIndex.get(pluginId)?.has(providerId) ?? false;
  }

  matchesUsageSource(pluginId: string, sourceId: string): boolean {
    return this.usageSourceIndex.get(pluginId)?.has(sourceId) ?? false;
  }

  getCatalogEntries(): LazyPluginCatalogEntry[] {
    const entries: LazyPluginCatalogEntry[] = [];
    for (const registration of this.registrations.values()) {
      if (this.activePlugins.has(registration.pluginId)) continue;
      entries.push({
        id: registration.pluginId,
        clientBundle: registration.clientBundle,
        clientBundleHash: registration.clientBundleHash,
        requirements: registration.manifest.requirements,
      });
    }
    return entries.sort((left, right) => left.id.localeCompare(right.id));
  }

  getProviderStubs(pluginId: string): PluginProviderMetadata[] {
    const registration = this.registrations.get(pluginId);
    const providerIds = this.providerIndex.get(pluginId);
    if (!registration || !providerIds || this.activePlugins.has(pluginId)) return [];
    const labelFallback = registration.manifest.name;
    const description = registration.manifest.description;
    return [...providerIds].sort().map((providerId) => {
      const stub: PluginProviderMetadata = {
        id: providerId,
        label: labelFallback ?? providerId,
      };
      if (description !== undefined) {
        stub.description = description;
      }
      return stub;
    });
  }

  getUsageSourceStubs(pluginId: string): PluginUsageSourceMetadata[] {
    const registration = this.registrations.get(pluginId);
    const sourceIds = this.usageSourceIndex.get(pluginId);
    if (!registration || !sourceIds || this.activePlugins.has(pluginId)) return [];
    const labelFallback = registration.manifest.name;
    return [...sourceIds].sort().map((sourceId) => ({
      id: sourceId,
      label: labelFallback ?? sourceId,
    }));
  }

  activate(
    pluginId: string,
    launcher: (registration: LazyPluginRegistration) => Promise<void>,
  ): Promise<void> {
    if (this.activePlugins.has(pluginId)) {
      this.cancelIdleTimer(pluginId);
      return Promise.resolve();
    }
    const existing = this.inFlightActivations.get(pluginId);
    if (existing) return existing;

    const registration = this.registrations.get(pluginId);
    if (!registration) {
      return Promise.reject(new Error(`Plugin is not available: ${pluginId}`));
    }
    const expectedGeneration = this.generations.get(pluginId);
    this.cancelIdleTimer(pluginId);

    const pending = (async () => {
      await launcher(registration);
      if (this.generations.get(pluginId) !== expectedGeneration) return;
      this.activePlugins.add(pluginId);
    })().finally(() => {
      if (this.inFlightActivations.get(pluginId) === pending) {
        this.inFlightActivations.delete(pluginId);
      }
    });

    this.inFlightActivations.set(pluginId, pending);
    return pending;
  }

  cancelIdleTimer(pluginId: string): void {
    const existing = this.idleTimers.get(pluginId);
    if (existing === undefined) return;
    this.idleTimers.delete(pluginId);
    this.timers.clearTimeout(existing);
  }

  scheduleIdleUnload(input: ScheduleIdleUnloadInput): void {
    const { pluginId, isBusy, onUnload } = input;
    this.cancelIdleTimer(pluginId);
    const registration = this.registrations.get(pluginId);
    if (!registration || !this.activePlugins.has(pluginId)) return;
    const idleUnloadMs = registration.runtimeConfig.idleUnloadMs;
    if (idleUnloadMs === null) return;
    if (isBusy()) return;

    const expectedGeneration = this.generations.get(pluginId);
    const handle = this.timers.setTimeout(() => {
      this.idleTimers.delete(pluginId);
      if (this.generations.get(pluginId) !== expectedGeneration) return;
      if (!this.activePlugins.has(pluginId)) return;
      if (isBusy()) return;
      this.activePlugins.delete(pluginId);
      void onUnload().catch(() => undefined);
    }, idleUnloadMs);
    this.idleTimers.set(pluginId, handle);
  }
}
