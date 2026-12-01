import {
  BinaryStreamCodecError,
  encodeBinaryStreamMessage,
  type BinaryStreamSessionMessage,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import type { WSOutboundMessage } from "../messages.js";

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
