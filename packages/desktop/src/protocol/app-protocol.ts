import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const REVALIDATE_CACHE_CONTROL = "no-cache";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const HASHED_ASSET_FILENAME_PATTERN = /-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

export interface AppProtocolHandlerOptions {
  scheme: string;
  appDistDir: string;
}

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function isImmutableStaticAsset(relativePath: string): boolean {
  const normalized = relativePath.split(path.sep).join("/");
  if (normalized.startsWith("assets/") || normalized.startsWith("_expo/static/")) {
    return true;
  }
  return HASHED_ASSET_FILENAME_PATTERN.test(path.posix.basename(normalized));
}

function computeContentEtag(body: Uint8Array): string {
  const digest = createHash("sha256").update(body).digest("hex").slice(0, 32);
  return `"${digest}"`;
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2).trim() : tag;
}

function matchesIfNoneMatch(headerValue: string | null, etag: string): boolean {
  if (!headerValue) {
    return false;
  }
  const trimmed = headerValue.trim();
  if (trimmed === "*") {
    return true;
  }
  const target = stripWeakPrefix(etag);
  for (const part of trimmed.split(",")) {
    const candidate = stripWeakPrefix(part.trim());
    if (candidate === target) {
      return true;
    }
  }
  return false;
}

function isMissingFileError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") {
    return false;
  }
  return error.code === "ENOENT" || error.code === "EISDIR" || error.code === "ENOTDIR";
}

function toResponseBody(body: Buffer): ArrayBuffer {
  const copy = new Uint8Array(body.byteLength);
  copy.set(body);
  return copy.buffer;
}

export function createAppProtocolHandler(
  options: AppProtocolHandlerOptions,
): (request: Request) => Promise<Response> {
  const resolvedDistDir = path.resolve(options.appDistDir);

  return async function handleAppProtocolRequest(request: Request): Promise<Response> {
    const { pathname, search, hash } = new URL(request.url);
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Chromium can occasionally request the exported entrypoint directly.
    // Canonicalize it back to the route URL so Expo Router sees `/`, not `/index.html`.
    if (decodedPath.endsWith("/index.html")) {
      const normalizedPath = decodedPath.slice(0, -"/index.html".length) || "/";
      return Response.redirect(`${options.scheme}://app${normalizedPath}${search}${hash}`, 307);
    }

    const candidatePath = path.resolve(resolvedDistDir, `.${decodedPath}`);
    const relativePath = path.relative(resolvedDistDir, candidatePath);
    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
      return new Response("Not found", { status: 404 });
    }

    const isSpaFallback = !relativePath || !path.extname(relativePath);
    const targetRelativePath = isSpaFallback ? "index.html" : relativePath;
    const targetPath = isSpaFallback ? path.join(resolvedDistDir, "index.html") : candidatePath;

    let body: Buffer;
    try {
      body = await readFile(targetPath);
    } catch (error) {
      if (isMissingFileError(error)) {
        return new Response("Not found", { status: 404 });
      }
      throw error;
    }

    const etag = computeContentEtag(body);
    const cacheControl =
      !isSpaFallback && isImmutableStaticAsset(targetRelativePath)
        ? IMMUTABLE_ASSET_CACHE_CONTROL
        : REVALIDATE_CACHE_CONTROL;
    const headers = new Headers({
      "Cache-Control": cacheControl,
      "Content-Type": getContentType(targetPath),
      ETag: etag,
    });

    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }

    headers.set("Content-Length", String(body.byteLength));
    if (request.method.toUpperCase() === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    return new Response(toResponseBody(body), { status: 200, headers });
  };
}
