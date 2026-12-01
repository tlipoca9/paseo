import { describe, expect, it } from "vitest";
import {
  decodeRoleName,
  decodeSpansForText,
  HIGHLIGHT_ROLE_TABLE,
  HIGHLIGHT_SPAN_STRIDE,
  sliceLineSpans,
} from "./highlight.js";
import { NativeWorkspaceEngine } from "./workspace-engine.js";

const isMacArm64 = process.platform === "darwin" && process.arch === "arm64";

function assertValidUtf16Spans(text: string, spans: Uint32Array): void {
  expect(spans.length % HIGHLIGHT_SPAN_STRIDE).toBe(0);
  let prevEnd = 0;
  for (let i = 0; i < spans.length; i += HIGHLIGHT_SPAN_STRIDE) {
    const startUtf16 = spans[i];
    const lenUtf16 = spans[i + 1];
    const roleId = spans[i + 2];

    expect(lenUtf16).toBeGreaterThan(0);
    expect(startUtf16).toBeGreaterThanOrEqual(prevEnd);
    expect(startUtf16 + lenUtf16).toBeLessThanOrEqual(text.length);
    expect(roleId).toBeGreaterThanOrEqual(1);
    expect(roleId).toBeLessThan(HIGHLIGHT_ROLE_TABLE.length);
    expect(decodeRoleName(roleId)).not.toBeNull();
    prevEnd = startUtf16 + lenUtf16;
  }
}

