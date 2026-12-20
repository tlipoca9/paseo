import { Platform, type ViewStyle } from "react-native";
import { isWeb } from "@/constants/platform";
import { darkHighlightColors, lightHighlightColors } from "@getpaseo/highlight/themes";
import { deriveSurfaceStates, deriveTreeGuide } from "./derive-colors";

export const baseColors = {
  // Base colors
  white: "#ffffff",
  black: "#000000",

  // Zinc scale (primary gray palette)
  zinc: {
    50: "#fafafa",
    100: "#f4f4f5",
    200: "#e4e4e7",
    300: "#d4d4d8",
    400: "#a1a1aa",
    500: "#71717a",
    600: "#52525b",
    700: "#3f3f46",
    800: "#27272a",
    850: "#1a1a1d",
    900: "#18181b",
    950: "#121214",
  },

  // Gray scale
  gray: {
    50: "#f9fafb",
    100: "#f3f4f6",
    200: "#e5e7eb",
    300: "#d1d5db",
    400: "#9ca3af",
    500: "#6b7280",
    600: "#4b5563",
    700: "#374151",
    800: "#1f2937",
    900: "#111827",
  },

  // Slate scale
  slate: {
    200: "#e2e8f0",
  },

  // Blue scale
  blue: {
    50: "#eff6ff",
    100: "#dbeafe",
    200: "#bfdbfe",
    300: "#93c5fd",
    400: "#60a5fa",
    500: "#3b82f6",
    600: "#2563eb",
    700: "#1d4ed8",
    800: "#1e40af",
    900: "#1e3a8a",
    950: "#172554",
  },

  // Green scale
  green: {
    100: "#dcfce7",
    200: "#bbf7d0",
    400: "#4ade80",
    500: "#22c55e",
    600: "#16a34a",
    800: "#166534",
    900: "#14532d",
  },

  // Red scale
  red: {
    100: "#fee2e2",
    200: "#fecaca",
    300: "#fca5a5",
    500: "#ef4444",
    600: "#dc2626",
    800: "#991b1b",
    900: "#7f1d1d",
  },

  // Teal scale
  teal: {
    200: "#99f6e4",
  },

  // Amber scale
  amber: {
    500: "#f59e0b",
    700: "#b45309",
  },

  // Yellow scale
  yellow: {
    400: "#fbbf24",
  },

  // Purple scale
  purple: {
    500: "#a855f7",
    600: "#9333ea",
  },

  // Orange scale
  orange: {
    500: "#f97316",
    600: "#ea580c",
  },
} as const;

// Diff colors — the +/- inside a diff view, where the color *is* the signal and has to
// survive being scanned line by line, so it stays saturated. Light uses muted tones, dark
// uses the brighter palette values.
//
// A diff *stat* — the "+12 −3" footnote next to a title — is not this. It is a status
// signal, so it uses statusSuccess/statusDanger below rather than a tier of its own.
const lightDiffColors = {
  diffAddition: "#15803d", // green-700 — readable on white without screaming
  diffDeletion: "#b91c1c", // red-700
};

const darkDiffColors = {
  diffAddition: "#4ade80", // green-400
  diffDeletion: "#ef4444", // red-500
};

// Status colors — semantic signals for success/danger/warning/merged. There is exactly one
// token per signal, and every status surface uses it: PR state icons, CI check icons and
// pies, diff stats, file-change icons, status badges, usage bars. Status *dots* are the
// exception and have their own band below. A surface does not otherwise get a quieter or
// louder variant of a status color because of where it sits — if a dense list feels loud,
// that is a density or weight problem, not a color problem.
//
// The level is set by the densest consumer, the sidebar workspace list: quiet enough that a
// column of green checks reads as one line of subtitle and the single red row still stands
// out, saturated enough to name the state on its own. Every other surface follows it.
//
// Normalized, not hand-picked. Every color below shares one lightness and one chroma; only
// the hue changes, and each hue is the one that family already had. Chroma is a fixed
// fraction of what sRGB allows at that lightness and hue, because the gamut is lopsided —
// amber runs out of room long before red does, so a literal equal-chroma set leaves amber
// flat and red screaming. Equal fractions is what makes four hues read as one family.
// Regenerate with the same rule rather than nudging one value.
//
// Hues are fixed per family across both themes: success 150, danger 27, warning 70.5,
// merged 300.
const lightStatusColors = {
  // L=0.50, chroma 60% of gamut max
  statusSuccess: "#3e704a",
  statusDanger: "#9d433b",
  statusWarning: "#7b5d39",
  statusInfo: "#255e9c",
  statusMerged: "#7347af",
};

