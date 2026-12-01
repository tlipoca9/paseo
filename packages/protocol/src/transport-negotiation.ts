import { CLIENT_CAPS } from "./client-capabilities.js";
import { isRelayClientWebSocketUrl } from "./daemon-endpoints.js";

export const BINARY_STREAM_ENCODING_V1 = "binary-v1";
export const JSON_STREAM_ENCODING = "json";

export type StreamDataEncoding = typeof JSON_STREAM_ENCODING | typeof BINARY_STREAM_ENCODING_V1;
export type LocalTransportMode = "direct" | "multiplex";
export type ProtocolCodecMode = "lean" | "strict";
export type ConnectionTrustKind = "local" | "relay" | "ssh" | "remote";

export interface ConnectionTrustInput {
  readonly url: string;
  readonly e2eeEnabled?: boolean;
}

export interface TransportNegotiationInput {
  readonly trustKind: ConnectionTrustKind;
  readonly clientCapabilities?: Readonly<Record<string, unknown>> | null;
  readonly serverFeatures?: Readonly<Record<string, unknown>> | null;
  readonly clientProtocolHash?: string | null;
  readonly serverProtocolHash?: string | null;
}

export interface NegotiatedCapabilities {
  readonly multiplex: boolean;
  readonly transportMode: LocalTransportMode;
  readonly encoding: StreamDataEncoding;
  readonly protocolHashMatched: boolean;
  readonly codecMode: ProtocolCodecMode;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function normalizeNonEmptyHash(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function classifyConnectionTrust(input: ConnectionTrustInput): ConnectionTrustKind {
  if (input.e2eeEnabled === true || isRelayClientWebSocketUrl(input.url)) {
    return "relay";
  }

  const trimmed = input.url.trim();
  if (trimmed.startsWith("relay://")) {
    return "relay";
  }
  if (trimmed.startsWith("ssh://")) {
    return "ssh";
  }
  if (
    trimmed.startsWith("ws+unix://") ||
    trimmed.startsWith("unix://") ||
    trimmed.startsWith("pipe://") ||
    trimmed.startsWith("ipc://")
  ) {
    return "local";
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "remote";
  }

  if (parsed.protocol === "paseo+desktop:") {
    if (parsed.hostname === "ssh") {
      return "ssh";
    }
    if (parsed.hostname === "socket" || parsed.hostname === "pipe") {
      return "local";
    }
    return "remote";
  }

  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
    return isLoopbackHost(parsed.hostname) ? "local" : "remote";
  }

  return "remote";
}

export function negotiateServerStreamEncoding(
  clientCapabilities: Readonly<Record<string, unknown>> | null | undefined,
): StreamDataEncoding {
  return clientCapabilities?.[CLIENT_CAPS.encoding] === BINARY_STREAM_ENCODING_V1
    ? BINARY_STREAM_ENCODING_V1
    : JSON_STREAM_ENCODING;
}

export function negotiateServerMultiplex(
  clientCapabilities: Readonly<Record<string, unknown>> | null | undefined,
  serverSupportsMultiplex: boolean,
): boolean {
  return serverSupportsMultiplex && clientCapabilities?.[CLIENT_CAPS.multiplex] === true;
}

export function negotiateTransportCapabilities(
  input: TransportNegotiationInput,
): NegotiatedCapabilities {
  const multiplex =
    input.clientCapabilities?.[CLIENT_CAPS.multiplex] === true &&
    input.serverFeatures?.multiplex === true;
  const transportMode: LocalTransportMode = multiplex ? "multiplex" : "direct";

  const clientWantsBinaryV1 =
    input.clientCapabilities?.[CLIENT_CAPS.encoding] === BINARY_STREAM_ENCODING_V1;
  const serverSupportsBinaryV1 = input.serverFeatures?.encoding === BINARY_STREAM_ENCODING_V1;
  const encoding: StreamDataEncoding =
    clientWantsBinaryV1 && serverSupportsBinaryV1
      ? BINARY_STREAM_ENCODING_V1
      : JSON_STREAM_ENCODING;

  const clientHash = normalizeNonEmptyHash(input.clientProtocolHash);
  const serverHash = normalizeNonEmptyHash(input.serverProtocolHash);
  const protocolHashMatched =
    clientHash !== null && serverHash !== null && clientHash === serverHash;
  const codecMode: ProtocolCodecMode =
    input.trustKind === "local" && protocolHashMatched ? "lean" : "strict";

  return {
    multiplex,
    transportMode,
    encoding,
    protocolHashMatched,
    codecMode,
  };
}
