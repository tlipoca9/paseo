import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { CodexAppServerAgentClient } from "../providers/codex-app-server-agent.js";
import { CursorACPAgentClient } from "../providers/cursor-acp-agent.js";
import { createWarmProviderPool } from "./warm-provider-pool.js";

const ACP_SDK_URL = pathToFileURL(
  createRequire(import.meta.url).resolve("@agentclientprotocol/sdk"),
).href;

const FAKE_CURSOR_ACP_SCRIPT = `
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
const { AgentSideConnection, PROTOCOL_VERSION, ndJsonStream } = await import(process.env.ACP_SDK_URL);

const logFile = process.env.WARM_LOG_FILE;
function log(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

log({ event: "spawn", customVar: process.env.CUSTOM_WARM_TEST ?? null, wrapped: process.env.WRAP_MARKER ?? null });

new AgentSideConnection(
  () => ({
    async initialize() {
      log({ event: "initialize" });
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
    },
    async newSession({ cwd }) {
      const sessionId = "cursor-session-" + process.pid;
      log({ event: "newSession", cwd, sessionId });
      return { sessionId };
    },
    async loadSession({ sessionId, cwd }) {
      log({ event: "loadSession", cwd, sessionId });
      return {};
    },
    async authenticate() {},
    async cancel() {},
    async prompt() {
      return { stopReason: "end_turn" };
    },
  }),
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
);
`;

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function readEvents(logFile: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(logFile, "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("CursorACPAgentClient hands off pre-warmed shell on createSession and resumeSession, replenishes async, and bypasses fail-closed on wrap/custom env", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-warm-"));
  const scriptPath = path.join(dir, "fake-cursor-acp.mjs");
  const wrapPath = path.join(dir, "wrap.mjs");
  const logFile = path.join(dir, "events.jsonl");
  await writeFile(scriptPath, FAKE_CURSOR_ACP_SCRIPT, "utf8");
  await writeFile(
    wrapPath,
    `
import { spawn } from "node:child_process";
const [cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, {
  stdio: "inherit",
  env: { ...process.env, WRAP_MARKER: "wrapped-ok" },
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
`,
    "utf8",
  );

  const logger = createTestLogger();
  const pool = createWarmProviderPool({
    enabled: true,
    providers: ["cursor"],
    logger,
  });
  const client = new CursorACPAgentClient({
    logger,
    command: [process.execPath, scriptPath],
    env: { ACP_SDK_URL, WARM_LOG_FILE: logFile },
    providerId: "cursor",
    warmPool: pool,
  });
  const adapter = client.createWarmPoolAdapter();
  expect(adapter).not.toBeNull();
  const unregister = adapter ? pool.registerProvider(adapter) : () => {};

  onTestFinished(async () => {
    unregister();
    await pool.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Pre-warm Cursor shell (spawns & completes ACP initialize handshake).
  pool.warmConfiguredProviders();
  await waitFor(() => pool.getStats().slots.cursor?.state === "ready");
  const eventsAfterWarm = await readEvents(logFile);
  const warmSpawns = eventsAfterWarm.filter((e) => e.event === "spawn");
  expect(warmSpawns).toHaveLength(1);
  const warmPid1 = warmSpawns[0]?.pid;

  // 2. launchWrap bypasses warm shell fail-closed and leaves warmPid1 ready in pool.
  const wrappedSession = await client.createSession(
    { provider: "acp", cwd: dir },
    {
      agentId: "agent-wrapped",
      wrap: [process.execPath, wrapPath],
      env: { PASEO_AGENT_ID: "agent-wrapped", PASEO_AGENT_CWD: dir },
    },
  );
  await wrappedSession.close();
  expect(pool.getStats().slots.cursor?.bypasses).toBe(1);
  expect(pool.getStats().slots.cursor?.state).toBe("ready");
  const wrappedEvents = await readEvents(logFile);
  const wrappedSpawn = wrappedEvents.find((e) => e.event === "spawn" && e.wrapped === "wrapped-ok");
  expect(wrappedSpawn).toBeDefined();
  expect(wrappedSpawn?.pid).not.toBe(warmPid1);

  // 3. Custom launch env also bypasses warm shell fail-closed and leaves warmPid1 ready in pool.
  const customEnvSession = await client.createSession(
    { provider: "acp", cwd: dir },
    {
      agentId: "agent-custom-env",
      env: {
        PASEO_AGENT_ID: "agent-custom-env",
        PASEO_AGENT_CWD: dir,
        CUSTOM_WARM_TEST: "secret-1",
      },
    },
  );
  await customEnvSession.close();
  expect(pool.getStats().slots.cursor?.bypasses).toBe(2);
  expect(pool.getStats().slots.cursor?.state).toBe("ready");
  const customEvents = await readEvents(logFile);
  const customSpawn = customEvents.find((e) => e.event === "spawn" && e.customVar === "secret-1");
  expect(customSpawn).toBeDefined();
  expect(customSpawn?.pid).not.toBe(warmPid1);

  // 4. Clean createSession claims warmPid1 in O(1) and triggers async replenishment (warmPid2).
  const created = await client.createSession(
    { provider: "acp", cwd: dir },
    {
      agentId: "agent-clean-1",
      env: { PASEO_AGENT_ID: "agent-clean-1", PASEO_AGENT_CWD: dir },
    },
  );
  expect(pool.getStats().slots.cursor?.hits).toBe(1);
  const eventsAfterCreate = await readEvents(logFile);
  expect(
    eventsAfterCreate.some((e) => e.event === "newSession" && e.pid === warmPid1 && e.cwd === dir),
  ).toBe(true);
  // Cursor defers persistence until the first turn materializes store.db.
  expect(created.describePersistence()).toBeNull();
  await created.run("first turn");
  const handle = created.describePersistence();
  await created.close();

  // Wait for async replenishment to produce warmPid2.
  await waitFor(() => pool.getStats().slots.cursor?.state === "ready");
  const eventsAfterReplenish = await readEvents(logFile);
  const readySpawns = eventsAfterReplenish.filter(
    (e) => e.event === "spawn" && e.wrapped === null && e.customVar === null,
  );
  expect(readySpawns).toHaveLength(2);
  const warmPid2 = readySpawns[1]?.pid;
  expect(warmPid2).not.toBe(warmPid1);

  // 5. Clean resumeSession claims warmPid2!
  expect(handle).not.toBeNull();
  const resumed = await client.resumeSession(
    handle!,
    { cwd: dir },
    {
      agentId: "agent-clean-1",
      env: { PASEO_AGENT_ID: "agent-clean-1", PASEO_AGENT_CWD: dir },
    },
  );
  expect(pool.getStats().slots.cursor?.hits).toBe(2);
  const eventsAfterResume = await readEvents(logFile);
  expect(
    eventsAfterResume.some(
      (e) =>
        e.event === "loadSession" &&
        e.pid === warmPid2 &&
        e.sessionId === handle!.sessionId &&
        e.cwd === dir,
    ),
  ).toBe(true);
  await resumed.close();

  // 6. Wait for 3rd warm shell, then shutdown and verify process is terminated cleanly.
  await waitFor(() => pool.getStats().slots.cursor?.state === "ready");
  await pool.shutdown();
  expect(pool.getStats().slots.cursor?.state).toBe("disposed");
});

