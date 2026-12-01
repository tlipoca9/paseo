import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, brotliCompressSync } from "node:zlib";

export const DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES = 1_200_000;
export const DESKTOP_ENTRY_MAX_BROTLI_BYTES = 350_000;

const FORBIDDEN_ENTRY_MARKERS = [
  {
    label: "ws-outbound.aot / strictProtocolCodec",
    pattern:
      /ws-outbound\.aot|validateWSOutboundMessage|createStrictProtocolCodec|validateOutboundRaw|export\s+\{[^}]*strictProtocolCodec/,
  },
  {
    label: "inline Mermaid runtime",
    pattern: /paseo-mermaid-|__PASEO_MERMAID_RUNTIME_RECEIVE__/,
  },
  {
    label: "non-English locale catalog",
    pattern: /يلغي|Annuler|キャンセル|취소|Отмена|取消/,
  },
  {
    label: "bare CommonJS require()",
    pattern: /\brequire\(\s*["'][^"']+["']\s*\)/,
  },
  {
    label: "unreplaced process.env",
    pattern: /\bprocess\.env\b/,
  },
];

const FORBIDDEN_WORKER_MARKERS = [
  {
    label: "DOM document access in Web Worker bundle",
    pattern: /\bdocument\.createElement\b/,
  },
];

function collectJsFiles(dir, rootDir, out) {
  if (!existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, rootDir, out);
    } else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) {
      out.push(path.relative(rootDir, fullPath).split(path.sep).join("/"));
    }
  }
}

function measureBrotliBytes(filePath, rawBytes) {
  const precompressedPath = `${filePath}.br`;
  if (existsSync(precompressedPath)) {
    return statSync(precompressedPath).size;
  }
  return brotliCompressSync(rawBytes, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY },
  }).byteLength;
}

function extractEntryScriptPaths(indexHtml) {
  const scripts = [];
  const moduleScriptPattern =
    /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  let match = moduleScriptPattern.exec(indexHtml);
  while (match !== null) {
    scripts.push(match[1].replace(/^\/+/, ""));
    match = moduleScriptPattern.exec(indexHtml);
  }

  const preloadPattern =
    /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  let preloadMatch = preloadPattern.exec(indexHtml);
  while (preloadMatch !== null) {
    const relPath = preloadMatch[1].replace(/^\/+/, "");
    if (/\.(?:m?js)$/.test(relPath) && !scripts.includes(relPath)) {
      scripts.push(relPath);
    }
    preloadMatch = preloadPattern.exec(indexHtml);
  }

  return scripts;
}

