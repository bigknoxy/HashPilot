/**
 * Output format selection for the CLI.
 *
 * #19 (B16) — a global `--format <json|text>` flag, with TTY-aware defaults:
 *   - `--format json`  : always JSON (agent default, CI safe)
 *   - `--format text`  : compact human-readable output (human default, interactive shell)
 *   - no `--format`    : JSON if stdout is piped/redirected or `$CI` true; otherwise text
 *
 * The JSON envelope remains the canonical machine-readable contract (apiVersion 1);
 * `text` mode is a human convenience layer that must never replace it.
 */

import { colorizeGlyphs } from "./output";

/* ── Output format type ──────────────────────────────────────────────── */

export type OutputFormat = "json" | "text";

/**
 * Single stdout choke point for every renderer (#47). Status glyphs are
 * colorized here — and only here — so no renderer has to know whether color is
 * enabled, and so an escape sequence can never reach a JSON path.
 */
function write(text: string): void {
  process.stdout.write(colorizeGlyphs(text));
}

/**
 * Resolve the output format from an explicit option, CI detection, and TTY state.
 *
 * Precedence:
 * 1. Explicit `--format <json|text>` → wins always.
 * 2. `--json` (deprecated alias for `--format json`) → emits a one-time stderr
 *    deprecation warning.
 * 3. `$CI` environment variable is truthy → JSON.
 * 4. stdout is a TTY (interactive shell) → text.
 * 5. Fall back → JSON (safe default for anything not detected above).
 */
export function resolveFormat(
  opts: { format?: string; json?: boolean },
  ctx: { isTTY?: boolean; ci?: boolean } = {}
): { format: OutputFormat; warnDeprecate?: boolean } {
  // 1. explicit --format
  if (opts.format === "json" || opts.format === "text") return { format: opts.format };
  // 2. deprecated --json alias
  if (opts.json === true) return { format: "json", warnDeprecate: true };
  // 3. CI env
  const ci = ctx.ci ?? process.env.CI;
  if (ci === "true" || ci === "1") return { format: "json" };
  // 4. TTY
  const isTTY = ctx.isTTY ?? process.stdout.isTTY;
  if (isTTY) return { format: "text" };
  // 5. default to JSON
  return { format: "json" };
}

/* ── Text renderers ────────────────────────────────────────────────────
 *
 * Each renderer receives a `ResultPayload` (the `data` field that `wrap()`
 * would produce) and prints a compact, human-readable line to stdout.
 * Rendered lines never carry diagnostic noise — errors go through the same
 * `finish()` path so they emit JSON, not text.
 */

/**
 * Dynamic per-command payload. Renderers read loosely-shaped fields, so the
 * index signature is `any` rather than `unknown` (unknown cannot be passed to
 * string-typed helpers without a runtime check).
 */
export type ResultPayload = {
  success: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
};

/**
 * Render a result payload as compact text for human readers.
 * Each command registers its own renderer via the `registerRenderer` map;
 * unmatched commands fall back to a generic key/value dump.
 */
export function renderText(command: string, payload: ResultPayload): void {
  const renderer = renderers[command];
  if (renderer) {
    renderer(payload);
  } else {
    // Generic fallback: compact key/value dump
    renderGenericDump(payload);
  }
}

/**
 * Generic renderer: print a single-line summary of the result.
 *
 * `finish()` only reaches a renderer when `success !== false`, so a payload with
 * no `success` field at all (every read-only command: find-symbols, route,
 * capabilities) is a success. Testing `payload.success` for truthiness instead
 * marked all of them "✗ error" (#132).
 */
function renderGenericDump(payload: ResultPayload): void {
  const lines: string[] = [];
  lines.push(payload.success !== false ? "✓ ok" : "✗ " + (String(payload.errorCode || "error")));
  for (const [k, v] of Object.entries(payload)) {
    if (k === "success" || k === "apiVersion" || k === "error") continue;
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      lines.push(`  ${k}: ${v.length} item${v.length === 1 ? "" : "s"}`);
    } else if (typeof v === "object") {
      lines.push(`  ${k}: ${summarize(v)}`);
    } else {
      lines.push(`  ${k}: ${String(v)}`);
    }
    if (lines.length >= 8) {
      lines.push("  …");
      break;
    }
  }
  write(lines.join("\n") + "\n");
}

/** Compact one-line summary of a value for inline display. */
function summarize(v: unknown): string {
  if (v === null || v === undefined) return "none";
  if (typeof v === "string") return `"${v.length > 60 ? v.slice(0, 57) + "…" : v}"`;
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) return `[${v.length}]`;
  return "...";
}

/* ── Per-command renderers ────────────────────────────────────────────── */

const renderers: Record<string, (p: ResultPayload) => void> = {};

/**
 * Register a text renderer for a specific command.
 * Called at module init for each command that has a dedicated renderer.
 */
export function registerRenderer(command: string, fn: (p: ResultPayload) => void): void {
  renderers[command] = fn;
}

/* ── Common renderer registrations ───────────────────────────────────── */

