import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let bundle: string;

// Exercise the bundled entry in fresh processes so the test runner's module cache
// cannot hide eager evaluation. The probe only records resource module execution.
beforeAll(async () => {
  const result = await build({
    entryPoints: [path.join(import.meta.dirname, "i18next.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["i18next", "react-i18next"],
    write: false,
    plugins: [
      {
        name: "observe-translation-evaluation",
        setup(builder) {
          builder.onLoad(
            { filter: /[/\\]i18n[/\\]resources[/\\][a-z]{2}(?:-[A-Z]{2})?\.ts$/ },
            async ({ path: file }) => ({
              contents: `globalThis.evaluatedLocales.push(${JSON.stringify(path.basename(file, ".ts"))});\n${await readFile(file, "utf8")}`,
              loader: "ts",
            }),
          );
        },
      },
    ],
  });
  bundle = result.outputFiles[0].text;
});

function runStartupProbe(actions = "") {
  return JSON.parse(
    execFileSync(process.execPath, ["-"], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      encoding: "utf8",
      input: `globalThis.evaluatedLocales = [];
         (function () { ${bundle} })();
         const { i18n } = module.exports;
         ${actions}
         console.log(JSON.stringify({
           evaluated: globalThis.evaluatedLocales,
           registered: Object.keys(i18n.store.data),
           language: i18n.language,
           cancel: i18n.t("common.actions.cancel"),
           fallback: i18n.t("startupProbeOnlyInEnglish"),
         }));`,
    }),
  );
}

describe("bundled translation startup", () => {
  it("evaluates and registers only English before a language is selected", () => {
    expect(runStartupProbe()).toMatchObject({
      evaluated: ["en"],
      registered: ["en"],
      language: "en",
      cancel: "Cancel",
    });
  });

  it.each([
    ["ar", "يلغي"],
    ["es", "Cancelar"],
    ["fr", "Annuler"],
    ["ja", "キャンセル"],
    ["ko", "취소"],
    ["pt-BR", "Cancelar"],
    ["ru", "Отмена"],
    ["zh-CN", "取消"],
  ])("loads %s synchronously on selection and reuses it", (locale, cancel) => {
    const result = runStartupProbe(`
      i18n.addResource("en", "translation", "startupProbeOnlyInEnglish", "English fallback");
      i18n.changeLanguage(${JSON.stringify(locale)});
      if (i18n.language !== ${JSON.stringify(locale)}) throw new Error("Language selection became asynchronous");
      i18n.changeLanguage("en");
      i18n.changeLanguage(${JSON.stringify(locale)});
    `);
    expect(result).toEqual({
      evaluated: ["en", locale],
      registered: ["en", locale],
      language: locale,
      cancel,
      fallback: "English fallback",
    });
  });
});

describe("web dynamic chunk translation startup", () => {
  let outDir: string;
  let entryCode: string;
  let emittedFiles: string[];

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "paseo-i18n-esm-split-"));
    writeFileSync(path.join(outDir, "package.json"), '{"type":"module"}\n', "utf8");
    symlinkSync(
      path.resolve(import.meta.dirname, "../../../../node_modules"),
      path.join(outDir, "node_modules"),
      "dir",
    );
    await build({
      entryPoints: [path.join(import.meta.dirname, "i18next.ts")],
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "neutral",
      charset: "utf8",
      outdir: outDir,
      entryNames: "[name]",
      chunkNames: "chunk-[name]-[hash]",
      resolveExtensions: [".web.ts", ".web.tsx", ".web.js", ".ts", ".tsx", ".js"],
      external: ["i18next", "react-i18next"],
      plugins: [
        {
          name: "observe-web-translation-evaluation",
          setup(builder) {
            builder.onLoad(
              { filter: /[/\\]i18n[/\\]resources[/\\][a-z]{2}(?:-[A-Z]{2})?\.ts$/ },
              async ({ path: file }) => ({
                contents: `globalThis.evaluatedLocales = globalThis.evaluatedLocales ?? [];\nglobalThis.evaluatedLocales.push(${JSON.stringify(path.basename(file, ".ts"))});\n${await readFile(file, "utf8")}`,
                loader: "ts",
              }),
            );
          },
        },
      ],
    });
    emittedFiles = readdirSync(outDir).sort();
    entryCode = readFileSync(path.join(outDir, "i18next.js"), "utf8");
  });

  afterAll(() => {
    if (outDir) {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("splits all non-English locales out of the entry ESM chunk", () => {
    for (const nonEnglishMarker of ["يلغي", "Annuler", "キャンセル", "취소", "Отмена", "取消"]) {
      expect(entryCode).not.toContain(nonEnglishMarker);
    }

    const localeChunks = emittedFiles.filter(
      (file) => file !== "i18next.js" && file.endsWith(".js"),
    );
    expect(localeChunks.length).toBeGreaterThanOrEqual(8);
  });

  it.each([
    ["ar", "يلغي"],
    ["es", "Cancelar"],
    ["fr", "Annuler"],
    ["ja", "キャンセル"],
    ["ko", "취소"],
    ["pt-BR", "Cancelar"],
    ["ru", "Отмена"],
    ["zh-CN", "取消"],
  ])("dynamically loads only %s when selected in web ESM mode", (locale, cancel) => {
    const entryUrl = pathToFileURL(path.join(outDir, "i18next.js")).href;
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `globalThis.evaluatedLocales = [];
           const { i18n } = await import(${JSON.stringify(entryUrl)});
           i18n.addResource("en", "translation", "startupProbeOnlyInEnglish", "English fallback");
           await i18n.changeLanguage(${JSON.stringify(locale)});
           await i18n.changeLanguage("en");
           await i18n.changeLanguage(${JSON.stringify(locale)});
           console.log(JSON.stringify({
             evaluated: globalThis.evaluatedLocales,
             registered: Object.keys(i18n.store.data),
             language: i18n.language,
             cancel: i18n.t("common.actions.cancel"),
             fallback: i18n.t("startupProbeOnlyInEnglish"),
           }));`,
        ],
        {
          cwd: path.resolve(import.meta.dirname, "../.."),
          encoding: "utf8",
        },
      ),
    );

    expect(result).toEqual({
      evaluated: ["en", locale],
      registered: ["en", locale],
      language: locale,
      cancel,
      fallback: "English fallback",
    });
  });
});
