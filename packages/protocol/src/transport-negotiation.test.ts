import { describe, expect, it } from "vitest";
import { CLIENT_CAPS } from "./client-capabilities.js";
import {
  BINARY_STREAM_ENCODING_V1,
  classifyConnectionTrust,
  JSON_STREAM_ENCODING,
  negotiateServerMultiplex,
  negotiateServerStreamEncoding,
  negotiateTransportCapabilities,
} from "./transport-negotiation.js";

describe("classifyConnectionTrust", () => {
  it.each([
    {
      name: "desktop local UDS socket",
      url: "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock",
      expected: "local",
    },
    {
      name: "desktop local Windows pipe",
      url: "paseo+desktop://pipe?path=%5C%5C.%5Cpipe%5Cpaseo",
      expected: "local",
    },
    { name: "ws+unix local socket", url: "ws+unix:///tmp/paseo.sock:/ws", expected: "local" },
    {
      name: "ws+unix Windows named pipe",
      url: "ws+unix://\\\\.\\pipe\\paseo:/ws",
      expected: "local",
    },
    { name: "unix scheme", url: "unix:///tmp/paseo.sock", expected: "local" },
    { name: "pipe scheme", url: "pipe://\\\\.\\pipe\\paseo", expected: "local" },
    { name: "in-process plugin ipc", url: "ipc://plugin/my-plugin", expected: "local" },
    { name: "loopback IPv4", url: "ws://127.0.0.1:6767/ws", expected: "local" },
    { name: "loopback localhost", url: "ws://localhost:6767/ws", expected: "local" },
    { name: "loopback IPv6", url: "ws://[::1]:6767/ws", expected: "local" },
    {
      name: "relay websocket URL",
      url: "wss://relay.paseo.sh:443/ws?role=client&serverId=srv_1&v=2",
      expected: "relay",
    },
    {
      name: "loopback relay websocket URL stays relay",
      url: "ws://127.0.0.1:9000/ws?role=client&serverId=srv_1&v=2",
      expected: "relay",
    },
    {
      name: "loopback URL with e2ee enabled stays relay",
      url: "ws://127.0.0.1:6767/ws",
      e2eeEnabled: true,
      expected: "relay",
    },
    { name: "relay URI scheme", url: "relay://relay.paseo.sh:443/srv_1", expected: "relay" },
    {
      name: "desktop remote SSH",
      url: "paseo+desktop://ssh?host=devbox&daemonPort=6767",
      expected: "ssh",
    },
    { name: "ssh URI scheme", url: "ssh://devbox:22", expected: "ssh" },
    { name: "routed connected host", url: "ws://routed-host/ws", expected: "remote" },
    { name: "LAN IP websocket", url: "ws://192.168.1.42:6767/ws", expected: "remote" },
    { name: "public domain websocket", url: "wss://daemon.example.com/ws", expected: "remote" },
    { name: "malformed URL fails closed to remote", url: "not a valid url", expected: "remote" },
  ])("classifies $name as $expected", ({ url, e2eeEnabled, expected }) => {
    expect(classifyConnectionTrust({ url, e2eeEnabled })).toBe(expected);
  });
});

