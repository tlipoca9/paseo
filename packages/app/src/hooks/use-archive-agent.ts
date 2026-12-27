import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useCallback, useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type MutationOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import { agentHistoryQueryKey, allAgentHistoryQueryRootKey } from "./agent-history-query-key";

export const ARCHIVE_AGENT_PENDING_QUERY_KEY = ["archive-agent-pending"] as const;
const EMPTY_PENDING_ARCHIVE_AGENT_IDS = new Set<string>();

export interface ArchiveAgentInput {
  serverId: string;
  agentId: string;
}

export interface ArchiveAgentOptions {
  invalidateQueries?: boolean;
}

export type ArchiveAgentPendingState = Record<string, true>;

interface SetAgentArchivingInput extends ArchiveAgentInput {
  queryClient: QueryClient;
  isArchiving: boolean;
}

interface IsAgentArchivingInput extends ArchiveAgentInput {
  queryClient: QueryClient;
}

export interface AgentsListQueryData {
  entries?: Array<{ agent?: { id?: string | null } | null } | null>;
}

export interface AgentHistoryQueryAgent {
  id?: string | null;
  serverId?: string | null;
  archivedAt?: Date | null;
}

export interface AgentHistoryQueryPage {
  agents?: AgentHistoryQueryAgent[];
}

export interface AgentHistoryQueryData {
  pages?: AgentHistoryQueryPage[];
}

export function toArchiveKey(input: ArchiveAgentInput): string {
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId) {
    return "";
  }
  return `${serverId}:${agentId}`;
}

export function readPendingState(queryClient: QueryClient): ArchiveAgentPendingState {
  return queryClient.getQueryData<ArchiveAgentPendingState>(ARCHIVE_AGENT_PENDING_QUERY_KEY) ?? {};
}

export function selectPendingArchiveAgentIds(
  pendingState: ArchiveAgentPendingState,
  serverId: string,
): ReadonlySet<string> {
  const normalizedServerId = serverId.trim();
  if (!normalizedServerId) {
    return EMPTY_PENDING_ARCHIVE_AGENT_IDS;
  }

  const prefix = `${normalizedServerId}:`;
  let agentIds: string[] | null = null;
  for (const key of Object.keys(pendingState)) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const agentId = key.slice(prefix.length);
    if (!agentId) {
      continue;
    }
    agentIds ??= [];
    agentIds.push(agentId);
  }

  if (!agentIds || agentIds.length === 0) {
    return EMPTY_PENDING_ARCHIVE_AGENT_IDS;
  }
  return new Set(agentIds);
}

export function setAgentArchiving(input: SetAgentArchivingInput): void {
  const key = toArchiveKey(input);
  if (!key) {
    return;
  }

  input.queryClient.setQueryData<ArchiveAgentPendingState>(
    ARCHIVE_AGENT_PENDING_QUERY_KEY,
    (current) => {
      const state = current ?? {};
      if (input.isArchiving) {
        if (state[key]) {
          return state;
        }
        return { ...state, [key]: true };
      }

      if (!state[key]) {
        return state;
      }

      const next = { ...state };
      delete next[key];
      return next;
    },
  );
}

export function isAgentArchiving(input: IsAgentArchivingInput): boolean {
  const key = toArchiveKey(input);
  if (!key) {
    return false;
  }
  return readPendingState(input.queryClient)[key] ?? false;
}

export function removeAgentFromListPayload<T extends AgentsListQueryData | undefined>(
  payload: T,
  agentId: string,
): T {
  if (!payload || !Array.isArray(payload.entries) || !agentId) {
    return payload;
  }
  const filtered = payload.entries.filter((entry) => entry?.agent?.id !== agentId);
  if (filtered.length === payload.entries.length) {
    return payload;
  }
  return {
    ...payload,
    entries: filtered,
  } as T;
}

export function removeAgentFromCachedLists(
  queryClient: QueryClient,
  input: ArchiveAgentInput,
): void {
  const agentId = input.agentId.trim();
  if (!agentId) {
    return;
  }

  queryClient.setQueryData<AgentsListQueryData | undefined>(
    ["sidebarAgentsList", input.serverId],
    (current) => removeAgentFromListPayload(current, agentId),
  );
  queryClient.setQueryData<AgentsListQueryData | undefined>(
    ["allAgents", input.serverId],
    (current) => removeAgentFromListPayload(current, agentId),
  );
}

