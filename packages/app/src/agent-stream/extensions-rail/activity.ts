import type { AgentExtensionSkill } from "@getpaseo/protocol/messages";
import type { StreamItem } from "@/types/stream";

const normalize = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
const pathKey = (file: string) => file.replace(/\\/g, "/").replace(/\/+$/, "");
const skillDir = (file: string) =>
  /\/skill\.md$/i.test(file) ? file.split("/").at(-2)?.toLowerCase() : undefined;

function fields(input: unknown, keys: string[]) {
  if (!input || typeof input !== "object") return [];
  return keys
    .map((key) => Reflect.get(input, key))
    .filter((value): value is string => typeof value === "string" && !!value.trim());
}

function serverKey(name: string, input: unknown, prefixes: string[]) {
  const tool = name.trim().toLowerCase();
  const direct =
    tool === "call_mcp_tool"
      ? fields(input, ["ServerName", "serverName", "server"])[0]
      : (/^mcp__(.+?)__/.exec(tool)?.[1] ?? /^([\w-]+)\.[\w-]+$/.exec(tool)?.[1]);
  const flat = tool.replace(/-/g, "_");
  const key = direct
    ? normalize(direct)
    : prefixes.find((prefix) => flat.startsWith(`mcp_${prefix}_`));
  return key ?? "";
}

export function extractSessionExtensionActivity({
  items,
  availableMcpNames,
  availableSkills,
}: {
  items: readonly StreamItem[];
  availableMcpNames: readonly string[];
  availableSkills: readonly AgentExtensionSkill[];
}) {
  const usedMcpServers = new Set<string>();
  const usedSkills = new Set<string>();
  const servers = new Map(availableMcpNames.map((name) => [normalize(name), name]));
  // Flattened tool names need longest-prefix matching (e.g. paseo_remote before paseo).
  const prefixes = [...servers.keys()].sort((a, b) => b.length - a.length);
  const names = new Map(availableSkills.map(({ name }) => [name.toLowerCase(), name]));
  const paths = new Map<string, string>(),
    dirs = new Map<string, string>();
  for (const { name, path } of availableSkills) {
    if (!path) continue;
    const file = pathKey(path),
      dir = skillDir(file);
    paths.set(file, name);
    if (dir) dirs.set(dir, name);
  }
  for (const item of items) {
    if (item.kind === "user_message") {
      for (const [, token] of item.text.matchAll(/(?:^|[\s(])[/$]([\w][\w.-]*)/g)) {
        const skill = names.get(token!.toLowerCase());
        if (skill) usedSkills.add(skill);
      }
    }
    if (item.kind !== "tool_call" || item.payload.source !== "agent") continue;
    const { name, detail } = item.payload.data;
    const input = detail.type === "unknown" ? detail.input : null;
    const server = servers.get(serverKey(name, input, prefixes));
    if (server) usedMcpServers.add(server);
    const files =
      detail.type === "read" && detail.filePath
        ? [detail.filePath]
        : fields(input, ["Path", "path", "filePath", "file_path", "target_file"]);
    for (const raw of files) {
      const file = pathKey(raw.trim()),
        dir = skillDir(file);
      const skill = paths.get(file) ?? (dir && (dirs.get(dir) ?? names.get(dir)));
      if (skill) usedSkills.add(skill);
    }
  }
  return { usedMcpServers, usedSkills };
}