const darkStatusColors = {
  // L=0.70, chroma 55% of gamut max
  statusSuccess: "#6cb17b",
  statusDanger: "#d8847b",
  statusWarning: "#c09664",
  statusInfo: "#8dbdf0",
  statusMerged: "#a890d5",
};

// Status tints — the fill of a status badge. The status color itself at low opacity, so a
// badge takes its state's hue from the same source as its text and never drifts from it.
// Dark surfaces swallow more of the tint, so the dark band runs a little stronger.
function statusTints(colors: typeof lightStatusColors, alphaHex: string) {
  return {
    statusSuccessTint: `${colors.statusSuccess}${alphaHex}`,
    statusDangerTint: `${colors.statusDanger}${alphaHex}`,
    statusWarningTint: `${colors.statusWarning}${alphaHex}`,
    statusInfoTint: `${colors.statusInfo}${alphaHex}`,
  };
}

const lightStatusTints = statusTints(lightStatusColors, "1f"); // 12%
const darkStatusTints = statusTints(darkStatusColors, "29"); // 16%

// Status *dot* colors — the small filled discs on a sidebar row, and the glyphs that stand in
// for them. Same four hues and the same generation rule as the status colors above, but its
// own band, because a dot is doing a different job than a check icon or a host badge.
//
// A dot is 6pt of solid color with no shape to read and no label attached. At the status
// band's lightness the dots read dimmer than the static text and icons beside them on the same
// row, which is backwards — the dot is the row's state. The loudness comes from chroma: 90% of
// gamut max against the status family's 55-60%.
//
// Lightness is set by hue separation, not by distance from the surface. A dark dot on a light
// surface has plenty of contrast but the four hues collapse into each other at 6pt — dark green,
// dark red, dark amber and dark blue all read as "dark blob", and the point of the dot is telling
// them apart at a glance. So the light band runs as bright as the contrast floor allows: L=0.62
// is the last step where all four clear 3:1 against the sidebar's surface2 (success is the
// binding one at 3.10, and drops under 3 by L=0.64), which is WCAG's non-text minimum for a
// control that carries state.
//
// All four move together. A dot matching its siblings in lightness and chroma says only which
// state the row is in; one that does not says "this row matters more", which is a claim the
// color has no business making. Regenerate the set, never one hue.
//
// 90% and not 100%: at the gamut edge the lopsidedness is worst — green reaches C=0.215 while
// blue manages 0.116 — so the set stops reading as one family and green wins. Red running out
// of chroma as lightness climbs is what caps the dark band at L=0.72; higher turns the failed
// dot pink, and the light band pastels out the same way just above its own cap. Running is blue
// at hue 250, clear of
// identity-colors' blue at 256.6 so a blue host badge and a working dot on the same row do not
// read as related.
const lightStatusDotColors = {
  // L=0.62, chroma 90% of gamut max
  statusDotSuccess: "#299f51",
  statusDotDanger: "#f12e2f",
  statusDotWarning: "#b37824",
  statusDotRunning: "#268ae0",
};

const darkStatusDotColors = {
  // L=0.72, chroma 90% of gamut max
  statusDotSuccess: "#35c264",
  statusDotDanger: "#f7796d",
  statusDotWarning: "#db932e",
  statusDotRunning: "#5caaf6",
};