export function markAgentArchivedInHistoryPayload<T extends AgentHistoryQueryData | undefined>(
  payload: T,
  input: ArchiveAgentInput & { archivedAt: string },
): T {
  if (!payload || !Array.isArray(payload.pages) || !input.agentId) {
    return payload;
  }

  const archivedAt = new Date(input.archivedAt);
  if (Number.isNaN(archivedAt.getTime())) {
    return payload;
  }

  let changed = false;
  const pages = payload.pages.map((page) => {
    if (!Array.isArray(page.agents)) {
      return page;
    }

    let pageChanged = false;
    const agents = page.agents.map((agent) => {
      if (
        agent.id !== input.agentId ||
        (agent.serverId != null && agent.serverId !== input.serverId)
      ) {
        return agent;
      }
      pageChanged = true;
      changed = true;
      return {
        ...agent,
        archivedAt,
      };
    });

    return pageChanged ? { ...page, agents } : page;
  });

  return changed ? ({ ...payload, pages } as T) : payload;
}

export function markAgentArchivedInHistoryCache(
  queryClient: QueryClient,
  input: ArchiveAgentInput & { archivedAt: string },
): void {
  queryClient.setQueryData<AgentHistoryQueryData | undefined>(
    agentHistoryQueryKey(input.serverId),
    (current) => markAgentArchivedInHistoryPayload(current, input),
  );
  queryClient.setQueriesData<AgentHistoryQueryData | undefined>(
    { queryKey: allAgentHistoryQueryRootKey() },
    (current) => markAgentArchivedInHistoryPayload(current, input),
  );
}

export function clearArchiveAgentPending(input: IsAgentArchivingInput): void {
  setAgentArchiving({
    ...input,
    isArchiving: false,
  });
}

export interface ArchivedAgentCloseResult {
  agentId: string;
  archivedAt: string;
}

interface CapturedAgentListEntry {
  index: number;
  entry: NonNullable<AgentsListQueryData["entries"]>[number];
}

interface CapturedHistoryArchivedAt {
  queryKey: QueryKey;
  prevArchivedAt: Date | null | undefined;
}

interface ArchiveAgentMutationContext {
  agent: ReturnType<typeof getStoredAgentSnapshot>;
  sidebarEntry: CapturedAgentListEntry | null;
  allAgentsEntry: CapturedAgentListEntry | null;
  historyPrevArchivedAt: CapturedHistoryArchivedAt[];
}

function getStoredAgentSnapshot(input: ArchiveAgentInput) {
  return useSessionStore.getState().sessions[input.serverId]?.agents.get(input.agentId);
}

function restoreAgentSnapshot(
  input: ArchiveAgentInput & { agent: ReturnType<typeof getStoredAgentSnapshot> },
): void {
  getHostRuntimeStore().restoreAgentSnapshot(input.serverId, input.agentId, input.agent);
}

function captureAgentFromListPayload(
  payload: AgentsListQueryData | undefined,
  agentId: string,
): CapturedAgentListEntry | null {
  const trimmedAgentId = agentId.trim();
  if (!payload || !Array.isArray(payload.entries) || !trimmedAgentId) {
    return null;
  }

  const index = payload.entries.findIndex((entry) => entry?.agent?.id === trimmedAgentId);
  if (index < 0) {
    return null;
  }

  return {
    index,
    entry: payload.entries[index],
  };
}

export function restoreAgentInListPayload<T extends AgentsListQueryData | undefined>(
  payload: T,
  agentId: string,
  captured: CapturedAgentListEntry | null,
): T {
  const trimmedAgentId = agentId.trim();
  if (!captured || !payload || !Array.isArray(payload.entries) || !trimmedAgentId) {
    return payload;
  }

  if (payload.entries.some((entry) => entry?.agent?.id === trimmedAgentId)) {
    return payload;
  }

  const insertIndex = Math.max(0, Math.min(captured.index, payload.entries.length));
  const entries = [...payload.entries];
  entries.splice(insertIndex, 0, captured.entry);
  return {
    ...payload,
    entries,
  } as T;
}

function findAgentArchivedAtInHistoryPayload(
  payload: AgentHistoryQueryData | undefined,
  input: ArchiveAgentInput,
): { found: true; archivedAt: Date | null | undefined } | { found: false } {
  if (!payload || !Array.isArray(payload.pages) || !input.agentId) {
    return { found: false };
  }

  for (const page of payload.pages) {
    if (!Array.isArray(page.agents)) {
      continue;
    }

    for (const agent of page.agents) {
      if (
        agent.id === input.agentId &&
        (agent.serverId == null || agent.serverId === input.serverId)
      ) {
        return { found: true, archivedAt: agent.archivedAt };
      }
    }
  }

  return { found: false };
}

