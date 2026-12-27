import { createHash } from "node:crypto";
import type { AgentStreamEventPayload, SessionOutboundMessage } from "../messages.js";
import type {
  AgentTimelineFetchDirection,
  AgentTimelineFetchOptions,
} from "../agent/agent-timeline-store-types.js";
import {
  compactMobileTimelineEntriesWithState,
  LIVE_STATUS_BANNER_TOOLS,
  MobileLiveStreamCompactor,
  stitchMobileHistoryGroup,
  type MobileLiveStreamCompactorOptions,
  type MobileTimelineEntryShape,
} from "./mobile-timeline.js";

const MOBILE_TARGET_VISIBLE_MESSAGES = 8;
const MOBILE_MAX_RAW_ROWS = 400;

export const EMPTY_PLUGIN_BUNDLE_SHA256 = createHash("sha256").update("", "utf8").digest("hex");
export const MOBILE_WORKSPACE_SYNC_SCOPE = "mobile-root";

export interface MobileTimelineFetchRequestShape {
  direction?: AgentTimelineFetchDirection;
  limit?: number;
  wholeTurns?: boolean;
  mergeWindow?: boolean;
}

export interface MobileLiveStreamEventInput {
  agentId: string;
  seq?: number;
  epoch?: string;
  timestamp?: string;
}

export interface MobilePluginCatalogInputEntry {
  id: string;
  clientBundle: string;
  clientBundleHash?: string;
}

export type MobilePluginCatalogOutputEntry<T extends MobilePluginCatalogInputEntry> = Omit<
  T,
  "clientBundle" | "clientBundleHash"
> & {
  clientBundleHash: string;
  clientBundle?: string;
};

/**
 * Per-source mobile delivery strategy encapsulating timeline digest projection,
 * history/live compaction, rewind resets, and empty plugin bundle stripping.
 * Non-mobile sources hold no adapter (`null`) and take a pure passthrough path.
 */
export class MobileDeliveryAdapter {
  private readonly compactor: MobileLiveStreamCompactor;

  constructor(options?: MobileLiveStreamCompactorOptions) {
    this.compactor = new MobileLiveStreamCompactor(options);
  }

  decorateTimelineFetchOptions(
    msg: MobileTimelineFetchRequestShape,
    baseOptions: AgentTimelineFetchOptions,
  ): AgentTimelineFetchOptions {
    const useAdaptiveWindow =
      msg.mergeWindow !== true && (msg.limit === undefined || msg.limit > 0);
    return {
      ...baseOptions,
      payloadMode: "mobile_digest",
      hydrateToolNames: LIVE_STATUS_BANNER_TOOLS,
      ...(useAdaptiveWindow
        ? {
            targetVisibleMessages: MOBILE_TARGET_VISIBLE_MESSAGES,
            maxRawRows: MOBILE_MAX_RAW_ROWS,
          }
        : {}),
    };
  }

  compactHistoryEntries<TRange, T extends MobileTimelineEntryShape<TRange>>(
    agentId: string,
    direction: AgentTimelineFetchDirection,
    entries: readonly T[],
    agentIsRunning: boolean,
    reset = false,
  ): T[] {
    const effectiveDirection: AgentTimelineFetchDirection = reset ? "tail" : direction;
    const compacted = compactMobileTimelineEntriesWithState(entries, {
      agentIsRunning: effectiveDirection !== "before" && agentIsRunning,
    });
    if (effectiveDirection === "before") {
      return compacted.entries;
    }
    if (
      effectiveDirection === "after" &&
      entries.every(
        (entry) => entry.item.type === "assistant_message" && entry.item.text.trim().length === 0,
      )
    ) {
      return compacted.entries;
    }
    const previousGroup = reset ? null : this.compactor.activeGroup(agentId);
    const stitched = stitchMobileHistoryGroup(
      compacted.entries,
      compacted,
      previousGroup,
      effectiveDirection === "tail",
    );
    this.compactor.seedTailGroup(agentId, stitched.tailGroup);
    return stitched.entries;
  }

