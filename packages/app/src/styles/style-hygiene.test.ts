import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { list, parse, type AnyNode } from "postcss";
import * as ts from "typescript";
import { expect, it } from "vitest";

const src = path.resolve(__dirname, "..");
const production = (file: string) =>
  /\.(tsx?|css)$/.test(file) && !/\.(test|spec|gen)\.tsx?$/.test(file);
const files = [
  ...["styles", "appearance", "plugins"].flatMap((dir) =>
    readdirSync(path.join(src, dir), { recursive: true, encoding: "utf8" })
      .filter(production)
      .map((file) => path.join(dir, file)),
  ),
  "screens/workspace/bottom-activity-sheet.tsx",
  "components/sidebar/desktop-icon-rail.tsx",
  ...readdirSync(path.join(src, "components/ui"))
    .filter(
      (file) =>
        production(file) &&
        /^(button|segmented-control|control-geometry|icon-button-chrome|shortcut)\./.test(file),
    )
    .map((file) => path.join("components/ui", file)),
];

function transitionsAll(value: string) {
  const normalized = value.trim().replace(/^\[|\]$/g, "");
  return list.comma(normalized).some((entry) => {
    const transition = entry.trim().replace(/^["'`]|["'`]$/g, "");
    if (!transition) return false;
    // A duration and easing alone imply transition-property: all.
    const words = list.space(transition);
    return (
      words.some((word) => word.toLowerCase() === "all") ||
      words.every((word) =>
        /^(?:[.\d]+m?s|ease(?:-in|-out|-in-out)?|linear|step-start|step-end|allow-discrete|normal|(?:cubic-bezier|linear|steps)\(.*\))$/i.test(
          word,
        ),
      )
    );
  });
}

function unquote(value: string) {
  return value.trim().replace(/^["'`]|["'`]$/g, "").trim();
}

function disabledStateForBranch(condition: string, branch: boolean): string {
  if (!/disabled/i.test(condition)) return condition;
  const negated = /^\s*!/.test(condition);
  return branch !== negated ? "disabled" : "";
}

function violation(prop: string, value: string, state: string) {
  const cleanValue = unquote(value);
  if (prop.endsWith("backdrop-filter") && /\bblur\s*\(/i.test(cleanValue)) return "backdrop blur";
  if (prop === "filter" && /\bbrightness\s*\(/i.test(cleanValue)) return "brightness";
  if (/^transition(-property)?$/.test(prop) && transitionsAll(value)) return "transition all";
  if (
    prop === "will-change" &&
    cleanValue.toLowerCase() !== "auto" &&
    !/:hover|:active|:focus-visible|\[data-(?:animating|dragging)(?:=(?:"true"|'true'|true))?\]|(?<!-)\b(is)?(animating|dragging|hovered|pressed)\b/i.test(
      state,
    )
  ) {
    return "unguarded will-change";
  }
  if (
    prop === "opacity" &&
    /disabled/i.test(state) &&
    /(?:^|[^\d.])0?\.[1-6]\d*|opacity\[[1-6]0\]/.test(cleanValue)
  )
    return "disabled opacity";
  if (
    /^outline(?:-color|-width)?$/.test(prop) &&
    /:focus(?![-\w])/.test(state) &&
    !/^(?:none|0(?:px)?|transparent)\b/i.test(cleanValue)
  )
    return "pointer focus outline";
}

function scan(file: string, source: string) {
  const errors: string[] = [];
  function check(prop: string, value: string, state: string, line: number) {
    const reason = violation(prop, value, state);
    if (reason) errors.push(`${file}:${line} ${reason}`);
  }
  function css(text: string, offset: number) {
    parse(text).walkDecls((decl) => {
      let selectors = [""];
      for (let parent: AnyNode | undefined = decl.parent; parent; parent = parent.parent) {
        if (parent.type !== "rule") continue;
        const group = parent.selectors;
        selectors = selectors.flatMap((child) =>
          group.map((selector) => selector.replace(/:not\([^)]*\)/g, "") + " " + child),
        );
      }
      for (const selector of selectors) {
        check(decl.prop, decl.value, selector, offset + (decl.source?.start?.line ?? 1));
      }
    });
  }
  if (file.endsWith(".css")) {
    css(source, 0);
    return errors;
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function checkPropExpr(prop: string, expr: ts.Expression, state: string, line: number) {
    if (ts.isParenthesizedExpression(expr)) {
      checkPropExpr(prop, expr.expression, state, line);
      return;
    }
    if (ts.isConditionalExpression(expr)) {
      const cond = expr.condition.getText();
      checkPropExpr(prop, expr.whenTrue, `${state} ${disabledStateForBranch(cond, true)}`, line);
      checkPropExpr(prop, expr.whenFalse, `${state} ${disabledStateForBranch(cond, false)}`, line);
      return;
    }
    check(prop, expr.getText(), state, line);
  }
  function visit(node: ts.Node, state: string) {
    const line = () => tree.getLineAndCharacterOfPosition(node.getStart()).line;
    if (ts.isPropertyAssignment(node)) {
      const key = node.name.getText().replace(/["']/g, "");
      const prop = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      checkPropExpr(prop, node.initializer, state, line() + 1);
      state += " " + key;
    }
    if (ts.isVariableDeclaration(node)) state += " " + node.name.getText();
    if (ts.isConditionalExpression(node)) {
      const cond = node.condition.getText();
      visit(node.condition, state);
      visit(node.whenTrue, `${state} ${disabledStateForBranch(cond, true)}`);
      visit(node.whenFalse, `${state} ${disabledStateForBranch(cond, false)}`);
      return;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      state += " " + node.left.getText();
    }
    if (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) {
      const text = ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map((span) => "value" + span.literal.text).join("")
        : node.text;
      if (/\{[^{}]*[\w-]+\s*:/.test(text)) css(text, line());
    }
    ts.forEachChild(node, (child) => visit(child, state));
  }
  visit(tree, "");
  return errors;
}

it("keeps fork-owned control styles matte and keyboard focus distinct", () => {
  expect(files).toContain("styles/paseo-ui.css");
  expect(files.flatMap((file) => scan(file, readFileSync(path.join(src, file), "utf8")))).toEqual(
    [],
  );
});

it.each([
  ["sample.css", ".a { backdrop-filter: blur(8px) }"],
  ["sample.css", ".a { transition: all 100ms }"],
  ["sample.css", ".a { transition: ALL 120ms }"],
  ["sample.css", ".a { will-change: transform }"],
  ["sample.css", ".a:not(:hover) { will-change: opacity }"],
  ["sample.css", "[data-animating=false] { will-change: transform }"],
  ["sample.css", ".a:hover, .b { will-change: transform }"],
  ["sample.css", ".a { transition: opacity 1s, 100ms ease-in }"],
  ["sample.css", ".a:disabled { opacity: 0.5 }"],
  ["sample.ts", "const styles = { buttonDisabled: { opacity: theme.opacity[50] } }"],
  ["sample.tsx", "const x = { opacity: disabled ? 0.4 : 1 }"],
  ["sample.tsx", "const x = { transitionProperty: ['all'] }"],
  ["sample.ts", "const css = `.a:focus { outline: 2px solid var(--paseo-ring) }`"],
  ["sample.ts", "const x = {filter: 'brightness(1.1)'}"],
])("catches prohibited styles in %s (%s)", (file, source) => {
  expect(scan(file, source)).toHaveLength(1);
});

it("allows transient and decorative styles and neutral pointer focus", () => {
  expect(
    scan(
      "sample.css",
      `
    .a:hover { will-change: transform }
    .a[data-animating="true"] { will-change: transform }
    .a:focus { border-color: var(--paseo-border-strong); outline: none }
    .a:focus-visible { outline: 2px solid var(--paseo-ring) }
    @keyframes enter { from { opacity: .5 } }
  `,
    ),
  ).toEqual([]);
  expect(
    scan(
      "sample.tsx",
      `
    const a = { willChange: "auto" };
    const b = { opacity: disabled ? 1 : 0.4 };
  `,
    ),
  ).toEqual([]);
});
