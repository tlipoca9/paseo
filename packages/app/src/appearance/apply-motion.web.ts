import {
  MOTION_DURATIONS,
  MOTION_EASINGS,
  getResolvedMotionProfile,
  setActiveMotionFeel,
  type MotionFeel,
} from "@/styles/motion";

const MOTION_STYLE_ID = "paseo-tactile-motion-styles";

function ensureMotionStylesheet(): void {
  if (typeof document === "undefined" || document.getElementById(MOTION_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MOTION_STYLE_ID;
  style.textContent = `
:root {
  interpolate-size: allow-keywords;
  --paseo-dur-instant: ${MOTION_DURATIONS.instant}ms;
  --paseo-dur-fast: ${MOTION_DURATIONS.fast}ms;
  --paseo-dur-normal: ${MOTION_DURATIONS.normal}ms;
  --paseo-dur-sheet: ${MOTION_DURATIONS.sheet}ms;
  --paseo-dur-spring: ${MOTION_DURATIONS.spring}ms;
  --paseo-ease-silk: ${MOTION_EASINGS.silk};
  --paseo-ease-exit: ${MOTION_EASINGS.exit};
  --paseo-ease-sheet: ${MOTION_EASINGS.sheet};
  --paseo-ease-spring: ${MOTION_EASINGS.springCalm};
  --paseo-ease-pop: ${MOTION_EASINGS.springPop};
  --paseo-press-scale: 0.97;
}

@supports not (transition-timing-function: linear(0, 1)) {
  :root {
    --paseo-ease-spring: ${MOTION_EASINGS.springFallback};
    --paseo-ease-pop: ${MOTION_EASINGS.springFallback};
  }
}

html[data-paseo-motion="lively"] {
  --paseo-dur-sheet: 340ms;
  --paseo-dur-spring: 400ms;
  --paseo-ease-spring: ${MOTION_EASINGS.springLively};
  --paseo-ease-pop: ${MOTION_EASINGS.springLively};
  --paseo-press-scale: 0.955;
}

html[data-paseo-motion="reduced"] {
  --paseo-dur-sheet: 1ms;
  --paseo-dur-spring: 1ms;
  --paseo-ease-spring: ease-out;
  --paseo-ease-pop: ease-out;
  --paseo-press-scale: 1;
}

::view-transition-old(root),
::view-transition-new(root) {
  animation-duration: 240ms;
  animation-timing-function: ${MOTION_EASINGS.silk};
}

[data-paseo-control="button"] {
  transition:
    background-color var(--paseo-dur-fast) var(--paseo-ease-silk),
    border-color var(--paseo-dur-fast) var(--paseo-ease-silk),
    color var(--paseo-dur-fast) var(--paseo-ease-silk),
    opacity var(--paseo-dur-fast) var(--paseo-ease-silk),
    transform var(--paseo-dur-spring) var(--paseo-ease-spring);
}

[data-paseo-control="button"]:active:not([aria-disabled="true"]) {
  transform: scale(var(--paseo-press-scale));
  transition-duration: var(--paseo-dur-instant);
  transition-timing-function: var(--paseo-ease-silk);
}

@keyframes paseoStreamInkFeather {
  from { opacity: 0.55; }
  to { opacity: 1; }
}

@media (prefers-reduced-motion: no-preference) {
  html:not([data-paseo-motion="reduced"]) [data-paseo-stream-tail="true"] {
    animation: paseoStreamInkFeather 180ms ${MOTION_EASINGS.silk} both;
  }
}

@media (prefers-reduced-motion: reduce) {
  :root {
    --paseo-dur-sheet: 1ms;
    --paseo-dur-spring: 1ms;
    --paseo-press-scale: 1;
  }
}
`;
  document.head.append(style);
}

export function applyMotionFeel(feel: MotionFeel): void {
  setActiveMotionFeel(feel);
  if (typeof document === "undefined") return;
  ensureMotionStylesheet();
  document.documentElement.dataset.paseoMotion = feel;
}

export function runWithViewTransition(update: () => void): void {
  if (typeof document === "undefined") {
    update();
    return;
  }
  const profile = getResolvedMotionProfile();
  const startViewTransition = (
    document as Document & { startViewTransition?: (cb: () => void) => unknown }
  ).startViewTransition;
  if (!profile.reduced && typeof startViewTransition === "function") {
    try {
      startViewTransition.call(document, update);
      return;
    } catch {
      // Fall back cleanly if the document is hidden or already mid-transition.
    }
  }
  update();
}
