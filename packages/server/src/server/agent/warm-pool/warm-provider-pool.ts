import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";

export const DEFAULT_WARM_POOL_PROVIDERS = ["cursor", "codex"] as const;
export const DEFAULT_WARM_POOL_BASE_BACKOFF_MS = 2_000;
export const DEFAULT_WARM_POOL_MAX_BACKOFF_MS = 300_000;

export const PASEO_SESSION_IDENTITY_ENV_KEYS: ReadonlySet<string> = new Set([
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_WORKSPACE_ID",
]);

export type WarmSlotState = "idle" | "warming" | "ready" | "handed_off" | "disposed";

export interface WarmPoolConfig {
  enabled: boolean;
  providers: readonly string[];
}

export interface WarmShellFingerprintInput {
  provider: string;
  command: string;
  args: readonly string[];
  binaryFingerprint?: string;
  providerVersion?: string;
  env: Readonly<Record<string, string | undefined>>;
  extra?: Readonly<Record<string, unknown>>;
}

export interface WarmShellClaimRequest {
  provider: string;
  fingerprint: string;
  wrap?: readonly [string, ...string[]];
  hasCustomLaunchEnv?: boolean;
}

export interface WarmShellHandle<TPayload = unknown> {
  readonly payload: TPayload;
  readonly fingerprint: string;
  isHealthy(): boolean;
  onUnexpectedExit(listener: (reason: string) => void): () => void;
  dispose(): Promise<void>;
}

export interface WarmProviderAdapter<TPayload = unknown> {
  readonly provider: string;
  spawnWarmShell(signal: AbortSignal): Promise<WarmShellHandle<TPayload> | null>;
}

export interface WarmProviderSlotStats {
  provider: string;
  state: WarmSlotState;
  fingerprint: string | null;
  consecutiveFailures: number;
  nextRetryAt: number | null;
  hits: number;
  misses: number;
  bypasses: number;
  crashes: number;
  evictions: number;
}

export interface WarmPoolStats {
  enabled: boolean;
  configuredProviders: readonly string[];
  slots: Record<string, WarmProviderSlotStats>;
}

export interface WarmClaimDecisionInput {
  enabled: boolean;
  isConfigured: boolean;
  slotState: WarmSlotState;
  slotFingerprint: string | null;
  slotHealthy: boolean;
  request: WarmShellClaimRequest;
}

export type WarmClaimDecision =
  | { action: "hit" }
  | { action: "bypass"; reason: "launch_wrap" | "custom_launch_env" }
  | {
      action: "miss";
      reason:
        | "provider_not_configured"
        | "warming_in_progress"
        | "slot_empty"
        | "unhealthy_shell"
        | "fingerprint_mismatch";
    };