export interface LightThemeConfig {
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceCode?: string;
  surfaceSidebar: string;
  surfaceSidebarHover?: string;
  surfaceSidebarSelected?: string;
  foregroundSidebarHover?: string;
  foregroundSidebarSelected?: string;
  foreground: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border: string;
  borderAccent: string;
  accent: string;
  accentBright: string;
  accentForeground?: string;
  primary: string;
  primaryForeground: string;
  destructive: string;
  terminalBlack: string;
  terminalBrightBlack: string;
  ring?: string;
}

const lightTerminalAnsi = {
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#ffffff",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#f59e0b",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#fafafa",
} as const;

interface SharedSemanticInput {
  mode: "light" | "dark";
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceCode: string;
  surfaceSidebar: string;
  surfaceSidebarHover?: string;
  surfaceSidebarSelected?: string;
  foregroundSidebarHover?: string;
  foregroundSidebarSelected?: string;
  surfaceWorkspace: string;
  interactionHighlight: string;
  foreground: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border: string;
  borderAccent: string;
  accent: string;
  accentBright: string;
  accentForeground: string;
  destructive: string;
  destructiveForeground: string;
  popover: string;
  primary: string;
  primaryForeground: string;
  ring: string;
  selectionBackground: string;
  terminalBlack: string;
  terminalBrightBlack: string;
}

function buildSemanticColors(input: SharedSemanticInput) {
  const sidebarStates = deriveSurfaceStates(input.surfaceSidebar, input.foreground, input.mode);
  const isLight = input.mode === "light";
  return {
    surface0: input.surface0,
    surface1: input.surface1,
    surface2: input.surface2,
    surface3: input.surface3,
    surface4: input.surface4,
    surfaceCode: input.surfaceCode,
    surfaceSidebar: input.surfaceSidebar,
    surfaceSidebarHover: input.surfaceSidebarHover ?? sidebarStates.hover,
    surfaceSidebarSelected: input.surfaceSidebarSelected ?? sidebarStates.selected,
    foregroundSidebarHover: input.foregroundSidebarHover ?? input.foregroundExtraMuted,
    foregroundSidebarSelected: input.foregroundSidebarSelected ?? input.foregroundExtraMuted,
    treeGuide: deriveTreeGuide(input.surfaceSidebar, input.foreground, input.mode),
    surfaceWorkspace: input.surfaceWorkspace,
    interactionHighlight: input.interactionHighlight,

    foreground: input.foreground,
    foregroundMuted: input.foregroundMuted,
    foregroundExtraMuted: input.foregroundExtraMuted,

    border: input.border,
    borderAccent: input.borderAccent,

    accent: input.accent,
    accentBright: input.accentBright,
    accentForeground: input.accentForeground,

    destructive: input.destructive,
    destructiveForeground: input.destructiveForeground,
    success: input.accent,

    background: input.surface0,
    popover: input.popover,
    popoverForeground: input.foreground,
    primary: input.primary,
    primaryForeground: input.primaryForeground,
    mutedForeground: input.foregroundMuted,
    ring: input.ring,

    ...(isLight ? lightDiffColors : darkDiffColors),
    ...(isLight ? lightStatusColors : darkStatusColors),
    ...(isLight ? lightStatusTints : darkStatusTints),
    ...(isLight ? lightStatusDotColors : darkStatusDotColors),

    terminal: {
      background: input.surface0,
      foreground: input.foreground,
      cursor: input.foreground,
      cursorAccent: input.surface0,
      selectionBackground: input.selectionBackground,
      selectionForeground: input.foreground,
      black: input.terminalBlack,
      ...(isLight ? lightTerminalAnsi : darkTerminalAnsi),
      brightBlack: input.terminalBrightBlack,
    },
  };
}

