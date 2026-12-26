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

const ISOLATED_BINARY_FRAMING_MODULES = [
  {
    module: "binary-stream",
    pathPattern: /(?:^|\/)binary-stream(?:-[^/]+)?\.[cm]?[jt]s$|binary-frames\/binary-stream\b/,
    codePattern:
      /\bBinaryStreamCodecError\b|Binary stream frame (?:requires|payload)|Unsupported binary frame version|Unknown binary stream opcode|\b(?:decodeBinaryStreamFrame|encodeBinaryStreamFrame|encodeBinaryStreamMessage)\b/,
  },
  {
    module: "msgpack",
    pathPattern: /(?:^|\/)msgpack(?:-[^/]+)?\.[cm]?[jt]s$|binary-frames\/msgpack\b/,
    codePattern:
      /\bMsgpackCodecError\b|Unexpected end of MessagePack buffer|MessagePack (?:payload|map keys|decode depth)|Unsupported MessagePack|\b(?:decodeMsgpack|encodeMsgpack)\b/,
  },
];

const FORBIDDEN_WORKER_MARKERS = [
  {
    label: "DOM document access in Web Worker bundle",
    pattern: /\bdocument\.createElement\b/,
  },
];

function normalizePosixPath(relPath) {
  return relPath.split(path.sep).join("/").replace(/^\/+/, "");
}

function collectJsFiles(dir, rootDir, out) {
  if (!existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, rootDir, out);
    } else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) {
      out.push(normalizePosixPath(path.relative(rootDir, fullPath)));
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
    scripts.push(normalizePosixPath(match[1]));
    match = moduleScriptPattern.exec(indexHtml);
  }

  const preloadPattern =
    /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  let preloadMatch = preloadPattern.exec(indexHtml);
  while (preloadMatch !== null) {
    const relPath = normalizePosixPath(preloadMatch[1]);
    if (/\.(?:m?js)$/.test(relPath) && !scripts.includes(relPath)) {
      scripts.push(relPath);
    }
    preloadMatch = preloadPattern.exec(indexHtml);
  }

  return scripts;
}

/**
 * Extracts static ESM import/re-export specifiers from a Rollup/Vite chunk,
 * ignoring dynamic `import(...)` calls and Vite lazy preload maps.
 */
