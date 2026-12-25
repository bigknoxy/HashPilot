import type { Command } from "commander";
import {
  detectLanguage,
  chooseRoute,
  loadConfig,
  finish,
  usageError,
} from "../core/index";
import { parsePolicyFlag } from "./shared";

/** Register the `route` command group. */
export function register(program: Command): void {
  program
    .command("route")
    .description("Show which edit route would be chosen (with detailed explanation)")
    .argument("<file>", "File path")
    .argument("<operation>", "Operation name")
    .option("--policy <json>", "Inline policy JSON to test")
    .option("--no-default-config", "Ignore config file policies")
    .action((file: string, operation: string, opts) => {
      const lang = detectLanguage(file);
      const parsedPolicy = parsePolicyFlag(opts.policy);
      if ("error" in parsedPolicy) return usageError(parsedPolicy.error, { path: file });
      let policy = parsedPolicy.policy;
      if (!policy && opts.defaultConfig) {
        policy = loadConfig().routePolicy;
      }
      const { route, explanation } = chooseRoute(file, operation, policy);
      finish({
        file,
        operation,
        language: lang,
        route,
        explanation,
      });
    });

  program
    .command("config")
    .description("Show current HashPilot configuration")
    .option("--config <path>", "Config file path override")
    .action((opts) => {
      const config = loadConfig(opts.config);
      finish(config);
    });
}
