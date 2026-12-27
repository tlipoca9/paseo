import type pino from "pino";

export const MAX_PLUGIN_ACTIVITIES_PER_PLUGIN = 256;
export const MAX_PLUGIN_ACTIVITY_LABEL_CHARS = 120;
export const MAX_PLUGIN_ACTIVITY_ID_CHARS = 128;
export const PLUGIN_ACTIVITY_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
export const MAX_RETIRED_PLUGIN_INSTANCES = 1024;

export type PluginActivityState = "running" | "needs_input";

export interface WirePluginActivityEntry {
  id: string;
  agentId: string;
  state: PluginActivityState;
  label: string;
  wakesAgent: boolean;
  countsAsRunning: boolean;
  hasStopHandler: boolean;
}

export interface PluginActivityRecord {
  readonly pluginId: string;
  readonly instanceId: string;
  readonly agentId: string;
  readonly id: string;
  readonly state: PluginActivityState;
  readonly label: string;
  readonly wakesAgent: boolean;
  readonly countsAsRunning: boolean;
  readonly hasStopHandler: boolean;
  readonly updatedAtMs: number;
}

export interface PluginActivityChangeEvent {
  readonly affectedAgentIds: readonly string[];
  readonly affectedPluginIds: readonly string[];
}

export interface PluginActivityHostPort {
  activateInstance(pluginId: string, instanceId: string): void;
  upsert(pluginId: string, instanceId: string, entry: WirePluginActivityEntry): boolean;
  remove(pluginId: string, instanceId: string, agentId: string, id: string): boolean;
  clearAgent(pluginId: string, instanceId: string, agentId: string): boolean;
  clearPlugin(pluginId: string, instanceId?: string): boolean;
  hasBusyEntries(pluginId: string): boolean;
}

export interface PluginActivityRegistryOptions {
  logger?: Pick<pino.Logger, "warn">;
  now?: () => number;
  maxEntriesPerPlugin?: number;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidActivityState(value: unknown): value is PluginActivityState {
  return value === "running" || value === "needs_input";
}

function makeInstanceKey(pluginId: string, instanceId: string): string {
  return `${pluginId}\0${instanceId}`;
}

function makeEntryKey(agentId: string, id: string): string {
  return `${agentId}\0${id}`;
}

export class PluginActivityRegistry implements PluginActivityHostPort {
  private readonly logger?: Pick<pino.Logger, "warn">;
  private readonly now: () => number;
  private readonly maxEntriesPerPlugin: number;
  private readonly activeInstanceByPlugin = new Map<string, string>();
  private readonly retiredInstances = new Set<string>();
  private readonly entriesByPlugin = new Map<string, Map<string, PluginActivityRecord>>();
  private readonly listeners = new Set<(event: PluginActivityChangeEvent) => void>();

  constructor(options?: PluginActivityRegistryOptions) {
    this.logger = options?.logger;
    this.now = options?.now ?? (() => Date.now());
    const configuredMax = options?.maxEntriesPerPlugin;
    this.maxEntriesPerPlugin =
      typeof configuredMax === "number" && Number.isFinite(configuredMax)
        ? Math.max(0, Math.floor(configuredMax))
        : MAX_PLUGIN_ACTIVITIES_PER_PLUGIN;
  }

  activateInstance(pluginId: string, instanceId: string): void {
    if (!isNonEmptyString(pluginId) || !isNonEmptyString(instanceId)) {
      return;
    }

    if (this.retiredInstances.has(makeInstanceKey(pluginId, instanceId))) {
      return;
    }

    const prevInstanceId = this.activeInstanceByPlugin.get(pluginId);
    if (prevInstanceId === instanceId) {
      return;
    }

    let affectedAgentIds: string[] = [];
    if (prevInstanceId !== undefined) {
      this.retireInstance(pluginId, prevInstanceId);
      affectedAgentIds = this.deleteAllEntriesForPlugin(pluginId);
    }

    this.activeInstanceByPlugin.set(pluginId, instanceId);

    if (affectedAgentIds.length > 0) {
      this.emitChange(affectedAgentIds, [pluginId]);
    }
  }

  upsert(pluginId: string, instanceId: string, entry: WirePluginActivityEntry): boolean {
    if (!isNonEmptyString(pluginId) || !isNonEmptyString(instanceId)) {
      return false;
    }

    if (this.retiredInstances.has(makeInstanceKey(pluginId, instanceId))) {
      return false;
    }

    const activeInstanceId = this.activeInstanceByPlugin.get(pluginId);
    if (activeInstanceId !== undefined && activeInstanceId !== instanceId) {
      return false;
    }

    if (!entry || typeof entry !== "object") {
      this.logger?.warn({ pluginId, instanceId }, "Rejected invalid plugin activity entry: not an object");
      return false;
    }

    const agentId = typeof entry.agentId === "string" ? entry.agentId.trim() : "";
    if (!agentId) {
      this.logger?.warn({ pluginId, instanceId }, "Rejected plugin activity entry with empty agentId");
      return false;
    }

    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!PLUGIN_ACTIVITY_ID_PATTERN.test(id)) {
      this.logger?.warn({ pluginId, instanceId, agentId, id }, "Rejected plugin activity entry with invalid id");
      return false;
    }

