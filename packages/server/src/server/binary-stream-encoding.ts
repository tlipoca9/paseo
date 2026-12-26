import {
  BinaryStreamCodecError,
  encodeBinaryStreamMessage,
  type BinaryStreamSessionMessage,
} from "@getpaseo/protocol/binary-frames/binary-stream";
import {
  BINARY_STREAM_ENCODING_V1,
  negotiateServerStreamEncoding,
  type StreamDataEncoding,
} from "@getpaseo/protocol/transport-negotiation";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import type pino from "pino";
import type { WSOutboundMessage } from "./messages.js";

export { BINARY_STREAM_ENCODING_V1, PROTOCOL_BUILD_HASH };

export interface PreparedOutboundDelivery<TSocket extends object> {
  readonly ws: TSocket;
  readonly payload: string | Uint8Array;
  readonly bytes: number;
}

export interface BinaryStreamDispatcher {
  setSocketEncoding(
    ws: object,
    capabilities: Readonly<Record<string, unknown>> | null | undefined,
  ): StreamDataEncoding;
  getSocketEncoding(ws: object): StreamDataEncoding | undefined;
  prepareDeliveries<TSocket extends object>(
    sockets: readonly TSocket[],
    message: WSOutboundMessage,
    logger: Pick<pino.Logger, "warn">,
  ): PreparedOutboundDelivery<TSocket>[] | null;
}

export function isBinaryStreamEligibleMessage(message: WSOutboundMessage): boolean {
  return (
    message.type === "session" &&
    (message.message.type === "agent_stream" ||
      message.message.type === "fetch_agent_timeline_response")
  );
}

export function tryEncodeBinaryStreamSessionMessage(
  message: WSOutboundMessage,
  encode: (sessionMessage: BinaryStreamSessionMessage) => Uint8Array = encodeBinaryStreamMessage,
): Uint8Array | null {
  if (message.type !== "session") {
    return null;
  }
  const sessionMessage = message.message;
  if (
    sessionMessage.type !== "agent_stream" &&
    sessionMessage.type !== "fetch_agent_timeline_response"
  ) {
    return null;
  }
  try {
    return encode(sessionMessage);
  } catch (error) {
    if (error instanceof BinaryStreamCodecError && error.code === "payload_too_large") {
      return null;
    }
    throw error;
  }
}

export function createBinaryStreamDispatcher(): BinaryStreamDispatcher {
  const socketEncodings = new WeakMap<object, StreamDataEncoding>();

  return {
    setSocketEncoding(ws, capabilities) {
      const encoding = negotiateServerStreamEncoding(capabilities);
      socketEncodings.set(ws, encoding);
      return encoding;
    },

    getSocketEncoding(ws) {
      return socketEncodings.get(ws);
    },

    prepareDeliveries<TSocket extends object>(
      sockets: readonly TSocket[],
      message: WSOutboundMessage,
      logger: Pick<pino.Logger, "warn">,
    ): PreparedOutboundDelivery<TSocket>[] | null {
      if (sockets.length === 0) {
        return null;
      }

      const binaryEligible = isBinaryStreamEligibleMessage(message);
      const binarySockets: TSocket[] = [];
      const jsonSockets: TSocket[] = [];

      for (const ws of sockets) {
        if (binaryEligible && socketEncodings.get(ws) === BINARY_STREAM_ENCODING_V1) {
          binarySockets.push(ws);
        } else {
          jsonSockets.push(ws);
        }
      }

      const deliveries: PreparedOutboundDelivery<TSocket>[] = [];

      if (binarySockets.length > 0) {
        const binaryFrame = tryEncodeBinaryStreamSessionMessage(message);
        if (binaryFrame !== null) {
          for (const ws of binarySockets) {
            deliveries.push({ ws, payload: binaryFrame, bytes: binaryFrame.byteLength });
          }
        } else {
          jsonSockets.push(...binarySockets);
        }
      }

      if (jsonSockets.length > 0) {
        let payload: string;
        try {
          payload = JSON.stringify(message);
        } catch (err) {
          logger.warn({ err }, "ws_serialize_failed");
          return deliveries.length > 0 ? deliveries : null;
        }
        const bytes = Buffer.byteLength(payload, "utf8");
        for (const ws of jsonSockets) {
          deliveries.push({ ws, payload, bytes });
        }
      }

      return deliveries.length > 0 ? deliveries : null;
    },
  };
}
