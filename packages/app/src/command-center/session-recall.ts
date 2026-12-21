import { useEffect, useRef, useState } from "react";
import type { SessionRecallHit } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  joinSubtitleParts,
  type CommandCenterWorkspaceRecall,
  type CommandCenterWorkspaceResult,
} from "./results";

export const SESSION_RECALL_DEBOUNCE_MS = 160;
export const SESSION_RECALL_MIN_CHARS = 2;
export const SESSION_RECALL_LIMIT = 20;

export interface HostSessionRecallHit {
  serverId: string;
  serverName: string | null;
  hit: SessionRecallHit;
}

export interface OpenRecallAgentInput {
  serverId: string;
  agentId: string;
  workspaceId: string | null;
  archived: boolean;
  matchSeq: number | null;
}

export function shouldSearchSessionRecall(query: string): boolean {
  return query.replace(/\s+/g, "").length >= SESSION_RECALL_MIN_CHARS;
}

function toWorkspaceRecall(hit: SessionRecallHit): CommandCenterWorkspaceRecall {
  return {
    agentId: hit.agentId,
    matchSource: hit.matchSource,
    snippet: hit.snippet,
    matchSeq: hit.matchSeq,
    recap: hit.recap,
    topics: hit.topics,
    updatedAt: hit.updatedAt,
  };
}

function parseIsoDate(value: string): Date | null {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp);
}

function recallHitKey(serverId: string, hit: SessionRecallHit): string {
  return hit.workspaceId ? `workspace:${serverId}:${hit.workspaceId}` : `recall:${serverId}:${hit.agentId}`;
}

export interface MergeSessionRecallInput {
  rankedWorkspaces: readonly CommandCenterWorkspaceResult[];
  allWorkspaces: readonly CommandCenterWorkspaceResult[];
  recallHits: readonly HostSessionRecallHit[];
  showHost: boolean;
  openRecallAgent: (input: OpenRecallAgentInput) => void;
}

export interface MergeSessionRecallResult {
  enrichedWorkspaces: CommandCenterWorkspaceResult[];
  deepRecallRows: CommandCenterWorkspaceResult[];
}

/**
 * Blend daemon session recall hits with locally ranked workspace rows without duplicating
 * any workspace ID. Already-ranked rows receive recall metadata in place; remaining hits
 * become deep-recall rows using known workspace metadata when available.
 */
export function mergeSessionRecallWithWorkspaces({
  rankedWorkspaces,
  allWorkspaces,
  recallHits,
  showHost,
  openRecallAgent,
}: MergeSessionRecallInput): MergeSessionRecallResult {
  if (recallHits.length === 0) {
    return {
      enrichedWorkspaces: [...rankedWorkspaces],
      deepRecallRows: [],
    };
  }

  const dedupedHits: Array<{ key: string; entry: HostSessionRecallHit }> = [];
  const hitByKey = new Map<string, HostSessionRecallHit>();
  for (const entry of recallHits) {
    const key = recallHitKey(entry.serverId, entry.hit);
    if (hitByKey.has(key)) continue;
    hitByKey.set(key, entry);
    dedupedHits.push({ key, entry });
  }

  const knownById = new Map<string, CommandCenterWorkspaceResult>();
  for (const workspace of allWorkspaces) {
    if (!knownById.has(workspace.id)) {
      knownById.set(workspace.id, workspace);
    }
  }

  const consumedKeys = new Set<string>();
  const enrichedWorkspaces = rankedWorkspaces.map((row) => {
    const matched = hitByKey.get(row.id);
    if (!matched) return row;
    consumedKeys.add(row.id);
    const { hit } = matched;
    const recall = toWorkspaceRecall(hit);
    const run =
      hit.matchSeq !== null
        ? () =>
            openRecallAgent({
              serverId: row.serverId,
              agentId: hit.agentId,
              workspaceId: row.workspaceId,
              archived: row.archived,
              matchSeq: hit.matchSeq,
            })
        : row.run;
    return {
      ...row,
      recall,
      run,
    };
  });

  const deepRecallRows: CommandCenterWorkspaceResult[] = [];
  for (const { key, entry } of dedupedHits) {
    if (consumedKeys.has(key)) continue;
    const { serverId, serverName, hit } = entry;
    const recall = toWorkspaceRecall(hit);
    const existing = knownById.get(key);
    const run = () =>
      openRecallAgent({
        serverId,
        agentId: hit.agentId,
        workspaceId: existing?.workspaceId ?? hit.workspaceId,
        archived: existing?.archived ?? hit.archived,
        matchSeq: hit.matchSeq,
      });

    if (existing) {
      deepRecallRows.push({
        ...existing,
        recall,
        run,
      });
      continue;
    }

    const title = hit.title?.trim() || hit.workspaceName?.trim() || hit.agentId;
    const projectName = hit.projectName ?? hit.workspaceName ?? title;
    const subtitle = joinSubtitleParts([
      showHost ? serverName : null,
      hit.projectName,
      hit.workspaceName && hit.workspaceName !== title ? hit.workspaceName : null,
    ]);

    deepRecallRows.push({
      kind: "workspace",
      id: key,
      title,
      subtitle,
      serverId,
      workspaceId: hit.workspaceId ?? hit.agentId,
      project: {
        viewKey: `recall:${serverId}:${projectName}`,
        name: projectName,
        iconDataUri: null,
      },
      changeRequestNumber: null,
      activityAt: parseIsoDate(hit.updatedAt),
      agents: [],
      matchedAgent: null,
      recall,
      archived: hit.archived,
      background: false,
      run,
      openAgent: (agentId) =>
        openRecallAgent({
          serverId,
          agentId,
          workspaceId: hit.workspaceId,
          archived: hit.archived,
          matchSeq: hit.matchSeq,
        }),
    });
  }

  return { enrichedWorkspaces, deepRecallRows };
}

