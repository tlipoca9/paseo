import type { HighlightToken } from "@getpaseo/highlight";
import type { FetchAgentTimelineResponseMessage } from "@getpaseo/protocol/messages";
import type {
  AgentStreamReducerEvent,
  AgentStreamReducerSnapshot,
} from "@/timeline/session-stream-reducers-core";
import {
  createStreamWorkerPipeline,
  type NativeHighlightDecodeInput,
  type StreamWorkerAgentPatch,
  type StreamWorkerFrameBatch,
  type StreamWorkerPipeline,
  type StreamWorkerPipelineStats,
} from "./stream-worker-pipeline";

export type StreamWorkerInboundMessage =
  | {
      readonly type: "sync_baseline";
      readonly agentId: string;
      readonly snapshot: AgentStreamReducerSnapshot;
    }
  | { readonly type: "ingest_frame"; readonly frame: Uint8Array | ArrayBuffer | string }
  | {
      readonly type: "enqueue_event";
      readonly agentId: string;
      readonly event: AgentStreamReducerEvent;
    }
  | { readonly type: "pull_frame"; readonly requestId: number }
  | { readonly type: "flush_agent"; readonly requestId: number; readonly agentId: string }
  | {
      readonly type: "decode_highlight";
      readonly requestId: number;
      readonly input: NativeHighlightDecodeInput;
    }
  | { readonly type: "reset_agent"; readonly agentId: string }
  | { readonly type: "get_stats"; readonly requestId: number }
  | { readonly type: "dispose" };

export type StreamWorkerOutboundMessage =
  | {
      readonly type: "frame_batch";
      readonly requestId: number;
      readonly batch: StreamWorkerFrameBatch;
    }
  | {
      readonly type: "agent_flush";
      readonly requestId: number;
      readonly patch: StreamWorkerAgentPatch | null;
      readonly stats: StreamWorkerPipelineStats;
    }
  | {
      readonly type: "turn_boundary_patch";
      readonly patch: StreamWorkerAgentPatch;
      readonly stats: StreamWorkerPipelineStats;
    }
  | { readonly type: "timeline_page"; readonly message: FetchAgentTimelineResponseMessage }
  | {
      readonly type: "highlight_decoded";
      readonly requestId: number;
      readonly lines: HighlightToken[][];
    }
  | {
      readonly type: "stats";
      readonly requestId: number;
      readonly stats: StreamWorkerPipelineStats;
    }
  | { readonly type: "work_available" };

export interface StreamWorkerScopeLike {
  postMessage(message: StreamWorkerOutboundMessage, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener?(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

export function attachStreamWorkerScope(
  scope: StreamWorkerScopeLike,
  pipeline: StreamWorkerPipeline = createStreamWorkerPipeline(),
): () => void {
  let notifiedWorkAvailable = false;

  const postOutbound = (message: StreamWorkerOutboundMessage) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes (message, transfer), not targetOrigin.
    scope.postMessage(message, []);
  };

  const notifyWorkAvailable = () => {
    if (notifiedWorkAvailable || !pipeline.hasPendingWork()) return;
    notifiedWorkAvailable = true;
    postOutbound({ type: "work_available" });
  };

  const emitTurnBoundary = (agentId: string) => {
    const patch = pipeline.flushAgent(agentId);
    if (patch) {
      postOutbound({ type: "turn_boundary_patch", patch, stats: pipeline.getStats() });
    }
    if (!pipeline.hasPendingWork()) notifiedWorkAvailable = false;
  };

  const handleInboundMessage = (event: MessageEvent<unknown>) => {
    const msg = event.data as StreamWorkerInboundMessage | null | undefined;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "sync_baseline":
        pipeline.syncAgentBaseline(msg.agentId, msg.snapshot);
        return;
      case "ingest_frame": {
        const frame = msg.frame instanceof ArrayBuffer ? new Uint8Array(msg.frame) : msg.frame;
        const unpacked = pipeline.ingestWireFrame(frame);
        if (unpacked.kind === "timeline_page") {
          postOutbound({ type: "timeline_page", message: unpacked.message });
        } else if (unpacked.kind === "agent_stream") {
          if (unpacked.flushImmediately) emitTurnBoundary(unpacked.agentId);
          else notifyWorkAvailable();
        }
        return;
      }
      case "enqueue_event": {
        const result = pipeline.enqueueEvent(msg.agentId, msg.event);
        if (result.flushImmediately) emitTurnBoundary(msg.agentId);
        else notifyWorkAvailable();
        return;
      }
      case "pull_frame":
        notifiedWorkAvailable = false;
        postOutbound({
          type: "frame_batch",
          requestId: msg.requestId,
          batch: pipeline.drainFrame(),
        });
        return;
      case "flush_agent": {
        const patch = pipeline.flushAgent(msg.agentId);
        if (!pipeline.hasPendingWork()) notifiedWorkAvailable = false;
        postOutbound({
          type: "agent_flush",
          requestId: msg.requestId,
          patch,
          stats: pipeline.getStats(),
        });
        return;
      }
      case "decode_highlight":
        postOutbound({
          type: "highlight_decoded",
          requestId: msg.requestId,
          lines: pipeline.decodeHighlight(msg.input),
        });
        return;
      case "reset_agent":
        pipeline.resetAgent(msg.agentId);
        if (!pipeline.hasPendingWork()) notifiedWorkAvailable = false;
        return;
      case "get_stats":
        postOutbound({ type: "stats", requestId: msg.requestId, stats: pipeline.getStats() });
        return;
      case "dispose":
        notifiedWorkAvailable = false;
        pipeline.dispose();
        return;
    }
  };

  scope.addEventListener("message", handleInboundMessage);
  return () => {
    scope.removeEventListener?.("message", handleInboundMessage);
    notifiedWorkAvailable = false;
    pipeline.dispose();
  };
}

const workerScope = globalThis as unknown as Partial<StreamWorkerScopeLike> & { window?: unknown };
if (
  typeof workerScope.window === "undefined" &&
  typeof workerScope.addEventListener === "function" &&
  typeof workerScope.postMessage === "function"
) {
  attachStreamWorkerScope(workerScope as StreamWorkerScopeLike);
}
