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

describe("dependency audit floors", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const lock = readFileSync(join(ROOT, "bun.lock"), "utf8");

  for (const [name, floor] of Object.entries(ADVISORY_FLOORS)) {
    test(`${name} stays at or above ${floor}`, () => {
      expect(manifest.overrides[name]).toBeDefined();
      const lockName = name === "tar" ? "npm/tar" : name;
      const lockEntry = lock.split("\n").find((line) => line.startsWith(`    "${lockName}": ["${name}@`));
      const lockedVersion = lockEntry?.match(/@(\d+\.\d+\.\d+)/)?.[1];
      expect(lockedVersion).toBeDefined();
      expect(compareVersions(lockedVersion!, floor)).toBeGreaterThanOrEqual(0);
    });
  }
});
