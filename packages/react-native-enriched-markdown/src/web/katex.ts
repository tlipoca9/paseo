export interface KaTeXInstance {
  renderToString(
    expression: string,
    options?: {
      displayMode?: boolean;
      throwOnError?: boolean;
      trust?: boolean;
      output?: 'html' | 'mathml' | 'htmlAndMathml';
    }
  ): string;
}

let katexLoadPromise: Promise<KaTeXInstance | null> | null = null;

/** Lazily loads KaTeX. Resolves to null if not installed. */
export function loadKaTeX(): Promise<KaTeXInstance | null> {
  if (!katexLoadPromise) {
    katexLoadPromise = import('katex')
      .then((mod) => {
        const candidate = (mod?.default ?? mod) as KaTeXInstance | null;
        return typeof candidate?.renderToString === 'function' ? candidate : null;
      })
      .catch(() => null);
  }
  return katexLoadPromise;
}
