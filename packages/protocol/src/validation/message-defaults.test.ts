import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROTOCOL_BUILD_HASH } from "./message-defaults.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const generatedDefaultsPath = resolve(currentDir, "../generated/validation/message-defaults.ts");
const runtimeDefaultsPath = resolve(currentDir, "./message-defaults.ts");

describe("PROTOCOL_BUILD_HASH", () => {
  it("exports a deterministic 64-character lowercase SHA-256 hex digest with zero Zod imports", () => {
    expect(PROTOCOL_BUILD_HASH).toMatch(/^[0-9a-f]{64}$/);

    const generatedSource = readFileSync(generatedDefaultsPath, "utf8");
    const runtimeSource = readFileSync(runtimeDefaultsPath, "utf8");
    expect(generatedSource).not.toMatch(/\bfrom\s+["']zod["']/);
    expect(runtimeSource).not.toMatch(/\bfrom\s+["']zod["']/);
  });
});
