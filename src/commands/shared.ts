import type { Command } from "commander";
import {
  acquireLock,
  LOCK_TIMEOUT_MS,
  LockAcquireError,
  ErrorCode,
  computeHash,
  readDecoded,
  safeWrite,
} from "../core/index";

/**
 * Parse `--range`. Accepts `N` (meaning `N:N`) or `N:M`, both 1-indexed and
 * inclusive. Returns an error string rather than throwing so the caller can
 * emit it through `usageError`.
 *
 * The old implementation was `opts.range.split(":").map(Number)`, which turned
 * `--range 5` into `{start: 5, end: NaN}` and silently duplicated the file.
 */
export function parseRange(raw: string): { range: { start: number; end: number } } | { error: string } {
  const match = /^(\d+)(?::(\d+))?$/.exec(raw.trim());
  if (!match) {
    return { error: `Invalid --range "${raw}": expected N or N:M with positive integers.` };
  }
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (start < 1) return { error: `Invalid --range "${raw}": line numbers are 1-indexed.` };
  if (start > end) return { error: `Invalid --range "${raw}": start is after end.` };
  return { range: { start, end } };
}

/** Parse a numeric flag, rejecting the NaN that bare `parseInt` yields on garbage. */
export function parseIntFlag(raw: string | undefined, name: string, fallback: number): number | { error: string } {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(String(raw).trim())) {
    return { error: `Invalid ${name} "${raw}": expected a non-negative integer.` };
  }
  return Number(raw);
}

/**
 * The provenance flag trio, previously copy-pasted onto nine commands (#48).
 * Appended last so `--help` output keeps the order it always had.
 */
export function withProvenance(cmd: Command): Command {
  return cmd
    .option("--actor <name>", "Agent identity for provenance tracking")
    .option("--task-id <id>", "Task/issue reference for provenance")
    .option("--reason <text>", "Human-readable reason for the edit");
}

/** The routed-edit flag block shared by `route-edit` and `batch` (#48). */
export function withEditFlags(cmd: Command): Command {
  return cmd
    .option("--method <route>", "Force a specific route (ast, hash, diff)")
    .option("--old-hash <hash>", "Hash for hash-route verification")
    .option("--new-content <text>", "New content (or @file)")
    .option("--old-content <text>", "Old content for diff-route search-and-replace")
    .option("--range <start:end>", "Line range for hash route")
    .option("--old-name <name>", "Old symbol name (rename-symbol)")
    .option("--new-name <name>", "New symbol name (rename-symbol)")
    .option("--symbol <name>", "Symbol name (replace-body, insert-before, insert-after)")
    .option("--new-body <text>", "New body statements only — no braces, no indentation (replace-body, or @file)")
    .option("--import-spec <spec>", 'Import spec, module path quoted: \'{ Foo } from "./bar"\'')
    .option("--content <text>", "Content (insert-before, insert-after, or @file)")
    .option("--policy <json>", "Inline RoutePolicy JSON");
}

/** `--dry-run` + `--include-source`, shared by every previewing edit command. */
export function withPreview(cmd: Command, dryRunDescription = "Preview without writing"): Command {
  return cmd
    .option("--dry-run", dryRunDescription)
    .option("--include-source", "On a dry run, return the whole post-edit file instead of a diff");
}

/** Parse inline `--policy <json>` as a usage error instead of a raw exception. */
export function parsePolicyFlag(raw: string | undefined): { policy?: any } | { error: string } {
  if (!raw) return {};
  try {
    return { policy: JSON.parse(raw) };
  } catch {
    return { error: "Invalid --policy JSON: expected a RoutePolicy object." };
  }
}

/** Lock a direct edit command and run it; dry runs never take the lock. */
export async function withEditLock<T>(
  file: string,
  dryRun: boolean,
  fn: () => Promise<T>,
  onLockFailure: (message: string, recovery: string) => T,
): Promise<T> {
  let release: (() => void) | undefined;
  if (!dryRun) {
    try {
      release = await acquireLock(file, { timeoutMs: LOCK_TIMEOUT_MS });
    } catch (e: any) {
      const detail = e instanceof LockAcquireError ? e.message : e?.message ?? String(e);
      return onLockFailure(
        `Could not lock ${file}: ${detail}`,
        "Another edit holds this file. Wait and retry.",
      );
    }
  }
  try {
    return await fn();
  } finally {
    release?.();
  }
}

/**
 * Read → edit → CAS → write for a direct AST command, matching routeEdit's
 * guarantees (advisory lock, compare-and-swap before the write). Previously the
 * direct `ast *` commands read and wrote with no lock or CAS, so two concurrent
 * agents could both report success while one overwrote the other.
 */
export async function guardedDirectEdit<T extends {
  success: boolean;
  newSource?: string;
  message?: string;
  errorCode?: string;
  recovery?: string;
}>(
  file: string,
  operation: string,
  dryRun: boolean,
  compute: (source: string) => T,
): Promise<{ result: T; source: string | undefined }> {
  return withEditLock(
    file,
    dryRun,
    async () => {
      let source: string;
      try {
        source = (await readDecoded(file)).text;
      } catch (e: any) {
        return {
          result: {
            success: false,
            path: file,
            operation,
            changes: 0,
            message: `Failed to read file: ${e.message}`,
            errorCode: ErrorCode.FILE_NOT_FOUND,
          } as unknown as T,
          source: undefined,
        };
      }
      const casHash = computeHash(source);
      const result = compute(source);
      if (result.success && result.newSource !== undefined && !dryRun) {
        let now: string;
        try {
          now = (await readDecoded(file)).text;
        } catch (e: any) {
          return {
            result: {
              ...result,
              success: false,
              newSource: undefined,
              stale: true,
              message: `CAS failed for ${file}: file could not be re-read (${e.message})`,
              errorCode: ErrorCode.STALE_ANCHOR,
              recovery: "Re-read the file and retry the edit.",
            } as unknown as T,
            source,
          };
        }
        if (computeHash(now) !== casHash) {
          return {
            result: {
              ...result,
              success: false,
              newSource: undefined,
              stale: true,
              newCurrentHash: computeHash(now),
              message: `CAS failed for ${file}: file changed while editing`,
              errorCode: ErrorCode.STALE_ANCHOR,
              recovery: "Re-read the file and retry the edit.",
            } as unknown as T,
            source,
          };
        }
        await safeWrite(file, result.newSource);
      }
      return { result, source };
    },
    (message, recovery) => ({
      result: {
        success: false,
        path: file,
        operation,
        changes: 0,
        stale: true,
        message,
        errorCode: ErrorCode.LOCK_TIMEOUT,
        recovery,
      } as unknown as T,
      source: undefined,
    }),
  );
}
