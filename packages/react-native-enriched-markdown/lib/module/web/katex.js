"use strict";

let katexLoadPromise = null;

/** Lazily loads KaTeX. Resolves to null if not installed. */
export function loadKaTeX() {
  if (!katexLoadPromise) {
    katexLoadPromise = import('katex')
      .then((mod) => {
        const candidate = mod?.default ?? mod;
        return typeof candidate?.renderToString === 'function' ? candidate : null;
      })
      .catch(() => null);
  }
  return katexLoadPromise;
}
//# sourceMappingURL=katex.js.map