describe.skipIf(!isMacArm64)("NativeWorkspaceEngine syntect UTF-16 highlighting", () => {
  it("highlights whole files across multiple languages into compact [startUtf16, lenUtf16, roleId] Uint32Array spans", async () => {
    const engine = new NativeWorkspaceEngine();
    try {
      const cases = [
        {
          filePath: "src/app.ts",
          content: "export function greet(name: string): number {\n  // hello\n  return 42;\n}\n",
          expectedTokens: [
            { text: "function", role: "keyword" },
            { text: "// hello", role: "comment" },
            { text: "42", role: "number" },
          ],
        },
        {
          filePath: "src/lib.rs",
          content: "pub fn add(a: u32, b: u32) -> u32 {\n    /* sum */\n    a + b\n}\n",
          expectedTokens: [
            { text: "fn", role: "keyword" },
            { text: "/* sum */", role: "comment" },
          ],
        },
        {
          filePath: "script.py",
          content: 'def compute(x):\n    # note\n    return "ok"\n',
          expectedTokens: [
            { text: "def", role: "keyword" },
            { text: "# note", role: "comment" },
            { text: '"ok"', role: "string" },
          ],
        },
        {
          filePath: "config.json",
          content: '{"enabled": true, "count": 123, "name": "paseo"}\n',
          expectedTokens: [
            { text: "true", role: "literal" },
            { text: "123", role: "number" },
          ],
        },
        {
          filePath: "README.md",
          content: "# Heading Title\n\nSee [Paseo](https://paseo.sh)\n",
          expectedTokens: [{ text: "Heading Title", role: "heading" }],
        },
      ];

      for (const sample of cases) {
        const result = await engine.highlightFile({
          filePath: sample.filePath,
          content: sample.content,
        });

        expect(result.language).not.toBeNull();
        expect(result.spans).toBeInstanceOf(Uint32Array);
        expect(result.spans.length).toBeGreaterThan(0);
        assertValidUtf16Spans(sample.content, result.spans);

        const decoded = decodeSpansForText(sample.content, result.spans);
        for (const expected of sample.expectedTokens) {
          const found = decoded.some(
            (span) => span.text.includes(expected.text) && span.role === expected.role,
          );
          expect(
            found,
            `Expected token containing ${JSON.stringify(expected.text)} with role "${expected.role}" in ${sample.filePath}; got ${JSON.stringify(decoded)}`,
          ).toBe(true);
        }
      }
    } finally {
      await engine.close();
    }
  });

  it("computes exact UTF-16 code-unit offsets across CJK characters and Emoji surrogate pairs", async () => {
    const engine = new NativeWorkspaceEngine();
    try {
      // Contains 3-byte UTF-8 CJK (1 UTF-16 unit each), 4-byte UTF-8 Emoji (2 UTF-16 units each),
      // and a ZWJ family emoji sequence (👨‍👩‍👧‍👦 = 11 UTF-16 code units, 25 UTF-8 bytes).
      const line1 = 'const greeting = "你好 🚀 👨‍👩‍👧‍👦 world"; // 注释 🎉';
      const line2 = "const count = 9001; // 第二行 🔥";
      const source = `${line1}\n${line2}\n`;

      const fileResult = await engine.highlightFile({
        filePath: "unicode.ts",
        content: source,
      });

      assertValidUtf16Spans(source, fileResult.spans);
      const fileDecoded = decodeSpansForText(source, fileResult.spans);

      // Verify comment after emoji on line 1 slices cleanly at exact JS UTF-16 indices.
      const line1CommentStart = source.indexOf("// 注释 🎉");
      const line1CommentSpan = fileDecoded.find(
        (span) => span.role === "comment" && span.startUtf16 === line1CommentStart,
      );
      expect(line1CommentSpan).toBeDefined();
      expect(line1CommentSpan?.text).toBe("// 注释 🎉");

      // Verify number and comment on line 2 (cumulative UTF-16 offset after multi-byte line 1!).
      const numberStart = source.indexOf("9001");
      const numberSpan = fileDecoded.find((span) => span.startUtf16 === numberStart);
      expect(numberSpan).toEqual({
        startUtf16: numberStart,
        lenUtf16: 4,
        roleId: HIGHLIGHT_ROLE_TABLE.indexOf("number"),
        role: "number",
        text: "9001",
      });

      const line2CommentStart = source.indexOf("// 第二行 🔥");
      const line2CommentSpan = fileDecoded.find(
        (span) => span.role === "comment" && span.startUtf16 === line2CommentStart,
      );
      expect(line2CommentSpan?.text).toBe("// 第二行 🔥");

      // Verify diff-line batch highlighting returns line-relative UTF-16 offsets.
      const diffResult = await engine.highlightDiffLines({
        filePath: "unicode.ts",
        lines: [line1, line2],
      });

      expect(diffResult.spans).toBeInstanceOf(Uint32Array);
      expect(diffResult.lineSpanOffsets).toBeInstanceOf(Uint32Array);
      expect(diffResult.lineSpanOffsets.length).toBe(3);

      const spansLine0 = sliceLineSpans(diffResult, 0);
      const spansLine1 = sliceLineSpans(diffResult, 1);
      assertValidUtf16Spans(line1, spansLine0);
      assertValidUtf16Spans(line2, spansLine1);

      const decodedLine0 = decodeSpansForText(line1, spansLine0);
      const decodedLine1 = decodeSpansForText(line2, spansLine1);

      const relLine1CommentStart = line1.indexOf("// 注释 🎉");
      expect(decodedLine0.find((span) => span.startUtf16 === relLine1CommentStart)?.text).toBe(
        "// 注释 🎉",
      );

      const relLine2NumStart = line2.indexOf("9001");
      expect(decodedLine1.find((span) => span.startUtf16 === relLine2NumStart)).toEqual({
        startUtf16: relLine2NumStart,
        lenUtf16: 4,
        roleId: HIGHLIGHT_ROLE_TABLE.indexOf("number"),
        role: "number",
        text: "9001",
      });
    } finally {
      await engine.close();
    }
  });

  it("preserves multi-line syntax state when highlighting diff lines with fullContent and lineNumbers", async () => {
    const engine = new NativeWorkspaceEngine();
    try {
      const lines = ["/*", " * 块注释里的 const x = 42; 🚀", " */", "const realValue = 77;"];
      const fullContent = `${lines.join("\n")}\n`;

      const result = await engine.highlightDiffLines({
        filePath: "multiline.ts",
        fullContent,
        lines: [lines[1], lines[3]],
        lineNumbers: [1, 3],
      });

      expect(result.lineSpanOffsets.length).toBe(3);

      // Line index 1 is inside a block comment, so `const` / `42` must highlight as comment, not keyword/number.
      const line1Spans = decodeSpansForText(lines[1], sliceLineSpans(result, 0));
      expect(line1Spans.length).toBeGreaterThan(0);
      expect(line1Spans.every((span) => span.role === "comment")).toBe(true);

      // Line index 3 is after `*/`, so `77` must highlight as number.
      const line3Spans = decodeSpansForText(lines[3], sliceLineSpans(result, 1));
      const numSpan = line3Spans.find((span) => span.text === "77");
      expect(numSpan?.role).toBe("number");

      // Plain text / unknown extension returns null language and empty spans cleanly.
      const plain = await engine.highlightFile({
        filePath: "notes.unknownext",
        content: "plain text line\n",
      });
      expect(plain.language).toBeNull();
      expect(plain.spans).toEqual(new Uint32Array(0));
    } finally {
      await engine.close();
    }
  });
});
