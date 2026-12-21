import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AgentStorage, type AgentTitleSource } from "../agent/agent-storage.js";
import type { ManagedAgent } from "../agent/agent-manager.js";
import { createStoredAgentTimeline, timelineSchema } from "../agent/timeline/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import {
  cleanPromptForLivingTitle,
  LivingTitleService,
  type LivingTitleDecision,
} from "./living-title.js";
import { createSqliteMemoryLedgerReader } from "./memory-ledger-reader.js";
import { SessionRecallIndex } from "./session-recall-index.js";
import { sessionRecallSchema } from "./session-recall-schema.js";

const logger = pino({ level: "silent" });

function createTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "paseo-living-title-"));
}

function makeManagedAgent(overrides: Partial<ManagedAgent> & { id: string }): ManagedAgent {
  const now = new Date("2026-12-20T10:00:00.000Z");
  return {
    id: overrides.id,
    provider: overrides.provider ?? "claude",
    cwd: overrides.cwd ?? "/tmp/project",
    workspaceId: overrides.workspaceId ?? "ws-1",
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    lastUserMessageAt: overrides.lastUserMessageAt ?? now,
    lifecycle: overrides.lifecycle ?? "idle",
    currentModeId: overrides.currentModeId ?? null,
    config: overrides.config ?? { provider: "claude", cwd: "/tmp/project" },
    labels: overrides.labels ?? {},
    metadata: overrides.metadata ?? {},
    controls: overrides.controls ?? [],
    attention: overrides.attention ?? { requiresAttention: false },
    internal: overrides.internal,
    background: overrides.background,
  } as ManagedAgent;
}

describe("cleanPromptForLivingTitle", () => {
  test("strips code fences, URLs, JSON punctuation, and shell prefixes", () => {
    const noisy = [
      "$ curl https://api.example.com/v1/deploy",
      "```json",
      '{"env": "prod", "region": "ap-guangzhou"}',
      "```",
      '{"action": "fix_oauth_retry"} Fix OAuth token refresh loop',
    ].join("\n");

    const cleaned = cleanPromptForLivingTitle(noisy);
    expect(cleaned).not.toBeNull();
    expect(cleaned).not.toContain("```");
    expect(cleaned).not.toContain("https://");
    expect(cleaned).not.toContain("{");
    expect(cleaned).not.toContain("}");
    expect(cleaned).not.toMatch(/^\$/);
    expect(cleaned!.length).toBeLessThanOrEqual(48);
    expect(cleaned).toContain("Fix OAuth token refresh loop");
  });

  test("extracts readable text when entire prompt is a fenced block", () => {
    const fencedOnly = "```sh\n$ npm test -- auth-retry.test.ts\n```";
    const cleaned = cleanPromptForLivingTitle(fencedOnly);
    expect(cleaned).toBe("npm test -- auth-retry.test.ts");
  });
});

