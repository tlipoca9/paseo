import { PluginAgentTools } from "./agent-tools.js";
import { PluginHookHandlers } from "./lifecycle/worker-handlers.js";
import { evaluateBundle } from "./bundle-evaluator.js";
import { loadPluginProcessProtocol, loadProviderRuntime } from "./host-runtime-loaders.js";
import type {
  PluginProcessMessage,
  PluginProcessRequest,
  PluginTunnelProviderMetadata,
  WirePluginActivityEntry,
} from "./plugin-process-protocol.js";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import type {
  SettingsDefinition,
  PluginRpcContract,
  PluginSubscriptionContract,
} from "@getpaseo/plugin";
import type {
  PluginAgentActivities,
  PluginAgentActivityInput,
  PluginAgentActivityRegistration,
  PluginAgentActivityState,
  PluginHandlerContext,
  PluginServerPaseoApi,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
  PluginNotifications,
  PluginServerContext,
  PluginServerContribution,
  PluginWorktreeCreateInput,
  PluginWorktreeRemoveRequest,
  PluginWorktreeRestoreRequest,
  TunnelProviderRegistration,
  WorktreeManagerRegistration,
} from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { assertPluginWireValue } from "@getpaseo/protocol/binary-frames/plugin";
import {
  PluginSubscriptionHandlers,
  type PluginSubscriptionHandler,
} from "./subscription-handlers.js";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import type { ZodType } from "zod";
import type { ProviderConnection, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { createSessionSearch } from "./host-api.js";
import { createPaseoApi } from "@getpaseo/client/internal/paseo-api";
import { DaemonClientCore } from "@getpaseo/client/internal/daemon-client-core";
import { createPluginDaemonTransportFactory } from "./daemon-transport.js";
import { createPluginClientId } from "./plugin-session-identity.js";

import { PluginSettingsStore } from "./settings/index.js";
import { readPluginProviderIcon } from "./provider-icon.js";

const PLUGIN_ACTIVITY_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_PLUGIN_ACTIVITY_LABEL_CHARS = 120;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function activityEntryKey(agentId: string, id: string): string {
  return `${agentId}\0${id}`;
}

function normalizeActivityId(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid plugin activity ID: ${String(value)}`);
  }
  const normalized = value.trim();
  if (!PLUGIN_ACTIVITY_ID_PATTERN.test(normalized)) {
    throw new Error(`Invalid plugin activity ID: ${value}`);
  }
  return normalized;
}

function normalizeActivityAgentId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Plugin activity agentId must be a non-empty string");
  }
  return value.trim();
}

function validateActivityState(value: unknown): PluginAgentActivityState {
  if (value !== "running" && value !== "needs_input") {
    throw new Error(`Invalid plugin activity state: ${String(value)}`);
  }
  return value;
}

function normalizeActivityLabel(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Plugin activity label must be a string");
  }
  return value.trim().slice(0, MAX_PLUGIN_ACTIVITY_LABEL_CHARS);
}

function validateActivityOnStop(value: unknown): (() => void | Promise<void>) | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "function") {
    throw new Error("Plugin activity onStop must be a function");
  }
  return value as () => void | Promise<void>;
}

const FAST_WORKER_REQUEST_VALIDATORS: Record<string, (record: Record<string, unknown>) => boolean> =
  {
    hook: (record) => typeof record.requestId === "string" && typeof record.name === "string",
    "hook.cancel": (record) => typeof record.requestId === "string",
    invoke: (record) => isNonEmptyString(record.requestId) && isNonEmptyString(record.method),
    subscribe: (record) =>
      isNonEmptyString(record.requestId) &&
      isNonEmptyString(record.subscriptionId) &&
      isNonEmptyString(record.method),
    unsubscribe: (record) => isNonEmptyString(record.subscriptionId),
    paseo_frame: (record) =>
      typeof record.isBinary === "boolean" &&
      (typeof record.data === "string" || record.data instanceof Uint8Array),
    paseo_close: (record) => Object.keys(record).length === 1,
    daemon_ready: (record) => Object.keys(record).length === 1,
    shutdown: (record) => Object.keys(record).length === 1,
    initialize: (record) =>
      isNonEmptyString(record.pluginId) &&
      typeof record.bundle === "string" &&
      typeof record.appVersion === "string" &&
      typeof record.pluginDirectory === "string" &&
      (record.settingsDirectory === undefined || typeof record.settingsDirectory === "string") &&
      (record.daemonReady === undefined || typeof record.daemonReady === "boolean"),
    "usage.fetch": (record) =>
      typeof record.requestId === "string" && typeof record.sourceId === "string",
    "tool.cancel": (record) => typeof record.requestId === "string",
    "worktree.cancel": (record) => typeof record.requestId === "string",
    "tunnel.status.cancel": (record) => typeof record.requestId === "string",
    "tools.detach": (record) => typeof record.agentId === "string",
    "worktree.create": (record) => isNonEmptyString(record.requestId),
    "worktree.remove": (record) => isNonEmptyString(record.requestId),
    "worktree.restore": (record) => isNonEmptyString(record.requestId),
    "tunnel.status": (record) =>
      isNonEmptyString(record.requestId) && isNonEmptyString(record.providerId),
    "tunnel.close": (record) => isNonEmptyString(record.exposureId),
    "notification.error": (record) =>
      isNonEmptyString(record.requestId) && typeof record.error === "string",
    "activity.stop": (record) =>
      isNonEmptyString(record.requestId) &&
      isNonEmptyString(record.agentId) &&
      (record.id === undefined || isNonEmptyString(record.id)),
  };

function tryParseFastWorkerRequest(raw: unknown): PluginProcessRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== "string" || !Object.hasOwn(FAST_WORKER_REQUEST_VALIDATORS, type)) {
    return null;
  }
  const validator = FAST_WORKER_REQUEST_VALIDATORS[type];
  return validator && validator(record) ? (raw as PluginProcessRequest) : null;
}

function describeError(error: unknown): string {
  return error instanceof Error || types.isNativeError(error) ? error.message : String(error);
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

function validateProviderInstallation(
  id: string,
  installation: ProviderRegistration["installation"],
): void {
  if (installation === undefined) return;
  for (const url of [installation.installUrl, installation.updateUrl]) {
    if (url !== undefined && (typeof url !== "string" || !isHttpUrl(url)))
      throw new Error(`Plugin provider ${id} installation links must be http(s) URLs`);
  }
  if (installation.inspect !== undefined && typeof installation.inspect !== "function")
    throw new Error(`Invalid installation inspect callback for plugin provider ${id}`);
  if (
    installation.checkForUpdates !== undefined &&
    typeof installation.checkForUpdates !== "function"
  )
    throw new Error(`Invalid installation checkForUpdates callback for plugin provider ${id}`);
  if (installation.update !== undefined && typeof installation.update !== "function")
    throw new Error(`Invalid installation update callback for plugin provider ${id}`);
}

export interface PluginWorkerChannel {
  send(message: PluginProcessMessage, callback?: (error: Error | null) => void): void;
  onMessage(handler: (message: PluginProcessRequest) => void): () => void;
  disconnect(): void;
}

export function createPluginWorker(options: {
  channel: PluginWorkerChannel;
  contribute: PluginServerContribution;
  onErrorLog?: (message: string, error: unknown) => void;
}): { shutdown(): Promise<void> } {
  const { channel, contribute } = options;
  const logError = options.onErrorLog ?? ((message, error) => console.error(message, error));
  let settingsStore: PluginSettingsStore | null = null;
  function registerSettings<Schema extends ZodType>(definition: SettingsDefinition<Schema>) {
    if (!settingsStore) throw new Error("Plugin settings storage is unavailable");
    const handlers = settingsStore.register(definition);
    register(handlers.read.contract, handlers.read.handle);
    register(handlers.write.contract, (input) =>
      handlers.write.handle(handlers.write.contract.input.parse(input)),
    );
    register(handlers.reset.contract, (input) =>
      handlers.reset.handle(handlers.reset.contract.input.parse(input)),
    );
    return handlers.settings;
  }

  type RpcHandler = (input: unknown, context: PluginHandlerContext) => unknown | Promise<unknown>;

  interface RegisteredRpc {
    contract: PluginRpcContract;
    handler: RpcHandler;
  }

  const agentTools = new PluginAgentTools();
  const hooks = new PluginHookHandlers(() => {
    send({ type: "hooks.changed", hooks: hooks.catalog() });
  }, agentTools);
  const handlers = new Map<string, RegisteredRpc>();
  const subscriptions = new PluginSubscriptionHandlers({ send, sendAndWait });
  const providers = new Map<string, ProviderRegistration>();
  const usageSources = new Map<string, UsageSourceRegistration>();
  const tunnelProviders = new Map<string, TunnelProviderRegistration>();
  const tunnelStatusRequests = new Map<string, AbortController>();
  const activeTunnels = new Map<
    string,
    {
      providerId: string;
      controller: AbortController;
      abortedByHost: boolean;
      done: Promise<void>;
    }
  >();
  let worktreeManager: WorktreeManagerRegistration | null = null;
  const worktreeRequests = new Map<string, AbortController>();
  let readySent = false;
  const providerConnections = new Map<
    string,
    { connection: ProviderConnection; unsubscribe: () => void; closing?: Promise<void> }
  >();
  const pendingProviderConnections = new Map<
    string,
    { tombstoned: boolean; settled: Promise<void>; markSettled: () => void }
  >();
  const installationRequests = new Map<string, AbortController>();
  const notificationRequests = new Map<
    string,
    {
      resolve: (result: PluginNotificationSendResult) => void;
      reject: (error: Error) => void;
    }
  >();
  interface WorkerActivityRecord {
    id: string;
    agentId: string;
    state: PluginAgentActivityState;
    label: string;
    wakesAgent: boolean;
    countsAsRunning: boolean;
    onStop?: () => void | Promise<void>;
  }
  const activityEntries = new Map<string, WorkerActivityRecord>();
  let cleanup: (() => void | Promise<void>) | null = null;
  let daemonClient: DaemonClientCore | null = null;
  const search = createSessionSearch(channel);
  let paseo: PluginServerPaseoApi | null = null;
  let stopping = false;
  let resolveDaemonReady: (() => void) | null = null;
  let daemonReadyResolved = false;
  const daemonReady = new Promise<void>((resolve) => {
    resolveDaemonReady = resolve;
  });
  function markDaemonReady(): void {
    if (daemonReadyResolved) return;
    daemonReadyResolved = true;
    resolveDaemonReady?.();
    resolveDaemonReady = null;
  }
  function send(message: PluginProcessMessage): void {
    channel.send(message);
  }

  function sendAndWait(message: PluginProcessMessage): Promise<void> {
    return new Promise((resolve) => {
      channel.send(message, () => resolve());
    });
  }

  function jsonTransportValue<Value>(value: Value): Value {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("Provider value is not JSON-serializable");
    return JSON.parse(encoded) as Value;
  }

  function validateMethod(method: string): string {
    const normalized = method.trim();
    if (!/^[a-z][a-z0-9._-]*$/.test(normalized)) {
      throw new Error(`Invalid plugin RPC method: ${method}`);
    }
    if (handlers.has(normalized) || subscriptions.has(normalized)) {
      throw new Error(`Duplicate plugin RPC method: ${normalized}`);
    }
    return normalized;
  }

  function registerSubscription(
    contract: PluginSubscriptionContract,
    handler: PluginSubscriptionHandler,
  ): void {
    if (typeof handler !== "function") {
      throw new Error(`Plugin subscription ${contract.name} must provide a handler`);
    }
    const method = validateMethod(contract.name);
    subscriptions.register({ ...contract, name: method }, handler);
  }

  // One name serves either an RPC or a subscription; the contract says which.
  const handle = ((
    contract: PluginRpcContract | PluginSubscriptionContract,
    handler: (input: unknown, context: never) => unknown,
  ) => {
    if ("event" in contract) {
      // The subscription handlers parse the input once and pass the result here.
      registerSubscription(contract, handler as PluginSubscriptionHandler);
      return;
    }
    register(contract, (input, context) => handler(input, context as never));
  }) as PluginServerContext["handle"];

  function register(contract: PluginRpcContract, handler: RpcHandler): void {
    if (typeof handler !== "function") {
      throw new Error(`Plugin RPC ${contract.name} must provide a handler`);
    }
    const method = validateMethod(contract.name);
    handlers.set(method, { contract: { ...contract, name: method }, handler });
  }

  function registerProvider(provider: ProviderRegistration): void {
    const id = provider.id.trim();
    if (!/^[a-z][a-z0-9._-]*$/.test(id)) {
      throw new Error(`Invalid plugin provider ID: ${provider.id}`);
    }
    if (!provider.label.trim()) throw new Error(`Plugin provider ${id} requires a label`);
    if (typeof provider.connect !== "function") {
      throw new Error(`Plugin provider ${id} must implement connect()`);
    }
    if (
      provider.catalogRefresh !== undefined &&
      !loadProviderRuntime().ProviderCatalogRefreshModeSchema.safeParse(provider.catalogRefresh)
        .success
    ) {
      throw new Error(`Invalid catalogRefresh mode for plugin provider ${id}`);
    }
    if (
      provider.getCatalogCacheKey !== undefined &&
      typeof provider.getCatalogCacheKey !== "function"
    ) {
      throw new Error(`Invalid catalogue key callback for plugin provider ${id}`);
    }
    if (provider.status !== undefined && typeof provider.status !== "function")
      throw new Error(`Invalid status callback for plugin provider ${id}`);
    if (
      provider.docsUrl !== undefined &&
      (typeof provider.docsUrl !== "string" || !isHttpUrl(provider.docsUrl))
    )
      throw new Error(`Plugin provider ${id} docsUrl must be an http(s) URL`);
    validateProviderInstallation(id, provider.installation);
    if (
      provider.command !== undefined &&
      (provider.command.length === 0 ||
        provider.command.some((part) => typeof part !== "string" || !part.trim()))
    )
      throw new Error(`Invalid command for plugin provider ${id}`);
    if (providers.has(id)) throw new Error(`Duplicate plugin provider ID: ${id}`);
    providers.set(id, { ...provider, id });
  }

  function registerUsageSource(source: UsageSourceRegistration): void {
    const id = source.id.trim();
    if (
      !/^[a-z][a-z0-9._-]*$/.test(id) ||
      !source.label.trim() ||
      typeof source.fetch !== "function" ||
      typeof source.discover !== "function" ||
      !source.input ||
      typeof source.input.parseAsync !== "function" ||
      (source.refresh !== undefined &&
        source.refresh !== "automatic" &&
        source.refresh !== "manual") ||
      (source.providers !== undefined &&
        (!Array.isArray(source.providers) ||
          source.providers.some((provider) => typeof provider !== "string" || !provider.trim())))
    ) {
      throw new Error(`Invalid usage source: ${source.id}`);
    }
    if (usageSources.has(id)) throw new Error(`Duplicate usage source: ${id}`);
    usageSources.set(id, { ...source, id });
  }

  function worktreeManagerCapabilities() {
    if (!worktreeManager) return null;
    return {
      hasRemove: worktreeManager.remove !== undefined,
      hasRestore: worktreeManager.restore !== undefined,
    };
  }

  function registerWorktreeManager(manager: WorktreeManagerRegistration): () => void {
    if (!manager || typeof manager.create !== "function") {
      throw new Error("Plugin worktree manager must implement create()");
    }
    if (manager.remove !== undefined && typeof manager.remove !== "function") {
      throw new Error("Invalid remove callback for plugin worktree manager");
    }
    if (manager.restore !== undefined && typeof manager.restore !== "function") {
      throw new Error("Invalid restore callback for plugin worktree manager");
    }
    if (worktreeManager !== null) {
      throw new Error("Plugin already registered a worktree manager");
    }
    worktreeManager = manager;
    send({ type: "worktree_manager.changed", worktreeManager: worktreeManagerCapabilities() });
    return () => {
      if (worktreeManager !== manager) return;
      worktreeManager = null;
      send({ type: "worktree_manager.changed", worktreeManager: null });
    };
  }

  function tunnelProviderCatalog(): PluginTunnelProviderMetadata[] {
    return [...tunnelProviders.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((provider) => {
        const entry: PluginTunnelProviderMetadata = {
          id: provider.id,
          label: provider.label,
        };
        if (provider.description !== undefined) entry.description = provider.description;
        if (provider.docsUrl !== undefined) entry.docsUrl = provider.docsUrl;
        return entry;
      });
  }

  function registerTunnelProvider(provider: TunnelProviderRegistration): () => void {
    const id = typeof provider?.id === "string" ? provider.id.trim() : "";
    if (!/^[a-z][a-z0-9._-]*$/.test(id)) {
      throw new Error(`Invalid tunnel provider ID: ${provider?.id}`);
    }
    if (typeof provider.label !== "string" || !provider.label.trim()) {
      throw new Error(`Tunnel provider ${id} requires a label`);
    }
    if (typeof provider.status !== "function") {
      throw new Error(`Tunnel provider ${id} must implement status()`);
    }
    if (typeof provider.open !== "function") {
      throw new Error(`Tunnel provider ${id} must implement open()`);
    }
    if (
      provider.docsUrl !== undefined &&
      (typeof provider.docsUrl !== "string" || !isHttpUrl(provider.docsUrl))
    ) {
      throw new Error(`Tunnel provider ${id} docsUrl must be an http(s) URL`);
    }
    if (tunnelProviders.has(id)) {
      throw new Error(`Duplicate tunnel provider ID: ${id}`);
    }
    const registered: TunnelProviderRegistration = {
      ...provider,
      id,
      label: provider.label.trim(),
    };
    tunnelProviders.set(id, registered);
    if (readySent && !stopping) {
      send({ type: "tunnel_providers.changed", tunnelProviders: tunnelProviderCatalog() });
    }
    return () => {
      if (tunnelProviders.get(id) !== registered) return;
      tunnelProviders.delete(id);
      for (const active of activeTunnels.values()) {
        if (active.providerId === id) {
          active.abortedByHost = true;
          active.controller.abort(new Error(`Tunnel provider unregistered: ${id}`));
        }
      }
      if (readySent && !stopping) {
        send({ type: "tunnel_providers.changed", tunnelProviders: tunnelProviderCatalog() });
      }
    };
  }

  const notifications: PluginNotifications = {
    send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult> {
      if (stopping) {
        return Promise.reject(new Error("Plugin is stopping"));
      }
      let payload: unknown;
      try {
        payload = jsonTransportValue(input);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      const requestId = randomUUID();
      return new Promise<PluginNotificationSendResult>((resolve, reject) => {
        notificationRequests.set(requestId, { resolve, reject });
        send({
          type: "notification.send",
          requestId,
          input: payload,
        });
      });
    },
  };

  function toWireActivityEntry(record: WorkerActivityRecord): WirePluginActivityEntry {
    return {
      id: record.id,
      agentId: record.agentId,
      state: record.state,
      label: record.label,
      wakesAgent: record.wakesAgent,
      countsAsRunning: record.countsAsRunning,
      hasStopHandler: typeof record.onStop === "function",
    };
  }

  const activities: PluginAgentActivities = {
    upsert(input: PluginAgentActivityInput): PluginAgentActivityRegistration {
      if (typeof input !== "object" || input === null) {
        throw new Error("Plugin activity input must be an object");
      }
      const id = normalizeActivityId(input.id);
      const agentId = normalizeActivityAgentId(input.agentId);
      const state = validateActivityState(input.state);
      const label = normalizeActivityLabel(input.label);
      const onStop = validateActivityOnStop(input.onStop);
      if (stopping) {
        return {
          update() {},
          remove() {},
        };
      }
      const record: WorkerActivityRecord = {
        id,
        agentId,
        state,
        label,
        wakesAgent: Boolean(input.wakesAgent),
        countsAsRunning: input.countsAsRunning !== false,
        onStop,
      };
      const key = activityEntryKey(agentId, id);
      activityEntries.set(key, record);
      send({ type: "activity.upsert", entry: toWireActivityEntry(record) });
      return {
        update(patch) {
          if (stopping || activityEntries.get(key) !== record) return;
          if (typeof patch !== "object" || patch === null) {
            throw new Error("Plugin activity update patch must be an object");
          }
          const nextState =
            patch.state !== undefined ? validateActivityState(patch.state) : record.state;
          const nextLabel =
            patch.label !== undefined ? normalizeActivityLabel(patch.label) : record.label;
          const nextWakesAgent =
            patch.wakesAgent !== undefined ? Boolean(patch.wakesAgent) : record.wakesAgent;
          const nextCountsAsRunning =
            patch.countsAsRunning !== undefined
              ? patch.countsAsRunning !== false
              : record.countsAsRunning;
          const nextOnStop =
            "onStop" in patch ? validateActivityOnStop(patch.onStop) : record.onStop;
          record.state = nextState;
          record.label = nextLabel;
          record.wakesAgent = nextWakesAgent;
          record.countsAsRunning = nextCountsAsRunning;
          record.onStop = nextOnStop;
          send({ type: "activity.upsert", entry: toWireActivityEntry(record) });
        },
        remove() {
          if (stopping || activityEntries.get(key) !== record) return;
          activityEntries.delete(key);
          send({ type: "activity.remove", agentId, id });
        },
      };
    },
    remove(agentId: string, id: string): void {
      const normalizedAgentId = normalizeActivityAgentId(agentId);
      const normalizedId = normalizeActivityId(id);
      if (stopping) return;
      activityEntries.delete(activityEntryKey(normalizedAgentId, normalizedId));
      send({ type: "activity.remove", agentId: normalizedAgentId, id: normalizedId });
    },
    clearAgent(agentId: string): void {
      const normalizedAgentId = normalizeActivityAgentId(agentId);
      if (stopping) return;
      for (const [key, record] of activityEntries) {
        if (record.agentId === normalizedAgentId) {
          activityEntries.delete(key);
        }
      }
      send({ type: "activity.clear_agent", agentId: normalizedAgentId });
    },
  };

  function providerMetadata(provider: ProviderRegistration) {
    return {
      id: provider.id,
      label: provider.label,
      description: provider.description,
      iconPath: provider.icon,
      docsUrl: provider.docsUrl,
      requiresConfiguration: provider.requiresConfiguration,
      catalogRefresh: provider.catalogRefresh,
      hasCatalogCacheKey: provider.getCatalogCacheKey !== undefined,
      hasStatus: provider.status !== undefined,
      installation: provider.installation
        ? {
            installUrl: provider.installation.installUrl,
            updateUrl: provider.installation.updateUrl,
            hasInspect: provider.installation.inspect !== undefined,
            hasCheckForUpdates: provider.installation.checkForUpdates !== undefined,
            hasUpdate: provider.installation.update !== undefined,
          }
        : undefined,
      command: provider.command,
      launchWrap: provider.launchWrap,
    };
  }

  /** Handles installation requests; returns false for any other message. */
  function handleInstallationMessage(message: PluginProcessRequest): boolean {
    if (message.type === "provider.installation.cancel") {
      installationRequests
        .get(message.requestId)
        ?.abort(new Error("Installation request canceled"));
      return true;
    }
    if (
      message.type !== "provider.installation.inspect" &&
      message.type !== "provider.installation.check_updates" &&
      message.type !== "provider.installation.update"
    )
      return false;
    const controller = new AbortController();
    installationRequests.set(message.requestId, controller);
    const context = { launch: message.request.launch, signal: controller.signal };
    const installedVersion =
      message.type === "provider.installation.check_updates"
        ? message.request.installedVersion
        : undefined;
    void (async () => {
      const installation = providers.get(message.providerId)?.installation;
      if (message.type === "provider.installation.update") {
        if (!installation?.update)
          throw new Error(`Provider has no update capability: ${message.providerId}`);
        const providerRuntime = loadProviderRuntime();
        let settled = false;
        const report = (event: unknown) => {
          const parsed = providerRuntime.ProviderUpdateReportSchema.safeParse(event);
          if (settled || !parsed.success) return;
          send({
            type: "provider.installation.report",
            requestId: message.requestId,
            report: parsed.data,
          });
        };
        try {
          return providerRuntime.ProviderUpdateResultSchema.parse(
            await installation.update({ ...context, report }),
          );
        } finally {
          settled = true;
        }
      }
      if (message.type === "provider.installation.inspect") {
        if (!installation?.inspect)
          throw new Error(`Provider has no inspect capability: ${message.providerId}`);
        return loadProviderRuntime().ProviderInspectionSchema.parse(
          await installation.inspect(context),
        );
      }
      if (!installation?.checkForUpdates)
        throw new Error(`Provider has no checkForUpdates capability: ${message.providerId}`);
      return loadProviderRuntime().ProviderUpdateCheckSchema.parse(
        await installation.checkForUpdates({ ...context, installedVersion }),
      );
    })()
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      )
      .finally(() => installationRequests.delete(message.requestId));
    return true;
  }

  async function connectProvider(
    message: Extract<PluginProcessRequest, { type: "provider.connect" }>,
  ): Promise<void> {
    if (stopping) throw new Error("Plugin is stopping");
    const provider = providers.get(message.providerId);
    if (!provider) throw new Error(`Unknown plugin provider: ${message.providerId}`);
    if (
      providerConnections.has(message.connectionId) ||
      pendingProviderConnections.has(message.connectionId)
    ) {
      throw new Error(`Duplicate provider connection: ${message.connectionId}`);
    }
    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const pending = { tombstoned: false, settled, markSettled };
    pendingProviderConnections.set(message.connectionId, pending);
    let connection: ProviderConnection;
    try {
      connection = await provider.connect(message.request);
    } catch (error) {
      pendingProviderConnections.delete(message.connectionId);
      pending.markSettled();
      if (pending.tombstoned || stopping) return;
      throw error;
    }
    pendingProviderConnections.delete(message.connectionId);
    if (pending.tombstoned || stopping) {
      await connection.close().catch(() => undefined);
      pending.markSettled();
      return;
    }
    pending.markSettled();
    const providerRuntime = loadProviderRuntime();
    let unsubscribe = () => {};
    unsubscribe = connection.onEvent((event) => {
      try {
        // An event kind this daemon does not know is dropped; a malformed event closes the connection.
        const parsed = providerRuntime.parseProviderEvent(jsonTransportValue(event));
        if (!parsed) return;
        send({ type: "provider.event", connectionId: message.connectionId, event: parsed });
      } catch (error) {
        providerConnections.delete(message.connectionId);
        unsubscribe();
        void connection.close().catch(() => undefined);
        send({
          type: "provider.closed",
          connectionId: message.connectionId,
          error: describeError(error),
        });
      }
    });
    providerConnections.set(message.connectionId, { connection, unsubscribe });
    send({
      type: "provider.connected",
      connectionId: message.connectionId,
      version: connection.version,
      capabilities: connection.capabilities,
    });
  }

  async function sendProviderInput(
    message: Extract<PluginProcessRequest, { type: "provider.send" }>,
  ): Promise<void> {
    if (stopping) throw new Error("Plugin is stopping");
    const current = providerConnections.get(message.connectionId);
    if (!current) throw new Error(`Unknown provider connection: ${message.connectionId}`);
    if (current.closing) throw new Error("Provider connection is closing");
    await current.connection.send(message.input);
    send({
      type: "provider.accepted",
      connectionId: message.connectionId,
      acceptanceId: message.acceptanceId,
    });
  }

  // The connection stays registered until its close has reported, so shutdown
  // waits for a close already in flight instead of disconnecting underneath it.
  async function closeProviderConnection(connectionId: string): Promise<void> {
    const current = providerConnections.get(connectionId);
    if (!current) return;
    if (current.closing) return current.closing;
    const closing = (async () => {
      current.unsubscribe();
      try {
        await current.connection.close();
        send({ type: "provider.closed", connectionId });
      } catch (error) {
        send({ type: "provider.closed", connectionId, error: describeError(error) });
      } finally {
        providerConnections.delete(connectionId);
      }
    })();
    current.closing = closing;
    return closing;
  }

  const transportFactory = createPluginDaemonTransportFactory({
    send,
    onMessage(handler) {
      return channel.onMessage(handler);
    },
  });

  async function initialize(message: Extract<PluginProcessRequest, { type: "initialize" }>) {
    daemonClient = new DaemonClientCore({
      url: `ipc://plugin/${encodeURIComponent(message.pluginId)}`,
      clientId: createPluginClientId(message.pluginId),
      clientType: "cli",
      appVersion: message.appVersion,
      // The runtime re-attaches a session when the daemon drops this socket.
      reconnect: { enabled: true },
      transportFactory,
      // The channel is a pipe to the daemon (or an in-process queue for built-in plugins); its
      // loss is reported directly, so a 10 s ping would only wake both sides.
      livenessHeartbeat: false,
    });
    paseo = { ...createPaseoApi(daemonClient), sessions: search.sessions };
    await daemonClient.connect();
    settingsStore = message.settingsDirectory
      ? new PluginSettingsStore(message.settingsDirectory, (settingsId) =>
          send({ type: "settings.changed", settingsId }),
        )
      : null;
    if (message.daemonReady !== false) markDaemonReady();
    const contributedCleanup = contribute({
      paseo,
      daemonReady,
      handle,
      registerProvider,
      registerUsageSource,
      registerWorktreeManager,
      registerTunnelProvider,
      registerSettings,
      notifications,
      activities,
      addHook: hooks.addHook,
      on: hooks.on,
      before: hooks.before,
    });
    if (typeof contributedCleanup !== "function") {
      throw new Error("Plugin contribution must return a cleanup function");
    }
    cleanup = contributedCleanup;
    const usageSourceMetadata = await Promise.all(
      [...usageSources.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(async (source) => ({
          id: source.id,
          label: source.label,
          provider: source.provider,
          providers: source.providers ? [...source.providers] : undefined,
          refresh: source.refresh,
          icon: source.icon
            ? await readPluginProviderIcon(message.pluginDirectory, source.icon)
            : undefined,
        })),
    );
    send({
      type: "ready",
      methods: [...handlers.keys()].sort(),
      subscriptions: subscriptions.catalog(),
      hooks: hooks.catalog(),
      worktreeManager: worktreeManagerCapabilities(),
      tunnelProviders: tunnelProviderCatalog(),
      providers: [...providers.values()]
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(providerMetadata),
      usageSources: usageSourceMetadata,
    });
    readySent = true;
  }

  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    const releaseApi = paseo
      ?.dispose()
      .catch((error) => logError("Plugin API cleanup failed", error));
    search.close();
    hooks.close();
    agentTools.close();
    subscriptions.releaseAll();
    const pendingConnectClosures: Promise<void>[] = [];
    for (const pending of pendingProviderConnections.values()) {
      pending.tombstoned = true;
      pendingConnectClosures.push(pending.settled);
    }
    for (const request of installationRequests.values())
      request.abort(new Error("Plugin is stopping"));
    for (const request of worktreeRequests.values()) request.abort(new Error("Plugin is stopping"));
    for (const request of tunnelStatusRequests.values())
      request.abort(new Error("Plugin is stopping"));
    const closingTunnels: Promise<void>[] = [];
    for (const active of activeTunnels.values()) {
      active.abortedByHost = true;
      active.controller.abort(new Error("Plugin is stopping"));
      closingTunnels.push(active.done);
    }
    await Promise.allSettled(closingTunnels);
    tunnelProviders.clear();
    for (const pending of notificationRequests.values())
      pending.reject(new Error("Plugin is stopping"));
    notificationRequests.clear();
    activityEntries.clear();
    worktreeManager = null;
    const currentCleanup = cleanup;
    cleanup = null;
    try {
      await currentCleanup?.();
    } catch (error) {
      logError("Plugin cleanup failed", error);
    }
    await Promise.all([...providerConnections.keys()].map(closeProviderConnection));
    await Promise.allSettled(pendingConnectClosures);
    await releaseApi;
    await daemonClient?.close().catch(() => undefined);
    await sendAndWait({ type: "paseo_close" });
    daemonClient = null;
    paseo = null;
    channel.disconnect();
  }

  function handleUsageRequest(
    message: Extract<PluginProcessRequest, { type: "usage.fetch" | "usage.discover" }>,
  ): void {
    void (async () => {
      const source = usageSources.get(message.sourceId);
      if (!source) throw new Error(`Unknown usage source: ${message.sourceId}`);
      if (message.type === "usage.discover")
        return jsonTransportValue(await source.discover(message.scope));
      const input = await source.input.parseAsync(message.input);
      return jsonTransportValue(await source.fetch(input));
    })().then(
      (output) => send({ type: "result", requestId: message.requestId, output }),
      (error) => send({ type: "error", requestId: message.requestId, error: describeError(error) }),
    );
  }

  function rejectWhileStopping(message: PluginProcessRequest): void {
    if (
      message.type === "provider.status" ||
      message.type === "provider.installation.inspect" ||
      message.type === "provider.installation.check_updates" ||
      message.type === "provider.installation.update" ||
      message.type === "provider.catalog_key" ||
      message.type === "usage.fetch" ||
      message.type === "usage.discover" ||
      message.type === "worktree.create" ||
      message.type === "worktree.remove" ||
      message.type === "worktree.restore" ||
      message.type === "tunnel.status" ||
      message.type === "subscribe"
    ) {
      send({ type: "error", requestId: message.requestId, error: "Plugin is stopping" });
    } else if (message.type === "tunnel.open") {
      send({
        type: "tunnel.closed",
        exposureId: message.exposureId,
        error: "Plugin is stopping",
      });
    } else if (message.type === "tunnel.close") {
      if (!activeTunnels.has(message.exposureId)) {
        send({ type: "tunnel.closed", exposureId: message.exposureId });
      }
    } else if (message.type === "provider.connect") {
      send({
        type: "provider.connect_failed",
        connectionId: message.connectionId,
        error: "Plugin is stopping",
      });
    } else if (message.type === "provider.send") {
      send({
        type: "provider.rejected",
        connectionId: message.connectionId,
        acceptanceId: message.acceptanceId,
        error: "Plugin is stopping",
      });
    } else if (message.type === "provider.close") {
      send({ type: "provider.closed", connectionId: message.connectionId });
    } else if (message.type === "activity.stop") {
      send({
        type: "activity.stop.error",
        requestId: message.requestId,
        error: "Plugin is stopping",
      });
    }
  }

  function handleToolMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "tool.call" | "tool.cancel" | "tools.detach" }
  > {
    if (message.type === "tools.detach") {
      agentTools.detach(message.agentId);
      return true;
    }
    if (message.type === "tool.cancel") {
      agentTools.cancel(message.requestId);
      return true;
    }
    if (message.type === "tool.call") {
      if (!paseo) {
        send({ type: "error", requestId: message.requestId, error: "Plugin API unavailable" });
        return true;
      }
      void agentTools
        .call(message.requestId, message.agent, message.name, message.input, paseo)
        .then((output) =>
          send({
            type: "result",
            requestId: message.requestId,
            output: jsonTransportValue(output),
          }),
        )
        .catch((error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
        );
      return true;
    }
    return false;
  }

  function handleSubscriptionMessage(
    message: Extract<PluginProcessRequest, { type: "subscribe" | "unsubscribe" }>,
  ): void {
    if (message.type === "unsubscribe") subscriptions.release(message.subscriptionId);
    else if (paseo) subscriptions.start(message, paseo);
    else send({ type: "error", requestId: message.requestId, error: "Plugin API unavailable" });
  }

  /** Handles a provider's status, catalogue key and installation requests; false for others. */
  function handleProviderQueryMessage(message: PluginProcessRequest): message is Extract<
    PluginProcessRequest,
    {
      type:
        | "provider.status"
        | "provider.catalog_key"
        | "provider.installation.inspect"
        | "provider.installation.check_updates"
        | "provider.installation.update"
        | "provider.installation.cancel";
    }
  > {
    if (message.type === "provider.status") {
      void (async () => {
        const provider = providers.get(message.providerId);
        if (!provider || !provider.status)
          throw new Error(`Provider has no status capability: ${message.providerId}`);
        const output = loadProviderRuntime().ProviderStatusSchema.parse(
          await provider.status(message.request),
        );
        send({ type: "result", requestId: message.requestId, output });
      })().catch((error) =>
        send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
      return true;
    }
    if (message.type === "provider.catalog_key") {
      void (async () => {
        const provider = providers.get(message.providerId);
        if (!provider) throw new Error(`Unknown provider: ${message.providerId}`);
        const output = await provider.getCatalogCacheKey?.(message.options);
        if (output !== undefined && typeof output !== "string")
          throw new Error("Invalid catalogue key");
        send({ type: "result", requestId: message.requestId, output });
      })().catch((error) =>
        send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
      return true;
    }
    return handleInstallationMessage(message);
  }

  function handleActivityStopMessage(
    message: Extract<PluginProcessRequest, { type: "activity.stop" }>,
  ): void {
    if (message.id !== undefined) {
      const record = activityEntries.get(activityEntryKey(message.agentId, message.id));
      if (!record?.onStop) {
        send({
          type: "activity.stop.error",
          requestId: message.requestId,
          error: `No stop handler registered for activity ${message.agentId}/${message.id}`,
        });
        return;
      }
      const onStop = record.onStop;
      void Promise.resolve()
        .then(() => onStop())
        .then(
          () => send({ type: "activity.stop.result", requestId: message.requestId }),
          (error) =>
            send({
              type: "activity.stop.error",
              requestId: message.requestId,
              error: describeError(error),
            }),
        );
      return;
    }

    const targets = [...activityEntries.values()].filter(
      (record) => record.agentId === message.agentId && typeof record.onStop === "function",
    );
    if (targets.length === 0) {
      send({ type: "activity.stop.result", requestId: message.requestId });
      return;
    }
    void Promise.allSettled(
      targets.map((record) => Promise.resolve().then(() => record.onStop!())),
    ).then((results) => {
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => describeError(result.reason));
      if (errors.length > 0) {
        send({
          type: "activity.stop.error",
          requestId: message.requestId,
          error: errors.join("; "),
        });
      } else {
        send({ type: "activity.stop.result", requestId: message.requestId });
      }
    });
  }

  function handleNotificationMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "notification.result" | "notification.error" }
  > {
    if (message.type !== "notification.result" && message.type !== "notification.error") {
      return false;
    }
    const pending = notificationRequests.get(message.requestId);
    if (!pending) return true;
    notificationRequests.delete(message.requestId);
    if (message.type === "notification.result") pending.resolve(message.result);
    else pending.reject(new Error(message.error));
    return true;
  }

  function handleProviderConnectOrSend(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "provider.connect" | "provider.send" | "provider.close" }
  > {
    if (message.type === "provider.connect") {
      void connectProvider(message).catch((error) => {
        if (stopping) return;
        send({
          type: "provider.connect_failed",
          connectionId: message.connectionId,
          error: describeError(error),
        });
      });
      return true;
    }
    if (message.type === "provider.send") {
      void sendProviderInput(message).catch((error) => {
        if (stopping) return;
        send({
          type: "provider.rejected",
          connectionId: message.connectionId,
          acceptanceId: message.acceptanceId,
          error: describeError(error),
        });
      });
      return true;
    }
    if (message.type === "provider.close") {
      void closeProviderConnection(message.connectionId);
      return true;
    }
    return false;
  }

  async function handleSlowMessage(rawMessage: unknown): Promise<void> {
    const { PluginProcessRequestSchema } = await loadPluginProcessProtocol();
    const parsed = PluginProcessRequestSchema.safeParse(rawMessage);
    if (!parsed.success) {
      const value = rawMessage as { connectionId?: unknown; acceptanceId?: unknown } | null;
      if (
        value &&
        typeof value.connectionId === "string" &&
        typeof value.acceptanceId === "string"
      ) {
        send({
          type: "provider.rejected",
          connectionId: value.connectionId,
          acceptanceId: value.acceptanceId,
          error: `Invalid provider input: ${parsed.error.message}`,
        });
        void closeProviderConnection(value.connectionId);
        return;
      }
      send({ type: "fatal", error: `Invalid plugin process request: ${parsed.error.message}` });
      void shutdown();
      return;
    }
    dispatchMessage(parsed.data);
  }

  function handleMessage(rawMessage: unknown): void {
    const fast = tryParseFastWorkerRequest(rawMessage);
    if (fast !== null) {
      dispatchMessage(fast);
      return;
    }
    void handleSlowMessage(rawMessage);
  }

  function dispatchMessage(message: PluginProcessRequest): void {
    if (message.type === "initialize") {
      void initialize(message).catch(async (error) => {
        send({ type: "fatal", error: describeError(error) });
        await paseo?.dispose().catch((failure) => logError("Plugin API cleanup failed", failure));
        await daemonClient?.close().catch(() => undefined);
      });
      return;
    }
    if (message.type === "daemon_ready") {
      if (!stopping) markDaemonReady();
      return;
    }
    if (message.type === "shutdown") {
      void shutdown();
      return;
    }
    if (message.type === "sessions.result" || message.type === "sessions.error") {
      search.receive(message);
      return;
    }
    if (handleNotificationMessage(message)) return;
    if (stopping) {
      rejectWhileStopping(message);
      return;
    }
    if (handleToolMessage(message)) return;
    if (handleProviderQueryMessage(message)) return;
    if (message.type === "usage.fetch" || message.type === "usage.discover") {
      handleUsageRequest(message);
      return;
    }
    if (handleProviderConnectOrSend(message)) return;
    if (message.type === "paseo_frame" || message.type === "paseo_close") return;
    if (isHookMessage(message)) {
      handleHookMessage(message);
      return;
    }
    if (isWorktreeMessage(message)) {
      handleWorktreeMessage(message);
      return;
    }
    if (isTunnelMessage(message)) {
      handleTunnelMessage(message);
      return;
    }
    if (message.type === "activity.stop") {
      handleActivityStopMessage(message);
      return;
    }
    if (message.type === "invoke") invoke(message);
    else handleSubscriptionMessage(message);
  }

  function invoke(message: Extract<PluginProcessRequest, { type: "invoke" }>): void {
    const registered = handlers.get(message.method);
    if (!registered) {
      send({
        type: "error",
        requestId: message.requestId,
        error: `Unknown RPC method: ${message.method}`,
      });
      return;
    }
    void registered.contract.input
      .parseAsync(message.input)
      .then((input) => {
        if (!paseo) throw new Error("Plugin Paseo API is unavailable");
        return registered.handler(input, { paseo });
      })
      .then((output: unknown) => {
        assertPluginWireValue(output, "output");
        return output;
      })
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      );
  }
  channel.onMessage(handleMessage);

  function handleHookMessage(
    message: Extract<PluginProcessRequest, { type: "hook" | "hook.cancel" }>,
  ): void {
    if (message.type === "hook.cancel") {
      hooks.cancel(message.requestId);
      return;
    }
    if (message.type === "hook") {
      if (!paseo) {
        send({
          type: "error",
          requestId: message.requestId,
          error: "Plugin Paseo API is unavailable",
        });
        return;
      }
      void hooks.invoke(message.requestId, message.name, message.input, paseo).then(
        (output) => {
          return send({ type: "result", requestId: message.requestId, output });
        },
        (error) => {
          return send({ type: "error", requestId: message.requestId, error: describeError(error) });
        },
      );
      return;
    }
  }

  function isHookMessage(
    message: PluginProcessRequest,
  ): message is Extract<PluginProcessRequest, { type: "hook" | "hook.cancel" }> {
    return message.type === "hook" || message.type === "hook.cancel";
  }

  function isWorktreeMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "worktree.create" | "worktree.remove" | "worktree.restore" | "worktree.cancel" }
  > {
    return (
      message.type === "worktree.create" ||
      message.type === "worktree.remove" ||
      message.type === "worktree.restore" ||
      message.type === "worktree.cancel"
    );
  }

  function handleWorktreeMessage(
    message: Extract<
      PluginProcessRequest,
      { type: "worktree.create" | "worktree.remove" | "worktree.restore" | "worktree.cancel" }
    >,
  ): void {
    if (message.type === "worktree.cancel") {
      worktreeRequests.get(message.requestId)?.abort(new Error("Worktree request canceled"));
      return;
    }
    if (!paseo) {
      send({
        type: "error",
        requestId: message.requestId,
        error: "Plugin Paseo API is unavailable",
      });
      return;
    }
    const manager = worktreeManager;
    if (!manager) {
      send({
        type: "error",
        requestId: message.requestId,
        error: "Plugin has no registered worktree manager",
      });
      return;
    }
    const controller = new AbortController();
    worktreeRequests.set(message.requestId, controller);
    const context = { paseo, signal: controller.signal };
    void (async () => {
      if (message.type === "worktree.create") {
        return (
          (await manager.create(
            structuredClone(message.request) as PluginWorktreeCreateInput,
            context,
          )) ?? null
        );
      }
      if (message.type === "worktree.remove") {
        if (!manager.remove) {
          throw new Error("Plugin worktree manager does not implement remove");
        }
        return (
          (await manager.remove(
            structuredClone(message.request) as PluginWorktreeRemoveRequest,
            context,
          )) ?? null
        );
      }
      if (!manager.restore) {
        throw new Error("Plugin worktree manager does not implement restore");
      }
      return (
        (await manager.restore(
          structuredClone(message.request) as PluginWorktreeRestoreRequest,
          context,
        )) ?? null
      );
    })()
      .then(
        (output) => send({ type: "result", requestId: message.requestId, output }),
        (error) =>
          send({ type: "error", requestId: message.requestId, error: describeError(error) }),
      )
      .finally(() => worktreeRequests.delete(message.requestId));
  }

  function isTunnelMessage(
    message: PluginProcessRequest,
  ): message is Extract<
    PluginProcessRequest,
    { type: "tunnel.status" | "tunnel.status.cancel" | "tunnel.open" | "tunnel.close" }
  > {
    return (
      message.type === "tunnel.status" ||
      message.type === "tunnel.status.cancel" ||
      message.type === "tunnel.open" ||
      message.type === "tunnel.close"
    );
  }

  function handleTunnelMessage(
    message: Extract<
      PluginProcessRequest,
      { type: "tunnel.status" | "tunnel.status.cancel" | "tunnel.open" | "tunnel.close" }
    >,
  ): void {
    if (message.type === "tunnel.status.cancel") {
      tunnelStatusRequests.get(message.requestId)?.abort(new Error("Tunnel status canceled"));
      return;
    }
    if (message.type === "tunnel.close") {
      const active = activeTunnels.get(message.exposureId);
      if (!active) {
        send({ type: "tunnel.closed", exposureId: message.exposureId });
        return;
      }
      active.abortedByHost = true;
      active.controller.abort(new Error("Tunnel closed"));
      return;
    }
    if (!paseo) {
      if (message.type === "tunnel.status") {
        send({
          type: "error",
          requestId: message.requestId,
          error: "Plugin Paseo API is unavailable",
        });
      } else {
        send({
          type: "tunnel.closed",
          exposureId: message.exposureId,
          error: "Plugin Paseo API is unavailable",
        });
      }
      return;
    }
    const provider = tunnelProviders.get(message.providerId);
    if (!provider) {
      if (message.type === "tunnel.status") {
        send({
          type: "error",
          requestId: message.requestId,
          error: `Unknown tunnel provider: ${message.providerId}`,
        });
      } else {
        send({
          type: "tunnel.closed",
          exposureId: message.exposureId,
          error: `Unknown tunnel provider: ${message.providerId}`,
        });
      }
      return;
    }
    if (message.type === "tunnel.status") {
      const controller = new AbortController();
      tunnelStatusRequests.set(message.requestId, controller);
      void Promise.resolve()
        .then(async () => {
          const { TunnelProviderStatusSchema } = await loadPluginProcessProtocol();
          const raw = await provider.status({ paseo: paseo!, signal: controller.signal });
          const parsed = TunnelProviderStatusSchema.parse(jsonTransportValue(raw));
          if (
            parsed.status === "unavailable" &&
            parsed.installUrl !== undefined &&
            !isHttpUrl(parsed.installUrl)
          ) {
            throw new Error(`Tunnel provider ${provider.id} installUrl must be an http(s) URL`);
          }
          send({ type: "result", requestId: message.requestId, output: parsed });
          return undefined;
        })
        .catch((error) => {
          send({ type: "error", requestId: message.requestId, error: describeError(error) });
          return undefined;
        })
        .finally(() => {
          tunnelStatusRequests.delete(message.requestId);
        });
      return;
    }
    if (activeTunnels.has(message.exposureId)) {
      send({
        type: "tunnel.closed",
        exposureId: message.exposureId,
        error: `Duplicate tunnel exposure: ${message.exposureId}`,
      });
      return;
    }
    const controller = new AbortController();
    let settled = false;
    let reportFailure: string | undefined;
    const entry = {
      providerId: provider.id,
      controller,
      abortedByHost: false,
      done: Promise.resolve(),
    };
    let tunnelEventValidator: ((value: unknown) => unknown) | null = null;
    const protocolReady = loadPluginProcessProtocol().then(({ TunnelEventSchema }) => {
      tunnelEventValidator = (value) => TunnelEventSchema.parse(value);
      return undefined;
    });
    const report = (rawEvent: unknown) => {
      if (settled) return;
      try {
        const event = (
          tunnelEventValidator ? tunnelEventValidator(jsonTransportValue(rawEvent)) : rawEvent
        ) as Extract<PluginProcessMessage, { type: "tunnel.event" }>["event"];
        if (event.type === "ready" && !isHttpUrl(event.url)) {
          throw new Error(`Tunnel provider ${provider.id} reported invalid URL: ${event.url}`);
        }
        send({ type: "tunnel.event", exposureId: message.exposureId, event });
      } catch (error) {
        reportFailure = describeError(error);
        controller.abort(error);
      }
    };
    const done = protocolReady
      .then(() =>
        provider.open(structuredClone(message.target), {
          paseo: paseo!,
          signal: controller.signal,
          report,
        }),
      )
      .then(
        () => {
          settled = true;
          activeTunnels.delete(message.exposureId);
          send({
            type: "tunnel.closed",
            exposureId: message.exposureId,
            ...(reportFailure ? { error: reportFailure } : {}),
          });
          return undefined;
        },
        (error) => {
          settled = true;
          activeTunnels.delete(message.exposureId);
          const failure = reportFailure ?? (entry.abortedByHost ? undefined : describeError(error));
          send({
            type: "tunnel.closed",
            exposureId: message.exposureId,
            ...(failure ? { error: failure } : {}),
          });
          return undefined;
        },
      );
    entry.done = done;
    activeTunnels.set(message.exposureId, entry);
  }
  return { shutdown };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let worker: ReturnType<typeof createPluginWorker> | null = null;
  let closedByShutdown = false;
  const handlers = new Set<(message: PluginProcessRequest) => void>();
  const channel: PluginWorkerChannel = {
    send(message, callback) {
      if (callback) process.send?.(message, callback);
      else process.send?.(message);
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    disconnect() {
      closedByShutdown = true;
      process.disconnect();
    },
  };
  // The daemon worker owns this process through the IPC channel. When the channel closes without
  // this process closing it (the worker crashed or was killed), nothing can reach the plugin any
  // more, so exit instead of running on as an orphan. A normal shutdown closes the channel itself
  // and lets work still in flight finish.
  process.once("disconnect", () => {
    if (!closedByShutdown) process.exit(0);
  });
  process.on("message", (raw) => {
    const parsed = tryParseFastWorkerRequest(raw);
    if (!worker && parsed !== null && parsed.type === "initialize") {
      try {
        const hasProxy =
          Boolean(process.env.http_proxy?.trim()) ||
          Boolean(process.env.HTTP_PROXY?.trim()) ||
          Boolean(process.env.https_proxy?.trim()) ||
          Boolean(process.env.HTTPS_PROXY?.trim());
        if (hasProxy) {
          const networkUrl = new URL("../network/index.js", import.meta.url).href;
          void (import(networkUrl) as Promise<{ initializeEnvironmentProxy?: () => void }>)
            .then((network) => network.initializeEnvironmentProxy?.())
            .catch(() => undefined);
        }
        worker = createPluginWorker({ channel, contribute: evaluateBundle(parsed.bundle) });
      } catch (error) {
        channel.send({ type: "fatal", error: describeError(error) });
        return;
      }
    }
    if (worker) for (const handler of handlers) handler(raw as PluginProcessRequest);
  });
}
