import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { DaemonClient, type WebSocketLike } from "@getpaseo/client/internal/daemon-client";
import { BinaryStreamOpcode } from "@getpaseo/protocol/binary-frames/binary-stream";
import { BINARY_STREAM_ENCODING_V1 } from "@getpaseo/protocol/transport-negotiation";
import { PROTOCOL_BUILD_HASH } from "@getpaseo/protocol/validation/message-defaults";
import { createPaseoDaemon, type PaseoDaemon } from "./bootstrap.js";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import type { ScheduleService } from "./schedule/service.js";
import { createStub } from "./test-utils/class-mocks.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const TEST_TIMEOUT_MS = 30_000;

interface UdsDaemonFixture {
  readonly daemon: PaseoDaemon;
  readonly socketPath: string;
  readonly wsUrl: string;
  readonly tempRoot: string;
  readonly paseoHome: string;
  readonly staticDir: string;
  stopDaemon(): Promise<void>;
  restartDaemon(): Promise<PaseoDaemon>;
  cleanup(): Promise<void>;
}

const cleanupStack: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanupStack.length > 0) {
    const fn = cleanupStack.pop()!;
    await fn();
  }
});

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(data);
}

async function startUdsDaemon(): Promise<UdsDaemonFixture> {
  const isWindows = process.platform === "win32";
  // Keep Unix socket path well under macOS's 104-byte sockaddr_un.sun_path limit.
  const tempRoot = await mkdtemp(isWindows ? path.join(os.tmpdir(), "pbin-") : "/tmp/pbin-");
  const paseoHome = path.join(tempRoot, "home");
  const staticDir = path.join(tempRoot, "static");
  const socketPath = isWindows
    ? `\\\\.\\pipe\\paseo-bin-${randomUUID()}`
    : path.join(tempRoot, "d.sock");
  const listenString = isWindows ? socketPath : `unix://${socketPath}`;
  await mkdir(paseoHome, { recursive: true });
  await mkdir(staticDir, { recursive: true });

  const launch = async (): Promise<PaseoDaemon> => {
    const daemon = await createPaseoDaemon(
      {
        listen: listenString,
        paseoHome,
        staticDir,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: false,
        appBaseUrl: "https://app.paseo.sh",
        pluginsEnabled: false,
      },
      pino({ level: "silent" }),
      {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      },
    );
    await daemon.start();
    return daemon;
  };

  let currentDaemon = await launch();
  let stopped = false;

  const fixture: UdsDaemonFixture = {
    get daemon() {
      return currentDaemon;
    },
    socketPath,
    wsUrl: `ws+unix://${socketPath}:/ws`,
    tempRoot,
    paseoHome,
    staticDir,
    async stopDaemon() {
      if (stopped) {
        return;
      }
      stopped = true;
      await currentDaemon.stop();
    },
    async restartDaemon() {
      if (!stopped) {
        await currentDaemon.stop();
        stopped = true;
      }
      currentDaemon = await launch();
      stopped = false;
      return currentDaemon;
    },
    async cleanup() {
      if (!stopped) {
        stopped = true;
        await currentDaemon.stop();
      }
      await rm(tempRoot, { recursive: true, force: true });
    },
  };

  cleanupStack.push(() => fixture.cleanup());
  return fixture;
}

class InMemoryServerSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly sentText: string[] = [];
  readonly sentBinary: Uint8Array[] = [];

  send(data: string | Uint8Array | Buffer, cb?: (err?: Error) => void): void {
    if (typeof data === "string") {
      this.sentText.push(data);
    } else {
      this.sentBinary.push(new Uint8Array(data));
    }
    cb?.();
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.emit("close", code, reason);
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  receiveJson(message: unknown): void {
    this.emit("message", JSON.stringify(message));
  }

  parsedSentMessages(): Array<Record<string, unknown>> {
    return this.sentText.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

describe("Direct UDS binary-v1 stream framing and connected-host source isolation", () => {
  it(
    "negotiates protocolHash and binary-v1 (0x38/0x39) on direct UDS without multiplex while preserving JSON fallback for legacy peers",
    async () => {
      const fixture = await startUdsDaemon();
      const observedBinaryOpcodes: number[] = [];

      const client = new DaemonClient({
        url: fixture.wsUrl,
        clientId: "uds-binary-v1-client",
        reconnect: { enabled: false },
        webSocketFactory: (url) => {
          const rawWs = new WebSocket(url);
          rawWs.on("message", (data, isBinary) => {
            if (isBinary) {
              const bytes = rawDataToUint8Array(data);
              if (bytes.byteLength > 0) {
                observedBinaryOpcodes.push(bytes[0]!);
              }
            }
          });
          return rawWs as unknown as WebSocketLike;
        },
      });

      await client.connect();
      try {
        const serverInfo = client.getLastServerInfoMessage();
        expect(serverInfo?.protocolHash).toBe(PROTOCOL_BUILD_HASH);
        expect(serverInfo?.features?.encoding).toBe(BINARY_STREAM_ENCODING_V1);
        expect(serverInfo?.features?.multiplex).toBeUndefined();
        expect(client.getNegotiatedCapabilities()).toEqual({
          multiplex: false,
          transportMode: "direct",
          encoding: BINARY_STREAM_ENCODING_V1,
          protocolHashMatched: true,
          codecMode: "lean",
        });

        // Create a real agent and trigger both live stream (0x38) and timeline fetch (0x39).
        const created = await client.createAgent({
          cwd: fixture.tempRoot,
          provider: "claude",
        });
        const timelineSub = client.subscribeAgentTimeline(created.id, () => undefined);
        await timelineSub.ready;

        const streamPromise = new Promise<void>((resolve) => {
          const unsubscribe = client.on("agent_stream", (event) => {
            if (event.type === "agent_stream" && event.payload.agentId === created.id) {
              unsubscribe();
              resolve();
            }
          });
        });

        await client.sendMessage(created.id, "hello over binary-v1");
        await streamPromise;
        timelineSub();

        const timeline = await client.fetchAgentTimeline(created.id, {
          direction: "tail",
          limit: 20,
        });
        expect(timeline.agentId).toBe(created.id);
        expect(timeline.error).toBeNull();
        expect(observedBinaryOpcodes).toContain(BinaryStreamOpcode.AgentStream);
        expect(observedBinaryOpcodes).toContain(BinaryStreamOpcode.TimelinePage);

        // Legacy raw WebSocket client without encoding: "binary-v1" receives JSON text timeline response.
        const legacyWs = new WebSocket(fixture.wsUrl);
        await new Promise<void>((resolve, reject) => {
          legacyWs.once("open", () => resolve());
          legacyWs.once("error", reject);
        });
        try {
          const legacyFrames: Array<{ isBinary: boolean; text?: string }> = [];
          legacyWs.on("message", (data, isBinary) => {
            legacyFrames.push({
              isBinary,
              ...(isBinary ? {} : { text: String(data) }),
            });
          });
          legacyWs.send(
            JSON.stringify({
              type: "hello",
              clientId: "legacy-json-client",
              clientType: "cli",
              protocolVersion: 1,
              capabilities: { owned_subscriptions: true },
            }),
          );
          await expect.poll(() => legacyFrames.length).toBeGreaterThanOrEqual(1);

          legacyWs.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "fetch_agent_timeline_request",
                requestId: "legacy-tl-1",
                agentId: created.id,
                direction: "tail",
                limit: 10,
              },
            }),
          );

          const hasLegacyTimelineResponse = () =>
            legacyFrames.some(
              (frame) =>
                !frame.isBinary &&
                frame.text?.includes('"type":"fetch_agent_timeline_response"') === true &&
                frame.text?.includes('"requestId":"legacy-tl-1"') === true,
            );
          await expect.poll(hasLegacyTimelineResponse).toBe(true);
          expect(legacyFrames.every((frame) => !frame.isBinary)).toBe(true);
        } finally {
          legacyWs.close();
        }
      } finally {
        await client.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "auto-reconnects a direct UDS DaemonClient cleanly after daemon restart",
    async () => {
      const fixture = await startUdsDaemon();
      const observedStates: string[] = [];

      const client = new DaemonClient({
        url: fixture.wsUrl,
        clientId: "uds-reconnect-client",
        reconnect: { enabled: true, initialDelayMs: 50, maxDelayMs: 250 },
        webSocketFactory: (url) => new WebSocket(url) as unknown as WebSocketLike,
      });
      const unsubState = client.subscribeConnectionStatus((state) => {
        observedStates.push(state.status);
      });

      await client.connect();
      try {
        expect((await client.fetchAgents()).entries).toEqual([]);

        await fixture.restartDaemon();
        await expect
          .poll(() => observedStates.some((s) => s === "reconnecting" || s === "disconnected"))
          .toBe(true);
        await expect.poll(() => client.getConnectionState().status).toBe("connected");
        expect((await client.fetchAgents()).entries).toEqual([]);
      } finally {
        unsubState();
        await client.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "scopes connected-host bufferedAmount per source so slow Window A (>32 MiB) never trips resource_limit on healthy Window B",
    async () => {
      const remote = await createTestPaseoDaemon();
      cleanupStack.push(() => remote.close());

      const hubHome = await mkdtemp(path.join(os.tmpdir(), "paseo-hub-iso-"));
      cleanupStack.push(() => rm(hubHome, { recursive: true, force: true }));

      const httpServer = http.createServer();
      const wsServer = new VoiceAssistantWebSocketServer(
        httpServer,
        pino({ level: "silent" }),
        "srv_hub_iso",
        createStub<AgentManager>({
          subscribe: vi.fn(() => () => {}),
          onStop: () => () => {},
          setAgentAttentionCallback: vi.fn(),
          getAgent: vi.fn(() => null),
          getMetricsSnapshot: vi.fn(() => ({
            totalAgents: 0,
            idleAgents: 0,
            runningAgents: 0,
            pendingPermissionAgents: 0,
            erroredAgents: 0,
          })),
        }),
        createStub<AgentStorage>({}),
        createStub<DownloadTokenStore>({}),
        hubHome,
        createStub<DaemonConfigStore>({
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
        createProviderSnapshotManagerStub().manager,
      );
      cleanupStack.push(() => wsServer.close());

      // Attach Window A (slow consumer: > 32 MiB buffered) and Window B (healthy: 0 B buffered).
      const slowWindowA = new InMemoryServerSocket();
      const healthyWindowB = new InMemoryServerSocket();
      slowWindowA.bufferedAmount = 34 * 1024 * 1024;
      healthyWindowB.bufferedAmount = 0;

      await wsServer.attachExternalSocket(slowWindowA as unknown as WebSocketLike);
      await wsServer.attachExternalSocket(healthyWindowB as unknown as WebSocketLike);

      slowWindowA.receiveJson({
        type: "hello",
        clientId: "window-a-slow",
        clientType: "browser",
        protocolVersion: 1,
        capabilities: { owned_subscriptions: true },
      });
      healthyWindowB.receiveJson({
        type: "hello",
        clientId: "window-b-healthy",
        clientType: "browser",
        protocolVersion: 1,
        capabilities: { owned_subscriptions: true },
      });

      const hasServerInfo = (sock: InMemoryServerSocket) =>
        sock.parsedSentMessages().some((msg) => {
          const inner = msg.message as Record<string, unknown> | undefined;
          const payload = inner?.payload as Record<string, unknown> | undefined;
          return inner?.type === "status" && payload?.status === "server_info";
        });
      await expect.poll(() => hasServerInfo(slowWindowA)).toBe(true);
      await expect.poll(() => hasServerInfo(healthyWindowB)).toBe(true);

      // Register remote daemon as a connected host from Window B.
      healthyWindowB.receiveJson({
        type: "session",
        message: {
          type: "hosts.add.request",
          requestId: "add-remote",
          input: {
            connection: `tcp://127.0.0.1:${remote.port}`,
            label: "Remote Host",
          },
        },
      });

      const findSessionResponse = (sock: InMemoryServerSocket, msgType: string, requestId: string) =>
        sock.parsedSentMessages().find((msg) => {
          const inner = msg.message as Record<string, unknown> | undefined;
          const payload = inner?.payload as Record<string, unknown> | undefined;
          return inner?.type === msgType && payload?.requestId === requestId;
        });

      await expect
        .poll(() => findSessionResponse(healthyWindowB, "hosts.add.response", "add-remote"))
        .toBeDefined();

      // Wait until the remote host comes online.
      let remoteServerId = "";
      let lastHostSnapshot: unknown = null;
      await expect
        .poll(
          async () => {
            const reqId = `list-${randomUUID()}`;
            healthyWindowB.receiveJson({
              type: "session",
              message: { type: "hosts.list.request", requestId: reqId },
            });
            await expect
              .poll(() => findSessionResponse(healthyWindowB, "hosts.list.response", reqId))
              .toBeDefined();
            const resp = findSessionResponse(healthyWindowB, "hosts.list.response", reqId)!;
            const payload = (resp.message as Record<string, unknown>).payload as {
              directory: {
                hosts: Array<{ serverId: string | null; status: string; error?: unknown }>;
              };
            };
            const host = payload.directory.hosts[0];
            lastHostSnapshot = host;
            if (host?.status === "online" && host.serverId) {
              remoteServerId = host.serverId;
              return "online";
            }
            return JSON.stringify(host ?? "missing");
          },
          { timeout: 15_000 },
        )
        .toBe("online");
      expect(lastHostSnapshot).toBeTruthy();

      // Open a connected-host route on healthy Window B while slow Window A stays at 34 MiB buffered!
      healthyWindowB.receiveJson({
        type: "session",
        message: {
          type: "hosts.route.open.request",
          requestId: "open-route-b",
          serverId: remoteServerId,
          scopeId: "scope-b",
        },
      });
      await expect
        .poll(() => findSessionResponse(healthyWindowB, "hosts.route.open.response", "open-route-b"))
        .toBeDefined();
      const openResp = findSessionResponse(
        healthyWindowB,
        "hosts.route.open.response",
        "open-route-b",
      )!;
      const routeId = (
        (openResp.message as Record<string, unknown>).payload as { routeId: string }
      ).routeId;

      // Send a routed hello through Window B's route -> remote replies with server_info over hosts.route.frame!
      healthyWindowB.receiveJson({
        type: "session",
        message: {
          type: "hosts.route.frame.request",
          routeId,
          binary: false,
          data: JSON.stringify({
            type: "hello",
            clientId: "routed-from-window-b",
            clientType: "browser",
            protocolVersion: 1,
            capabilities: { owned_subscriptions: true },
          }),
        },
      });

      const routeFramesOnB = () =>
        healthyWindowB.parsedSentMessages().filter((msg) => {
          const inner = msg.message as Record<string, unknown> | undefined;
          const payload = inner?.payload as Record<string, unknown> | undefined;
          return inner?.type === "hosts.route.frame" && payload?.subscriptionId === routeId;
        });
      const routeClosedOnB = () =>
        healthyWindowB.parsedSentMessages().find((msg) => {
          const inner = msg.message as Record<string, unknown> | undefined;
          const payload = inner?.payload as Record<string, unknown> | undefined;
          return inner?.type === "hosts.route.closed" && payload?.subscriptionId === routeId;
        });

      await expect.poll(() => routeFramesOnB().length).toBeGreaterThanOrEqual(1);
      // Window B must NOT have tripped resource_limit despite Window A having 34 MiB buffered!
      expect(routeClosedOnB()).toBeUndefined();

      // Now verify the per-source limit IS genuinely enforced when Window B's OWN socket exceeds 32 MiB!
      healthyWindowB.bufferedAmount = 34 * 1024 * 1024;
      healthyWindowB.receiveJson({
        type: "session",
        message: {
          type: "hosts.route.frame.request",
          routeId,
          binary: false,
          data: JSON.stringify({
            type: "session",
            message: { type: "fetch_agents_request", requestId: "agents-over-limit" },
          }),
        },
      });

      await expect.poll(routeClosedOnB).toBeDefined();
      const closedPayload = (routeClosedOnB()!.message as Record<string, unknown>).payload as {
        code: string;
      };
      expect(closedPayload.code).toBe("resource_limit");
    },
    TEST_TIMEOUT_MS,
  );
});
