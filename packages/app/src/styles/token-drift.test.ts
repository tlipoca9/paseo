// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyAppearance } from "@/appearance/apply";
import { applyRootFonts } from "@/appearance/apply-root-font.web";
import { watchAppearance } from "@/appearance/apply-theme-vars.web";
import { toPluginTheme } from "@/plugins/theme";
import { REGISTERED_THEMES, type Theme } from "./theme";

const registry = { ...REGISTERED_THEMES };
let active: keyof typeof registry = "light";
vi.mock("react-native-unistyles", () => ({
  UnistylesRuntime: {
    get themeName() {
      return active;
    },
    getTheme: () => registry[active],
    updateTheme(key: keyof typeof registry, update: (theme: Theme) => Theme) {
      Object.assign(registry, { [key]: update(registry[key]) });
    },
  },
}));

function cssColorName(key: string) {
  return key
    .replace(/^foreground/, "fg")
    .replace(/Foreground$/, "Fg")
    .replace(/^destructive/, "danger")
    .replace(/^statusDot/, "dot")
    .replace(/^topEdgeHighlight$/, "topEdge")
    .replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`);
}

describe("web theme contract", () => {
  it("publishes every SDK token and host shadow in the same appearance update", () => {
    const root = document.documentElement;
    for (const name of ["light", "darkLumenTwilight", "pluginLight", "pluginDark"] as const) {
      active = name;
      applyAppearance({
        uiFontFamily: "Inter",
        monoFontFamily: "Maple Mono NF CN",
        uiBaseFontSize: 16,
        contentFontSize: 18,
        codeFontSize: 13,
        contentMaxWidth: undefined,
        syntaxTheme: "one",
      });
      const theme = registry[name];
      const plugin = toPluginTheme(theme);
      expect(Object.keys(plugin).sort()).toEqual([
        "appearance",
        "colors",
        "fontFamily",
        "fontSize",
        "radius",
        "spacing",
      ]);
      expect(root.dataset.paseoAppearance).toBe(plugin.appearance);
      expect(root.style.colorScheme).toBe(plugin.appearance);
      expect(plugin.fontSize.ui).toBe(16);
      const expected = new Map<string, string>();
      function token(suffix: string, value: string) {
        const variable = `--paseo-${suffix}`;
        expect(expected.has(variable), variable).toBe(false);
        expected.set(variable, value);
      }
      for (const [key, value] of Object.entries(plugin.colors)) token(cssColorName(key), value);
      for (const group of ["spacing", "radius", "fontSize"] as const) {
        for (const [key, value] of Object.entries(plugin[group])) {
          token(`${group === "fontSize" ? "font-size" : group}-${key}`, `${value}px`);
        }
      }
      for (const [key, value] of Object.entries(plugin.fontFamily)) token(`${key}-font`, value);
      token("optical-y", "0.045em");
      for (const [key, { shadowOffset, shadowRadius, shadowColor }] of Object.entries(
        theme.shadow,
      )) {
        token(
          `shadow-${key}`,
          `${shadowOffset.width}px ${shadowOffset.height}px ${shadowRadius}px ${shadowColor}`,
        );
      }
      const variables = Array.from(root.style).filter((key) => key.startsWith("--paseo-"));
      expect(variables.sort()).toEqual([...expected.keys()].sort());
      for (const [key, value] of expected)
        expect(root.style.getPropertyValue(key), key).toBe(value);
    }
  });

  it.each([
    ["Maple Mono", "Menlo", "0.045em"],
    ["Inter", "FiraCode NF", "0.045em"],
    ["JetBrainsMono Nerd Font", "Menlo", "0.045em"],
    ["Inter", "Consolas", "0px"],
  ])("updates optical alignment for %s and %s", (ui, mono, expected) => {
    applyRootFonts(ui, mono);
    expect(document.documentElement.style.getPropertyValue("--paseo-optical-y")).toBe(expected);
  });

  it("tracks system changes until the provider unmounts", () => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const spy = vi.spyOn(window, "matchMedia").mockReturnValue(media);
    const stop = watchAppearance();
    active = "light";
    media.dispatchEvent(new Event("change"));
    expect(document.documentElement.dataset.paseoAppearance).toBe("light");
    stop?.();
    active = "dark";
    media.dispatchEvent(new Event("change"));
    expect(document.documentElement.dataset.paseoAppearance).toBe("light");
    spy.mockRestore();
  });

  it("turns off control transitions when the OS requests reduced motion", () => {
    const css = readFileSync(path.resolve(__dirname, "paseo-ui.css"), "utf8");
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^{}]*\.paseo-btn[^{}]*\{[^{}]*transition:\s*none/,
    );
  });
});
