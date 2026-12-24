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
    // `-H` forces the filename prefix even for a single file argument, so every
    // output line has the same shape and the parser never has to guess (#105).
    const args: string[] = ["-rnH"];
    if (options.ignoreCase) args.push("-i");
    if (options.wordMatch) args.push("-w");
    if (options.filePattern) args.push("--include", options.filePattern);
    if (options.maxResults) args.push("-m", String(options.maxResults));
    args.push("-E", pattern, ...paths);

    const result = await runCommand("grep", args);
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
    const lines = result.stdout.split("\n").filter(Boolean);
    const results: GrepResult[] = lines.flatMap((line) => {
      const parsed = parseGrepLine(line, rootsByLength);
      if (!parsed) return [];
      return [{ ...parsed, column: columnOf(parsed.content, columnRe), match: pattern }];
    });
    // `grep -m` is per-file, so a directory search could return far more than
    // maxResults. Enforce the documented global cap after parsing.
    const limited = options.maxResults && options.maxResults > 0
      ? results.slice(0, options.maxResults)
      : results;

    return { pattern, results: limited, elapsed_ms: Date.now() - start };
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
 * number is content, verbatim.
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

function runCommand(
  cmd: string,
  args: string[]
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    // Buffer chunks and decode once: `stdout += chunk` coerced every chunk to
    // a string and built an O(n²) rope for large searches.
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    proc.stdout.on("data", (d) => stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    proc.stderr.on("data", (d) => stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    proc.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 1 && !stderr) {
        resolve({ stdout, stderr, code });
      } else if (code !== 0) {
        const err: any = new Error(`Command failed: ${cmd} ${args.join(" ")}`);
        err.code = code;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr, code });
      }
    });
    proc.on("error", reject);
  });
}