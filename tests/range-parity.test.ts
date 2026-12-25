import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool } from "../src/mcp/server";
import { parseRange } from "../src/core/index";
import { parseRange as sharedParseRange } from "../src/commands/shared";
import { computeHash } from "../src/core/read";

let dir = "";
let file = "";
const CONTENT = "alpha\nbeta\ngamma\n";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hp-range-"));
  file = join(dir, "sample.txt");
  writeFileSync(file, CONTENT);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function replaceHash(range?: string) {
  const oldHash = range === "1" ? computeHash("alpha") : computeHash(CONTENT);
  return callTool("replace_hash", {
    file,
    oldHash,
    newContent: "X",
    ...(range === undefined ? {} : { range }),
    dryRun: true,
  });
}

describe("shared parseRange", () => {
  test("CLI and MCP use the same exported parser", () => {
    expect(parseRange).toBe(sharedParseRange);
    expect(parseRange("3:5")).toEqual({ range: { start: 3, end: 5 } });
    expect(parseRange("3")).toEqual({ range: { start: 3, end: 3 } });
    for (const bad of ["nope", "3:", "0", "5:2", "", "1.5", "-1"]) {
      expect("error" in parseRange(bad)).toBe(true);
    }
  });
});

describe("MCP range validation", () => {
  for (const bad of ["nope", "3:", "0", "5:2", "", "-1"]) {
    test(`replace_hash rejects range ${JSON.stringify(bad)} as INVALID_ARGUMENT`, async () => {
      const r = (await replaceHash(bad)) as any;
      expect(r.isError).toBe(true);
      const err = r.structuredContent.error;
      expect(err.code).toBe("INVALID_ARGUMENT");
      expect(err.message).toContain("Invalid");
    });
  }

  test("omitting range still means a whole-file anchor", async () => {
    const r = (await replaceHash()) as any;
    expect(r.isError).toBe(false);
    const r2 = (await replaceHash("1")) as any;
    expect(r2.isError).toBe(false);
  });

  test("route_edit also rejects malformed range", async () => {
    const r = (await callTool("route_edit", {
      file,
      operation: "replace-hash",
      oldHash: computeHash(CONTENT),
      newContent: "X",
      range: "nope",
      dryRun: true,
    })) as any;
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error.code).toBe("INVALID_ARGUMENT");
  });
});
