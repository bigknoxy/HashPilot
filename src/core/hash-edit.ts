import { computeHash } from "./read";
import { ErrorCode } from "./telemetry";
import { addWarning } from "./envelope";
import { assertWritable, atomicWrite, PathDeniedError, type AssertWritableOptions } from "./paths";
import { recordSnapshot } from "./snapshot";
import { firstParseError } from "./ast-edit";
import { readDecoded, decodeText, encodeText, type FileEncoding } from "./encoding";
import {
  computeLineMetrics,
  describeLineMetrics,
  type LineMetrics,
} from "./line-metrics";

/**
 * What to do when the anchor hash no longer matches the content at the given range.
 *
 * - `relocate` (default): search the file for a window whose hash equals `oldHash`.
 *   Exactly one match relocates the edit; zero or several is a hard failure.
 * - `off`: any mismatch fails immediately.
 *
 * Neither mode ever applies the edit to content the caller did not anchor to.
 */
export type RecoveryMode = "relocate" | "off";

export interface ReplaceHashOptions {
  range?: { start: number; end: number };
  dryRun?: boolean;
  contextLines?: number;
  /** Stale-anchor policy. Defaults to `"relocate"`. */
  recovery?: RecoveryMode;
  /** @deprecated Use `recovery: "off"`. Retained for source compatibility. */
  noRecovery?: boolean;
  /** Write-boundary overrides forwarded to `assertWritable`. */
  pathOptions?: AssertWritableOptions;
  /**
   * Internal callback invoked after a non-dry-run write with the normalized
   * post-edit file content. Lets `routeEdit` record provenance without a third
   * read of the target, and keeps the content out of the serialized result.
   */
  onWritten?: (fullContent: string) => void;
  /**
   * Skip the post-edit parse check. Off by default; the CLI sets it from
   * `--allow-parse-errors` only for files that already fail to parse.
   */
  skipParseCheck?: boolean;
}

export interface ReplaceHashResult {
  path: string;
  success: boolean;
  oldHash: string;
  /**
   * Hash of the content that was just written — the *range*, not the file, so a
   * caller can chain it straight into the next `oldHash` for the same region
   * without re-reading. On a whole-file edit the range is the file, so the two
   * coincide. The failure paths already reported the range hash; the success
   * path used to report the whole-file hash, so the one field meant two
   * incompatible things and chaining it always went STALE (#101).
   */
  newHash: string;
  /** Hash of the whole file after the edit. Absent on failure paths. */
  fileHash?: string;
  /**
   * Where the written content now lives, 1-indexed and inclusive of `start`,
   * exclusive-of-nothing (`end` is the last line). Pass it back as `range`
   * alongside `newHash`: a replacement with a different line count moves the
   * region, so the old range no longer describes it (#101).
   */
  newRange?: { start: number; end: number };
  linesChanged: number;
  /**
   * Structured breakdown of the blast radius: `added`, `removed`, `modified`,
   * and `changed`. `changed` equals `linesChanged`. Never double-counts lines
   * that are both appended/removed and reflected in the size delta (#166).
   * Absent on failure paths.
   */
  lineMetrics?: LineMetrics;
  stale: boolean;
  message: string;
  diff?: string;
  /** Number of auto-retries performed (1 if recovered from stale anchor, 0 otherwise) */
  retries?: number;
  /** Machine-readable failure cause. Absent on success. */
  errorCode?: ErrorCode;
  /** What the caller should do next when `success` is false. */
  recovery?: string;
  /** Range the anchor was relocated to, when relocation succeeded. */
  relocatedTo?: { start: number; end: number };
}

/**
 * Slide a window of `windowSize` lines across the file, collecting every start
 * index whose content hashes to `oldHash`. Stops after two hits — one is enough
 * to relocate, two is enough to know it is ambiguous.
 */
function findAnchorCandidates(lines: string[], windowSize: number, oldHash: string): number[] {
  const hits: number[] = [];
  if (windowSize <= 0 || windowSize > lines.length) return hits;
  for (let start = 0; start + windowSize <= lines.length; start++) {
    if (computeHash(lines.slice(start, start + windowSize).join("\n")) === oldHash) {
      hits.push(start);
      if (hits.length > 1) break;
    }
  }
  return hits;
}

