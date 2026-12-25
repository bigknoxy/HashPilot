import {
  existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync,
  readdirSync, statSync, unlinkSync, renameSync, openSync, closeSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

/**
 * Pre-edit snapshots, so an edit can be undone.
 *
 * Every write that goes through `safeWrite` first stores the file's original
 * bytes in a content-addressed object store keyed by changeSet ID. Without
 * this an agent that made a wrong-but-successful edit had nothing to roll back
 * to — and neither did the human watching (#12).
 *
 * The store lives beside the telemetry log rather than in the project tree:
 * a snapshot directory inside the repo would show up in `git status` and in
 * the agent's own file listings, and the tool must work in non-git trees.
 */

// Resolved per call rather than at import: `HOME` is what isolates a test run
// (and a sandboxed agent) from the real store, and it is not set yet when this
// module is first imported.
function root(): string {
  return join(process.env.HOME || "/root", ".agentic-tools", "snapshots");
}
function objectsDir(): string {
  return join(root(), "objects");
}
function indexFile(): string {
  return join(root(), "index.jsonl");
}
function indexLockFile(): string {
  return join(root(), "index.lock");
}

// Snapshot index writes happen from more than one process (the CLI on every
// invocation, plus parallel agent sessions), so mutations are serialized with
// an advisory lock file beside the index. These are synchronous APIs; the
// lock wait uses a sync sleep rather than converting them to async.
const INDEX_LOCK_TIMEOUT_MS = 500;
const INDEX_LOCK_RETRY_MS = 20;
const INDEX_LOCK_STALE_MS = 30_000;
// A freshly created lockfile can be observed between open("wx") and the payload
// write. Treat a malformed file as in-flight for this long instead of reclaiming
// a lock another process is still taking; a crashed empty lock is still
// reclaimed well before the acquisition timeout.
const INDEX_LOCK_WRITE_GRACE_MS = 100;

interface IndexLockPayload {
  pid: number;
  nonce: string;
  ts: number;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    // EPERM means the process exists but belongs to another user. Only ESRCH
    // proves it is gone.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readIndexLockPayload(lockPath: string): IndexLockPayload | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const p = parsed as Partial<IndexLockPayload>;
    if (typeof p.pid !== "number" || typeof p.nonce !== "string" || typeof p.ts !== "number") return null;
    return p as IndexLockPayload;
  } catch {
    return null;
  }
}

function tryCreateIndexLock(lockPath: string, payload: IndexLockPayload): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch {
    return false;
  }
  try {
    writeSync(fd, JSON.stringify(payload));
  } catch {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(lockPath); } catch { /* ignore */ }
    return false;
  }
  try { closeSync(fd); } catch { /* ignore */ }
  return true;
}

/**
 * Acquire the snapshot index lock. Returns a release callback, or null on
 * timeout. The release only unlinks the file while it still carries this
 * acquisition's nonce, so a lock reclaimed and re-acquired by another process
 * is never stolen back.
 */
function acquireIndexLock(): (() => void) | null {
  const lockPath = indexLockFile();
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const deadline = Date.now() + INDEX_LOCK_TIMEOUT_MS;
  while (true) {
    const nonce = randomBytes(12).toString("hex");
    const payload: IndexLockPayload = { pid: process.pid, nonce, ts: Date.now() };
    if (tryCreateIndexLock(lockPath, payload)) {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = readIndexLockPayload(lockPath);
        if (!current || current.nonce !== nonce) return;
        try { unlinkSync(lockPath); } catch { /* already gone */ }
      };
    }

    const existing = readIndexLockPayload(lockPath);
    let stale: boolean;
    if (!existing) {
      let age: number | null = null;
      try { age = Date.now() - statSync(lockPath).mtimeMs; } catch { /* vanished */ }
      stale = age === null || age > INDEX_LOCK_WRITE_GRACE_MS;
    } else {
      stale = Date.now() - existing.ts > INDEX_LOCK_STALE_MS || !isPidAlive(existing.pid);
    }
    if (stale) {
      try {
        unlinkSync(lockPath);
      } catch (e: unknown) {
        // ENOENT means it vanished or another process reclaimed it: retry now.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") sleepSync(INDEX_LOCK_RETRY_MS);
      }
      if (Date.now() >= deadline) return null;
      continue;
    }
    if (Date.now() >= deadline) return null;
    sleepSync(INDEX_LOCK_RETRY_MS);
  }
}

