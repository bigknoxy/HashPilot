import type { Command } from "commander";
import {
  replaceHash,
  detectLanguage,
  recordEvent,
  buildProvenanceFields,
  finish,
  usageError,
  ErrorCode,
} from "../core/index";
import { parseRange, withProvenance, withEditLock } from "./shared";

/** Register the `hash` command group. */
export function register(program: Command): void {
  withProvenance(
    program
      .command("replace-hash")
      .description("Replace content identified by hash anchor")
      .argument("<file>", "File path")
      .argument("<old-hash>", "Hash of content to replace")
      .argument("<new-content>", "New content (or @file to read from file)")
      .option("--range <start:end>", "Line range (1-indexed). N or N:M")
      .option("--no-recover", "Fail immediately on a stale anchor instead of attempting relocation")
      .option("--dry-run", "Preview without writing")
  )

    .action(async (file: string, oldHash: string, newContent: string, opts) => {
      const start = Date.now();
      let content = newContent;
      if (newContent.startsWith("@")) {
        content = await Bun.file(newContent.slice(1)).text();
      }
      let range: { start: number; end: number } | undefined;
      if (opts.range !== undefined) {
        const parsed = parseRange(opts.range);
        if ("error" in parsed) return usageError(parsed.error, { path: file });
        range = parsed.range;
      }
      const result = await withEditLock(
        file,
        Boolean(opts.dryRun),
        () => replaceHash(file, oldHash, content, {
          range,
          dryRun: opts.dryRun,
          // Commander maps --no-recover to opts.recover === false.
          recovery: opts.recover === false ? "off" : "relocate",
          skipParseCheck: Boolean(program.opts().allowParseErrors),
        }),
        (message, recovery) => ({
          path: file,
          success: false,
          oldHash,
          newHash: "",
          linesChanged: 0,
          stale: true,
          retries: 0,
          message,
          errorCode: ErrorCode.LOCK_TIMEOUT,
          recovery,
        }),
      );
      const provFields = buildProvenanceFields({
        actor: opts.actor,
        taskId: opts.taskId,
        reason: opts.reason,
        filePath: file,
      });
      // A lock timeout is a retryable conflict, but it is NOT a stale anchor:
      // deriving `fallback_reason` from `stale` alone made lock contention
      // inflate the stale-anchor health metric.
      const isStaleAnchor =
        result.errorCode === ErrorCode.STALE_ANCHOR || (result.stale && (result.retries ?? 0) > 0);
      recordEvent({
        operation: "replace-hash",
        route: "hash",
        file,
        language: detectLanguage(file) || undefined,
        success: result.success,
        errorCode: result.success ? undefined : result.errorCode,
        fallback_reason: isStaleAnchor ? "stale-anchor" : undefined,
        retries: result.retries ?? 0,
        elapsed_ms: Date.now() - start,
        ...provFields,
      });
      finish(result);
    });
}
