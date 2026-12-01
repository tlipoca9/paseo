import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { constants as zlibConstants, brotliCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  DESKTOP_ENTRY_MAX_BROTLI_BYTES,
  DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES,
  analyzeDesktopBundle,
  verifyDesktopBundleBudget,
} from "../../scripts/verify-desktop-bundle-budget.mjs";

const tempDirs: string[] = [];

function createTempDist(
  options: {
    entryJs?: string;
    includeMermaidHtml?: boolean;
    lazyChunks?: Record<string, string>;
    precompressEntry?: boolean;
  } = {},
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-desktop-budget-test-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "assets"), { recursive: true });

  const entryJs =
    options.entryJs ??
    'import("./chunk-zh-CN-12345678.js");\nexport const app = "paseo-desktop";\n';
  writeFileSync(
    path.join(dir, "index.html"),
    '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-12345678.js"></script></head><body><div id="root"></div></body></html>',
    "utf8",
  );
  const entryPath = path.join(dir, "assets", "index-12345678.js");
  writeFileSync(entryPath, entryJs, "utf8");
  if (options.precompressEntry) {
    const compressed = brotliCompressSync(Buffer.from(entryJs, "utf8"), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY },
    });
    writeFileSync(`${entryPath}.br`, compressed);
  }

  const lazyChunks = options.lazyChunks ?? {
    "chunk-zh-CN-12345678.js": 'export const zhCN = { cancel: "取消" };\n',
    "terminal-pane-12345678.js": "export const terminal = true;\n",
  };
  for (const [name, content] of Object.entries(lazyChunks)) {
    writeFileSync(path.join(dir, "assets", name), content, "utf8");
  }

  if (options.includeMermaidHtml !== false) {
    writeFileSync(
      path.join(dir, "mermaid-sandbox.html"),
      "<!doctype html><html><body><div id='diagram'></div></body></html>",
      "utf8",
    );
  }

  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("desktop ESM bundle budget verification", () => {
  it("passes for a compliant ESM dist within uncompressed and brotli limits", () => {
    const distDir = createTempDist({ precompressEntry: true });

    const report = analyzeDesktopBundle(distDir);
    expect(report.entryFile).toBe("assets/index-12345678.js");
    expect(report.entryUncompressedBytes).toBeLessThanOrEqual(DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES);
    expect(report.entryBrotliBytes).toBeLessThanOrEqual(DESKTOP_ENTRY_MAX_BROTLI_BYTES);
    expect(report.lazyChunkCount).toBe(2);
    expect(report.hasMermaidSandboxHtml).toBe(true);
    expect(verifyDesktopBundleBudget(distDir)).toEqual({
      ok: true,
      violations: [],
      report,
    });
  });

  it("fails when entry JS exceeds uncompressed or brotli size limits", () => {
    // High-entropy pseudo-random content exceeds both raw and brotli limits.
    let seed = 1337;
    const chunks: string[] = [];
    for (let i = 0; i < 200_000; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      chunks.push(seed.toString(36).padStart(7, "0"));
    }
    const oversizedJs = `export const blob = "${chunks.join("")}";\n`;
    const distDir = createTempDist({ entryJs: oversizedJs });

    const result = verifyDesktopBundleBudget(distDir);
    expect(result.ok).toBe(false);
    expect(result.violations.some((msg) => msg.includes("uncompressed"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("brotli"))).toBe(true);
  });

  it("fails when strictProtocolCodec, ws-outbound.aot, inline Mermaid, non-English locales, or bare require leak into entry", () => {
    const distDir = createTempDist({
      entryJs: [
        "function validateWSOutboundMessage() { return true; }",
        'const leakedAot = "ws-outbound.aot";',
        'const leakedMermaid = "paseo-mermaid-";',
        'const leakedLocale = "キャンセル";',
        'const leakedRequire = require("./ImportMetaRegistry");',
        "const leakedEnv = process.env.NODE_ENV;",
        "export { validateWSOutboundMessage, leakedAot, leakedMermaid, leakedLocale, leakedRequire, leakedEnv };",
      ].join("\n"),
      includeMermaidHtml: false,
      lazyChunks: {},
    });

    const result = verifyDesktopBundleBudget(distDir);
    expect(result.ok).toBe(false);
    expect(result.violations.some((msg) => msg.includes("strictProtocolCodec"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("ws-outbound.aot"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("Mermaid"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("mermaid-sandbox.html"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("locale"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("require()"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("process.env"))).toBe(true);
    expect(result.violations.some((msg) => msg.includes("lazy"))).toBe(true);
  });
});
