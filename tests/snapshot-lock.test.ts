import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  recordSnapshot,
  readIndex,
  lastSnapshotIndexSkipped,
  listChangeSets,
  pruneSnapshots,
  configureSnapshots,
  resetSnapshots,
  setCurrentChangeSet,
  snapshotRoot,
  sha256,
} from "../src/core/snapshot";
import { safeWrite, configureWriteBoundary, resetWriteBoundary } from "../src/core/paths";

let dir = "";
let home = "";
let priorHome: string | undefined;

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");

function indexFile(): string {
  return join(snapshotRoot(), "index.jsonl");
}
function lockFile(): string {
  return join(snapshotRoot(), "index.lock");
}
function objectsDir(): string {
  return join(snapshotRoot(), "objects");
}
function validRecord(id: string, overrides: Record<string, unknown> = {}) {
  return {
    changeSetId: id,
    timestamp: new Date().toISOString(),
    file: join(dir, `${id}.txt`),
    beforeHash: null,
    afterHash: sha256("new"),
    ...overrides,
  };
}
function writeIndex(lines: string[]): void {
  mkdirSync(snapshotRoot(), { recursive: true, mode: 0o700 });
  writeFileSync(indexFile(), lines.join("\n") + (lines.length ? "\n" : ""), { mode: 0o600 });
}
function writeLiveLock(nonce = "foreign"): void {
  mkdirSync(snapshotRoot(), { recursive: true, mode: 0o700 });
  writeFileSync(
    lockFile(),
    JSON.stringify({ pid: process.pid, nonce, ts: Date.now() }),
    { mode: 0o600 },
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hashpilot-snaplock-"));
  home = mkdtempSync(join(tmpdir(), "hashpilot-snaplock-home-"));
  priorHome = process.env.HOME;
  process.env.HOME = home;
  resetSnapshots();
  resetWriteBoundary();
  configureWriteBoundary({ allowOutsideRoot: true, quiet: true });
});

