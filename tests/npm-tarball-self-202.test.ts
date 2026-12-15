import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * #202 — the packaging smoke's npm-path scenario installed `@latest` from the
 * public registry. On an unpublished branch that resolves to the previous
 * release, so CI could go green while validating code the branch had not
 * shipped — the exact gap that let v4.8.2's install-path break reach npm.
 *
 * The fix has two parts: a guard that compares the installed manifest version
 * against the branch version, and a smoke section that packs the current tree
 * and installs that tarball instead of `@latest`. These tests exercise the
 * guard against real directories and check that the smoke actually wires it
 * into a packed-tarball install.
 */
const REPO_ROOT = join(import.meta.dir, "..");
const SMOKE = readFileSync(join(REPO_ROOT, "tests", "smoke.sh"), "utf8");
const GUARD = join(REPO_ROOT, "tests", "lib", "install-version-guard.sh");

function runGuard(installedDir: string, expected: string) {
  return Bun.spawnSync(
    ["bash", "-c", `. "${GUARD}"; assert_installed_version_matches "${installedDir}" "${expected}"`],
    { stderr: "pipe" },
  );
}

function withInstalled(
  files: Record<string, string>,
  fn: (installedDir: string) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "hashpilot-guard-"));
  const installedDir = join(root, "node_modules/@bigknoxy/hashpilot");
  mkdirSync(installedDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(installedDir, name), content);
  }
  try {
    fn(installedDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("#202 — installed-version guard", () => {
  it("passes when the installed version equals the branch version", () => {
    withInstalled({ "package.json": JSON.stringify({ version: "4.8.12" }) }, (installedDir) => {
      const r = runGuard(installedDir, "4.8.12");
      expect(r.exitCode).toBe(0);
    });
  });

  it("fails on mismatch, naming both versions and the wrong-release cause", () => {
    withInstalled({ "package.json": JSON.stringify({ version: "4.8.4" }) }, (installedDir) => {
      const r = runGuard(installedDir, "4.8.5");
      expect(r.exitCode).not.toBe(0);
      const stderr = r.stderr.toString();
      expect(stderr).toContain("4.8.4");
      expect(stderr).toContain("4.8.5");
      expect(stderr).toContain("wrong release");
    });
  });

  it("reads the top-level version, not one nested under dependencies", () => {
    withInstalled(
      {
        "package.json": JSON.stringify({
          version: "4.8.4",
          dependencies: { a: { version: "9.9.9" } },
        }),
      },
      (installedDir) => {
        const r = runGuard(installedDir, "4.8.4");
        expect(r.exitCode).toBe(0);
        expect(r.stderr.toString()).not.toContain("9.9.9");
      },
    );
  });

  it("fails when the install produced no package.json at all", () => {
    const root = mkdtempSync(join(tmpdir(), "hashpilot-guard-empty-"));
    const installedDir = join(root, "node_modules/@bigknoxy/hashpilot");
    mkdirSync(installedDir, { recursive: true });
    try {
      const r = runGuard(installedDir, "4.8.12");
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("no package.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when the install manifest is unreadable", () => {
    withInstalled({ "package.json": "{ not json at all" }, (installedDir) => {
      const r = runGuard(installedDir, "4.8.12");
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("unreadable");
    });
  });
});

describe("#202 — smoke wires the branch tarball, not @latest", () => {
  const start = SMOKE.indexOf("# ── 0d. Branch tarball self-check");
  const end = SMOKE.indexOf("# ── 1. Language detection");

  it("has a dedicated section that packs the current tree", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = SMOKE.slice(start, end);
    // An actual `npm pack` invocation, not a prose mention in a comment.
    expect(section).toMatch(/=\s*\$\(cd "\$REPO_ROOT" && npm pack\b/);
  });

  it("runs the installed version through the version guard", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = SMOKE.slice(start, end);
    expect(section).toMatch(/assert_installed_version_matches[^\n]*"\$PKG_VERSION"/);
    // Sourcing the guard is not the same as calling it; require an actual
    // invocation line, not just the definition or a comment.
    const calls = section
      .split("\n")
      .filter((l) => l.includes("assert_installed_version_matches") && !l.trimStart().startsWith("#"));
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it("does not install the npm-path scenario from the public registry", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = SMOKE.slice(start, end);
    expect(section).not.toMatch(/registry\.npmjs\.org/);
  });
});