export interface WarmProviderPoolOptions {
  enabled?: boolean;
  providers?: readonly string[];
  logger: Pick<Logger, "debug" | "info" | "warn">;
  now?: () => number;
  scheduleTimeout?: (callback: () => void, delayMs: number) => () => void;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface WarmProviderPool<TPayload = unknown> {
  registerProvider(adapter: WarmProviderAdapter<TPayload>): () => void;
  claim(request: WarmShellClaimRequest): TPayload | null;
  warmProvider(provider: string): void;
  warmConfiguredProviders(): void;
  invalidate(provider?: string): Promise<void>;
  configure(config: Partial<WarmPoolConfig>): Promise<void>;
  getStats(): WarmPoolStats;
  shutdown(): Promise<void>;
}

interface InternalSlot<TPayload> {
  provider: string;
  state: WarmSlotState;
  generation: number;
  handle: WarmShellHandle<TPayload> | null;
  detachExitListener: (() => void) | null;
  abortController: AbortController | null;
  inFlightWarmup: Promise<void> | null;
  pendingDisposals: Set<Promise<void>>;
  cancelRetryTimer: (() => void) | null;
  consecutiveFailures: number;
  nextRetryAt: number | null;
  hits: number;
  misses: number;
  bypasses: number;
  crashes: number;
  evictions: number;
}

export function normalizeWarmPoolProviders(providers: readonly string[] | undefined): string[] {
  if (providers === undefined) {
    return [...DEFAULT_WARM_POOL_PROVIDERS];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of providers) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function hasCustomLaunchEnv(
  launchEnv: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  if (!launchEnv) {
    return false;
  }
  for (const [key, value] of Object.entries(launchEnv)) {
    if (value !== undefined && !PASEO_SESSION_IDENTITY_ENV_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

export async function resolveBinaryFingerprint(
  resolvedPath: string | null | undefined,
): Promise<string | undefined> {
  if (!resolvedPath) {
    return undefined;
  }
  try {
    const info = await stat(path.resolve(resolvedPath));
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return undefined;
  }
}

function compareKeys(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => compareKeys(a, b));
  const sorted: Record<string, unknown> = {};
  for (const [key, entryValue] of entries) {
    sorted[key] = canonicalizeValue(entryValue);
  }
  return sorted;
}

export function computeWarmShellFingerprint(input: WarmShellFingerprintInput): string {
  const sortedEnv: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(input.env)) {
    if (value === undefined || PASEO_SESSION_IDENTITY_ENV_KEYS.has(key)) {
      continue;
    }
    sortedEnv.push([key, value]);
  }
  sortedEnv.sort(([a], [b]) => compareKeys(a, b));

  const payload = {
    provider: input.provider,
    command: input.command,
    args: [...input.args],
    binaryFingerprint: input.binaryFingerprint ?? null,
    providerVersion: input.providerVersion ?? null,
    env: sortedEnv,
    extra: input.extra ? canonicalizeValue(input.extra) : null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function computeWarmPoolBackoffMs(
  consecutiveFailures: number,
  baseBackoffMs = DEFAULT_WARM_POOL_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_WARM_POOL_MAX_BACKOFF_MS,
): number {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 20));
  return Math.min(maxBackoffMs, baseBackoffMs * 2 ** exponent);
}

export function evaluateWarmClaimDecision(input: WarmClaimDecisionInput): WarmClaimDecision {
  if (input.request.wrap && input.request.wrap.length > 0) {
    return { action: "bypass", reason: "launch_wrap" };
  }
  if (input.request.hasCustomLaunchEnv === true) {
    return { action: "bypass", reason: "custom_launch_env" };
  }
  if (!input.enabled || !input.isConfigured) {
    return { action: "miss", reason: "provider_not_configured" };
  }
  if (input.slotState === "warming") {
    return { action: "miss", reason: "warming_in_progress" };
  }
  if (input.slotState !== "ready" || input.slotFingerprint === null) {
    return { action: "miss", reason: "slot_empty" };
  }
  if (!input.slotHealthy) {
    return { action: "miss", reason: "unhealthy_shell" };
  }
  if (input.slotFingerprint !== input.request.fingerprint) {
    return { action: "miss", reason: "fingerprint_mismatch" };
  }
  return { action: "hit" };
}

function defaultScheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function createEmptySlot<TPayload>(provider: string): InternalSlot<TPayload> {
  return {
    provider,
    state: "idle",
    generation: 0,
    handle: null,
    detachExitListener: null,
    abortController: null,
    inFlightWarmup: null,
    pendingDisposals: new Set<Promise<void>>(),
    cancelRetryTimer: null,
    consecutiveFailures: 0,
    nextRetryAt: null,
    hits: 0,
    misses: 0,
    bypasses: 0,
    crashes: 0,
    evictions: 0,
  };
}

export function createWarmProviderPool<TPayload = unknown>(
  options: WarmProviderPoolOptions,
): WarmProviderPool<TPayload> {
  const now = options.now ?? Date.now;
  const scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_WARM_POOL_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_WARM_POOL_MAX_BACKOFF_MS;
  const logger = options.logger;

  let enabled = options.enabled ?? true;
  let configuredProviders = new Set<string>(normalizeWarmPoolProviders(options.providers));
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  const adapters = new Map<string, WarmProviderAdapter<TPayload>>();
  const slots = new Map<string, InternalSlot<TPayload>>();

  function getOrCreateSlot(provider: string): InternalSlot<TPayload> {
    let slot = slots.get(provider);
    if (!slot) {
      slot = createEmptySlot<TPayload>(provider);
      slots.set(provider, slot);
    }
    return slot;
  }

  function isProviderActive(provider: string): boolean {
    return !shuttingDown && enabled && configuredProviders.has(provider) && adapters.has(provider);
  }

  function clearRetryTimer(slot: InternalSlot<TPayload>): void {
    if (slot.cancelRetryTimer) {
      slot.cancelRetryTimer();
      slot.cancelRetryTimer = null;
    }
    slot.nextRetryAt = null;
  }

  function detachHandleExit(slot: InternalSlot<TPayload>): void {
    if (slot.detachExitListener) {
      slot.detachExitListener();
      slot.detachExitListener = null;
    }
  }

  function trackDisposal(
    slot: InternalSlot<TPayload>,
    handle: WarmShellHandle<TPayload>,
  ): Promise<void> {
    const disposal = Promise.resolve()
      .then(() => handle.dispose())
      .catch((error) => {
        logger.warn({ provider: slot.provider, err: error }, "Warm shell disposal failed");
      })
      .finally(() => {
        slot.pendingDisposals.delete(disposal);
      });
    slot.pendingDisposals.add(disposal);
    return disposal;
  }

  function scheduleRetry(slot: InternalSlot<TPayload>): void {
    clearRetryTimer(slot);
    if (!isProviderActive(slot.provider)) {
      return;
    }
    const delayMs = computeWarmPoolBackoffMs(slot.consecutiveFailures, baseBackoffMs, maxBackoffMs);
    slot.nextRetryAt = now() + delayMs;
    const expectedGeneration = slot.generation;
    slot.cancelRetryTimer = scheduleTimeout(() => {
      slot.cancelRetryTimer = null;
      slot.nextRetryAt = null;
      if (slot.generation !== expectedGeneration || !isProviderActive(slot.provider)) {
        return;
      }
      startWarmup(slot.provider);
    }, delayMs);
  }

  function startWarmup(provider: string): void {
    if (!isProviderActive(provider)) {
      return;
    }
    const adapter = adapters.get(provider);
    if (!adapter) {
      return;
    }
    const slot = getOrCreateSlot(provider);
    if (slot.state === "warming" || slot.state === "ready") {
      return;
    }
    if (slot.nextRetryAt !== null && now() < slot.nextRetryAt) {
      return;
    }

    clearRetryTimer(slot);
    slot.generation += 1;
    const warmupGeneration = slot.generation;
    slot.state = "warming";
    const abortController = new AbortController();
    slot.abortController = abortController;

    const warmupTask = (async () => {
      let handle: WarmShellHandle<TPayload> | null = null;
      try {
        handle = await adapter.spawnWarmShell(abortController.signal);
      } catch (error) {
        if (slot.abortController === abortController) {
          slot.abortController = null;
        }
        if (
          shuttingDown ||
          slot.generation !== warmupGeneration ||
          abortController.signal.aborted
        ) {
          return;
        }
        slot.state = "idle";
        slot.crashes += 1;
        slot.consecutiveFailures += 1;
        logger.warn(
          { provider, err: error, consecutiveFailures: slot.consecutiveFailures },
          "Warm provider shell startup failed",
        );
        scheduleRetry(slot);
        return;
      }

      if (slot.abortController === abortController) {
        slot.abortController = null;
      }

      if (!handle) {
        if (slot.generation === warmupGeneration && !shuttingDown) {
          slot.state = "idle";
        }
        return;
      }

      const staleWarmup =
        shuttingDown ||
        slot.generation !== warmupGeneration ||
        abortController.signal.aborted ||
        !isProviderActive(provider);

      if (staleWarmup) {
        await trackDisposal(slot, handle);
        return;
      }

      if (!handle.isHealthy()) {
        slot.state = "idle";
        slot.crashes += 1;
        slot.consecutiveFailures += 1;
        await trackDisposal(slot, handle);
        scheduleRetry(slot);
        return;
      }

      slot.handle = handle;
      slot.state = "ready";
      slot.consecutiveFailures = 0;
      slot.nextRetryAt = null;
      slot.detachExitListener = handle.onUnexpectedExit((reason) => {
        if (slot.handle !== handle || slot.generation !== warmupGeneration) {
          return;
        }
        detachHandleExit(slot);
        slot.handle = null;
        slot.state = shuttingDown ? "disposed" : "idle";
        slot.crashes += 1;
        slot.consecutiveFailures += 1;
        logger.warn(
          { provider, reason, consecutiveFailures: slot.consecutiveFailures },
          "Warm provider shell exited unexpectedly",
        );
        void trackDisposal(slot, handle);
        scheduleRetry(slot);
      });
    })().finally(() => {
      if (slot.inFlightWarmup === warmupTask) {
        slot.inFlightWarmup = null;
      }
    });

    slot.inFlightWarmup = warmupTask;
  }

  async function clearSlot(
    slot: InternalSlot<TPayload>,
    finalState: "idle" | "disposed",
  ): Promise<void> {
    slot.generation += 1;
    clearRetryTimer(slot);

    const abortController = slot.abortController;
    slot.abortController = null;
    if (abortController) {
      abortController.abort();
    }

    const handle = slot.handle;
    slot.handle = null;
    detachHandleExit(slot);
    slot.state = finalState;

    const waits: Array<Promise<void>> = [];
    if (handle) {
      waits.push(trackDisposal(slot, handle));
    }
    if (slot.inFlightWarmup) {
      waits.push(slot.inFlightWarmup);
    }
    if (waits.length > 0) {
      await Promise.allSettled(waits);
    }
    if (slot.pendingDisposals.size > 0) {
      await Promise.allSettled(slot.pendingDisposals);
    }
  }

  function registerProvider(adapter: WarmProviderAdapter<TPayload>): () => void {
    const provider = adapter.provider;
    const previous = adapters.get(provider);
    adapters.set(provider, adapter);
    const slot = getOrCreateSlot(provider);
    if (previous && previous !== adapter) {
      void clearSlot(slot, shuttingDown ? "disposed" : "idle");
    }
    return () => {
      if (adapters.get(provider) !== adapter) {
        return;
      }
      adapters.delete(provider);
      const currentSlot = slots.get(provider);
      if (currentSlot) {
        void clearSlot(currentSlot, shuttingDown ? "disposed" : "idle");
      }
    };
  }

  function claim(request: WarmShellClaimRequest): TPayload | null {
    const slot = getOrCreateSlot(request.provider);
    const handle = slot.handle;
    const decision = evaluateWarmClaimDecision({
      enabled: enabled && !shuttingDown,
      isConfigured: configuredProviders.has(request.provider),
      slotState: slot.state,
      slotFingerprint: handle?.fingerprint ?? null,
      slotHealthy: handle?.isHealthy() ?? false,
      request,
    });

    if (decision.action === "bypass") {
      slot.bypasses += 1;
      return null;
    }

    if (decision.action === "hit" && handle) {
      detachHandleExit(slot);
      slot.handle = null;
      slot.state = "handed_off";
      slot.hits += 1;
      slot.consecutiveFailures = 0;
      clearRetryTimer(slot);

      // Replenish asynchronously without blocking handoff.
      slot.state = "idle";
      startWarmup(request.provider);
      return handle.payload;
    }

    if (decision.action !== "miss") {
      return null;
    }
    slot.misses += 1;
    if (
      handle &&
      (decision.reason === "unhealthy_shell" || decision.reason === "fingerprint_mismatch")
    ) {
      detachHandleExit(slot);
      slot.handle = null;
      slot.generation += 1;
      slot.state = "idle";
      slot.evictions += 1;
      void trackDisposal(slot, handle);
      startWarmup(request.provider);
    } else if (decision.reason === "slot_empty") {
      startWarmup(request.provider);
    }
    return null;
  }

  function warmProvider(provider: string): void {
    startWarmup(provider);
  }

  function warmConfiguredProviders(): void {
    if (!enabled || shuttingDown) {
      return;
    }
    for (const provider of configuredProviders) {
      startWarmup(provider);
    }
  }

  async function invalidate(provider?: string): Promise<void> {
    if (provider !== undefined) {
      const slot = slots.get(provider);
      if (!slot) {
        return;
      }
      await clearSlot(slot, shuttingDown ? "disposed" : "idle");
      return;
    }
    await Promise.all(
      [...slots.values()].map((slot) => clearSlot(slot, shuttingDown ? "disposed" : "idle")),
    );
  }

  async function configure(config: Partial<WarmPoolConfig>): Promise<void> {
    if (shuttingDown) {
      return;
    }
    const nextEnabled = config.enabled ?? enabled;
    const nextProviders =
      config.providers !== undefined
        ? new Set<string>(normalizeWarmPoolProviders(config.providers))
        : new Set<string>(configuredProviders);

    const toClear: Array<InternalSlot<TPayload>> = [];
    for (const slot of slots.values()) {
      const shouldKeep = nextEnabled && nextProviders.has(slot.provider);
      if (!shouldKeep) {
        toClear.push(slot);
      }
    }

    enabled = nextEnabled;
    configuredProviders = nextProviders;

    if (toClear.length > 0) {
      await Promise.all(toClear.map((slot) => clearSlot(slot, "idle")));
    }

    if (enabled) {
      for (const provider of configuredProviders) {
        startWarmup(provider);
      }
    }
  }

  function snapshotSlotStats(provider: string): WarmProviderSlotStats {
    const slot = slots.get(provider);
    if (!slot) {
      return {
        provider,
        state: shuttingDown ? "disposed" : "idle",
        fingerprint: null,
        consecutiveFailures: 0,
        nextRetryAt: null,
        hits: 0,
        misses: 0,
        bypasses: 0,
        crashes: 0,
        evictions: 0,
      };
    }
    return {
      provider,
      state: slot.state,
      fingerprint: slot.handle?.fingerprint ?? null,
      consecutiveFailures: slot.consecutiveFailures,
      nextRetryAt: slot.nextRetryAt,
      hits: slot.hits,
      misses: slot.misses,
      bypasses: slot.bypasses,
      crashes: slot.crashes,
      evictions: slot.evictions,
    };
  }

  function getStats(): WarmPoolStats {
    const slotSnapshot: Record<string, WarmProviderSlotStats> = {};
    const providerNames = new Set<string>([
      ...configuredProviders,
      ...adapters.keys(),
      ...slots.keys(),
    ]);
    for (const provider of providerNames) {
      slotSnapshot[provider] = snapshotSlotStats(provider);
    }
    return {
      enabled,
      configuredProviders: [...configuredProviders],
      slots: slotSnapshot,
    };
  }

  function shutdown(): Promise<void> {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shuttingDown = true;
    shutdownPromise = Promise.all(
      [...slots.values()].map((slot) => clearSlot(slot, "disposed")),
    ).then(() => undefined);
    return shutdownPromise;
  }

  return {
    registerProvider,
    claim,
    warmProvider,
    warmConfiguredProviders,
    invalidate,
    configure,
    getStats,
    shutdown,
  };
}