// doctor — a checklist. Reads `status`/`message`, the fields DoctorCheck
// actually has; the original read `ok`/`detail`, so every check rendered as a
// nameless failure (#46).
registerRenderer("doctor", (p) => {
  const checks = (p.checks || []) as { name: string; status: string; message: string; remediation?: string }[];
  const s = (p.summary || {}) as Record<string, number>;
  const glyph: Record<string, string> = { pass: "✓", fail: "✗", warn: "!", skip: "·" };
  write(`HashPilot ${p.version} — ${p.healthy ? "✓ healthy" : "✗ issues found"} (${p.installMode} install)\n`);
  write(`  pass ${s.pass ?? 0}  fail ${s.fail ?? 0}  warn ${s.warn ?? 0}  skip ${s.skip ?? 0}\n`);
  for (const c of checks) {
    write(`  ${glyph[c.status] || "?"} ${c.name}: ${c.message}\n`);
    if (c.remediation) write(`      fix: ${c.remediation}\n`);
  }
});

// read / read-many — print the first few lines + hash
registerRenderer("read", (p) => {
  printReadResult(p);
});
registerRenderer("read-many", (p) => {
  const results = (p.results || p) as unknown;
  if (Array.isArray(results)) {
    for (const r of results as ResultPayload[]) printReadResult(r);
  } else printReadResult(p);
});
registerRenderer("read-hash", (p) => printReadResult(p));

/** Shared renderer for any "read" variant: show line count + hash. */
function printReadResult(p: ResultPayload) {
  if (p.error) {
    write("✗ " + p.error + "\n");
    return;
  }
  // `read`/`read-many` carry a numeric line count plus the full text;
  // `read-hash` carries no count and its content is the single target line.
  // Treating the count as a string[] is what printed "undefined lines".
  const raw: unknown = p.lines;
  const content: unknown = p.content;
  let count: number;
  let preview: string[];
  if (typeof raw === "number") {
    count = raw;
    preview = typeof content === "string" ? splitLines(content).slice(0, 5) : [];
  } else if (Array.isArray(raw)) {
    count = raw.length;
    preview = raw.slice(0, 5).map(String);
  } else {
    count = 1;
    preview = content === undefined || content === null ? [] : [String(content)];
  }
  const hash = [p.hash, p.lineHash].find((v): v is string => typeof v === "string") || "";
  const filePath = [p.file, p.path].find((v): v is string => typeof v === "string") || "";
  write(
    `${filePath ? basePath(filePath) + ": " : ""}${count} line${count === 1 ? "" : "s"}${hash ? "  " + hash.slice(0, 8) : ""}\n`
  );
  for (const l of preview) write("  " + l + "\n");
}

/** Split text into lines without a trailing empty line from a final newline. */
function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// ast-replace / hash-replace / diff-apply — print success + file:line + hash
registerRenderer("ast-replace", (p) => printEditResult(p));
registerRenderer("hash-replace", (p) => printEditResult(p));
registerRenderer("diff-apply", (p) => printEditResult(p));
registerRenderer("structured-edit", (p) => printEditResult(p));
registerRenderer("edit-many", (p) => {
  const results = (p.results || []) as ResultPayload[];
  const ok = results.filter((r) => r.success).length;
  write(`${ok}/${results.length} edits succeeded\n`);
  for (const r of results.filter((r) => !r.success)) {
    write("✗ " + basePath(r.file || r.path || "?") + ": " + (r.error || "failed") + "\n");
  }
});

/** Shared renderer for any single edit result. */
function printEditResult(p: ResultPayload) {
  const f = p.file || p.path || "";
  const route = p.route || "?";
  write(
    `${p.success ? "✓" : "✗"} ${route} ${f ? basePath(f) : ""}${p.line ? ":" + p.line : ""}\n`
  );
  if (!p.success) write("  " + (p.error || p.message || "failed") + "\n");
}

// grep / grep-many — print N matches across M files
registerRenderer("grep", (p) => {
  const r = p.results || p;
  const matches = (r?.matches || []) as unknown[];
  write(`${matches.length} match${matches.length === 1 ? "" : "es"}\n`);
  for (const m of (matches as any[]).slice(0, 10)) {
    write(
      "  " + basePath(m.file || m.path || "?") + ":" + (m.line || "?") + "  " + truncate(m.content, 60) + "\n"
    );
  }
  if (matches.length > 10) write(`  … ${matches.length - 10} more\n`);
});
registerRenderer("grep-many", (p) => {
  const r = p.results || p;
  const matches = (r?.matches || []) as unknown[];
  write(`${matches.length} match${matches.length === 1 ? "" : "es"}\n`);
  for (const m of (matches as any[]).slice(0, 10)) {
    write(
      "  " + basePath(m.file || m.path || "?") + ":" + (m.line || "?") + "  " + truncate(m.content, 60) + "\n"
    );
  }
});

// symbol-lookup
registerRenderer("symbol-lookup", (p) => {
  const results = (p.results || p.symbols || []) as ResultPayload[];
  write(`${results.length} symbol${results.length === 1 ? "" : "s"}` + "\n");
  for (const r of results.slice(0, 10)) {
    write(
      `  ${r.name || r.symbol || "?"}  ${r.kind || "?"}  ${basePath(r.file || r.path || "")}:${r.line || "?"}\n`
    );
  }
});

