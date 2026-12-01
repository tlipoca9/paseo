import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  BinaryStreamMuxOpcode,
  encodeBinaryStreamMessage,
} from "@getpaseo/protocol/binary-frames/stream-mux";
import type {
  AgentStreamMessage,
  FetchAgentTimelineResponseMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  BINARY_STREAM_ENCODING_V1,
  JSON_STREAM_ENCODING,
  negotiateServerStreamEncoding,
} from "@getpaseo/protocol/transport-negotiation";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { DaemonClient, type Logger } from "./daemon-client.js";
import type { DaemonTransport } from "./daemon-client-transport-types.js";
import { leanProtocolCodec } from "./daemon-protocol-codec-lean.js";
import { strictProtocolCodec } from "./daemon-protocol-codec-strict.js";

const clientSrcDir = dirname(fileURLToPath(import.meta.url));
const protocolSrcDir = resolvePath(clientSrcDir, "../../..", "protocol/src");

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) {
    return false;
  }
  if (clause.isTypeOnly) {
    return true;
  }
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) {
    return true;
  }
  const clause = node.exportClause;
  return (
    clause !== undefined &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((element) => element.isTypeOnly)
  );
}

function staticRuntimeSpecifiers(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  function record(node: ts.Expression | undefined): void {
    if (node && ts.isStringLiteralLike(node)) {
      specifiers.push(node.text);
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (!isTypeOnlyImport(node)) {
        record(node.moduleSpecifier);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !isTypeOnlyExport(node)) {
      record(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      record(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isRequire) {
        record(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  let candidateBase: string | null = null;
  if (specifier.startsWith(".")) {
    candidateBase = resolvePath(dirname(fromFile), specifier.replace(/\.js$/, ""));
  } else if (specifier.startsWith("@getpaseo/protocol/")) {
    const subpath = specifier.slice("@getpaseo/protocol/".length).replace(/\.js$/, "");
    candidateBase = resolvePath(protocolSrcDir, subpath);
  }
  if (!candidateBase) {
    return null;
  }
  const candidates = [`${candidateBase}.ts`, resolvePath(candidateBase, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function collectStaticModuleGraph(entryFile: string): {
  files: Set<string>;
  externalSpecifiers: Set<string>;
} {
  const files = new Set<string>();
  const externalSpecifiers = new Set<string>();
  const queue = [entryFile];

  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || files.has(current)) {
      continue;
    }
    files.add(current);
    for (const specifier of staticRuntimeSpecifiers(current)) {
      const resolved = resolveLocalModule(current, specifier);
      if (resolved) {
        if (!files.has(resolved)) {
          queue.push(resolved);
        }
      } else {
        externalSpecifiers.add(specifier);
      }
    }
  }

  return { files, externalSpecifiers };
}

describe("default client entry static module graph", () => {
  it.each([
    { name: "daemon-client.ts", entry: resolvePath(clientSrcDir, "daemon-client.ts") },
    { name: "daemon-client-core.ts", entry: resolvePath(clientSrcDir, "daemon-client-core.ts") },
    { name: "index.ts", entry: resolvePath(clientSrcDir, "index.ts") },
  ])(
    "$name has zero static references to strictProtocolCodec, AOT validator, or zod",
    ({ entry }) => {
      const graph = collectStaticModuleGraph(entry);
      const allPaths = [...graph.files];

      expect(allPaths.filter((path) => path.includes("daemon-protocol-codec-strict"))).toEqual([]);
      expect(allPaths.filter((path) => path.includes("ws-outbound"))).toEqual([]);
      expect(allPaths.filter((path) => path.endsWith("/protocol/src/messages.ts"))).toEqual([]);
      expect(
        [...graph.externalSpecifiers].filter((spec) => spec === "zod" || spec.startsWith("zod/")),
      ).toEqual([]);
    },
  );
});

describe("leanProtocolCodec parseServerInfo parity for protocolHash", () => {
  it("matches strictProtocolCodec for valid and invalid protocolHash fields", () => {
    const valid = {
      status: "server_info",
      serverId: "srv_1",
      protocolHash: "a".repeat(64),
      features: { multiplex: true, encoding: "binary-v1" },
    };
    expect(leanProtocolCodec.parseServerInfo(valid)).toEqual(
      strictProtocolCodec.parseServerInfo(valid),
    );

    const invalid = {
      status: "server_info",
      serverId: "srv_1",
      protocolHash: 12345,
    };
    expect(leanProtocolCodec.parseServerInfo(invalid)).toBeNull();
    expect(strictProtocolCodec.parseServerInfo(invalid)).toBeNull();
  });
});

interface InMemoryDaemonTransport {
  readonly transport: DaemonTransport;
  readonly sent: Array<string | Uint8Array | ArrayBuffer>;
  open(): void;
  deliver(frame: string | Uint8Array): void;
}

function createInMemoryDaemonTransport(): InMemoryDaemonTransport {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  let onOpenHandler: () => void = () => {};
  let onMessageHandler: (data: unknown, isBinary?: boolean) => void = () => {};

  const transport: DaemonTransport = {
    send(data) {
      sent.push(data);
    },
    close() {},
    onOpen(handler) {
      onOpenHandler = handler;
      return () => {};
    },
    onMessage(handler) {
      onMessageHandler = handler;
      return () => {};
    },
    onClose() {
      return () => {};
    },
    onError() {
      return () => {};
    },
  };

  return {
    transport,
    sent,
    open() {
      onOpenHandler();
    },
    deliver(frame) {
      onMessageHandler(frame, typeof frame !== "string");
    },
  };
}

function createServerInfoFrame(options: {
  serverId?: string;
  protocolHash?: string;
  features?: Record<string, unknown>;
}): string {
  return JSON.stringify({
    type: "session",
    message: {
      type: "status",
      payload: {
        status: "server_info",
        serverId: options.serverId ?? "srv_test",
        hostname: "localhost",
        version: "0.18.2",
        ...(options.protocolHash !== undefined ? { protocolHash: options.protocolHash } : {}),
        features: options.features ?? {},
      },
    },
  });
}

async function startBinaryStreamLoopbackServer(): Promise<{
  readonly port: number;
  readonly negotiatedEncodings: string[];
  close(): Promise<void>;
}> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address from WebSocketServer");
  }

  const negotiatedEncodings: string[] = [];
  wss.on("connection", (ws) => {
    let encoding: "json" | "binary-v1" = "json";
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as {
        type: string;
        capabilities?: Record<string, unknown>;
        message?: { type: string; requestId?: string; agentId?: string };
      };
      if (parsed.type === "hello") {
        encoding = negotiateServerStreamEncoding(parsed.capabilities);
        negotiatedEncodings.push(encoding);
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_real_ws",
                hostname: "localhost",
                version: "0.18.2",
                protocolHash: PROTOCOL_BUILD_HASH,
                features: {
                  ownedSubscriptions: true,
                  encoding: BINARY_STREAM_ENCODING_V1,
                },
              },
            },
          }),
        );
        return;
      }
      if (parsed.type === "session" && parsed.message?.type === "fetch_agent_timeline_request") {
        const streamMsg: AgentStreamMessage = {
          type: "agent_stream",
          payload: {
            agentId: parsed.message.agentId ?? "agent-ws",
            timestamp: "2026-12-01T10:00:00.000Z",
            seq: 1,
            event: {
              type: "timeline",
              provider: "claude",
              item: { type: "assistant_message", text: "Live delta over real WS 🚀" },
            },
          },
        };
        const timelineMsg: FetchAgentTimelineResponseMessage = {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: parsed.message.requestId ?? "req-ws",
            agentId: parsed.message.agentId ?? "agent-ws",
            agent: null,
            direction: "tail",
            projection: "projected",
            epoch: "epoch-ws",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
            startCursor: { epoch: "epoch-ws", seq: 1 },
            endCursor: { epoch: "epoch-ws", seq: 1 },
            hasOlder: false,
            hasNewer: false,
            entries: [
              {
                provider: "claude",
                item: { type: "assistant_message", text: "Timeline over real WS 🌍" },
                timestamp: "2026-12-01T10:00:00.000Z",
                seqStart: 1,
                seqEnd: 1,
                sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
                collapsed: [],
              },
            ],
            error: null,
          },
        };
        if (encoding === BINARY_STREAM_ENCODING_V1) {
          ws.send(encodeBinaryStreamMessage(streamMsg));
          ws.send(encodeBinaryStreamMessage(timelineMsg));
        } else {
          ws.send(JSON.stringify({ type: "session", message: streamMsg }));
          ws.send(JSON.stringify({ type: "session", message: timelineMsg }));
        }
      }
    });
  });

  return {
    port: address.port,
    negotiatedEncodings,
    async close() {
      for (const socket of wss.clients) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

describe("DaemonClient codec trust routing and handshake capability negotiation", () => {
  const openClients: DaemonClient[] = [];

  afterEach(async () => {
    await Promise.all(openClients.splice(0).map((client) => client.close()));
  });

  it.each([
    {
      name: "desktop UDS with multiplex + binary-v1",
      url: "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock",
      clientCaps: { [CLIENT_CAPS.multiplex]: true },
      serverFeatures: { multiplex: true, encoding: BINARY_STREAM_ENCODING_V1 },
      expectedMultiplex: true,
      expectedEncoding: BINARY_STREAM_ENCODING_V1,
    },
    {
      name: "desktop pipe with binary-v1 only (multiplex not requested)",
      url: "paseo+desktop://pipe?path=%5C%5C.%5Cpipe%5Cpaseo",
      clientCaps: {},
      serverFeatures: { multiplex: true, encoding: BINARY_STREAM_ENCODING_V1 },
      expectedMultiplex: false,
      expectedEncoding: BINARY_STREAM_ENCODING_V1,
    },
    {
      name: "loopback direct TCP with multiplex enabled and encoding forced to json",
      url: "ws://127.0.0.1:6767/ws",
      clientCaps: { [CLIENT_CAPS.multiplex]: true, [CLIENT_CAPS.encoding]: JSON_STREAM_ENCODING },
      serverFeatures: { multiplex: true, encoding: BINARY_STREAM_ENCODING_V1 },
      expectedMultiplex: true,
      expectedEncoding: JSON_STREAM_ENCODING,
    },
  ])(
    "stays on leanProtocolCodec with zero strict loader calls for local same-build ($name)",
    async ({ url, clientCaps, serverFeatures, expectedMultiplex, expectedEncoding }) => {
      const fake = createInMemoryDaemonTransport();
      let strictLoads = 0;
      const client = new DaemonClient({
        url,
        clientId: "client-local-lean",
        capabilities: clientCaps,
        reconnect: { enabled: false },
        livenessHeartbeat: false,
        transportFactory: () => fake.transport,
        loadStrictProtocolCodec: async () => {
          strictLoads += 1;
          return strictProtocolCodec;
        },
      });
      openClients.push(client);

      const connecting = client.connect();
      fake.open();
      expect(fake.sent).toHaveLength(1);
      const sentHello = JSON.parse(String(fake.sent[0])) as {
        type: string;
        protocolHash?: string;
        capabilities?: Record<string, unknown>;
      };
      expect(sentHello.type).toBe("hello");
      expect(sentHello.protocolHash).toBe(PROTOCOL_BUILD_HASH);
      expect(sentHello.capabilities?.[CLIENT_CAPS.encoding]).toBe(
        clientCaps[CLIENT_CAPS.encoding] ?? BINARY_STREAM_ENCODING_V1,
      );

      fake.deliver(
        createServerInfoFrame({
          protocolHash: PROTOCOL_BUILD_HASH,
          features: serverFeatures,
        }),
      );
      await connecting;

      expect(strictLoads).toBe(0);
      expect(client.getNegotiatedCapabilities()).toEqual({
        multiplex: expectedMultiplex,
        transportMode: expectedMultiplex ? "multiplex" : "direct",
        encoding: expectedEncoding,
        protocolHashMatched: true,
        codecMode: "lean",
      });
    },
  );

  it.each([
    {
      name: "local connection with mismatched protocolHash",
      url: "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock",
      serverProtocolHash: "0".repeat(64),
      expectedHashMatched: false,
    },
    {
      name: "local connection against older daemon omitting protocolHash",
      url: "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock",
      serverProtocolHash: undefined,
      expectedHashMatched: false,
    },
    {
      name: "remote SSH connection even when protocolHash matches",
      url: "paseo+desktop://ssh?host=devbox&daemonPort=6767",
      serverProtocolHash: PROTOCOL_BUILD_HASH,
      expectedHashMatched: true,
    },
    {
      name: "relay connection even when protocolHash matches",
      url: "wss://relay.paseo.sh:443/ws?role=client&serverId=srv_1&v=2",
      serverProtocolHash: PROTOCOL_BUILD_HASH,
      expectedHashMatched: true,
    },
    {
      name: "remote LAN connection even when protocolHash matches",
      url: "ws://10.0.0.42:6767/ws",
      serverProtocolHash: PROTOCOL_BUILD_HASH,
      expectedHashMatched: true,
    },
  ])(
    "dynamically loads strictProtocolCodec and buffers frames in order for $name",
    async ({ url, serverProtocolHash, expectedHashMatched }) => {
      const fake = createInMemoryDaemonTransport();
      let strictLoads = 0;
      let resolveStrictLoader: ((codec: typeof strictProtocolCodec) => void) | null = null;
      const strictLoaderPromise = new Promise<typeof strictProtocolCodec>((resolve) => {
        resolveStrictLoader = resolve;
      });
      const observedEvents: Array<{ type: string; agentId?: string }> = [];

      const client = new DaemonClient({
        url,
        clientId: "client-strict-upgrade",
        reconnect: { enabled: false },
        livenessHeartbeat: false,
        transportFactory: () => fake.transport,
        loadStrictProtocolCodec: async () => {
          strictLoads += 1;
          return strictLoaderPromise;
        },
      });
      openClients.push(client);
      client.subscribeRawMessages((message) => {
        if (message.type === "agent_stream") {
          observedEvents.push({ type: message.type, agentId: message.payload.agentId });
        }
      });

      const connecting = client.connect();
      fake.open();
      fake.deliver(
        createServerInfoFrame({
          protocolHash: serverProtocolHash,
          features: { ownedSubscriptions: true, encoding: BINARY_STREAM_ENCODING_V1 },
        }),
      );

      // Deliver a valid stream message and a malformed message while strict loader is still pending.
      fake.deliver(
        JSON.stringify({
          type: "session",
          message: {
            type: "agent_stream",
            payload: {
              agentId: "agent-buffered-valid",
              timestamp: "2026-12-01T10:00:00.000Z",
              event: { type: "turn_started", provider: "claude" },
            },
          },
        }),
      );
      fake.deliver(
        JSON.stringify({
          type: "session",
          message: {
            type: "agent_stream",
            payload: {
              agentId: "agent-buffered-malformed",
              timestamp: "2026-12-01T10:00:01.000Z",
              // Missing required `provider` — lean accepts, strict rejects!
              event: { type: "turn_started" },
            },
          },
        }),
      );

      expect(strictLoads).toBe(1);
      expect(observedEvents).toEqual([]);

      resolveStrictLoader!(strictProtocolCodec);
      await connecting;

      expect(client.getNegotiatedCapabilities()).toEqual({
        multiplex: false,
        transportMode: "direct",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: expectedHashMatched,
        codecMode: "strict",
      });
      expect(observedEvents).toEqual([{ type: "agent_stream", agentId: "agent-buffered-valid" }]);
    },
  );

  it("dynamically loads the real strictProtocolCodec module on untrusted SSH connections and skips unknown list variants", async () => {
    const fake = createInMemoryDaemonTransport();
    const client = new DaemonClient({
      url: "paseo+desktop://ssh?host=remote-host&daemonPort=6767",
      clientId: "client-real-dynamic-strict",
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      transportFactory: () => fake.transport,
    });
    openClients.push(client);

    const connecting = client.connect();
    fake.open();
    fake.deliver(
      createServerInfoFrame({
        protocolHash: PROTOCOL_BUILD_HASH,
        features: { ownedSubscriptions: true },
      }),
    );
    await connecting;

    expect(client.getNegotiatedCapabilities()).toEqual({
      multiplex: false,
      transportMode: "direct",
      encoding: JSON_STREAM_ENCODING,
      protocolHashMatched: true,
      codecMode: "strict",
    });

    const timelinePromise = client.fetchAgentTimeline("agent-1", { requestId: "req-1" });
    fake.deliver(
      JSON.stringify({
        type: "session",
        message: {
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: "req-1",
            agentId: "agent-1",
            agent: null,
            direction: "tail",
            projection: "projected",
            epoch: "epoch-1",
            reset: false,
            staleCursor: false,
            gap: false,
            window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            entries: [
              {
                provider: "claude",
                item: { type: "assistant_message", text: "Kept" },
                timestamp: "2026-12-01T10:00:00.000Z",
                seqStart: 1,
                seqEnd: 1,
                sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
                collapsed: [],
              },
              {
                provider: "claude",
                item: { type: "future_widget", payload: 123 },
                timestamp: "2026-12-01T10:00:01.000Z",
                seqStart: 2,
                seqEnd: 2,
                sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
                collapsed: [],
              },
            ],
            error: null,
          },
        },
      }),
    );

    const timeline = await timelinePromise;
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.entries[0]?.item).toEqual({ type: "assistant_message", text: "Kept" });
  });

  it("decodes 0x38 agent_stream and 0x39 timeline binary frames identically to JSON in both lean and strict modes", async () => {
    const streamMessage: AgentStreamMessage = {
      type: "agent_stream",
      payload: {
        subscriptionId: "sub_1",
        agentId: "agent_stream_eq",
        timestamp: "2026-12-01T10:00:00.000Z",
        seq: 7,
        epoch: "epoch-1",
        event: {
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            text: '流式增量 🚀\n"quotes" & \\backslash',
          },
        },
      },
    };
    const timelineMessage: FetchAgentTimelineResponseMessage = {
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: "req-eq-1",
        agentId: "agent_stream_eq",
        agent: null,
        direction: "tail",
        projection: "projected",
        epoch: "epoch-1",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        startCursor: { epoch: "epoch-1", seq: 1 },
        endCursor: { epoch: "epoch-1", seq: 1 },
        hasOlder: false,
        hasNewer: false,
        entries: [
          {
            provider: "claude",
            item: { type: "assistant_message", text: "Page entry 🌍" },
            timestamp: "2026-12-01T10:00:00.000Z",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
            collapsed: [],
          },
        ],
        error: null,
      },
    };

    for (const mode of ["lean", "strict"] as const) {
      const jsonTransport = createInMemoryDaemonTransport();
      const binaryTransport = createInMemoryDaemonTransport();
      const url =
        mode === "lean"
          ? "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock"
          : "paseo+desktop://ssh?host=devbox&daemonPort=6767";

      const jsonClient = new DaemonClient({
        url,
        clientId: `client-json-${mode}`,
        reconnect: { enabled: false },
        livenessHeartbeat: false,
        transportFactory: () => jsonTransport.transport,
      });
      const binaryClient = new DaemonClient({
        url,
        clientId: `client-binary-${mode}`,
        reconnect: { enabled: false },
        livenessHeartbeat: false,
        transportFactory: () => binaryTransport.transport,
      });
      openClients.push(jsonClient, binaryClient);

      const jsonStreams: SessionOutboundMessage[] = [];
      const binaryStreams: SessionOutboundMessage[] = [];
      jsonClient.subscribeRawMessages((msg) => {
        if (msg.type === "agent_stream") jsonStreams.push(msg);
      });
      binaryClient.subscribeRawMessages((msg) => {
        if (msg.type === "agent_stream") binaryStreams.push(msg);
      });

      const serverInfo = createServerInfoFrame({
        protocolHash: PROTOCOL_BUILD_HASH,
        features: { ownedSubscriptions: true, encoding: BINARY_STREAM_ENCODING_V1 },
      });
      const c1 = jsonClient.connect();
      const c2 = binaryClient.connect();
      jsonTransport.open();
      binaryTransport.open();
      jsonTransport.deliver(serverInfo);
      binaryTransport.deliver(serverInfo);
      await Promise.all([c1, c2]);

      expect(jsonClient.getNegotiatedCapabilities()?.codecMode).toBe(mode);
      expect(binaryClient.getNegotiatedCapabilities()?.codecMode).toBe(mode);

      // Deliver agent_stream via JSON vs 0x38 binary frame.
      jsonTransport.deliver(JSON.stringify({ type: "session", message: streamMessage }));
      binaryTransport.deliver(encodeBinaryStreamMessage(streamMessage));
      expect(binaryStreams).toEqual(jsonStreams);
      expect(binaryStreams).toEqual([streamMessage]);

      // Deliver fetch_agent_timeline_response via JSON vs 0x39 binary frame.
      const jsonTimelinePromise = jsonClient.fetchAgentTimeline("agent_stream_eq", {
        requestId: "req-eq-1",
      });
      const binaryTimelinePromise = binaryClient.fetchAgentTimeline("agent_stream_eq", {
        requestId: "req-eq-1",
      });
      jsonTransport.deliver(JSON.stringify({ type: "session", message: timelineMessage }));
      binaryTransport.deliver(encodeBinaryStreamMessage(timelineMessage));
      expect(await binaryTimelinePromise).toEqual(await jsonTimelinePromise);
    }
  });

  it("drops malformed 0x38/0x39 binary frames safely without throwing or stringifying payload bytes", async () => {
    const fake = createInMemoryDaemonTransport();
    const warnings: Array<{ obj: object; msg?: string }> = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(obj, msg) {
        warnings.push({ obj, msg });
      },
      error() {},
    };
    const client = new DaemonClient({
      url: "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock",
      clientId: "client-bad-binary",
      logger,
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      transportFactory: () => fake.transport,
    });
    openClients.push(client);

    const connecting = client.connect();
    fake.open();
    fake.deliver(
      createServerInfoFrame({
        protocolHash: PROTOCOL_BUILD_HASH,
        features: { encoding: BINARY_STREAM_ENCODING_V1 },
      }),
    );
    await connecting;

    // Truncated 0x38 frame and unknown-version 0x39 frame.
    fake.deliver(new Uint8Array([BinaryStreamMuxOpcode.AgentStream, 1, 0, 0]));
    fake.deliver(
      new Uint8Array([
        BinaryStreamMuxOpcode.TimelinePage,
        99,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
      ]),
    );

    expect(warnings).toHaveLength(2);
    expect(warnings[0]?.obj).toMatchObject({
      opcode: BinaryStreamMuxOpcode.AgentStream,
      bytes: 4,
      code: "truncated_header",
    });
    expect(warnings[1]?.obj).toMatchObject({
      opcode: BinaryStreamMuxOpcode.TimelinePage,
      bytes: 16,
      code: "unsupported_version",
    });
  });

  it("fails closed when dynamic strict codec loading rejects on an untrusted peer", async () => {
    const fake = createInMemoryDaemonTransport();
    const client = new DaemonClient({
      url: "paseo+desktop://ssh?host=devbox&daemonPort=6767",
      clientId: "client-strict-load-failure",
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      transportFactory: () => fake.transport,
      loadStrictProtocolCodec: async () => {
        throw new Error("strict chunk unavailable");
      },
    });
    openClients.push(client);

    const connecting = client.connect();
    fake.open();
    fake.deliver(
      createServerInfoFrame({
        protocolHash: PROTOCOL_BUILD_HASH,
        features: { encoding: BINARY_STREAM_ENCODING_V1 },
      }),
    );

    await expect(connecting).rejects.toThrow("strict chunk unavailable");
    expect(client.getConnectionState().status).toBe("disconnected");
    expect(client.getNegotiatedCapabilities()).toBeNull();
  });

  it("skips unknown timeline variants inside 0x39 binary timeline pages when in strict mode", async () => {
    const fake = createInMemoryDaemonTransport();
    const client = new DaemonClient({
      url: "paseo+desktop://ssh?host=newer-host&daemonPort=6767",
      clientId: "client-binary-unknown-variant",
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      transportFactory: () => fake.transport,
    });
    openClients.push(client);

    const connecting = client.connect();
    fake.open();
    fake.deliver(
      createServerInfoFrame({
        protocolHash: PROTOCOL_BUILD_HASH,
        features: { encoding: BINARY_STREAM_ENCODING_V1 },
      }),
    );
    await connecting;

    const timelinePromise = client.fetchAgentTimeline("agent-1", { requestId: "req-bin-skip" });
    const rawPage: FetchAgentTimelineResponseMessage = {
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: "req-bin-skip",
        agentId: "agent-1",
        agent: null,
        direction: "tail",
        projection: "projected",
        epoch: "epoch-1",
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
        entries: [
          {
            provider: "claude",
            item: { type: "assistant_message", text: "Valid binary row" },
            timestamp: "2026-12-01T10:00:00.000Z",
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
            collapsed: [],
          },
          {
            provider: "claude",
            // Intentionally inject a future timeline item shape to prove strict skipping works on 0x39 binary frames.
            item: JSON.parse('{"type":"hologram_v9","frames":4}'),
            timestamp: "2026-12-01T10:00:01.000Z",
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
            collapsed: [],
          },
        ],
        error: null,
      },
    };
    fake.deliver(encodeBinaryStreamMessage(rawPage));

    const timeline = await timelinePromise;
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.entries[0]?.item).toEqual({
      type: "assistant_message",
      text: "Valid binary row",
    });
  });

  it("round-trips handshake negotiation, 0x38 agent_stream, and 0x39 timeline pages over a real loopback WebSocket", async () => {
    const server = await startBinaryStreamLoopbackServer();
    try {
      let strictLoads = 0;
      const client = new DaemonClient({
        url: `ws://127.0.0.1:${server.port}/ws`,
        clientId: "client-real-loopback-ws",
        reconnect: { enabled: false },
        livenessHeartbeat: false,
        loadStrictProtocolCodec: async () => {
          strictLoads += 1;
          return strictProtocolCodec;
        },
      });
      openClients.push(client);

      const receivedStreams: AgentStreamMessage[] = [];
      client.subscribeRawMessages((msg) => {
        if (msg.type === "agent_stream") {
          receivedStreams.push(msg);
        }
      });

      await client.connect();
      expect(strictLoads).toBe(0);
      expect(server.negotiatedEncodings).toEqual([BINARY_STREAM_ENCODING_V1]);
      expect(client.getNegotiatedCapabilities()).toEqual({
        multiplex: false,
        transportMode: "direct",
        encoding: BINARY_STREAM_ENCODING_V1,
        protocolHashMatched: true,
        codecMode: "lean",
      });

      const page = await client.fetchAgentTimeline("agent-ws", { requestId: "req-ws-1" });
      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]?.item).toEqual({
        type: "assistant_message",
        text: "Timeline over real WS 🌍",
      });
      expect(receivedStreams).toHaveLength(1);
      expect(receivedStreams[0]?.payload.event).toEqual({
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", text: "Live delta over real WS 🚀" },
      });
      await client.close();
    } finally {
      await server.close();
    }
  });
});
