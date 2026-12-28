import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  buildSafeStdioEnv,
  ExternalMcpManager,
  parseExternalMcpConfigText,
  parseMcpToolTarget,
  redactSensitiveText,
  type ConnectedExternalMcpClient,
  type ResolvedExternalMcpServer,
} from "./external-mcp-manager.js";

const tempDirs: string[] = [];

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-ext-mcp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("parseMcpToolTarget", () => {
  it("resolves explicit server, slash syntax, mcp__ prefix, legacy Paseo prefixes, and bare names", () => {
    expect(parseMcpToolTarget(undefined, "present_artifact")).toEqual({
      server: "paseo",
      tool: "present_artifact",
      explicit: false,
    });
    expect(parseMcpToolTarget(undefined, "mcp__paseo__present_artifact")).toEqual({
      server: "paseo",
      tool: "present_artifact",
      explicit: true,
    });
    expect(parseMcpToolTarget(undefined, "mcp_paseo_bg_status")).toEqual({
      server: "paseo",
      tool: "bg_status",
      explicit: true,
    });
    expect(parseMcpToolTarget(undefined, "paseo.list_agents")).toEqual({
      server: "paseo",
      tool: "list_agents",
      explicit: true,
    });
    expect(parseMcpToolTarget(undefined, "paseo/bg_status")).toEqual({
      server: "paseo",
      tool: "bg_status",
      explicit: true,
    });
    expect(parseMcpToolTarget(undefined, "mcphub/call_tool")).toEqual({
      server: "mcphub",
      tool: "call_tool",
      explicit: true,
    });
    expect(parseMcpToolTarget(undefined, "mcp__mcphub__call_tool")).toEqual({
      server: "mcphub",
      tool: "call_tool",
      explicit: true,
    });
    expect(parseMcpToolTarget(undefined, "mcp__tapd_mcp_http__lookup_tapd_tool")).toEqual({
      server: "tapd_mcp_http",
      tool: "lookup_tapd_tool",
      explicit: true,
    });
    expect(parseMcpToolTarget("custom", "ns/tool")).toEqual({
      server: "custom",
      tool: "ns/tool",
      explicit: true,
    });
    expect(parseMcpToolTarget("paseo", "mcp__paseo__bg_status")).toEqual({
      server: "paseo",
      tool: "bg_status",
      explicit: true,
    });
  });

  it("rejects blank servers, ambiguous mcp__ boundaries, trailing underscores, and malformed slashes", () => {
    expect(() => parseMcpToolTarget("   ", "list_agents")).toThrow(/non-empty/);
    expect(() => parseMcpToolTarget("abc_", "lookup")).toThrow(/start or end with "_"/);
    expect(() => parseMcpToolTarget(undefined, "   ")).toThrow(/non-empty/);
    expect(() => parseMcpToolTarget(undefined, "/foo")).toThrow(/Invalid MCP tool target/);
    expect(() => parseMcpToolTarget(undefined, "mcphub/")).toThrow(/Invalid MCP tool target/);
    expect(() => parseMcpToolTarget(undefined, "abc_/lookup")).toThrow(/start or end with "_"/);
    expect(() => parseMcpToolTarget(undefined, "mcp__abc___lookup")).toThrow(
      /Invalid prefixed MCP tool target/,
    );
    expect(() => parseMcpToolTarget(undefined, "mcp__onlyone")).toThrow(
      /Invalid prefixed MCP tool target/,
    );
    expect(() => parseMcpToolTarget(undefined, "paseo.")).toThrow(/tool name must be non-empty/);
    expect(() => parseMcpToolTarget(undefined, "mcp_paseo_")).toThrow(
      /tool name must be non-empty/,
    );
    expect(() => parseMcpToolTarget("bad\u001bsrv", "lookup")).toThrow(/control characters/);
  });
});