export function analyzeDesktopBundle(distDir) {
  const resolvedDistDir = path.resolve(distDir);
  const indexHtmlPath = path.join(resolvedDistDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(`Missing index.html in ${resolvedDistDir}`);
  }

  const indexHtml = readFileSync(indexHtmlPath, "utf8");
  const entryFiles = extractEntryScriptPaths(indexHtml);
  if (entryFiles.length === 0) {
    throw new Error(`No <script type="module"> entry found in ${indexHtmlPath}`);
  }

  let entryUncompressedBytes = 0;
  let entryBrotliBytes = 0;
  const entryContents = [];
  const entryChunkMetrics = [];

  for (const relFile of entryFiles) {
    const absPath = path.join(resolvedDistDir, relFile);
    if (!existsSync(absPath)) {
      throw new Error(`Entry script referenced by index.html does not exist: ${relFile}`);
    }
    const raw = readFileSync(absPath);
    const brotliBytes = measureBrotliBytes(absPath, raw);
    entryUncompressedBytes += raw.byteLength;
    entryBrotliBytes += brotliBytes;
    entryContents.push(raw.toString("utf8"));
    entryChunkMetrics.push({
      file: relFile,
      uncompressedBytes: raw.byteLength,
      brotliBytes,
    });
  }

  const allJsFiles = [];
  collectJsFiles(resolvedDistDir, resolvedDistDir, allJsFiles);
  const entryFileSet = new Set(entryFiles);
  const lazyChunks = allJsFiles
    .filter((file) => !entryFileSet.has(file))
    .map((file) => {
      const absPath = path.join(resolvedDistDir, file);
      const raw = readFileSync(absPath);
      return {
        file,
        uncompressedBytes: raw.byteLength,
        brotliBytes: measureBrotliBytes(absPath, raw),
      };
    })
    .sort((a, b) => b.uncompressedBytes - a.uncompressedBytes);

  const combinedEntrySource = entryContents.join("\n");
  const forbiddenMatches = FORBIDDEN_ENTRY_MARKERS.filter((marker) =>
    marker.pattern.test(combinedEntrySource),
  ).map((marker) => marker.label);

  const workerForbiddenMatches = [];
  for (const chunk of lazyChunks) {
    if (!/(?:^|\/)[^/]*\.worker-[^/]+\.m?js$/.test(chunk.file)) {
      continue;
    }
    const workerSource = readFileSync(path.join(resolvedDistDir, chunk.file), "utf8");
    for (const marker of FORBIDDEN_WORKER_MARKERS) {
      if (marker.pattern.test(workerSource)) {
        workerForbiddenMatches.push(`${chunk.file}: ${marker.label}`);
      }
    }
  }

  return {
    distDir: resolvedDistDir,
    entryFile: entryFiles[0],
    entryFiles,
    entryChunkMetrics,
    entryUncompressedBytes,
    entryBrotliBytes,
    lazyChunkCount: lazyChunks.length,
    topLazyChunks: lazyChunks.slice(0, 15),
    hasMermaidSandboxHtml: existsSync(path.join(resolvedDistDir, "mermaid-sandbox.html")),
    forbiddenMatches,
    workerForbiddenMatches,
  };
}

export function verifyDesktopBundleBudget(distDir) {
  const report = analyzeDesktopBundle(distDir);
  const violations = [];

  if (report.entryUncompressedBytes > DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES) {
    violations.push(
      `Desktop ESM entry uncompressed size ${report.entryUncompressedBytes} B exceeds budget ${DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES} B`,
    );
  }

  if (report.entryBrotliBytes > DESKTOP_ENTRY_MAX_BROTLI_BYTES) {
    violations.push(
      `Desktop ESM entry brotli size ${report.entryBrotliBytes} B exceeds budget ${DESKTOP_ENTRY_MAX_BROTLI_BYTES} B`,
    );
  }

  for (const label of report.forbiddenMatches) {
    violations.push(`Desktop ESM entry chunk leaked forbidden code: ${label}`);
  }

  for (const label of report.workerForbiddenMatches) {
    violations.push(`Desktop Web Worker chunk leaked forbidden code: ${label}`);
  }

  if (!report.hasMermaidSandboxHtml) {
    violations.push("Missing standalone static mermaid-sandbox.html in desktop dist output");
  }

  if (report.lazyChunkCount === 0) {
    violations.push("Expected lazy split JS chunks in desktop dist output, found 0");
  }

  return {
    ok: violations.length === 0,
    violations,
    report,
  };
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const targetDir =
    process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
  const result = verifyDesktopBundleBudget(targetDir);
  const { report } = result;

  console.log(
    `Desktop ESM entry (${report.entryFiles.join(", ")}): ${formatKb(report.entryUncompressedBytes)} uncompressed (${report.entryUncompressedBytes} B), ${formatKb(report.entryBrotliBytes)} brotli (${report.entryBrotliBytes} B)`,
  );
  console.log(
    `Lazy chunks: ${report.lazyChunkCount}, standalone mermaid-sandbox.html: ${report.hasMermaidSandboxHtml ? "present" : "MISSING"}`,
  );
  if (report.topLazyChunks.length > 0) {
    console.log("Top lazy chunks:");
    for (const chunk of report.topLazyChunks.slice(0, 10)) {
      console.log(
        `  - ${chunk.file}: ${formatKb(chunk.uncompressedBytes)} uncompressed / ${formatKb(chunk.brotliBytes)} brotli`,
      );
    }
  }

  if (!result.ok) {
    for (const violation of result.violations) {
      console.error(`BUDGET VIOLATION: ${violation}`);
    }
    process.exit(1);
  }
}
