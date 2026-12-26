import { realpath, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLocalPathHandler } from "./local-path";

let cwd: string;
const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() };
const origin = "paseo://app";
const action = createLocalPathHandler(shell, async () => ({ serverId: "local" }), origin);
function request(url = origin + "/workspace", kind = "window") {
  const mainFrame = { url };
  return { sender: { mainFrame, getType: () => kind }, senderFrame: mainFrame };
}
const open = action("open").bind(null, request(), "local");
const reveal = action("reveal").bind(null, request(), "local");
beforeEach(async () => {
  vi.clearAllMocks();
  cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-open-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

it("rejects remote and missing daemon identities at the IPC boundary", async () => {
  for (const command of [action("open"), action("reveal")]) {
    for (const id of ["remote", undefined, ""])
      expect(await command(request(), id, cwd)).toBe(false);
  }
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  expect(shell.openPath).not.toHaveBeenCalled();
});

it("rejects webviews, other origins and child frames even with a local server ID", async () => {
  for (const command of [action("open"), action("reveal")]) {
    for (const event of [
      request(origin, "webview"),
      request("https://app/"),
      request("paseo://other/"),
      { ...request(), senderFrame: { url: origin } },
      { ...request(), senderFrame: null },
    ])
      expect(await command(event, "local", cwd)).toBe(false);
  }
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  expect(shell.openPath).not.toHaveBeenCalled();
});

it.each([
  "app",
  "command",
  "sh",
  "bat",
  "cmd",
  "exe",
  "pkg",
  "dmg",
  "workflow",
  "scpt",
  "applescript",
])("allows revealing but not opening .%s targets", async (extension) => {
  const target = path.join(cwd, "Tool." + extension.toUpperCase());
  if (extension === "app") await mkdir(target);
  else await writeFile(target, "");
  expect(await open(target)).toBe(false);
  expect(shell.openPath).not.toHaveBeenCalled();
  expect(await reveal(target)).toBe(true);
  expect(shell.showItemInFolder).toHaveBeenCalledWith(target);
});

it("checks the symlink destination before opening", async () => {
  await mkdir(path.join(cwd, "test.app"));
  await symlink("test.app", path.join(cwd, "alias"), "dir");
  expect(await open("alias", cwd)).toBe(false);
  expect(shell.openPath).not.toHaveBeenCalled();
});

it("resolves paths, checks existence and propagates shell failures", async () => {
  const file = path.join(cwd, "test file.txt");
  await writeFile(file, "");
  for (const invalid of ["", " ", "missing", 1, null, "bad\0name"]) {
    expect(await open(invalid, cwd)).toBe(false);
    expect(await reveal(invalid, cwd)).toBe(false);
  }
  expect(await open("test file.txt")).toBe(false);
  expect(await open(file, ".")).toBe(false);
  expect(shell.openPath).not.toHaveBeenCalled();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  expect(await open("test file.txt", cwd)).toBe(true);
  expect(shell.openPath).toHaveBeenCalledWith(await realpath(file));
  await symlink(file, path.join(cwd, "alias.txt"));
  expect(await open("alias.txt", cwd)).toBe(true);
  expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(file));
  shell.openPath.mockResolvedValueOnce("No associated application");
  expect(await open(file)).toBe(false);
});