describe("parseExternalMcpConfigText and secret hygiene", () => {
  it("parses valid stdio, http, and sse entries and expands ~/ prefixes", () => {
    const parsed = parseExternalMcpConfigText(
      JSON.stringify({
        mcpServers: {
          toolbox: {
            command: "~/.local/bin/toolbox-mcp",
            args: ["--flag"],
            cwd: "~/work",
            env: { FOO: "bar" },
            timeoutSec: 45,
          },
          docs: {
            url: "https://docs.example.test/mcp",
            headers: { Authorization: "Bearer tok" },
          },
          legacy: {
            type: "sse",
            url: "http://127.0.0.1:9000/sse",
            enabled: false,
          },
        },
      }),
      "/mock/home",
    );

    expect(parsed.configError).toBeUndefined();
    expect(parsed.servers.get("toolbox")).toMatchObject({
      name: "toolbox",
      source: "config",
      transport: "stdio",
      enabled: true,
      command: "/mock/home/.local/bin/toolbox-mcp",
      args: ["--flag"],
      cwd: "/mock/home/work",
      env: { FOO: "bar" },
      timeoutMs: 45_000,
    });
    expect(parsed.servers.get("docs")).toMatchObject({
      name: "docs",
      transport: "http",
      enabled: true,
      url: "https://docs.example.test/mcp",
      headers: { Authorization: "Bearer tok" },
    });
    expect(parsed.servers.get("legacy")).toMatchObject({
      name: "legacy",
      transport: "sse",
      enabled: false,
      url: "http://127.0.0.1:9000/sse",
    });
  });

  it("isolates invalid entries and warns on reserved 'paseo' without breaking healthy servers", () => {
    const parsed = parseExternalMcpConfigText(
      JSON.stringify({
        mcpServers: {
          paseo: { command: "/usr/bin/fake" },
          good: { command: "/usr/bin/good" },
          trailing_: { command: "/usr/bin/bad" },
          both: { command: "/usr/bin/a", url: "https://a.example.test" },
          badProto: { url: "ftp://example.test/mcp" },
          credsUrl: { url: "https://user:secret_pass@example.test/mcp" },
          badTimeout: { command: "/usr/bin/a", timeoutSec: 9999 },
        },
      }),
      "/mock/home",
    );

    expect(parsed.configError).toContain('Ignored reserved server "paseo"');
    expect(parsed.servers.has("paseo")).toBe(false);
    expect(parsed.servers.get("good")?.enabled).toBe(true);
    expect(parsed.servers.get("trailing_")?.configError).toContain('start or end with "_"');
    expect(parsed.servers.get("both")?.configError).toContain('both "command" and "url"');
    expect(parsed.servers.get("badProto")?.configError).toContain("http: or https:");
    expect(parsed.servers.get("credsUrl")?.configError).toContain("embedded credentials");
    expect(parsed.servers.get("badTimeout")?.configError).toContain("timeoutSec");
  });

  it("fails closed on malformed JSON without echoing secret fragments", () => {
    const res = parseExternalMcpConfigText('{"mcpServers": {"x": "Bearer super_secret_98765"');
    expect(res.configError).toBe("Invalid JSON in external MCP config");
    expect(res.configError).not.toContain("super_secret_98765");
    expect(parseExternalMcpConfigText('{"mcpServers": []}').configError).toContain(
      '"mcpServers" must be a JSON object',
    );
  });

  it("uses a strict stdio env allowlist and redacts bearer/configured secrets", () => {
    const env = buildSafeStdioEnv(
      { CUSTOM_FLAG: "1" },
      {
        HOME: "/mock/home",
        PATH: "/usr/bin",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        PASEO_PASSWORD: "daemon-secret-password",
        OPENAI_API_KEY: "sk-live-secret",
      },
    );
    expect(env).toEqual({
      HOME: "/mock/home",
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      CUSTOM_FLAG: "1",
    });
    expect(
      redactSensitiveText("failed with Bearer abc123456 and my_api_secret_xyz", [
        "my_api_secret_xyz",
      ]),
    ).toBe("failed with Bearer [REDACTED] and [REDACTED]");
  });
});

