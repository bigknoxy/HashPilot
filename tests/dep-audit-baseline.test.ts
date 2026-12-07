import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const ADVISORY_FLOORS: Record<string, string> = {
  "brace-expansion": "5.0.11",
  "cross-spawn": "7.1.0",
  handlebars: "4.7.10",
  tar: "8.0.0",
  undici: "7.30.1",
};

function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Lowest version a semver range such as "^8.0.0" or ">=7.30.1" admits.
function rangeMinimum(range: string): string | undefined {
  return range.match(/(\d+\.\d+\.\d+)/)?.[1];
}

// tar is bundled inside the `npm` package that semantic-release pulls in. The
// bundled copy shipped in that tarball is what runs; the override pins the
// lockfile entry so the advisory audit resolves, and the release job runs on
// Node 24, which satisfies tar 8's engines (node >= 22).
describe("dependency audit floors", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const lock = readFileSync(join(ROOT, "bun.lock"), "utf8");

  for (const [name, floor] of Object.entries(ADVISORY_FLOORS)) {
    test(`${name} stays at or above ${floor}`, () => {
      const range = manifest.overrides[name];
      expect(range).toBeDefined();
      const minimum = rangeMinimum(range);
      expect(minimum).toBeDefined();
      expect(compareVersions(minimum!, floor)).toBeGreaterThanOrEqual(0);

      // Every lock key for the package, top-level and nested (e.g. npm/undici).
      const entry = new RegExp(`^\\s+"(?:[^"]+/)?${escapeRe(name)}": \\["${escapeRe(name)}@(\\d+\\.\\d+\\.\\d+)`);
      const versions = lock
        .split("\n")
        .map((line) => line.match(entry)?.[1])
        .filter((version): version is string => version !== undefined);
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        expect(compareVersions(version, floor)).toBeGreaterThanOrEqual(0);
      }
    });
  }
});
