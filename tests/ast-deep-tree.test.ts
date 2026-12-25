/**
 * AST walks on deeply nested but valid trees (#239).
 *
 * The edit operations used recursive tree walks, so a pathologically deep
 * (yet valid) expression overflowed the call stack and surfaced as
 * INTERNAL_ERROR / exit 70. All walks are iterative now with traversal order
 * and early-exit semantics preserved.
 */
import { describe, expect, test } from "bun:test";
import {
  firstParseError,
  insertAfterSymbol,
  insertBeforeSymbol,
  renameSymbol,
  replaceBody,
} from "../src/core/ast-edit";

const DEPTH = 50_000;
const DEEP_EXPR = "(".repeat(DEPTH) + "1" + ")".repeat(DEPTH);
const DEEP_WITH_TARGET =
  `let deep = ${DEEP_EXPR};\n` +
  `function target() {\n` +
  `  return 1;\n` +
  `}\n`;

describe("deep valid trees (50k nesting)", () => {
  test("renameSymbol does not overflow and renames the binding", () => {
    const source = `let x = ${DEEP_EXPR};\n`;
    const result = renameSymbol(source, "deep.ts", "x", "y");
    expect(result.success).toBe(true);
    expect(result.changes).toBe(1);
    expect(result.newSource).toBe(`let y = ${DEEP_EXPR};\n`);
  });

  test("replaceBody walks past the deep expression and replaces the target body", () => {
    const result = replaceBody(DEEP_WITH_TARGET, "deep.ts", "target", "return 2;");
    expect(result.success).toBe(true);
    expect(result.changes).toBe(1);
    expect(result.newSource).toBe(
      `let deep = ${DEEP_EXPR};\n` +
        `function target() {\n` +
        `  return 2;\n` +
        `}\n`,
    );
  });

  test("insertBeforeSymbol finds the anchor after the deep expression", () => {
    const result = insertBeforeSymbol(DEEP_WITH_TARGET, "deep.ts", "target", "const z = 1;");
    expect(result.success).toBe(true);
    expect(result.changes).toBe(1);
    expect(result.newSource).toBe(
      `let deep = ${DEEP_EXPR};\n` +
        `const z = 1;\n` +
        `function target() {\n` +
        `  return 1;\n` +
        `}\n`,
    );
  });

  test("insertAfterSymbol finds the anchor after the deep expression", () => {
    const result = insertAfterSymbol(DEEP_WITH_TARGET, "deep.ts", "target", "const z = 1;");
    expect(result.success).toBe(true);
    expect(result.changes).toBe(1);
    expect(result.newSource).toBe(
      `let deep = ${DEEP_EXPR};\n` +
        `function target() {\n` +
        `  return 1;\n` +
        `}\n` +
        `const z = 1;\n`,
    );
  });

  test("firstParseError returns null on a deep valid tree", () => {
    const source = `let x = ${DEEP_EXPR};\n`;
    expect(firstParseError(source, "deep.ts")).toBeNull();
  });

  test("firstParseError reports the error in a deep broken tree without overflowing", () => {
    const source = `let x = ${DEEP_EXPR} + ;\n`;
    const issue = firstParseError(source, "deep.ts");
    expect(issue).not.toBeNull();
    expect(issue!.line).toBe(1);
    expect(issue!.nodeType).toBe("ERROR");
  });
});