afterEach(() => {
  setCurrentChangeSet(null);
  resetSnapshots();
  resetWriteBoundary();
  if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("snapshot index corruption reporting", () => {
  test("readIndex counts malformed lines", () => {
    writeIndex([JSON.stringify(validRecord("cs-1")), "{corrupt line"]);

    expect(readIndex()).toHaveLength(1);
    expect(lastSnapshotIndexSkipped()).toBe(1);

    // A fresh read resets the count, and non-object / schema-invalid JSON is
    // skipped and counted too.
    writeIndex([
      JSON.stringify(validRecord("cs-1")),
      '"string"',
      "{}",
      JSON.stringify({ changeSetId: "missing-fields" }),
      JSON.stringify(validRecord("cs-2", { afterHash: 123 })),
    ]);
    expect(readIndex()).toHaveLength(1);
    expect(lastSnapshotIndexSkipped()).toBe(4);

    // A clean index resets the counter to zero.
    writeIndex([JSON.stringify(validRecord("cs-1"))]);
    expect(readIndex()).toHaveLength(1);
    expect(lastSnapshotIndexSkipped()).toBe(0);
  });

  test("CLI changesets warns on corrupt snapshot index", () => {
    writeIndex([JSON.stringify(validRecord("cs-1")), "{corrupt line"]);

    const res = spawnSync("bun", ["run", CLI, "--format", "json", "changesets"], {
      cwd: dir,
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    const envelope = JSON.parse(res.stdout);
    expect(envelope.data.changeSets).toHaveLength(1);
    const warning = envelope.warnings.find((w: { code?: string }) => w.code === "SNAPSHOT_INDEX_CORRUPT");
    expect(warning).toBeDefined();
    expect(warning.skipped).toBe(1);
    expect(res.stderr).toContain("skipped 1 malformed snapshot index line(s)");
  });

  test("CLI undo restores and warns on corrupt snapshot index", () => {
    const file = join(dir, "edited.txt");
    const original = "original\n";
    const edited = "edited\n";
    writeFileSync(file, edited);
    const beforeHash = sha256(original);
    const afterHash = sha256(edited);

    mkdirSync(objectsDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(objectsDir(), beforeHash), original, { mode: 0o600 });
    writeIndex([
      JSON.stringify({
        changeSetId: "cs-undo",
        timestamp: new Date().toISOString(),
        file,
        beforeHash,
        afterHash,
      }),
      "{corrupt line",
    ]);

    const res = spawnSync("bun", ["run", CLI, "--format", "json", "undo", "cs-undo"], {
      cwd: dir,
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    const envelope = JSON.parse(res.stdout);
    expect(envelope.data.success).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(original);
    const warning = envelope.warnings.find((w: { code?: string }) => w.code === "SNAPSHOT_INDEX_CORRUPT");
    expect(warning).toBeDefined();
    expect(warning.skipped).toBe(1);
    expect(res.stderr).toContain("skipped 1 malformed snapshot index line(s)");
  });
});

describe("snapshot index locking", () => {
  test("prune respects a live index lock", () => {
    configureSnapshots({ maxChangeSets: 1 });
    const file = join(dir, "a.txt");
    writeFileSync(file, "original\n");
    for (const id of ["cs-1", "cs-2", "cs-3"]) {
      setCurrentChangeSet(id);
      recordSnapshot(file, `edited-${id}\n`);
    }
    setCurrentChangeSet(null);

    writeLiveLock("foreign");
    const before = readFileSync(indexFile(), "utf8");

    const result = pruneSnapshots();
    expect(result).toEqual({ changeSetsRemoved: 0, objectsRemoved: 0 });
    expect(readFileSync(indexFile(), "utf8")).toBe(before);
    expect(existsSync(lockFile())).toBe(true);
    expect(JSON.parse(readFileSync(lockFile(), "utf8")).nonce).toBe("foreign");
  });

  test("recordSnapshot does not append while locked, and safeWrite still succeeds", async () => {
    const file = join(dir, "b.txt");
    writeFileSync(file, "original\n");
    setCurrentChangeSet("cs-existing");
    recordSnapshot(file, "existing\n");

    writeLiveLock("foreign");
    const before = readFileSync(indexFile(), "utf8");

    setCurrentChangeSet("cs-locked");
    await safeWrite(file, "replacement\n");

    expect(readFileSync(file, "utf8")).toBe("replacement\n");
    expect(readFileSync(indexFile(), "utf8")).toBe(before);
    expect(listChangeSets().map((s) => s.changeSetId)).toEqual(["cs-existing"]);
    expect(existsSync(lockFile())).toBe(true);
    expect(JSON.parse(readFileSync(lockFile(), "utf8")).nonce).toBe("foreign");
  });

  test("stale lock is reclaimed", () => {
    const file = join(dir, "c.txt");
    writeFileSync(file, "original\n");
    mkdirSync(snapshotRoot(), { recursive: true, mode: 0o700 });
    // Aged lock, even though the PID is alive: ts past the stale threshold.
    writeFileSync(
      lockFile(),
      JSON.stringify({ pid: process.pid, nonce: "stale", ts: Date.now() - 60_000 }),
      { mode: 0o600 },
    );

    setCurrentChangeSet("cs-reclaimed");
    recordSnapshot(file, "edited\n");
    expect(listChangeSets().map((s) => s.changeSetId)).toEqual(["cs-reclaimed"]);
    expect(existsSync(lockFile())).toBe(false);

    // A recent lock whose PID is dead is also reclaimed.
    writeFileSync(
      lockFile(),
      JSON.stringify({ pid: 2_147_483_647, nonce: "dead", ts: Date.now() }),
      { mode: 0o600 },
    );
    expect(pruneSnapshots()).toEqual({ changeSetsRemoved: 0, objectsRemoved: 0 });
    expect(existsSync(lockFile())).toBe(false);
  });

  test("lock is released when an index write fails", () => {
    const file = join(dir, "d.txt");
    writeFileSync(file, "original\n");
    // A directory in place of index.jsonl makes appendFileSync throw after the
    // lock is acquired.
    mkdirSync(indexFile(), { recursive: true });

    setCurrentChangeSet("cs-fail");
    recordSnapshot(file, "edited\n");
    expect(existsSync(lockFile())).toBe(false);

    rmSync(indexFile(), { recursive: true, force: true });
    recordSnapshot(file, "edited\n");
    expect(listChangeSets().map((s) => s.changeSetId)).toEqual(["cs-fail"]);
    expect(existsSync(lockFile())).toBe(false);
  });

  test("no lock is created when snapshots are disabled or no changeSet is active", () => {
    const file = join(dir, "e.txt");
    writeFileSync(file, "original\n");

    setCurrentChangeSet(null);
    recordSnapshot(file, "edited\n");
    expect(existsSync(lockFile())).toBe(false);

    configureSnapshots({ enabled: false });
    setCurrentChangeSet("cs-off");
    recordSnapshot(file, "edited\n");
    expect(existsSync(lockFile())).toBe(false);
    expect(existsSync(snapshotRoot())).toBe(false);
  });

  test("prune rewrites index atomically and cleans lock", () => {
    configureSnapshots({ maxChangeSets: 1 });
    const file = join(dir, "f.txt");
    writeFileSync(file, "original\n");
    for (const id of ["p1", "p2", "p3"]) {
      setCurrentChangeSet(id);
      recordSnapshot(file, `edited-${id}\n`);
    }
    setCurrentChangeSet(null);

    const result = pruneSnapshots();
    expect(result.changeSetsRemoved).toBe(2);
    expect(existsSync(lockFile())).toBe(false);
    expect(readdirSync(snapshotRoot()).filter((f) => f.startsWith(".index-tmp-"))).toEqual([]);

    const lines = readFileSync(indexFile(), "utf8").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).changeSetId)).toEqual(["p3"]);

    // Guard the atomic-rewrite requirement: no bare truncating write to the index.
    const source = readFileSync(resolve(import.meta.dir, "..", "src", "core", "snapshot.ts"), "utf8");
    expect(source).toContain(".index-tmp-");
    expect(source).not.toMatch(/writeFileSync\(indexFile\(\)/);
  });

  test("multi-process snapshot writers and prune do not lose records", async () => {
    const writers = 4;
    const perWriter = 20;
    const scriptDir = join(home, "scripts");
    mkdirSync(scriptDir, { recursive: true });

    // Seed old records so the pruner has real work to do and rewrites the index
    // while the writers are appending.
    writeIndex(
      ["old-1", "old-2", "old-3"].map((id) =>
        JSON.stringify({
          changeSetId: id,
          timestamp: "2020-01-01T00:00:00.000Z",
          file: join(dir, `${id}.txt`),
          beforeHash: null,
          afterHash: "abc",
        }),
      ),
    );

    const writerScript = join(scriptDir, "writer.ts");
    const prunerScript = join(scriptDir, "pruner.ts");
    const snapshotModule = resolve(import.meta.dir, "..", "src", "core", "snapshot.ts");
    writeFileSync(
      writerScript,
      `
      import { recordSnapshot, configureSnapshots, setCurrentChangeSet, snapshotRoot } from ${JSON.stringify(snapshotModule)};
      import { join } from "node:path";
      configureSnapshots({ maxChangeSets: 1000, maxAgeDays: 7 });
      const w = Number(process.argv[2]);
      for (let i = 0; i < ${perWriter}; i++) {
        const id = "w" + w + "-" + i;
        setCurrentChangeSet(id);
        recordSnapshot(join(snapshotRoot(), "missing.txt"), "content-" + id);
      }
      `,
    );
    writeFileSync(
      prunerScript,
      `
      import { pruneSnapshots, configureSnapshots } from ${JSON.stringify(snapshotModule)};
      configureSnapshots({ maxChangeSets: 1000, maxAgeDays: 7 });
      for (let i = 0; i < 10; i++) {
        pruneSnapshots();
        await Bun.sleep(5);
      }
      `,
    );

    const procs = [
      ...Array.from({ length: writers }, (_, w) =>
        Bun.spawn(["bun", "run", writerScript, String(w)], {
          env: { ...process.env, HOME: home },
          stdout: "ignore",
          stderr: "pipe",
        }),
      ),
      Bun.spawn(["bun", "run", prunerScript], {
        env: { ...process.env, HOME: home },
        stdout: "ignore",
        stderr: "pipe",
      }),
    ];
    await Promise.all(procs.map((p) => p.exited));

    const lines = readFileSync(indexFile(), "utf8").trim().split("\n").filter(Boolean);
    const records = lines.map((l) => JSON.parse(l));
    const ids = new Set(records.map((r) => r.changeSetId));
    for (let w = 0; w < writers; w++) {
      for (let i = 0; i < perWriter; i++) {
        expect(ids.has(`w${w}-${i}`)).toBe(true);
      }
    }
    for (const old of ["old-1", "old-2", "old-3"]) expect(ids.has(old)).toBe(false);
    expect(existsSync(lockFile())).toBe(false);
    expect(readdirSync(snapshotRoot()).filter((f) => f.startsWith(".index-tmp-"))).toEqual([]);
  }, 60_000);
});