export function buildLightSemanticColors(tint: LightThemeConfig) {
  return buildSemanticColors({
    ...tint,
    mode: "light",
    surfaceCode: tint.surfaceCode ?? tint.surface1,
    surfaceWorkspace: tint.surface0,
    interactionHighlight: "rgba(0, 0, 0, 0.06)",
    accentForeground: tint.accentForeground ?? tint.surface0,
    destructiveForeground: tint.surface0,
    popover: tint.surface0,
    ring: tint.ring ?? tint.accent,
    selectionBackground: "rgba(0, 0, 0, 0.15)",
  });
}

type LightTintTuple = readonly [
  surface0: string,
  surface1: string,
  surface2: string,
  surface3: string,
  surface4: string,
  surfaceSidebar: string,
  foreground: string,
  foregroundMuted: string,
  foregroundExtraMuted: string,
  border: string,
  borderAccent: string,
  accent: string,
  accentBright: string,
  primary: string,
  primaryForeground: string,
  destructive: string,
  terminalBlack: string,
  terminalBrightBlack: string,
];

function lightTint(
  [
    surface0,
    surface1,
    surface2,
    surface3,
    surface4,
    surfaceSidebar,
    foreground,
    foregroundMuted,
    foregroundExtraMuted,
    border,
    borderAccent,
    accent,
    accentBright,
    primary,
    primaryForeground,
    destructive,
    terminalBlack,
    terminalBrightBlack,
  ]: LightTintTuple,
  extras?: Partial<LightThemeConfig>,
) {
  return buildLightSemanticColors({
    surface0,
    surface1,
    surface2,
    surface3,
    surface4,
    surfaceSidebar,
    foreground,
    foregroundMuted,
    foregroundExtraMuted,
    border,
    borderAccent,
    accent,
    accentBright,
    accentForeground: "#ffffff",
    primary,
    primaryForeground,
    destructive,
    terminalBlack,
    terminalBrightBlack,
    ...extras,
  });
}

const lightSemanticColors = lightTint([
  "#ffffff", "#fafafa", "#f4f4f5", "#e4e4e7", "#d4d4d8", "#f4f4f5",
  "#1a1a1e", "#71717a", "#a1a1aa", "#e4e4e7", "#ececf1", "#20744A", "#239956",
  "#18181b", "#fafafa", "#b04138", "#1a1a1e", "#3f3f46",
]);

// ---------------------------------------------------------------------------
// Dark theme variant builder
// ---------------------------------------------------------------------------

export interface DarkThemeConfig {
  surface0: string;
  surface1: string;
  surface2: string;
  surface3: string;
  surface4: string;
  surfaceCode?: string;
  surfaceSidebar: string;
  surfaceSidebarHover?: string;
  surfaceSidebarSelected?: string;
  foregroundSidebarHover?: string;
  foregroundSidebarSelected?: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border: string;
  borderAccent: string;
  accent: string;
  accentBright: string;
  accentForeground?: string;
  destructive: string;
  terminalBlack?: string;
  terminalBrightBlack?: string;
  foreground?: string;
  ring?: string;
}

const darkTerminalAnsi = {
  red: "#e07070",
  green: "#5dba80",
  yellow: "#d4a44a",
  blue: "#6a9de0",
  magenta: "#b07ad0",
  cyan: "#4aabb8",
  white: "#d4d4d8",
  brightRed: "#e89090",
  brightGreen: "#7ecf9a",
  brightYellow: "#e0be6e",
  brightBlue: "#8ab4e8",
  brightMagenta: "#c49ae0",
  brightCyan: "#6ec2cc",
  brightWhite: "#f0f0f2",
} as const;

export function buildDarkSemanticColors(tint: DarkThemeConfig) {
  const foreground = tint.foreground ?? "#fafafa";
  return buildSemanticColors({
    ...tint,
    mode: "dark",
    foreground,
    surfaceCode: tint.surfaceCode ?? tint.surfaceSidebar,
    surfaceWorkspace: tint.surface1,
    interactionHighlight: "rgba(255, 255, 255, 0.08)",
    accentForeground: tint.accentForeground ?? "#ffffff",
    destructiveForeground: "#ffffff",
    popover: tint.surface2,
    primary: foreground,
    primaryForeground: tint.surface0,
    ring: tint.ring ?? tint.accent,
    selectionBackground: "rgba(255, 255, 255, 0.2)",
    terminalBlack: tint.terminalBlack ?? tint.surfaceSidebar,
    terminalBrightBlack: tint.terminalBrightBlack ?? tint.surface3,
  });
}

