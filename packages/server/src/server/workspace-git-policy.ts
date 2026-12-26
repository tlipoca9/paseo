import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type pino from "pino";
import { z } from "zod";
import type { NativeWorkspaceEngine } from "@getpaseo/native-engine";
import type { ForgeResolution, ForgeResolver } from "../services/forge-resolver.js";
import type { ForgeService } from "../services/forge-service.js";
import type {
  CheckoutContext,
  CheckoutDiffCompare,
  CheckoutDiffResult,
  CheckoutSnapshotFacts,
  CheckoutStatusResult,
  CheckoutWorktreeState,
} from "../utils/checkout-git.js";
import {
  createPersistedJsonStore,
  createSingleflightGroup,
  type PersistedJsonStore,
} from "./cache/swr-cache.js";
import type {
  FileObserverOptions,
  FileObserverSubscription,
  FocusTier,
  SubscribeToFileChanges,
} from "./file-observer/index.js";
import {
  createFocusTierLru,
  MAX_WARM_DIRECTORIES,
  type FocusTierTransition,
} from "./file-observer/internal/focus-tiers.js";
import {
  createNativeGitAdapter,
  type NativeCheckoutSnapshotPayload,
  type NativeGitAdapter,
  type NativeGitAdapterResult,
  type NativeGitBackend,
} from "./git-native-adapter.js";
import { tryCreateNativeWorkspaceEngine } from "./native-engine-runtime.js";
import {
  CIRCUIT_BREAKER_MAX_BACKOFF_MS,
  classifyRemoteError,
  createRemoteCircuitBreaker,
  DEFAULT_FORGE_CIRCUIT_BREAKER_BASE_MS,
  remoteHostFromUrl,
} from "./remote-circuit-breaker.js";
import type { WatcherLivenessCanary } from "./watcher-liveness-canary.js";
import { isGitFetchAuthError, type WorkspaceGitFetchResult } from "./workspace-git-fetch.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

export { CIRCUIT_BREAKER_MAX_BACKOFF_MS, type FocusTier, type NativeGitBackend };

const SNAPSHOT_FILE_VERSION = 1;
const DEFAULT_MAX_PERSISTED_SNAPSHOTS = 2_000;
const PERSISTED_SNAPSHOT_FLUSH_DELAY_MS = 250;
const FORGE_NAMES = ["github", "gitlab", "gitea", "forgejo"] as const;
const NOOP_LOGGER: Pick<pino.Logger, "warn" | "debug"> = { warn: () => {}, debug: () => {} };

export interface PersistedWorkspaceGitSnapshotRecord {
  cwd: string;
  snapshot: WorkspaceGitRuntimeSnapshot;
  savedAtMs: number;
}

export interface WorkspaceGitSnapshotStore {
  load(): Promise<PersistedWorkspaceGitSnapshotRecord[]>;
  save(records: readonly PersistedWorkspaceGitSnapshotRecord[]): Promise<void>;
}

export interface FileWorkspaceGitSnapshotStoreOptions {
  filePath: string;
  requireParentDir?: string;
  maxEntries?: number;
  logger?: Pick<pino.Logger, "warn" | "debug">;
}

interface PersistedSnapshotEnvelope {
  version: number;
  snapshots: PersistedWorkspaceGitSnapshotRecord[];
}

const persistedSnapshotEnvelopeSchema = z.object({
  version: z.literal(SNAPSHOT_FILE_VERSION),
  snapshots: z.array(z.unknown()),
}) as unknown as z.ZodType<PersistedSnapshotEnvelope>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isPersistedSnapshotRecord = (value: unknown): value is PersistedWorkspaceGitSnapshotRecord =>
  isRecord(value) &&
  typeof value.cwd === "string" &&
  typeof value.savedAtMs === "number" &&
  isRecord(value.snapshot) &&
  typeof value.snapshot.cwd === "string" &&
  isRecord(value.snapshot.git) &&
  typeof value.snapshot.git.isGit === "boolean" &&
  isRecord(value.snapshot.forge);

const extractValidRecords = (entries: readonly unknown[], maxEntries: number) =>
  entries.filter(isPersistedSnapshotRecord).slice(0, maxEntries);

const sortAndTrimRecords = (
  records: Iterable<PersistedWorkspaceGitSnapshotRecord>,
  maxEntries: number,
) => [...records].sort((a, b) => b.savedAtMs - a.savedAtMs).slice(0, maxEntries);