describe("LivingTitleService", () => {
  const cleanupDirs: string[] = [];
  const openDbs: DaemonDatabase[] = [];
  const indexes: SessionRecallIndex[] = [];
  const services: LivingTitleService[] = [];

  afterEach(() => {
    for (const svc of services.splice(0)) {
      svc.dispose();
    }
    for (const index of indexes.splice(0)) {
      index.dispose();
    }
    for (const db of openDbs.splice(0)) {
      db.close();
    }
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(options?: {
    generateDecision?: (input: {
      prompt: string;
      providers: unknown[];
    }) => Promise<LivingTitleDecision>;
    providers?: Array<{ provider: string; model?: string | null }>;
    hostInstructions?: string;
  }) {
    const dir = createTempDir();
    cleanupDirs.push(dir);
    const db = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [timelineSchema, sessionRecallSchema],
      logger,
    });
    openDbs.push(db);
    const timeline = createStoredAgentTimeline(db);
    const storage = new AgentStorage(path.join(dir, "agents"), logger);
    const memoryLedgerReader = createSqliteMemoryLedgerReader({ paseoHome: dir });
    const recallIndex = new SessionRecallIndex({
      database: db,
      timeline,
      memoryLedgerReader,
      logger,
      debounceMs: 10,
    });
    indexes.push(recallIndex);

    const liveAgents = new Map<string, ManagedAgent>();
    const setTitleCalls: Array<{ agentId: string; title: string; source?: AgentTitleSource }> = [];

    const agentManager = {
      getAgent: (agentId: string) => liveAgents.get(agentId) ?? null,
      setTitle: async (
        agentId: string,
        title: string,
        opts?: { source?: AgentTitleSource },
      ) => {
        setTitleCalls.push({ agentId, title, source: opts?.source });
        await storage.setTitle(agentId, title, opts);
      },
    };

    const generateStructured = vi.fn(async (args: { prompt: string; providers: unknown[] }) => {
      if (!options?.generateDecision) {
        throw new Error("structured generation unavailable");
      }
      return options.generateDecision(args);
    });

    const resolveProviders = vi.fn(async () => options?.providers ?? [{ provider: "claude" }]);

    const service = new LivingTitleService({
      agentManager: agentManager as never,
      agentStorage: storage,
      timeline,
      sessionRecallIndex: recallIndex,
      readDaemonConfig: options?.hostInstructions
        ? () => ({ metadataGeneration: { instructions: options.hostInstructions } })
        : undefined,
      logger,
      deps: {
        resolveStructuredGenerationProviders: resolveProviders as never,
        generateStructuredAgentResponseWithFallback: generateStructured as never,
      },
    });
    services.push(service);

    async function seedAgent(input: {
      id: string;
      workspaceId?: string;
      title?: string | null;
      titleSource?: AgentTitleSource;
      internal?: boolean;
      background?: boolean;
    }) {
      const live = makeManagedAgent({
        id: input.id,
        workspaceId: input.workspaceId ?? "ws-1",
        internal: input.internal,
        background: input.background,
      });
      liveAgents.set(input.id, live);
      await timeline.create({ agentId: input.id });
      await storage.applySnapshot(live, {
        title: input.title ?? null,
        titleSource: input.titleSource,
        internal: input.internal,
      });
      if (input.background) {
        const rec = await storage.get(input.id);
        if (rec) {
          await storage.upsert({ ...rec, background: true });
        }
      }
      return live;
    }

    async function appendTurn(agentId: string, userText: string, assistantText: string) {
      const now = new Date().toISOString();
      await timeline.append(
        { agentId },
        [
          {
            timestamp: now,
            item: { type: "user_message", text: userText },
          },
          {
            timestamp: now,
            item: { type: "assistant_message", text: assistantText },
          },
        ],
      );
    }

    return {
      storage,
      timeline,
      recallIndex,
      service,
      setTitleCalls,
      generateStructured,
      resolveProviders,
      seedAgent,
      appendTurn,
    };
  }

  test("distills provisional title on first turn completion and records topic + recap", async () => {
    const h = await createHarness({
      generateDecision: async () => ({
        shouldUpdate: true,
        title: "Fix OAuth token refresh retry loop",
        recap: "Diagnosing an OAuth refresh retry loop in the auth client.",
        chapterLabel: "Fix OAuth refresh retry loop",
      }),
    });

    await h.seedAgent({
      id: "agent-1",
      title: "$ curl https://auth.example.com/token {\"grant_type\":\"refresh\"}",
      titleSource: "provisional",
    });
    await h.appendTurn(
      "agent-1",
      '$ curl https://auth.example.com/token {"grant_type":"refresh"} why does it loop?',
      "The refresh interceptor retries 401 responses without checking if the request was already a refresh call.",
    );

    await h.service.evaluateAgentTurn("agent-1");

    const stored = await h.storage.get("agent-1");
    expect(stored?.title).toBe("Fix OAuth token refresh retry loop");
    expect(stored?.titleSource).toBe("auto");

    const topics = h.recallIndex.listTopics("agent-1");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.title).toBe("Fix OAuth refresh retry loop");
    expect(topics[0]?.source).toBe("living");

    const state = h.recallIndex.getState("agent-1");
    expect(state?.lastTitleEvalTurn).toBe(1);
    expect(state?.recapSummary).toBe("Diagnosing an OAuth refresh retry loop in the auth client.");
    expect(h.setTitleCalls).toEqual([
      { agentId: "agent-1", title: "Fix OAuth token refresh retry loop", source: "auto" },
    ]);
  });

  test("applies turn cooldown anti-thrash and updates title on topic shift while keeping old topic searchable", async () => {
    let callCount = 0;
    const h = await createHarness({
      generateDecision: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            shouldUpdate: true,
            title: "Configure SQLite FTS5 trigram index",
            recap: "Setting up SQLite FTS5 trigram search for session recall.",
          };
        }
        return {
          shouldUpdate: true,
          title: "Redesign Bottom Activity Sheet drawer",
          recap: "Moved from SQLite search setup to redesigning the Bottom Activity Sheet drawer.",
          chapterLabel: "Bottom Activity Sheet redesign",
        };
      },
    });

    await h.seedAgent({
      id: "agent-shift",
      title: "help me setup fts5",
      titleSource: "provisional",
    });

    // Turn 1: initial distillation
    await h.appendTurn("agent-shift", "Help me setup SQLite FTS5 trigram index", "Sure, let's create the schema.");
    await h.service.evaluateAgentTurn("agent-shift");
    expect((await h.storage.get("agent-shift"))?.title).toBe("Configure SQLite FTS5 trigram index");
    expect(h.generateStructured).toHaveBeenCalledTimes(1);

    // Turn 2 & 3: within cooldown (< 3 new user turns) -> must NOT call structured generator
    await h.appendTurn("agent-shift", "Add case_sensitive 0", "Updated the tokenizer.");
    await h.service.evaluateAgentTurn("agent-shift");
    await h.appendTurn("agent-shift", "Now run the FTS tests", "All tests pass.");
    await h.service.evaluateAgentTurn("agent-shift");
    expect(h.generateStructured).toHaveBeenCalledTimes(1);

    // Turn 4 (4 - 1 = 3 new user turns): evaluates topic shift and updates title
    await h.appendTurn(
      "agent-shift",
      "Now let's switch gears and redesign the Bottom Activity Sheet drawer UI",
      "Let's move background tasks into the drawer.",
    );
    await h.service.evaluateAgentTurn("agent-shift");

    expect(h.generateStructured).toHaveBeenCalledTimes(2);
    expect((await h.storage.get("agent-shift"))?.title).toBe("Redesign Bottom Activity Sheet drawer");
    expect((await h.storage.get("agent-shift"))?.titleSource).toBe("auto");

    const topics = h.recallIndex.listTopics("agent-shift");
    expect(topics.map((t) => t.title)).toEqual([
      "Configure SQLite FTS5 trigram index",
      "Bottom Activity Sheet redesign",
    ]);

    // Old topic remains searchable via SessionRecallIndex.search
    const oldTopicMatches = h.recallIndex.search({ query: "trigram" });
    expect(oldTopicMatches.some((m) => m.agentId === "agent-shift")).toBe(true);
  });

  test("permanently locks manual titles before and during concurrent evaluation", async () => {
    let releaseGeneration!: () => void;
    let notifyStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseGeneration = resolve;
    });

    const h = await createHarness({
      generateDecision: async () => {
        notifyStarted();
        await gate;
        return {
          shouldUpdate: true,
          title: "Auto Overwrite Attempt",
          recap: "Should not overwrite manual title.",
        };
      },
    });

    // 1. Already manual before turn completes -> skipped without calling LLM
    await h.seedAgent({
      id: "agent-manual",
      title: "My Locked Name",
      titleSource: "manual",
    });
    await h.appendTurn("agent-manual", "Do something", "Done.");
    await h.service.evaluateAgentTurn("agent-manual");
    expect(h.generateStructured).not.toHaveBeenCalled();
    expect((await h.storage.get("agent-manual"))?.title).toBe("My Locked Name");

    // 2. Manual rename happens concurrently while structured generation is in-flight
    await h.seedAgent({
      id: "agent-race",
      title: "raw prompt",
      titleSource: "provisional",
    });
    await h.appendTurn("agent-race", "raw prompt", "reply");
    const evalPromise = h.service.evaluateAgentTurn("agent-race");
    await startedPromise;

    // User manually renames while LLM is running
    await h.storage.setTitle("agent-race", "User Renamed Mid-Flight", { source: "manual" });
    releaseGeneration();
    await evalPromise;

    const stored = await h.storage.get("agent-race");
    expect(stored?.title).toBe("User Renamed Mid-Flight");
    expect(stored?.titleSource).toBe("manual");
  });

  test("skips internal and background agents", async () => {
    const h = await createHarness({
      generateDecision: async () => ({
        shouldUpdate: true,
        title: "Should Never Run",
        recap: "Nope",
      }),
    });

    await h.seedAgent({
      id: "agent-internal",
      title: "internal task",
      titleSource: "provisional",
      internal: true,
    });
    await h.appendTurn("agent-internal", "internal prompt", "internal reply");
    await h.service.evaluateAgentTurn("agent-internal");

    await h.seedAgent({
      id: "agent-bg",
      title: "background task",
      titleSource: "provisional",
      background: true,
    });
    await h.appendTurn("agent-bg", "bg prompt", "bg reply");
    await h.service.evaluateAgentTurn("agent-bg");

    expect(h.generateStructured).not.toHaveBeenCalled();
    expect((await h.storage.get("agent-bg"))?.title).toBe("background task");
  });

  test("falls back to deterministic local cleanup when structured generation fails", async () => {
    const h = await createHarness({
      // generateDecision omitted -> throws "structured generation unavailable"
    });

    await h.seedAgent({
      id: "agent-fallback",
      title: "$ https://example.com/logs {\"err\":\"boom\"} Fix webhook signature check",
      titleSource: "provisional",
    });
    await h.appendTurn(
      "agent-fallback",
      '$ https://example.com/logs {"err":"boom"} Fix webhook signature check',
      "Let's inspect the HMAC verifier.",
    );

    await expect(h.service.evaluateAgentTurn("agent-fallback")).resolves.toBeUndefined();

    const stored = await h.storage.get("agent-fallback");
    expect(stored?.titleSource).toBe("auto");
    expect(stored?.title).not.toContain("https://");
    expect(stored?.title).not.toContain("{");
    expect(stored?.title).toContain("Fix webhook signature check");
    expect(stored!.title!.length).toBeLessThanOrEqual(48);

    const topics = h.recallIndex.listTopics("agent-fallback");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.title).toBe(stored?.title);
  });

  test("does not overwrite title when shouldUpdate is false or title does not materially differ", async () => {
    let evalCount = 0;
    const h = await createHarness({
      generateDecision: async () => {
        evalCount += 1;
        if (evalCount === 1) {
          return {
            shouldUpdate: true,
            title: "Build Recall Index",
            recap: "Initial recall index implementation.",
          };
        }
        if (evalCount === 2) {
          return {
            shouldUpdate: false,
            title: "Unrelated Suggestion",
            recap: "Continuing recall index refinements.",
          };
        }
        return {
          shouldUpdate: true,
          title: "build recall index!",
          recap: "Polishing recall index edge cases.",
        };
      },
    });

    await h.seedAgent({
      id: "agent-stable",
      title: "build recall index",
      titleSource: "provisional",
    });

    await h.appendTurn("agent-stable", "Build recall index", "Started.");
    await h.service.evaluateAgentTurn("agent-stable");
    expect((await h.storage.get("agent-stable"))?.title).toBe("Build Recall Index");
    expect(h.setTitleCalls).toHaveLength(1);

    // 3 more turns -> shouldUpdate: false keeps title, updates recap + watermark
    await h.appendTurn("agent-stable", "Add trigram", "Added.");
    await h.appendTurn("agent-stable", "Add tests", "Added.");
    await h.appendTurn("agent-stable", "Run tests", "Passed.");
    await h.service.evaluateAgentTurn("agent-stable");
    expect((await h.storage.get("agent-stable"))?.title).toBe("Build Recall Index");
    expect(h.setTitleCalls).toHaveLength(1);
    expect(h.recallIndex.getState("agent-stable")?.recapSummary).toBe(
      "Continuing recall index refinements.",
    );
    expect(h.recallIndex.getState("agent-stable")?.lastTitleEvalTurn).toBe(4);

    // 3 more turns -> shouldUpdate: true but only punctuation/case differs -> no title write
    await h.appendTurn("agent-stable", "Check CJK", "Checked.");
    await h.appendTurn("agent-stable", "Check empty query", "Checked.");
    await h.appendTurn("agent-stable", "Check limits", "Checked.");
    await h.service.evaluateAgentTurn("agent-stable");
    expect((await h.storage.get("agent-stable"))?.title).toBe("Build Recall Index");
    expect(h.setTitleCalls).toHaveLength(1);
    expect(h.recallIndex.getState("agent-stable")?.recapSummary).toBe(
      "Polishing recall index edge cases.",
    );
  });

  test("defaults initial and topic-shift prompts to Simplified Chinese and forwards host metadata instructions", async () => {
    const seenPrompts: string[] = [];
    const h = await createHarness({
      hostInstructions: "Prefer short action verbs.",
      generateDecision: async ({ prompt }) => {
        seenPrompts.push(prompt);
        return {
          shouldUpdate: true,
          title: seenPrompts.length === 1 ? "修复 OAuth 刷新重试" : "重构底部抽屉布局",
          recap:
            seenPrompts.length === 1
              ? "正在排查 OAuth 刷新重试死循环。"
              : "已转向重构底部抽屉交互与样式。",
        };
      },
    });

    await h.seedAgent({
      id: "agent-zh",
      title: "Fix OAuth refresh retry",
      titleSource: "provisional",
    });

    await h.appendTurn("agent-zh", "Fix OAuth token refresh loop", "Checking refresh interceptor.");
    await h.service.evaluateAgentTurn("agent-zh");

    await h.appendTurn("agent-zh", "Add unit tests", "Added.");
    await h.appendTurn("agent-zh", "Run checks", "Passed.");
    await h.appendTurn("agent-zh", "Switch to bottom drawer layout", "Starting drawer work.");
    await h.service.evaluateAgentTurn("agent-zh");

    expect(seenPrompts).toHaveLength(2);
    for (const prompt of seenPrompts) {
      expect(prompt).toContain("Default to Simplified Chinese (简体中文)");
      expect(prompt).toContain("Prefer short action verbs.");
    }
  });
});