// ---------------------------------------------------------------------------
// Dark tint definitions
// ---------------------------------------------------------------------------

// Compact dark palette constructor: keeps every authored theme readable while avoiding
// repeating 15 unmangled object property names per variant in the desktop entry bundle.
type DarkTintTuple = readonly [
  surface0: string,
  surface1: string,
  surface2: string,
  surface3: string,
  surface4: string,
  surfaceSidebar: string,
  foregroundMuted: string,
  foregroundExtraMuted: string,
  border: string,
  borderAccent: string,
  accent: string,
  accentBright: string,
  destructive: string,
];

function darkTint(
  [
    surface0,
    surface1,
    surface2,
    surface3,
    surface4,
    surfaceSidebar,
    foregroundMuted,
    foregroundExtraMuted,
    border,
    borderAccent,
    accent,
    accentBright,
    destructive,
  ]: DarkTintTuple,
  extras?: Partial<DarkThemeConfig>,
) {
  return buildDarkSemanticColors({
    surface0,
    surface1,
    surface2,
    surface3,
    surface4,
    surfaceSidebar,
    foregroundMuted,
    foregroundExtraMuted,
    border,
    borderAccent,
    accent,
    accentBright,
    destructive,
    ...extras,
  });
}

// Paseo — subtle teal-green tint (default)
const paseoDarkColors = darkTint([
  "#181B1A", "#1E2120", "#272A29", "#434645", "#595B5B", "#141716",
  "#A1A5A4", "#717574", "#252B2A", "#2F3534", "#20744A", "#7ccba0", "#c64f43",
]);

// Zinc — neutral gray, no tint
const zincDarkColors = darkTint(
  [
    "#18181b", "#1f1f22", "#27272a", "#3f3f46", "#52525b", "#131316",
    "#a1a1aa", "#71717a", "#27272a", "#303036", "#e4e4e7", "#fafafa", "#c44a4a",
  ],
  { accentForeground: "#18181b" },
);

// Midnight — subtle blue tint
const midnightDarkColors = darkTint([
  "#161820", "#1c1e27", "#252731", "#3c3e4c", "#535564", "#121420",
  "#9a9db0", "#6b6e82", "#242636", "#2e3040", "#3b6fcf", "#7eaaeb", "#c44a52",
]);

// Claude — warm neutral with subtle orange undertone
const claudeDarkColors = darkTint([
  "#1f1f1e", "#262523", "#2f2d2b", "#4a4745", "#605d5b", "#1a1918",
  "#ada9a5", "#78746f", "#2c2a27", "#36332f", "#d97757", "#e89a7f", "#cf513e",
]);

// Warm Dark — Direction A warm obsidian charcoal with calm clay-terracotta accent
const warmDarkColors = darkTint(
  [
    "#1f1e1b", "#262521", "#302e29", "#3a3732", "#4b4740", "#191816",
    "#afa99e", "#8e887e", "#2c2a25", "#3b3831", "#b85c3c", "#e59678", "#b84a40",
  ],
  { surfaceCode: "#161513", foreground: "#f2efe9", terminalBlack: "#161513", terminalBrightBlack: "#4b4740" },
);

// Paper Light — Direction A warm cotton paper with deep ink and clay accent
const paperLightColors = lightTint(
  [
    "#faf8f4", "#ffffff", "#ede8de", "#e2dcd0", "#d4cdc0", "#f3f0ea",
    "#211f1c", "#5e5950", "#6e685e", "#e6e1d7", "#d4cec2", "#b35334", "#9c462b",
    "#211f1c", "#faf8f4", "#b03a32", "#211f1c", "#5e5950",
  ],
  { surfaceCode: "#f4f1eb" },
);