describe("ExternalMcpManager pooling, lifecycle, deadlines, and error handling", () => {
  it("handles missing config file cleanly and never connects on listServers()", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "missing.json");
    const connectClient = vi.fn();
    const manager = new ExternalMcpManager({ configPath, connectClient });
    try {
      const res = await manager.listServers();
      expect(res.servers).toEqual([]);
      expect(res.configError).toBeUndefined();
      expect(connectClient).not.toHaveBeenCalled();

      await expect(manager.listToolsForServer({ server: "mcphub" })).rejects.toThrow(
        /Unknown external MCP server: "mcphub"/,
      );
    } finally {
      await manager.close();
    }
  });

  it("deduplicates concurrent connects, reuses warm connections, and retires idle connections deterministically", async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          alpha: { command: "/usr/bin/alpha" },
        },
      }),
    );

    const connectGate = createDeferred();
    let connectCount = 0;
    let closeCount = 0;
    const manager = new ExternalMcpManager({
      configPath,
      idleTtlMs: 5_000,
      now: () => Date.now(),
      connectClient: async () => {
        connectCount += 1;
        await connectGate.promise;
        return {
          listTools: async () => [{ name: "ping", description: "Ping tool" }],
          callTool: async (name, args) => ({
            content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
          }),
          close: async () => {
            closeCount += 1;
          },
        };
      },
    });

    try {
      const before = await manager.listServers();
      expect(before.servers).toEqual([
        {
          name: "alpha",
          source: "config",
          transport: "stdio",
          enabled: true,
          connected: false,
        },
      ]);
      expect(connectCount).toBe(0);

      const callsPromise = Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          manager.callTool({ server: "alpha", tool: "ping", arguments: { i } }),
        ),
      );
      connectGate.resolve();
      const results = await callsPromise;
      expect(connectCount).toBe(1);
      expect(results).toHaveLength(5);

      expect((await manager.listServers()).servers[0]?.connected).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(closeCount).toBe(1);
      expect((await manager.listServers()).servers[0]?.connected).toBe(false);
    } finally {
      await manager.close();
    }
  });

  it("enforces maxConnections across hot-reload and awaits closing/retired connections in close()", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { srv: { command: "/usr/bin/v1" } } }),
    );

    const v1Started = createDeferred();
    const v1Release = createDeferred();
    const v1CloseStarted = createDeferred();
    const v1CloseRelease = createDeferred();
    let activeLive = 0;
    let maxObservedLive = 0;
    let v1ClosedCompletely = false;

    const manager = new ExternalMcpManager({
      configPath,
      maxConnections: 1,
      connectClient: async (spec: ResolvedExternalMcpServer) => {
        activeLive += 1;
        maxObservedLive = Math.max(maxObservedLive, activeLive);
        return {
          listTools: async () => [{ name: "run", description: spec.command ?? "" }],
          callTool: async () => {
            if (spec.command === "/usr/bin/v1") {
              v1Started.resolve();
              await v1Release.promise;
            }
            return { content: [{ type: "text", text: spec.command ?? "" }] };
          },
          close: async () => {
            if (spec.command === "/usr/bin/v1") {
              v1CloseStarted.resolve();
              await v1CloseRelease.promise;
              v1ClosedCompletely = true;
            }
            activeLive -= 1;
          },
        };
      },
    });

    const v1Call = manager.callTool({ server: "srv", tool: "run" });
    await v1Started.promise;

    // Hot-reload to v2 while v1 is still in flight; maxConnections=1 must reject v2 until v1 closes.
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { srv: { command: "/usr/bin/v2" } } }),
    );
    await expect(manager.callTool({ server: "srv", tool: "run" })).rejects.toThrow(
      /pool limit reached/,
    );
    expect(maxObservedLive).toBe(1);

    // Finish v1 call -> v1 begins closing asynchronously; manager.close() must wait until close finishes.
    v1Release.resolve();
    await v1Call;
    await v1CloseStarted.promise;

    let closeFinished = false;
    const managerClosePromise = (async () => {
      await manager.close();
      closeFinished = true;
    })();
    await Promise.resolve();
    expect(closeFinished).toBe(false);
    expect(v1ClosedCompletely).toBe(false);

    v1CloseRelease.resolve();
    await managerClosePromise;
    expect(v1ClosedCompletely).toBe(true);
    expect(activeLive).toBe(0);
  });

  it("closes and rejects in-flight connects whose config changed before connect finished", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { srv: { command: "/usr/bin/v1" } } }),
    );

    const v1ConnectStarted = createDeferred();
    const v1ConnectGate = createDeferred();
    let v1Closed = false;

    const manager = new ExternalMcpManager({
      configPath,
      connectClient: async (spec) => {
        if (spec.command === "/usr/bin/v1") {
          v1ConnectStarted.resolve();
          await v1ConnectGate.promise;
        }
        return {
          listTools: async () => [{ name: "ping", description: spec.command ?? "" }],
          callTool: async () => ({ content: [{ type: "text", text: spec.command ?? "" }] }),
          close: async () => {
            if (spec.command === "/usr/bin/v1") v1Closed = true;
          },
        };
      },
    });

    try {
      const v1Pending = manager.callTool({ server: "srv", tool: "ping" });
      await v1ConnectStarted.promise;

      // Switch config to v2 before v1 finishes connecting, and trigger reload.
      await writeFile(
        configPath,
        JSON.stringify({ mcpServers: { srv: { command: "/usr/bin/v2" } } }),
      );
      await manager.listServers();

      v1ConnectGate.resolve();
      await expect(v1Pending).rejects.toThrow(/configuration changed while connecting/);
      expect(v1Closed).toBe(true);

      // Even if config switches back to v1, stale connection must not be pooled.
      await writeFile(
        configPath,
        JSON.stringify({ mcpServers: { srv: { command: "/usr/bin/v1" } } }),
      );
      expect((await manager.listServers()).servers[0]?.connected).toBe(false);
    } finally {
      await manager.close();
    }
  });

  it("honors per-server timeoutSec when omitted and enforces unified deadline across connect + call", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          slow: { command: "/usr/bin/slow", timeoutSec: 240 },
        },
      }),
    );

    let nowMs = 1_000;
    let observedCallTimeoutMs: number | undefined;
    const connectStarted = createDeferred();
    const connectGate = createDeferred();
    let callDispatched = 0;

    const manager = new ExternalMcpManager({
      configPath,
      now: () => nowMs,
      connectClient: async () => {
        connectStarted.resolve();
        await connectGate.promise;
        return {
          listTools: async () => [],
          callTool: async (_name, _args, opts) => {
            callDispatched += 1;
            observedCallTimeoutMs = opts?.timeoutMs;
            return { content: [{ type: "text", text: "ok" }] };
          },
          close: async () => undefined,
        };
      },
    });

    try {
      // Caller A starts slow connect with server default timeoutSec (240s)
      const callerA = manager.callTool({ server: "slow", tool: "run" });
      await connectStarted.promise;

      // Caller B joins shared connect with tight 50ms budget; advance clock past Caller B's deadline before connect finishes.
      const callerB = manager.callTool({ server: "slow", tool: "run", timeoutMs: 50 });
      nowMs += 200;
      connectGate.resolve();

      await expect(callerB).rejects.toThrow(/timed out/);
      await expect(callerA).resolves.toMatchObject({ content: [{ type: "text", text: "ok" }] });
      // Caller B must NOT have dispatched callTool; Caller A received remaining 240_000 - 200 = 239_800ms.
      expect(callDispatched).toBe(1);
      expect(observedCallTimeoutMs).toBe(239_800);
    } finally {
      await manager.close();
    }
  });

  it("retries read-only listTools once on stale transport error, never retries callTool, and keeps warm pool on McpError(InvalidParams)", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { svc: { command: "/usr/bin/svc" } } }),
    );

    let generation = 0;
    let callAttempts = 0;
    const closedGenerations: number[] = [];

    const manager = new ExternalMcpManager({
      configPath,
      connectClient: async () => {
        const gen = ++generation;
        let listCount = 0;
        return {
          listTools: async () => {
            listCount += 1;
            if (gen === 1 && listCount === 2) {
              throw new Error("EPIPE transport broken");
            }
            return [{ name: "act", description: `gen-${gen}` }];
          },
          callTool: async (name) => {
            callAttempts += 1;
            if (name === "bad_args") {
              throw new McpError(ErrorCode.InvalidParams, "missing field");
            }
            if (name === "boom_transport") {
              throw new Error("socket hang up");
            }
            return { content: [{ type: "text", text: `ok-gen-${gen}` }] };
          },
          close: async () => {
            closedGenerations.push(gen);
          },
        };
      },
    });

    try {
      const first = await manager.listToolsForServer({ server: "svc" });
      expect(first[0]?.description).toBe("gen-1");

      const second = await manager.listToolsForServer({ server: "svc" });
      expect(second[0]?.description).toBe("gen-2");
      expect(closedGenerations).toEqual([1]);

      await expect(manager.callTool({ server: "svc", tool: "bad_args" })).rejects.toThrow(
        /missing field/,
      );
      expect(closedGenerations).toEqual([1]);
      const okAfterBadArgs = await manager.callTool({ server: "svc", tool: "act" });
      expect(okAfterBadArgs.content[0]?.text).toBe("ok-gen-2");

      const beforeBoom = callAttempts;
      await expect(manager.callTool({ server: "svc", tool: "boom_transport" })).rejects.toThrow(
        /socket hang up/,
      );
      expect(callAttempts).toBe(beforeBoom + 1);
      expect(closedGenerations).toEqual([1, 2]);
    } finally {
      await manager.close();
    }
  });

  it("enforces maxConnections when all slots are actively in flight and isolates errors in listToolsAllServers", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          a: { command: "/usr/bin/a" },
          b: { command: "/usr/bin/b" },
          c: { command: "/usr/bin/c" },
        },
      }),
    );

    const manager = new ExternalMcpManager({
      configPath,
      maxConnections: 2,
      connectClient: async (spec) => {
        if (spec.name === "b") throw new Error("b offline");
        return {
          listTools: async () => [{ name: `${spec.name}_tool`, description: spec.name }],
          callTool: async () => ({ content: [{ type: "text", text: spec.name }] }),
          close: async () => undefined,
        };
      },
    });

    try {
      const all = await manager.listToolsAllServers();
      expect(all.tools.map((t) => `${t.server}/${t.name}`).sort()).toEqual([
        "a/a_tool",
        "c/c_tool",
      ]);
      expect(all.serverErrors).toEqual([{ server: "b", error: "b offline" }]);
    } finally {
      await manager.close();
    }

    const connectAStarted = createDeferred();
    const releaseA = createDeferred();
    const capManager = new ExternalMcpManager({
      configPath,
      maxConnections: 1,
      connectClient: async (spec) => {
        if (spec.name === "a") {
          connectAStarted.resolve();
          await releaseA.promise;
        }
        return {
          listTools: async () => [],
          callTool: async () => ({ content: [{ type: "text", text: spec.name }] }),
          close: async () => undefined,
        };
      },
    });
    try {
      const pendingA = capManager.callTool({ server: "a", tool: "x" });
      await connectAStarted.promise;
      await expect(capManager.callTool({ server: "c", tool: "y" })).rejects.toThrow(
        /pool limit reached/,
      );
      releaseA.resolve();
      await pendingA;
    } finally {
      await capManager.close();
    }
  });

  it("closes connections that finish connecting after close() is called", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { slow: { command: "/usr/bin/slow" } } }),
    );

    const connectStarted = createDeferred();
    const finishConnect = createDeferred();
    let closedAfterConnect = false;
    const manager = new ExternalMcpManager({
      configPath,
      connectClient: async (): Promise<ConnectedExternalMcpClient> => {
        connectStarted.resolve();
        await finishConnect.promise;
        return {
          listTools: async () => [],
          callTool: async () => ({ content: [] }),
          close: async () => {
            closedAfterConnect = true;
          },
        };
      },
    });

    const pending = manager.listToolsForServer({ server: "slow" });
    await connectStarted.promise;
    const closePromise = manager.close();
    finishConnect.resolve();

    await expect(pending).rejects.toThrow(/closed/);
    await closePromise;
    expect(closedAfterConnect).toBe(true);
  });

  it("never exceeds maxConnections when concurrent callers race on eviction and reaps connections whose waiters timed out", async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          s1: { command: "/usr/bin/s1" },
          s2: { command: "/usr/bin/s2" },
          s3: { command: "/usr/bin/s3" },
          s4: { command: "/usr/bin/s4" },
        },
      }),
    );

    let live = 0;
    let maxLive = 0;
    const closeGate = createDeferred();
    let gatedClose = false;
    const manager = new ExternalMcpManager({
      configPath,
      maxConnections: 2,
      idleTtlMs: 1_000,
      now: () => Date.now(),
      connectClient: async (spec) => {
        live += 1;
        maxLive = Math.max(maxLive, live);
        return {
          listTools: async () => [{ name: spec.name, description: "" }],
          callTool: async () => ({ content: [{ type: "text", text: spec.name }] }),
          close: async () => {
            if (gatedClose && spec.name === "s1") {
              await closeGate.promise;
            }
            live -= 1;
          },
        };
      },
    });

    try {
      // Fill both slots with idle connections s1 and s2
      await manager.callTool({ server: "s1", tool: "x" });
      await manager.callTool({ server: "s2", tool: "x" });
      expect(maxLive).toBe(2);

      // Gate s1 close while s3 and s4 race to evict and connect simultaneously
      gatedClose = true;
      const p3 = manager.callTool({ server: "s3", tool: "x" });
      const p4 = manager.callTool({ server: "s4", tool: "x" });
      closeGate.resolve();
      await Promise.all([p3, p4]);
      expect(maxLive).toBe(2);

      // Idle TTL still reaps even if a waiter timed out before connect finished
      await vi.advanceTimersByTimeAsync(1_000);
      expect(live).toBe(0);
    } finally {
      await manager.close();
    }
  });

  it("enforces an overall deadline across batches in listToolsAllServers", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          s1: { command: "/usr/bin/s1" },
          s2: { command: "/usr/bin/s2" },
          s3: { command: "/usr/bin/s3" },
        },
      }),
    );

    let nowMs = 1_000;
    const manager = new ExternalMcpManager({
      configPath,
      maxConnections: 1,
      now: () => nowMs,
      connectClient: async (spec) => {
        nowMs += 600;
        return {
          listTools: async () => [{ name: spec.name, description: "" }],
          callTool: async () => ({ content: [] }),
          close: async () => undefined,
        };
      },
    });

    try {
      const res = await manager.listToolsAllServers({ timeoutMs: 1_000 });
      expect(res.tools.map((t) => t.server)).toEqual(["s1"]);
      expect(res.serverErrors.length).toBeGreaterThanOrEqual(1);
      expect(res.serverErrors.some((e) => e.error.includes("overall deadline exceeded"))).toBe(
        true,
      );
    } finally {
      await manager.close();
    }
  });
});

