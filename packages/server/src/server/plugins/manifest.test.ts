import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  parsePluginActivationEvent,
  readPluginManifest,
  resolvePluginRuntimeConfig,
} from "./manifest.js";

const directories: string[] = [];
const examplesDirectory = fileURLToPath(
  new URL("../../../../../plugin-examples/", import.meta.url),
);
const examples = (await readdir(examplesDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("plugin manifest", () => {
  it.each(examples)("validates the %s example manifest", async (name) => {
    await expect(readPluginManifest(path.join(examplesDirectory, name))).resolves.toMatchObject({
      id: expect.any(String),
    });
  });

  it("reads display metadata and ignores future top-level fields", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    const manifest = {
      id: "review",
      name: "Review tools",
      icon: "assets/icon.png",
      media: ["assets/screenshot.webp", "demo.mp4", "https://example.com/media?id=1"],
    };
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ ...manifest, futureField: { enabled: true } }),
    );
    await expect(readPluginManifest(directory)).resolves.toEqual(manifest);
  });

  it.each([
    { name: "   " },
    { name: 42 },
    { icon: "" },
    { icon: 42 },
    { icon: "icon.svg" },
    { icon: "/icon.png" },
    { icon: "../icon.png" },
    { icon: "assets/../../icon.png" },
    { icon: "https://example.com/icon.png" },
    { icon: "C:/icon.png" },
    { icon: "assets\\icon.png" },
    { icon: "icon.png?query" },
    { media: "screenshot.png" },
    { media: [42] },
    { media: [""] },
    { media: ["../demo.mp4"] },
    { media: ["/demo.mp4"] },
    { media: ["http://example.com/demo.mp4"] },
    { media: ["https://"] },
    { media: ["//example.com/demo.mp4"] },
    { media: ["file:///demo.mp4"] },
    { media: ["data:image/png;base64,abc"] },
    { media: ["."] },
    { media: ["assets/"] },
    { id: "INVALID" },
    { description: 42 },
    { requirements: { paseoo: ">=0.11.0" } },
  ])("rejects invalid known fields: %j", async (fields) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "example", futureField: true, ...fields }),
    );
    await expect(readPluginManifest(directory)).rejects.toThrow();
  });

  it("accepts omitted metadata and empty media", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    for (const manifest of [{ id: "example" }, { id: "example", media: [] }]) {
      await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify(manifest));
      await expect(readPluginManifest(directory)).resolves.toEqual(manifest);
    }
  });

  it("reads and validates requirements before any plugin code runs", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    const manifest = path.join(directory, "paseo-plugin.json");
    await writeFile(manifest, JSON.stringify({ id: "example", requirements: { paseo: "^0.8.0" } }));
    await expect(readPluginManifest(directory)).resolves.toEqual({
      id: "example",
      requirements: { paseo: "^0.8.0" },
    });
    for (const requirements of [
      { paseo: "latest" },
      { paseo: "" },
      { paseo: 8 },
      { node: ">=20" },
      "0.8.0",
    ]) {
      await writeFile(manifest, JSON.stringify({ id: "example", requirements }));
      await expect(readPluginManifest(directory)).rejects.toThrow();
    }
  });

  it("reads an optional description", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "described", description: "Reviews changes before merge" }),
    );

    await expect(readPluginManifest(directory)).resolves.toEqual({
      id: "described",
      description: "Reviews changes before merge",
    });

    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "described", description: "   " }),
    );
    await expect(readPluginManifest(directory)).rejects.toThrow();
  });

  // Listing translations are read by the registry when it publishes, never by the daemon, so a
  // value the registry would refuse must not stop a plugin from installing.
  it.each([{ "zh-cn": { name: "示例" } }, { "zh-CN": { desc: "示例" } }, "zh-CN"])(
    "ignores listing translations: %j",
    async (translations) => {
      const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
      directories.push(directory);
      await writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: "described", translations }),
      );
      await expect(readPluginManifest(directory)).resolves.toEqual({ id: "described" });
    },
  );

  it("accepts only non-empty argv arrays for build commands", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    const manifest = path.join(directory, "paseo-plugin.json");

    await writeFile(
      manifest,
      JSON.stringify({ id: "prepared", build: [["pnpm", "install", "--frozen-lockfile"]] }),
    );
    await expect(readPluginManifest(directory)).resolves.toMatchObject({
      build: [["pnpm", "install", "--frozen-lockfile"]],
    });

    for (const build of [[], [[]], [["pnpm", ""]], [["pnpm", 1]], "pnpm install"]) {
      await writeFile(manifest, JSON.stringify({ id: "prepared", build }));
      await expect(readPluginManifest(directory)).rejects.toThrow();
    }
  });

  it("parses optional runtime declarations and resolves backward-compatible defaults", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    const manifestPath = path.join(directory, "paseo-plugin.json");

    await writeFile(manifestPath, JSON.stringify({ id: "legacy-plugin", futureField: true }));
    const legacy = await readPluginManifest(directory);
    expect(legacy).toEqual({ id: "legacy-plugin" });
    expect(resolvePluginRuntimeConfig(legacy.runtime)).toEqual({
      isolation: "shared",
      activationEvents: [{ kind: "startup" }],
      activatesOnStartup: true,
      idleUnloadMs: null,
    });

    const configured = {
      id: "lazy-share",
      runtime: {
        isolation: "process" as const,
        activationEvents: [
          "onHook:agent.turn.finish.before",
          "onRpc:share.create",
          "onProvider:my-provider",
          "onUsageSource:my-usage",
        ],
        idleUnloadMs: 60_000,
      },
    };
    await writeFile(
      manifestPath,
      JSON.stringify({ ...configured, extraTopLevel: { ignored: true } }),
    );
    const parsed = await readPluginManifest(directory);
    expect(parsed).toEqual(configured);
    expect(resolvePluginRuntimeConfig(parsed.runtime)).toEqual({
      isolation: "process",
      activationEvents: [
        { kind: "hook", name: "agent.turn.finish.before" },
        { kind: "rpc", method: "share.create" },
        { kind: "provider", providerId: "my-provider" },
        { kind: "usageSource", sourceId: "my-usage" },
      ],
      activatesOnStartup: false,
      idleUnloadMs: 60_000,
    });

    await writeFile(
      manifestPath,
      JSON.stringify({
        id: "eager-with-idle",
        runtime: {
          isolation: "shared",
          activationEvents: ["onStartup"],
          idleUnloadMs: 10_000,
        },
      }),
    );
    const eager = await readPluginManifest(directory);
    expect(resolvePluginRuntimeConfig(eager.runtime)).toEqual({
      isolation: "shared",
      activationEvents: [{ kind: "startup" }],
      activatesOnStartup: true,
      idleUnloadMs: null,
    });

    expect(parsePluginActivationEvent("onStartup")).toEqual({ kind: "startup" });
  });

  it("accepts an empty runtime block with default resolution", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "empty-runtime", runtime: {} }),
    );
    const parsed = await readPluginManifest(directory);
    expect(parsed).toEqual({ id: "empty-runtime", runtime: {} });
    expect(resolvePluginRuntimeConfig(parsed.runtime)).toEqual({
      isolation: "shared",
      activationEvents: [{ kind: "startup" }],
      activatesOnStartup: true,
      idleUnloadMs: null,
    });
  });

  it.each([
    { runtime: "shared" },
    { runtime: null },
    { runtime: { isolation: "worker" } },
    { runtime: { isolation: "in-process" } },
    { runtime: { isolation: "" } },
    { runtime: { isolation: 1 } },
    { runtime: { isolaton: "process" } },
    { runtime: { activationEvents: [] } },
    { runtime: { activationEvents: "onStartup" } },
    { runtime: { activationEvents: ["*"] } },
    { runtime: { activationEvents: ["startup"] } },
    { runtime: { activationEvents: [" onStartup"] } },
    { runtime: { activationEvents: ["onStartup "] } },
    { runtime: { activationEvents: ["onUnknown:foo"] } },
    { runtime: { activationEvents: ["hook:agent.turn.before"] } },
    { runtime: { activationEvents: ["onHook:"] } },
    { runtime: { activationEvents: ["onHook:agent.unknown.hook"] } },
    { runtime: { activationEvents: ["onRpc:"] } },
    { runtime: { activationEvents: ["onRpc:InvalidName"] } },
    { runtime: { activationEvents: ["onRpc:has space"] } },
    { runtime: { activationEvents: ["onProvider:"] } },
    { runtime: { activationEvents: ["onProvider:BAD"] } },
    { runtime: { activationEvents: ["onUsageSource:"] } },
    { runtime: { activationEvents: ["onUsageSource:BAD"] } },
    { runtime: { activationEvents: [42] } },
    { runtime: { idleUnloadMs: 0 } },
    { runtime: { idleUnloadMs: -1 } },
    { runtime: { idleUnloadMs: -60_000 } },
    { runtime: { idleUnloadMs: 1.5 } },
    { runtime: { idleUnloadMs: "5000" } },
    { runtime: { idleUnloadMs: null } },
    { runtime: { idleUnloadMs: true } },
  ])("rejects invalid runtime declaration: %j", async (fields) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-manifest-"));
    directories.push(directory);
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: "example", futureField: true, ...fields }),
    );
    await expect(readPluginManifest(directory)).rejects.toThrow();
  });
});