// Lumen Twilight — serene twilight indigo folded into the unified Direction A language
const lumenTwilightColors = darkTint(
  [
    "#1b1d26", "#222531", "#2d3142", "#363b4e", "#464d65", "#161820",
    "#a7adc2", "#8c93ab", "#272b3a", "#363c50", "#5f52d6", "#bab2ff", "#c05056",
  ],
  { surfaceCode: "#13151c", foreground: "#eff1f7", terminalBlack: "#13151c", terminalBrightBlack: "#464d65" },
);

// Ghostty — blue-tinted dark based on Ghostty default background
const ghosttyDarkColors = darkTint([
  "#282c34", "#2f333d", "#383c48", "#4a4f5e", "#5b6175", "#21252d",
  "#c8ccd8", "#a0a4b2", "#353a47", "#3f4454", "#3570e0", "#b4d0fc", "#c44a55",
]);

export const SPACING = {
  0: 0,
  0.5: 2,
  1: 4,
  1.5: 6,
  2: 8,
  3: 12,
  3.5: 14,
  4: 16,
  6: 24,
  7: 28,
  8: 32,
  12: 48,
  16: 64,
  20: 80,
  24: 96,
  32: 128,
} as const;

export const FONT_SIZE = {
  code: 12,
  content: 15,
  sm: 12,
  base: 14,
  lg: 16,
  xl: 18,
  "2xl": 20,
  "3xl": 22,
  "4xl": 26,
} as const;

export const LINE_HEIGHT = {
  diff: 22,
} as const;

export const ICON_SIZE = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
} as const;

export const ICON_STROKE_WIDTH = 1.5;

export const FONT_WEIGHT = {
  normal: "normal" as const,
  medium: "500" as const,
  semibold: "600" as const,
  bold: "bold" as const,
} as const;

export const BORDER_RADIUS = {
  none: 0,
  sm: 2,
  base: 4,
  md: 6,
  lg: 8,
  xl: 12,
  "2xl": 16,
  full: 9999,
} as const;

export const BORDER_WIDTH = {
  0: 0,
  1: 1,
  2: 2,
} as const;

export const OPACITY = {
  0: 0,
  50: 0.5,
  100: 1,
} as const;

// Platform default font stacks — copied verbatim from constants/theme.ts `Fonts`
// (sans -> ui, mono -> mono). These seed the dynamic `fontFamily` theme token and
// are the fallback an empty user-supplied family resolves to at apply time.
export const DEFAULT_UI_FONT_STACK: string = Platform.select({
  ios: "system-ui",
  default: "normal",
  web: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
});

export const DEFAULT_MONO_FONT_STACK: string = Platform.select({
  ios: "ui-monospace",
  default: "monospace",
  web: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
});

// Chat and markdown content column; the appearance updater patches the user's width in.
export const DEFAULT_CONTENT_MAX_WIDTH = 820;

// On web Unistyles puts string tokens in CSS variables, so mounted content
// receives width changes without regenerating its classes. The px string is
// emitted as CSS by Unistyles. Native always receives a number or percentage.
export function themeContentMaxWidth(
  width: number | undefined,
): NonNullable<ViewStyle["maxWidth"]> {
  return isWeb && width !== undefined
    ? (`${width}px` as NonNullable<ViewStyle["maxWidth"]>)
    : (width ?? "100%");
}

// `fontSize`, `fontFamily`, `lineHeight`, and `contentMaxWidth` are deliberately widened to plain
// `number`/`string` (not narrowed by `as const`) so the appearance updater can patch
// them at runtime via `UnistylesRuntime.updateTheme`. The remaining tokens keep their
// literal types.
interface CommonTheme {
  spacing: typeof SPACING;
  fontSize: Record<keyof typeof FONT_SIZE, number>;
  fontFamily: { ui: string; mono: string };
  lineHeight: Record<keyof typeof LINE_HEIGHT, number>;
  contentMaxWidth: ReturnType<typeof themeContentMaxWidth>;
  iconSize: typeof ICON_SIZE;
  fontWeight: typeof FONT_WEIGHT;
  borderRadius: typeof BORDER_RADIUS;
  borderWidth: typeof BORDER_WIDTH;
  opacity: typeof OPACITY;
}