const FAKE_CODEX_APP_SERVER_SCRIPT = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.WARM_LOG_FILE;
function log(entry) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.121.0\\n");
  process.exit(0);
}

log({
  event: "spawn",
  customVar: process.env.CUSTOM_CODEX_WARM ?? null,
  wrapped: process.env.WRAP_MARKER ?? null,
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => {
    process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
  };
  switch (msg.method) {
    case "initialize":
      log({ event: "initialize" });
      reply({ userAgent: "codex-cli/0.121.0" });
      break;
    case "model/list":
      reply({
        data: [
          {
            id: "gpt-5.4",
            displayName: "GPT-5.4",
            isDefault: true,
            defaultReasoningEffort: "medium",
          },
        ],
      });
      break;
    case "config/read":
      log({ event: "config/read", cwd: msg.params?.cwd ?? null });
      reply({ config: {} });
      break;
    case "collaborationMode/list":
      reply({ data: [] });
      break;
    case "skills/list":
      reply({ data: [] });
      break;
    case "thread/loaded/list":
      reply({ data: [] });
      break;
    case "thread/resume":
      log({ event: "thread/resume", threadId: msg.params?.threadId, cwd: msg.params?.cwd ?? null });
      reply({ thread: { id: msg.params?.threadId } });
      break;
    default:
      reply({});
      break;
  }
});
`;

test("CodexAppServerAgentClient hands off pre-warmed app-server on createSession and resumeSession, replenishes async, and bypasses fail-closed on wrap/custom env", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-codex-warm-"));
  const scriptPath = path.join(dir, "fake-codex.mjs");
  const wrapPath = path.join(dir, "wrap.mjs");
  const logFile = path.join(dir, "events.jsonl");
  await writeFile(scriptPath, FAKE_CODEX_APP_SERVER_SCRIPT, "utf8");
  await writeFile(
    wrapPath,
    `
