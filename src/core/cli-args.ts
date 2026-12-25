/**
 * Shared CLI/MCP argument parsers.
 *
 * The CLI and the MCP operation registry are two front doors to the same
 * operations; keeping a parser only in `src/commands/` made the MCP copy drift
 * (B99: `"nope"` was silently treated as "no range" → whole-file replacement).
 */

/**
 * Parse `--range` / MCP `range`. Accepts `N` (meaning `N:N`) or `N:M`, both
 * 1-indexed and inclusive. Returns an error string rather than throwing so the
 * caller can emit it through `usageError` or an MCP tool error.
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
