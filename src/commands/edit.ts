import type { Command } from "commander";
import {
  routeEdit,
  editMany,
  editManySerial,
  resolveContent,
  finish,
  usageError,
} from "../core/index";
import { withEditFlags, withProvenance, parseRange, parsePolicyFlag } from "./shared";

/** Parse `--range` and `--policy` once; malformed flags are usage errors, not crashes. */
function parseEditAddressing(opts: any): { range?: { start: number; end: number }; policy?: any } | { error: string } {
  let range: { start: number; end: number } | undefined;
  if (opts.range !== undefined) {
    const parsed = parseRange(opts.range);
    if ("error" in parsed) return parsed;
    range = parsed.range;
  }
  const policy = parsePolicyFlag(opts.policy);
  if ("error" in policy) return policy;
  return { range, policy: policy.policy };
}

/** Register the `edit` command group. */
export function register(program: Command): void {
  withProvenance(
    withEditFlags(
      program
        .command("route-edit")
        .description("Auto-routed structured edit through AST → Hash → Diff pipeline")
        .argument("<file>", "File path")
        .argument("<operation>", "Operation (rename-symbol, replace-body, add-import, remove-import, insert-before, insert-after, replace-hash, replace-content)")
    )
      .option("--dry-run", "Preview without writing")
      .option("--include-source", "On a dry run, return the whole post-edit file instead of a diff")
      .option("--no-default-config", "Ignore config file routePolicy (an explicit --policy still applies)")
  )

    .action(async (file: string, operation: string, opts) => {
      const addressing = parseEditAddressing(opts);
      if ("error" in addressing) return usageError(addressing.error, { path: file });
      const result = await routeEdit({
        filePath: file,
        operation,
        method: opts.method,
        oldHash: opts.oldHash,
        newContent: await resolveContent(opts.newContent),
        oldContent: opts.oldContent,
        range: addressing.range,
        oldName: opts.oldName,
        newName: opts.newName,
        symbolName: opts.symbol,
        newBody: await resolveContent(opts.newBody),
        importSpec: opts.importSpec,
        content: await resolveContent(opts.content),
        policy: addressing.policy,
        useConfigPolicy: opts.defaultConfig,
        dryRun: opts.dryRun,
        includeSource: opts.includeSource,
        actor: opts.actor,
        taskId: opts.taskId,
        reason: opts.reason,
      });

      finish(result);
    });

  withProvenance(
    withEditFlags(
      program
        .command("batch")
        .description("Apply the same edit to multiple files in parallel")
        .argument("<operation>", "Operation (rename-symbol, replace-body, add-import, remove-import, insert-before, insert-after, replace-hash, replace-content)")
        .argument("<files...>", "Files to edit")
    )
      .option("--serial", "Execute sequentially instead of parallel")
      .option("--dry-run", "Preview without writing")
      .option("--include-source", "On a dry run, return the whole post-edit file instead of a diff")
  )

    .action(async (operation: string, files: string[], opts) => {
      const addressing = parseEditAddressing(opts);
      if ("error" in addressing) return usageError(addressing.error);
      const batchParams = {
        files,
        operation,
        method: opts.method,
        oldHash: opts.oldHash,
        newContent: await resolveContent(opts.newContent),
        oldContent: opts.oldContent,
        range: addressing.range,
        oldName: opts.oldName,
        newName: opts.newName,
        symbolName: opts.symbol,
        newBody: await resolveContent(opts.newBody),
        importSpec: opts.importSpec,
        content: await resolveContent(opts.content),
        policy: addressing.policy,
        dryRun: opts.dryRun,
        includeSource: opts.includeSource,
        actor: opts.actor,
        taskId: opts.taskId,
        reason: opts.reason,
      };

      const result = opts.serial
        ? await editManySerial(batchParams)
        : await editMany(batchParams);

      finish(result);
    });
}