interface SessionRecallState {
  hits: readonly HostSessionRecallHit[];
  loading: boolean;
}

const EMPTY_RECALL_STATE: SessionRecallState = {
  hits: [],
  loading: false,
};

export interface SessionRecallHost {
  serverId: string;
  label: string;
}

/**
 * Debounced (160ms), sequence-guarded session recall search across connected hosts.
 * Only activates when the query has at least 2 non-whitespace characters.
 */
export function useSessionRecallSearch(input: {
  enabled: boolean;
  query: string;
  hosts: readonly SessionRecallHost[];
}): SessionRecallState {
  const [state, setState] = useState<SessionRecallState>(EMPTY_RECALL_STATE);
  const sequenceRef = useRef(0);
  const hostsRef = useRef(input.hosts);
  hostsRef.current = input.hosts;
  const hostSignature = input.hosts.map((host) => `${host.serverId}:${host.label}`).join("\0");
  const trimmed = input.query.trim();
  const active = input.enabled && shouldSearchSessionRecall(trimmed);

  useEffect(() => {
    const requestSeq = ++sequenceRef.current;
    if (!active) {
      setState(EMPTY_RECALL_STATE);
      return;
    }

    const controller = new AbortController();
    setState((previous) => ({
      hits: previous.hits,
      loading: true,
    }));

    const timer = setTimeout(() => {
      const store = getHostRuntimeStore();
      const targets = hostsRef.current
        .map((host) => ({
          host,
          client: store.getClient(host.serverId),
        }))
        .filter(
          (
            item,
          ): item is {
            host: SessionRecallHost;
            client: NonNullable<ReturnType<typeof store.getClient>>;
          } => Boolean(item.client && typeof item.client.searchSessionRecall === "function"),
        );

      if (targets.length === 0) {
        if (requestSeq === sequenceRef.current && !controller.signal.aborted) {
          setState(EMPTY_RECALL_STATE);
        }
        return;
      }

      void Promise.allSettled(
        targets.map(async ({ host, client }) => {
          const response = await client.searchSessionRecall({
            query: trimmed,
            limit: SESSION_RECALL_LIMIT,
            includeArchived: true,
            signal: controller.signal,
          });
          return response.hits.map<HostSessionRecallHit>((hit) => ({
            serverId: host.serverId,
            serverName: host.label,
            hit,
          }));
        }),
      ).then((settled) => {
        if (requestSeq !== sequenceRef.current || controller.signal.aborted) {
          return;
        }
        const combined: HostSessionRecallHit[] = [];
        for (const result of settled) {
          if (result.status === "fulfilled") {
            combined.push(...result.value);
          }
        }
        setState({
          hits: combined,
          loading: false,
        });
      });
    }, SESSION_RECALL_DEBOUNCE_MS);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, hostSignature, trimmed]);

  return active ? state : EMPTY_RECALL_STATE;
}
