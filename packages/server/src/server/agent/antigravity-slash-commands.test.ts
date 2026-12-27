import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverAntigravitySlashCommands,
  parseSkillFrontmatter,
} from "./antigravity-slash-commands.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseSkillFrontmatter", () => {
  it("extracts name and description from YAML frontmatter and falls back on unquoted colons", () => {
    expect(
      parseSkillFrontmatter(`---
name: my-skill
description: Does useful things
---
# Body`),
    ).toEqual({ name: "my-skill", description: "Does useful things" });

    expect(
      parseSkillFrontmatter(`---
name: colon-skill
description: Use for foo: bar: baz cases
---
# Body`),
    ).toEqual({ name: "colon-skill", description: "Use for foo: bar: baz cases" });

    expect(
      parseSkillFrontmatter(`---
name: hidden-skill
description: Internal helper
disable-slash-command: true
---
# Body`),
    ).toEqual({
      name: "hidden-skill",
      description: "Internal helper",
      disableSlashCommand: true,
    });
  });
});

describe("discoverAntigravitySlashCommands", () => {
  it("returns built-in commands plus invocable workspace, global, and CLI builtin skills without spawning agy", async () => {
    const homeDir = await makeTempDir("paseo-agy-cmds-home-");
    const cwd = await makeTempDir("paseo-agy-cmds-cwd-");

    await writeText(
      path.join(cwd, ".agents", "skills", "repo-skill", "SKILL.md"),
      "---\nname: repo-skill\ndescription: Workspace skill\n---\n",
    );
    await writeText(
      path.join(cwd, ".agent", "skills", "legacy-agent-skill", "SKILL.md"),
      "---\nname: legacy-agent-skill\ndescription: Tracked .agent skill\n---\n",
    );
    await writeText(
      path.join(homeDir, ".agents", "skills", "global-skill", "SKILL.md"),
      "---\nname: global-skill\ndescription: Global skill\n---\n",
    );
    await writeText(
      path.join(homeDir, ".gemini", "config", "skills", "paseo", "SKILL.md"),
      "---\nname: paseo\ndescription: Paseo helper\n---\n",
    );
    await writeText(
      path.join(
        homeDir,
        ".gemini",
        "antigravity-cli",
        "builtin",
        "skills",
        "run-workflow",
        "SKILL.md",
      ),
      "---\nname: run-workflow\ndescription: Run workflow\n---\n",
    );
    await writeText(
      path.join(
        homeDir,
        ".gemini",
        "antigravity-cli",
        "builtin",
        "skills",
        "swarm_monitor",
        "SKILL.md",
      ),
      "---\nname: swarm_monitor\ndescription: Hidden monitor\ndisable-slash-command: true\n---\n",
    );
    await writeText(
      path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills", "plugin", "SKILL.md"),
      "---\nname: plugin\ndescription: Desktop-only builtin\n---\n",
    );

    const commands = await discoverAntigravitySlashCommands({ cwd, homeDir });
    const builtins = commands.filter((c) => c.kind === "command").map((c) => c.name);
    const skills = commands.filter((c) => c.kind === "skill").map((c) => c.name);

    expect(builtins).toEqual([
      "goal",
      "compact",
      "schedule",
      "browser",
      "plan",
      "grill-me",
      "teamwork",
      "learn",
      "boost",
    ]);
    expect(skills).toEqual([
      "global-skill",
      "legacy-agent-skill",
      "paseo",
      "repo-skill",
      "run-workflow",
    ]);
  });
});
