import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MERMAID_SANDBOX_PATH, resolveMermaidSandboxUrl } from "../sandbox-url";
import { mermaidRuntimeHtml } from "./html.gen";

const appRoot = path.resolve(import.meta.dirname, "../../../../../..");
const publicSandboxPath = path.join(appRoot, "public", "mermaid-sandbox.html");
const webIframeRuntimePath = path.resolve(import.meta.dirname, "../iframe-runtime.web.tsx");

describe("Mermaid runtime document", () => {
  it("ships a closed network policy", () => {
    expect(mermaidRuntimeHtml).toContain("default-src 'none'");
    expect(mermaidRuntimeHtml).toContain("connect-src 'none'");
    expect(mermaidRuntimeHtml).toContain("img-src data: blob:");
    expect(mermaidRuntimeHtml).toContain("font-src 'none'");
    expect(mermaidRuntimeHtml).toContain("frame-src 'none'");
  });

  it("emits an identical standalone static sandbox HTML asset in public/", () => {
    const staticHtml = readFileSync(publicSandboxPath, "utf8");
    expect(staticHtml).toBe(mermaidRuntimeHtml);
    expect(staticHtml).toContain("default-src 'none'");
    expect(staticHtml).toContain("connect-src 'none'");
  });

  it("resolves standalone sandbox URLs for paseo://app, http, and fallback origins", () => {
    expect(resolveMermaidSandboxUrl("paseo://app")).toBe("paseo://app/mermaid-sandbox.html");
    expect(resolveMermaidSandboxUrl("http://localhost:8081")).toBe(
      "http://localhost:8081/mermaid-sandbox.html",
    );
    expect(resolveMermaidSandboxUrl("null")).toBe(MERMAID_SANDBOX_PATH);
    expect(resolveMermaidSandboxUrl(null)).toBe(MERMAID_SANDBOX_PATH);
    expect(resolveMermaidSandboxUrl(undefined)).toBe(MERMAID_SANDBOX_PATH);
  });

  it("loads the web iframe runtime from the standalone URL without statically importing html.gen", () => {
    const source = readFileSync(webIframeRuntimePath, "utf8");
    expect(source).not.toContain("html.gen");
    expect(source).not.toContain("srcDoc");
    expect(source).toContain('sandbox="allow-scripts"');
    expect(source).toContain("resolveMermaidSandboxUrl");
  });
});
