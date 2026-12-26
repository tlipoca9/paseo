// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginRegistry } from "./registry";
import { createPluginClientRuntime } from "./client-runtime";

vi.mock("./navigation", () => ({ createPluginNavigation: () => ({}) }));
vi.mock("./client-state/api", () => ({ getPluginClientApi: () => ({ hosts: {}, paseo: {} }) }));
vi.mock("./client-state/source", () => ({ createPluginClientStateSource: () => ({}) }));

const registry = new PluginRegistry({
  localeSource: { getLocale: () => "en", subscribe: () => () => {} },
  version: "1.0.0",
  createRuntime: createPluginClientRuntime,
  isExecutionApproved: null,
});
const options = { client: {} as DaemonClient, audio: { play: async () => 0 } };
function entry(id: string, code: string) {
  return {
    id,
    requirements: { paseo: ">=1.0.0" },
    clientBundle: `(function(require) { return { default(client) {
    ${code}
    return () => {};
  } }; })`,
  };
}
afterEach(() => {
  for (const host of ["local", "remote"]) registry.removeHost(host);
  delete window.paseoDesktop;
  vi.unstubAllGlobals();
});

it("updates each installation in place and removes only its own nodes on reload, disable and unload", () => {
  const base = entry(
    "theme",
    `
    client.addStylesheet("one","a{}");
    client.addStylesheet("one","b{}");
    client.addStylesheet("two","c{}");
  `,
  );
  const other = entry("widget", 'client.addStylesheet("one","d{}")');
  const styles = () => Array.from(document.head.querySelectorAll("style[data-paseo-plugin-style]"));
  registry.installCatalog("local", [base, other], options);
  registry.installCatalog("remote", [base], options);
  expect(
    styles().map((node) => [node.getAttribute("data-paseo-plugin-style"), node.textContent]),
  ).toEqual([
    ["local:theme:one", "b{}"],
    ["local:theme:two", "c{}"],
    ["local:widget:one", "d{}"],
    ["remote:theme:one", "b{}"],
    ["remote:theme:two", "c{}"],
  ]);
  const [first, second, third, ...remote] = styles();
  registry.installCatalog("local", [base, other], { ...options, replacePluginId: "theme" });
  expect(first.isConnected || second.isConnected).toBe(false);
  expect(styles()).toHaveLength(5);
  expect(styles()[2]).toBe(third);
  expect(
    styles()
      .slice(0, 2)
      .map((node) => node.getAttribute("data-paseo-plugin-style")),
  ).toEqual(["local:theme:one", "local:theme:two"]);
  registry.installCatalog("local", [other], options);
  expect(styles()).toEqual([third, ...remote]);
  registry.removeHost("remote");
  expect(styles()).toEqual([third]);
  registry.removeHost("local");
  expect(styles()).toHaveLength(0);
});

it("limits legacy drawer defaults to the original background tasks panel", () => {
  const panel = (location: string) =>
    entry(
      "paseo-bg-shell",
      `
    const defaults = { title: "Jobs", icon: "Blocks", Component() {return null;} };
    client.addWorkspacePanel({ ...defaults, id: "bg-tasks", ${location} });
    client.addWorkspacePanel({ ...defaults, id: "settings" });
  `,
    );
  const locations = () => registry.getSnapshot()[0]?.workspacePanels.map((p) => p.locations);
  registry.installCatalog("local", [panel("")], options);
  expect(locations()).toEqual([["workspace", "drawer"], ["workspace"]]);
  registry.installCatalog("local", [panel('locations: ["workspace"]')], options);
  expect(locations()).toEqual([["workspace"], ["workspace"]]);
});

it("cleans styles after setup failure", () => {
  registry.installCatalog(
    "local",
    [entry("broken", 'client.addStylesheet("one","a{}"); throw Error("broken setup")')],
    options,
  );
  expect(registry.getEvaluationError("local", "broken")).toContain("broken setup");
  expect(document.head.querySelector("[data-paseo-plugin-style]")).toBeNull();
});

it("binds both SDK surfaces to the desktop's local daemon and fails closed", async () => {
  const capture = vi.fn();
  vi.stubGlobal("capturePaths", capture);
  const paths = entry(
    "files",
    `
    const sdk = require("@getpaseo/plugin/client");
    globalThis.capturePaths(() => Promise.all([client.openLocalPath, client.revealLocalPath, sdk.openLocalPath, sdk.revealLocalPath].map(fn => fn("test.txt","/tmp"))));
  `,
  );
  for (const host of ["local", "remote"]) registry.installCatalog(host, [paths], options);
  expect(capture).toHaveBeenCalledTimes(2);
  const [[local], [remote]] = capture.mock.calls;
  const denied = [false, false, false, false];
  expect(await local()).toEqual(denied);
  const opener = {
    openLocalPath: vi.fn(async () => true),
    revealLocalPath: vi.fn(async () => true),
  };
  window.paseoDesktop = { opener, invoke: vi.fn(async () => ({ serverId: "local" })) };
  expect(await remote()).toEqual(denied);
  expect(opener.openLocalPath).not.toHaveBeenCalled();
  expect(opener.revealLocalPath).not.toHaveBeenCalled();
  expect(await local()).toEqual([true, true, true, true]);
  for (const fn of Object.values(opener))
    expect(fn).toHaveBeenCalledWith("local", "test.txt", "/tmp");
  registry.removeHost("local");
  expect(await local()).toEqual(denied);
});

it("ignores styles without a DOM and fails setup for invalid priorities", () => {
  vi.stubGlobal("document", undefined);
  registry.installCatalog(
    "local",
    [
      entry("native", 'client.addStylesheet("layout","a{}");'),
      entry(
        "invalid",
        'client.addTimelineTransformer({id:"bad",priority:NaN,query:{itemType:"tool_call"},transform(){}});',
      ),
    ],
    options,
  );
  expect(registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["native"]);
  expect(registry.getEvaluationError("local", "invalid")).toContain("priority");
});
