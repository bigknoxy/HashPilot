import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { atomicWrite } from "./paths";
import { ErrorCode } from "./telemetry";

/**
 * `hashpilot skill install` — places the concise hashpilot SKILL.md into the
 * agent host's skills directory.
 *
 * These writes bypass `safeWrite` on purpose. The write boundary exists to keep
 * arbitrary agent edits away from credentials and agent config, but the skill
 * installer owns this exact, enumerated set of paths — global Claude lives
 * under `~/.claude`, which `hardDenyTargets()` refuses unconditionally, so
 * routing installation through `safeWrite` could never work. No caller-supplied
 * path is ever accepted.
 */

export type SkillAgent = "claude" | "opencode" | "pi";
export type SkillScope = "project" | "global";
export type SkillAction = "created" | "updated" | "unchanged" | "would-create" | "would-update";

export interface SkillTarget {
  agent: SkillAgent;
  path: string;
  action: SkillAction;
}

export interface SkillInstallResult {
  success: boolean;
  errorCode?: ErrorCode;
  message?: string;
  recovery?: string;
  skill: "hashpilot";
  scope: SkillScope;
  dryRun: boolean;
  targets: SkillTarget[];
}

export interface SkillInstallOptions {
  /** Omit to auto-detect existing agent roots in the chosen scope. */
  agents?: SkillAgent[];
  scope: SkillScope;
  force?: boolean;
  dryRun?: boolean;
  cwd?: string;
  home?: string;
}

export const SKILL_AGENTS: readonly SkillAgent[] = ["claude", "opencode", "pi"];

interface AgentLayout {
  /** Directory whose presence means this host is configured in the scope. */
  projectRoot: string[];
  globalRoot: string[];
  projectSkill: string[];
  globalSkill: string[];
}

const AGENT_LAYOUTS: Record<SkillAgent, AgentLayout> = {
  claude: {
    projectRoot: [".claude"],
    globalRoot: [".claude"],
    projectSkill: [".claude", "skills", "hashpilot"],
    globalSkill: [".claude", "skills", "hashpilot"],
  },
  opencode: {
    projectRoot: [".opencode"],
    globalRoot: [".config", "opencode"],
    projectSkill: [".opencode", "skills", "hashpilot"],
    globalSkill: [".config", "opencode", "skills", "hashpilot"],
  },
  pi: {
    projectRoot: [".pi"],
    globalRoot: [".pi"],
    projectSkill: [".pi", "skills", "hashpilot"],
    globalSkill: [".pi", "agent", "skills", "hashpilot"],
  },
};

const SKILL_FILE = "SKILL.md";
const TEMPLATE_PATH = join(import.meta.dir, "..", "..", "templates", "hashpilot-skill.md");

function agentRoot(agent: SkillAgent, scope: SkillScope, cwd: string, home: string): string {
  const layout = AGENT_LAYOUTS[agent];
  return scope === "global"
    ? join(home, ...layout.globalRoot)
    : join(cwd, ...layout.projectRoot);
}

export function skillTargetPath(
  agent: SkillAgent,
  scope: SkillScope,
  cwd: string = process.cwd(),
  home: string = homedir(),
): string {
  const layout = AGENT_LAYOUTS[agent];
  return scope === "global"
    ? join(home, ...layout.globalSkill, SKILL_FILE)
    : join(cwd, ...layout.projectSkill, SKILL_FILE);
}

/**
 * Expand `--agent` values (repeatable and/or comma-separated) into agents.
 * Returns `{ agents: undefined }` when none were given so the caller can
 * auto-detect; an empty array would install nothing.
 */
export function parseSkillAgents(values: string[]): { agents?: SkillAgent[] } | { error: string } {
  if (values.length === 0) return { agents: undefined };
  const requested = new Set<SkillAgent>();
  for (const raw of values) {
    for (const token of raw.split(",")) {
      const name = token.trim();
      if (!name) continue;
      if (name === "all") {
        for (const agent of SKILL_AGENTS) requested.add(agent);
        continue;
      }
      if (!(SKILL_AGENTS as readonly string[]).includes(name)) {
        return {
          error: `Unknown agent "${name}". Supported: ${SKILL_AGENTS.join(", ")}, all.`,
        };
      }
      requested.add(name as SkillAgent);
    }
  }
  if (requested.size === 0) {
    return { error: `No agent given. Supported: ${SKILL_AGENTS.join(", ")}, all.` };
  }
  return { agents: SKILL_AGENTS.filter((agent) => requested.has(agent)) };
}

export function detectSkillAgents(
  scope: SkillScope,
  cwd: string = process.cwd(),
  home: string = homedir(),
): SkillAgent[] {
  const detected = SKILL_AGENTS.filter((agent) => existsSync(agentRoot(agent, scope, cwd, home)));
  return detected.length > 0 ? detected : ["claude"];
}

export function loadSkillTemplate(): string {
  return readFileSync(TEMPLATE_PATH, "utf8");
}

export function installSkill(options: SkillInstallOptions): SkillInstallResult {
  const { scope, force = false, dryRun = false } = options;
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? homedir();
  const agents = options.agents ?? detectSkillAgents(scope, cwd, home);
  const content = loadSkillTemplate();

  const base = { skill: "hashpilot" as const, scope, dryRun };
  const targets: SkillTarget[] = [];
  const conflicts: string[] = [];

  for (const agent of agents) {
    const path = skillTargetPath(agent, scope, cwd, home);
    if (!existsSync(path)) {
      targets.push({ agent, path, action: dryRun ? "would-create" : "created" });
      continue;
    }
    let existing: string;
    try {
      existing = readFileSync(path, "utf8");
    } catch (e: any) {
      return {
        ...base,
        success: false,
        errorCode: ErrorCode.WRITE_FAILED,
        message: `Cannot read existing skill path ${path}: ${e?.message ?? e}`,
        recovery: `Remove or fix ${path}, then retry.`,
        targets: [],
      };
    }
    if (existing === content) {
      targets.push({ agent, path, action: "unchanged" });
    } else if (dryRun) {
      targets.push({ agent, path, action: "would-update" });
    } else if (force) {
      targets.push({ agent, path, action: "updated" });
    } else {
      conflicts.push(path);
    }
  }

  if (conflicts.length > 0) {
    return {
      ...base,
      success: false,
      errorCode: ErrorCode.SKILL_EXISTS,
      message: `SKILL.md already exists with different content: ${conflicts.join(", ")}. Re-run with --force to overwrite.`,
      recovery: `hashpilot skill install${scope === "global" ? " --global" : ""} --force`,
      targets: [],
    };
  }

  if (!dryRun) {
    for (const target of targets) {
      if (target.action === "unchanged") continue;
      mkdirSync(dirname(target.path), { recursive: true });
      // Exact template bytes: the installer replaces the whole file, unlike an
      // edit that preserves the target's pre-existing line endings.
      atomicWrite(target.path, content, { encoded: true });
    }
  }

  return { ...base, success: true, targets };
}
