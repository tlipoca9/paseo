import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DaemonClient,
  type DaemonTransport,
  type PluginClientBundle,
  type PluginClientBundleStore,
} from "@getpaseo/client/internal/daemon-client";
import { BinaryStreamOpcode } from "@getpaseo/protocol/binary-frames/binary-stream";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { SessionOutboundMessage, UsageReportEntry } from "@getpaseo/protocol/messages";
import { AgentManager } from "./agent/agent-manager.js";
import type {
  AgentClient,
  AgentPromptInput,
  AgentSession,
  AgentStreamEvent,
} from "./agent/agent-sdk-types.js";
import { AgentStorage } from "./agent/agent-storage.js";
import {
  createStoredAgentTimeline,
  TimelineBlobStore,
  timelineSchema,
  type AgentTimeline,
  type TimelineEntry,
} from "./agent/timeline/index.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import { openDaemonDatabase, type DaemonDatabase } from "./database/index.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import { EMPTY_PLUGIN_BUNDLE_SHA256 } from "./mobile/mobile-delivery-adapter.js";
import type { ScheduleService } from "./schedule/service.js";
import type { SessionOptions } from "./session.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import {
  createEncryptedRelaySocket,
  type EncryptedRelayChannel,
  type EncryptedRelaySocket,
} from "./websocket/encrypted-relay-socket.js";
import { VoiceAssistantWebSocketServer, type WebSocketLike } from "./websocket-server.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const TEST_TIMEOUT_MS = 20_000;
const CHUNKED_TRANSPORT_OPCODE = 0x31;

interface WebSocketServerTestInternals {
  readonly mobileTransport: {
    isBound(ws: WebSocketLike): boolean;
    queuedByteLength(ws: WebSocketLike): number;
  };
  chunkedSocket(ws: WebSocketLike): { enabled: boolean };
}

interface SessionTestInternals {
  isMobileSource(source: object): boolean;
}

class GateableRelayChannel implements EncryptedRelayChannel {
  readonly wireFrames: Array<string | ArrayBuffer> = [];
  private paused = false;
  private readonly pendingDeliveries: Array<{
    data: string | ArrayBuffer;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;

  constructor(
    private readonly onDeliverToClient: (data: string | ArrayBuffer) => void,
    private readonly onClosed: (code?: number, reason?: string) => void,
  ) {}

  get pendingCount(): number {
    return this.pendingDeliveries.length;
  }

  pause(): void {
    this.paused = true;
  }

  releaseOne(): boolean {
    const next = this.pendingDeliveries.shift();
    if (!next) return false;
    this.deliverNow(next.data);
    next.resolve();
    return true;
  }

  resume(): void {
    this.paused = false;
    while (this.pendingDeliveries.length > 0) {
      const next = this.pendingDeliveries.shift()!;
      this.deliverNow(next.data);
      next.resolve();
    }
  }

  send(data: string | ArrayBuffer): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("Relay channel is closed"));
    }
    if (this.paused) {
      return new Promise<void>((resolve, reject) => {
        this.pendingDeliveries.push({ data, resolve, reject });
      });
    }
    this.deliverNow(data);
    return Promise.resolve();
  }

  outboundWireByteLength(data: string | ArrayBuffer): number {
    return (typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength) + 40;
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    while (this.pendingDeliveries.length > 0) {
      const next = this.pendingDeliveries.shift()!;
      next.reject(new Error("Relay channel closed"));
    }
    this.onClosed(code, reason);
  }

  private deliverNow(data: string | ArrayBuffer): void {
    this.wireFrames.push(data);
    queueMicrotask(() => {
      if (!this.closed) {
        this.onDeliverToClient(data);
      }
    });
  }
}

function classifyWireFrameType(frame: string | ArrayBuffer): string {
  if (typeof frame === "string") {
    const parsed = JSON.parse(frame) as {
      type?: string;
      message?: { type?: string; payload?: { status?: string } };
    };
    if (parsed.type === "session" && parsed.message?.type) {
      if (parsed.message.type === "status" && parsed.message.payload?.status) {
        return `status:${parsed.message.payload.status}`;
      }
      return parsed.message.type;
    }
    return parsed.type ?? "unknown-json";
  }
  const bytes = new Uint8Array(frame);
  if (bytes[0] === CHUNKED_TRANSPORT_OPCODE) {
    return "chunked-frame";
  }
  if (bytes[0] === BinaryStreamOpcode.AgentStream) {
    return "agent_stream";
  }
  if (bytes[0] === BinaryStreamOpcode.TimelinePage) {
    return "fetch_agent_timeline_response";
  }
  return `binary:0x${bytes[0]?.toString(16) ?? "empty"}`;
}

interface RelayPeerHandle {
  readonly client: DaemonClient;
  readonly serverSocket: EncryptedRelaySocket;
  readonly channel: GateableRelayChannel;
  readonly emitter: EventEmitter;
  close(): Promise<void>;
}

const cleanupStack: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanupStack.length > 0) {
    const fn = cleanupStack.pop()!;
    await fn();
  }
});

function wireFrameByteLength(frame: string | ArrayBuffer): number {
  return typeof frame === "string" ? Buffer.byteLength(frame, "utf8") : frame.byteLength;
}

function sumWireBytes(frames: ReadonlyArray<string | ArrayBuffer>): number {
  let total = 0;
  for (const frame of frames) {
    total += wireFrameByteLength(frame);
  }
  return total;
}

type LiveTurnScript = (
  emit: (event: AgentStreamEvent) => void,
  turnId: string,
) => Promise<void> | void;

interface MobileRelayServerHarnessOptions {
  plugins?: Array<{
    id: string;
    clientBundle: string;
    clientBundleHash: string;
  }>;
  useSqliteTimeline?: boolean;
  agentStreamCoalesceWindowMs?: number;
  liveTurnScripts?: ReadonlyMap<string, LiveTurnScript>;
}

