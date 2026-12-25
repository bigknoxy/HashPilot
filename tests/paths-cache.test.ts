import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import * as realFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * B94 — write-boundary and project-root caching.
 *
 * Count node:fs metadata calls by wrapping the module before paths/locking are
 * imported. Restore the real module at the end so other test files sharing the
 * Bun process are untouched.
 */
const counts = { existsSync: 0, realpathSync: 0 };

// Dynamic imports below load paths/locking *after* the mock is active.
import { mock } from "bun:test";

const realExists = realFs.existsSync;
const realRealpath = realFs.realpathSync;

mock.module("node:fs", () => ({
  ...realFs,
  existsSync: (p: any) => {
    counts.existsSync++;
    return realExists(p);
  },
  realpathSync: (p: any) => {
    counts.realpathSync++;
    return realRealpath(p);
  },
}));

const paths = await import("../src/core/paths");
const locking = await import("../src/core/locking");
const { assertWritable, configureWriteBoundary, resetWriteBoundary } = paths;
const { lockPathFor } = locking;

const TMP = join(import.meta.dir, ".hashpilot-test-tmp", `paths-cache-${process.pid}`);

beforeAll(() => {
  realFs.mkdirSync(join(TMP, "a"), { recursive: true });
  realFs.writeFileSync(join(TMP, "a", "one.txt"), "one\n");
  realFs.writeFileSync(join(TMP, "a", "two.txt"), "two\n");
});

afterAll(() => {
  resetWriteBoundary();
  realFs.rmSync(TMP, { recursive: true, force: true });
  mock.module("node:fs", () => realFs);
});

beforeEach(() => {
  resetWriteBoundary();
});

describe("write boundary caching (B94)", () => {
  test("second assertWritable resolves no deny targets; only the target itself", () => {
    configureWriteBoundary({ allowedRoots: [TMP] });
    const target = join(TMP, "a", "one.txt");
    // Warm caches.
    expect(assertWritable(target)).toContain("one.txt");
    counts.existsSync = 0;
    counts.realpathSync = 0;
    expect(assertWritable(target)).toContain("one.txt");
    // Target resolution itself still runs (≤2 exists/realpath), deny list + root skip.
    expect(counts.existsSync).toBeLessThanOrEqual(2);
    expect(counts.realpathSync).toBeLessThanOrEqual(2);
  });

  test("second lockPathFor for the same directory performs no root walk", () => {
    const a = lockPathFor(join(TMP, "a", "one.txt"));
    const b = lockPathFor(join(TMP, "a", "two.txt"));
    expect(a).not.toBe(b); // distinct targets still get distinct lock files
    counts.existsSync = 0;
    counts.realpathSync = 0;
    expect(lockPathFor(join(TMP, "a", "two.txt"))).toBe(b);
    expect(counts.existsSync).toBe(0);
    expect(counts.realpathSync).toBe(0);
  });

  test("resetWriteBoundary and configureWriteBoundary invalidate the caches", () => {
    configureWriteBoundary({ allowedRoots: [TMP] });
    const target = join(TMP, "a", "one.txt");
    assertWritable(target);
    resetWriteBoundary();
    configureWriteBoundary({ allowedRoots: [TMP] });
    counts.existsSync = 0;
    counts.realpathSync = 0;
    assertWritable(target);
    // Cache was cleared, so deny targets are resolved again on this call.
    expect(counts.realpathSync).toBeGreaterThan(2);
  });

  test("target resolution is still fresh: replacing a directory with an escape symlink is denied", () => {
    const outside = realFs.mkdtempSync(join(tmpdir(), `hp-outside-${process.pid}-`));
    const dir = join(TMP, "turn");
    realFs.mkdirSync(dir, { recursive: true });
    const file = join(dir, "x.txt");
    realFs.writeFileSync(file, "x");
    configureWriteBoundary({ allowedRoots: [TMP] });
    expect(assertWritable(file)).toContain("x.txt");
    // Replace the directory with a symlink escaping the allowed root.
    realFs.rmSync(dir, { recursive: true, force: true });
    realFs.symlinkSync(outside, dir);
    expect(() => assertWritable(file)).toThrow(paths.PathDeniedError);
    realFs.rmSync(dir, { recursive: true, force: true });
    realFs.rmSync(outside, { recursive: true, force: true });
  });
});