export async function replaceHash(
  filePath: string,
  oldHash: string,
  newContent: string,
  options: ReplaceHashOptions = {}
): Promise<ReplaceHashResult> {
  const { range, dryRun = false } = options;
  // `noRecovery: true` is the legacy spelling of `recovery: "off"`.
  const recoveryMode: RecoveryMode = options.recovery ?? (options.noRecovery ? "off" : "relocate");

  const fail = (
    message: string,
    errorCode: ErrorCode,
    recovery: string,
    extra: Partial<ReplaceHashResult> = {},
  ): ReplaceHashResult => ({
    path: filePath,
    success: false,
    oldHash,
    newHash: "",
    linesChanged: 0,
    stale: false,
    retries: 0,
    message,
    errorCode,
    recovery,
    ...extra,
  });

  let content: string;
  let fileEncoding: FileEncoding | undefined;
  let originalRawBytes: Buffer | undefined;
  try {
    const decoded = await readDecoded(filePath);
    content = decoded.text;
    fileEncoding = decoded.encoding;
    originalRawBytes = decoded.rawBytes;
  } catch (e: any) {
    return fail(
      `Failed to read file: ${e.message}`,
      ErrorCode.FILE_NOT_FOUND,
      "Check that the path exists and is readable.",
    );
  }

  const lines = content.split("\n");

  // Defensive range validation. The CLI validates too, but replaceHash is a
  // public API: a NaN or inverted range must never reach the slice arithmetic,
  // where `slice(x, NaN)` yields an empty window and `slice(NaN)` re-appends
  // the whole file.
  if (range) {
    const { start, end } = range;
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      return fail(
        `Invalid range: start and end must be integers (got ${start}:${end}).`,
        ErrorCode.INVALID_ARGUMENT,
        "Pass --range as N or N:M with positive integers.",
      );
    }
    if (start < 1 || end < 1) {
      return fail(
        `Invalid range ${start}:${end}: line numbers are 1-indexed.`,
        ErrorCode.INVALID_ARGUMENT,
        "Use a start and end of 1 or greater.",
      );
    }
    if (start > end) {
      return fail(
        `Invalid range ${start}:${end}: start is after end.`,
        ErrorCode.INVALID_ARGUMENT,
        "Swap the bounds so start <= end.",
      );
    }
    if (end > lines.length) {
      return fail(
        `Invalid range ${start}:${end}: file has only ${lines.length} lines.`,
        ErrorCode.INVALID_ARGUMENT,
        `Use an end of at most ${lines.length}.`,
      );
    }
  }

  let targetStart: number;
  let targetEnd: number;

  if (range) {
    targetStart = range.start - 1;
    targetEnd = range.end;
  } else {
    targetStart = 0;
    targetEnd = lines.length;
  }

  let targetLines = lines.slice(targetStart, targetEnd);
  let targetText = targetLines.join("\n");
  const currentHash = computeHash(targetText);
  let stale = false;
  let retries = 0;
  let messageSuffix = "";
  let relocatedTo: { start: number; end: number } | undefined;

  if (currentHash !== oldHash) {
    // A whole-file anchor has nothing to relocate to — the anchor *is* the
    // file, so a mismatch means the caller's view of the file is stale. There
    // is no safe interpretation; refuse.
    const relocatable = recoveryMode === "relocate" && range !== undefined;

    if (!relocatable) {
      return fail(
        buildStaleMessage(oldHash, currentHash, targetStart + 1, targetEnd),
        ErrorCode.STALE_ANCHOR,
        "Re-read the file to obtain a current hash, then retry.",
        { newHash: currentHash, stale: true },
      );
    }

    const candidates = findAnchorCandidates(lines, targetEnd - targetStart, oldHash);

    if (candidates.length === 0) {
      return fail(
        buildStaleMessage(oldHash, currentHash, targetStart + 1, targetEnd) +
          `\n  The anchored content was not found anywhere else in the file.`,
        ErrorCode.STALE_ANCHOR,
        "Re-read the file to obtain a current hash, then retry.",
        { newHash: currentHash, stale: true },
      );
    }
    if (candidates.length > 1) {
      return fail(
        `AMBIGUOUS ANCHOR: content matching hash ${oldHash} appears at more than one location in ${filePath}.`,
        ErrorCode.AMBIGUOUS_ANCHOR,
        "Widen the range so the anchored content is unique, then retry.",
        { newHash: currentHash, stale: true },
      );
    }

    // Exactly one match: the content moved. Re-anchor onto it.
    const windowSize = targetEnd - targetStart;
    targetStart = candidates[0]!;
    targetEnd = targetStart + windowSize;
    targetLines = lines.slice(targetStart, targetEnd);
    targetText = targetLines.join("\n");
    stale = true;
    retries = 1;
    relocatedTo = { start: targetStart + 1, end: targetEnd };
    messageSuffix = ` (anchor relocated to lines ${relocatedTo.start}-${relocatedTo.end})`;
    // The edit succeeds, but it did not land where the caller pointed. Say so.
    addWarning({
      code: "ANCHOR_RELOCATED",
      message: `Anchor content moved; edit applied at lines ${relocatedTo.start}-${relocatedTo.end}.`,
      relocatedTo,
    });
  }

  let writePath: string | undefined;
  if (!dryRun) {
    try {
      writePath = assertWritable(filePath, options.pathOptions);
    } catch (e) {
      if (e instanceof PathDeniedError) {
        return fail(e.message, ErrorCode.PATH_DENIED, "Pass --allow-outside-root or choose a path inside the project root.");
      }
      throw e;
    }
  }

  return applyReplacement(
    filePath, lines, targetStart, targetEnd, targetLines, targetText,
    newContent, oldHash, dryRun, stale, retries, messageSuffix, relocatedTo, writePath,
    options.skipParseCheck === true, fileEncoding, originalRawBytes, options.onWritten,
  );
}