/** One file's pre-image within a changeSet. */
export interface SnapshotRecord {
  changeSetId: string;
  /** ISO-8601, when the snapshot was taken. */
  timestamp: string;
  /** Absolute, symlink-resolved path — the same path that was written. */
  file: string;
  /** SHA-256 of the original bytes, or null when the file did not exist yet. */
  beforeHash: string | null;
  /** SHA-256 of the bytes we wrote, so `undo` can detect later external edits. */
  afterHash: string;
}

export interface ChangeSetSummary {
  changeSetId: string;
  timestamp: string;
  files: string[];
}

export interface SnapshotRetention {
  /** Keep at most this many changeSets. */
  maxChangeSets: number;
  /** Drop changeSets older than this. */
  maxAgeDays: number;
}

export const DEFAULT_RETENTION: SnapshotRetention = { maxChangeSets: 200, maxAgeDays: 7 };

let retention: SnapshotRetention = { ...DEFAULT_RETENTION };
let enabled = true;
/** ChangeSet the current command's writes belong to. Set by the CLI bootstrap. */
let currentChangeSet: string | null = null;
/**
 * Retention pruning is deferred until a snapshot is actually recorded. Running
 * it in the CLI preAction read the whole index on every read-only command
 * (`read-hash`, `doctor`, `changesets`, ...), and an unreadable index could
 * fail commands that never touch snapshots.
 */
let prunePending = false;

export function configureSnapshots(options: Partial<SnapshotRetention> & { enabled?: boolean } = {}): void {
  if (options.enabled !== undefined) enabled = options.enabled;
  if (options.maxChangeSets !== undefined) retention.maxChangeSets = options.maxChangeSets;
  if (options.maxAgeDays !== undefined) retention.maxAgeDays = options.maxAgeDays;
}

/** Reset to built-in defaults. For tests. */
export function resetSnapshots(): void {
  retention = { ...DEFAULT_RETENTION };
  enabled = true;
  currentChangeSet = null;
  prunePending = false;
}

/** Request a lazy retention prune on the next recorded snapshot. */
export function scheduleSnapshotPrune(): void {
  prunePending = true;
}

export function setCurrentChangeSet(id: string | null): void {
  currentChangeSet = id;
}

export function getCurrentChangeSet(): string | null {
  return currentChangeSet;
}

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function ensureDirs(): void {
  if (!existsSync(objectsDir())) mkdirSync(objectsDir(), { recursive: true, mode: 0o700 });
}

export function snapshotRoot(): string {
  return root();
}

/**
 * Record `file`'s current bytes before it is overwritten with `newContent`.
 *
 * A no-op when snapshots are off or no changeSet is active — a library caller
 * that never opts in pays nothing. Failures here never propagate: losing a
 * snapshot must not turn a good edit into a failed one.
 */
export function recordSnapshot(file: string, newContent: string, originalBytes?: Buffer): void {
  if (!enabled || !currentChangeSet) return;
  try {
    const release = acquireIndexLock();
    if (!release) return;
    try {
      ensureDirs();
      let beforeHash: string | null = null;
      const original = originalBytes ?? (existsSync(file) ? readFileSync(file) : undefined);
      if (original !== undefined) {
        beforeHash = sha256(original);
        const objectPath = join(objectsDir(), beforeHash);
        // Content-addressed: identical bytes are stored once, so re-editing the
        // same file across many changeSets does not multiply storage.
        if (!existsSync(objectPath)) writeFileSync(objectPath, original, { mode: 0o600 });
      }
      const record: SnapshotRecord = {
        changeSetId: currentChangeSet,
        timestamp: new Date().toISOString(),
        file,
        beforeHash,
        afterHash: sha256(newContent),
      };
      appendFileSync(indexFile(), JSON.stringify(record) + "\n", { mode: 0o600 });
      if (prunePending) {
        prunePending = false;
        // Already under the index lock: prune in place rather than re-acquiring
        // (the lock is not re-entrant).
        pruneSnapshotsLocked();
      }
    } finally {
      release();
    }
  } catch {
    // Snapshotting is best-effort by design; see the doc comment.
  }
}

let lastIndexSkipped = 0;
/** Malformed snapshot index lines skipped by the most recent readIndex() call. */
export function lastSnapshotIndexSkipped(): number {
  return lastIndexSkipped;
}

function isValidSnapshotRecord(value: unknown): value is SnapshotRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return typeof r.changeSetId === "string" &&
    typeof r.timestamp === "string" &&
    typeof r.file === "string" &&
    (r.beforeHash === null || typeof r.beforeHash === "string") &&
    typeof r.afterHash === "string";
}

