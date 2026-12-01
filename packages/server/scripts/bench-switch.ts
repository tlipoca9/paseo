/**
 * Reproducible historical agent switch SLO benchmark (real isolated Paseo daemon).
 *
 * Boots an isolated daemon against a real SQLite database (paseo.db), real
 * AgentStorage, real ProviderCatalogCache, and real WebSocket DaemonClient,
 * seeds 50 historical closed agents across cursor/codex/claude, warms the
 * persistent catalog cache once, and measures 50 consecutive historical agent
 * switches (fetch_agent_timeline + list_commands + provider.controls.list +
 * clear_agent_attention on unread agents).
 *
 * SLO gates:
 *   - p99 switch latency < 16 ms (configurable via --p99-budget-ms)
 *   - 0 extra CLI / provider spawns during the 50 switches
 *   - 0 loaded live agent runtimes after browsing history
 *
 * Usage:
 *   npm run bench:switch
 *   npm run bench:switch -- --agents=50 --p99-budget-ms=16 --out=/tmp/bench-switch.json
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import pino from "pino";

import { createPaseoDaemon } from "../src/server/bootstrap.js";
import { openDaemonDatabase } from "../src/server/database/index.js";
import { AgentStorage } from "../src/server/agent/agent-storage.js";
import {
  createStoredAgentTimeline,
  timelineSchema,
  type TimelineEntry,
} from "../src/server/agent/timeline/index.js";
import type {
  AgentClient,
  AgentDraftControls,
  AgentSlashCommand,
  AgentTimelineItem,
} from "../src/server/agent/agent-sdk-types.js";
import { BuiltinPluginLoader } from "../src/server/plugins/builtin/index.js";
import { DaemonClient } from "../src/server/test-utils/daemon-client.js";

interface CliOptions {
  agentCount: number;
  entriesPerAgent: number;
  p99BudgetMs: number;
  outPath: string | null;
}

interface LatencySummary {
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

interface BenchSwitchReport {
  suite: "bench:switch";
  ok: boolean;
  switches: number;
  entriesPerAgent: number;
  extraCliSpawns: number;
  loadedLiveAgents: number;
  attentionClearedCount: number;
  attentionUpdatedAtPreserved: boolean;
  latencyMs: LatencySummary;
  clearAttentionLatencyMs: LatencySummary;
  slo: {
    p99BudgetMs: number;
    maxExtraCliSpawns: number;
    p99Pass: boolean;
    spawnsPass: boolean;
    liveAgentsPass: boolean;
    attentionIntegrityPass: boolean;
  };
}

interface SeededAgent {
  id: string;
  provider: "cursor" | "codex" | "claude";
  cwd: string;
  requiresAttention: boolean;
  originalUpdatedAt: string;
}

const PROVIDERS = ["cursor", "codex", "claude"] as const;

function parseCliOptions(argv: readonly string[]): CliOptions {
  let agentCount = 50;
  let entriesPerAgent = 24;
  let p99BudgetMs = 16;
  let outPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--agents=")) {
      agentCount = parsePositiveInt(arg.slice("--agents=".length), "--agents");
    } else if (arg === "--agents" && argv[i + 1]) {
      agentCount = parsePositiveInt(argv[++i]!, "--agents");
    } else if (arg.startsWith("--entries=")) {
      entriesPerAgent = parsePositiveInt(arg.slice("--entries=".length), "--entries");
    } else if (arg === "--entries" && argv[i + 1]) {
      entriesPerAgent = parsePositiveInt(argv[++i]!, "--entries");
    } else if (arg.startsWith("--p99-budget-ms=")) {
      p99BudgetMs = parsePositiveNumber(arg.slice("--p99-budget-ms=".length), "--p99-budget-ms");
    } else if (arg === "--p99-budget-ms" && argv[i + 1]) {
      p99BudgetMs = parsePositiveNumber(argv[++i]!, "--p99-budget-ms");
    } else if (arg.startsWith("--out=")) {
      outPath = arg.slice("--out=".length);
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[++i]!;
    }
  }

  return { agentCount, entriesPerAgent, p99BudgetMs, outPath };
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer (received '${raw}')`);
  }
  return value;
}

function parsePositiveNumber(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${flag} must be a positive number (received '${raw}')`);
  }
  return value;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function summarizeLatencies(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let total = 0;
  for (const sample of sorted) {
    total += sample;
  }
  return {
    min: roundMs(sorted[0]!),
    p50: roundMs(percentile(sorted, 50)),
    p95: roundMs(percentile(sorted, 95)),
    p99: roundMs(percentile(sorted, 99)),
    max: roundMs(sorted[sorted.length - 1]!),
    mean: roundMs(total / sorted.length),
  };
}

function buildSeedTimelineEntries(
  provider: "cursor" | "codex" | "claude",
  agentIndex: number,
  entryCount: number,
  baseTimestampMs: number,
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    const timestamp = new Date(baseTimestampMs + i * 1_000).toISOString();
    const kind = i % 4;
    let item: AgentTimelineItem;
    if (kind === 0) {
      item = {
        type: "user_message",
        text: `Inspect module ${agentIndex}-${i} and summarize the performance hotspots.`,
      };
    } else if (kind === 1) {
      item = {
        type: "reasoning",
        text: `Checking cached metadata and reading timeline slice for turn ${i}.`,
      };
    } else if (kind === 2) {
      item = {
        type: "tool_call",
        callId: `call-${agentIndex}-${i}`,
        name: "read_file",
        status: "completed",
        error: null,
        detail: {
          type: "read",
          filePath: `src/module-${agentIndex}.ts`,
          content: "export function compute(): number { return 42; }",
        },
      };
    } else {
      item = {
        type: "assistant_message",
        text: `## Summary ${agentIndex}-${i}\n\nVerified CQRS read path for \`${provider}\` agent #${agentIndex}.`,
      };
    }
    entries.push({ provider, item, timestamp });
  }
  return entries;
}

function createCountingProviderClient(
  provider: "cursor" | "codex" | "claude",
  onSpawn: (reason: string) => void,
): AgentClient {
  const commands: AgentSlashCommand[] = [
    { name: "plan", description: "Switch to planning mode", argumentHint: "", kind: "command" },
    { name: "review", description: "Review pending changes", argumentHint: "", kind: "command" },
    { name: "compact", description: "Compact context", argumentHint: "", kind: "command" },
  ];
  const draftControls: AgentDraftControls = {
    controls: [
      {
        type: "toggle",
        key: "fast",
        label: "Fast",
        defaultValue: false,
      },
    ],
    options: { fast: false },
  };

  return {
    provider,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    async isAvailable() {
      return true;
    },
    async fetchCatalog() {
      onSpawn(`${provider}:fetchCatalog`);
      return {
        models: [
          {
            provider,
            id: `${provider}-default-model`,
            label: `${provider} default`,
            isDefault: true,
          },
        ],
        modes: [{ id: "default", label: "Default" }],
        defaultModeId: "default",
      };
    },
    async listCommands() {
      onSpawn(`${provider}:listCommands`);
      return commands;
    },
    async listControls() {
      onSpawn(`${provider}:listControls`);
      return draftControls;
    },
    async createSession() {
      onSpawn(`${provider}:createSession`);
      throw new Error(`Unexpected createSession spawn for ${provider} during historical switch`);
    },
    async resumeSession() {
      onSpawn(`${provider}:resumeSession`);
      throw new Error(`Unexpected resumeSession spawn for ${provider} during historical switch`);
    },
  };
}

async function seedHistoricalAgents(params: {
  paseoHome: string;
  workspaceDir: string;
  agentCount: number;
  entriesPerAgent: number;
  logger: pino.Logger;
}): Promise<SeededAgent[]> {
  const database = openDaemonDatabase({
    path: path.join(params.paseoHome, "paseo.db"),
    modules: [timelineSchema],
    logger: params.logger.child({ module: "bench-seed-db" }),
  });
  const timeline = createStoredAgentTimeline(database);
  const storage = new AgentStorage(path.join(params.paseoHome, "agents"), params.logger);
  await storage.initialize();

  const seeded: SeededAgent[] = [];
  const baseTime = Date.parse("2026-11-15T10:00:00.000Z");

  try {
    for (let i = 0; i < params.agentCount; i++) {
      const provider = PROVIDERS[i % PROVIDERS.length]!;
      const agentId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
      const createdAt = new Date(baseTime + i * 60_000).toISOString();
      const updatedAt = new Date(
        baseTime + i * 60_000 + params.entriesPerAgent * 1_000,
      ).toISOString();
      const requiresAttention = i % 2 === 0;

      const entries = buildSeedTimelineEntries(
        provider,
        i,
        params.entriesPerAgent,
        baseTime + i * 60_000,
      );
      await timeline.create({ agentId }, { entries, timestamp: createdAt });
      await storage.upsert({
        id: agentId,
        provider,
        cwd: params.workspaceDir,
        createdAt,
        updatedAt,
        lastActivityAt: updatedAt,
        title: `Historical ${provider} session #${i + 1}`,
        labels: {},
        metadata: {},
        lastStatus: "closed",
        lastModeId: "default",
        config: {
          provider,
          cwd: params.workspaceDir,
          modeId: "default",
          model: `${provider}-default-model`,
        },
        persistence: {
          provider,
          sessionId: `persisted-${provider}-${i + 1}`,
          metadata: { cwd: params.workspaceDir },
        },
        requiresAttention,
        attentionReason: requiresAttention ? "finished" : null,
        attentionTimestamp: requiresAttention ? updatedAt : null,
      });

      seeded.push({
        id: agentId,
        provider,
        cwd: params.workspaceDir,
        requiresAttention,
        originalUpdatedAt: updatedAt,
      });
    }
    await storage.flush();
  } finally {
    await timeline.close();
    database.close();
  }

  return seeded;
}

async function primeSteadyStateCaches(
  client: DaemonClient,
  seeded: readonly SeededAgent[],
): Promise<void> {
  for (const provider of PROVIDERS) {
    const sample = seeded.find((agent) => agent.provider === provider);
    if (!sample) continue;
    await Promise.all([
      client.listCommands(sample.id),
      client.listProviderControls({
        provider: sample.provider,
        cwd: sample.cwd,
        model: `${sample.provider}-default-model`,
      }),
    ]);
  }
  if (seeded[0]) {
    await client.fetchAgentTimeline(seeded[0].id, {
      direction: "tail",
      limit: 50,
      projection: "projected",
    });
  }
}

async function measureHistoricalSwitch(
  client: DaemonClient,
  agent: SeededAgent,
): Promise<{ switchMs: number; clearAttentionMs: number | null }> {
  const startedAt = performance.now();
  const [timelineResponse, commandsResponse, controlsResponse] = await Promise.all([
    client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 50,
      projection: "projected",
    }),
    client.listCommands(agent.id),
    client.listProviderControls({
      provider: agent.provider,
      cwd: agent.cwd,
      model: `${agent.provider}-default-model`,
    }),
  ]);

  let clearAttentionMs: number | null = null;
  if (agent.requiresAttention) {
    const clearStart = performance.now();
    await client.clearAgentAttention(agent.id);
    clearAttentionMs = performance.now() - clearStart;
  }

  const switchMs = performance.now() - startedAt;
  if (timelineResponse.error !== null || timelineResponse.entries.length === 0) {
    throw new Error(
      `Timeline read failed for ${agent.id}: error=${String(timelineResponse.error)} entries=${timelineResponse.entries.length}`,
    );
  }
  if (commandsResponse.error !== null || commandsResponse.commands.length === 0) {
    throw new Error(
      `Commands read failed for ${agent.id}: error=${String(commandsResponse.error)} commands=${commandsResponse.commands.length}`,
    );
  }
  if (controlsResponse.error !== null || controlsResponse.controls.length === 0) {
    throw new Error(
      `Controls read failed for ${agent.id}: error=${String(controlsResponse.error)} controls=${controlsResponse.controls.length}`,
    );
  }
  return { switchMs, clearAttentionMs };
}

async function verifyClearedAttentionIntegrity(
  storage: AgentStorage,
  seeded: readonly SeededAgent[],
): Promise<boolean> {
  for (const agent of seeded) {
    if (!agent.requiresAttention) continue;
    const stored = await storage.get(agent.id);
    if (
      !stored ||
      stored.requiresAttention !== false ||
      stored.updatedAt !== agent.originalUpdatedAt
    ) {
      return false;
    }
  }
  return true;
}

async function runBenchSwitch(options: CliOptions): Promise<BenchSwitchReport> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "paseo-bench-switch-"));
  const paseoHome = path.join(rootDir, ".paseo");
  const staticDir = path.join(rootDir, "static");
  const workspaceDir = path.join(rootDir, "workspace");
  await Promise.all([
    mkdir(paseoHome, { recursive: true }),
    mkdir(staticDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
  ]);

  const logger = pino({ level: "silent" });
  const spawnLog: string[] = [];
  let measuring = false;

  const recordSpawn = (reason: string) => {
    if (measuring) {
      spawnLog.push(reason);
    }
  };

  const seeded = await seedHistoricalAgents({
    paseoHome,
    workspaceDir,
    agentCount: options.agentCount,
    entriesPerAgent: options.entriesPerAgent,
    logger,
  });

  const daemon = await createPaseoDaemon(
    {
      listen: "127.0.0.1:0",
      paseoHome,
      staticDir,
      agentStoragePath: path.join(paseoHome, "agents"),
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      relayEnabled: false,
      idleRuntimeCleanup: false,
      warmPool: { enabled: false, providers: [] },
      agentClients: {
        cursor: createCountingProviderClient("cursor", recordSpawn),
        codex: createCountingProviderClient("codex", recordSpawn),
        claude: createCountingProviderClient("claude", recordSpawn),
      },
    },
    logger,
    {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    },
  );

  let client: DaemonClient | null = null;
  try {
    await daemon.start();
    const listenTarget = daemon.getListenTarget();
    if (!listenTarget || listenTarget.type !== "tcp") {
      throw new Error("Isolated benchmark daemon did not bind a TCP port");
    }

    client = new DaemonClient({
      url: `ws://127.0.0.1:${listenTarget.port}/ws`,
      clientId: "bench-switch-client",
    });
    await client.connect();
    await primeSteadyStateCaches(client, seeded);

    measuring = true;
    const switchLatencies: number[] = [];
    const clearAttentionLatencies: number[] = [];

    for (const agent of seeded) {
      const sample = await measureHistoricalSwitch(client, agent);
      switchLatencies.push(sample.switchMs);
      if (sample.clearAttentionMs !== null) {
        clearAttentionLatencies.push(sample.clearAttentionMs);
      }
    }

    measuring = false;
    await daemon.agentStorage.flush();

    const attentionUpdatedAtPreserved = await verifyClearedAttentionIntegrity(
      daemon.agentStorage,
      seeded,
    );
    const loadedLiveAgents = daemon.agentManager.listAgents({ includeInternal: true }).length;
    const latencyMs = summarizeLatencies(switchLatencies);
    const clearAttentionLatencyMs = summarizeLatencies(clearAttentionLatencies);
    const extraCliSpawns = spawnLog.length;

    const p99Pass = latencyMs.p99 <= options.p99BudgetMs;
    const spawnsPass = extraCliSpawns === 0;
    const liveAgentsPass = loadedLiveAgents === 0;
    const attentionIntegrityPass = attentionUpdatedAtPreserved;
    const ok = p99Pass && spawnsPass && liveAgentsPass && attentionIntegrityPass;

    return {
      suite: "bench:switch",
      ok,
      switches: seeded.length,
      entriesPerAgent: options.entriesPerAgent,
      extraCliSpawns,
      loadedLiveAgents,
      attentionClearedCount: clearAttentionLatencies.length,
      attentionUpdatedAtPreserved,
      latencyMs,
      clearAttentionLatencyMs,
      slo: {
        p99BudgetMs: options.p99BudgetMs,
        maxExtraCliSpawns: 0,
        p99Pass,
        spawnsPass,
        liveAgentsPass,
        attentionIntegrityPass,
      },
    };
  } finally {
    if (client) {
      await client.close().catch(() => undefined);
    }
    await daemon.stop().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  const report = await runBenchSwitch(options);
  const serialized = JSON.stringify(report, null, 2);
  if (options.outPath) {
    await mkdir(path.dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, `${serialized}\n`, "utf8");
  }
  process.stdout.write(`${serialized}\n`);
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ suite: "bench:switch", ok: false, error: String(error) })}\n`,
  );
  process.exit(1);
});
