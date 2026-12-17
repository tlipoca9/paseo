import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { useTranslation } from "react-i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/shallow";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  agentCommandsQueryKey,
  agentCommandQueryPolicy,
  type AgentCommandsDraftConfig,
} from "./cache";

const REFRESH_POLL_INTERVAL_MS = 1_000;
const MAX_REFRESH_POLL_ATTEMPTS = 20;

// Tracks query keys whose last daemon response reported a cold background probe (`refreshing: true`
// with no commands yet) so an empty transient response is never held fresh for the 10-minute TTL
// across unmounts or panel switches.
const refreshingCommandQueryAttempts = new Map<string, number>();

export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: string;
}

export interface AgentCommandsFetchResult {
  commands: AgentSlashCommand[];
  refreshing: boolean;
}

export type DraftCommandConfig = AgentCommandsDraftConfig;

/** What a draft composer can list commands for, before an agent exists. */
export type DraftCommandTarget =
  | { status: "ready"; config: DraftCommandConfig }
  | { status: "needs-project" }
  | { status: "needs-provider" };

interface ListAgentCommandsOptions {
  agentId: string;
  draftConfig?: DraftCommandConfig;
}

export interface AgentCommandsClient {
  listCommands(options: ListAgentCommandsOptions): ReturnType<DaemonClient["listCommands"]>;
}

// COMPAT(dedupeListCommands): added in v0.17.0, remove after 2027-05-20 once daemon floor >= v0.17.0.
function dedupeSlashCommands(commands: readonly AgentSlashCommand[]): AgentSlashCommand[] {
  const seen = new Set<string>();
  const unique: AgentSlashCommand[] = [];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    unique.push(command);
  }
  return unique;
}

export async function fetchAgentCommandsDetailed(input: {
  client: AgentCommandsClient;
  agentId: string;
  draftConfig?: DraftCommandConfig;
}): Promise<AgentCommandsFetchResult> {
  const response = await input.client.listCommands({
    agentId: input.agentId,
    draftConfig: input.draftConfig,
  });
  if (response.error) throw new Error(response.error);
  return {
    commands: dedupeSlashCommands(response.commands as AgentSlashCommand[]),
    refreshing: response.refreshing === true,
  };
}

export async function fetchAgentCommands(input: {
  client: AgentCommandsClient;
  agentId: string;
  draftConfig?: DraftCommandConfig;
}): Promise<AgentSlashCommand[]> {
  const result = await fetchAgentCommandsDetailed(input);
  return result.commands;
}

interface UseAgentCommandsQueryOptions {
  serverId: string;
  agentId: string;
  enabled?: boolean;
  draftConfig?: DraftCommandConfig;
}

function updateCommandRefreshAttempt(
  queryKeyHash: string,
  result: AgentCommandsFetchResult,
): number {
  if (result.refreshing && result.commands.length === 0) {
    const nextAttempt = (refreshingCommandQueryAttempts.get(queryKeyHash) ?? 0) + 1;
    refreshingCommandQueryAttempts.set(queryKeyHash, nextAttempt);
    return nextAttempt;
  }
  refreshingCommandQueryAttempts.delete(queryKeyHash);
  return 0;
}

function useCommandCatalogRefreshState(queryKeyHash: string) {
  const [refreshAttempt, setRefreshAttempt] = useState(
    () => refreshingCommandQueryAttempts.get(queryKeyHash) ?? 0,
  );

  useEffect(() => {
    setRefreshAttempt(refreshingCommandQueryAttempts.get(queryKeyHash) ?? 0);
  }, [queryKeyHash]);

  const recordResult = useCallback(
    (result: AgentCommandsFetchResult) => {
      setRefreshAttempt(updateCommandRefreshAttempt(queryKeyHash, result));
    },
    [queryKeyHash],
  );

  const reset = useCallback(() => {
    refreshingCommandQueryAttempts.delete(queryKeyHash);
    setRefreshAttempt(0);
  }, [queryKeyHash]);

  const isBackendRefreshing = refreshAttempt > 0;
  const shouldPollRefresh = isBackendRefreshing && refreshAttempt <= MAX_REFRESH_POLL_ATTEMPTS;

  return {
    staleTimeMs: isBackendRefreshing ? 0 : agentCommandQueryPolicy.staleTime,
    refetchInterval: shouldPollRefresh ? REFRESH_POLL_INTERVAL_MS : (false as const),
    shouldPollRefresh,
    recordResult,
    reset,
  };
}

export function useAgentCommandsQuery({
  serverId,
  agentId,
  enabled = true,
  draftConfig,
}: UseAgentCommandsQueryOptions) {
  const { t } = useTranslation();
  const retainedPanelActive = useRetainedPanelActive();
  const queryEnabled = enabled && retainedPanelActive;
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { provider, cwd } = useSessionStore(
    useShallow((state) => {
      const agent =
        state.sessions[serverId]?.agents?.get(agentId) ??
        state.sessions[serverId]?.agentDetails?.get(agentId);
      return { provider: agent?.provider, cwd: agent?.cwd };
    }),
  );

  const queryKey = useMemo(
    () => agentCommandsQueryKey({ serverId, agentId, draftConfig }),
    [serverId, agentId, draftConfig],
  );
  const queryKeyHash = useMemo(() => JSON.stringify(queryKey), [queryKey]);
  const refresh = useCommandCatalogRefreshState(queryKeyHash);

  const queryClient = useQueryClient();
  const query = useFetchQuery({
    queryKey,
    queryFn: async () => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await fetchAgentCommandsDetailed({ client, agentId, draftConfig });
      refresh.recordResult(result);
      return result.commands;
    },
    enabled: queryEnabled && !!client && isConnected && (!!agentId || !!draftConfig),
    dataShape: "value",
    meta: {
      agentCommandProvider: draftConfig?.provider ?? provider,
      agentCommandCwd: draftConfig?.cwd ?? cwd,
    },
    ...agentCommandQueryPolicy,
    staleTimeMs: refresh.staleTimeMs,
    refetchInterval: refresh.refetchInterval,
    subscribed: queryEnabled,
    retry: 3,
    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 5000),
  });

  // isPending is true when the query has never run yet (no cached data and not fetching)
  // isLoading is true when fetching and no data yet, or while the daemon cold probe is still running
  const commands = query.data ?? [];
  const isLoading =
    query.isPending || query.isLoading || (refresh.shouldPollRefresh && commands.length === 0);

  // Reset rather than refetch: a refetch keeps the error status while it runs, and the menu
  // shows loading for the retry.
  const retry = useCallback(() => {
    refresh.reset();
    void queryClient.resetQueries({
      queryKey,
      exact: true,
    });
  }, [queryClient, queryKey, refresh]);

  return {
    commands,
    isLoading,
    isError: query.isError && query.data === undefined,
    error: query.error,
    retry,
  };
}
