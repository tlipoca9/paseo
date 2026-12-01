import type { NativeHighlightDiffLinesResult } from "./types.js";

export const HIGHLIGHT_ROLE_TABLE = [
  null,
  "keyword",
  "comment",
  "string",
  "number",
  "literal",
  "function",
  "definition",
  "class",
  "type",
  "tag",
  "attribute",
  "property",
  "variable",
  "operator",
  "punctuation",
  "regexp",
  "escape",
  "meta",
  "heading",
  "link",
  "diffAddition",
  "diffDeletion",
] as const;

export type HighlightRoleName = Exclude<(typeof HIGHLIGHT_ROLE_TABLE)[number], null>;

export const HIGHLIGHT_SPAN_STRIDE = 3;

export interface DecodedHighlightSpan {
  startUtf16: number;
  lenUtf16: number;
  roleId: number;
  role: HighlightRoleName | null;
  text: string;
}

export function decodeRoleName(roleId: number): HighlightRoleName | null {
  if (roleId <= 0 || roleId >= HIGHLIGHT_ROLE_TABLE.length) {
    return null;
  }
  return HIGHLIGHT_ROLE_TABLE[roleId] ?? null;
}

export function decodeSpansForText(text: string, spans: Uint32Array): DecodedHighlightSpan[] {
  const result: DecodedHighlightSpan[] = [];
  for (let i = 0; i + HIGHLIGHT_SPAN_STRIDE <= spans.length; i += HIGHLIGHT_SPAN_STRIDE) {
    const startUtf16 = spans[i];
    const lenUtf16 = spans[i + 1];
    const roleId = spans[i + 2];
    result.push({
      startUtf16,
      lenUtf16,
      roleId,
      role: decodeRoleName(roleId),
      text: text.slice(startUtf16, startUtf16 + lenUtf16),
    });
  }
  return result;
}

export function sliceLineSpans(
  result: NativeHighlightDiffLinesResult,
  lineIndex: number,
): Uint32Array {
  if (lineIndex < 0 || lineIndex + 1 >= result.lineSpanOffsets.length) {
    return new Uint32Array(0);
  }
  const startTriple = result.lineSpanOffsets[lineIndex];
  const endTriple = result.lineSpanOffsets[lineIndex + 1];
  return result.spans.subarray(
    startTriple * HIGHLIGHT_SPAN_STRIDE,
    endTriple * HIGHLIGHT_SPAN_STRIDE,
  );
}
