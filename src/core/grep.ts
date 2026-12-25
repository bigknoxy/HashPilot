import { spawn } from "child_process";
import { glob as globSync } from "glob";
import { escapeRegex } from "./utils";

export interface GrepResult {
  path: string;
  line: number;
  column: number;
  content: string;
  match: string;
}

export interface GrepManyResult {
  pattern: string;
  results: GrepResult[];
  error?: string;
  elapsed_ms: number;
}

export async function grepMany(
  pattern: string,
  paths: string[],
  options: {
    ignoreCase?: boolean;
    filePattern?: string;
    maxResults?: number;
    wordMatch?: boolean;
  } = {}
): Promise<GrepManyResult> {
  const start = Date.now();
  try {
    const flooredCap = typeof options.maxResults === "number" && Number.isFinite(options.maxResults) && options.maxResults > 0
      ? Math.floor(options.maxResults)
      : 0;
    const cap = flooredCap > 0 ? flooredCap : undefined;
    // `-H` forces the filename prefix even for a single file argument, so every
    // output line has the same shape and the parser never has to guess (#105).
    const args: string[] = ["-rnH"];
    if (options.ignoreCase) args.push("-i");
    if (options.wordMatch) args.push("-w");
    if (options.filePattern) args.push("--include", options.filePattern);
    // Keep `-m` as a per-file prefilter, but enforce the global cap below.
    if (cap !== undefined) args.push("-m", String(cap));
    args.push("-E", pattern, ...paths);

    // Sort roots and compile the column regex once per call, not once per
    // output line. On a large search result the per-line form repeated the
    // sort and RegExp compilation thousands of times.
    const rootsByLength = [...new Set(paths)].sort((a, b) => b.length - a.length);
    let columnRe: RegExp | null = null;
    try {
      const source = options.wordMatch ? `\\b(?:${pattern})\\b` : pattern;
      columnRe = new RegExp(source, options.ignoreCase ? "i" : "");
    } catch {
      // A POSIX ERE grep accepts but JS does not. Column 1 is the honest floor.
    }

    const results: GrepResult[] = [];
    const onLine = (line: string): boolean => {
      const parsed = parseGrepLine(line, rootsByLength);
      if (!parsed) return false;
      results.push({ ...parsed, column: columnOf(parsed.content, columnRe), match: pattern });
      return cap !== undefined && results.length >= cap;
    };
    // Stream stdout line-by-line; when the global cap is reached the child is
    // killed and any remaining output is ignored instead of being buffered.
    await runCommand("grep", args, onLine);
    return { pattern, results, elapsed_ms: Date.now() - start };
  } catch (e: any) {
    if (e?.code === 1 && !e.stderr) {
      return { pattern, results: [], elapsed_ms: Date.now() - start };
    }
    return {
      pattern,
      results: [],
      error: e.message,
      elapsed_ms: Date.now() - start,
    };
  }
}

/**
 * Split one `path:line:content` output line.
 *
 * The previous parser tried `file:line:column:text` first, which GNU grep never
 * emits — it has no column-output mode — so the only lines that reached that
 * branch were ones whose *content* began with digits and a colon, and those got
 * their prefix eaten and a fabricated `column` (#105). Parsing is now anchored
 * on the search roots: the longest root the line starts with is stripped first,
 * so a root containing a colon parses correctly, and everything after the line
 * number is content, verbatim. `rootsByLength` is sorted once by the caller and
 * never copied or re-sorted here.
 */
function parseGrepLine(
  line: string,
  rootsByLength: string[]
): { path: string; line: number; content: string } | null {
  for (const root of rootsByLength) {
    if (!line.startsWith(root)) continue;
    const rest = line.slice(root.length);
    // Either `:12:text` (the root was the file) or `/sub/f.ts:12:text` (the root
    // was a directory grep recursed into).
    const m = rest.match(/^(.*?):(\d+):([\s\S]*)$/);
    if (m) return { path: root + m[1], line: parseInt(m[2], 10), content: m[3] };
  }
  // A root we cannot attribute the line to (a symlinked root, say). Fall back to
  // the shortest plausible path prefix rather than dropping the match.
  const m = line.match(/^(.*?):(\d+):([\s\S]*)$/);
  return m ? { path: m[1], line: parseInt(m[2], 10), content: m[3] } : null;
}

