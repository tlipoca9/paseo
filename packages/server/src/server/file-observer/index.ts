import {
  NativeWorkspaceEngine,
  type FocusTier,
  type FocusTierCounts,
} from "@getpaseo/native-engine";
import { tryResolveNativeEngineAddon } from "../native-engine-runtime.js";
import type { CreateObservationBackend } from "./internal/contracts.js";
import { createLinuxBackend } from "./internal/linux.js";
import { createNativeEngineBackend } from "./internal/native-engine-backend.js";
import { createNativeRecursiveBackend } from "./internal/native-recursive.js";
import { createObserverPaths } from "./internal/paths.js";
import { FileObserverService } from "./internal/service.js";

export type { FocusTier, FocusTierCounts };

export type FileChangeType = "create" | "update" | "delete";

export interface FileChange {
  path: string;
  type: FileChangeType;
}

export interface FileObserverOptions {
  ignore?: string[];
  // Aborting before `subscribe()` resolves stops the startup scan and rejects with the reason.
  signal?: AbortSignal;
  focusTier?: FocusTier;
  focusManaged?: boolean;
  respectGitignore?: boolean;
  pruneDefaultArtifacts?: boolean;
  coalesceWindowMs?: number;
}

export type FileObserverCallback = (error: Error | null, events: FileChange[]) => void;

export interface FileObserverSubscription {
  updateIgnore(paths: string[]): Promise<void>;
  setFocusTier?(tier: FocusTier): Promise<void>;
  unsubscribe(): Promise<void>;
}

export interface FileObserverDiagnostics {
  activeObservationCount: number;
  nativeHandleCount: number;
  nativeTrackedFileCount: number;
  pendingEventCount: number;
  pendingReconciliationWorkCount: number;
  pendingClassificationCount: number;
  reconciliationInFlightCount: number;
  focusTierCounts: FocusTierCounts;
  reconciliationCount: number;
  scopedReconciliationCount: number;
  fullReconciliationCount: number;
  reconciliationFailureCount: number;
  observerFailureCount: number;
  directoryLimitFailureCount: number;
  nativeEventCount: number;
  nativeChangeEventCount: number;
  nativeRenameEventCount: number;
  nativePathlessEventCount: number;
  nativeClassificationCount: number;
  nativeShallowScanCount: number;
  lastReconciliationDurationMs: number;
  maxReconciliationDurationMs: number;
}

export interface FileObserver {
  subscribe(
    directory: string,
    callback: FileObserverCallback,
    options?: FileObserverOptions,
  ): Promise<FileObserverSubscription>;
  setFocusTier?(directory: string, tier: FocusTier): Promise<void>;
  setFocusedDirectory?(directory: string | null): Promise<void>;
  getDiagnostics(): FileObserverDiagnostics;
  close(): Promise<void>;
}

export type SubscribeToFileChanges = FileObserver["subscribe"];

export interface CreateFileObserverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nativeEngine?: NativeWorkspaceEngine;
}

export function createFileObserver(options: CreateFileObserverOptions = {}): FileObserver {
  const platform = options.platform ?? process.platform;
  const paths = createObserverPaths(platform);

  if (platform === "darwin") {
    const addon = options.nativeEngine
      ? null
      : tryResolveNativeEngineAddon({ platform, env: options.env });
    if (options.nativeEngine || addon) {
      let ownedEngine: NativeWorkspaceEngine | null = null;
      const getEngine = (): NativeWorkspaceEngine => {
        if (options.nativeEngine) {
          return options.nativeEngine;
        }
        ownedEngine ??= new NativeWorkspaceEngine({ addon: addon ?? undefined });
        return ownedEngine;
      };
      return new FileObserverService((host) => createNativeEngineBackend(host, getEngine), paths, {
        getEnginePendingEventCount: () => {
          const engine = options.nativeEngine ?? ownedEngine;
          return engine ? engine.getDiagnostics().pendingEventCount : 0;
        },
        onClose: async () => {
          if (ownedEngine) {
            const closing = ownedEngine;
            ownedEngine = null;
            await closing.close();
          }
        },
      });
    }
  }

  const createBackend: CreateObservationBackend =
    platform === "darwin" || platform === "win32"
      ? (host) => createNativeRecursiveBackend(host, paths)
      : (host) => createLinuxBackend(host, paths);
  return new FileObserverService(createBackend, paths);
}