  transformLiveStreamMessages(
    event: MobileLiveStreamEventInput,
    serializedEvent: AgentStreamEventPayload,
    wireEpoch: string | undefined,
    defaultMessage: SessionOutboundMessage,
  ): SessionOutboundMessage[] {
    const timestamp =
      event.timestamp ??
      (defaultMessage.type === "agent_stream"
        ? defaultMessage.payload.timestamp
        : new Date().toISOString());

    if (serializedEvent.type === "turn_started") {
      this.compactor.resetAgent(event.agentId);
      return [defaultMessage];
    }

    if (
      serializedEvent.type === "turn_completed" ||
      serializedEvent.type === "turn_failed" ||
      serializedEvent.type === "turn_canceled"
    ) {
      const settled = this.compactor.settleAgent(event.agentId);
      if (!settled) return [defaultMessage];
      return [
        {
          type: "agent_stream",
          payload: {
            agentId: event.agentId,
            timestamp,
            event: {
              type: "timeline",
              provider: serializedEvent.provider,
              item: settled.item,
              ...(settled.turnId !== undefined ? { turnId: settled.turnId } : {}),
            },
          },
        },
        defaultMessage,
      ];
    }

    if (serializedEvent.type !== "timeline") {
      return [defaultMessage];
    }

    const transformed = this.compactor.transformTimelineItem(
      event.agentId,
      serializedEvent.item,
      event.seq,
      serializedEvent.turnId,
    );
    if (transformed.action === "drop") return [];

    const messages: SessionOutboundMessage[] = [];
    if (transformed.settledBefore) {
      messages.push({
        type: "agent_stream",
        payload: {
          agentId: event.agentId,
          timestamp,
          event: {
            type: "timeline",
            provider: serializedEvent.provider,
            item: transformed.settledBefore.item,
            ...(transformed.settledBefore.turnId !== undefined
              ? { turnId: transformed.settledBefore.turnId }
              : {}),
          },
        },
      });
    }

    if (
      transformed.item === serializedEvent.item &&
      (transformed.turnId === undefined || transformed.turnId === serializedEvent.turnId)
    ) {
      messages.push(defaultMessage);
    } else {
      const { turnId: _ignoredTurnId, ...restEvent } = serializedEvent;
      messages.push({
        type: "agent_stream",
        payload: {
          agentId: event.agentId,
          timestamp,
          ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
          ...(wireEpoch !== undefined ? { epoch: wireEpoch } : {}),
          event: {
            ...restEvent,
            item: transformed.item,
            ...(transformed.turnId !== undefined ? { turnId: transformed.turnId } : {}),
          },
        },
      });
    }

    return messages;
  }

  transformPluginCatalog<T extends MobilePluginCatalogInputEntry>(
    catalog: readonly T[],
    cachedHashes: ReadonlyMap<string, string | undefined>,
  ): Array<MobilePluginCatalogOutputEntry<T>> {
    return catalog.map(
      ({ clientBundle: _ignoredBundle, clientBundleHash: _ignoredHash, ...rest }) => {
        const entry: MobilePluginCatalogOutputEntry<T> = {
          ...rest,
          clientBundleHash: EMPTY_PLUGIN_BUNDLE_SHA256,
        };
        if (cachedHashes.get(rest.id) === EMPTY_PLUGIN_BUNDLE_SHA256) {
          return entry;
        }
        return { ...entry, clientBundle: "" };
      },
    );
  }

  isWorkspaceVisible(workspace: { parentWorkspaceId?: string | null }): boolean {
    return !workspace.parentWorkspaceId;
  }

  onRewind(agentId: string): void {
    this.compactor.resetAgent(agentId);
  }

  dispose(): void {
    this.compactor.clear();
  }
}