export function readIndex(): SnapshotRecord[] {
  lastIndexSkipped = 0;
  if (!existsSync(indexFile())) return [];
  const records: SnapshotRecord[] = [];
  for (const line of readFileSync(indexFile(), "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isValidSnapshotRecord(parsed)) records.push(parsed);
      else lastIndexSkipped++;
    } catch {
      lastIndexSkipped++;
    }
  }
  return records;
}

/** Newest changeSet first. */
export function listChangeSets(limit = 20): ChangeSetSummary[] {
  return listChangeSetsFrom(readIndex(), limit);
}

/** Build changeSet summaries from an already-read index, avoiding a second read. */
function listChangeSetsFrom(records: SnapshotRecord[], limit: number): ChangeSetSummary[] {
  const byId = new Map<string, ChangeSetSummary>();
  // Append order breaks timestamp ties: two writes inside the same millisecond
  // carry identical ISO timestamps, and "newest first" must still be the order
  // they actually happened in.
  const order = new Map<string, number>();
  for (const r of records) {
    if (!order.has(r.changeSetId)) order.set(r.changeSetId, order.size);
    const existing = byId.get(r.changeSetId);
    if (existing) {
      if (!existing.files.includes(r.file)) existing.files.push(r.file);
      // Keep the latest write in the set as the set's timestamp.
      if (r.timestamp > existing.timestamp) existing.timestamp = r.timestamp;
    } else {
      byId.set(r.changeSetId, { changeSetId: r.changeSetId, timestamp: r.timestamp, files: [r.file] });
    }
  }
  return [...byId.values()]
    .sort((a, b) =>
      b.timestamp.localeCompare(a.timestamp) ||
      (order.get(b.changeSetId)! - order.get(a.changeSetId)!),
    )
    .slice(0, limit);
}

export function lastChangeSetId(): string | null {
  return listChangeSets(1)[0]?.changeSetId ?? null;
}

export interface UndoFileResult {
  file: string;
  restored: boolean;
  /** Why it was skipped, when `restored` is false. */
  reason?: string;
}

export interface UndoResult {
  success: boolean;
  changeSetId: string;
  files: UndoFileResult[];
  message: string;
  errorCode?: string;
}

/**
 * Restore every file in a changeSet to its pre-edit bytes.
 *
 * Refuses any file whose current content no longer matches what the edit
 * wrote: something else has touched it since, and clobbering that would be a
 * second data loss on top of the one undo exists to fix. `force` overrides.
 */
export function undoChangeSet(changeSetId: string, options: { force?: boolean; dryRun?: boolean } = {}): UndoResult {
  const records = readIndex().filter((r) => r.changeSetId === changeSetId);
  if (records.length === 0) {
    return {
      success: false,
      changeSetId,
      files: [],
      message: `No snapshots recorded for changeSet ${changeSetId}.`,
      errorCode: "FILE_NOT_FOUND",
    };
  }

  // Oldest snapshot per file wins: it holds the bytes from before the *first*
  // write in the set, which is what "undo the whole changeSet" means.
  const firstPerFile = new Map<string, SnapshotRecord>();
  const lastPerFile = new Map<string, SnapshotRecord>();
  for (const r of records) {
    if (!firstPerFile.has(r.file)) firstPerFile.set(r.file, r);
    lastPerFile.set(r.file, r);
  }

  const files: UndoFileResult[] = [];
  for (const [file, first] of firstPerFile) {
    const last = lastPerFile.get(file)!;
    const exists = existsSync(file);
    if (exists) {
      const current = sha256(readFileSync(file));
      if (current !== last.afterHash && !options.force) {
        files.push({
          file,
          restored: false,
          reason: "modified since the edit was applied; pass --force to restore anyway",
        });
        continue;
      }
    }

    if (first.beforeHash === null) {
      // The changeSet created this file, so undoing it means removing it.
      if (!options.dryRun && exists) {
        try { unlinkSync(file); } catch (e: unknown) {
          files.push({ file, restored: false, reason: `could not remove: ${(e as Error).message}` });
          continue;
        }
      }
      files.push({ file, restored: true, reason: "created by this changeSet; removed" });
      continue;
    }

    const objectPath = join(objectsDir(), first.beforeHash);
    if (!existsSync(objectPath)) {
      files.push({ file, restored: false, reason: "snapshot object was pruned; nothing to restore from" });
      continue;
    }
    if (!options.dryRun) {
      try {
        atomicWriteSync(file, readFileSync(objectPath));
      } catch (e: unknown) {
        files.push({ file, restored: false, reason: `restore failed: ${(e as Error).message}` });
        continue;
      }
    }
    files.push({ file, restored: true });
  }

  const failed = files.filter((f) => !f.restored);
  return {
    success: failed.length === 0,
    changeSetId,
    files,
    // HASH_MISMATCH, not a bespoke code: the refusal is exactly the anchor
    // check the hash route already exits 3 for, and adapters branch on it.
    errorCode: failed.length ? "HASH_MISMATCH" : undefined,
    message: failed.length
      ? `Restored ${files.length - failed.length}/${files.length} file(s); ${failed.length} refused.`
      : `Restored ${files.length} file(s) from changeSet ${changeSetId}.`,
  };
}

