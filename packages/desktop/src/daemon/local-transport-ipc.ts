import { ipcMain, MessageChannelMain, type MessagePortMain } from "electron";
import {
  attachLocalTransportWindowPort,
  LOCAL_TRANSPORT_PORT_IPC_CHANNEL,
  LOCAL_TRANSPORT_REQUEST_PORT_IPC_CHANNEL,
  type LocalTransportPort,
  type LocalTransportPortServerMessage,
} from "./local-transport.js";

const DEFAULT_PORT_ID = "primary";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePortRequest(raw: unknown): { requestId: string; portId: string } {
  if (!isRecord(raw)) {
    return { requestId: "", portId: DEFAULT_PORT_ID };
  }
  const requestId = typeof raw.requestId === "string" ? raw.requestId.trim() : "";
  const rawPortId = typeof raw.portId === "string" ? raw.portId.trim() : "";
  const portId =
    rawPortId && /^[A-Za-z0-9_-]{1,64}$/u.test(rawPortId) ? rawPortId : DEFAULT_PORT_ID;
  return { requestId, portId };
}

export function wrapElectronMessagePortMain(port: MessagePortMain): LocalTransportPort {
  return {
    onMessage(listener) {
      port.on("message", (event) => {
        listener(event.data);
      });
    },
    onClose(listener) {
      port.on("close", listener);
    },
    send(message: LocalTransportPortServerMessage) {
      port.postMessage(message, []);
    },
    start() {
      port.start();
    },
    close() {
      port.close();
    },
  };
}

export function registerLocalTransportPortIpc(): void {
  ipcMain.on(LOCAL_TRANSPORT_REQUEST_PORT_IPC_CHANNEL, (event, rawPayload: unknown) => {
    if (event.sender.isDestroyed()) {
      return;
    }
    const { requestId, portId } = parsePortRequest(rawPayload);
    const { port1, port2 } = new MessageChannelMain();
    attachLocalTransportWindowPort({
      windowId: event.sender.id,
      portId,
      port: wrapElectronMessagePortMain(port1),
    });
    event.sender.postMessage(LOCAL_TRANSPORT_PORT_IPC_CHANNEL, { requestId, portId }, [port2]);
  });
}