function captureAgentHistoryArchivedAt(
  queryClient: QueryClient,
  input: ArchiveAgentInput,
): CapturedHistoryArchivedAt[] {
  const captured: CapturedHistoryArchivedAt[] = [];
  const serverHistoryKey = agentHistoryQueryKey(input.serverId);
  const serverHistory = queryClient.getQueryData<AgentHistoryQueryData | undefined>(
    serverHistoryKey,
  );
  const serverMatch = findAgentArchivedAtInHistoryPayload(serverHistory, input);
  if (serverMatch.found) {
    captured.push({
      queryKey: serverHistoryKey,
      prevArchivedAt: serverMatch.archivedAt,
    });
  }

  const allHistoryQueries = queryClient.getQueriesData<AgentHistoryQueryData | undefined>({
    queryKey: allAgentHistoryQueryRootKey(),
  });
  for (const [queryKey, payload] of allHistoryQueries) {
    const match = findAgentArchivedAtInHistoryPayload(payload, input);
    if (match.found) {
      captured.push({
        queryKey,
        prevArchivedAt: match.archivedAt,
      });
    }
  }

  return captured;
}

export function restoreAgentArchivedAtInHistoryPayload<T extends AgentHistoryQueryData | undefined>(
  payload: T,
  input: ArchiveAgentInput & { prevArchivedAt: Date | null | undefined },
): T {
  if (!payload || !Array.isArray(payload.pages) || !input.agentId) {
    return payload;
  }

  let changed = false;
  const pages = payload.pages.map((page) => {
    if (!Array.isArray(page.agents)) {
      return page;
    }

    let pageChanged = false;
    const agents = page.agents.map((agent) => {
      if (
        agent.id !== input.agentId ||
        (agent.serverId != null && agent.serverId !== input.serverId)
      ) {
        return agent;
      }
      pageChanged = true;
      changed = true;
      return {
        ...agent,
        archivedAt: input.prevArchivedAt,
      };
    });

    return pageChanged ? { ...page, agents } : page;
  });

  return changed ? ({ ...payload, pages } as T) : payload;
}

