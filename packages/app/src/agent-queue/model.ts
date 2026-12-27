import {
  AgentQueueCollection,
  type PaseoAgentQueueItem,
  type PaseoAgentQueueReorderResult,
  type SyncStatus,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import {
  createHostSyncStore,
  type HostSyncConnection,
  hostRuntimeSyncHost,
  type SyncClient,
} from "@/sync";
import {
  optimisticPromoteAgentQueueItem,
  optimisticRemoveAgentQueueItem,
  optimisticReorderAgentQueue,
} from "./overlays";

type AgentQueueClient = SyncClient &
  Pick<DaemonClient, "withdrawAgentQueueItem" | "promoteAgentQueueItem" | "reorderAgentQueue">;

export interface AgentQueueSnapshot {
  status: SyncStatus;
  /** The host waits for Send now or the next prompt before it sends these. */
  held: boolean;
  /** Admission order. The first row is sent next. */
  items: readonly PaseoAgentQueueItem[];
  /** Rows with a command or optimistic enqueue in flight. */
  busy: ReadonlySet<string>;
  /** True when the connected host advertises queue reordering support. */
  canReorder: boolean;
}

/**
 * One agent's queue as the host holds it, with optimistic overlays for in-flight queue commands.
 */
export function createAgentQueueModel({
  serverId,
  agentId,
  initialActive,
  host = hostRuntimeSyncHost(serverId),
}: {
  serverId: string;
  agentId: string;
  initialActive?: boolean;
  host?: HostSyncConnection<AgentQueueClient>;
}) {
  const store = createHostSyncStore({
    host,
    resource: AgentQueueCollection,
    args: { agentId },
    // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
    feature: "agentMessageQueue",
    active: initialActive,
  });
  let busy: ReadonlySet<string> = new Set();
  let reorderTail: Promise<void> = Promise.resolve();
  let view: {
    source: unknown;
    busy: ReadonlySet<string>;
    canReorder: boolean;
    snapshot: AgentQueueSnapshot;
  } | null = null;
  const listeners = new Set<() => void>();
  let unsubscribeHost: (() => void) | null = null;
  let lastCanReorder = false;

  const readCanReorder = (): boolean =>
    host.getClient()?.getLastServerInfoMessage()?.features?.agentMessageQueueReorder === true;

  const getSnapshot = (): AgentQueueSnapshot => {
    const source = store.getSnapshot();
    const canReorder = readCanReorder();
    if (view?.source !== source || view.busy !== busy || view.canReorder !== canReorder) {
      view = {
        source,
        busy,
        canReorder,
        snapshot: {
          status: source.status,
          held: source.data?.meta.held ?? false,
          items: source.data?.items ?? [],
          busy: mergeSets(busy, source.pending),
          canReorder,
        },
      };
    }
    return view.snapshot;
  };
  const changed = () => {
    view = null;
    for (const listener of listeners) listener();
  };
  const handleHostChange = () => {
    const nextCanReorder = readCanReorder();
    if (nextCanReorder === lastCanReorder) return;
    lastCanReorder = nextCanReorder;
    changed();
  };

  const connected = (): AgentQueueClient => {
    const client = host.getClient();
    if (!client?.getLastServerInfoMessage()) throw new Error("Host disconnected");
    return client;
  };

  /** Runs one command per row at a time. Returns null when the row cannot take one. */
  const command = async <T>(
    messageId: string,
    run: (client: AgentQueueClient) => Promise<T>,
  ): Promise<T | null> => {
    const snapshot = getSnapshot();
    const row = snapshot.items.find((entry) => entry.id === messageId);
    if (!row || row.state === "dispatching" || snapshot.busy.has(messageId)) return null;
    const client = connected();
    busy = new Set(busy).add(messageId);
    changed();
    try {
      return await run(client);
    } finally {
      const next = new Set(busy);
      next.delete(messageId);
      busy = next;
      changed();
    }
  };

  return {
    getSnapshot,
    subscribe(listener: () => void) {
      if (listeners.size === 0) {
        lastCanReorder = readCanReorder();
        unsubscribeHost = host.subscribe(handleHostChange);
      }
      listeners.add(listener);
      const unsubscribe = store.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
        if (listeners.size === 0) {
          unsubscribeHost?.();
          unsubscribeHost = null;
        }
      };
    },
    setActive: store.setActive,
    retry: store.retry,
    withdraw: (messageId: string, options?: { optimistic?: boolean }) =>
      command(messageId, async (client) => {
        if (options?.optimistic) {
          const overlay = optimisticRemoveAgentQueueItem(client, agentId, messageId);
          try {
            const result = await client.withdrawAgentQueueItem(agentId, messageId);
            if (result.withdrawn) overlay.commit();
            else overlay.rollback();
            return result;
          } catch (error) {
            overlay.rollback();
            throw error;
          }
        }
        const result = await client.withdrawAgentQueueItem(agentId, messageId);
        // The host confirmed the removal. Hide the row now so it is not pressable again
        // between this answer and the next update.
        if (result.withdrawn) optimisticRemoveAgentQueueItem(client, agentId, messageId).commit();
        return result;
      }),
    promote: (messageId: string, activeTurnBehavior: ActiveTurnBehavior) =>
      command(messageId, async (client) => {
        const overlay = optimisticPromoteAgentQueueItem(client, agentId, messageId);
        try {
          const result = await client.promoteAgentQueueItem(agentId, messageId, activeTurnBehavior);
          if (result.promoted) overlay.commit();
          else overlay.rollback();
          return result;
        } catch (error) {
          overlay.rollback();
          throw error;
        }
      }),
    reorder: (orderedIds: readonly string[]): Promise<PaseoAgentQueueReorderResult | null> => {
      const snapshot = getSnapshot();
      if (!snapshot.canReorder || orderedIds.length === 0) return Promise.resolve(null);
      const client = connected();
      const ids = [...orderedIds];
      const overlay = optimisticReorderAgentQueue(client, agentId, ids);
      const run = reorderTail.then(async (): Promise<PaseoAgentQueueReorderResult> => {
        try {
          const result = await client.reorderAgentQueue(agentId, ids);
          if (result.reordered) overlay.commit();
          else overlay.rollback();
          return result;
        } catch (error) {
          overlay.rollback();
          throw error;
        }
      });
      reorderTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

function mergeSets(left: ReadonlySet<string>, right: ReadonlySet<string>): ReadonlySet<string> {
  if (left.size === 0) return right;
  if (right.size === 0) return left;
  const merged = new Set(left);
  for (const value of right) merged.add(value);
  return merged;
}

export type AgentQueueModel = ReturnType<typeof createAgentQueueModel>;