    if (!isValidActivityState(entry.state)) {
      this.logger?.warn(
        { pluginId, instanceId, agentId, id, state: entry.state },
        "Rejected plugin activity entry with invalid state",
      );
      return false;
    }

    if (typeof entry.label !== "string") {
      this.logger?.warn({ pluginId, instanceId, agentId, id }, "Rejected plugin activity entry with non-string label");
      return false;
    }

    if (
      typeof entry.wakesAgent !== "boolean" ||
      typeof entry.countsAsRunning !== "boolean" ||
      typeof entry.hasStopHandler !== "boolean"
    ) {
      this.logger?.warn(
        { pluginId, instanceId, agentId, id },
        "Rejected plugin activity entry with non-boolean flags",
      );
      return false;
    }

    const label = entry.label.trim().slice(0, MAX_PLUGIN_ACTIVITY_LABEL_CHARS);

    if (activeInstanceId === undefined) {
      this.activeInstanceByPlugin.set(pluginId, instanceId);
    }

    let pluginEntries = this.entriesByPlugin.get(pluginId);
    const key = makeEntryKey(agentId, id);
    const existing = pluginEntries?.get(key);

    if (!existing && (pluginEntries?.size ?? 0) >= this.maxEntriesPerPlugin) {
      this.logger?.warn(
        { pluginId, instanceId, agentId, id, maxEntriesPerPlugin: this.maxEntriesPerPlugin },
        "Plugin activity entry limit reached; rejecting new entry",
      );
      return false;
    }

    const record: PluginActivityRecord = Object.freeze({
      pluginId,
      instanceId,
      agentId,
      id,
      state: entry.state,
      label,
      wakesAgent: entry.wakesAgent,
      countsAsRunning: entry.countsAsRunning,
      hasStopHandler: entry.hasStopHandler,
      updatedAtMs: this.now(),
    });

    if (
      existing &&
      existing.state === record.state &&
      existing.label === record.label &&
      existing.wakesAgent === record.wakesAgent &&
      existing.countsAsRunning === record.countsAsRunning &&
      existing.hasStopHandler === record.hasStopHandler
    ) {
      pluginEntries!.set(key, record);
      return true;
    }

    if (!pluginEntries) {
      pluginEntries = new Map();
      this.entriesByPlugin.set(pluginId, pluginEntries);
    }
    pluginEntries.set(key, record);
    this.emitChange([agentId], [pluginId]);
    return true;
  }

  remove(pluginId: string, instanceId: string, agentId: string, id: string): boolean {
    if (!isNonEmptyString(pluginId) || !isNonEmptyString(instanceId)) {
      return false;
    }

    if (this.activeInstanceByPlugin.get(pluginId) !== instanceId) {
      return false;
    }

    const normalizedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    const normalizedId = typeof id === "string" ? id.trim() : "";
    if (!normalizedAgentId || !normalizedId) {
      return false;
    }

    const pluginEntries = this.entriesByPlugin.get(pluginId);
    if (!pluginEntries) {
      return false;
    }

    const deleted = pluginEntries.delete(makeEntryKey(normalizedAgentId, normalizedId));
    if (!deleted) {
      return false;
    }

    if (pluginEntries.size === 0) {
      this.entriesByPlugin.delete(pluginId);
    }

    this.emitChange([normalizedAgentId], [pluginId]);
    return true;
  }

  clearAgent(pluginId: string, instanceId: string, agentId: string): boolean {
    if (!isNonEmptyString(pluginId) || !isNonEmptyString(instanceId)) {
      return false;
    }

    if (this.activeInstanceByPlugin.get(pluginId) !== instanceId) {
      return false;
    }

    const normalizedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalizedAgentId) {
      return false;
    }

    const pluginEntries = this.entriesByPlugin.get(pluginId);
    if (!pluginEntries) {
      return false;
    }

    let removedCount = 0;
    for (const [key, record] of pluginEntries) {
      if (record.agentId === normalizedAgentId) {
        pluginEntries.delete(key);
        removedCount += 1;
      }
    }

    if (removedCount === 0) {
      return false;
    }

    if (pluginEntries.size === 0) {
      this.entriesByPlugin.delete(pluginId);
    }

