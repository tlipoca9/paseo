import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentSlashCommand } from "./agent-sdk-types.js";

type SkillScope = "workspace" | "global" | "builtin";

interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  disableSlashCommand?: boolean;
}

interface ScannedSkill {
  name: string;
  description: string;
  scope: SkillScope;
  disableSlashCommand?: boolean;
}

const ANTIGRAVITY_BUILTIN_SLASH_COMMANDS: readonly AgentSlashCommand[] = [
  {
    name: "goal",
    description: "Run until the specified goal is completely finished.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "compact",
    description: "Compact the conversation now (summarize history to free up the context window).",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "schedule",
    description: "Run an instruction on a recurring schedule or as a one-time timer.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "browser",
    description: "Invoke a browser agent for web tasks.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "plan",
    description: "Plan carefully before executing a task.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "grill-me",
    description: "Interview me to align on a plan.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "teamwork",
    description: "Invoke a team of agents to autonomously tackle large projects.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "learn",
    description: "Reflect on recent successes or corrections to capture reusable skills or rules.",
    argumentHint: "",
    kind: "command",
  },
  {
    name: "boost",
    description: "Invoke the Boost multi-agent orchestrator for complex tasks.",
    argumentHint: "",
    kind: "command",
  },
];

// Built-in skills under ~/.gemini/antigravity-cli/builtin/skills exposed by agy ACP as slash commands.
const ANTIGRAVITY_CLI_BUILTIN_SLUGS = new Set([
  "agy-customizations",
  "antigravity-guide",
  "run-workflow",
  "swarm",
]);

function buildSkillFrontmatter(
  name: string | undefined,
  description: string | undefined,
  disableSlashCommand: boolean,
): ParsedSkillFrontmatter {
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(disableSlashCommand ? { disableSlashCommand: true } : {}),
  };
}

function parseSkillFrontmatterLines(frontmatter: string): ParsedSkillFrontmatter {
  let name: string | undefined;
  let description: string | undefined;
  let disableSlashCommand = false;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (!name) {
      const nameMatch = line.match(/^\s*name\s*:\s*(.+?)\s*$/);
      if (nameMatch?.[1]) name = nameMatch[1].replace(/^["']|["']$/g, "").trim();
    }
    if (!description) {
      const descMatch = line.match(/^\s*description\s*:\s*(.+?)\s*$/);
      if (descMatch?.[1]) description = descMatch[1].replace(/^["']|["']$/g, "").trim();
    }
    if (
      /^\s*disable-slash-command\s*:\s*true\b/i.test(line) ||
      /^\s*user-invocable\s*:\s*false\b/i.test(line)
    ) {
      disableSlashCommand = true;
    }
  }
  return buildSkillFrontmatter(name, description, disableSlashCommand);
}

export function parseSkillFrontmatter(content: string): ParsedSkillFrontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const frontmatter = match[1] ?? "";

  try {
    const parsed = parseYaml(frontmatter);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name.trim() : undefined;
      const description =
        typeof record.description === "string" ? record.description.trim() : undefined;
      const disableSlashCommand =
        record["disable-slash-command"] === true || record["user-invocable"] === false;
      if (name || description || disableSlashCommand) {
        return buildSkillFrontmatter(name, description, disableSlashCommand);
      }
    }
  } catch {
    // Some SKILL.md frontmatter descriptions contain unquoted colons; fall back to line parsing.
  }

  return parseSkillFrontmatterLines(frontmatter);
}

async function scanSkillsDirectory(rootDir: string, scope: SkillScope): Promise<ScannedSkill[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: ScannedSkill[] = [];
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.name.startsWith(".")) return;
      const dirPath = path.join(rootDir, entry.name);
      if (!entry.isDirectory()) {
        if (!entry.isSymbolicLink()) return;
        try {
          if (!(await stat(dirPath)).isDirectory()) return;
        } catch {
          return;
        }
      }

      let content: string;
      try {
        content = await readFile(path.join(dirPath, "SKILL.md"), "utf8");
      } catch {
        return;
      }

      const meta = parseSkillFrontmatter(content);
      results.push({
        name: meta.name || entry.name,
        description: meta.description || "",
        scope,
        ...(meta.disableSlashCommand ? { disableSlashCommand: true } : {}),
      });
    }),
  );

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

function resolveAntigravitySkillDirectories(
  cwd: string,
  homeDir: string,
): Array<{ dir: string; scope: SkillScope }> {
  const seen = new Set<string>();
  const ordered: Array<{ dir: string; scope: SkillScope }> = [];
  const pushAll = (dirs: string[], scope: SkillScope) => {
    for (const dir of dirs) {
      const normalized = path.resolve(dir);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      ordered.push({ dir: normalized, scope });
    }
  };

  pushAll(
    [
      path.join(cwd, ".agents", "skills"),
      path.join(cwd, ".gemini", "skills"),
      path.join(cwd, ".agent", "skills"),
    ],
    "workspace",
  );
  pushAll(
    [
      path.join(homeDir, ".agents", "skills"),
      path.join(homeDir, ".gemini", "skills"),
      path.join(homeDir, ".gemini", "config", "skills"),
      path.join(homeDir, ".gemini", "antigravity", "skills"),
    ],
    "global",
  );
  pushAll([path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills")], "builtin");
  return ordered;
}

/**
 * Discovers Antigravity built-in slash commands and invocable workspace/global/builtin skills
 * directly from disk (~15ms) instead of spawning a cold `agy acp` process (4-9s).
 */
export async function discoverAntigravitySlashCommands(input: {
  cwd: string;
  homeDir?: string;
}): Promise<AgentSlashCommand[]> {
  const homeDir = input.homeDir ?? os.homedir();
  const skillDirs = resolveAntigravitySkillDirectories(input.cwd, homeDir);
  const batches = await Promise.all(
    skillDirs.map(({ dir, scope }) => scanSkillsDirectory(dir, scope)),
  );

  const seen = new Set<string>(
    ANTIGRAVITY_BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
  );
  const discoveredSkills: AgentSlashCommand[] = [];

  for (const batch of batches) {
    for (const skill of batch) {
      if (skill.disableSlashCommand) continue;
      const key = skill.name.toLowerCase();
      if (skill.scope === "builtin" && !ANTIGRAVITY_CLI_BUILTIN_SLUGS.has(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      discoveredSkills.push({
        name: skill.name,
        description: skill.description,
        argumentHint: "",
        kind: "skill",
      });
    }
  }

  discoveredSkills.sort((a, b) => a.name.localeCompare(b.name));
  return [...ANTIGRAVITY_BUILTIN_SLASH_COMMANDS, ...discoveredSkills];
}
