import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

function run(args: string[], cwd = ROOT) {
  const res = spawnSync("bun", ["run", CLI, ...args], {
    encoding: "utf8",
    cwd,
    env: { ...process.env, HASHPILOT_TELEMETRY: "0" },
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

const dir = mkdtempSync(join(tmpdir(), "hp-text-renderer-"));
const sample = join(dir, "sample.ts");
writeFileSync(sample, "const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\nconst five = 5;\nconst six = 6;\n");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("text renderers emit real data (#133)", () => {
  test("ast capabilities lists every language instead of placeholder indices", () => {
    const r = run(["--format", "text", "ast", "capabilities"]);
    expect(r.code).toBe(0);
    // Previously fell through to the generic dump: "0: ... 1: ... ..." with
    // no language named at all.
    expect(r.stdout).toContain("typescript");
    expect(r.stdout).toContain("python");
    expect(r.stdout).toMatch(/6 language/);
    expect(r.stdout).not.toMatch(/^\s*\d+: \.\.\.$/m);
  });

  test("read-many reports the real line count and shows the file head", () => {
    const r = run(["--format", "text", "read-many", sample]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("sample.ts: 6 lines");
    expect(r.stdout).not.toContain("undefined lines");
    expect(r.stdout).toContain("const one");
  });

  test("read-hash still prints its single target line and hash", () => {
    const r = run(["--format", "text", "read-hash", sample, "2"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("sample.ts: 1 line");
    expect(r.stdout).toContain("const two");
  });
});