export function invalidateArchivedAgentQueries(
  queryClient: QueryClient,
  serverIds: Iterable<string>,
): void {
  const uniqueServerIds = new Set<string>();
  for (const serverId of serverIds) {
    const normalized = serverId.trim();
    if (normalized) {
      uniqueServerIds.add(normalized);
    }
  }

  if (uniqueServerIds.size === 0) {
    return;
  }

  for (const serverId of uniqueServerIds) {
    void queryClient.invalidateQueries({
      queryKey: ["sidebarAgentsList", serverId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["allAgents", serverId],
    });
    void queryClient.invalidateQueries({
      queryKey: agentHistoryQueryKey(serverId),
    });
  }

  void queryClient.invalidateQueries({
    queryKey: allAgentHistoryQueryRootKey(),
  });
}

function markAgentArchivedInStore(input: ArchiveAgentInput & { archivedAt: string }): void {
  const archivedAt = new Date(input.archivedAt);
  if (Number.isNaN(archivedAt.getTime())) {
    return;
  }

  getHostRuntimeStore().archiveAgentSnapshot(
    input.serverId,
    input.agentId,
    archivedAt.toISOString(),
  );
}

interface ApplyArchivedAgentCloseResultsInput {
  queryClient: QueryClient;
  serverId: string;
  results: ArchivedAgentCloseResult[];
  invalidateQueries?: boolean;
}

export function applyArchivedAgentCloseResults(input: ApplyArchivedAgentCloseResultsInput): void {
  if (input.results.length === 0) {
    return;
  }

  for (const result of input.results) {
    markAgentArchivedInStore({
      serverId: input.serverId,
      agentId: result.agentId,
      archivedAt: result.archivedAt,
    });
    removeAgentFromCachedLists(input.queryClient, {
      serverId: input.serverId,
      agentId: result.agentId,
    });
    markAgentArchivedInHistoryCache(input.queryClient, {
      serverId: input.serverId,
      agentId: result.agentId,
      archivedAt: result.archivedAt,
    });
  }

  if (input.invalidateQueries ?? true) {
    invalidateArchivedAgentQueries(input.queryClient, [input.serverId]);
  }
}

function useArchiveAgentPendingQuery() {
  return useQuery({
    queryKey: ARCHIVE_AGENT_PENDING_QUERY_KEY,
    queryFn: async (): Promise<ArchiveAgentPendingState> => ({}),
    initialData: {} as ArchiveAgentPendingState,
    staleTime: Infinity,
    gcTime: Infinity,
  });
}

export function usePendingArchiveAgentKeys(): ReadonlySet<string> {
  const pendingQuery = useArchiveAgentPendingQuery();
  return useMemo(() => new Set(Object.keys(pendingQuery.data ?? {})), [pendingQuery.data]);
}

export function usePendingArchiveAgentIds(serverId: string): ReadonlySet<string> {
  const pendingQuery = useArchiveAgentPendingQuery();
  return useMemo(
    () => selectPendingArchiveAgentIds(pendingQuery.data ?? {}, serverId),
    [pendingQuery.data, serverId],
  );
}

/**
 * Archives an agent: hides it right away, then asks the daemon, and puts it back if that fails.
 */
export async function archiveAgent(
  queryClient: QueryClient,
  input: ArchiveAgentInput,
  options?: ArchiveAgentOptions,
): Promise<void> {
  const shouldInvalidateQueries = options?.invalidateQueries ?? true;
  const mutationOptions: MutationOptions<
    { archivedAt: string },
    Error,
    ArchiveAgentInput,
    ArchiveAgentMutationContext
  > = {
    mutationFn: async (variables) => {
      const client = useSessionStore.getState().sessions[variables.serverId]?.client ?? null;
      if (!client) {
        throw new Error(i18n.t("common.errors.daemonClientUnavailable"));
      }
      return await client.archiveAgent(variables.agentId);
    },
    onMutate: (variables) => {
      const context: ArchiveAgentMutationContext = {
        agent: getStoredAgentSnapshot(variables),
        sidebarEntry: captureAgentFromListPayload(
          queryClient.getQueryData<AgentsListQueryData | undefined>([
            "sidebarAgentsList",
            variables.serverId,
          ]),
          variables.agentId,
        ),
        allAgentsEntry: captureAgentFromListPayload(
          queryClient.getQueryData<AgentsListQueryData | undefined>([
            "allAgents",
            variables.serverId,
          ]),
          variables.agentId,
        ),
        historyPrevArchivedAt: captureAgentHistoryArchivedAt(queryClient, variables),
      };
      const archivedAt = new Date().toISOString();

      applyArchivedAgentCloseResults({
        queryClient,
        serverId: variables.serverId,
        results: [{ agentId: variables.agentId, archivedAt }],
        invalidateQueries: false,
      });
      setAgentArchiving({
        queryClient,
        serverId: variables.serverId,
        agentId: variables.agentId,
        isArchiving: true,
      });
      return context;
    },
    onSuccess: (result, variables) => {
      markAgentArchivedInStore({
        serverId: variables.serverId,
        agentId: variables.agentId,
        archivedAt: result.archivedAt,
      });
    },
    onError: (_error, variables, context) => {
      if (!context) {
        return;
      }
      restoreAgentSnapshot({
        serverId: variables.serverId,
        agentId: variables.agentId,
        agent: context.agent,
      });
      if (context.sidebarEntry) {
        queryClient.setQueryData<AgentsListQueryData | undefined>(
          ["sidebarAgentsList", variables.serverId],
          (current) => restoreAgentInListPayload(current, variables.agentId, context.sidebarEntry),
        );
      }
      if (context.allAgentsEntry) {
        queryClient.setQueryData<AgentsListQueryData | undefined>(
          ["allAgents", variables.serverId],
          (current) =>
            restoreAgentInListPayload(current, variables.agentId, context.allAgentsEntry),
        );
      }
      for (const { queryKey, prevArchivedAt } of context.historyPrevArchivedAt) {
        queryClient.setQueryData<AgentHistoryQueryData | undefined>(queryKey, (current) =>
          restoreAgentArchivedAtInHistoryPayload(current, {
            serverId: variables.serverId,
            agentId: variables.agentId,
            prevArchivedAt,
          }),
        );
      }
    },
    onSettled: (_result, _error, variables) => {
      clearArchiveAgentPending({
        queryClient,
        serverId: variables.serverId,
        agentId: variables.agentId,
      });
      if (shouldInvalidateQueries) {
        invalidateArchivedAgentQueries(queryClient, [variables.serverId]);
      }
    },
  };
  await queryClient.getMutationCache().build(queryClient, mutationOptions).execute(input);
}

export function useArchiveAgent() {
  const queryClient = useQueryClient();
  const pendingQuery = useArchiveAgentPendingQuery();

  const archive = useCallback(
    (input: ArchiveAgentInput, options?: ArchiveAgentOptions): Promise<void> =>
      archiveAgent(queryClient, input, options),
    [queryClient],
  );

  const isArchivingAgent = useCallback(
    (input: ArchiveAgentInput): boolean => {
      const key = toArchiveKey(input);
      if (!key) {
        return false;
      }
      return (pendingQuery.data ?? {})[key] ?? false;
    },
    [pendingQuery.data],
  );

  return {
    archiveAgent: archive,
    isArchivingAgent,
  };
}
