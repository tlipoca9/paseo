import { useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform } from "react-native";

export type MotionFeel = "calm" | "lively" | "reduced";

export const DEFAULT_MOTION_FEEL: MotionFeel = "calm";

export const MOTION_FEEL_OPTIONS: readonly MotionFeel[] = ["calm", "lively", "reduced"] as const;

export const MOTION_DURATIONS = {
  instant: 90,
  fast: 160,
  normal: 240,
  sheet: 300,
  spring: 360,
  pop: 340,
} as const;

export const MOTION_EASINGS = {
  silk: "cubic-bezier(0.22, 1, 0.36, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
  sheet: "cubic-bezier(0.19, 1, 0.22, 1)",
  springFallback: "cubic-bezier(0.34, 1.28, 0.64, 1)",
  // Damped harmonic oscillator approximations with settled tails (<= 0.003 error).
  springCalm:
    "linear(0, 0.103 6.2%, 0.314 12.5%, 0.535 18.8%, 0.720 25%, 0.856 31.2%, 0.943 37.5%, 0.993 43.8%, 1.017 50%, 1.025 56.2%, 1.024 62.5%, 1.019 68.8%, 1.013 75%, 1.008 81.2%, 1.005 87.5%, 1.002 93.8%, 1)",
  springPop:
    "linear(0, 0.135 6.2%, 0.405 12.5%, 0.671 18.8%, 0.873 25%, 0.997 31.2%, 1.054 37.5%, 1.068 43.8%, 1.058 50%, 1.040 56.2%, 1.022 62.5%, 1.008 68.8%, 1.000 75%, 0.996 81.2%, 0.995 87.5%, 0.996 93.8%, 1)",
  springLively:
    "linear(0, 0.161 6.2%, 0.478 12.5%, 0.776 18.8%, 0.981 25%, 1.082 31.2%, 1.107 37.5%, 1.088 43.8%, 1.053 50%, 1.022 56.2%, 1.001 62.5%, 0.991 68.8%, 0.989 75%, 0.991 81.2%, 0.995 87.5%, 0.998 93.8%, 1)",
} as const;

export interface ReanimatedSpringConfig {
  readonly damping: number;
  readonly stiffness: number;
  readonly mass: number;
}

export const REANIMATED_SPRINGS = {
  calm: { damping: 26, stiffness: 320, mass: 0.95 },
  lively: { damping: 16, stiffness: 360, mass: 0.85 },
  pop: { damping: 18, stiffness: 400, mass: 0.8 },
} as const satisfies Record<string, ReanimatedSpringConfig>;

export interface ResolvedMotionProfile {
  readonly feel: MotionFeel;
  readonly reduced: boolean;
  readonly pressScale: number;
  readonly overlayEnterDurationMs: number;
  readonly overlayExitDurationMs: number;
  readonly overlayEnterEasing: string;
  readonly overlayExitEasing: string;
  readonly sheetDurationMs: number;
  readonly spring: ReanimatedSpringConfig;
  readonly popSpring: ReanimatedSpringConfig;
}

export function resolveMotionProfile(
  feel: MotionFeel,
  systemReducedMotion: boolean,
): ResolvedMotionProfile {
  const reduced = systemReducedMotion || feel === "reduced";
  if (reduced) {
    return {
      feel: "reduced",
      reduced: true,
      pressScale: 1,
      overlayEnterDurationMs: 110,
      overlayExitDurationMs: 90,
      overlayEnterEasing: "ease-out",
      overlayExitEasing: "ease-out",
      sheetDurationMs: 1,
      spring: { damping: 40, stiffness: 900, mass: 0.5 },
      popSpring: { damping: 40, stiffness: 900, mass: 0.5 },
    };
  }
  if (feel === "lively") {
    return {
      feel: "lively",
      reduced: false,
      pressScale: 0.955,
      overlayEnterDurationMs: 320,
      overlayExitDurationMs: 120,
      overlayEnterEasing: MOTION_EASINGS.springLively,
      overlayExitEasing: MOTION_EASINGS.exit,
      sheetDurationMs: 340,
      spring: REANIMATED_SPRINGS.lively,
      popSpring: REANIMATED_SPRINGS.lively,
    };
  }
  return {
    feel: "calm",
    reduced: false,
    pressScale: 0.97,
    overlayEnterDurationMs: 260,
    overlayExitDurationMs: 115,
    overlayEnterEasing: MOTION_EASINGS.springCalm,
    overlayExitEasing: MOTION_EASINGS.exit,
    sheetDurationMs: MOTION_DURATIONS.sheet,
    spring: REANIMATED_SPRINGS.calm,
    popSpring: REANIMATED_SPRINGS.pop,
  };
}

let activeMotionFeel: MotionFeel = DEFAULT_MOTION_FEEL;
let systemReducedMotion = false;
let initializedSystemListener = false;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function ensureSystemReducedMotionListener(): void {
  if (initializedSystemListener) return;
  initializedSystemListener = true;

  if (Platform.OS === "web" && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    systemReducedMotion = media.matches;
    const onChange = (event: MediaQueryListEvent) => {
      if (systemReducedMotion !== event.matches) {
        systemReducedMotion = event.matches;
        notifyListeners();
      }
    };
    media.addEventListener?.("change", onChange);
    return;
  }

  if (typeof AccessibilityInfo?.isReduceMotionEnabled === "function") {
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (systemReducedMotion !== enabled) {
          systemReducedMotion = enabled;
          notifyListeners();
        }
      })
      .catch(() => {});
    AccessibilityInfo.addEventListener?.("reduceMotionChanged", (enabled) => {
      if (systemReducedMotion !== enabled) {
        systemReducedMotion = enabled;
        notifyListeners();
      }
    });
  }
}

export function getActiveMotionFeel(): MotionFeel {
  return activeMotionFeel;
}

export function setActiveMotionFeel(feel: MotionFeel): void {
  if (activeMotionFeel === feel) return;
  activeMotionFeel = feel;
  notifyListeners();
}

export function getResolvedMotionProfile(): ResolvedMotionProfile {
  ensureSystemReducedMotionListener();
  return resolveMotionProfile(activeMotionFeel, systemReducedMotion);
}

let cachedSnapshotKey = "";
let cachedSnapshot: ResolvedMotionProfile = resolveMotionProfile(activeMotionFeel, systemReducedMotion);

function getSnapshot(): ResolvedMotionProfile {
  ensureSystemReducedMotionListener();
  const key = `${activeMotionFeel}:${systemReducedMotion}`;
  if (key !== cachedSnapshotKey) {
    cachedSnapshotKey = key;
    cachedSnapshot = resolveMotionProfile(activeMotionFeel, systemReducedMotion);
  }
  return cachedSnapshot;
}

function subscribe(listener: () => void): () => void {
  ensureSystemReducedMotionListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMotionProfile(): ResolvedMotionProfile {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