/**
 * Synchronous atomic replace, used by `undo`. The async write path lives in
 * `paths.ts`; both go temp-file → rename so a crash can never leave a
 * half-written file on disk.
 */
function atomicWriteSync(target: string, content: Buffer): void {
  const dir = join(target, "..");
  const tmp = join(dir, `.hashpilot-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  let mode = 0o644;
  try { mode = statSync(target).mode & 0o777; } catch { /* new file: default mode */ }
  writeFileSync(tmp, content, { mode });
  try {
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

/**
 * Drop changeSets past the retention limits, then any object no live record
 * still references. Called after each snapshot batch, so the store cannot grow
 * without bound in a long-running agent session.
 */
export function pruneSnapshots(now: number = Date.now()): { changeSetsRemoved: number; objectsRemoved: number } {
  // Retention pruning is best-effort housekeeping. An unreadable/corrupt
  // snapshot index must not fail an unrelated read-only command.
  const noop = { changeSetsRemoved: 0, objectsRemoved: 0 };
  if (!existsSync(indexFile())) return noop;
  const release = acquireIndexLock();
  if (!release) return noop;
  try {
    return pruneSnapshotsLocked(now);
  } finally {
    release();
  }
}

/** Prune while the caller already holds the index lock. */
function pruneSnapshotsLocked(now: number = Date.now()): { changeSetsRemoved: number; objectsRemoved: number } {
  const noop = { changeSetsRemoved: 0, objectsRemoved: 0 };
  if (!existsSync(indexFile())) return noop;
  try {
    const records = readIndex();
    // Parse the index once: listChangeSets used to re-read it, doubling the cost
    // of every CLI invocation because pruneSnapshots runs from the preAction hook.
    const sets = listChangeSetsFrom(records, Number.MAX_SAFE_INTEGER);
    const cutoff = now - retention.maxAgeDays * 24 * 60 * 60 * 1000;

    const keep = new Set(
      sets
        .filter((s, i) => i < retention.maxChangeSets && Date.parse(s.timestamp) >= cutoff)
        .map((s) => s.changeSetId),
    );
    const changeSetsRemoved = sets.length - keep.size;
    if (changeSetsRemoved === 0) return noop;

    const kept = records.filter((r) => keep.has(r.changeSetId));
    const content = kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : "");
    // Atomic replace: a crash or partial write must never truncate the whole
    // undo history. The temp file is a sibling so rename stays on one device.
    const tmp = join(root(), `.index-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(tmp, content, { mode: 0o600 });
      renameSync(tmp, indexFile());
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* nothing to clean */ }
      throw e;
    }

    // Object GC happens under the same lock so a concurrent recordSnapshot
    // cannot have its newly written object deleted before its record lands.
    const live = new Set(kept.map((r) => r.beforeHash).filter((h): h is string => h !== null));
    let objectsRemoved = 0;
    if (existsSync(objectsDir())) {
      for (const name of readdirSync(objectsDir())) {
        if (live.has(name)) continue;
        try { unlinkSync(join(objectsDir(), name)); objectsRemoved++; } catch { /* already gone */ }
      }
    }
    return { changeSetsRemoved, objectsRemoved };
  } catch {
    return noop;
  }
}

/**
 * Remove stale `.hashpilot-tmp-*` files in `dir`. A crash between temp-write
 * and rename leaves one behind; without this they accumulate in the user's
 * source tree forever.
 */
export function cleanOrphanTempFiles(dir: string, maxAgeMs = 60 * 60 * 1000, now: number = Date.now()): number {
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(".hashpilot-tmp-")) continue;
      const p = join(dir, name);
      try {
        if (now - statSync(p).mtimeMs < maxAgeMs) continue;
        unlinkSync(p);
        removed++;
      } catch { /* raced with another process */ }
    }
  } catch { /* unreadable directory is not our problem here */ }
  return removed;
}