    this.emitChange([normalizedAgentId], [pluginId]);
    return true;
  }

  clearPlugin(pluginId: string, instanceId?: string): boolean {
    if (!isNonEmptyString(pluginId)) {
      return false;
    }

    if (instanceId !== undefined) {
      if (!isNonEmptyString(instanceId)) {
        return false;
      }

      this.retireInstance(pluginId, instanceId);

      const activeInstanceId = this.activeInstanceByPlugin.get(pluginId);
      if (activeInstanceId !== undefined && activeInstanceId !== instanceId) {
        return false;
      }

      this.activeInstanceByPlugin.delete(pluginId);
      const affectedAgentIds = this.deleteAllEntriesForPlugin(pluginId);
      if (affectedAgentIds.length === 0) {
        return false;
      }

      this.emitChange(affectedAgentIds, [pluginId]);
      return true;
    }

    const activeInstanceId = this.activeInstanceByPlugin.get(pluginId);
    if (activeInstanceId !== undefined) {
      this.retireInstance(pluginId, activeInstanceId);
    }

    this.activeInstanceByPlugin.delete(pluginId);
    const affectedAgentIds = this.deleteAllEntriesForPlugin(pluginId);
    if (affectedAgentIds.length === 0) {
      return false;
    }

    this.emitChange(affectedAgentIds, [pluginId]);
    return true;
  }

  clearAgentEverywhere(agentId: string): boolean {
    const normalizedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalizedAgentId) {
      return false;
    }

    const affectedPluginIds: string[] = [];

    for (const [pluginId, pluginEntries] of this.entriesByPlugin) {
      let removedCount = 0;
      for (const [key, record] of pluginEntries) {
        if (record.agentId === normalizedAgentId) {
          pluginEntries.delete(key);
          removedCount += 1;
        }
      }

      if (removedCount > 0) {
        affectedPluginIds.push(pluginId);
        if (pluginEntries.size === 0) {
          this.entriesByPlugin.delete(pluginId);
        }
      }
    }

    if (affectedPluginIds.length === 0) {
      return false;
    }

    affectedPluginIds.sort(compareStrings);
    this.emitChange([normalizedAgentId], affectedPluginIds);
    return true;
  }

  listEntriesForAgent(agentId: string): readonly PluginActivityRecord[] {
    const normalizedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalizedAgentId) {
      return [];
    }

    const results: PluginActivityRecord[] = [];
    for (const pluginEntries of this.entriesByPlugin.values()) {
      for (const record of pluginEntries.values()) {
        if (record.agentId === normalizedAgentId) {
          results.push(record);
        }
      }
    }

    results.sort((a, b) => compareStrings(a.pluginId, b.pluginId) || compareStrings(a.id, b.id));
    return results;
  }

  getEntriesByPlugin(pluginId: string): readonly PluginActivityRecord[] {
    const pluginEntries = this.entriesByPlugin.get(pluginId);
    if (!pluginEntries || pluginEntries.size === 0) {
      return [];
    }

    const results = [...pluginEntries.values()];
    results.sort((a, b) => compareStrings(a.agentId, b.agentId) || compareStrings(a.id, b.id));
    return results;
  }

  listAllEntries(): readonly PluginActivityRecord[] {
    const results: PluginActivityRecord[] = [];
    for (const pluginEntries of this.entriesByPlugin.values()) {
      for (const record of pluginEntries.values()) {
        results.push(record);
      }
    }

    results.sort(
      (a, b) =>
        compareStrings(a.pluginId, b.pluginId) ||
        compareStrings(a.agentId, b.agentId) ||
        compareStrings(a.id, b.id),
    );
    return results;
  }

  hasBusyEntries(pluginId: string): boolean {
    const pluginEntries = this.entriesByPlugin.get(pluginId);
    return pluginEntries !== undefined && pluginEntries.size > 0;
  }

  hasWakingWork(agentId: string): boolean {
    const normalizedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalizedAgentId) {
      return false;
    }

    for (const pluginEntries of this.entriesByPlugin.values()) {
      for (const record of pluginEntries.values()) {
        if (record.agentId === normalizedAgentId && record.wakesAgent) {
          return true;
        }
      }
    }

    return false;
  }

  onChange(listener: (event: PluginActivityChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private retireInstance(pluginId: string, instanceId: string): void {
    const key = makeInstanceKey(pluginId, instanceId);
    if (this.retiredInstances.has(key)) {
      return;
    }

    this.retiredInstances.add(key);
    while (this.retiredInstances.size > MAX_RETIRED_PLUGIN_INSTANCES) {
      const oldest = this.retiredInstances.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.retiredInstances.delete(oldest);
    }
  }

  private deleteAllEntriesForPlugin(pluginId: string): string[] {
    const pluginEntries = this.entriesByPlugin.get(pluginId);
    if (!pluginEntries || pluginEntries.size === 0) {
      this.entriesByPlugin.delete(pluginId);
      return [];
    }

    const agentIds = new Set<string>();
    for (const record of pluginEntries.values()) {
      agentIds.add(record.agentId);
    }

    this.entriesByPlugin.delete(pluginId);
    return [...agentIds].sort(compareStrings);
  }

  private emitChange(affectedAgentIds: readonly string[], affectedPluginIds: readonly string[]): void {
    if (this.listeners.size === 0) {
      return;
    }

    const event: PluginActivityChangeEvent = Object.freeze({
      affectedAgentIds: Object.freeze([...affectedAgentIds]),
      affectedPluginIds: Object.freeze([...affectedPluginIds]),
    });

    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}