function wrapClientWithLiveTurnScripts(
  innerClient: AgentClient,
  liveTurnScripts: ReadonlyMap<string, LiveTurnScript>,
): AgentClient {
  let liveTurnOrdinal = 0;
  return new Proxy(innerClient, {
    get(target, prop) {
      if (prop === "createSession") {
        return async (...args: Parameters<AgentClient["createSession"]>): Promise<AgentSession> => {
          const innerSession = await target.createSession(...args);
          const subscribers = new Set<(event: AgentStreamEvent) => void>();
          return new Proxy(innerSession, {
            get(sessionTarget, sessionProp) {
              if (sessionProp === "subscribe") {
                return (cb: (event: AgentStreamEvent) => void) => {
                  subscribers.add(cb);
                  const unsub = sessionTarget.subscribe(cb);
                  return () => {
                    subscribers.delete(cb);
                    unsub();
                  };
                };
              }
              if (sessionProp === "startTurn") {
                return async (prompt: AgentPromptInput) => {
                  const key = typeof prompt === "string" ? prompt : "";
                  const script = liveTurnScripts.get(key);
                  if (!script) {
                    return sessionTarget.startTurn(prompt);
                  }
                  const turnId = `live-turn-e2e-${++liveTurnOrdinal}`;
                  const emit = (event: AgentStreamEvent) => {
                    const tagged = { ...event, turnId };
                    for (const cb of subscribers) {
                      cb(tagged);
                    }
                  };
                  queueMicrotask(() => {
                    void script(emit, turnId);
                  });
                  return { turnId };
                };
              }
              const val = Reflect.get(sessionTarget, sessionProp, sessionTarget);
              return typeof val === "function" ? val.bind(sessionTarget) : val;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function createMobileRelayServerHarness(options: MobileRelayServerHarnessOptions = {}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-mobile-relay-"));
  const agentsDir = path.join(tempRoot, "agents");
  await mkdir(agentsDir, { recursive: true });
  const logger = pino({ level: "silent" });

  let database: DaemonDatabase | null = null;
  let blobStore: TimelineBlobStore | null = null;
  let timeline: AgentTimeline | undefined;
  if (options.useSqliteTimeline) {
    database = openDaemonDatabase({
      path: path.join(tempRoot, "timeline.db"),
      modules: [timelineSchema],
      logger,
    });
    blobStore = new TimelineBlobStore({
      references: [{ table: "timeline_rows", column: "payload_blob_hash" }],
    });
    timeline = createStoredAgentTimeline(database, { blobStore });
  }

  const agentStorage = new AgentStorage(agentsDir, logger);
  const agentClients = createTestAgentClients();
  if (options.liveTurnScripts && agentClients.claude) {
    agentClients.claude = wrapClientWithLiveTurnScripts(
      agentClients.claude,
      options.liveTurnScripts,
    );
  }
  const agentManager = new AgentManager({
    clients: agentClients,
    ...(timeline ? { timeline } : {}),
    ...(options.agentStreamCoalesceWindowMs !== undefined
      ? { agentStreamCoalesceWindowMs: options.agentStreamCoalesceWindowMs }
      : {}),
    logger,
  });

  const providerStub = createProviderSnapshotManagerStub();
  const usageReports: UsageReportEntry[] = [
    {
      id: "fixture:claude-usage",
      account: {},
      fetchedAt: "2026-12-27T00:00:00.000Z",
      sourceId: "builtin-usage",
      sourceLabel: "Claude Usage",
      report: {
        status: "available",
        windows: [],
      },
    },
  ];
  let usageReportsCompletedCount = 0;
  const configuredPlugins = options.plugins ?? [
    {
      id: "demo-desktop-plugin",
      clientBundle: "export const desktopBundle = '" + "x".repeat(4096) + "';",
      clientBundleHash: "sha256:demo-desktop-plugin",
    },
  ];
  const pluginRuntime = createStub<NonNullable<SessionOptions["pluginRuntime"]>>({
    catalog: () => configuredPlugins,
    listUsageReports: async (listOptions?: {
      forceRefresh?: boolean;
      reportIds?: string[];
      onReport?: (report: UsageReportEntry) => void;
    }) => {
      for (const report of usageReports) {
        listOptions?.onReport?.(report);
      }
      usageReportsCompletedCount += 1;
      return usageReports;
    },
    listLegacyUsage: async () => ({
      fetchedAt: "2026-12-27T00:00:00.000Z",
      providers: [],
    }),
    subscribe: () => () => {},
    emit: () => {},
  });

  const httpServer = http.createServer();
  const wsServer = new VoiceAssistantWebSocketServer(
    httpServer,
    logger,
    "srv_mobile_relay_test",
    agentManager,
    agentStorage,
    createStub<DownloadTokenStore>({}),
    tempRoot,
    createStub<DaemonConfigStore>({
      get: () => ({ usage: { enabled: true } }),
      onApply: vi.fn(() => () => {}),
      onChange: vi.fn(() => () => {}),
    }),
    null,
    { allowedOrigins: new Set() },
    createStub<WorkspaceAutoName>({
      scheduleForWorktree: () => {},
      scheduleForDirectory: () => {},
    }),
    createWorkspaceRuntimeStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    "1.0.0-test",
    undefined,
    undefined,
    undefined,
    createStub<ScheduleService>({}),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    providerStub.manager,
    undefined,
    undefined,
    undefined,
    undefined,
    pluginRuntime,
  );

  cleanupStack.push(async () => {
    await wsServer.close();
    for (const agent of agentManager.listAgents()) {
      await agentManager.closeAgent(agent.id);
    }
    if (timeline) {
      await timeline.close();
    }
    if (database) {
      database.close();
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  const connectRelayClient = async (connectOptions: {
    clientId: string;
    clientType: "mobile" | "browser" | "cli" | "mcp" | "hub";
    clientInfo?: { appKind?: string };
    capabilities?: Record<string, unknown>;
    maxFrameBytes?: number;
    createPluginClientBundleStore?: (serverId: string) => PluginClientBundleStore;
  }): Promise<RelayPeerHandle> => {
    const emitter = new EventEmitter();
    const clientMessageHandlers = new Set<(data: unknown, isBinary: boolean) => void>();
    const clientOpenHandlers = new Set<() => void>();
    const clientCloseHandlers = new Set<(event?: unknown) => void>();
    const clientErrorHandlers = new Set<(event?: unknown) => void>();

    let serverSocket!: EncryptedRelaySocket;
    let transportBufferedAmount = 0;

    const channel = new GateableRelayChannel(
      (data) => {
        const isBinary = typeof data !== "string";
        for (const handler of clientMessageHandlers) {
          handler(data, isBinary);
        }
      },
      (code, reason) => {
        emitter.emit("close", code ?? 1000, reason ?? "");
        for (const handler of clientCloseHandlers) {
          handler({ code: code ?? 1000, reason: reason ?? "" });
        }
      },
    );

    const baseSocket = createEncryptedRelaySocket({
      channel,
      emitter,
      getTransportBufferedAmount: () => transportBufferedAmount,
      terminateTransport: () => {
        channel.close(1006, "terminated");
      },
    });
    serverSocket =
      connectOptions.maxFrameBytes !== undefined
        ? Object.create(baseSocket, {
            maxFrameBytes: { value: connectOptions.maxFrameBytes, enumerable: true },
          })
        : baseSocket;

    await wsServer.attachExternalSocket(serverSocket as unknown as WebSocketLike, {
      transport: "relay",
    });

    const client = new DaemonClient({
      url: "ws://relay.test/ws",
      clientId: connectOptions.clientId,
      clientType: connectOptions.clientType,
      ...(connectOptions.clientInfo ? { clientInfo: connectOptions.clientInfo } : {}),
      ...(connectOptions.capabilities ? { capabilities: connectOptions.capabilities } : {}),
      ...(connectOptions.createPluginClientBundleStore
        ? { createPluginClientBundleStore: connectOptions.createPluginClientBundleStore }
        : {}),
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      transportFactory: (): DaemonTransport => ({
        send: (data) => {
          let delivered: string | Buffer;
          if (typeof data === "string") {
            delivered = data;
          } else if (data instanceof ArrayBuffer) {
            delivered = Buffer.from(data);
          } else {
            delivered = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
          }
          queueMicrotask(() => {
            if (serverSocket.readyState === 1) {
              emitter.emit("message", delivered);
            }
          });
        },
        close: (code, reason) => {
          channel.close(code, reason);
        },
        onMessage: (handler) => {
          clientMessageHandlers.add(handler);
          return () => clientMessageHandlers.delete(handler);
        },
        onOpen: (handler) => {
          clientOpenHandlers.add(handler);
          queueMicrotask(() => handler());
          return () => clientOpenHandlers.delete(handler);
        },
        onClose: (handler) => {
          clientCloseHandlers.add(handler);
          return () => clientCloseHandlers.delete(handler);
        },
        onError: (handler) => {
          clientErrorHandlers.add(handler);
          return () => clientErrorHandlers.delete(handler);
        },
      }),
    });

    await client.connect();
    const handle: RelayPeerHandle = {
      client,
      serverSocket,
      channel,
      emitter,
      async close() {
        await client.close();
      },
    };
    cleanupStack.push(() => handle.close());
    return handle;
  };

  return {
    tempRoot,
    agentManager,
    wsServer,
    serverInternals: asInternals<WebSocketServerTestInternals>(wsServer),
    database,
    timeline,
    blobStore,
    getUsageReportsCompletedCount: () => usageReportsCompletedCount,
    connectRelayClient,
  };
}

describe("Mobile identity and causal-safe two-lane Relay outbound scheduler (E2E)", () => {
  test(
    "detects mobile on frame 1 across helloNew and resumeSession while isolating desktop, cli, mcp, and hub Relay clients",
    async () => {
      const harness = await createMobileRelayServerHarness();

      // 1. Frame-1 detection on helloNew
      const mobile1 = await harness.connectRelayClient({
        clientId: "mobile-resume-client",
        clientType: "mobile",
      });
      const mobileSessions = harness.wsServer.listSessions();
      expect(mobileSessions).toHaveLength(1);
      const mobileSession = asInternals<SessionTestInternals>(mobileSessions[0]!);
      expect(
        harness.serverInternals.mobileTransport.isBound(
          mobile1.serverSocket as unknown as WebSocketLike,
        ),
      ).toBe(true);
      expect(mobileSession.isMobileSource(mobile1.serverSocket)).toBe(true);

      // 2. Disconnect and reconnect same clientId -> resumeSession also binds mobile on frame 1
      await mobile1.close();
      await expect
        .poll(() =>
          harness.serverInternals.mobileTransport.isBound(
            mobile1.serverSocket as unknown as WebSocketLike,
          ),
        )
        .toBe(false);

      const mobile2 = await harness.connectRelayClient({
        clientId: "mobile-resume-client",
        clientType: "mobile",
      });
      expect(harness.wsServer.listSessions()).toHaveLength(1);
      expect(
        harness.serverInternals.mobileTransport.isBound(
          mobile2.serverSocket as unknown as WebSocketLike,
        ),
      ).toBe(true);
      expect(mobileSession.isMobileSource(mobile2.serverSocket)).toBe(true);

      // 3. Explicit non-mobile clients over Relay must NEVER bind mobile transport or isMobileSource
      const nonMobileConfigs: Array<{
        clientId: string;
        clientType: "browser" | "cli" | "mcp" | "hub";
        clientInfo?: { appKind?: string };
        capabilities?: Record<string, unknown>;
      }> = [
        {
          clientId: "desktop-browser-host",
          clientType: "browser",
          capabilities: {
            [CLIENT_CAPS.browserHost]: {
              hostKind: "desktop app",
              supportedCommands: ["list_tabs"],
            },
          },
        },
        {
          clientId: "desktop-appkind",
          clientType: "browser",
          clientInfo: { appKind: "desktop" },
        },
        { clientId: "relay-cli", clientType: "cli" },
        { clientId: "relay-mcp", clientType: "mcp" },
        { clientId: "relay-hub", clientType: "hub" },
      ];

      for (const cfg of nonMobileConfigs) {
        const peer = await harness.connectRelayClient(cfg);
        expect(
          harness.serverInternals.mobileTransport.isBound(
            peer.serverSocket as unknown as WebSocketLike,
          ),
        ).toBe(false);
        const allSessions = harness.wsServer.listSessions();
        for (const session of allSessions) {
          expect(asInternals<SessionTestInternals>(session).isMobileSource(peer.serverSocket)).toBe(
            false,
          );
        }
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "delivers server_info unchunked synchronously before enabling chunkedSocket and binding mobile scheduler",
    async () => {
      const harness = await createMobileRelayServerHarness();

      // Use a small maxFrameBytes (256 B) so any frame sent AFTER chunkedSocket.enabled = true chunks,
      // while server_info (> 256 B) MUST still be emitted unchunked on wire frame 0!
      const mobile = await harness.connectRelayClient({
        clientId: "mobile-server-info-order",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.binaryChunkingV1]: true,
        },
        maxFrameBytes: 256,
      });

      expect(mobile.channel.wireFrames.length).toBeGreaterThanOrEqual(1);
      const firstWireFrame = mobile.channel.wireFrames[0]!;
      expect(typeof firstWireFrame).toBe("string");
      expect(Buffer.byteLength(firstWireFrame as string, "utf8")).toBeGreaterThan(256);
      expect(classifyWireFrameType(firstWireFrame)).toBe("status:server_info");

      // After sendHelloResponse, chunking is enabled and mobile transport is bound.
      expect(
        harness.serverInternals.chunkedSocket(mobile.serverSocket as unknown as WebSocketLike)
          .enabled,
      ).toBe(true);
      expect(
        harness.serverInternals.mobileTransport.isBound(
          mobile.serverSocket as unknown as WebSocketLike,
        ),
      ).toBe(true);

      // Subsequent large response (plugin catalog > 4 KiB) IS chunked into 0x31 frames and still decodes cleanly!
      const beforeCount = mobile.channel.wireFrames.length;
      const catalog = await mobile.client.getPluginCatalog();
      expect(catalog.map((entry) => entry.id)).toEqual(["demo-desktop-plugin"]);
      const postHandshakeFrames = mobile.channel.wireFrames.slice(beforeCount);
      expect(postHandshakeFrames.some((f) => classifyWireFrameType(f) === "chunked-frame")).toBe(
        true,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "preempts queued Lane 1 bulk responses with Lane 0 timeline/subscription/stream frames over a backpressured EncryptedRelaySocket while preserving SessionDelivery.permits()",
    async () => {
      const harness = await createMobileRelayServerHarness();
      const mobile = await harness.connectRelayClient({
        clientId: "mobile-two-lane-e2e",
        clientType: "mobile",
      });

      const created = await mobile.client.createAgent({
        cwd: harness.tempRoot,
        provider: "claude",
      });

      // Reset observed wire frames after agent creation so assertions cover only the contested burst.
      mobile.channel.wireFrames.length = 0;

      // Pause the EncryptedRelaySocket channel so the very first outbound frame occupies the wire.
      mobile.channel.pause();

      // 1. Trigger Lane 1 bulk frame #1: occupies the single in-flight slot on EncryptedRelaySocket.
      const providersPromise = mobile.client.getProvidersSnapshot();
      await expect.poll(() => mobile.channel.pendingCount).toBe(1);

      // 2. While providers snapshot is in flight, enqueue remaining Lane 1 bulk responses
      //    (plugin.catalog.get.response, usage.list_reports.update, usage.list_reports.response).
      const catalogPromise = mobile.client.getPluginCatalog();
      const usageUpdates: UsageReportEntry[] = [];
      const usagePromise = mobile.client.listUsageReports(undefined, (report) => {
        usageUpdates.push(report);
      });

      // Wait until all 3 deferred Lane 1 responses (catalog, usage.update, usage.response)
      // have completed their SessionDelivery.request handlers and queued inside mobileTransport.
      await expect.poll(() => harness.getUsageReportsCompletedCount()).toBe(1);
      await expect
        .poll(() =>
          harness.serverInternals.mobileTransport.queuedByteLength(
            mobile.serverSocket as unknown as WebSocketLike,
          ),
        )
        .toBeGreaterThan(0);

      // 3. Now fire Lane 0 interactive frames while Lane 1 is queued behind the held frame:
      //    - agent.timeline.set_subscription.response
      //    - fetch_agent_timeline_response
      //    - live agent_stream (triggered by sendMessage after subscription attaches)
      const serverEmittedStream = new Promise<void>((resolve) => {
        const unsub = harness.agentManager.subscribe(
          (event) => {
            if (event.type === "agent_stream" && event.agentId === created.id) {
              unsub();
              resolve();
            }
          },
          { replayState: false },
        );
      });
      const streamReceived = new Promise<void>((resolve) => {
        const unsub = mobile.client.on("agent_stream", (event) => {
          if (event.type === "agent_stream" && event.payload.agentId === created.id) {
            unsub();
            resolve();
          }
        });
      });
      const sub = mobile.client.subscribeAgentTimeline(created.id, () => undefined);
      const timelinePromise = mobile.client.fetchAgentTimeline(created.id, {
        direction: "tail",
        limit: 20,
      });
      const sendMsgPromise = mobile.client.sendMessage(created.id, "lane 0 interactive prompt");

      // Wait until the live agent_stream has been emitted and enqueued into Lane 0 alongside
      // set_subscription.response and fetch_agent_timeline_response before releasing the wire.
      await serverEmittedStream;
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Release the Relay channel so frames drain one-by-one through the unified pump.
      mobile.channel.resume();

      // Every single Lane 0 and deferred Lane 1 call must succeed cleanly (proving SessionDelivery.permits() passed!).
      const [providers, catalog, usage, timeline] = await Promise.all([
        providersPromise,
        catalogPromise,
        usagePromise,
        timelinePromise,
        sub.ready,
        sendMsgPromise,
        streamReceived,
      ]);
      sub();

      expect(providers.entries).toEqual([]);
      expect(catalog.map((p) => p.id)).toEqual(["demo-desktop-plugin"]);
      expect(usageUpdates.map((r) => r.id)).toEqual(["fixture:claude-usage"]);
      expect(usage.reports.map((r) => r.id)).toEqual(["fixture:claude-usage"]);
      expect(timeline.agentId).toBe(created.id);
      expect(timeline.error).toBeNull();

      // Verify exact wire order on EncryptedRelaySocket:
      const wireTypes = mobile.channel.wireFrames.map(classifyWireFrameType);
      expect(wireTypes[0]).toBe("get_providers_snapshot_response");

      const subRespIdx = wireTypes.indexOf("agent.timeline.set_subscription.response");
      const timelineRespIdx = wireTypes.indexOf("fetch_agent_timeline_response");
      const streamIdx = wireTypes.indexOf("agent_stream");
      const catalogIdx = wireTypes.indexOf("plugin.catalog.get.response");
      const usageUpdateIdx = wireTypes.indexOf("usage.list_reports.update");
      const usageRespIdx = wireTypes.indexOf("usage.list_reports.response");

      expect(subRespIdx).toBeGreaterThan(0);
      expect(timelineRespIdx).toBeGreaterThan(0);
      expect(streamIdx).toBeGreaterThan(0);
      expect(catalogIdx).toBeGreaterThan(0);
      expect(usageUpdateIdx).toBeGreaterThan(0);
      expect(usageRespIdx).toBeGreaterThan(0);

      // All Lane 0 frames jumped ahead of ALL queued Lane 1 frames!
      expect(subRespIdx).toBeLessThan(catalogIdx);
      expect(timelineRespIdx).toBeLessThan(catalogIdx);
      expect(streamIdx).toBeLessThan(catalogIdx);

      // Strict FIFO preserved within Lane 1 (catalog -> usage.update -> usage.response).
      expect(catalogIdx).toBeLessThan(usageUpdateIdx);
      expect(usageUpdateIdx).toBeLessThan(usageRespIdx);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "keeps non-mobile Relay clients on direct passthrough without mobile scheduler queueing or Lane 0 reordering",
    async () => {
      const harness = await createMobileRelayServerHarness();
      const cli = await harness.connectRelayClient({
        clientId: "relay-cli-passthrough",
        clientType: "cli",
      });
      const created = await cli.client.createAgent({
        cwd: harness.tempRoot,
        provider: "claude",
      });
      cli.channel.wireFrames.length = 0;

      cli.channel.pause();
      const providersPromise = cli.client.getProvidersSnapshot();
      await expect.poll(() => cli.channel.pendingCount).toBe(1);

      const catalogPromise = cli.client.getPluginCatalog();
      const timelinePromise = cli.client.fetchAgentTimeline(created.id, {
        direction: "tail",
        limit: 10,
      });

      // Wait for server handlers to queue directly on ChunkedTransport, NEVER in mobileTransport.
      await expect
        .poll(() =>
          harness.serverInternals.mobileTransport.queuedByteLength(
            cli.serverSocket as unknown as WebSocketLike,
          ),
        )
        .toBe(0);
      expect(
        harness.serverInternals.mobileTransport.isBound(
          cli.serverSocket as unknown as WebSocketLike,
        ),
      ).toBe(false);

      // Give both inbound requests a turn to reach ChunkedTransport before resuming.
      await new Promise((resolve) => setTimeout(resolve, 25));
      cli.channel.resume();

      const [providers, catalog, timeline] = await Promise.all([
        providersPromise,
        catalogPromise,
        timelinePromise,
      ]);
      expect(providers.entries).toEqual([]);
      expect(catalog.map((p) => p.id)).toEqual(["demo-desktop-plugin"]);
      expect(timeline.agentId).toBe(created.id);

      const wireTypes = cli.channel.wireFrames.map(classifyWireFrameType);
      const catalogIdx = wireTypes.indexOf("plugin.catalog.get.response");
      const timelineIdx = wireTypes.indexOf("fetch_agent_timeline_response");
      expect(catalogIdx).toBeGreaterThan(0);
      expect(timelineIdx).toBeGreaterThan(catalogIdx);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "tears down pending mobile outbound queues cleanly on disconnect and socket error without unhandled rejections",
    async () => {
      const harness = await createMobileRelayServerHarness();
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);

      try {
        // Case A: abrupt disconnect while frames are held in flight and queued in both lanes.
        const mobileClose = await harness.connectRelayClient({
          clientId: "mobile-disconnect-teardown",
          clientType: "mobile",
        });
        mobileClose.channel.pause();

        const p1 = mobileClose.client.getProvidersSnapshot().catch((err) => err);
        await expect.poll(() => mobileClose.channel.pendingCount).toBe(1);
        const p2 = mobileClose.client.getPluginCatalog().catch((err) => err);
        const p3 = mobileClose.client.fetchAgents().catch((err) => err);

        await expect
          .poll(() =>
            harness.serverInternals.mobileTransport.queuedByteLength(
              mobileClose.serverSocket as unknown as WebSocketLike,
            ),
          )
          .toBeGreaterThan(0);

        mobileClose.serverSocket.close(1006, "network dropped");

        await expect
          .poll(() =>
            harness.serverInternals.mobileTransport.isBound(
              mobileClose.serverSocket as unknown as WebSocketLike,
            ),
          )
          .toBe(false);
        expect(
          harness.serverInternals.mobileTransport.queuedByteLength(
            mobileClose.serverSocket as unknown as WebSocketLike,
          ),
        ).toBe(0);

        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        expect(r1).toBeInstanceOf(Error);
        expect(r2).toBeInstanceOf(Error);
        expect(r3).toBeInstanceOf(Error);

        // Case B: socket error event tears down pending mobile outbound sends cleanly.
        const mobileErr = await harness.connectRelayClient({
          clientId: "mobile-error-teardown",
          clientType: "mobile",
        });
        mobileErr.channel.pause();

        const e1 = mobileErr.client.getProvidersSnapshot().catch((err) => err);
        await expect.poll(() => mobileErr.channel.pendingCount).toBe(1);
        const e2 = mobileErr.client.getPluginCatalog().catch((err) => err);

        await expect
          .poll(() =>
            harness.serverInternals.mobileTransport.queuedByteLength(
              mobileErr.serverSocket as unknown as WebSocketLike,
            ),
          )
          .toBeGreaterThan(0);

        mobileErr.emitter.emit("error", new Error("relay stream broken"));
        mobileErr.serverSocket.close(1006, "relay stream broken");

        await expect
          .poll(() =>
            harness.serverInternals.mobileTransport.isBound(
              mobileErr.serverSocket as unknown as WebSocketLike,
            ),
          )
          .toBe(false);
        expect(
          harness.serverInternals.mobileTransport.queuedByteLength(
            mobileErr.serverSocket as unknown as WebSocketLike,
          ),
        ).toBe(0);

        const [er1, er2] = await Promise.all([e1, e2]);
        expect(er1).toBeInstanceOf(Error);
        expect(er2).toBeInstanceOf(Error);

        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe("Cross-layer mobile Relay fast path (E2E: T02 + T03 + T04 + T05)", () => {
  test(
    "strips large desktop plugin bundles for mobile on cold connect and warm reconnect while serving full bundles to desktop, cli, mcp, and hub Relay clients",
    async () => {
      const makeDesktopPlugin = (id: string, byteSize: number) => {
        const prefix = `export const pluginId = "${id}"; export const payload = "`;
        const suffix = `";`;
        const fill = "P".repeat(Math.max(0, byteSize - prefix.length - suffix.length));
        const clientBundle = `${prefix}${fill}${suffix}`;
        const clientBundleHash = createHash("sha256").update(clientBundle, "utf8").digest("hex");
        return { id, clientBundle, clientBundleHash };
      };

      const desktopPlugins = [
        makeDesktopPlugin("paseo-board", 110_000),
        makeDesktopPlugin("paseo-lumen", 85_000),
        makeDesktopPlugin("paseo-bg-shell", 65_000),
      ];
      const expectedTotalDesktopBundleBytes = desktopPlugins.reduce(
        (sum, p) => sum + Buffer.byteLength(p.clientBundle, "utf8"),
        0,
      );
      expect(expectedTotalDesktopBundleBytes).toBeGreaterThanOrEqual(250_000);

      const harness = await createMobileRelayServerHarness({
        plugins: desktopPlugins,
      });

      // Shared persistent bundle cache across cold connect -> disconnect -> warm reconnect.
      let persistedBundles: PluginClientBundle[] = [];
      let replaceCount = 0;
      const createPersistentStore = (): PluginClientBundleStore => ({
        async load() {
          return persistedBundles.map((entry) => ({ ...entry }));
        },
        async replace(bundles) {
          persistedBundles = bundles.map((entry) => ({ ...entry }));
          replaceCount += 1;
        },
      });

      // 1. Mobile cold connect: receives every plugin ID with clientBundle === "" and
      //    EMPTY_PLUGIN_BUNDLE_SHA256 in < 2 KB wire payload.
      const mobileCold = await harness.connectRelayClient({
        clientId: "mobile-plugin-cache-client",
        clientType: "mobile",
        createPluginClientBundleStore: createPersistentStore,
      });
      mobileCold.channel.wireFrames.length = 0;

      const coldCatalog = await mobileCold.client.getPluginCatalog();
      expect(coldCatalog.map((entry) => entry.id)).toEqual(desktopPlugins.map((p) => p.id));
      for (const entry of coldCatalog) {
        expect(entry.clientBundle).toBe("");
        expect(entry.clientBundleHash).toBe(EMPTY_PLUGIN_BUNDLE_SHA256);
      }

      const mobileColdWireBytes = sumWireBytes(mobileCold.channel.wireFrames);
      expect(mobileColdWireBytes).toBeLessThan(2048);

      const coldWireResp = mobileCold.channel.wireFrames.find(
        (frame) => classifyWireFrameType(frame) === "plugin.catalog.get.response",
      );
      expect(typeof coldWireResp).toBe("string");
      const coldWireParsed = JSON.parse(coldWireResp as string) as {
        message: {
          payload: {
            plugins: Array<{ id: string; clientBundle?: string; clientBundleHash?: string }>;
          };
        };
      };
      expect(coldWireParsed.message.payload.plugins).toHaveLength(desktopPlugins.length);
      for (const plugin of coldWireParsed.message.payload.plugins) {
        expect(plugin.clientBundle).toBe("");
        expect(plugin.clientBundleHash).toBe(EMPTY_PLUGIN_BUNDLE_SHA256);
      }

      // Wait for async persistence of EMPTY_PLUGIN_BUNDLE_SHA256 entries, then disconnect.
      await expect.poll(() => replaceCount).toBe(1);
      expect(persistedBundles).toHaveLength(desktopPlugins.length);
      expect(
        persistedBundles.every(
          (entry) =>
            entry.clientBundle === "" && entry.clientBundleHash === EMPTY_PLUGIN_BUNDLE_SHA256,
        ),
      ).toBe(true);
      await mobileCold.close();

      // 2. Mobile warm reconnect with cachedClientBundles containing EMPTY_PLUGIN_BUNDLE_SHA256:
      //    succeeds cleanly AND wire response omits clientBundle entirely.
      const mobileWarm = await harness.connectRelayClient({
        clientId: "mobile-plugin-cache-client",
        clientType: "mobile",
        createPluginClientBundleStore: createPersistentStore,
      });
      mobileWarm.channel.wireFrames.length = 0;

      const warmCatalog = await mobileWarm.client.getPluginCatalog();
      expect(warmCatalog.map((entry) => entry.id)).toEqual(desktopPlugins.map((p) => p.id));
      for (const entry of warmCatalog) {
        expect(entry.clientBundle).toBe("");
        expect(entry.clientBundleHash).toBe(EMPTY_PLUGIN_BUNDLE_SHA256);
      }

      const mobileWarmWireBytes = sumWireBytes(mobileWarm.channel.wireFrames);
      expect(mobileWarmWireBytes).toBeLessThan(2048);
      expect(mobileWarmWireBytes).toBeLessThan(mobileColdWireBytes);

      const warmWireResp = mobileWarm.channel.wireFrames.find(
        (frame) => classifyWireFrameType(frame) === "plugin.catalog.get.response",
      );
      expect(typeof warmWireResp).toBe("string");
      const warmWireParsed = JSON.parse(warmWireResp as string) as {
        message: {
          payload: {
            plugins: Array<{ id: string; clientBundle?: string; clientBundleHash?: string }>;
          };
        };
      };
      expect(warmWireParsed.message.payload.plugins).toHaveLength(desktopPlugins.length);
      for (const plugin of warmWireParsed.message.payload.plugins) {
        expect("clientBundle" in plugin).toBe(false);
        expect(plugin.clientBundleHash).toBe(EMPTY_PLUGIN_BUNDLE_SHA256);
      }

      // 3. Desktop (browser_host & appKind: "desktop") AND Relay cli/mcp/hub clients receive
      //    full 260 KB desktop clientBundle payloads with zero mobile interference.
      const nonMobilePeers: Array<{
        clientId: string;
        clientType: "browser" | "cli" | "mcp" | "hub";
        clientInfo?: { appKind?: string };
        capabilities?: Record<string, unknown>;
      }> = [
        {
          clientId: "desktop-browser-host-catalog",
          clientType: "browser",
          capabilities: {
            [CLIENT_CAPS.browserHost]: {
              hostKind: "desktop app",
              supportedCommands: ["list_tabs"],
            },
          },
        },
        {
          clientId: "desktop-appkind-catalog",
          clientType: "browser",
          clientInfo: { appKind: "desktop" },
        },
        { clientId: "relay-cli-catalog", clientType: "cli" },
        { clientId: "relay-mcp-catalog", clientType: "mcp" },
        { clientId: "relay-hub-catalog", clientType: "hub" },
      ];

      for (const cfg of nonMobilePeers) {
        const peer = await harness.connectRelayClient(cfg);
        peer.channel.wireFrames.length = 0;

        const catalog = await peer.client.getPluginCatalog();
        expect(catalog).toHaveLength(desktopPlugins.length);
        for (let i = 0; i < desktopPlugins.length; i += 1) {
          expect(catalog[i]!.id).toBe(desktopPlugins[i]!.id);
          expect(catalog[i]!.clientBundle).toBe(desktopPlugins[i]!.clientBundle);
          expect(catalog[i]!.clientBundleHash).toBe(desktopPlugins[i]!.clientBundleHash);
        }

        const peerWireBytes = sumWireBytes(peer.channel.wireFrames);
        expect(peerWireBytes).toBeGreaterThan(250_000);
        expect(peerWireBytes).toBeGreaterThan(mobileColdWireBytes * 100);
      }
    },
    TEST_TIMEOUT_MS,
  );

  const HEAVY_HISTORY_TURN_COUNT = 10;
  const HEAVY_HISTORY_FAILED_ERROR_MSG = "EACCES permission denied on /etc/shadow";
  const HEAVY_HISTORY_TURN_METRICS = [{ label: "Tokens", value: "12.4k" }];

  function buildHeavyCrossLayerHistory(): TimelineEntry[] {
    const TOOLS_PER_TURN = 15;
    const FAILED_TURN = 8;
    const FAILED_TOOL_INDEX = 7;
    const METRICS_TURN = 9;
    const BLANK_ASSISTANT_TURN = 10;

    const historyEntries: TimelineEntry[] = [];
    let tsMs = Date.parse("2026-12-27T01:00:00.000Z");
    const nextTs = () => {
      tsMs += 1_000;
      return new Date(tsMs).toISOString();
    };

    for (let turn = 1; turn <= HEAVY_HISTORY_TURN_COUNT; turn += 1) {
      const turnId = `hist-turn-${String(turn).padStart(2, "0")}`;
      historyEntries.push(
        {
          provider: "claude",
          turnId,
          timestamp: nextTs(),
          item: {
            type: "user_message",
            text: `User prompt for turn ${turn}: audit module ${turn}.`,
          },
        },
        {
          provider: "claude",
          turnId,
          timestamp: nextTs(),
          item: {
            type: "reasoning",
            text:
              `SECRET_REASONING_TOKEN_T${String(turn).padStart(2, "0")} ` +
              `internal chain-of-thought for turn ${turn} ` +
              "R".repeat(4_500),
          },
        },
      );

      for (let toolIdx = 1; toolIdx <= TOOLS_PER_TURN; toolIdx += 1) {
        const isFailed = turn === FAILED_TURN && toolIdx === FAILED_TOOL_INDEX;
        const isMetricsRow = turn === METRICS_TURN && toolIdx === TOOLS_PER_TURN;
        const callId = `hist-t${turn}-c${toolIdx}`;
        const uniquePayload = `turn-${turn}-tool-${toolIdx}-payload:` + "X".repeat(5_000);
        const metricsField = isMetricsRow ? { turnMetrics: HEAVY_HISTORY_TURN_METRICS } : {};

        if (isFailed) {
          historyEntries.push({
            provider: "claude",
            turnId,
            timestamp: nextTs(),
            item: {
              type: "tool_call",
              callId,
              name: "Bash",
              status: "failed",
              error: { message: HEAVY_HISTORY_FAILED_ERROR_MSG },
              detail: {
                type: "shell",
                command: "cat /etc/shadow",
                exitCode: 1,
                output: uniquePayload,
              },
            },
          });
        } else if (toolIdx % 3 === 1) {
          historyEntries.push({
            provider: "claude",
            turnId,
            timestamp: nextTs(),
            ...metricsField,
            item: {
              type: "tool_call",
              callId,
              name: "Bash",
              status: "completed",
              error: null,
              detail: {
                type: "shell",
                command: `rg pattern_${turn}_${toolIdx} packages/server`,
                exitCode: 0,
                output: uniquePayload,
              },
            },
          });
        } else if (toolIdx % 3 === 2) {
          historyEntries.push({
            provider: "claude",
            turnId,
            timestamp: nextTs(),
            ...metricsField,
            item: {
              type: "tool_call",
              callId,
              name: "Read",
              status: "completed",
              error: null,
              detail: {
                type: "read",
                filePath: `packages/server/src/module_${turn}_${toolIdx}.ts`,
                content: uniquePayload,
              },
            },
          });
        } else {
          historyEntries.push({
            provider: "claude",
            turnId,
            timestamp: nextTs(),
            ...metricsField,
            item: {
              type: "tool_call",
              callId,
              name: "Edit",
              status: "completed",
              error: null,
              detail: {
                type: "edit",
                filePath: `packages/server/src/module_${turn}_${toolIdx}.ts`,
                unifiedDiff: `--- a/file.ts\n+++ b/file.ts\n+${uniquePayload}`,
              },
            },
          });
        }
      }

      if (turn === BLANK_ASSISTANT_TURN) {
        historyEntries.push({
          provider: "claude",
          turnId,
          timestamp: nextTs(),
          item: {
            type: "assistant_message",
            text: "   ",
            messageId: `hist-turn-${turn}-blank`,
          },
        });
      }

      historyEntries.push({
        provider: "claude",
        turnId,
        timestamp: nextTs(),
        item: {
          type: "assistant_message",
          text: `Assistant reply for turn ${turn}: completed 15 tool checks.`,
          messageId: `hist-turn-${turn}-final`,
        },
      });
    }

    return historyEntries;
  }

  test(
    "serves zero-blob mobile_digest with adaptive visible-message windowing and streams a zero-gap live turn with settledBefore and Lane 0 preemption over Relay",
    async () => {
      const LIVE_PROMPT = "RUN_CROSS_LAYER_LIVE_TURN";
      const LIVE_REASONING_SENTINEL_1 = "LIVE_SECRET_REASONING_CHUNK_ALPHA";
      const LIVE_REASONING_SENTINEL_2 = "LIVE_SECRET_REASONING_CHUNK_BETA";
      const LIVE_FINAL_ANSWER = "Live turn completed cleanly over mobile Relay.";
      let capturedLiveTurnId = "";

      const liveTurnScripts = new Map<string, LiveTurnScript>([
        [
          LIVE_PROMPT,
          (emit, turnId) => {
            capturedLiveTurnId = turnId;
            emit({ type: "turn_started", provider: "claude" });
            emit({
              type: "timeline",
              provider: "claude",
              item: { type: "reasoning", text: LIVE_REASONING_SENTINEL_1 },
            });
            emit({
              type: "timeline",
              provider: "claude",
              item: { type: "reasoning", text: LIVE_REASONING_SENTINEL_2 },
            });
            emit({
              type: "timeline",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "live-call-1",
                name: "Bash",
                status: "running",
                error: null,
                detail: { type: "shell", command: "npm run typecheck" },
              },
            });
            emit({
              type: "timeline",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "live-call-1",
                name: "Bash",
                status: "completed",
                error: null,
                detail: {
                  type: "shell",
                  command: "npm run typecheck",
                  exitCode: 0,
                  output: "typecheck passed\n" + "L".repeat(6_000),
                },
              },
            });
            emit({
              type: "timeline",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "live-call-2",
                name: "Read",
                status: "running",
                error: null,
                detail: { type: "read", filePath: "packages/server/src/server/session.ts" },
              },
            });
            emit({
              type: "timeline",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "live-call-2",
                name: "Read",
                status: "completed",
                error: null,
                detail: {
                  type: "read",
                  filePath: "packages/server/src/server/session.ts",
                  content: "export class Session {}\n" + "R".repeat(6_000),
                },
              },
            });
            // Blank/whitespace assistant_message must pass through untouched without closing mobile_steps.
            emit({
              type: "timeline",
              provider: "claude",
              item: { type: "assistant_message", text: "   ", messageId: "live-msg-blank" },
            });
            // Final non-blank assistant_message closes mobile_steps via seq-free/epoch-free settledBefore.
            emit({
              type: "timeline",
              provider: "claude",
              item: {
                type: "assistant_message",
                text: LIVE_FINAL_ANSWER,
                messageId: "live-msg-final",
              },
            });
            emit({
              type: "turn_completed",
              provider: "claude",
              usage: { inputTokens: 120, outputTokens: 45 },
            });
          },
        ],
      ]);

      const largeBundle = "export const bundle = '" + "B".repeat(220_000) + "';";
      const harness = await createMobileRelayServerHarness({
        useSqliteTimeline: true,
        agentStreamCoalesceWindowMs: 0,
        liveTurnScripts,
        plugins: [
          {
            id: "paseo-heavy-plugin",
            clientBundle: largeBundle,
            clientBundleHash: createHash("sha256").update(largeBundle, "utf8").digest("hex"),
          },
        ],
      });

      expect(harness.database).not.toBeNull();
      expect(harness.timeline).toBeDefined();
      expect(harness.blobStore).not.toBeNull();
      const database = harness.database!;
      const timeline = harness.timeline!;
      const blobStore = harness.blobStore!;

      const mobile = await harness.connectRelayClient({
        clientId: "mobile-sqlite-e2e",
        clientType: "mobile",
      });
      const desktop = await harness.connectRelayClient({
        clientId: "desktop-sqlite-e2e",
        clientType: "browser",
        clientInfo: { appKind: "desktop" },
        capabilities: {
          [CLIENT_CAPS.browserHost]: {
            hostKind: "desktop app",
            supportedCommands: ["list_tabs"],
          },
        },
      });

      const created = await mobile.client.createAgent({
        cwd: harness.tempRoot,
        provider: "claude",
      });

      const FAILED_ERROR_MSG = HEAVY_HISTORY_FAILED_ERROR_MSG;
      const EXPECTED_TURN_METRICS = HEAVY_HISTORY_TURN_METRICS;
      const historyEntries = buildHeavyCrossLayerHistory();

      await timeline.append({ agentId: created.id }, historyEntries);
      // Clear active in-memory ring buffer so all timeline fetches read directly from SQLite.
      timeline.releaseActiveBuffer(created.id);

      // Verify Zstd blobs were genuinely externalized in timeline_blobs and classify their hashes.
      const dbStats = database.read((sql) => {
        const blobCount = sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM timeline_blobs")!.n;
        const rows = sql.all<{
          item_type: string;
          row: string;
          payload_blob_hash: string | null;
        }>(
          "SELECT item_type, row, payload_blob_hash FROM timeline_rows WHERE payload_blob_hash IS NOT NULL",
        );
        const completedNonSpilledToolHashes = new Set<string>();
        const failedToolBlobHashes = new Set<string>();
        const reasoningBlobHashes = new Set<string>();
        for (const r of rows) {
          if (!r.payload_blob_hash) continue;
          const skel = JSON.parse(r.row) as { s?: string; sp?: number };
          if (r.item_type === "tool_call") {
            if (skel.s === "completed" && skel.sp !== 1) {
              completedNonSpilledToolHashes.add(r.payload_blob_hash);
            } else if (skel.s === "failed") {
              failedToolBlobHashes.add(r.payload_blob_hash);
            }
          } else if (r.item_type === "reasoning") {
            reasoningBlobHashes.add(r.payload_blob_hash);
          }
        }
        return {
          blobCount,
          completedNonSpilledToolHashes,
          failedToolBlobHashes,
          reasoningBlobHashes,
        };
      });

      expect(dbStats.blobCount).toBeGreaterThanOrEqual(150);
      expect(dbStats.completedNonSpilledToolHashes.size).toBeGreaterThanOrEqual(140);
      expect(dbStats.failedToolBlobHashes.size).toBe(1);
      expect(dbStats.reasoningBlobHashes.size).toBe(HEAVY_HISTORY_TURN_COUNT);

      // Instrument TimelineBlobStore read paths to count every Zstd blob decompression.
      const decompressedHashes: string[] = [];
      const origRead = blobStore.read.bind(blobStore);
      const origReadMany = blobStore.readMany.bind(blobStore);
      const origReadAsync = blobStore.readAsync.bind(blobStore);
      const origReadManyAsync = blobStore.readManyAsync.bind(blobStore);
      vi.spyOn(blobStore, "read").mockImplementation((sql, hash) => {
        decompressedHashes.push(hash);
        return origRead(sql, hash);
      });
      vi.spyOn(blobStore, "readMany").mockImplementation((sql, hashes) => {
        decompressedHashes.push(...hashes);
        return origReadMany(sql, hashes);
      });
      vi.spyOn(blobStore, "readAsync").mockImplementation((db, hash) => {
        decompressedHashes.push(hash);
        return origReadAsync(db, hash);
      });
      vi.spyOn(blobStore, "readManyAsync").mockImplementation((db, hashes) => {
        decompressedHashes.push(...hashes);
        return origReadManyAsync(db, hashes);
      });

      // 1. Mobile fetches tail (limit: 40, wholeTurns: true) over Relay in a SINGLE RTT.
      decompressedHashes.length = 0;
      mobile.channel.wireFrames.length = 0;

      const mobileTimeline = await mobile.client.fetchAgentTimeline(created.id, {
        direction: "tail",
        limit: 40,
        wholeTurns: true,
      });

      const mobileTimelineWireFrames = mobile.channel.wireFrames.filter(
        (frame) => classifyWireFrameType(frame) === "fetch_agent_timeline_response",
      );
      expect(mobileTimelineWireFrames).toHaveLength(1);
      const mobileTimelineWireBytes = sumWireBytes(mobile.channel.wireFrames);

      expect(mobileTimeline.error).toBeNull();

      // Adaptive visible-message windowing returned >= 8 visible messages in a SINGLE RTT.
      const mobileVisibleMessages = mobileTimeline.entries.filter(
        (entry) =>
          entry.item.type === "user_message" ||
          (entry.item.type === "assistant_message" && entry.item.text.trim().length > 0),
      );
      expect(mobileVisibleMessages.length).toBeGreaterThanOrEqual(8);

      // Process rows compacted into ultra-compact mobile_steps; 0 reasoning leaked.
      expect(mobileTimeline.entries.some((entry) => entry.item.type === "reasoning")).toBe(false);
      const serializedMobileEntries = JSON.stringify(mobileTimeline.entries);
      expect(serializedMobileEntries).not.toContain("SECRET_REASONING_TOKEN_");

      const mobileStepsEntries = mobileTimeline.entries.filter(
        (entry) => entry.item.type === "tool_call",
      );
      expect(mobileStepsEntries.length).toBeGreaterThanOrEqual(4);
      for (const entry of mobileStepsEntries) {
        expect(entry.item.type).toBe("tool_call");
        if (entry.item.type === "tool_call") {
          expect(entry.item.name).toBe("mobile_steps");
          expect(entry.item.detail.type).toBe("plain_text");
          if (entry.item.detail.type === "plain_text") {
            expect((entry.item.detail.text ?? "").length).toBeLessThanOrEqual(600);
          }
        }
      }

      // Turn 8 failed tool error preserved in mobile_steps card.
      const turn8Steps = mobileStepsEntries.find((entry) => entry.turnId === "hist-turn-08");
      expect(turn8Steps).toBeDefined();
      if (turn8Steps?.item.type === "tool_call" && turn8Steps.item.detail.type === "plain_text") {
        expect(turn8Steps.item.detail.label).toContain("1 failed");
        expect(turn8Steps.item.detail.text).toContain(FAILED_ERROR_MSG);
      }

      // Turn 9 compact turnMetrics preserved on compacted mobile_steps entry without spilling.
      const turn9Steps = mobileStepsEntries.find((entry) => entry.turnId === "hist-turn-09");
      expect(turn9Steps?.turnMetrics).toEqual(EXPECTED_TURN_METRICS);

      // Turn 10 blank assistant_message preserved intact (not compacted or swallowed).
      const blankAssistantHistory = mobileTimeline.entries.find(
        (entry) =>
          entry.turnId === "hist-turn-10" &&
          entry.item.type === "assistant_message" &&
          entry.item.text.trim().length === 0,
      );
      expect(blankAssistantHistory).toBeDefined();

      // Zero completed non-spilled tool blob decompressions (and zero reasoning decompressions)!
      const mobileCompletedToolDecompressions = decompressedHashes.filter((h) =>
        dbStats.completedNonSpilledToolHashes.has(h),
      );
      const mobileReasoningDecompressions = decompressedHashes.filter((h) =>
        dbStats.reasoningBlobHashes.has(h),
      );
      const mobileFailedToolDecompressions = decompressedHashes.filter((h) =>
        dbStats.failedToolBlobHashes.has(h),
      );
      expect(mobileCompletedToolDecompressions).toHaveLength(0);
      expect(mobileReasoningDecompressions).toHaveLength(0);
      expect(mobileFailedToolDecompressions).toHaveLength(1);

      // 2. Desktop fetching the SAME agent gets full uncompacted tool_call + reasoning rows.
      decompressedHashes.length = 0;
      desktop.channel.wireFrames.length = 0;

      const desktopTimeline = await desktop.client.fetchAgentTimeline(created.id, {
        direction: "tail",
        limit: 40,
        wholeTurns: true,
      });
      const desktopTimelineWireBytes = sumWireBytes(desktop.channel.wireFrames);

      expect(desktopTimeline.error).toBeNull();
      const desktopReasoningEntries = desktopTimeline.entries.filter(
        (entry) => entry.item.type === "reasoning",
      );
      const desktopToolEntries = desktopTimeline.entries.filter(
        (entry) => entry.item.type === "tool_call",
      );
      expect(desktopReasoningEntries.length).toBeGreaterThanOrEqual(2);
      expect(
        desktopReasoningEntries.some(
          (entry) =>
            entry.item.type === "reasoning" && entry.item.text.includes("SECRET_REASONING_TOKEN_"),
        ),
      ).toBe(true);
      expect(desktopToolEntries.length).toBeGreaterThanOrEqual(30);
      expect(
        desktopToolEntries.every(
          (entry) => entry.item.type === "tool_call" && entry.item.name !== "mobile_steps",
        ),
      ).toBe(true);
      expect(
        decompressedHashes.filter((h) => dbStats.completedNonSpilledToolHashes.has(h)).length,
      ).toBeGreaterThanOrEqual(25);
      // Even though mobile returned >= 8 visible messages (4+ turns) vs desktop's ~2-3 turns,
      // mobile's wire payload is orders of magnitude smaller than desktop's!
      expect(mobileTimelineWireBytes).toBeLessThan(desktopTimelineWireBytes / 10);

      // 3. Stream a live turn (reasoning chunks + multiple tool calls + blank assistant_message +
      //    final assistant_message + turn_completed) over Relay while Lane 1 bulk responses are queued.
      type AgentStreamMsg = Extract<SessionOutboundMessage, { type: "agent_stream" }>;
      const receivedLiveStreams: AgentStreamMsg["payload"][] = [];
      let resolveClientTurnCompleted!: () => void;
      const clientTurnCompleted = new Promise<void>((resolve) => {
        resolveClientTurnCompleted = resolve;
      });

      const sub = mobile.client.subscribeAgentTimeline(created.id, (message) => {
        if (message.type === "agent_stream") {
          receivedLiveStreams.push(message.payload);
          if (message.payload.event.type === "turn_completed") {
            resolveClientTurnCompleted();
          }
        }
      });
      await sub.ready;

      mobile.channel.wireFrames.length = 0;
      mobile.channel.pause();

      // Occupy the single in-flight Relay slot with Lane 1 providers snapshot, then queue
      // Lane 1 plugin catalog + usage reports behind it.
      const providersPromise = mobile.client.getProvidersSnapshot();
      await expect.poll(() => mobile.channel.pendingCount).toBe(1);

      const catalogPromise = mobile.client.getPluginCatalog();
      const usageUpdates: UsageReportEntry[] = [];
      const usagePromise = mobile.client.listUsageReports(undefined, (report) => {
        usageUpdates.push(report);
      });
      await expect.poll(() => harness.getUsageReportsCompletedCount()).toBe(1);
      await expect
        .poll(() =>
          harness.serverInternals.mobileTransport.queuedByteLength(
            mobile.serverSocket as unknown as WebSocketLike,
          ),
        )
        .toBeGreaterThan(0);

      // Fire the scripted live turn AND a Lane 0 timeline fetch while Lane 1 bulk frames are queued.
      const serverTurnCompleted = new Promise<void>((resolve) => {
        const unsub = harness.agentManager.subscribe(
          (event) => {
            if (
              event.type === "agent_stream" &&
              event.agentId === created.id &&
              event.event.type === "turn_completed"
            ) {
              unsub();
              resolve();
            }
          },
          { replayState: false },
        );
      });

      const sendMsgPromise = mobile.client.sendMessage(created.id, LIVE_PROMPT);
      await serverTurnCompleted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const queuedAfterLiveStream = harness.serverInternals.mobileTransport.queuedByteLength(
        mobile.serverSocket as unknown as WebSocketLike,
      );
      const lane0TimelinePromise = mobile.client.fetchAgentTimeline(created.id, {
        direction: "tail",
        limit: 20,
      });
      // Wait deterministically until fetch_agent_timeline_response is queued in Lane 0.
      await expect
        .poll(() =>
          harness.serverInternals.mobileTransport.queuedByteLength(
            mobile.serverSocket as unknown as WebSocketLike,
          ),
        )
        .toBeGreaterThan(queuedAfterLiveStream);

      mobile.channel.resume();

      const [providers, catalog, usage, lane0Timeline] = await Promise.all([
        providersPromise,
        catalogPromise,
        usagePromise,
        lane0TimelinePromise,
        sendMsgPromise,
        clientTurnCompleted,
      ]);
      sub();

      expect(providers.entries).toEqual([]);
      expect(catalog.map((p) => p.id)).toEqual(["paseo-heavy-plugin"]);
      expect(catalog[0]!.clientBundle).toBe("");
      expect(catalog[0]!.clientBundleHash).toBe(EMPTY_PLUGIN_BUNDLE_SHA256);
      expect(usageUpdates.map((r) => r.id)).toEqual(["fixture:claude-usage"]);
      expect(usage.reports.map((r) => r.id)).toEqual(["fixture:claude-usage"]);
      expect(lane0Timeline.error).toBeNull();
      expect(capturedLiveTurnId).toMatch(/^live-turn-e2e-\d+$/);

      // Verify zero-gap contiguous seq across ALL sequenced live agent_stream frames!
      const sequencedFrames = receivedLiveStreams.filter(
        (payload): payload is AgentStreamMsg["payload"] & { seq: number } =>
          typeof payload.seq === "number",
      );
      // Expect: user_message + 2 reasoning chunks + 4 tool_call updates + blank assistant + final assistant = 9
      expect(sequencedFrames).toHaveLength(9);
      for (let i = 0; i < sequencedFrames.length; i += 1) {
        expect(typeof sequencedFrames[i]!.epoch).toBe("string");
        expect(sequencedFrames[i]!.epoch!.length).toBeGreaterThan(0);
        if (i > 0) {
          expect(sequencedFrames[i]!.seq).toBe(sequencedFrames[i - 1]!.seq + 1);
        }
      }

      // No live reasoning text leaked anywhere on the live stream!
      const serializedLiveStreams = JSON.stringify(receivedLiveStreams);
      expect(serializedLiveStreams).not.toContain(LIVE_REASONING_SENTINEL_1);
      expect(serializedLiveStreams).not.toContain(LIVE_REASONING_SENTINEL_2);

      // Locate blank assistant_message, settledBefore, and final assistant_message in exact arrival order.
      const blankAssistantIdx = receivedLiveStreams.findIndex(
        (p) =>
          p.event.type === "timeline" &&
          p.event.item.type === "assistant_message" &&
          p.event.item.text === "   ",
      );
      const finalAssistantIdx = receivedLiveStreams.findIndex(
        (p) =>
          p.event.type === "timeline" &&
          p.event.item.type === "assistant_message" &&
          p.event.item.text === LIVE_FINAL_ANSWER,
      );
      const settledFrames = receivedLiveStreams.filter(
        (p) =>
          p.event.type === "timeline" &&
          p.event.item.type === "tool_call" &&
          p.event.item.name === "mobile_steps" &&
          p.event.item.status === "completed",
      );

      expect(blankAssistantIdx).toBeGreaterThan(0);
      expect(finalAssistantIdx).toBeGreaterThan(blankAssistantIdx);
      expect(settledFrames).toHaveLength(1);

      // settledBefore must arrive immediately before final assistant_message (NOT before blank assistant_message),
      // carrying no seq, no epoch, and the frozen group.turnId!
      const settledBefore = receivedLiveStreams[finalAssistantIdx - 1]!;
      expect(settledBefore).toBe(settledFrames[0]);
      expect(settledBefore.seq).toBeUndefined();
      expect(settledBefore.epoch).toBeUndefined();
      expect(settledBefore.event.type).toBe("timeline");
      if (settledBefore.event.type === "timeline") {
        expect(settledBefore.event.turnId).toBe(capturedLiveTurnId);
        expect(settledBefore.event.item.type).toBe("tool_call");
        if (
          settledBefore.event.item.type === "tool_call" &&
          settledBefore.event.item.detail.type === "plain_text"
        ) {
          expect(settledBefore.event.item.name).toBe("mobile_steps");
          expect(settledBefore.event.item.status).toBe("completed");
          expect(settledBefore.event.item.callId).toBe(`mobile-live:${sequencedFrames[1]!.seq}`);
          expect(settledBefore.event.item.detail.label).toContain("2 steps");
          expect(settledBefore.event.item.detail.text).toContain("$ npm run typecheck (exit 0)");
          expect(settledBefore.event.item.detail.text).toContain("Read session.ts");
        }
      }

      // Blank and final assistant messages arrived intact with strictly contiguous seq.
      const blankAssistantPayload = receivedLiveStreams[blankAssistantIdx]!;
      const finalAssistantPayload = receivedLiveStreams[finalAssistantIdx]!;
      expect(typeof blankAssistantPayload.seq).toBe("number");
      expect(finalAssistantPayload.seq).toBe(blankAssistantPayload.seq! + 1);
      expect(typeof finalAssistantPayload.epoch).toBe("string");

      // Verify Lane 0 preemption: every live agent_stream AND Lane 0 fetch_agent_timeline_response
      // arrived on the EncryptedRelaySocket ahead of ALL queued Lane 1 bulk frames.
      const wireTypes = mobile.channel.wireFrames.map(classifyWireFrameType);
      expect(wireTypes[0]).toBe("get_providers_snapshot_response");

      const catalogIdx = wireTypes.indexOf("plugin.catalog.get.response");
      const usageUpdateIdx = wireTypes.indexOf("usage.list_reports.update");
      const usageRespIdx = wireTypes.indexOf("usage.list_reports.response");
      const timelineRespIdx = wireTypes.indexOf("fetch_agent_timeline_response");
      const lastStreamIdx = wireTypes.lastIndexOf("agent_stream");

      expect(catalogIdx).toBeGreaterThan(0);
      expect(usageUpdateIdx).toBeGreaterThan(catalogIdx);
      expect(usageRespIdx).toBeGreaterThan(usageUpdateIdx);
      expect(lastStreamIdx).toBeGreaterThan(0);
      expect(timelineRespIdx).toBeGreaterThan(0);
      expect(lastStreamIdx).toBeLessThan(catalogIdx);
      expect(timelineRespIdx).toBeLessThan(catalogIdx);
    },
    TEST_TIMEOUT_MS,
  );
});
