import type { PluginTheme } from "@getpaseo/plugin";
import { UnistylesRuntime } from "react-native-unistyles";
import { toPluginTheme } from "@/plugins/theme";
import "@/styles/paseo-ui.css";

const colorNames = {
  surfaceSidebar: "surface-sidebar",
  surfaceCode: "surface-code",
  surface0: "surface-0",
  surface1: "surface-1",
  surface2: "surface-2",
  surface3: "surface-3",
  surfaceDisabled: "surface-disabled",
  surfaceHover: "surface-hover",
  surfaceActive: "surface-active",
  surfaceSelected: "surface-selected",
  border: "border",
  borderStrong: "border-strong",
  borderDisabled: "border-disabled",
  ring: "ring",
  topEdgeHighlight: "top-edge",
  foreground: "fg",
  foregroundMuted: "fg-muted",
  foregroundSubtle: "fg-subtle",
  foregroundDisabled: "fg-disabled",
  accent: "accent",
  accentHover: "accent-hover",
  accentActive: "accent-active",
  accentText: "accent-text",
  accentForeground: "accent-fg",
  accentTint: "accent-tint",
  destructive: "danger",
  destructiveHover: "danger-hover",
  destructiveForeground: "danger-fg",
  statusSuccess: "status-success",
  statusWarning: "status-warning",
  statusDanger: "status-danger",
  statusInfo: "status-info",
  statusSuccessTint: "status-success-tint",
  statusWarningTint: "status-warning-tint",
  statusDangerTint: "status-danger-tint",
  statusInfoTint: "status-info-tint",
  statusDotSuccess: "dot-success",
  statusDotWarning: "dot-warning",
  statusDotDanger: "dot-danger",
  statusDotRunning: "dot-running",
} satisfies Record<keyof PluginTheme["colors"], string>;

export function applyThemeVars(): void {
  if (typeof document === "undefined") return;
  // Read the updated raw theme, before Unistyles substitutes CSS variable references.
  const theme = UnistylesRuntime.getTheme();
  const { appearance, colors, radius, fontSize, spacing } = toPluginTheme(theme);
  const { dataset, style } = document.documentElement;
  dataset.paseoAppearance = appearance;
  style.colorScheme = appearance;
  for (const key of Object.keys(colorNames) as (keyof typeof colorNames)[]) {
    style.setProperty(`--paseo-${colorNames[key]}`, colors[key]);
  }
  for (const [group, values] of Object.entries({ radius, spacing, "font-size": fontSize })) {
    for (const [key, value] of Object.entries(values)) {
      style.setProperty(`--paseo-${group}-${key}`, `${value}px`);
    }
  }
  for (const [key, shadow] of Object.entries(theme.shadow)) {
    const { shadowColor, shadowOffset, shadowRadius } = shadow;
    style.setProperty(
      `--paseo-shadow-${key}`,
      `${shadowOffset.width}px ${shadowOffset.height}px ${shadowRadius}px ${shadowColor}`,
    );
  }
}

// Adaptive Unistyles switches can happen without a settings change.
export function watchAppearance() {
  if (typeof window === "undefined") return;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", applyThemeVars);

  // Editable inputs match :focus-visible even after a pointer click.
  let pointerInput: Element | null = null;
  function clearPointerFocus() {
    pointerInput?.removeAttribute("data-paseo-pointer-focus");
    pointerInput = null;
  }
  function onPointerDown({ target }: PointerEvent) {
    clearPointerFocus();
    if (
      target instanceof Element &&
      target.matches(
        ".paseo-input:not(:disabled), :is(.paseo-search, .paseo-field) :is(input, textarea)",
      )
    ) {
      pointerInput = target;
      target.setAttribute("data-paseo-pointer-focus", "");
    }
  }
  function onBlur(event: FocusEvent) {
    if (event.target === pointerInput) clearPointerFocus();
  }
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("blur", onBlur, true);
  return () => {
    clearPointerFocus();
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("blur", onBlur, true);
    media.removeEventListener("change", applyThemeVars);
  };
}