async function directoryExists(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

export function createFileWorkspaceGitSnapshotStore(
  options: FileWorkspaceGitSnapshotStoreOptions,
): WorkspaceGitSnapshotStore {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_PERSISTED_SNAPSHOTS;
  const logger = options.logger ?? NOOP_LOGGER;
  const writeStore = createPersistedJsonStore<PersistedSnapshotEnvelope>({
    filePath: options.filePath,
    schema: persistedSnapshotEnvelopeSchema,
    logger,
  });

  return {
    async load() {
      let loaded: PersistedSnapshotEnvelope | null = null;
      const readStore = createPersistedJsonStore<PersistedSnapshotEnvelope>({
        filePath: options.filePath,
        schema: persistedSnapshotEnvelopeSchema,
        logger,
      });
      await readStore.hydrate((snapshot) => {
        loaded = snapshot;
      });
      return loaded ? extractValidRecords((loaded as PersistedSnapshotEnvelope).snapshots, maxEntries) : [];
    },
    async save(records) {
      if (options.requireParentDir && !(await directoryExists(options.requireParentDir))) return;
      const sorted = sortAndTrimRecords(records, maxEntries);
      await writeStore.save(() => ({ version: SNAPSHOT_FILE_VERSION, snapshots: sorted }));
    },
  };
}

export interface PolicyWorkingTreeTargetView {
  readonly cwd: string;
  readonly watchPath: string;
  readonly closed: boolean;
  readonly listeners: ReadonlySet<unknown>;
  readonly workspaceKeys: ReadonlySet<string>;
  readonly subscription: FileObserverSubscription | null;
}

export interface PolicyRepoTargetView {
  readonly repoGitRoot: string;
  readonly cwd: string;
  readonly closed: boolean;
  readonly workspaceKeys: ReadonlySet<string>;
  readonly subscription: FileObserverSubscription | null;
  readonly fetchState:
    | { kind: "idle"; remoteUrl: string | null | undefined }
    | { kind: "scheduled"; remoteUrl: string | undefined; consecutiveErrors: number }
    | {
        kind: "in-flight";
        remoteUrl: string | null | undefined;
        consecutiveErrors: number;
        pendingRetry: "none" | "on-error" | "always";
      }
    | { kind: "paused-auth"; remoteUrl: string | undefined };
}

export interface PolicyWorkspaceTargetView {
  readonly cwd: string;
  readonly closed: boolean;
  readonly folderMissing: boolean;
  readonly repoGitRoot: string | null;
  readonly latestGit: WorkspaceGitRuntimeSnapshot["git"] | null;
  readonly workingTreeWatchTarget: PolicyWorkingTreeTargetView | null;
}

interface PolicyWrappableDeps {
  subscribe: SubscribeToFileChanges;
  getCheckoutSnapshotFacts: (cwd: string, context?: CheckoutContext) => Promise<CheckoutSnapshotFacts>;
  getCheckoutStatus: (cwd: string, context?: CheckoutContext) => Promise<CheckoutStatusResult>;
  getCheckoutShortstat: (
    cwd: string,
    context?: CheckoutContext,
    options?: { force?: boolean },
  ) => Promise<{ additions: number; deletions: number }>;
  getCheckoutWorktreeState: (cwd: string, context?: CheckoutContext) => Promise<CheckoutWorktreeState>;
  getCheckoutDiff: (
    cwd: string,
    compare: CheckoutDiffCompare,
    context?: CheckoutContext,
    signal?: AbortSignal,
  ) => Promise<CheckoutDiffResult>;
  createWatcherLivenessCanary: (dir: string) => WatcherLivenessCanary;
  runGitFetch: (
    cwd: string,
    options?: { onRefSnapshot?: (phase: "before" | "after") => void },
    runGitCommand?: never,
  ) => Promise<WorkspaceGitFetchResult>;
}

export interface WorkspaceGitNativeStats {
  active: boolean;
  hits: number;
  fallbacks: number;
}

export interface WorkspaceGitPolicyOptions {
  paseoHome: string;
  worktreesRoot?: string;
  logger: Pick<pino.Logger, "debug" | "info" | "warn">;
  now: () => number;
  maxPersistedSnapshots?: number;
  flushDelayMs?: number;
  snapshotStore?: WorkspaceGitSnapshotStore;
  nativeGitBackend?: NativeGitBackend | null;
  fetchBaseDelayMs: number;
  fetchIntervalMs: number;
  depOverrides?: {
    subscribe?: boolean;
    checkoutStatus?: boolean;
    checkoutWorktree?: boolean;
    checkoutDiff?: boolean;
    workspaceFolderExists?: boolean;
  };
  cwdExists?: (cwd: string) => boolean;
  onHydratedRecord?: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => void;
  getWorkspaceTarget?: (cwd: string) => PolicyWorkspaceTargetView | null;
  getRepoTargetByGitRoot?: (repoGitRoot: string) => PolicyRepoTargetView | null;
  findRepoTargetByCwd?: (cwd: string) => PolicyRepoTargetView | null;
  findWorkingTreeTargetByWatchPath?: (watchPath: string) => PolicyWorkingTreeTargetView | null;
  onFocusPromotedFromCold?: (cwd: string) => void;
}

function toCheckoutStatusResult(git: WorkspaceGitRuntimeSnapshot["git"]): CheckoutStatusResult {
  if (!git.isGit) return { isGit: false };
  const base = { ...git, isGit: true as const, repoRoot: git.repoRoot ?? "", isDirty: git.isDirty ?? false };
  if (git.isPaseoOwnedWorktree && git.mainRepoRoot && git.baseRef) {
    return { ...base, isPaseoOwnedWorktree: true, mainRepoRoot: git.mainRepoRoot, baseRef: git.baseRef };
  }
  return { ...base, isPaseoOwnedWorktree: false, mainRepoRoot: git.mainRepoRoot, baseRef: git.baseRef };
}

export function createWorkspaceGitPolicy(options: WorkspaceGitPolicyOptions) {
  const { logger, paseoHome, worktreesRoot, now } = options;
  const maxPersistedSnapshots = options.maxPersistedSnapshots ?? DEFAULT_MAX_PERSISTED_SNAPSHOTS;
  const flushDelayMs = options.flushDelayMs ?? PERSISTED_SNAPSHOT_FLUSH_DELAY_MS;
  const useNativeStatus = !options.depOverrides?.checkoutStatus;
  const useNativeWorktree = !options.depOverrides?.checkoutWorktree;
  const useNativeDiff = !options.depOverrides?.checkoutDiff;
  const usesCustomSubscribe = options.depOverrides?.subscribe === true;
  const cwdExists =
    options.cwdExists ??
    (!options.snapshotStore && !options.depOverrides?.workspaceFolderExists
      ? (cwd: string) => existsSync(cwd)
      : undefined);

  let disposed = false;
  let stopping = false;
  let hydrated = false;
  let nativeHits = 0;
  let nativeFallbacks = 0;

  let ownedNativeEngine: NativeWorkspaceEngine | null = null;
  let nativeGitAdapter: NativeGitAdapter | null = null;
  if (options.nativeGitBackend !== undefined) {
    nativeGitAdapter = options.nativeGitBackend
      ? createNativeGitAdapter({ backend: options.nativeGitBackend, logger })
      : null;
  } else if (useNativeStatus || useNativeWorktree || useNativeDiff) {
    ownedNativeEngine = tryCreateNativeWorkspaceEngine();
    nativeGitAdapter = ownedNativeEngine
      ? createNativeGitAdapter({ backend: ownedNativeEngine, logger })
      : null;
  }

  const nativePayloadsByFacts = new WeakMap<CheckoutSnapshotFacts, NativeCheckoutSnapshotPayload>();
  const singleflightRevalidate = createSingleflightGroup<string, WorkspaceGitRuntimeSnapshot>();
  const focusLru = createFocusTierLru(MAX_WARM_DIRECTORIES);
  const fetchBreaker = createRemoteCircuitBreaker({
    baseDelayMs: options.fetchBaseDelayMs,
    maxDelayMs: CIRCUIT_BREAKER_MAX_BACKOFF_MS,
  });
  const forgeBreaker = createRemoteCircuitBreaker({
    baseDelayMs: DEFAULT_FORGE_CIRCUIT_BREAKER_BASE_MS,
    maxDelayMs: CIRCUIT_BREAKER_MAX_BACKOFF_MS,
  });

  const persistedSnapshots = new Map<string, PersistedWorkspaceGitSnapshotRecord>();
  const dirtyCwds = new Set<string>();
  const tombstoneCwds = new Set<string>();
  let persistedDirty = false;
  let customFlushTimer: NodeJS.Timeout | null = null;
  let customFlushInFlight: Promise<void> | null = null;

  const jsonStore: PersistedJsonStore<PersistedSnapshotEnvelope> | null = options.snapshotStore
    ? null
    : createPersistedJsonStore<PersistedSnapshotEnvelope>({
        filePath: join(paseoHome, "cache", "workspace-git-snapshots.json"),
        schema: persistedSnapshotEnvelopeSchema,
        logger,
      });

  const trimPersistedMap = (): boolean => {
    if (persistedSnapshots.size <= maxPersistedSnapshots) return false;
    const kept = sortAndTrimRecords(persistedSnapshots.values(), maxPersistedSnapshots);
    persistedSnapshots.clear();
    for (const record of kept) persistedSnapshots.set(record.cwd, record);
    return true;
  };

  const buildEnvelope = (): PersistedSnapshotEnvelope => {
    persistedDirty = false;
    return {
      version: SNAPSHOT_FILE_VERSION,
      snapshots: sortAndTrimRecords(persistedSnapshots.values(), maxPersistedSnapshots),
    };
  };

  const schedulePersist = (): void => {
    if (disposed || stopping || !persistedDirty) return;
    if (jsonStore) {
      if (existsSync(paseoHome)) jsonStore.scheduleSave(buildEnvelope, flushDelayMs);
      return;
    }
    if (customFlushTimer) return;
    customFlushTimer = setTimeout(() => {
      customFlushTimer = null;
      void flushPersistedSnapshots();
    }, flushDelayMs);
    customFlushTimer.unref?.();
  };

  const mergeHydratedRecords = (records: readonly PersistedWorkspaceGitSnapshotRecord[]): void => {
    if (disposed) return;
    let prunedOrTrimmed = false;
    for (const record of records) {
      const normalizedCwd = resolve(record.cwd);
      if (dirtyCwds.has(normalizedCwd) || tombstoneCwds.has(normalizedCwd)) continue;
      if (cwdExists && !cwdExists(normalizedCwd)) {
        prunedOrTrimmed = true;
        continue;
      }
      persistedSnapshots.set(normalizedCwd, { ...record, cwd: normalizedCwd });
    }
    if (trimPersistedMap()) prunedOrTrimmed = true;
    for (const record of persistedSnapshots.values()) {
      if (!dirtyCwds.has(record.cwd)) options.onHydratedRecord?.(record.cwd, record.snapshot);
    }
    if (prunedOrTrimmed) {
      persistedDirty = true;
      schedulePersist();
    }
  };

  const hydrationPromise: Promise<void> = (
    jsonStore
      ? jsonStore.hydrate((loaded) =>
          mergeHydratedRecords(loaded ? extractValidRecords(loaded.snapshots, maxPersistedSnapshots) : []),
        )
      : Promise.resolve()
          .then(() => options.snapshotStore!.load())
          .then(mergeHydratedRecords)
  )
    .catch((err: unknown) => {
      logger.debug({ err }, "Failed to hydrate persisted workspace git snapshots");
    })
    .finally(() => {
      hydrated = true;
    });

  async function flushPersistedSnapshots(): Promise<void> {
    await hydrationPromise;
    if (jsonStore) {
      if (persistedDirty && existsSync(paseoHome)) {
        await jsonStore.save(buildEnvelope).catch((err: unknown) => {
          logger.warn({ err }, "Failed to persist workspace git SWR snapshots");
        });
      }
      await jsonStore.flush().catch((err: unknown) => {
        logger.warn({ err }, "Failed to flush workspace git SWR snapshots");
      });
      return;
    }
    if (customFlushTimer) {
      clearTimeout(customFlushTimer);
      customFlushTimer = null;
    }
    if (customFlushInFlight) await customFlushInFlight;
    if (!persistedDirty || !options.snapshotStore) return;
    const run = options.snapshotStore
      .save(buildEnvelope().snapshots)
      .catch((err: unknown) => {
        logger.warn({ err }, "Failed to persist workspace git SWR snapshots");
      })
      .finally(() => {
        if (customFlushInFlight === run) customFlushInFlight = null;
      });
    customFlushInFlight = run;
    await run;
  }

  const resolveWorkingTreeFocusTier = (target: PolicyWorkingTreeTargetView): FocusTier => {
    if (target.listeners.size > 0 || focusLru.getTier(target.cwd) === "focused" || focusLru.size() === 0) {
      return "focused";
    }
    for (const key of target.workspaceKeys) {
      if (focusLru.getTier(key) === "focused") return "focused";
    }
    return "cold";
  };

  const resolveRepoFocusTier = (target: PolicyRepoTargetView): FocusTier => {
    if (focusLru.size() === 0) return "focused";
    for (const key of target.workspaceKeys) {
      const tier = focusLru.getTier(key);
      if (tier === "focused" || tier === "warm") return "focused";
    }
    return "cold";
  };

  async function applyFocusTransitions(transitions: ReadonlyArray<FocusTierTransition>): Promise<void> {
    if (disposed || stopping || transitions.length === 0) return;
    const touchedWt = new Set<PolicyWorkingTreeTargetView>();
    const touchedRepos = new Set<PolicyRepoTargetView>();
    for (const { directory } of transitions) {
      const ws = options.getWorkspaceTarget?.(directory);
      if (!ws || ws.closed) continue;
      if (ws.workingTreeWatchTarget && !ws.workingTreeWatchTarget.closed) {
        touchedWt.add(ws.workingTreeWatchTarget);
      }
      const repo = ws.repoGitRoot ? options.getRepoTargetByGitRoot?.(ws.repoGitRoot) : null;
      if (repo && !repo.closed) touchedRepos.add(repo);
    }

    const updates: Promise<void>[] = [];
    for (const wt of touchedWt) {
      const tier = resolveWorkingTreeFocusTier(wt);
      if (wt.subscription?.setFocusTier) {
        updates.push(
          wt.subscription.setFocusTier(tier).catch((err: unknown) => {
            logger.debug({ err, cwd: wt.cwd, tier }, "Failed to update working tree focus tier");
          }),
        );
      }
    }
    for (const repo of touchedRepos) {
      const tier = resolveRepoFocusTier(repo);
      if (repo.subscription?.setFocusTier) {
        updates.push(
          repo.subscription.setFocusTier(tier).catch((err: unknown) => {
            logger.debug({ err, repoGitRoot: repo.repoGitRoot, tier }, "Failed to update repository metadata focus tier");
          }),
        );
      }
    }
    if (updates.length > 0) await Promise.all(updates);
  }

  const fetchHostKey = (remoteUrl: string | null | undefined) => {
    const host = remoteHostFromUrl(remoteUrl);
    return host ? `fetch:host:${host}` : null;
  };
  const forgeBreakerKey = (cwd: string, forge: string, remoteUrl: string | null) => {
    const host = remoteHostFromUrl(remoteUrl);
    return host ? `forge:${forge}:${host}` : `forge:cwd:${resolve(cwd)}`;
  };
  const activeForgePollTimers = new Set<NodeJS.Timeout>();
  const forgeRetryRestarters = new Map<string, Set<() => void>>();

  const clearFetchBreaker = (repoGitRoot: string | null, remoteUrl: string | null | undefined) => {
    const hostKey = fetchHostKey(remoteUrl);
    if (hostKey) fetchBreaker.reset(hostKey);
    if (repoGitRoot) fetchBreaker.reset(`fetch:repo:${repoGitRoot}`);
  };

  const clearForgeBreaker = (cwd: string, remoteUrl: string | null | undefined) => {
    const normalizedCwd = resolve(cwd);
    forgeBreaker.reset(`forge:cwd:${normalizedCwd}`);
    const host = remoteHostFromUrl(remoteUrl);
    if (host) {
      for (const forgeName of FORGE_NAMES) forgeBreaker.reset(`forge:${forgeName}:${host}`);
    }
    const restarters = forgeRetryRestarters.get(normalizedCwd);
    if (restarters) {
      forgeRetryRestarters.delete(normalizedCwd);
      for (const restart of restarters) restart();
    }
  };

  const deletePersistedSnapshot = (cwd: string): void => {
    const normalizedCwd = resolve(cwd);
    persistedSnapshots.delete(normalizedCwd);
    dirtyCwds.delete(normalizedCwd);
    tombstoneCwds.add(normalizedCwd);
    persistedDirty = true;
    schedulePersist();
  };

  function wrapForgeService(resolution: ForgeResolution, remoteUrl: string | null): ForgeService {
    const rawService = resolution.service;
    const guardedGetStatus: ForgeService["getCurrentPullRequestStatus"] = async (params) => {
      if (params.reason !== "self-heal-forge-pr-status") {
        return rawService.getCurrentPullRequestStatus(params);
      }
      const forgeKey = forgeBreakerKey(params.cwd, resolution.forge, remoteUrl ?? params.pollRemoteUrl ?? null);
      const decision = forgeBreaker.canAttempt(forgeKey, now());
      if (!decision.allowed) {
        throw new Error(`Forge circuit breaker open (${decision.remainingMs}ms remaining)`);
      }
      try {
        const status = await rawService.getCurrentPullRequestStatus(params);
        forgeBreaker.recordSuccess(forgeKey);
        return status;
      } catch (error) {
        const kind = classifyRemoteError(error);
        if (kind === "auth" || kind === "offline") {
          forgeBreaker.recordFailure(forgeKey, kind, now(), error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
    };

    const guardedRetain: ForgeService["retainCurrentPullRequestStatusPoll"] =
      rawService.retainCurrentPullRequestStatusPoll
        ? (pollOptions) => {
            const rawRetain = rawService.retainCurrentPullRequestStatusPoll!.bind(rawService);
            const forgeKey = forgeBreakerKey(pollOptions.cwd, resolution.forge, remoteUrl);
            const normalizedPollCwd = resolve(pollOptions.cwd);
            let unsubscribed = false;
            let innerSub: { unsubscribe: () => void } | null = null;
            let retryTimer: NodeJS.Timeout | null = null;

            const clearRetryTimer = () => {
              if (retryTimer) {
                clearTimeout(retryTimer);
                activeForgePollTimers.delete(retryTimer);
                retryTimer = null;
              }
              const set = forgeRetryRestarters.get(normalizedPollCwd);
              if (set) {
                set.delete(restartFromBackoff);
                if (set.size === 0) forgeRetryRestarters.delete(normalizedPollCwd);
              }
            };
            const restartFromBackoff = () => {
              clearRetryTimer();
              if (!unsubscribed && !disposed && !stopping) startInner();
            };
            const armRetry = (delayMs: number) => {
              clearRetryTimer();
              if (unsubscribed || disposed || stopping) return;
              let set = forgeRetryRestarters.get(normalizedPollCwd);
              if (!set) {
                set = new Set();
                forgeRetryRestarters.set(normalizedPollCwd, set);
              }
              set.add(restartFromBackoff);
              retryTimer = setTimeout(restartFromBackoff, delayMs);
              retryTimer.unref?.();
              activeForgePollTimers.add(retryTimer);
            };
            const startInner = () => {
              if (unsubscribed || disposed) return;
              const decision = forgeBreaker.canAttempt(forgeKey, now());
              if (!decision.allowed) {
                armRetry(decision.remainingMs);
                return;
              }
              innerSub = rawRetain({
                ...pollOptions,
                onStatus: (status) => {
                  forgeBreaker.recordSuccess(forgeKey);
                  pollOptions.onStatus?.(status);
                },
                onError: (error) => {
                  const kind = classifyRemoteError(error);
                  if (kind === "auth" || kind === "offline") {
                    const nowMs = now();
                    const entry = forgeBreaker.recordFailure(
                      forgeKey,
                      kind,
                      nowMs,
                      error instanceof Error ? error.message : String(error),
                    );
                    const delayMs = Math.max(0, entry.retryAfterMs - nowMs);
                    logger.warn(
                      { err: error, cwd: pollOptions.cwd, forge: resolution.forge, failureKind: kind, attempt: entry.consecutiveFailures, retryInMs: delayMs, reason: "self-heal-forge-pr-status" },
                      "Forge PR status poll backed off due to offline/auth failure",
                    );
                    innerSub?.unsubscribe();
                    innerSub = null;
                    armRetry(delayMs);
                    return;
                  }
                  pollOptions.onError?.(error);
                },
              });
            };
            startInner();
            return {
              unsubscribe: () => {
                unsubscribed = true;
                clearRetryTimer();
                innerSub?.unsubscribe();
                innerSub = null;
              },
            };
          }
        : undefined;

    return new Proxy(rawService, {
      get(target, prop, receiver) {
        if (prop === "getCurrentPullRequestStatus") return guardedGetStatus;
        if (prop === "retainCurrentPullRequestStatusPoll") return guardedRetain;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  function recordFetchOutcome(
    repoGitRoot: string,
    remoteUrl: string | undefined,
    fetchError: unknown | null,
  ): void {
    const repoKey = `fetch:repo:${repoGitRoot}`;
    const hostKey = fetchHostKey(remoteUrl);
    if (fetchError === null) {
      fetchBreaker.recordSuccess(repoKey);
      if (hostKey) fetchBreaker.recordSuccess(hostKey);
      return;
    }
    const nowMs = now();
    const message = fetchError instanceof Error ? fetchError.message : String(fetchError);
    const kind = isGitFetchAuthError(fetchError) ? "auth" : classifyRemoteError(fetchError);
    fetchBreaker.recordFailure(repoKey, kind, nowMs, message);
    if (hostKey && (kind === "auth" || kind === "offline")) {
      fetchBreaker.recordFailure(hostKey, kind, nowMs, message);
    }
  }

  async function tryNative<T>(
    nativePromise: Promise<NativeGitAdapterResult<T>>,
    fallback: () => Promise<T>,
  ): Promise<T> {
    const result = await nativePromise;
    if (result.kind === "ok") {
      nativeHits += 1;
      return result.value;
    }
    nativeFallbacks += 1;
    return fallback();
  }

  return {
    nativeGitAdapter,

    wrapDeps<TDeps extends { [K in keyof PolicyWrappableDeps]: (...args: never[]) => unknown }>(
      deps: TDeps,
    ): TDeps {
      const wrapped = deps as unknown as PolicyWrappableDeps;
      const {
        subscribe: baseSubscribe,
        getCheckoutSnapshotFacts: baseFacts,
        getCheckoutStatus: baseStatus,
        getCheckoutShortstat: baseShortstat,
        getCheckoutWorktreeState: baseWorktree,
        getCheckoutDiff: baseDiff,
        createWatcherLivenessCanary: baseCanary,
        runGitFetch: baseRunGitFetch,
      } = wrapped;

      if (!usesCustomSubscribe) {
        wrapped.subscribe = (watchPath, callback, subscribeOptions?: FileObserverOptions) => {
          const repoTarget = options.getRepoTargetByGitRoot?.(watchPath);
          const wtTarget = repoTarget ? null : options.findWorkingTreeTargetByWatchPath?.(watchPath);
          const focusTier = repoTarget
            ? resolveRepoFocusTier(repoTarget)
            : wtTarget
              ? resolveWorkingTreeFocusTier(wtTarget)
              : "focused";
          return baseSubscribe(watchPath, callback, { ...subscribeOptions, focusTier, focusManaged: false });
        };
      }

      wrapped.createWatcherLivenessCanary = (repoGitRoot: string) => {
        const canary = baseCanary(repoGitRoot);
        return {
          ...canary,
          verify: (signal: AbortSignal) => {
            const repoTarget = options.getRepoTargetByGitRoot?.(repoGitRoot);
            return repoTarget && resolveRepoFocusTier(repoTarget) === "cold"
              ? Promise.resolve()
              : canary.verify(signal);
          },
        };
      };

      wrapped.runGitFetch = async (cwd, fetchOptions, runGitCommandArg) => {
        const repoTarget = options.findRepoTargetByCwd?.(cwd) ?? null;
        const repoGitRoot = repoTarget?.repoGitRoot ?? null;
        let result: WorkspaceGitFetchResult | null = null;
        let thrownError: unknown = null;
        try {
          result = await baseRunGitFetch(cwd, fetchOptions, runGitCommandArg);
          return result;
        } catch (error) {
          thrownError = error;
          throw error;
        } finally {
          if (repoTarget && repoGitRoot && !repoTarget.closed) {
            const live = options.getRepoTargetByGitRoot?.(repoGitRoot);
            if (live === repoTarget && repoTarget.fetchState.kind === "in-flight") {
              const state = repoTarget.fetchState;
              const fetchError = thrownError ?? result?.error ?? null;
              const retryImmediately =
                state.pendingRetry === "always" || (state.pendingRetry === "on-error" && fetchError !== null);
              if (state.remoteUrl !== null && !retryImmediately) {
                recordFetchOutcome(repoGitRoot, state.remoteUrl, fetchError);
              }
            }
          }
        }
      };

      if (useNativeStatus && nativeGitAdapter) {
        const adapter = nativeGitAdapter;
        wrapped.getCheckoutSnapshotFacts = (cwd, context) =>
          tryNative(
            adapter
              .readCheckoutSnapshot(cwd, {
                paseoHome: context?.paseoHome ?? paseoHome,
                worktreesRoot: context?.worktreesRoot ?? worktreesRoot,
                refreshWorktree: false,
              })
              .then((res) => {
                if (res.kind === "ok") {
                  nativePayloadsByFacts.set(res.value.facts, res.value);
                  return { kind: "ok" as const, value: res.value.facts };
                }
                return res;
              }),
            () => baseFacts(cwd, context),
          );
        wrapped.getCheckoutStatus = async (cwd, context) => {
          const payload = context?.facts ? nativePayloadsByFacts.get(context.facts) : undefined;
          return payload ? toCheckoutStatusResult(payload.git) : baseStatus(cwd, context);
        };
        wrapped.getCheckoutShortstat = (cwd, context, shortstatOptions) => {
          const payload = context?.facts ? nativePayloadsByFacts.get(context.facts) : undefined;
          return payload
            ? tryNative(adapter.readCheckoutShortstat(cwd, payload.git), () =>
                baseShortstat(cwd, context, shortstatOptions),
              )
            : baseShortstat(cwd, context, shortstatOptions);
        };
      }

      if (useNativeWorktree && nativeGitAdapter) {
        const adapter = nativeGitAdapter;
        wrapped.getCheckoutWorktreeState = (cwd, context) =>
          tryNative(adapter.readWorktreeState(cwd), () => baseWorktree(cwd, context));
      }

      if (useNativeDiff && nativeGitAdapter) {
        const adapter = nativeGitAdapter;
        wrapped.getCheckoutDiff = (cwd, compare, context, signal) =>
          tryNative(
            adapter.readCheckoutDiff(cwd, compare, {
              paseoHome: context?.paseoHome ?? paseoHome,
              worktreesRoot: context?.worktreesRoot ?? worktreesRoot,
            }),
            () => baseDiff(cwd, compare, context, signal),
          );
      }

      return deps;
    },

    wrapForgeResolver(baseResolver: ForgeResolver): ForgeResolver {
      return {
        ...baseResolver,
        resolveFromRemoteUrl(remoteUrl) {
          const res = baseResolver.resolveFromRemoteUrl(remoteUrl);
          return res ? { ...res, service: wrapForgeService(res, remoteUrl) } : null;
        },
        async resolveFromRemoteUrlAsync(remoteUrl) {
          const res = await baseResolver.resolveFromRemoteUrlAsync(remoteUrl);
          return res ? { ...res, service: wrapForgeService(res, remoteUrl) } : null;
        },
        invalidate(cwd) {
          const normalizedCwd = resolve(cwd);
          baseResolver.invalidate(normalizedCwd);
          clearForgeBreaker(normalizedCwd, options.getWorkspaceTarget?.(normalizedCwd)?.latestGit?.remoteUrl);
        },
      };
    },

    waitForHydration: () => hydrationPromise,
    isHydrated: () => hydrated,

    recordPersistedSnapshot(cwd: string, snapshot: WorkspaceGitRuntimeSnapshot, scheduleFlush = true) {
      const normalizedCwd = resolve(cwd);
      persistedSnapshots.set(normalizedCwd, { cwd: normalizedCwd, snapshot, savedAtMs: now() });
      dirtyCwds.add(normalizedCwd);
      tombstoneCwds.delete(normalizedCwd);
      trimPersistedMap();
      persistedDirty = true;
      if (scheduleFlush) schedulePersist();
    },

    deletePersistedSnapshot,
    flushPersistedSnapshots,

    async revalidate(
      key: string,
      task: () => Promise<WorkspaceGitRuntimeSnapshot>,
      isStale: () => boolean,
      cwd: string,
      reason: string,
    ) {
      try {
        await singleflightRevalidate.run(key, task);
      } catch (err) {
        if (!disposed && !isStale()) {
          logger.warn({ err, cwd, reason }, "Failed to revalidate persisted workspace git snapshot");
        }
      }
    },

    registerFocusSlot(cwd: string) {
      const normalizedCwd = resolve(cwd);
      if (focusLru.getTier(normalizedCwd) !== undefined) return;
      const initialTier: FocusTier =
        focusLru.getFocused() === null
          ? "focused"
          : focusLru.listByTier("warm").length < MAX_WARM_DIRECTORIES
            ? "warm"
            : "cold";
      const transitions = focusLru.register(normalizedCwd, initialTier);
      if (transitions.length > 0) void applyFocusTransitions(transitions);
    },

    unregisterFocusSlot: (cwd: string) => {
      focusLru.unregister(resolve(cwd));
    },

    async setFocusedWorkspace(cwd: string | null) {
      if (disposed) return;
      if (cwd === null) {
        await applyFocusTransitions(focusLru.clearFocus());
        return;
      }
      const normalizedCwd = resolve(cwd);
      const previousTier = focusLru.getTier(normalizedCwd);
      const transitions =
        previousTier === undefined ? focusLru.register(normalizedCwd, "focused") : focusLru.focus(normalizedCwd);
      await applyFocusTransitions(transitions);
      if (previousTier === "cold") options.onFocusPromotedFromCold?.(normalizedCwd);
    },

    getFocusTier: (cwd: string): FocusTier | null => focusLru.getTier(resolve(cwd)) ?? null,

    onForceRefresh(cwd: string, repoGitRoot: string | null, remoteUrl: string | null | undefined) {
      clearFetchBreaker(repoGitRoot, remoteUrl);
      clearForgeBreaker(cwd, remoteUrl);
    },

    onWorkspaceStateMayHaveChanged(
      cwd: string,
      target: { closed: boolean; repoGitRoot: string | null; latestGit: { remoteUrl: string | null } | null } | undefined,
    ) {
      if (!target || target.closed) {
        deletePersistedSnapshot(cwd);
        return;
      }
      clearFetchBreaker(target.repoGitRoot, target.latestGit?.remoteUrl);
    },

    evaluateFetchAttempt(
      repoTarget: PolicyRepoTargetView,
      remoteUrl: string | undefined,
      isInitialIdle: boolean,
      previousErrors: number,
    ): { kind: "run" } | { kind: "defer"; consecutiveErrors: number; delayMs: number } {
      if (isInitialIdle && resolveRepoFocusTier(repoTarget) === "cold") {
        return { kind: "defer", consecutiveErrors: 0, delayMs: options.fetchIntervalMs };
      }
      const hostKey = fetchHostKey(remoteUrl);
      if (hostKey) {
        const decision = fetchBreaker.canAttempt(hostKey, now());
        if (!decision.allowed && decision.entry.kind === "offline") {
          return {
            kind: "defer",
            consecutiveErrors: Math.max(previousErrors, decision.entry.consecutiveFailures),
            delayMs: decision.remainingMs,
          };
        }
      }
      return { kind: "run" };
    },

    recordFetchOutcome,

    async loadGuardedForgeSnapshot(input: {
      cwd: string;
      forge: string;
      remoteUrl: string;
      force: boolean;
      previousPullRequest: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"];
      invalidateForgeService: () => void;
      load: () => Promise<WorkspaceGitRuntimeSnapshot["forge"]>;
    }): Promise<WorkspaceGitRuntimeSnapshot["forge"] | null> {
      const forgeKey = forgeBreakerKey(input.cwd, input.forge, input.remoteUrl);
      if (input.force) {
        forgeBreaker.reset(forgeKey);
        input.invalidateForgeService();
      } else if (!forgeBreaker.canAttempt(forgeKey, now()).allowed) {
        return null;
      }
      const forgeSnapshot = await input.load();
      const afterMs = now();
      if (forgeSnapshot.authState === "unauthenticated" || forgeSnapshot.authState === "cli_missing") {
        forgeBreaker.recordFailure(forgeKey, "auth", afterMs, forgeSnapshot.authState);
      } else if (forgeSnapshot.error !== null) {
        const kind = classifyRemoteError(forgeSnapshot.error.message);
        if (kind === "auth" || kind === "offline") {
          forgeBreaker.recordFailure(forgeKey, kind, afterMs, forgeSnapshot.error.message);
        }
        if (kind === "offline" && forgeSnapshot.pullRequest === null && input.previousPullRequest) {
          forgeSnapshot.pullRequest = input.previousPullRequest;
        }
      } else {
        forgeBreaker.recordSuccess(forgeKey);
      }
      return forgeSnapshot;
    },

    getNativeGitStats: (): WorkspaceGitNativeStats => ({
      active: nativeGitAdapter !== null,
      hits: nativeHits,
      fallbacks: nativeFallbacks,
    }),

    async dispose() {
      stopping = true;
      for (const timer of activeForgePollTimers) clearTimeout(timer);
      activeForgePollTimers.clear();
      forgeRetryRestarters.clear();
      if (customFlushTimer) {
        clearTimeout(customFlushTimer);
        customFlushTimer = null;
      }
      await flushPersistedSnapshots();
      disposed = true;
      if (jsonStore) await jsonStore.dispose();
      if (ownedNativeEngine) await ownedNativeEngine.close().catch(() => undefined);
    },
  };
}

export type WorkspaceGitPolicy = ReturnType<typeof createWorkspaceGitPolicy>;
