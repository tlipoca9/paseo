import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Shell } from "electron";

const executable = /\.(?:app|command|sh|bat|cmd|exe|pkg|dmg|workflow|scpt|applescript)[. ]*$/i;

function validPath(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

interface PathRequest {
  sender: { mainFrame: { url: string }; getType(): string };
  senderFrame: { url: string } | null;
}

function isAppWindow(event: PathRequest, trustedOrigin: string | null) {
  const { sender, senderFrame } = event;
  if (
    !trustedOrigin ||
    !senderFrame ||
    senderFrame !== sender.mainFrame ||
    sender.getType() !== "window"
  )
    return false;
  const { protocol, host } = new URL(senderFrame.url);
  return `${protocol}//${host}` === trustedOrigin;
}

export function createLocalPathHandler(
  shell: Pick<Shell, "openPath" | "showItemInFolder">,
  getStatus: () => Promise<{ serverId: string }>,
  trustedOrigin: string | null,
) {
  return (action: "open" | "reveal") =>
    async (
      event: PathRequest,
      serverId: unknown,
      file: unknown,
      cwd?: unknown,
    ): Promise<boolean> => {
      if (typeof serverId !== "string" || !serverId || !validPath(file)) return false;
      if (cwd !== undefined && (!validPath(cwd) || !path.isAbsolute(cwd))) return false;
      if (!path.isAbsolute(file) && !cwd) return false;
      try {
        if (!isAppWindow(event, trustedOrigin)) return false;
        if ((await getStatus()).serverId.trim() !== serverId) return false;
        const target = path.resolve(cwd ?? "", file);
        const resolved = action === "open" ? await realpath(target) : target;
        const entry = await stat(resolved);
        if (!entry.isDirectory() && !entry.isFile()) return false;
        if (action === "reveal") {
          shell.showItemInFolder(target);
          return true;
        }
        if (executable.test(target) || executable.test(resolved)) return false;
        return (await shell.openPath(resolved)) === "";
      } catch {
        return false;
      }
    };
}
