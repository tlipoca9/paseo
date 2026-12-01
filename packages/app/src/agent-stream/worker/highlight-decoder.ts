import type { HighlightToken } from "@getpaseo/highlight";

type NativeHighlightStyle = NonNullable<HighlightToken["style"]>;

/**
 * Mirrors `@getpaseo/native-engine`'s compact role table (`HIGHLIGHT_ROLE_TABLE`) without
 * importing Node-only N-API loaders into browser/Worker bundles.
 */
export const NATIVE_HIGHLIGHT_ROLE_TABLE: readonly (NativeHighlightStyle | null)[] = [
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

export const NATIVE_HIGHLIGHT_SPAN_STRIDE = 3;

export interface NativeHighlightDecodeInput {
  readonly code: string;
  /** Compact triples `[startUtf16, lenUtf16, roleId, ...]` matching native syntect output. */
  readonly spans: Uint32Array;
  /** Optional per-line triple start offsets (`length === lines.length + 1`). */
  readonly lineSpanOffsets?: Uint32Array;
}

export function decodeNativeHighlightRole(roleId: number): NativeHighlightStyle | null {
  if (roleId <= 0 || roleId >= NATIVE_HIGHLIGHT_ROLE_TABLE.length) {
    return null;
  }
  return NATIVE_HIGHLIGHT_ROLE_TABLE[roleId] ?? null;
}

function decodeLineSpans(lineText: string, spans: Uint32Array): HighlightToken[] {
  if (lineText.length === 0) {
    return [];
  }
  if (spans.length < NATIVE_HIGHLIGHT_SPAN_STRIDE) {
    return [{ text: lineText, style: null }];
  }

  const tokens: HighlightToken[] = [];
  let cursor = 0;

  for (
    let offset = 0;
    offset + NATIVE_HIGHLIGHT_SPAN_STRIDE <= spans.length;
    offset += NATIVE_HIGHLIGHT_SPAN_STRIDE
  ) {
    const rawStart = spans[offset] ?? 0;
    const rawLen = spans[offset + 1] ?? 0;
    const roleId = spans[offset + 2] ?? 0;

    if (rawLen === 0) continue;
    const start = Math.max(cursor, Math.min(rawStart, lineText.length));
    const end = Math.min(rawStart + rawLen, lineText.length);
    if (end <= start) continue;

    if (start > cursor) {
      tokens.push({ text: lineText.slice(cursor, start), style: null });
    }
    const style = decodeNativeHighlightRole(roleId);
    const segment = lineText.slice(start, end);
    const prev = tokens.at(-1);
    if (prev && prev.style === style) {
      tokens[tokens.length - 1] = { text: prev.text + segment, style };
    } else {
      tokens.push({ text: segment, style });
    }
    cursor = end;
  }

  if (cursor < lineText.length) {
    const trailing = lineText.slice(cursor);
    const prev = tokens.at(-1);
    if (prev && prev.style === null) {
      tokens[tokens.length - 1] = { text: prev.text + trailing, style: null };
    } else {
      tokens.push({ text: trailing, style: null });
    }
  }

  return tokens;
}

function pushToken(
  tokens: HighlightToken[],
  text: string,
  style: NativeHighlightStyle | null,
): void {
  const prev = tokens.at(-1);
  if (prev && prev.style === style) {
    tokens[tokens.length - 1] = { text: prev.text + text, style };
  } else {
    tokens.push({ text, style });
  }
}

function decodeLineIndexedSpans(
  lines: readonly string[],
  spans: Uint32Array,
  lineSpanOffsets: Uint32Array,
): HighlightToken[][] {
  const result: HighlightToken[][] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const startTriple = lineSpanOffsets[lineIndex] ?? 0;
    const endTriple = lineSpanOffsets[lineIndex + 1] ?? startTriple;
    const lineSpans =
      endTriple > startTriple
        ? spans.subarray(
            startTriple * NATIVE_HIGHLIGHT_SPAN_STRIDE,
            endTriple * NATIVE_HIGHLIGHT_SPAN_STRIDE,
          )
        : new Uint32Array(0);
    result.push(decodeLineSpans(lines[lineIndex] ?? "", lineSpans));
  }
  return result;
}

function decodeDocumentLine(
  lineText: string,
  docLineStart: number,
  spans: Uint32Array,
  initialSpanOffset: number,
): { tokens: HighlightToken[]; nextSpanOffset: number } {
  const docLineEnd = docLineStart + lineText.length;
  const tokens: HighlightToken[] = [];
  let cursor = docLineStart;
  let spanOffset = initialSpanOffset;

  while (spanOffset + NATIVE_HIGHLIGHT_SPAN_STRIDE <= spans.length) {
    const rawStart = spans[spanOffset] ?? 0;
    const rawLen = spans[spanOffset + 1] ?? 0;
    const roleId = spans[spanOffset + 2] ?? 0;
    const rawEnd = rawStart + rawLen;

    if (rawEnd <= docLineStart || rawLen === 0) {
      spanOffset += NATIVE_HIGHLIGHT_SPAN_STRIDE;
      continue;
    }
    if (rawStart >= docLineEnd) {
      break;
    }

    const clippedStart = Math.max(cursor, rawStart);
    const clippedEnd = Math.min(docLineEnd, rawEnd);
    if (clippedStart > cursor) {
      pushToken(tokens, lineText.slice(cursor - docLineStart, clippedStart - docLineStart), null);
    }
    if (clippedEnd > clippedStart) {
      pushToken(
        tokens,
        lineText.slice(clippedStart - docLineStart, clippedEnd - docLineStart),
        decodeNativeHighlightRole(roleId),
      );
      cursor = clippedEnd;
    }
    if (rawEnd <= docLineEnd) {
      spanOffset += NATIVE_HIGHLIGHT_SPAN_STRIDE;
    } else {
      break;
    }
  }

  if (cursor < docLineEnd) {
    pushToken(tokens, lineText.slice(cursor - docLineStart), null);
  }
  return { tokens, nextSpanOffset: spanOffset };
}

/**
 * Decodes compact `[startUtf16, lenUtf16, roleId]` highlight triples into per-line
 * `HighlightToken[][]` ready for renderer consumption.
 *
 * Supports both:
 * - Line-indexed payloads (`lineSpanOffsets` present): spans use line-relative UTF-16 offsets.
 * - Whole-file payloads (`lineSpanOffsets` omitted): spans use document-relative UTF-16 offsets.
 */
export function decodeNativeHighlightSpans(input: NativeHighlightDecodeInput): HighlightToken[][] {
  const { code, spans, lineSpanOffsets } = input;
  const lines = code.split("\n");

  if (lineSpanOffsets && lineSpanOffsets.length >= lines.length + 1) {
    return decodeLineIndexedSpans(lines, spans, lineSpanOffsets);
  }

  const result: HighlightToken[][] = [];
  let docLineStart = 0;
  let spanOffset = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineText = lines[lineIndex] ?? "";
    const decoded = decodeDocumentLine(lineText, docLineStart, spans, spanOffset);
    result.push(decoded.tokens);
    spanOffset = decoded.nextSpanOffset;
    docLineStart += lineText.length + 1;
  }

  return result;
}
