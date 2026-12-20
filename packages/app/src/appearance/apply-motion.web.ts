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
  --paseo-icon-press-scale: 0.92;
  --paseo-row-press-scale: 0.988;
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
  --paseo-icon-press-scale: 0.89;
  --paseo-row-press-scale: 0.982;
}

html[data-paseo-motion="reduced"] {
  --paseo-dur-sheet: 1ms;
  --paseo-dur-spring: 1ms;
  --paseo-ease-spring: ease-out;
  --paseo-ease-pop: ease-out;
  --paseo-press-scale: 1;
  --paseo-icon-press-scale: 1;
  --paseo-row-press-scale: 1;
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

[data-paseo-control="icon-button"] {
  transition:
    background-color var(--paseo-dur-fast) var(--paseo-ease-silk),
    color var(--paseo-dur-fast) var(--paseo-ease-silk),
    opacity var(--paseo-dur-fast) var(--paseo-ease-silk),
    transform var(--paseo-dur-spring) var(--paseo-ease-spring);
}

[data-paseo-control="icon-button"]:active:not([aria-disabled="true"]) {
  transform: scale(var(--paseo-icon-press-scale));
  transition-duration: var(--paseo-dur-instant);
  transition-timing-function: var(--paseo-ease-silk);
}

[data-paseo-control="chip"] {
  transition:
    background-color var(--paseo-dur-fast) var(--paseo-ease-silk),
    color var(--paseo-dur-fast) var(--paseo-ease-silk),
    transform var(--paseo-dur-spring) var(--paseo-ease-spring);
}

[data-paseo-control="chip"]:active:not([aria-disabled="true"]) {
  transform: scale(var(--paseo-press-scale));
  transition-duration: var(--paseo-dur-instant);
  transition-timing-function: var(--paseo-ease-silk);
}

[data-paseo-control="row"] {
  transition: transform var(--paseo-dur-spring) var(--paseo-ease-spring);
}

[data-paseo-control="row"]:active {
  transform: scale(var(--paseo-row-press-scale));
  transition-duration: var(--paseo-dur-instant);
  transition-timing-function: var(--paseo-ease-silk);
}

[data-paseo-control="send-button"] {
  transition:
    background-color var(--paseo-dur-fast) var(--paseo-ease-silk),
    opacity var(--paseo-dur-fast) var(--paseo-ease-silk),
    transform var(--paseo-dur-spring) var(--paseo-ease-pop);
}

html:not([data-paseo-motion="reduced"]) [data-paseo-control="send-button"]:hover:not([aria-disabled="true"]) {
  transform: translateY(-1px) scale(1.03);
}

[data-paseo-control="send-button"]:active:not([aria-disabled="true"]) {
  transform: scale(var(--paseo-icon-press-scale));
  transition-duration: var(--paseo-dur-instant);
  transition-timing-function: var(--paseo-ease-silk);
}

@keyframes paseoStreamInkFeather {
  from { opacity: 0.55; }
  to { opacity: 1; }
}

@keyframes paseoPopoverEnter {
  from {
    opacity: 0;
    transform: translateY(4px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@media (prefers-reduced-motion: no-preference) {
  html:not([data-paseo-motion="reduced"]) [data-paseo-stream-tail="true"] {
    animation: paseoStreamInkFeather 180ms ${MOTION_EASINGS.silk} both;
  }

  html:not([data-paseo-motion="reduced"]) [data-paseo-popover-enter="true"] {
    animation: paseoPopoverEnter 170ms var(--paseo-ease-silk) both;
  }
}

@media (prefers-reduced-motion: reduce) {
  :root {
    --paseo-dur-sheet: 1ms;
    --paseo-dur-spring: 1ms;
    --paseo-press-scale: 1;
    --paseo-icon-press-scale: 1;
    --paseo-row-press-scale: 1;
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