/**
 * 1-indexed column of the match within the line.
 *
 * This used to be hardcoded to 1, so an agent building a `file:line:col` jump
 * from it always landed at the start of the line while the field claimed
 * otherwise. It is recomputed in process because grep does not report it.
 */
function columnOf(content: string, re: RegExp | null): number {
  if (!re) return 1;
  re.lastIndex = 0;
  const m = re.exec(content);
  return m ? m.index + 1 : 1;
}

export interface SymbolLookupResult {
  name: string;
  path: string;
  line: number;
  kind: string;
}

export async function symbolLookupMany(
  names: string[],
  paths: string[]
): Promise<SymbolLookupResult[]> {
  const results: SymbolLookupResult[] = [];
  for (const name of names) {
    const grepRes = await grepMany(
      `\\b(function|class|interface|type|const|let|var|export)\\s+${escapeRegex(name)}\\b`,
      paths,
      { maxResults: 20 }
    );
    for (const r of grepRes.results) {
      results.push({
        name,
        path: r.path,
        line: r.line,
        kind: detectSymbolKind(r.content, name),
      });
    }
  }
  return results;
}

function detectSymbolKind(content: string, _name: string): string {
  const trimmed = content.trim();
  // Strip leading "export " to unify exported and non-exported declarations
  const stripped = trimmed.startsWith("export ") ? trimmed.slice(7) : trimmed;
  if (stripped.startsWith("function ")) return "function";
  if (stripped.startsWith("class ")) return "class";
  if (stripped.startsWith("interface ")) return "interface";
  if (stripped.startsWith("type ")) return "type";
  if (stripped.startsWith("const ")) return "const";
  if (stripped.startsWith("let ")) return "let";
  if (stripped.startsWith("var ")) return "var";
  return "unknown";
}

const MAX_STDERR_CHARS = 64 * 1024;

/**
 * Run a command, feeding complete stdout lines to `onLine` as they arrive.
 * Returning true from `onLine` stops the command immediately (the child is
 * killed) and resolves successfully with whatever was collected. This keeps
 * large directory searches bounded in memory when a result cap is set.
 */
function runCommand(
  cmd: string,
  args: string[],
  onLine?: (line: string) => boolean
): Promise<{ stderr: string; code: number | null; stopped: boolean }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let pending = "";
    let stopped = false;
    let settled = false;

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      pending = "";
      try {
        proc.kill();
      } catch {}
    };

    proc.stdout.setEncoding?.("utf8");
    proc.stderr.setEncoding?.("utf8");

    proc.stdout.on("data", (d) => {
      if (stopped) return;
      pending += typeof d === "string" ? d : Buffer.from(d).toString("utf8");
      let newline = pending.indexOf("\n");
      while (!stopped && newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line && onLine?.(line)) {
          stop();
          return;
        }
        newline = pending.indexOf("\n");
      }
    });

    proc.stderr.on("data", (d) => {
      if (stopped) return;
      stderr += typeof d === "string" ? d : Buffer.from(d).toString("utf8");
      if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(0, MAX_STDERR_CHARS);
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (stopped) {
        resolve({ stderr, code, stopped: true });
        return;
      }
      // grep normally terminates every line with `\n`, but handle a final
      // partial line just in case.
      if (pending) {
        const line = pending;
        pending = "";
        if (onLine?.(line)) {
          stopped = true;
          try {
            proc.kill();
          } catch {}
          resolve({ stderr, code, stopped: true });
          return;
        }
      }
      if (code === 1 && !stderr) {
        resolve({ stderr, code, stopped: false });
      } else if (code !== 0) {
        const err: any = new Error(`Command failed: ${cmd} ${args.join(" ")}`);
        err.code = code;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stderr, code, stopped: false });
      }
    });

    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (stopped) {
        resolve({ stderr, code: null, stopped: true });
      } else {
        reject(err);
      }
    });
  });
}