async function applyReplacement(
  filePath: string,
  lines: string[],
  targetStart: number,
  targetEnd: number,
  targetLines: string[],
  targetText: string,
  newContent: string,
  oldHash: string,
  dryRun: boolean,
  stale: boolean,
  retries: number,
  messageSuffix: string = "",
  relocatedTo?: { start: number; end: number },
  /** Symlink-resolved destination returned by assertWritable. Falls back to filePath on dry runs. */
  writePath?: string,
  skipParseCheck: boolean = false,
  encoding?: FileEncoding,
  originalRawBytes?: Buffer,
  onWritten?: (fullContent: string) => void,
): Promise<ReplaceHashResult> {
  // Normalize caller content first. `newContent` may come from `@file` (CRLF
  // checkout) or contain a BOM; encoding it directly with the target layout
  // would inject \r\r\n into CRLF files and CRLF into LF files.
  const normalizedNewContent = decodeText(newContent).text;
  const newContentLines = normalizedNewContent.split("\n");
  if (newContentLines[newContentLines.length - 1] === "" && !targetText.endsWith("\n")) {
    newContentLines.pop();
  }

  const newLines = [
    ...lines.slice(0, targetStart),
    ...newContentLines,
    ...lines.slice(targetEnd),
  ];
  const newFullContent = newLines.join("\n");
  // What will actually be on disk after the original file's layout is
  // restored (e.g. a trailing newline the caller omitted). Used for fileHash
  // and provenance afterHash so both endpoints hash the normalized file.
  const encodedForTarget = encoding ? encodeText(newFullContent, encoding) : newFullContent;
  const writtenNormalized = decodeText(encodedForTarget).text;
  const newFullHash = computeHash(writtenNormalized);
  // What actually landed in the file, hashed the same way `oldHash` was, so it
  // round-trips into the next call (#101).
  const newRangeText = newContentLines.join("\n");
  const newRangeHash = computeHash(newRangeText);
  const diff = buildDiff(targetStart + 1, targetLines, newContentLines);
  const lineMetrics = computeLineMetrics(targetLines, newContentLines);
  const linesChanged = lineMetrics.changed;
  const rangeLabel = `range ${targetStart + 1}-${targetEnd}`;

  // A hash edit is content-blind: it will happily splice half a function into
  // the middle of another one. When a parser exists for this language, refuse
  // the write if the result does not parse and the original did (#13).
  if (!skipParseCheck) {
    const after = firstParseError(newFullContent, filePath);
    if (after) {
      const lines0 = lines.join("\n");
      const before = firstParseError(lines0, filePath);
      if (!before) {
        return {
          path: filePath,
          success: false,
          oldHash,
          newHash: "",
          linesChanged: 0,
          stale: false,
          retries,
          errorCode: ErrorCode.PARSE_ERROR,
          message:
            `Edit was discarded: the result does not parse (syntax error at line ${after.line}:${after.column} — ${after.nodeType}). ` +
            `The file parsed cleanly before, so this replacement would have corrupted it.`,
          recovery: `hashpilot read-hash ${filePath} ${after.line} — re-read around the break, or pass --allow-parse-errors to write anyway.`,
        };
      }
    }
  }

  if (!dryRun) {
    // `writePath` is already boundary-resolved by the caller. Atomic, and
    // snapshotted, for the same reasons every other write is (#12). Encode
    // once from the layout we read at the start: snapshot hashes the bytes that
    // actually land on disk, and atomicWrite skips a redundant re-encode.
    const target = writePath ?? filePath;
    recordSnapshot(target, encodedForTarget, originalRawBytes);
    atomicWrite(target, encodedForTarget, { encoded: encoding !== undefined });
    onWritten?.(writtenNormalized);
  }

  const action = dryRun ? "Dry run: would replace" : "Replaced";
  return {
    path: filePath,
    success: true,
    oldHash,
    newHash: newRangeHash,
    fileHash: newFullHash,
    newRange: { start: targetStart + 1, end: targetStart + newContentLines.length },
    linesChanged,
    lineMetrics,
    stale,
    retries,
    relocatedTo,
    message: dryRun
      ? `${action} ${targetLines.length} lines with ${newContentLines.length} lines — ${describeLineMetrics(lineMetrics)}${messageSuffix}`
      : `${action} ${targetLines.length} lines with ${newContentLines.length} lines — ${describeLineMetrics(lineMetrics)}${messageSuffix} (${rangeLabel})`,
    diff,
  };
}