const commonTheme: CommonTheme = {
  spacing: SPACING,
  fontSize: FONT_SIZE,
  fontFamily: { ui: DEFAULT_UI_FONT_STACK, mono: DEFAULT_MONO_FONT_STACK },
  lineHeight: LINE_HEIGHT,
  contentMaxWidth: themeContentMaxWidth(DEFAULT_CONTENT_MAX_WIDTH),
  iconSize: ICON_SIZE,
  fontWeight: FONT_WEIGHT,
  borderRadius: BORDER_RADIUS,
  borderWidth: BORDER_WIDTH,
  opacity: OPACITY,
};

function shadow(
  shadowColor: string,
  height: number,
  shadowRadius: number,
  elevation: number,
) {
  return {
    shadowColor,
    shadowOffset: { width: 0, height },
    shadowRadius,
    elevation,
  } as const;
}

const darkShadow = {
  sm: shadow("rgba(0, 0, 0, 0.25)", 2, 4, 2),
  md: shadow("rgba(0, 0, 0, 0.20)", 4, 8, 8),
  lg: shadow("rgba(0, 0, 0, 0.40)", 12, 24, 8),
} as const;

export function buildDarkTheme(semanticColors: ReturnType<typeof buildDarkSemanticColors>) {
  return {
    colorScheme: "dark" as const,
    colors: {
      ...semanticColors,
      palette: baseColors,
      syntax: darkHighlightColors,
    },
    shadow: darkShadow,
    ...commonTheme,
  } as const;
}

export const darkTheme = buildDarkTheme(paseoDarkColors);
export const darkWarmTheme = buildDarkTheme(warmDarkColors);
export const darkLumenTwilightTheme = buildDarkTheme(lumenTwilightColors);
export const darkZincTheme = buildDarkTheme(zincDarkColors);
export const darkMidnightTheme = buildDarkTheme(midnightDarkColors);
export const darkClaudeTheme = buildDarkTheme(claudeDarkColors);
export const darkGhosttyTheme = buildDarkTheme(ghosttyDarkColors);

// Pure black — zero-luminance background with high-contrast surfaces. A control over the
// workspace surface (`surface2` on `surface1`) steps by a contrast ratio of 1.12, the step Paseo
// dark has there; the old `#111111` gave half of it.
const pureBlackDarkColors = darkTint(
  [
    "#000000", "#0a0a0a", "#181818", "#202020", "#2d2d2d", "#000000",
    "#a1a1aa", "#71717a", "#1c1c1c", "#242424", "#20744A", "#7ccba0", "#c44a4a",
  ],
  { surfaceCode: "#0c0c0d", terminalBlack: "#595959", terminalBrightBlack: "#8a8a8a" },
);

export const darkPureBlackTheme = buildDarkTheme(pureBlackDarkColors);

const lightShadow = {
  sm: shadow("rgba(0, 0, 0, 0.08)", 2, 8, 2),
  md: shadow("rgba(0, 0, 0, 0.04)", 4, 16, 4),
  lg: shadow("rgba(0, 0, 0, 0.08)", 8, 24, 8),
} as const;

export function buildLightTheme(semanticColors: ReturnType<typeof buildLightSemanticColors>) {
  return {
    colorScheme: "light" as const,
    colors: {
      ...semanticColors,
      palette: baseColors,
      syntax: lightHighlightColors,
    },
    shadow: lightShadow,
    ...commonTheme,
  } as const;
}

export const lightTheme = buildLightTheme(lightSemanticColors);
export const lightPaperTheme = buildLightTheme(paperLightColors);

