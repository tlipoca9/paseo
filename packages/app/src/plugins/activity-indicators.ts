import { useMemo, useSyncExternalStore } from "react";
import type {
  PluginActivityIndicatorContribution,
  PluginActivityIndicatorRegistration,
  PluginActivityTone,
  PluginText,
} from "@getpaseo/plugin/client";
import { normalizeDrawerTabId } from "@/stores/bottom-drawer-store";
import type { InstalledPlugin } from "./types";

const ACTIVITY_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const TONE_RANK: Record<PluginActivityTone, number> = {
  idle: 0,
  running: 1,
  attention: 2,
  danger: 3,
};

function isValidTone(value: unknown): value is PluginActivityTone {
  return value === "idle" || value === "running" || value === "attention" || value === "danger";
}

export interface RegisteredPluginActivityIndicator {
  readonly key: number;
  readonly id: string;
  readonly installation: InstalledPlugin;
  readonly workspaceId: string;
  readonly agentId: string | null;
  readonly tone: PluginActivityTone;
  readonly panelId: string | null;
  readonly label: string | null;
}

export interface ResolvedWorkspacePluginActivity {
  readonly tone: PluginActivityTone;
  readonly preferredTabId: string | null;
  readonly labels: readonly string[];
}

export class PluginActivityStore {
  private entries: readonly RegisteredPluginActivityIndicator[] = [];
  private nextKey = 0;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): readonly RegisteredPluginActivityIndicator[] => this.entries;

  add(
    installation: InstalledPlugin,
    contribution: PluginActivityIndicatorContribution<PluginText>,
  ): PluginActivityIndicatorRegistration<PluginText> {
    const id = contribution.id.trim();
    if (!ACTIVITY_ID_PATTERN.test(id)) {
      throw new Error(`Invalid activity indicator id: ${contribution.id}`);
    }
    const workspaceId = contribution.workspaceId.trim();
    if (!workspaceId) {
      throw new Error("Plugin activity indicator needs a workspace");
    }
    const agentId = contribution.agentId?.trim() || null;
    if (!isValidTone(contribution.tone)) {
      throw new Error(`Invalid activity indicator tone: ${String(contribution.tone)}`);
    }
    const duplicate = this.entries.some(
      (entry) =>
        entry.installation === installation &&
        entry.id === id &&
        entry.workspaceId === workspaceId &&
        entry.agentId === agentId,
    );
    if (duplicate) {
      throw new Error(`Duplicate plugin activity indicator: ${id}`);
    }

    const key = this.nextKey++;
    let sourceLabel = contribution.label;
    const resolveLabel = (text: PluginText | undefined): string | null => {
      if (text === undefined) return null;
      const resolved = installation.i18n.resolve(text).trim();
      return resolved.length > 0 ? resolved : null;
    };
    const normalizePanel = (panelId: string | undefined): string | null => {
      const trimmed = panelId?.trim();
      return trimmed ? normalizeDrawerTabId(installation.id, trimmed) : null;
    };

    this.publish([
      ...this.entries,
      {
        key,
        id,
        installation,
        workspaceId,
        agentId,
        tone: contribution.tone,
        panelId: normalizePanel(contribution.panelId),
        label: resolveLabel(sourceLabel),
      },
    ]);

    const unsubscribeI18n = installation.i18n.subscribe(() => {
      this.replace(key, { label: resolveLabel(sourceLabel) });
    });

    let active = true;
    return {
      update: (patch) => {
        if (!active) return;
        const updates: {
          tone?: PluginActivityTone;
          panelId?: string | null;
          label?: string | null;
        } = {};
        if (patch.tone !== undefined) {
          if (!isValidTone(patch.tone)) {
            throw new Error(`Invalid activity indicator tone: ${String(patch.tone)}`);
          }
          updates.tone = patch.tone;
        }
        if (patch.panelId !== undefined) {
          updates.panelId = normalizePanel(patch.panelId);
        }
        if (patch.label !== undefined) {
          sourceLabel = patch.label;
          updates.label = resolveLabel(sourceLabel);
        }
        this.replace(key, updates);
      },
      remove: () => {
        if (!active) return;
        active = false;
        unsubscribeI18n();
        const next = this.entries.filter((entry) => entry.key !== key);
        if (next.length !== this.entries.length) {
          this.publish(next);
        }
      },
    };
  }

  private replace(key: number, patch: Partial<RegisteredPluginActivityIndicator>): void {
    let changed = false;
    const next = this.entries.map((entry) => {
      if (entry.key !== key) return entry;
      changed = true;
      return { ...entry, ...patch };
    });
    if (changed) {
      this.publish(next);
    }
  }

  private publish(next: readonly RegisteredPluginActivityIndicator[]): void {
    this.entries = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const pluginActivityStore = new PluginActivityStore();

export function resolveWorkspacePluginActivity(
  entries: readonly RegisteredPluginActivityIndicator[],
  serverId: string,
  workspaceId: string,
  agentId?: string | null,
): ResolvedWorkspacePluginActivity {
  let tone: PluginActivityTone = "idle";
  let preferredTabId: string | null = null;
  let preferredRank = -1;
  const labels: string[] = [];

  for (const entry of entries) {
    if (entry.installation.serverId !== serverId) continue;
    if (entry.workspaceId !== workspaceId) continue;
    if (entry.agentId !== null && agentId && entry.agentId !== agentId) continue;
    if (entry.tone === "idle") continue;

    const rank = TONE_RANK[entry.tone];
    if (rank > TONE_RANK[tone]) {
      tone = entry.tone;
    }
    if (entry.panelId && rank > preferredRank) {
      preferredRank = rank;
      preferredTabId = entry.panelId;
    }
    if (entry.label) {
      labels.push(entry.label);
    }
  }

  return { tone, preferredTabId, labels };
}

export function useWorkspacePluginActivity(
  serverId: string,
  workspaceId: string,
  agentId?: string | null,
): ResolvedWorkspacePluginActivity {
  const entries = useSyncExternalStore(
    pluginActivityStore.subscribe,
    pluginActivityStore.getSnapshot,
    pluginActivityStore.getSnapshot,
  );
  return useMemo(
    () => resolveWorkspacePluginActivity(entries, serverId, workspaceId, agentId),
    [entries, serverId, workspaceId, agentId],
  );
}
