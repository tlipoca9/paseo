import type {
  FocusTier,
  NativeWatchSubscription,
  NativeWorkspaceEngine,
} from "@getpaseo/native-engine";
import type { BackendDiagnostics, ObservationBackend, ObservationHost } from "./contracts.js";
import { toError } from "./paths.js";

export function createNativeEngineBackend(
  host: ObservationHost,
  getEngine: () => NativeWorkspaceEngine,
): ObservationBackend {
  return new NativeEngineObservationBackend(host, getEngine);
}

class NativeEngineObservationBackend implements ObservationBackend {
  private subscription: NativeWatchSubscription | null = null;
  private startPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private closed = false;
  private currentTier: FocusTier;

  constructor(
    private readonly host: ObservationHost,
    private readonly getEngine: () => NativeWorkspaceEngine,
  ) {
    this.currentTier = host.getFocusTier?.() ?? "focused";
  }

  start(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    if (this.closed || !this.host.isActive()) {
      return;
    }

    const engine = this.getEngine();
    const nativeOptions = this.host.getNativeOptions?.() ?? {
      respectGitignore: true,
      pruneDefaultArtifacts: true,
    };
    const subscription = await engine.subscribe(
      {
        directory: this.host.root,
        tier: this.currentTier,
        ignore: this.host.getIgnoredRoots?.() ?? [],
        respectGitignore: nativeOptions.respectGitignore,
        pruneDefaultArtifacts: nativeOptions.pruneDefaultArtifacts,
        coalesceWindowMs: nativeOptions.coalesceWindowMs,
      },
      (error, events) => {
        if (this.closed || !this.host.isActive()) {
          return;
        }
        if (error) {
          this.host.fail(toError(error));
          return;
        }
        if (events.length === 0) {
          return;
        }
        this.host.metrics.nativeEventCount += events.length;
        for (const event of events) {
          this.host.queueEvent(event.type, event.path);
        }
      },
    );

    if (this.closed || !this.host.isActive()) {
      await subscription.unsubscribe();
      return;
    }

    this.subscription = subscription;
    if (subscription.getTier() !== this.currentTier) {
      await subscription.setFocusTier(this.currentTier);
    }
  }

  async setFocusTier(tier: FocusTier): Promise<void> {
    this.currentTier = tier;
    if (this.closed) {
      return;
    }
    const subscription = this.subscription;
    if (!subscription) {
      return;
    }
    await subscription.setFocusTier(tier);
  }

  async updateIgnore(): Promise<void> {
    if (this.closed || !this.host.isActive()) {
      return;
    }
    const subscription = this.subscription;
    if (!subscription) {
      return;
    }
    await subscription.updateIgnore(this.host.getIgnoredRoots?.() ?? []);
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      await subscription.unsubscribe().catch(() => undefined);
    }
  }

  getDiagnostics(): BackendDiagnostics {
    const hasHandle = !this.closed && this.subscription !== null && this.currentTier !== "cold";
    return {
      nativeHandleCount: hasHandle ? 1 : 0,
      // Invariant: native FSEvents engine keeps zero JS-heap file paths.
      nativeTrackedFileCount: 0,
      pendingReconciliationWorkCount: 0,
      pendingClassificationCount: 0,
      reconciliationInFlight: false,
    };
  }
}
