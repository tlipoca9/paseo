// Bundles the shared plugin host process into a lean minified ESM entrypoint plus lazy sidecars so
// packaged desktop builds can unpack it outside app.asar and launch it under pure system Node >= 22.16.
// Heavy optional runtimes (ACP + Zod v3, provider/usage schemas, protocol schemas, MCP tool JSON
// schema compat, undici proxy agent, before-hook validators, non-English Zod locales) live in
// sibling sidecars and are only parsed when a plugin actually uses those capabilities.
//
// Usage: node scripts/build-shared-plugin-host.mjs [--outdir <dir>]
// Default output: dist/server/plugin-shared-host/

import { mkdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const localRequire = createRequire(import.meta.url);

export const SHARED_PLUGIN_HOST_BUNDLE_NAME = "shared-plugin-host.mjs";

const FORBIDDEN_HOST_DEPS =
  /^(react|react-dom|react-native|use-sync-external-store|esbuild|typescript|undici)(\/|$)/;

const FORBIDDEN_HEAVY_FILES = /(ws-outbound\.aot\.js|protocol\/dist\/messages\.js|zod\/v3\/)/;

const SHARED_HOST_LAZY_EXTERNALS = [
  "@getpaseo/plugin/server/acp",
  "@getpaseo/plugin/server/provider",
  "@getpaseo/plugin/server/usage",
  "@getpaseo/relay",
  "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js",
];

function resolveZodLocalesEntryPath() {
  const zodPackageJson = localRequire.resolve("zod/package.json");
  return path.join(path.dirname(zodPackageJson), "v4", "locales", "index.js");
}

function resolveStrictProtocolCodecEntryPath() {
  const clientCorePath = localRequire.resolve("@getpaseo/client/internal/daemon-client-core");
  return path.join(path.dirname(clientCorePath), "daemon-protocol-codec-strict.js");
}

function generateLazyStrictProtocolCodecLoaderModule() {
  return [
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "let cachedStrictCodec = null;",
    "export function getLoadedStrictProtocolCodec() { return cachedStrictCodec; }",
    "export function loadStrictProtocolCodec() {",
    "  if (!cachedStrictCodec) {",
    '    const sidecar = path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon-protocol-codec-strict.cjs");',
    "    cachedStrictCodec = require(sidecar).strictProtocolCodec;",
    "  }",
    "  return Promise.resolve(cachedStrictCodec);",
    "}",
  ].join("\n");
}

function generateLazyZodLocalesModule(sourceText) {
  const names = [];
  for (const match of sourceText.matchAll(/export\s*\{\s*default\s+as\s+([A-Za-z0-9_$]+)\s*\}/g)) {
    const name = match[1];
    if (name && name !== "en") names.push(name);
  }
  const lines = [
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'export { default as en } from "./en.js";',
    "let cachedLocales = null;",
    "function loadZodLocales() {",
    "  if (!cachedLocales) {",
    '    const sidecar = path.join(path.dirname(fileURLToPath(import.meta.url)), "zod-locales.cjs");',
    "    cachedLocales = require(sidecar);",
    "  }",
    "  return cachedLocales;",
    "}",
  ];
  for (const name of names) {
    lines.push(`export function ${name}(...args) { return loadZodLocales().${name}(...args); }`);
  }
  return lines.join("\n");
}

export async function buildSharedPluginHostBundle({ outDir }) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const zodLocalesEntryPath = resolveZodLocalesEntryPath();
  const zodLocalesSource = await readFile(zodLocalesEntryPath, "utf8");
  const lazyZodLocalesSource = generateLazyZodLocalesModule(zodLocalesSource);
  const strictProtocolCodecEntryPath = resolveStrictProtocolCodecEntryPath();
  const lazyStrictProtocolCodecLoaderSource = generateLazyStrictProtocolCodecLoaderModule();

  await Promise.all([
    build({
      entryPoints: [path.join(packageRoot, "src/server/plugins/shared-host-process.ts")],
      bundle: true,
      minify: true,
      format: "esm",
      platform: "node",
      target: "node22",
      external: SHARED_HOST_LAZY_EXTERNALS,
      banner: {
        js: 'import { createRequire as __sharedPluginHostCreateRequire } from "node:module"; const require = __sharedPluginHostCreateRequire(import.meta.url);',
      },
      plugins: [
        {
          name: "shared-plugin-host-lean-graph",
          setup(context) {
            context.onResolve({ filter: FORBIDDEN_HOST_DEPS }, ({ path: specifier, importer }) => ({
              errors: [
                {
                  text: `Forbidden heavy dependency ${specifier} imported into shared plugin host by ${importer}`,
                },
              ],
            }));
            context.onLoad({ filter: FORBIDDEN_HEAVY_FILES }, ({ path: filePath }) => ({
              errors: [
                {
                  text: `Forbidden heavy module bundled into shared plugin host: ${filePath}`,
                },
              ],
            }));
            context.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({
              contents: lazyZodLocalesSource,
              loader: "js",
              resolveDir: path.dirname(zodLocalesEntryPath),
            }));
            context.onLoad({ filter: /[\\/]daemon-protocol-codec-loader\.js$/ }, () => ({
              contents: lazyStrictProtocolCodecLoaderSource,
              loader: "js",
              resolveDir: path.dirname(strictProtocolCodecEntryPath),
            }));
          },
        },
      ],
      outfile: path.join(outDir, SHARED_PLUGIN_HOST_BUNDLE_NAME),
      logLevel: "warning",
    }),
    build({
      entryPoints: [strictProtocolCodecEntryPath],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "daemon-protocol-codec-strict.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: [zodLocalesEntryPath],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "zod-locales.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: ["@getpaseo/plugin/server/acp"],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "acp-runtime.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: ["@getpaseo/plugin/server/provider"],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "provider-runtime.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: ["@getpaseo/plugin/server/usage"],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "usage-runtime.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: ["@modelcontextprotocol/sdk/server/zod-json-schema-compat.js"],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "zod-json-schema-compat.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: [path.join(packageRoot, "src/server/plugins/plugin-process-protocol.ts")],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: path.join(outDir, "plugin-process-protocol.cjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: [path.join(packageRoot, "src/server/network/index.ts")],
      bundle: true,
      minify: true,
      format: "esm",
      platform: "node",
      target: "node22",
      banner: {
        js: 'import { createRequire as __proxyRuntimeCreateRequire } from "node:module"; const require = __proxyRuntimeCreateRequire(import.meta.url);',
      },
      outfile: path.join(outDir, "proxy-runtime.mjs"),
      logLevel: "warning",
    }),
    build({
      entryPoints: [path.join(packageRoot, "src/server/plugins/lifecycle/index.ts")],
      bundle: true,
      minify: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      banner: {
        js: 'const __lifecycleSidecarUrl = require("node:url").pathToFileURL(__filename).href;',
      },
      define: {
        "import.meta.url": "__lifecycleSidecarUrl",
      },
      outfile: path.join(outDir, "lifecycle-before-validators.cjs"),
      logLevel: "warning",
    }),
  ]);
}

function readOutDir(argv) {
  const index = argv.indexOf("--outdir");
  if (index === -1) return path.join(packageRoot, "dist/server/plugin-shared-host");
  const value = argv[index + 1];
  if (!value) throw new Error("--outdir requires a directory");
  return path.resolve(value);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await buildSharedPluginHostBundle({ outDir: readOutDir(process.argv.slice(2)) });
}
