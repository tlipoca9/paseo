import { resolve } from "node:path";
import type { FocusTier, FocusTierCounts } from "@getpaseo/native-engine";
import type {
  FileObserver,
  FileObserverCallback,
  FileObserverDiagnostics,
  FileObserverOptions,
  FileObserverSubscription,
} from "../index.js";
import type { CreateObservationBackend, ObserverMetrics } from "./contracts.js";
import { createFocusTierLru, type FocusTierTransition } from "./focus-tiers.js";
import { createManagedObservation, type ManagedObservation } from "./observation.js";
import type { ObserverPaths } from "./paths.js";

export interface FileObserverServiceHooks {
  onClose?: () => Promise<void>;
  getEnginePendingEventCount?: () => number;
}

export class FileObserverService implements FileObserver {
  private state:
    | {
        status: "open";
        observations: Set<ManagedObservation>;
        metrics: ObserverMetrics;
      }
    | { status: "closed" } = {
    status: "open",
    observations: new Set(),
    metrics: createObserverMetrics(),
  };
  private readonly focusLru = createFocusTierLru();
  private readonly focusManagedDirectories = new Set<ManagedObservation>();
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly createBackend: CreateObservationBackend,
    private readonly paths: ObserverPaths,
    private readonly hooks: FileObserverServiceHooks = {},
  ) {}

  async subscribe(
    directory: string,
    callback: FileObserverCallback,
    options: FileObserverOptions = {},
  ): Promise<FileObserverSubscription> {
    if (this.state.status === "closed") throw new Error("File observer is closed");
    const state = this.state;
    const root = resolve(directory);
    const focusManaged = options.focusManaged ?? options.focusTier !== undefined;
    let initialFocusTier: FocusTier = options.focusTier ?? "focused";
    let transitions: FocusTierTransition[] = [];

    if (focusManaged) {
      transitions = this.focusLru.register(root, options.focusTier);
      initialFocusTier = this.focusLru.getTier(root) ?? initialFocusTier;
    }

    let observation!: ManagedObservation;
    observation = createManagedObservation({
      root,
      callback,
      options,
      initialFocusTier,
      focusManaged,
      paths: this.paths,
      metrics: state.metrics,
      createBackend: this.createBackend,
      onFocusTierRequested: focusManaged ? (tier) => this.setFocusTier(root, tier) : undefined,
      onClosed: () => {
        state.observations.delete(observation);
        if (this.focusManagedDirectories.delete(observation)) {
          this.focusLru.unregister(root);
        }
      },
    });
    const { signal } = options;
    signal?.throwIfAborted();
    state.observations.add(observation);
    if (focusManaged) {
      this.focusManagedDirectories.add(observation);
    }
    const abort = () => void observation.close();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await observation.start();
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    if (signal?.aborted) {
      await observation.close();
      throw signal.reason;
    }
    if (this.closePromise) {
      await observation.close();
      throw new Error("File observer is closed");
    }
    if (transitions.length > 0) {
      await this.applyFocusTransitions(transitions, observation);
    }
    return observation.subscription();
  }

  async setFocusedDirectory(directory: string | null): Promise<void> {
    if (this.state.status === "closed") return;
    if (directory === null) {
      const transitions = this.focusLru.clearFocus();
      await this.applyFocusTransitions(transitions);
      return;
    }
    const normalized = resolve(directory);
    this.enrollDirectoryObservations(normalized);
    const transitions = this.focusLru.focus(normalized);
    await this.applyFocusTransitions(transitions);
  }

  async setFocusTier(directory: string, tier: FocusTier): Promise<void> {
    if (this.state.status === "closed") return;
    const normalized = resolve(directory);
    this.enrollDirectoryObservations(normalized);
    const transitions = this.focusLru.setTier(normalized, tier);
    await this.applyFocusTransitions(transitions);
  }

  getDiagnostics(): FileObserverDiagnostics {
    if (this.state.status === "closed") return emptyDiagnostics();
    const { observations, metrics } = this.state;
    let nativeHandleCount = 0;
    let nativeTrackedFileCount = 0;
    let pendingEventCount = this.hooks.getEnginePendingEventCount?.() ?? 0;
    let pendingReconciliationWorkCount = 0;
    let pendingClassificationCount = 0;
    let reconciliationInFlightCount = 0;
    const focusTierCounts: FocusTierCounts = { focused: 0, warm: 0, cold: 0 };
    for (const observation of observations) {
      const diagnostics = observation.getDiagnostics();
      nativeHandleCount += diagnostics.nativeHandleCount;
      nativeTrackedFileCount += diagnostics.nativeTrackedFileCount;
      pendingEventCount += diagnostics.pendingEventCount;
      pendingReconciliationWorkCount += diagnostics.pendingReconciliationWorkCount;
      pendingClassificationCount += diagnostics.pendingClassificationCount;
      reconciliationInFlightCount += Number(diagnostics.reconciliationInFlight);
      if (diagnostics.focusTier === "focused") {
        focusTierCounts.focused += 1;
      } else if (diagnostics.focusTier === "warm") {
        focusTierCounts.warm += 1;
      } else {
        focusTierCounts.cold += 1;
      }
    }
    return {
      activeObservationCount: observations.size,
      nativeHandleCount,
      nativeTrackedFileCount,
      pendingEventCount,
      pendingReconciliationWorkCount,
      pendingClassificationCount,
      reconciliationInFlightCount,
      focusTierCounts,
      ...metrics,
    };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.state.status === "closed") return Promise.resolve();
    const observations = [...this.state.observations];
    this.state = { status: "closed" };
    this.focusManagedDirectories.clear();
    const runClose = async (): Promise<void> => {
      await Promise.allSettled(observations.map((observation) => observation.close()));
      if (this.hooks.onClose) {
        await this.hooks.onClose();
      }
    };
    this.closePromise = runClose();
    return this.closePromise;
  }

  private enrollDirectoryObservations(directory: string): void {
    if (this.state.status === "closed") return;
    for (const observation of this.state.observations) {
      if (observation.root !== directory) continue;
      if (this.focusManagedDirectories.has(observation)) continue;
      this.focusManagedDirectories.add(observation);
      this.focusLru.register(directory, observation.getFocusTier());
    }
  }

  private async applyFocusTransitions(
    transitions: FocusTierTransition[],
    skipObservation?: ManagedObservation,
  ): Promise<void> {
    if (this.state.status === "closed" || transitions.length === 0) return;
    const tasks: Promise<void>[] = [];
    for (const transition of transitions) {
      for (const observation of this.state.observations) {
        if (observation === skipObservation) continue;
        if (observation.root !== transition.directory) continue;
        if (!this.focusManagedDirectories.has(observation)) continue;
        tasks.push(observation.setFocusTier(transition.nextTier));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }
}

function createObserverMetrics(): ObserverMetrics {
  return {
    reconciliationCount: 0,
    scopedReconciliationCount: 0,
    fullReconciliationCount: 0,
    reconciliationFailureCount: 0,
    observerFailureCount: 0,
    directoryLimitFailureCount: 0,
    nativeEventCount: 0,
    nativeChangeEventCount: 0,
    nativeRenameEventCount: 0,
    nativePathlessEventCount: 0,
    nativeClassificationCount: 0,
    nativeShallowScanCount: 0,
    lastReconciliationDurationMs: 0,
    maxReconciliationDurationMs: 0,
  };
}

function emptyDiagnostics(): FileObserverDiagnostics {
  return {
    activeObservationCount: 0,
    nativeHandleCount: 0,
    nativeTrackedFileCount: 0,
    pendingEventCount: 0,
    pendingReconciliationWorkCount: 0,
    pendingClassificationCount: 0,
    reconciliationInFlightCount: 0,
    focusTierCounts: { focused: 0, warm: 0, cold: 0 },
    ...createObserverMetrics(),
  };
}
