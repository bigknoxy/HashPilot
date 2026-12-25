import type { Command } from "commander";
import { finish, usageError } from "../core/index";
import { installSkill, parseSkillAgents, type SkillScope } from "../core/index";

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** Register the `skill` command group. */
export function register(program: Command): void {
  program
    .command("skill")
    .description("Install the HashPilot agent skill into a project or user skills directory")
    .command("install")
    .alias("add")
    .description("Write SKILL.md for one or more agent hosts")
    .option("-g, --global", "Install for the current user under $HOME instead of the project")
    .option("--agent <agent...>", "Target: claude, opencode, pi, or all (repeatable or comma-separated; default: auto-detect)", collect)
    .option("--force", "Overwrite an existing SKILL.md whose content differs")
    .option("--dry-run", "Report planned actions without writing files")
    .action((opts) => {
      const parsed = parseSkillAgents(opts.agent ?? []);
      if ("error" in parsed) return usageError(parsed.error);
      const scope: SkillScope = opts.global ? "global" : "project";
      finish(
        installSkill({
          agents: parsed.agents,
          scope,
          force: Boolean(opts.force),
          dryRun: Boolean(opts.dryRun),
        }),
      );
    });
}
