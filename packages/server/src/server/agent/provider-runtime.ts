import { join } from "node:path";
import type { Logger } from "pino";

import {
  ProviderSnapshotManager,
  type ProviderSnapshotManagerOptions,
} from "./provider-snapshot-manager.js";
import { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { PaseoToolCatalog } from "./tools/types.js";
import {
  createWarmProviderPool,
  type WarmPoolConfig,
  type WarmProviderPool,
} from "./warm-pool/warm-provider-pool.js";

export interface AgentProviderRuntime {
  snapshotManager: ProviderSnapshotManager;
  warmPool: WarmProviderPool;
  setPaseoToolCatalogFactory(factory: (() => Pick<PaseoToolCatalog, "tools">) | null): void;
  shutdown(): Promise<void>;
}

interface CreateAgentProviderRuntimeOptions {
  paseoHome: string;
  logger: Logger;
  warmPool?: WarmPoolConfig;
  snapshotManager: Omit<ProviderSnapshotManagerOptions, "logger" | "openCodeBridge" | "warmPool">;
}

export async function createAgentProviderRuntime(
  options: CreateAgentProviderRuntimeOptions,
): Promise<AgentProviderRuntime> {
  const configuredPort =
    options.snapshotManager.runtimeSettings?.opencode?.env?.PASEO_OPENCODE_BRIDGE_PORT;
  const port = configuredPort === undefined ? undefined : Number(configuredPort);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    throw new Error("PASEO_OPENCODE_BRIDGE_PORT must be an integer between 1 and 65535");
  const bridge = new OpenCodeBridge({ paseoHome: options.paseoHome, logger: options.logger, port });
  const warmPool = createWarmProviderPool({
    enabled: options.warmPool?.enabled ?? true,
    providers: options.warmPool?.providers,
    logger: options.logger.child({ module: "warm-provider-pool" }),
  });
  try {
    await bridge.start();
    const snapshotManager = new ProviderSnapshotManager({
      catalogCachePath: join(options.paseoHome, "cache", "provider-catalogs.json"),
      ...options.snapshotManager,
      logger: options.logger.child({ module: "provider-snapshot-manager" }),
      openCodeBridge: bridge,
      warmPool,
    });
    let shutdownPromise: Promise<void> | null = null;
    return {
      snapshotManager,
      warmPool,
      setPaseoToolCatalogFactory: (factory) => bridge.setManifestCatalogFactory(factory),
      shutdown: () => {
        shutdownPromise ??= shutdownProviderRuntime(snapshotManager, warmPool, bridge);
        return shutdownPromise;
      },
    };
  } catch (error) {
    await warmPool.shutdown().catch(() => undefined);
    await bridge.close().catch(() => undefined);
    throw error;
  }
}

async function shutdownProviderRuntime(
  snapshotManager: ProviderSnapshotManager,
  warmPool: WarmProviderPool,
  bridge: OpenCodeBridge,
): Promise<void> {
  try {
    await Promise.all([warmPool.shutdown(), snapshotManager.shutdown()]);
  } finally {
    await bridge.close();
  }
}
