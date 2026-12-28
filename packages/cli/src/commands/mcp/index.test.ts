import { describe, expect, it } from "vitest";
import {
  buildMcpCallArguments,
  createMcpCommand,
  extractMcpResultText,
  normalizeOptionalServerOption,
  parseCoercedArgValue,
  parseOptionalTimeoutMs,
  setNestedField,
} from "./index.js";

describe("paseo mcp CLI argument parsing and surface", () => {
  it("coerces JSON scalars/containers while preserving plain strings", () => {
    expect(parseCoercedArgValue("42")).toBe(42);
    expect(parseCoercedArgValue("true")).toBe(true);
    expect(parseCoercedArgValue("null")).toBeNull();
    expect(parseCoercedArgValue('["a","b"]')).toEqual(["a", "b"]);
    expect(parseCoercedArgValue('{"db":"~/.paseo/paseo.db"}')).toEqual({
      db: "~/.paseo/paseo.db",
    });
    expect(parseCoercedArgValue("~/.paseo/paseo.db")).toBe("~/.paseo/paseo.db");
    expect(parseCoercedArgValue("SELECT 1")).toBe("SELECT 1");
  });

  it("sets nested dotted keys and rejects prototype pollution segments", () => {
    const target: Record<string, unknown> = {};
    setNestedField(target, "sources.logs", "tmp/*.jsonl");
    setNestedField(target, "limit", 25);
    expect(target).toEqual({ sources: { logs: "tmp/*.jsonl" }, limit: 25 });

    expect(() => setNestedField({}, "__proto__.polluted", true)).toThrow(/Unsafe argument key/);
  });

  it("builds arguments from positional JSON, --arg, --arg-str, and --stdin-field", async () => {
    const args = await buildMcpCallArguments({
      argsJson: '{"format":"csv"}',
      arg: ["limit=10", "sources.db=~/.paseo/paseo.db"],
      argStr: ["title=12345"],
      stdinField: "sql",
      isStdinTty: false,
      readStdin: async () => "SELECT count(*) FROM db.timeline_rows",
    });

    expect(args).toEqual({
      format: "csv",
      limit: 10,
      sources: { db: "~/.paseo/paseo.db" },
      title: "12345",
      sql: "SELECT count(*) FROM db.timeline_rows",
    });
  });

  it("reads piped JSON object from stdin when no positional args or --stdin-field are given", async () => {
    const args = await buildMcpCallArguments({
      arg: ["limit=5"],
      isStdinTty: false,
      readStdin: async () =>
        '{"sources":{"p":"plugins/*/package.json"},"sql":"SELECT name FROM p"}',
    });

    expect(args).toEqual({
      sources: { p: "plugins/*/package.json" },
      sql: "SELECT name FROM p",
      limit: 5,
    });
  });

  it("reads JSON object from @file via --input", async () => {
    const args = await buildMcpCallArguments({
      input: "@query.json",
      isStdinTty: true,
      readStdin: async () => "",
      readJsonFile: async (p) => {
        expect(p).toBe("query.json");
        return '{"sql":"SELECT 1"}';
      },
    });
    expect(args).toEqual({ sql: "SELECT 1" });
  });

  it("rejects conflicting stdin or positional/--input options", async () => {
    await expect(
      buildMcpCallArguments({
        argsJson: "{}",
        input: "{}",
        isStdinTty: true,
        readStdin: async () => "",
      }),
    ).rejects.toThrow(/not both/);

    await expect(
      buildMcpCallArguments({
        input: "-",
        stdinField: "content",
        isStdinTty: false,
        readStdin: async () => "hello",
      }),
    ).rejects.toThrow(/both consume stdin/);
  });

  it("extracts joined text blocks or falls back to structuredContent", () => {
    expect(
      extractMcpResultText({
        content: [
          { type: "text", text: "a,b" },
          { type: "text", text: "1,2" },
        ],
      }),
    ).toBe("a,b\n1,2");

    expect(
      extractMcpResultText({
        content: [],
        structuredContent: { ok: true, count: 3 },
      }),
    ).toBe('{\n  "ok": true,\n  "count": 3\n}');
  });

  it("exposes servers, list (ls), inspect, and call subcommands with external server flags", () => {
    const cmd = createMcpCommand();
    const names = cmd.commands.map((c) => c.name());
    expect(names).toEqual(["servers", "list", "inspect", "call"]);
    const listCmd = cmd.commands.find((c) => c.name() === "list")!;
    expect(listCmd.aliases()).toContain("ls");
    const listHelp = listCmd.helpInformation();
    expect(listHelp).toContain("--server <name>");
    expect(listHelp).toContain("--all");
    const inspectHelp = cmd.commands.find((c) => c.name() === "inspect")!.helpInformation();
    expect(inspectHelp).toContain("--server <name>");
    const callHelp = cmd.commands.find((c) => c.name() === "call")!.helpInformation();
    expect(callHelp).toContain("--server <name>");
    expect(callHelp).toContain("--agent <id>");
    expect(callHelp).toContain("--no-agent");
    expect(callHelp).toContain("--stdin-field <key>");
    expect(callHelp).toContain("--json");
  });

  it("validates --server and optional --timeout flags fail-closed", () => {
    expect(normalizeOptionalServerOption(undefined)).toBeUndefined();
    expect(normalizeOptionalServerOption(" mcphub ")).toBe("mcphub");
    expect(() => normalizeOptionalServerOption("   ")).toThrow(/non-empty/);

    expect(parseOptionalTimeoutMs(undefined)).toBeUndefined();
    expect(parseOptionalTimeoutMs("30")).toBe(30_000);
    expect(() => parseOptionalTimeoutMs("0")).toThrow(/positive number/);
    expect(() => parseOptionalTimeoutMs("601")).toThrow(/<= 600/);
  });
});