describe("negotiateTransportCapabilities", () => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);

  it.each([
    {
      name: "local same-build with both multiplex and binary-v1",
      input: {
        trustKind: "local" as const,
        clientCapabilities: {
          [CLIENT_CAPS.multiplex]: true,
          [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1,
        },
        serverFeatures: { multiplex: true, encoding: BINARY_STREAM_ENCODING_V1 },
        clientProtocolHash: hashA,
        serverProtocolHash: hashA,
      },
      expected: {
        multiplex: true,
        transportMode: "multiplex",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: true,
        codecMode: "lean",
      },
    },
    {
      name: "multiplex enabled while encoding falls back to json (independent negotiation)",
      input: {
        trustKind: "local" as const,
        clientCapabilities: {
          [CLIENT_CAPS.multiplex]: true,
          [CLIENT_CAPS.encoding]: JSON_STREAM_ENCODING,
        },
        serverFeatures: { multiplex: true, encoding: BINARY_STREAM_ENCODING_V1 },
        clientProtocolHash: hashA,
        serverProtocolHash: hashA,
      },
      expected: {
        multiplex: true,
        transportMode: "multiplex",
        encoding: JSON_STREAM_ENCODING,
        protocolHashMatched: true,
        codecMode: "lean",
      },
    },
    {
      name: "binary-v1 enabled while multiplex stays direct (independent negotiation)",
      input: {
        trustKind: "local" as const,
        clientCapabilities: { [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1 },
        serverFeatures: { multiplex: true, encoding: BINARY_STREAM_ENCODING_V1 },
        clientProtocolHash: hashA,
        serverProtocolHash: hashA,
      },
      expected: {
        multiplex: false,
        transportMode: "direct",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: true,
        codecMode: "lean",
      },
    },
    {
      name: "older daemon omitting multiplex, encoding, and protocolHash falls back to direct JSON + strict",
      input: {
        trustKind: "local" as const,
        clientCapabilities: {
          [CLIENT_CAPS.multiplex]: true,
          [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1,
        },
        serverFeatures: {},
        clientProtocolHash: hashA,
        serverProtocolHash: null,
      },
      expected: {
        multiplex: false,
        transportMode: "direct",
        encoding: JSON_STREAM_ENCODING,
        protocolHashMatched: false,
        codecMode: "strict",
      },
    },
    {
      name: "local connection with mismatched protocolHash escalates to strict while keeping negotiated binary-v1",
      input: {
        trustKind: "local" as const,
        clientCapabilities: { [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1 },
        serverFeatures: { encoding: BINARY_STREAM_ENCODING_V1 },
        clientProtocolHash: hashA,
        serverProtocolHash: hashB,
      },
      expected: {
        multiplex: false,
        transportMode: "direct",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: false,
        codecMode: "strict",
      },
    },
    {
      name: "relay connection escalates to strict even with matching protocolHash",
      input: {
        trustKind: "relay" as const,
        clientCapabilities: { [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1 },
        serverFeatures: { encoding: BINARY_STREAM_ENCODING_V1 },
        clientProtocolHash: hashA,
        serverProtocolHash: hashA,
      },
      expected: {
        multiplex: false,
        transportMode: "direct",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: true,
        codecMode: "strict",
      },
    },
    {
      name: "SSH connection escalates to strict even with matching protocolHash",
      input: {
        trustKind: "ssh" as const,
        clientCapabilities: { [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1 },
        serverFeatures: { encoding: BINARY_STREAM_ENCODING_V1 },
        clientProtocolHash: hashA,
        serverProtocolHash: hashA,
      },
      expected: {
        multiplex: false,
        transportMode: "direct",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: true,
        codecMode: "strict",
      },
    },
    {
      name: "unrecognized future encoding falls back cleanly to json",
      input: {
        trustKind: "local" as const,
        clientCapabilities: { [CLIENT_CAPS.encoding]: "binary-v2" },
        serverFeatures: { encoding: "binary-v2" },
        clientProtocolHash: hashA,
        serverProtocolHash: hashA,
      },
      expected: {
        multiplex: false,
        transportMode: "direct",
        encoding: JSON_STREAM_ENCODING,
        protocolHashMatched: true,
        codecMode: "lean",
      },
    },
  ])("negotiates $name", ({ input, expected }) => {
    expect(negotiateTransportCapabilities(input)).toEqual(expected);
  });

  it("provides server-side independent encoding and multiplex helpers", () => {
    expect(
      negotiateServerStreamEncoding({ [CLIENT_CAPS.encoding]: BINARY_STREAM_ENCODING_V1 }),
    ).toBe(BINARY_STREAM_ENCODING_V1);
    expect(negotiateServerStreamEncoding({ [CLIENT_CAPS.encoding]: "json" })).toBe(
      JSON_STREAM_ENCODING,
    );
    expect(negotiateServerStreamEncoding(undefined)).toBe(JSON_STREAM_ENCODING);

    expect(negotiateServerMultiplex({ [CLIENT_CAPS.multiplex]: true }, true)).toBe(true);
    expect(negotiateServerMultiplex({ [CLIENT_CAPS.multiplex]: true }, false)).toBe(false);
    expect(negotiateServerMultiplex({}, true)).toBe(false);
  });
});
