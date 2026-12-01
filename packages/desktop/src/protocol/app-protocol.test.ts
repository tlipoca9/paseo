import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IMMUTABLE_ASSET_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
  createAppProtocolHandler,
} from "./app-protocol.js";

const tempDirs: string[] = [];

function createFixtureDist(): string {
  const root = mkdtempSync(join(tmpdir(), "paseo-app-protocol-test-"));
  tempDirs.push(root);

  const distDir = join(root, "dist");
  mkdirSync(join(distDir, "assets"), { recursive: true });
  mkdirSync(join(distDir, "_expo", "static", "js", "web"), { recursive: true });

  writeFileSync(join(root, "secret.txt"), "outside-dist", "utf8");
  writeFileSync(
    join(distDir, "index.html"),
    '<!doctype html><html><body><script type="module" src="/assets/index-Ab12Cd34.js"></script></body></html>',
    "utf8",
  );
  writeFileSync(join(distDir, "mermaid-sandbox.html"), "<!doctype html><html></html>", "utf8");
  writeFileSync(join(distDir, "manifest.json"), '{"name":"Paseo"}', "utf8");
  writeFileSync(join(distDir, "assets", "index-Ab12Cd34.js"), "export const boot = 1;\n", "utf8");
  writeFileSync(join(distDir, "assets", "styles-9876abcd.css"), "body{margin:0}\n", "utf8");
  writeFileSync(
    join(distDir, "assets", "md4c-12345678.wasm"),
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  );
  writeFileSync(
    join(distDir, "_expo", "static", "js", "web", "legacy-abcdef12.js"),
    "console.log('legacy');\n",
    "utf8",
  );

  return distDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createAppProtocolHandler", () => {
  it("redirects /index.html requests to the canonical route preserving search and hash", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const rootRedirect = await handle(new Request("paseo://app/index.html?tab=1#top"));
    expect(rootRedirect.status).toBe(307);
    expect(rootRedirect.headers.get("location")).toBe("paseo://app/?tab=1#top");

    const nestedRedirect = await handle(new Request("paseo://app/settings/index.html?x=2"));
    expect(nestedRedirect.status).toBe(307);
    expect(nestedRedirect.headers.get("location")).toBe("paseo://app/settings?x=2");
  });

  it("blocks path traversal outside appDistDir with 404", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const encodedTraversal = await handle(new Request("paseo://app/%2e%2e/secret.txt"));
    expect(encodedTraversal.status).toBe(404);
  });

  it("serves index.html for root and SPA routes with revalidation cache headers and ETag", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const rootResponse = await handle(new Request("paseo://app/"));
    expect(rootResponse.status).toBe(200);
    expect(rootResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(rootResponse.headers.get("cache-control")).toBe(REVALIDATE_CACHE_CONTROL);
    const rootEtag = rootResponse.headers.get("etag");
    expect(rootEtag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(await rootResponse.text()).toContain("/assets/index-Ab12Cd34.js");

    const spaResponse = await handle(new Request("paseo://app/h/local/workspace/ws-1"));
    expect(spaResponse.status).toBe(200);
    expect(spaResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(spaResponse.headers.get("cache-control")).toBe(REVALIDATE_CACHE_CONTROL);
    expect(spaResponse.headers.get("etag")).toBe(rootEtag);
  });

  it("serves hashed ESM, CSS, WASM, and legacy _expo static assets as immutable with deterministic ETags", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const cases = [
      {
        url: "paseo://app/assets/index-Ab12Cd34.js",
        contentType: "text/javascript; charset=utf-8",
      },
      {
        url: "paseo://app/assets/styles-9876abcd.css",
        contentType: "text/css; charset=utf-8",
      },
      {
        url: "paseo://app/assets/md4c-12345678.wasm",
        contentType: "application/wasm",
      },
      {
        url: "paseo://app/_expo/static/js/web/legacy-abcdef12.js",
        contentType: "text/javascript; charset=utf-8",
      },
    ];

    for (const testCase of cases) {
      const first = await handle(new Request(testCase.url));
      const second = await handle(new Request(testCase.url));
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe(testCase.contentType);
      expect(first.headers.get("cache-control")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
      expect(first.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);
      expect(second.headers.get("etag")).toBe(first.headers.get("etag"));
    }
  });

  it("serves unhashed static files like mermaid-sandbox.html with revalidation headers and ETag", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const mermaidResponse = await handle(new Request("paseo://app/mermaid-sandbox.html"));
    expect(mermaidResponse.status).toBe(200);
    expect(mermaidResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(mermaidResponse.headers.get("cache-control")).toBe(REVALIDATE_CACHE_CONTROL);
    expect(mermaidResponse.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);

    const manifestResponse = await handle(new Request("paseo://app/manifest.json"));
    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(manifestResponse.headers.get("cache-control")).toBe(REVALIDATE_CACHE_CONTROL);
  });

  it("returns 304 Not Modified when If-None-Match matches and updates ETag when file changes", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const initial = await handle(new Request("paseo://app/assets/index-Ab12Cd34.js"));
    const etag = initial.headers.get("etag")!;

    const notModified = await handle(
      new Request("paseo://app/assets/index-Ab12Cd34.js", {
        headers: { "if-none-match": etag },
      }),
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(notModified.headers.get("cache-control")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
    expect(await notModified.text()).toBe("");

    const weakMatch = await handle(
      new Request("paseo://app/assets/index-Ab12Cd34.js", {
        headers: { "if-none-match": `"other", W/${etag}` },
      }),
    );
    expect(weakMatch.status).toBe(304);

    writeFileSync(join(distDir, "assets", "index-Ab12Cd34.js"), "export const boot = 2;\n", "utf8");
    const updated = await handle(
      new Request("paseo://app/assets/index-Ab12Cd34.js", {
        headers: { "if-none-match": etag },
      }),
    );
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).not.toBe(etag);
    expect(await updated.text()).toBe("export const boot = 2;\n");
  });

  it("supports HEAD requests and returns 404 for missing static assets", async () => {
    const distDir = createFixtureDist();
    const handle = createAppProtocolHandler({ scheme: "paseo", appDistDir: distDir });

    const headResponse = await handle(
      new Request("paseo://app/assets/index-Ab12Cd34.js", { method: "HEAD" }),
    );
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(headResponse.headers.get("cache-control")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
    expect(await headResponse.text()).toBe("");

    const missing = await handle(new Request("paseo://app/assets/missing-deadbeef.js"));
    expect(missing.status).toBe(404);
  });
});