import { spawn } from "node:child_process";
const [cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, {
  stdio: "inherit",
  env: { ...process.env, WRAP_MARKER: "codex-wrapped" },
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
`,
    "utf8",
  );

  const logger = createTestLogger();
  const pool = createWarmProviderPool({
    enabled: true,
    providers: ["codex"],
    logger,
  });
  const client = new CodexAppServerAgentClient(
    logger,
    {
      command: { mode: "replace", argv: [process.execPath, scriptPath] },
      env: { WARM_LOG_FILE: logFile, CODEX_HOME: path.join(dir, "codex-home") },
    },
    {
      warmPool: pool,
      warmPoolProviderId: "codex",
    },
  );
  const adapter = client.createWarmPoolAdapter();
  expect(adapter).not.toBeNull();
  const unregister = adapter ? pool.registerProvider(adapter) : () => {};

  onTestFinished(async () => {
    unregister();
    await pool.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Pre-warm Codex app-server shell.
  pool.warmConfiguredProviders();
  await waitFor(() => pool.getStats().slots.codex?.state === "ready");
  const warmSpawns = (await readEvents(logFile)).filter((e) => e.event === "spawn");
  expect(warmSpawns).toHaveLength(1);
  const warmPid1 = warmSpawns[0]?.pid;

  // 2. launchWrap bypasses warm shell fail-closed and keeps warmPid1 ready.
  const wrappedSession = await client.createSession(
    { provider: "codex", cwd: dir },
    {
      agentId: "codex-wrapped",
      wrap: [process.execPath, wrapPath],
      env: { PASEO_AGENT_ID: "codex-wrapped", PASEO_AGENT_CWD: dir },
    },
  );
  await wrappedSession.close();
  expect(pool.getStats().slots.codex?.bypasses).toBe(1);
  expect(pool.getStats().slots.codex?.state).toBe("ready");
  expect(
    (await readEvents(logFile)).some(
      (e) => e.event === "spawn" && e.wrapped === "codex-wrapped" && e.pid !== warmPid1,
    ),
  ).toBe(true);

  // 3. Custom launch env bypasses warm shell fail-closed and keeps warmPid1 ready.
  const customSession = await client.createSession(
    { provider: "codex", cwd: dir },
    {
      agentId: "codex-custom",
      env: {
        PASEO_AGENT_ID: "codex-custom",
        PASEO_AGENT_CWD: dir,
        CUSTOM_CODEX_WARM: "custom-val",
      },
    },
  );
  await customSession.close();
  expect(pool.getStats().slots.codex?.bypasses).toBe(2);
  expect(pool.getStats().slots.codex?.state).toBe("ready");
  expect(
    (await readEvents(logFile)).some(
      (e) => e.event === "spawn" && e.customVar === "custom-val" && e.pid !== warmPid1,
    ),
  ).toBe(true);

  // 4. Clean createSession claims warmPid1 and replenishes warmPid2 asynchronously.
  const created = await client.createSession(
    { provider: "codex", cwd: dir },
    {
      agentId: "codex-clean-1",
      env: { PASEO_AGENT_ID: "codex-clean-1", PASEO_AGENT_CWD: dir },
    },
  );
  expect(pool.getStats().slots.codex?.hits).toBe(1);
  expect(
    (await readEvents(logFile)).some(
      (e) => e.event === "config/read" && e.pid === warmPid1 && e.cwd === dir,
    ),
  ).toBe(true);
  await created.close();

  await waitFor(() => pool.getStats().slots.codex?.state === "ready");
  const cleanSpawns = (await readEvents(logFile)).filter(
    (e) => e.event === "spawn" && e.wrapped === null && e.customVar === null,
  );
  expect(cleanSpawns).toHaveLength(2);
  const warmPid2 = cleanSpawns[1]?.pid;
  expect(warmPid2).not.toBe(warmPid1);

  // 5. Clean resumeSession claims warmPid2!
  const resumed = await client.resumeSession(
    { sessionId: "thread-existing-1", metadata: { cwd: dir } },
    { cwd: dir },
    {
      agentId: "codex-clean-1",
      env: { PASEO_AGENT_ID: "codex-clean-1", PASEO_AGENT_CWD: dir },
    },
  );
  expect(pool.getStats().slots.codex?.hits).toBe(2);
  expect(
    (await readEvents(logFile)).some(
      (e) =>
        e.event === "thread/resume" &&
        e.pid === warmPid2 &&
        e.threadId === "thread-existing-1" &&
        e.cwd === dir,
    ),
  ).toBe(true);
  await resumed.close();

  // 6. Shutdown disposes replenished warm shell cleanly.
  await waitFor(() => pool.getStats().slots.codex?.state === "ready");
  await pool.shutdown();
  expect(pool.getStats().slots.codex?.state).toBe("disposed");
});

test("real crashed warm ACP shell is evicted and automatically rebuilt with a fresh live PID", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-crash-"));
  const scriptPath = path.join(dir, "fake-cursor-acp.mjs");
  const logFile = path.join(dir, "events.jsonl");
  await writeFile(scriptPath, FAKE_CURSOR_ACP_SCRIPT, "utf8");

  const logger = createTestLogger();
  const pool = createWarmProviderPool({
    enabled: true,
    providers: ["cursor"],
    logger,
    baseBackoffMs: 25,
    maxBackoffMs: 200,
  });
  const client = new CursorACPAgentClient({
    logger,
    command: [process.execPath, scriptPath],
    env: { ACP_SDK_URL, WARM_LOG_FILE: logFile },
    providerId: "cursor",
    warmPool: pool,
  });
  const adapter = client.createWarmPoolAdapter();
  const unregister = adapter ? pool.registerProvider(adapter) : () => {};

  onTestFinished(async () => {
    unregister();
    await pool.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  pool.warmConfiguredProviders();
  await waitFor(() => pool.getStats().slots.cursor?.state === "ready");
  const firstPid = (await readEvents(logFile)).find((e) => e.event === "spawn")?.pid;
  if (typeof firstPid !== "number") {
    throw new Error("Expected numeric warm shell PID");
  }

  // Kill the parked warm shell out-of-band with SIGKILL.
  process.kill(firstPid, "SIGKILL");

  await waitFor(
    () =>
      pool.getStats().slots.cursor?.crashes === 1 &&
      pool.getStats().slots.cursor?.state === "ready",
  );
  const spawns = (await readEvents(logFile)).filter((e) => e.event === "spawn");
  expect(spawns).toHaveLength(2);
  const recoveredPid = spawns[1]?.pid;
  expect(recoveredPid).not.toBe(firstPid);

  const session = await client.createSession(
    { provider: "acp", cwd: dir },
    {
      agentId: "agent-after-crash",
      env: { PASEO_AGENT_ID: "agent-after-crash", PASEO_AGENT_CWD: dir },
    },
  );
  expect(pool.getStats().slots.cursor?.hits).toBe(1);
  expect(
    (await readEvents(logFile)).some((e) => e.event === "newSession" && e.pid === recoveredPid),
  ).toBe(true);
  await session.close();
});
