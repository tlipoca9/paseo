import { assertPluginWireValue } from "@getpaseo/protocol/binary-frames/index";
import { describe, expect, it } from "vitest";
import { createServerBytecodeCache } from "./compiler-build.js";
import { PluginCompartment } from "./compartment.js";

function wrapBundle(body: string): string {
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${body}\nreturn module.exports;\n})`;
}

describe("PluginCompartment", () => {
  it("isolates globalThis, global, Object.prototype, and process.env between compartments", () => {
    const logsA: Array<{ stream: string; text: string }> = [];
    const logsB: Array<{ stream: string; text: string }> = [];
    const compA = new PluginCompartment({
      pluginId: "plugin-a",
      pluginDirectory: process.cwd(),
      onLog: (stream, chunk) => logsA.push({ stream, text: chunk.toString() }),
    });
    const compB = new PluginCompartment({
      pluginId: "plugin-b",
      pluginDirectory: process.cwd(),
      onLog: (stream, chunk) => logsB.push({ stream, text: chunk.toString() }),
    });

    try {
      const setupA = compA.evaluate(
        wrapBundle(`
          globalThis.sharedMarker = "from-A";
          global.anotherMarker = 123;
          process.env.PASEO_TEST_COMPARTMENT_VAR = "secret-A";
          exports.default = () => {
            return {
              marker: globalThis.sharedMarker,
              env: process.env.PASEO_TEST_COMPARTMENT_VAR,
            };
          };
        `),
      );
      const setupB = compB.evaluate(
        wrapBundle(`
          exports.default = () => {
            return {
              marker: globalThis.sharedMarker,
              another: global.anotherMarker,
              env: process.env.PASEO_TEST_COMPARTMENT_VAR,
            };
          };
        `),
      );

      expect(setupA(undefined as never)).toEqual({
        marker: "from-A",
        env: "secret-A",
      });
      expect(setupB(undefined as never)).toEqual({
        marker: undefined,
        another: undefined,
        env: undefined,
      });
      expect(process.env.PASEO_TEST_COMPARTMENT_VAR).toBeUndefined();
    } finally {
      compA.dispose();
      compB.dispose();
    }
  });

  it("routes console and process stdout/stderr writes exclusively to the owning compartment", () => {
    const logsA: Array<{ stream: string; text: string }> = [];
    const logsB: Array<{ stream: string; text: string }> = [];
    const compA = new PluginCompartment({
      pluginId: "plugin-a",
      pluginDirectory: process.cwd(),
      onLog: (stream, chunk) => logsA.push({ stream, text: chunk.toString() }),
    });
    const compB = new PluginCompartment({
      pluginId: "plugin-b",
      pluginDirectory: process.cwd(),
      onLog: (stream, chunk) => logsB.push({ stream, text: chunk.toString() }),
    });

    try {
      const setupA = compA.evaluate(
        wrapBundle(`
          const proc = require("node:process");
          exports.default = () => {
            console.log("hello A");
            proc.stdout.write("raw-out-A\\n");
            console.error("err A");
            process.stderr.write("raw-err-A\\n");
          };
        `),
      );
      const setupB = compB.evaluate(
        wrapBundle(`
          exports.default = () => {
            console.log("hello B");
          };
        `),
      );

      setupA(undefined as never);
      setupB(undefined as never);

      const stdoutA = logsA
        .filter((entry) => entry.stream === "stdout")
        .map((entry) => entry.text)
        .join("");
      const stderrA = logsA
        .filter((entry) => entry.stream === "stderr")
        .map((entry) => entry.text)
        .join("");
      const stdoutB = logsB
        .filter((entry) => entry.stream === "stdout")
        .map((entry) => entry.text)
        .join("");

      expect(stdoutA).toContain("hello A\n");
      expect(stdoutA).toContain("raw-out-A\n");
      expect(stderrA).toContain("err A\n");
      expect(stderrA).toContain("raw-err-A\n");
      expect(stdoutA).not.toContain("hello B");
      expect(stdoutB).toContain("hello B\n");
      expect(stdoutB).not.toContain("hello A");
    } finally {
      compA.dispose();
      compB.dispose();
    }
  });

  it("tracks and clears leaked timers on compartment disposal", async () => {
    let ticks = 0;
    const comp = new PluginCompartment({
      pluginId: "leaky-timers",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });

    const setup = comp.evaluate(
      wrapBundle(`
        exports.default = (recordTick) => {
          setInterval(() => recordTick(), 15);
          setTimeout(() => recordTick(), 25);
        };
      `),
    );

    setup((() => {
      ticks += 1;
    }) as never);
    expect(comp.activeTimerCount()).toBe(2);

    comp.dispose();
    expect(comp.activeTimerCount()).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ticks).toBe(0);
  });

  it("isolates process.exit and process.send to the compartment", () => {
    const exits: number[] = [];
    const sent: unknown[] = [];
    const comp = new PluginCompartment({
      pluginId: "exiter",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
      onExit: (code) => exits.push(code),
      onRawSend: (message) => sent.push(message),
    });

    try {
      const setup = comp.evaluate(
        wrapBundle(`
          exports.default = () => {
            process.send({ type: "not-a-plugin-message" });
            process.exit(17);
            return "unreachable";
          };
        `),
      );

      let reachedReturn = false;
      try {
        const value = setup(undefined as never);
        if (value === "unreachable") reachedReturn = true;
      } catch {
        // Compartment exit aborts synchronous execution via internal sentinel.
      }

      expect(reachedReturn).toBe(false);
      expect(sent).toEqual([{ type: "not-a-plugin-message" }]);
      expect(exits).toEqual([17]);
    } finally {
      comp.dispose();
    }
  });

  it("preserves host Uint8Array and Buffer compatibility for zero-copy binary frames and zod", () => {
    const comp = new PluginCompartment({
      pluginId: "binary",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });

    try {
      const setup = comp.evaluate(
        wrapBundle(`
          const { z } = require("zod");
          const schema = z.instanceof(Uint8Array);
          exports.default = () => {
            const bytes = new Uint8Array([1, 2, 3, 4]);
            const buf = Buffer.from([5, 6]);
            return {
              bytes: schema.parse(bytes),
              buf: schema.parse(buf),
              bufIsUint8: buf instanceof Uint8Array,
            };
          };
        `),
      );

      const output = setup(undefined as never) as unknown as {
        bytes: Uint8Array;
        buf: Buffer;
        bufIsUint8: boolean;
      };
      expect(output.bytes instanceof Uint8Array).toBe(true);
      expect(output.buf instanceof Uint8Array).toBe(true);
      expect(output.bufIsUint8).toBe(true);
      expect(() => assertPluginWireValue(output.bytes, "event")).not.toThrow();
    } finally {
      comp.dispose();
    }
  });

  it("accepts matching V8 bytecode cache and gracefully ignores mismatched bytecode", () => {
    const bundle = wrapBundle(`
      exports.default = () => "evaluated-ok";
    `);
    const uncachedBundle = wrapBundle(`
      exports.default = () => "evaluated-fallback-ok";
    `);
    const validBytecode = createServerBytecodeCache(bundle);
    expect(validBytecode).not.toBeNull();

    const compValid = new PluginCompartment({
      pluginId: "bytecode-valid",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });
    const compInvalid = new PluginCompartment({
      pluginId: "bytecode-invalid",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });

    try {
      const setupValid = compValid.evaluate(bundle, validBytecode);
      expect(setupValid(undefined as never)).toBe("evaluated-ok");
      expect(compValid.lastBytecodeRejected).toBe(false);

      const corruptedBytecode = new Uint8Array(32).fill(0x5a);
      const setupInvalid = compInvalid.evaluate(uncachedBundle, corruptedBytecode);
      expect(setupInvalid(undefined as never)).toBe("evaluated-fallback-ok");
      expect(compInvalid.lastBytecodeRejected).toBe(true);
    } finally {
      compValid.dispose();
      compInvalid.dispose();
    }
  });

  it("blocks client-only SDK modules and exposes host server SDK modules", () => {
    const comp = new PluginCompartment({
      pluginId: "sdk-boundary",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });

    try {
      expect(() =>
        comp.evaluate(
          wrapBundle(`
            require("@getpaseo/plugin/client");
            exports.default = () => () => undefined;
          `),
        ),
      ).toThrow("available only in plugin client code");

      const setup = comp.evaluate(
        wrapBundle(`
          const { execCommand } = require("@getpaseo/plugin/server");
          exports.default = () => typeof execCommand;
        `),
      );
      expect(setup(undefined as never)).toBe("function");
    } finally {
      comp.dispose();
    }
  });

  it("supports async Zod transforms and cross-realm Date/Map/Set/RegExp while isolating compartment prototypes", async () => {
    const compA = new PluginCompartment({
      pluginId: "realm-a",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });
    const compB = new PluginCompartment({
      pluginId: "realm-b",
      pluginDirectory: process.cwd(),
      onLog: () => undefined,
    });

    try {
      const setupA = compA.evaluate(
        wrapBundle(`
          const { z } = require("zod");
          Date.prototype.__compAMarker = "leaked";
          const schema = z.object({
            when: z.string().transform(async (text) => new Date(text)),
          });
          exports.default = async () => {
            const parsed = await schema.parseAsync({ when: "2026-01-01T00:00:00.000Z" });
            return {
              year: parsed.when.getUTCFullYear(),
              dateOk: z.date().parse(new Date(0)).getUTCFullYear() === 1970,
              mapOk: z.map(z.string(), z.number()).parse(new Map([["a", 1]])).get("a") === 1,
              setOk: z.set(z.string()).parse(new Set(["x"])).has("x"),
              regexOk: z.instanceof(RegExp).parse(/abc/).test("abc"),
            };
          };
        `),
      );
      const setupB = compB.evaluate(
        wrapBundle(`
          exports.default = () => Date.prototype.__compAMarker;
        `),
      );

      const resultA = await (setupA(undefined as never) as unknown as Promise<
        Record<string, unknown>
      >);
      expect(resultA).toEqual({
        year: 2026,
        dateOk: true,
        mapOk: true,
        setOk: true,
        regexOk: true,
      });
      expect(setupB(undefined as never)).toBeUndefined();
      expect(Reflect.get(Date.prototype, "__compAMarker")).toBeUndefined();
    } finally {
      compA.dispose();
      compB.dispose();
    }
  });
});
