import { DEFAULT_MONO_FONT_STACK, DEFAULT_UI_FONT_STACK } from "@/styles/theme";

function fontStack(stack: string, fallback: string): string {
  return (
    stack
      .replace(/[<>{}();]/g, "")
      .replace(/[\r\n]/g, " ")
      .trim() || fallback
  );
}

export function applyRootFonts(uiFontStack: string, monoFontStack: string): void {
  if (typeof document === "undefined") return;
  const ui = fontStack(uiFontStack, DEFAULT_UI_FONT_STACK);
  const mono = fontStack(monoFontStack, DEFAULT_MONO_FONT_STACK);
  const optical = /maple\s*mono|\bNF\b|nerd\s*font/i;
  const { style } = document.documentElement;
  style.setProperty("--paseo-ui-font", ui);
  style.setProperty("--paseo-mono-font", mono);
  style.setProperty(
    "--paseo-optical-y",
    optical.test(ui) || optical.test(mono) ? "0.045em" : "0px",
  );
}
