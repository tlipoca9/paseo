import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it, vi } from "vitest";
import { createSessionSearch } from "./host-api.js";

it("rejects session searches on channel errors, timeouts and shutdown", async () => {
  const failed = createSessionSearch({ send: (_, done) => done?.(new Error("channel failed")) });
  await expect(failed.sessions.search({})).rejects.toThrow("channel failed");
  vi.useFakeTimers();
  try {
    const worker = createSessionSearch({ send: () => {} });
    const timeout = expect(worker.sessions.search({})).rejects.toThrow("timed out");
    await vi.runAllTimersAsync();
    await timeout;
    const pending = worker.sessions.search({});
    worker.close();
    await expect(pending).rejects.toThrow("stopping");
    await expect(worker.sessions.search({})).rejects.toThrow("stopping");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps React out of the plugin host's runtime dependency graph", async () => {
  await expect(
    build({
      entryPoints: [
        fileURLToPath(new URL("./plugin-process.ts", import.meta.url)),
        "@getpaseo/plugin",
        "@getpaseo/plugin/server",
        "@getpaseo/plugin/server/provider",
        "@getpaseo/plugin/server/acp",
      ],
      outdir: "unused",
      conditions: ["source"],
      bundle: true,
      platform: "node",
      format: "esm",
      // Node evaluates re-exports even when the host only imports one helper.
      treeShaking: false,
      write: false,
      logLevel: "silent",
      plugins: [
        {
          name: "no-react",
          setup(context) {
            context.onResolve(
              { filter: /^(react|react-dom|react-native|use-sync-external-store)(\/|$)/ },
              ({ path, importer }) => ({
                errors: [{ text: `React dependency ${path} imported by ${importer}` }],
              }),
            );
          },
        },
      ],
    }),
  ).resolves.toMatchObject({ errors: [] });
});

it("keeps React, esbuild, TypeScript, undici, and heavy protocol/Zod v3 graphs out of the shared plugin host", async () => {
  await expect(
    build({
      entryPoints: [fileURLToPath(new URL("./shared-host-process.ts", import.meta.url))],
      outdir: "unused",
      conditions: ["source"],
      bundle: true,
      platform: "node",
      format: "esm",
      external: [
        "@getpaseo/plugin/server/acp",
        "@getpaseo/plugin/server/provider",
        "@getpaseo/plugin/server/usage",
        "@getpaseo/relay",
        "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js",
      ],
      treeShaking: false,
      write: false,
      logLevel: "silent",
      plugins: [
        {
          name: "no-heavy-deps",
          setup(context) {
            context.onResolve(
              {
                filter:
                  /^(react|react-dom|react-native|use-sync-external-store|esbuild|typescript|undici)(\/|$)/,
              },
              ({ path, importer }) => ({
                errors: [{ text: `Heavy dependency ${path} imported by ${importer}` }],
              }),
            );
            context.onResolve(
              { filter: /^\.\/daemon-protocol-codec-strict\.js$/ },
              ({ path, kind, importer }) => {
                if (
                  kind === "dynamic-import" &&
                  /[\\/]daemon-protocol-codec-loader\.js$/.test(importer)
                ) {
                  return { path, external: true };
                }
                return null;
              },
            );
            context.onLoad(
              {
                filter: /(ws-outbound\.aot\.js|protocol\/dist\/messages\.js|zod\/v3\/)/,
              },
              ({ path }) => ({
                errors: [{ text: `Heavy module bundled into shared plugin host: ${path}` }],
              }),
            );
          },
        },
      ],
    }),
  ).resolves.toMatchObject({ errors: [] });
});

it("exposes CLI probes through the plugin host's server SDK", async () => {
  const { evaluateBundle } = await import("./bundle-evaluator.js");
  const setup = evaluateBundle(`(require) => ({ default: async () => {
    const { execCommand } = require("@getpaseo/plugin/server");
    const { stdout } = await execCommand(${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('plugin CLI ready')"]);
    if (stdout !== "plugin CLI ready") throw new Error("CLI output was lost");
  } })`);
  // This contribution uses no server context APIs; it exercises the host's real SDK binding.
  await expect(setup(undefined as never)).resolves.toBeUndefined();
});