function buildStaleMessage(
  expected: string,
  actual: string,
  start: number,
  end: number
): string {
  return (
    `STALE ANCHOR: Content hash mismatch in lines ${start}-${end}.\n` +
    `  Expected hash: ${expected}\n` +
    `  Actual hash:   ${actual}\n` +
    `  The file has been modified since the hash was computed.\n` +
    `  Re-read the file and retry with the current hash.`
  );
}

function buildDiff(
  startLine: number,
  oldLines: string[],
  newLines: string[]
): string {
  const maxCtx = 3;
  const parts: string[] = [];
  const maxLen = Math.max(oldLines.length, newLines.length);
  let changeStart = -1;
  let changeEnd = -1;

  for (let i = 0; i < maxLen; i++) {
    const oldL = oldLines[i] ?? "";
    const newL = newLines[i] ?? "";
    if (oldL !== newL) {
      if (changeStart === -1) changeStart = i;
      changeEnd = i;
    }
  }

  if (changeStart === -1) return "(no changes)";

  const ctxStart = Math.max(0, changeStart - maxCtx);
  const ctxEnd = Math.min(maxLen - 1, changeEnd + maxCtx);

  for (let i = ctxStart; i <= ctxEnd; i++) {
    const ln = startLine + i;
    const oldL = oldLines[i];
    const newL = newLines[i];
    if (oldL === undefined && newL !== undefined) {
      parts.push(`+ ${ln} | ${newL}`);
    } else if (newL === undefined && oldL !== undefined) {
      parts.push(`- ${ln} | ${oldL}`);
    } else if (oldL !== newL) {
      parts.push(`- ${ln} | ${oldL}`);
      parts.push(`+ ${ln} | ${newL}`);
    } else {
      parts.push(`  ${ln} | ${oldL}`);
    }
  }
  return parts.join("\n");
}