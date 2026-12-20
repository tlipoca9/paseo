import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";

import { createPaseoDaemon, type PaseoDaemonConfig } from "./bootstrap.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  );
});

async function seedDriftedPaseoSkill(homeDir: string): Promise<string> {
  const skillFile = path.join(homeDir, ".agents", "skills", "paseo", "SKILL.md");
  await mkdir(path.dirname(skillFile), { recursive: true });
  await writeFile(skillFile, "stale-content\n", "utf8");
  return skillFile;
}

async function waitForAutoUpdate(homeDir: string): Promise<void> {
  const lastTarget = path.join(homeDir, ".gemini", "config", "skills", "paseo", "SKILL.md");
  await expect
    .poll(async () => readFile(lastTarget, "utf8").catch(() => ""), { timeout: 5_000 })
    .toContain("name: paseo");
}

describe("daemon orchestration skills test isolation", () => {
  test("createTestPaseoDaemon auto-updates skills inside paseoHomeRoot instead of host HOME", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-skills-isolated-"));
    tempDirs.push(paseoHomeRoot);
    const seededSkill = await seedDriftedPaseoSkill(paseoHomeRoot);

    const testDaemon = await createTestPaseoDaemon({
      paseoHomeRoot,
      cleanup: false,
    });
    try {
      await waitForAutoUpdate(paseoHomeRoot);
      expect(await readFile(seededSkill, "utf8")).toContain("name: paseo");
    } finally {
      await testDaemon.close();
    }
  });

  test("createPaseoDaemon under Vitest isolates skills under paseoHome/.skills-home by default", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-direct-skills-"));
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-direct-static-"));
    tempDirs.push(root, staticDir);
    const paseoHome = path.join(root, ".paseo");
    const skillsHome = path.join(paseoHome, ".skills-home");
    const seededSkill = await seedDriftedPaseoSkill(skillsHome);

    const daemon = await createPaseoDaemon(
      {
        listen: "127.0.0.1:0",
        paseoHome,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        staticDir,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: false,
        appBaseUrl: "https://app.paseo.sh",
      } as PaseoDaemonConfig,
      pino({ level: "silent" }),
      {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      },
    );
    try {
      await waitForAutoUpdate(skillsHome);
      expect(await readFile(seededSkill, "utf8")).toContain("name: paseo");
    } finally {
      await daemon.stop().catch(() => undefined);
    }
  });
});
