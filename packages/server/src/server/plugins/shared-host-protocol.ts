import type { CompartmentLogStream } from "./compartment.js";
import type { SharedHostRuntimeKind } from "./node-runtime.js";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";

export type PluginInitializeRequest = Extract<PluginProcessRequest, { type: "initialize" }>;

export type SharedHostRequest =
  | {
      type: "compartment.open";
      slotId: string;
      pluginId: string;
      request: PluginInitializeRequest;
      serverBytecode?: Uint8Array | null;
    }
  | {
      type: "compartment.message";
      slotId: string;
      payload: PluginProcessRequest;
    }
  | {
      type: "compartment.terminate";
      slotId: string;
    }
  | {
      type: "host.shutdown";
    };

export type SharedHostMessage =
  | {
      type: "host.ready";
      pid: number;
      runtimeKind: SharedHostRuntimeKind;
      nodeVersion: string;
      runtimeAbiVersion: string;
    }
  | {
      type: "compartment.message";
      slotId: string;
      payload: PluginProcessMessage;
    }
  | {
      type: "compartment.log";
      slotId: string;
      stream: CompartmentLogStream;
      chunk: string | Uint8Array;
    }
  | {
      type: "compartment.closed";
      slotId: string;
      code: number | null;
      signal: NodeJS.Signals | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isSharedHostRequest(raw: unknown): raw is SharedHostRequest {
  if (!isRecord(raw) || typeof raw.type !== "string") return false;
  if (raw.type === "host.shutdown") return true;
  if (typeof raw.slotId !== "string" || raw.slotId.length === 0) return false;
  if (raw.type === "compartment.terminate") return true;
  if (raw.type === "compartment.message") return isRecord(raw.payload);
  if (raw.type === "compartment.open") {
    return typeof raw.pluginId === "string" && isRecord(raw.request);
  }
  return false;
}

export function isSharedHostMessage(raw: unknown): raw is SharedHostMessage {
  if (!isRecord(raw) || typeof raw.type !== "string") return false;
  if (raw.type === "host.ready") {
    return (
      typeof raw.pid === "number" &&
      (raw.runtimeKind === "node" || raw.runtimeKind === "electron") &&
      typeof raw.nodeVersion === "string" &&
      typeof raw.runtimeAbiVersion === "string"
    );
  }
  if (typeof raw.slotId !== "string" || raw.slotId.length === 0) return false;
  if (raw.type === "compartment.message") return raw.payload !== undefined;
  if (raw.type === "compartment.log") {
    return (
      (raw.stream === "stdout" || raw.stream === "stderr") &&
      (typeof raw.chunk === "string" || raw.chunk instanceof Uint8Array)
    );
  }
  if (raw.type === "compartment.closed") {
    return (
      (raw.code === null || typeof raw.code === "number") &&
      (raw.signal === null || typeof raw.signal === "string")
    );
  }
  return false;
}