// Keep compatibility with existing code
export const theme = darkTheme;

function themeOption<
  const Name extends string,
  const Group extends "primary" | "variant",
  const UnistylesName extends string,
  const ThemeValue,
  const Swatch extends string,
>(name: Name, group: Group, unistylesName: UnistylesName, themeValue: ThemeValue, swatch: Swatch) {
  return { name, group, unistylesName, theme: themeValue, swatch } as const;
}

export const THEME_OPTIONS = [
  themeOption("light", "primary", "light", lightTheme, "#ffffff"),
  themeOption("dark", "primary", "dark", darkTheme, "#2D8B62"),
  { name: "auto", group: "primary" },
  themeOption("warmDark", "variant", "darkWarm", darkWarmTheme, "#B85C3C"),
  themeOption("paperLight", "variant", "lightPaper", lightPaperTheme, "#FAF8F4"),
  themeOption("lumenTwilight", "variant", "darkLumenTwilight", darkLumenTwilightTheme, "#5F52D6"),
  themeOption("zinc", "variant", "darkZinc", darkZincTheme, "#808080"),
  themeOption("midnight", "variant", "darkMidnight", darkMidnightTheme, "#4A6BA8"),
  themeOption("claude", "variant", "darkClaude", darkClaudeTheme, "#D97757"),
  themeOption("ghostty", "variant", "darkGhostty", darkGhosttyTheme, "#8caaee"),
  themeOption("pureBlack", "variant", "darkPureBlack", darkPureBlackTheme, "#000000"),
] as const;

export const PLUGIN_THEME_PREFERENCE = "plugin";
export const PLUGIN_THEME_NAMES = {
  light: "pluginLight",
  dark: "pluginDark",
} as const;

export type ThemePreference =
  | (typeof THEME_OPTIONS)[number]["name"]
  | typeof PLUGIN_THEME_PREFERENCE;
export type ThemeName = Exclude<ThemePreference, "auto" | typeof PLUGIN_THEME_PREFERENCE>;
type ConcreteThemeOption = Exclude<(typeof THEME_OPTIONS)[number], { name: "auto" }>;
export type Theme = ConcreteThemeOption["theme"];

const CONCRETE_THEME_OPTIONS = THEME_OPTIONS.filter(
  (option): option is ConcreteThemeOption => option.name !== "auto",
);

type ThemeToUnistyles = {
  [Name in ThemeName]: Extract<ConcreteThemeOption, { name: Name }>["unistylesName"];
};

type ThemeSwatches = {
  [Name in ThemeName]: Extract<ConcreteThemeOption, { name: Name }>["swatch"];
};

type RegisteredThemes = {
  [Option in ConcreteThemeOption as Option["unistylesName"]]: Option["theme"];
} & {
  pluginLight: typeof lightTheme;
  pluginDark: typeof darkTheme;
};

export const THEME_TO_UNISTYLES = Object.fromEntries(
  CONCRETE_THEME_OPTIONS.map((option) => [option.name, option.unistylesName]),
) as ThemeToUnistyles;

export const THEME_SWATCHES = Object.fromEntries(
  CONCRETE_THEME_OPTIONS.map((option) => [option.name, option.swatch]),
) as ThemeSwatches;

export const REGISTERED_THEMES = {
  ...Object.fromEntries(
    CONCRETE_THEME_OPTIONS.map((option) => [option.unistylesName, option.theme]),
  ),
  [PLUGIN_THEME_NAMES.light]: lightTheme,
  [PLUGIN_THEME_NAMES.dark]: darkTheme,
} as RegisteredThemes;

export function getNextThemePreference(current: ThemePreference): ThemePreference {
  const currentIndex = THEME_OPTIONS.findIndex((option) => option.name === current);
  const nextIndex = (currentIndex + 1) % THEME_OPTIONS.length;
  return THEME_OPTIONS[nextIndex]?.name ?? THEME_OPTIONS[0].name;
}