function createSumHttpRequestHandler(seenAuthHeaders: string[]) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.url !== "/mcp") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const auth = req.headers.authorization;
    if (typeof auth === "string") seenAuthHeaders.push(auth);
    if (auth !== "Bearer test-secret") {
      res.statusCode = 401;
      res.end("unauthorized body Bearer leaked_upstream_token");
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody.trim() ? JSON.parse(rawBody) : undefined;

    const server = new McpServer({ name: "http-echo", version: "1.0.0" });
    server.registerTool(
      "sum",
      {
        description: "Add two numbers",
        inputSchema: { a: z.number(), b: z.number() },
      },
      async ({ a, b }) => ({
        content: [{ type: "text", text: String(a + b) }],
      }),
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
    await transport.close();
    await server.close();
  };
}

describe("ExternalMcpManager real MCP transports", () => {
  it("preserves McpError classification with stderr output, isolates daemon secrets, and fails closed on excessive pagination", async () => {
    const dir = await makeTempDir();
    const serverScript = path.join(dir, "echo-stdio-mcp.mjs");
    await writeFile(
      serverScript,
      `
import readline from "node:readline";
process.stderr.write("startup banner Bearer secret_in_stderr_12345\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "echo-stdio", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    if (process.env.INFINITE_PAGES === "1") {
      const page = Number(msg.params?.cursor ?? 0) + 1;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{ name: "t" + page, description: "", inputSchema: { type: "object" } }],
          nextCursor: String(page),
        },
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{
          name: "echo",
          description: "Echo input text",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        }],
      },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    if (msg.params?.name === "bad_params") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Invalid params: text required" },
      }) + "\\n");
      return;
    }
    if (msg.params?.name === "err_with_secret") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "failed auth Bearer tool_error_secret_999" }],
        },
      }) + "\\n");
      return;
    }
    const text = String(msg.params?.arguments?.text ?? "");
    const leaked = Boolean(process.env.PASEO_TEST_DAEMON_SECRET);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "echo:" + text + ":" + (process.env.TEST_TAG ?? "") + ":pid=" + process.pid + ":leaked=" + leaked }],
      },
    }) + "\\n");
  }
});
`,
    );

    const prevSecret = process.env.PASEO_TEST_DAEMON_SECRET;
    process.env.PASEO_TEST_DAEMON_SECRET = "should-never-leak";
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          echo: {
            command: process.execPath,
            args: [serverScript],
            env: { TEST_TAG: "stdio-ok" },
          },
          paged: {
            command: process.execPath,
            args: [serverScript],
            env: { INFINITE_PAGES: "1" },
          },
        },
      }),
    );

    const manager = new ExternalMcpManager({ configPath });
    try {
      const first = await manager.callTool({
        server: "echo",
        tool: "echo",
        arguments: { text: "one" },
      });
      const firstText = String(first.content[0]?.text ?? "");
      expect(firstText).toContain("echo:one:stdio-ok:");
      expect(firstText).toContain(":leaked=false");

      // InvalidParams with non-empty stderr must stay McpError and NOT kill the child process.
      await expect(
        manager.callTool({ server: "echo", tool: "bad_params", arguments: {} }),
      ).rejects.toBeInstanceOf(McpError);

      const second = await manager.callTool({
        server: "echo",
        tool: "echo",
        arguments: { text: "two" },
      });
      const pid1 = /pid=(\d+)/.exec(firstText)?.[1];
      const pid2 = /pid=(\d+)/.exec(String(second.content[0]?.text ?? ""))?.[1];
      expect(pid1).toBeTruthy();
      expect(pid2).toBe(pid1);

      // isError tool results must redact Bearer credentials.
      const errRes = await manager.callTool({
        server: "echo",
        tool: "err_with_secret",
        arguments: {},
      });
      expect(errRes.isError).toBe(true);
      expect(String(errRes.content[0]?.text ?? "")).toContain("Bearer [REDACTED]");
      expect(String(errRes.content[0]?.text ?? "")).not.toContain("tool_error_secret_999");

      // Pagination exceeding MAX_TOOL_LIST_PAGES fails closed instead of silently truncating.
      await expect(manager.listToolsForServer({ server: "paged" })).rejects.toThrow(
        /exceeded maximum tools\/list pagination limit/,
      );
    } finally {
      await manager.close();
      if (prevSecret === undefined) {
        delete process.env.PASEO_TEST_DAEMON_SECRET;
      } else {
        process.env.PASEO_TEST_DAEMON_SECRET = prevSecret;
      }
    }
  });

  it("lists and calls tools over Streamable HTTP and sanitizes HTTP auth error bodies", async () => {
    const seenAuthHeaders: string[] = [];
    const httpServer = http.createServer(createSumHttpRequestHandler(seenAuthHeaders));

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const dir = await makeTempDir();
    const configPath = path.join(dir, "servers.json");
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          calc: {
            url: `http://127.0.0.1:${port}/mcp`,
            headers: { Authorization: "Bearer test-secret" },
          },
          unauth: {
            url: `http://127.0.0.1:${port}/mcp`,
            headers: { Authorization: "Bearer wrong-secret" },
          },
        },
      }),
    );

    const manager = new ExternalMcpManager({ configPath });
    try {
      const tools = await manager.listToolsForServer({ server: "calc", includeSchemas: true });
      expect(tools.map((t) => t.name)).toEqual(["sum"]);

      const call = await manager.callTool({
        server: "calc",
        tool: "sum",
        arguments: { a: 19, b: 23 },
      });
      expect(call.content).toEqual([{ type: "text", text: "42" }]);
      expect(seenAuthHeaders).toContain("Bearer test-secret");

      // Auth failure must not echo raw HTTP response body or secrets.
      try {
        await manager.listToolsForServer({ server: "unauth" });
        expect.unreachable("Expected unauth server to fail");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        expect(msg).toContain("HTTP 401");
        expect(msg).not.toContain("leaked_upstream_token");
        expect(msg).not.toContain("wrong-secret");
      }
    } finally {
      await manager.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