export function extractStaticModuleImports(source) {
  const specifiers = new Set();
  const patterns = [
    /(?:^|[;\n])\s*import\s*["']([^"']+)["']/g,
    /(?:^|[;\n])\s*import(?!\s*\()(?:\s+|\s*(?=[{*]))[^;'"]+?\bfrom\s*["']([^"']+)["']/g,
    /(?:^|[;\n])\s*export\s*(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    let match = pattern.exec(source);
    while (match !== null) {
      specifiers.add(match[1]);
      match = pattern.exec(source);
    }
  }
  return [...specifiers];
}

function resolveLocalChunkImport(importerRelPath, specifier) {
  if (specifier.startsWith("/")) {
    return normalizePosixPath(specifier);
  }
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return null;
  }
  return normalizePosixPath(path.posix.join(path.posix.dirname(importerRelPath), specifier));
}

function readViteManifestMetadata(resolvedDistDir) {
  const manifestPath = path.join(resolvedDistDir, ".vite", "manifest.json");
  if (!existsSync(manifestPath)) {
    return new Map();
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return new Map();
    }
    const byFile = new Map();
    for (const [key, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== "object" || typeof entry.file !== "string") {
        continue;
      }
      const file = normalizePosixPath(entry.file);
      const staticImportFiles = Array.isArray(entry.imports)
        ? entry.imports
            .map((importKey) => {
              const target = parsed[importKey];
              return target && typeof target.file === "string"
                ? normalizePosixPath(target.file)
                : null;
            })
            .filter((value) => value !== null)
        : [];
      byFile.set(file, {
        key,
        src: typeof entry.src === "string" ? entry.src : key,
        staticImportFiles,
      });
    }
    return byFile;
  } catch {
    return new Map();
  }
}

function detectBinaryFramingModules(file, source, manifestEntry) {
  const hits = [];
  for (const check of ISOLATED_BINARY_FRAMING_MODULES) {
    if (check.pathPattern.test(file)) {
      hits.push({ file, module: check.module, reason: "chunk filename" });
      continue;
    }
    if (manifestEntry && check.pathPattern.test(manifestEntry.src)) {
      hits.push({ file, module: check.module, reason: `Vite manifest src (${manifestEntry.src})` });
      continue;
    }
    if (check.codePattern.test(source)) {
      hits.push({ file, module: check.module, reason: "emitted bundle module code" });
    }
  }
  return hits;
}

function collectEagerEntryGraph(resolvedDistDir, directEntryFiles, allJsFileSet, manifestByFile) {
  const eagerEntryFiles = [];
  const eagerEntrySet = new Set();
  const entryStaticImports = [];
  const entryContents = [];
  const entryChunkMetrics = [];
  const binaryFramingLeaks = [];
  let entryUncompressedBytes = 0;
  let entryBrotliBytes = 0;

  const enqueueIfLocal = (queue, candidate) => {
    if (candidate && allJsFileSet.has(candidate) && !eagerEntrySet.has(candidate)) {
      queue.push(candidate);
    }
  };

  const queue = [...directEntryFiles];
  while (queue.length > 0) {
    const relFile = queue.shift();
    if (!relFile || eagerEntrySet.has(relFile)) {
      continue;
    }
    const absPath = path.join(resolvedDistDir, relFile);
    if (!existsSync(absPath)) {
      throw new Error(`Entry script referenced by index.html does not exist: ${relFile}`);
    }

    eagerEntrySet.add(relFile);
    eagerEntryFiles.push(relFile);
    if (!directEntryFiles.includes(relFile)) {
      entryStaticImports.push(relFile);
    }

    const raw = readFileSync(absPath);
    const source = raw.toString("utf8");
    const brotliBytes = measureBrotliBytes(absPath, raw);
    entryUncompressedBytes += raw.byteLength;
    entryBrotliBytes += brotliBytes;
    entryContents.push(source);
    entryChunkMetrics.push({ file: relFile, uncompressedBytes: raw.byteLength, brotliBytes });

    const manifestEntry = manifestByFile.get(relFile);
    binaryFramingLeaks.push(...detectBinaryFramingModules(relFile, source, manifestEntry));

    for (const specifier of extractStaticModuleImports(source)) {
      enqueueIfLocal(queue, resolveLocalChunkImport(relFile, specifier));
    }
    for (const importedFile of manifestEntry?.staticImportFiles ?? []) {
      enqueueIfLocal(queue, importedFile);
    }
  }

  return {
    eagerEntryFiles,
    eagerEntrySet,
    entryStaticImports,
    entryContents,
    entryChunkMetrics,
    entryUncompressedBytes,
    entryBrotliBytes,
    binaryFramingLeaks,
  };
}

export function analyzeDesktopBundle(distDir) {
  const resolvedDistDir = path.resolve(distDir);
  const indexHtmlPath = path.join(resolvedDistDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(`Missing index.html in ${resolvedDistDir}`);
  }

  const indexHtml = readFileSync(indexHtmlPath, "utf8");
  const directEntryFiles = extractEntryScriptPaths(indexHtml);
  if (directEntryFiles.length === 0) {
    throw new Error(`No <script type="module"> entry found in ${indexHtmlPath}`);
  }

  const allJsFiles = [];
  collectJsFiles(resolvedDistDir, resolvedDistDir, allJsFiles);
  const manifestByFile = readViteManifestMetadata(resolvedDistDir);
  const eager = collectEagerEntryGraph(
    resolvedDistDir,
    directEntryFiles,
    new Set(allJsFiles),
    manifestByFile,
  );

  const isolatedBinaryFramingChunks = [];
  const lazyChunks = allJsFiles
    .filter((file) => !eager.eagerEntrySet.has(file))
    .map((file) => {
      const absPath = path.join(resolvedDistDir, file);
      const raw = readFileSync(absPath);
      const source = raw.toString("utf8");
      const framingHits = detectBinaryFramingModules(file, source, manifestByFile.get(file));
      if (framingHits.length > 0) {
        isolatedBinaryFramingChunks.push({
          file,
          modules: framingHits.map((hit) => hit.module),
        });
      }
      return {
        file,
        uncompressedBytes: raw.byteLength,
        brotliBytes: measureBrotliBytes(absPath, raw),
      };
    })
    .sort((a, b) => b.uncompressedBytes - a.uncompressedBytes);

  const combinedEntrySource = eager.entryContents.join("\n");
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
    entryFile: eager.eagerEntryFiles[0],
    entryFiles: eager.eagerEntryFiles,
    entryStaticImports: eager.entryStaticImports,
    entryChunkMetrics: eager.entryChunkMetrics,
    entryUncompressedBytes: eager.entryUncompressedBytes,
    entryBrotliBytes: eager.entryBrotliBytes,
    lazyChunkCount: lazyChunks.length,
    topLazyChunks: lazyChunks.slice(0, 15),
    hasMermaidSandboxHtml: existsSync(path.join(resolvedDistDir, "mermaid-sandbox.html")),
    forbiddenMatches,
    workerForbiddenMatches,
    binaryFramingIsolation: {
      leakedInEntry: eager.binaryFramingLeaks,
      isolatedChunks: isolatedBinaryFramingChunks.sort((a, b) => a.file.localeCompare(b.file)),
    },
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

  for (const leak of report.binaryFramingIsolation.leakedInEntry) {
    violations.push(
      `Desktop eager entry chunk "${leak.file}" leaked isolated binary framing module "${leak.module}" via ${leak.reason}`,
    );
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
  const { leakedInEntry, isolatedChunks } = report.binaryFramingIsolation;
  const isolatedSummary =
    isolatedChunks.length > 0
      ? isolatedChunks.map((chunk) => `${chunk.file} [${chunk.modules.join(", ")}]`).join(", ")
      : "none";
  console.log(
    `Binary framing isolation (binary-stream, msgpack): ${leakedInEntry.length === 0 ? "PASS" : "FAIL"} (eager static imports: ${report.entryStaticImports.length}; isolated chunks: ${isolatedSummary})`,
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
