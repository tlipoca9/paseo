import type { PluginTheme } from "@getpaseo/plugin";
import type { Theme } from "@/styles/theme";

const pluginThemeCache = new WeakMap<Theme, PluginTheme>();

export function toPluginTheme(theme: Theme): PluginTheme {
  const cached = pluginThemeCache.get(theme);
  if (cached) return cached;
  const converted: PluginTheme = {
    appearance: theme.colorScheme,
    colors: {
      surfaceSidebar: theme.colors.surfaceSidebar,
      surfaceCode: theme.colors.surfaceCode,
      surface0: theme.colors.surface0,
      surface1: theme.colors.surface1,
      surface2: theme.colors.surface2,
      surface3: theme.colors.surface3,
      surfaceDisabled: theme.colors.surfaceDisabled,
      foregroundDisabled: theme.colors.foregroundDisabled,
      borderDisabled: theme.colors.borderDisabled,
      surfaceHover: theme.colors.surfaceHover,
      surfaceActive: theme.colors.surfaceActive,
      surfaceSelected: theme.colors.surfaceSelected,
      accentHover: theme.colors.accentHover,
      accentActive: theme.colors.accentActive,
      accentTint: theme.colors.accentTint,
      destructiveHover: theme.colors.destructiveHover,
      ring: theme.colors.ring,
      topEdgeHighlight: theme.colors.topEdgeHighlight,
      statusDotSuccess: theme.colors.statusDotSuccess,
      statusDotWarning: theme.colors.statusDotWarning,
      statusDotDanger: theme.colors.statusDotDanger,
      statusDotRunning: theme.colors.statusDotRunning,
      border: theme.colors.border,
      borderStrong: theme.colors.borderAccent,
      foreground: theme.colors.foreground,
      foregroundMuted: theme.colors.foregroundMuted,
      foregroundSubtle: theme.colors.foregroundExtraMuted,
      accent: theme.colors.accent,
      accentText: theme.colors.accentBright,
      accentForeground: theme.colors.accentForeground,
      destructive: theme.colors.destructive,
      destructiveForeground: theme.colors.destructiveForeground,
      statusSuccess: theme.colors.statusSuccess,
      statusSuccessTint: theme.colors.statusSuccessTint,
      statusWarning: theme.colors.statusWarning,
      statusWarningTint: theme.colors.statusWarningTint,
      statusDanger: theme.colors.statusDanger,
      statusDangerTint: theme.colors.statusDangerTint,
      statusInfo: theme.colors.statusInfo,
      statusInfoTint: theme.colors.statusInfoTint,
    },
    radius: {
      sm: theme.borderRadius.base,
      control: theme.borderRadius.lg,
      panel: 14,
      sheet: 18,
      pill: theme.borderRadius.full,
    },
    spacing: {
      1: theme.spacing[1],
      2: theme.spacing[2],
      3: theme.spacing[3],
      4: theme.spacing[4],
      6: theme.spacing[6],
    },
    fontSize: {
      xs: 11.5,
      sm: theme.fontSize.sm,
      ui: theme.fontSize.base,
      base: theme.fontSize.content,
      code: theme.fontSize.code,
    },
    fontFamily: {
      ui: theme.fontFamily.ui,
      mono: theme.fontFamily.mono,
    },
  };
  pluginThemeCache.set(theme, converted);
  return converted;
}
