import type { HighlightToken } from "@getpaseo/highlight";
import type { FetchAgentTimelineResponseMessage } from "@getpaseo/protocol/messages";
import type {
  AgentStreamReducerEvent,
  AgentStreamReducerSnapshot,
} from "@/timeline/session-stream-reducers-core";
import type { NativeHighlightDecodeInput } from "./highlight-decoder";
import {
  createStreamWorkerPipeline,
  type StreamWorkerAgentPatch,
  type StreamWorkerFrameBatch,
  type StreamWorkerPipelineStats,
} from "./stream-worker-core";

export type StreamWorkerInboundMessage =
  | { readonly type: "attach_port" }
  | {
      readonly type: "sync_baseline";
      readonly agentId: string;
      readonly snapshot: AgentStreamReducerSnapshot;
    }
  | {
      readonly type: "ingest_frame";
      readonly frame: Uint8Array | ArrayBuffer | string;
    }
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
  | {
      readonly type: "timeline_page";
      readonly message: FetchAgentTimelineResponseMessage;
    }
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
  | {
      readonly type: "work_available";
    };

interface WorkerGlobalScopeLike {
  postMessage(message: StreamWorkerOutboundMessage, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

const workerScope = globalThis as unknown as WorkerGlobalScopeLike;
const pipeline = createStreamWorkerPipeline();
let attachedPort: MessagePort | null = null;
let notifiedWorkAvailable = false;

function postOutbound(message: StreamWorkerOutboundMessage): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- DedicatedWorkerGlobalScope.postMessage takes (message, transfer), not targetOrigin.
  workerScope.postMessage(message, []);
}

function notifyWorkAvailable(): void {
  if (notifiedWorkAvailable || !pipeline.hasPendingWork()) {
    return;
  }
  notifiedWorkAvailable = true;
  postOutbound({ type: "work_available" });
}

function emitTurnBoundaryIfNeeded(agentId: string): void {
  const patch = pipeline.flushAgent(agentId);
  if (patch) {
    postOutbound({
      type: "turn_boundary_patch",
      patch,
      stats: pipeline.getStats(),
    });
  }
  if (!pipeline.hasPendingWork()) {
    notifiedWorkAvailable = false;
  }
}

function handleRawWireFrame(raw: Uint8Array | ArrayBuffer | string): void {
  const frame = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
  const unpacked = pipeline.ingestWireFrame(frame);
  if (unpacked.kind === "timeline_page") {
    postOutbound({ type: "timeline_page", message: unpacked.message });
    return;
  }
  if (unpacked.kind === "agent_stream") {
    if (unpacked.flushImmediately) {
      emitTurnBoundaryIfNeeded(unpacked.agentId);
      return;
    }
    notifyWorkAvailable();
  }
}

function handleTransportPortMessage(event: MessageEvent<unknown>): void {
  const data = event.data;
  if (data instanceof Uint8Array || data instanceof ArrayBuffer || typeof data === "string") {
    handleRawWireFrame(data);
    return;
  }
  if (typeof data === "object" && data !== null) {
    const record = data as Record<string, unknown>;
    if (record.kind === "message") {
      if (record.binary instanceof ArrayBuffer || record.binary instanceof Uint8Array) {
        handleRawWireFrame(record.binary);
      } else if (typeof record.text === "string") {
        handleRawWireFrame(record.text);
      }
    }
  }
}

function attachTransportPort(port: MessagePort | undefined): void {
  if (!port) return;
  if (attachedPort) {
    attachedPort.removeEventListener("message", handleTransportPortMessage);
    attachedPort.close();
  }
  attachedPort = port;
  port.addEventListener("message", handleTransportPortMessage);
  port.start();
}

function disposeWorkerState(): void {
  if (attachedPort) {
    attachedPort.removeEventListener("message", handleTransportPortMessage);
    attachedPort.close();
    attachedPort = null;
  }
  notifiedWorkAvailable = false;
  pipeline.dispose();
}

function handleInboundMessage(event: MessageEvent<unknown>): void {
  const msg = event.data as StreamWorkerInboundMessage | null | undefined;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return;
  }

  switch (msg.type) {
    case "attach_port":
      attachTransportPort(event.ports?.[0]);
      return;
    case "sync_baseline":
      pipeline.syncAgentBaseline(msg.agentId, msg.snapshot);
      return;
    case "ingest_frame":
      handleRawWireFrame(msg.frame);
      return;
    case "enqueue_event": {
      const result = pipeline.enqueueEvent(msg.agentId, msg.event);
      if (result.flushImmediately) {
        emitTurnBoundaryIfNeeded(msg.agentId);
      } else {
        notifyWorkAvailable();
      }
      return;
    }
    case "pull_frame": {
      notifiedWorkAvailable = false;
      postOutbound({ type: "frame_batch", requestId: msg.requestId, batch: pipeline.drainFrame() });
      return;
    }
    case "flush_agent": {
      const patch = pipeline.flushAgent(msg.agentId);
      if (!pipeline.hasPendingWork()) {
        notifiedWorkAvailable = false;
      }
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
      return;
    case "get_stats":
      postOutbound({ type: "stats", requestId: msg.requestId, stats: pipeline.getStats() });
      return;
    case "dispose":
      disposeWorkerState();
      return;
  }
}

workerScope.addEventListener("message", handleInboundMessage);
