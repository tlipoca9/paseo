import { create } from "zustand";

export interface TimelineJumpIntent {
  readonly requestId: number;
  readonly serverId: string;
  readonly agentId: string;
  readonly seq: number;
}

function agentJumpKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

interface TimelineJumpIntentState {
  nextRequestId: number;
  pendingByAgent: Record<string, TimelineJumpIntent>;
  activePromptSeqByAgent: Record<string, number | null>;
  requestJump: (input: {
    serverId: string;
    agentId: string;
    seq: number;
  }) => TimelineJumpIntent;
  clearJump: (serverId: string, agentId: string, requestId?: number) => void;
  setActivePromptSeq: (serverId: string, agentId: string, seq: number | null) => void;
  reset: () => void;
}

export const useTimelineJumpIntentStore = create<TimelineJumpIntentState>((set) => ({
  nextRequestId: 1,
  pendingByAgent: {},
  activePromptSeqByAgent: {},
  requestJump: ({ serverId, agentId, seq }) => {
    let created!: TimelineJumpIntent;
    set((state) => {
      const requestId = state.nextRequestId;
      const key = agentJumpKey(serverId, agentId);
      created = {
        requestId,
        serverId,
        agentId,
        seq,
      };
      return {
        nextRequestId: requestId + 1,
        pendingByAgent: {
          ...state.pendingByAgent,
          [key]: created,
        },
      };
    });
    return created;
  },
  clearJump: (serverId, agentId, requestId) => {
    set((state) => {
      const key = agentJumpKey(serverId, agentId);
      const existing = state.pendingByAgent[key];
      if (!existing) return state;
      if (requestId !== undefined && existing.requestId !== requestId) return state;
      const { [key]: _removed, ...rest } = state.pendingByAgent;
      return { pendingByAgent: rest };
    });
  },
  setActivePromptSeq: (serverId, agentId, seq) => {
    set((state) => {
      const key = agentJumpKey(serverId, agentId);
      if (state.activePromptSeqByAgent[key] === seq) return state;
      return {
        activePromptSeqByAgent: {
          ...state.activePromptSeqByAgent,
          [key]: seq,
        },
      };
    });
  },
  reset: () => set({ nextRequestId: 1, pendingByAgent: {}, activePromptSeqByAgent: {} }),
}));

export function requestTimelineJump(input: {
  serverId: string;
  agentId: string;
  seq: number;
}): TimelineJumpIntent {
  return useTimelineJumpIntentStore.getState().requestJump(input);
}

export function clearTimelineJump(serverId: string, agentId: string, requestId?: number): void {
  useTimelineJumpIntentStore.getState().clearJump(serverId, agentId, requestId);
}

export function publishActiveTimelinePromptSeq(
  serverId: string,
  agentId: string,
  seq: number | null,
): void {
  useTimelineJumpIntentStore.getState().setActivePromptSeq(serverId, agentId, seq);
}

export function usePendingTimelineJump(
  serverId: string | null | undefined,
  agentId: string | null | undefined,
): TimelineJumpIntent | null {
  return useTimelineJumpIntentStore((state) => {
    if (!serverId || !agentId) return null;
    return state.pendingByAgent[agentJumpKey(serverId, agentId)] ?? null;
  });
}

export function useActiveTimelinePromptSeq(
  serverId: string | null | undefined,
  agentId: string | null | undefined,
): number | null {
  return useTimelineJumpIntentStore((state) => {
    if (!serverId || !agentId) return null;
    return state.activePromptSeqByAgent[agentJumpKey(serverId, agentId)] ?? null;
  });
}
