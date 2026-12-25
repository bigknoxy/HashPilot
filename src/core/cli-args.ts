/**
 * Shared CLI/MCP argument parsing (#254).
 *
 * The CLI's `--range` and the MCP `range` parameter must accept and reject the
 * same strings. They previously had two parsers: the CLI's `parseRange` in
 * `commands/shared.ts` and a hand-written `parseRangeArg` in `core/operations.ts`
 * that silently returned `undefined` (meaning "whole file") for malformed input.
 * This module is the single implementation; both front doors import it.
 *
 * Accepted: `N` or `N:M`, positive integers, 1-indexed and inclusive.
 * Rejected: empty, non-numeric, zero/negative, inverted, and trailing-colon
 * forms, with a message the CLI and MCP both surface.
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