// intent
registerRenderer("intent", (p) => {
  const plan = p.plan as ResultPayload | undefined;
  if (p.success !== false) {
    write("✓ plan succeeded\n");
    if (plan?.impactSummary) write("  " + plan.impactSummary + "\n");
  } else {
    write("✗ " + (p.errorCode || p.error || "failed") + "\n");
  }
  const unresolved = plan?.unresolved;
  if (Array.isArray(unresolved) && unresolved.length > 0) {
    write(`  ${unresolved.length} unresolved item(s):\n`);
    for (const u of unresolved as ResultPayload[]) {
      write("    " + basePath(u.file || "") + ": " + (u.reason || "") + "\n");
    }
  }
});

// verify
registerRenderer("verify", (p) => {
  // "no checks ran" is its own line: printing "all checks passed" over an empty
  // check set is exactly the false green of #106.
  if (p.overall === "skipped") write("⚠ no checks ran — nothing was verified\n");
  else if (p.success !== false) write("✓ all checks passed\n");
  else write("✗ " + (p.errorCode || "checks failed") + "\n");
  const checks = (p.checks || p.results || []) as ResultPayload[];
  for (const c of checks.slice(0, 5)) {
    write(`  ${c.overall === "pass" || c.success ? "✓" : "✗"} ${c.command || c.name || "?"}\n`);
  }
});

// verify-changes — the CLI command name; the "verify" renderer above serves the
// plan/step payloads that embed a list of checks.
registerRenderer("verify-changes", (p) => {
  const ran = (p.checksRun || []) as string[];
  if (p.overall === "skipped") {
    // Never "all checks passed" over an empty check set — that false green is
    // the whole of #106.
    write("⚠ no checks ran — nothing was verified\n");
    write("  " + String(p.message || "") + "\n");
    return;
  }
  const mark = p.overall === "pass" ? "✓" : "✗";
  write(`${mark} ${p.overall} (${ran.length} check${ran.length === 1 ? "" : "s"}: ${ran.join(", ")})\n`);
  for (const name of ran) {
    const run = p[name] as ResultPayload | undefined;
    if (run) write(`  ${run.passed ? "✓" : "✗"} ${name}\n`);
  }
});

// telemetry subcommands
registerRenderer("telemetry-show", (p) => {
  const events = (p.events || p) as ResultPayload[];
  const arr = Array.isArray(events) ? events : [events];
  write(`${arr.length} event${arr.length === 1 ? "" : "s"}\n`);
  for (const e of arr.slice(0, 10)) {
    write(
      "  " +
        (e.operation || "?") +
        " " +
        (e.success ? "✓" : "✗") +
        " " +
        (e.route || "") +
        (e.elapsed_ms ? " " + e.elapsed_ms + "ms" : "") +
        "\n"
    );
  }
});
registerRenderer("telemetry-export", (p) => write("✓ exported " + (p.count || 0) + " event(s)\n"));
registerRenderer("telemetry-prune", (p) => write("✓ pruned " + (p.count || 0) + " event(s)\n"));

// route-query
registerRenderer("route", (p) => {
  write((p.success !== false ? "✓ " + (p.route || "ok") : "✗ " + (p.errorCode || "routing failed")) + "\n");
});

// ast capabilities
registerRenderer("ast capabilities", (p) => {
  // The command path is "ast capabilities" (two CLI args joined with a space),
  // so the renderer key must match that, not the hyphenated legacy name.
  const raw = p as unknown;
  const langs = (Array.isArray(raw)
    ? raw
    : ((p as any).languages || (p as any).capabilities || [])) as Array<{
    lang: string;
    extensions?: string[];
    operations?: string[];
    limitations?: string[];
  }>;
  if (langs.length === 0) {
    write("✓ ok\n  no AST capabilities reported\n");
    return;
  }
  write(`✓ ok\n  ${langs.length} language(s) supported\n`);
  for (const l of langs) {
    const exts = (l.extensions || []).join(", ");
    const ops = (l.operations || []).length;
    const lim = l.limitations || [];
    write(`  ${l.lang}: ${exts || "—"} · ${ops} ops${lim.length ? " · " + lim.join("; ") : ""}\n`);
  }
});

// health / telemetry-summary
registerRenderer("health", (p) => {
  write((p.success !== false ? "✓ " : "✗ ") + (p.message || "") + "\n");
});
registerRenderer("telemetry-summary", (p) => {
  write((p.success !== false ? "✓ " : "✗ ") + (p.message || JSON.stringify(Object.keys(p)).slice(0, 120)) + "\n");
});

// ── helpers ────────────────────────────────────────────────────────────

function basePath(p: string): string {
  return p.includes("/") ? p.split("/").pop() || p : p;
}
function truncate(s: unknown, n: number): string {
  const str = String(s);
  return str.length > n ? str.slice(0, n - 1) + "…" : str;
}
