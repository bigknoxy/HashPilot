import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * B100 — `hashpilot skill install` is a scriptable install surface for the
 * agent skill. Every assertion runs the real CLI in a temp project and temp
 * HOME so neither scope can touch the developer's real agent directories.
 */

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");
const TEMPLATE = join(ROOT, "templates", "hashpilot-skill.md");

let dir = "";
let home = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hp-skill-proj-"));
  home = mkdtempSync(join(tmpdir(), "hp-skill-home-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function run(args: string[]) {
  const res = spawnSync("bun", ["run", CLI, ...args], {
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, HOME: home, HASHPILOT_TELEMETRY: "0" },
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function envelope(stdout: string) {
  return JSON.parse(stdout);
}

const projectSkill = (agentDir: string) => join(dir, agentDir, "skills", "hashpilot", "SKILL.md");
const globalSkill = (...parts: string[]) => join(home, ...parts, "skills", "hashpilot", "SKILL.md");

describe("project scope", () => {
  test("--agent claude creates .claude/skills/hashpilot/SKILL.md with the template content", () => {
    const res = run(["skill", "install", "--agent", "claude"]);
    expect(res.code).toBe(0);
    const env = envelope(res.stdout);
    expect(env.ok).toBe(true);
    expect(env.data.skill).toBe("hashpilot");
    expect(env.data.scope).toBe("project");
    expect(env.data.dryRun).toBe(false);
    const path = projectSkill(".claude");
    expect(env.data.targets).toEqual([{ agent: "claude", path, action: "created" }]);
    expect(readFileSync(path, "utf8")).toBe(readFileSync(TEMPLATE, "utf8"));
    // Only the requested agent's directory is touched.
    expect(existsSync(join(dir, ".opencode"))).toBe(false);
    expect(existsSync(join(dir, ".pi"))).toBe(false);
  });

  test("--agent opencode and --agent pi write their exact project paths", () => {
    const oc = run(["skill", "install", "--agent", "opencode"]);
    expect(oc.code).toBe(0);
    const ocPath = projectSkill(".opencode");
    expect(envelope(oc.stdout).data.targets).toEqual([
      { agent: "opencode", path: ocPath, action: "created" },
    ]);
    expect(readFileSync(ocPath, "utf8")).toBe(readFileSync(TEMPLATE, "utf8"));

    const pi = run(["skill", "install", "--agent", "pi"]);
    expect(pi.code).toBe(0);
    const piPath = projectSkill(".pi");
    expect(envelope(pi.stdout).data.targets).toEqual([
      { agent: "pi", path: piPath, action: "created" },
    ]);
    expect(readFileSync(piPath, "utf8")).toBe(readFileSync(TEMPLATE, "utf8"));
  });

  test("--agent may be repeated", () => {
    const res = run(["skill", "install", "--agent", "claude", "--agent", "opencode"]);
    expect(res.code).toBe(0);
    const targets = envelope(res.stdout).data.targets;
    expect(targets.map((t: any) => t.agent).sort()).toEqual(["claude", "opencode"]);
    expect(existsSync(projectSkill(".claude"))).toBe(true);
    expect(existsSync(projectSkill(".opencode"))).toBe(true);
    expect(existsSync(projectSkill(".pi"))).toBe(false);
  });

  test("--agent accepts comma-separated values", () => {
    const res = run(["skill", "install", "--agent", "opencode,pi"]);
    expect(res.code).toBe(0);
    const targets = envelope(res.stdout).data.targets;
    expect(targets.map((t: any) => t.agent).sort()).toEqual(["opencode", "pi"]);
  });

  test("--agent all installs every supported agent", () => {
    const res = run(["skill", "install", "--agent", "all"]);
    expect(res.code).toBe(0);
    const targets = envelope(res.stdout).data.targets;
    expect(targets.map((t: any) => t.agent).sort()).toEqual(["claude", "opencode", "pi"]);
    for (const p of [projectSkill(".claude"), projectSkill(".opencode"), projectSkill(".pi")]) {
      expect(existsSync(p)).toBe(true);
    }
  });

  test("an unknown agent is a usage error", () => {
    const res = run(["skill", "install", "--agent", "bogus"]);
    expect(res.code).toBe(1);
    const env = envelope(res.stdout);
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("INVALID_ARGUMENT");
  });
});

describe("global scope", () => {
  test("--global writes each exact path under $HOME, including ~/.claude", () => {
    const res = run(["skill", "install", "--global", "--agent", "all"]);
    expect(res.code).toBe(0);
    const env = envelope(res.stdout);
    expect(env.data.scope).toBe("global");
    const paths = [
      ["claude", globalSkill(".claude")],
      ["opencode", globalSkill(".config", "opencode")],
      ["pi", globalSkill(".pi", "agent")],
    ] as const;
    for (const [agent, path] of paths) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(readFileSync(TEMPLATE, "utf8"));
      expect(env.data.targets).toContainEqual({ agent, path, action: "created" });
    }
    // Global scope must not write into the project.
    expect(existsSync(join(dir, ".claude"))).toBe(false);
    expect(existsSync(join(dir, ".pi"))).toBe(false);
  });

  test("-g is the short form of --global", () => {
    const res = run(["skill", "install", "-g", "--agent", "claude"]);
    expect(res.code).toBe(0);
    expect(envelope(res.stdout).data.scope).toBe("global");
    expect(existsSync(globalSkill(".claude"))).toBe(true);
  });
});

describe("auto-detection", () => {
  test("selects only the agent roots that already exist", () => {
    mkdirSync(join(dir, ".opencode"));
    const res = run(["skill", "install"]);
    expect(res.code).toBe(0);
    const targets = envelope(res.stdout).data.targets;
    expect(targets.map((t: any) => t.agent)).toEqual(["opencode"]);
    expect(existsSync(projectSkill(".opencode"))).toBe(true);
    expect(existsSync(projectSkill(".claude"))).toBe(false);
    expect(existsSync(projectSkill(".pi"))).toBe(false);
  });

  test("falls back to claude when no agent root exists", () => {
    const res = run(["skill", "install"]);
    expect(res.code).toBe(0);
    const targets = envelope(res.stdout).data.targets;
    expect(targets).toEqual([
      { agent: "claude", path: projectSkill(".claude"), action: "created" },
    ]);
  });

  test("global auto-detection reads the user-level agent roots", () => {
    mkdirSync(join(home, ".pi"), { recursive: true });
    const res = run(["skill", "install", "--global"]);
    expect(res.code).toBe(0);
    const targets = envelope(res.stdout).data.targets;
    expect(targets.map((t: any) => t.agent)).toEqual(["pi"]);
    expect(existsSync(globalSkill(".pi", "agent"))).toBe(true);
    expect(existsSync(globalSkill(".claude"))).toBe(false);
  });
});

describe("idempotency, --force, and --dry-run", () => {
  test("re-running with identical content reports unchanged and does not rewrite", () => {
    expect(run(["skill", "install", "--agent", "claude"]).code).toBe(0);
    const path = projectSkill(".claude");
    const pinned = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, pinned, pinned);

    const res = run(["skill", "install", "--agent", "claude"]);
    expect(res.code).toBe(0);
    expect(envelope(res.stdout).data.targets).toEqual([
      { agent: "claude", path, action: "unchanged" },
    ]);
    expect(statSync(path).mtimeMs).toBe(pinned.getTime());
  });

  test("a differing existing file without --force fails SKILL_EXISTS, exits 1, leaves bytes intact", () => {
    expect(run(["skill", "install", "--agent", "claude"]).code).toBe(0);
    const path = projectSkill(".claude");
    writeFileSync(path, "custom skill\n");

    const res = run(["skill", "install", "--agent", "claude"]);
    expect(res.code).toBe(1);
    const env = envelope(res.stdout);
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("SKILL_EXISTS");
    expect(readFileSync(path, "utf8")).toBe("custom skill\n");
  });

  test("a conflict blocks the whole run before any other target is written", () => {
    expect(run(["skill", "install", "--agent", "claude"]).code).toBe(0);
    const claudePath = projectSkill(".claude");
    writeFileSync(claudePath, "custom skill\n");

    const res = run(["skill", "install", "--agent", "claude", "--agent", "opencode"]);
    expect(res.code).toBe(1);
    expect(envelope(res.stdout).error.code).toBe("SKILL_EXISTS");
    expect(readFileSync(claudePath, "utf8")).toBe("custom skill\n");
    expect(existsSync(projectSkill(".opencode"))).toBe(false);
  });

  test("--force overwrites a differing file and reports updated", () => {
    expect(run(["skill", "install", "--agent", "claude"]).code).toBe(0);
    const path = projectSkill(".claude");
    writeFileSync(path, "custom skill\n");

    const res = run(["skill", "install", "--agent", "claude", "--force"]);
    expect(res.code).toBe(0);
    expect(envelope(res.stdout).data.targets).toEqual([
      { agent: "claude", path, action: "updated" },
    ]);
    expect(readFileSync(path, "utf8")).toBe(readFileSync(TEMPLATE, "utf8"));
  });

  test("--dry-run writes nothing and reports would-create", () => {
    const res = run(["skill", "install", "--agent", "claude", "--dry-run"]);
    expect(res.code).toBe(0);
    const env = envelope(res.stdout);
    expect(env.data.dryRun).toBe(true);
    expect(env.data.targets).toEqual([
      { agent: "claude", path: projectSkill(".claude"), action: "would-create" },
    ]);
    expect(existsSync(join(dir, ".claude"))).toBe(false);
  });

  test("--dry-run reports would-update for a differing file and leaves it untouched", () => {
    expect(run(["skill", "install", "--agent", "claude"]).code).toBe(0);
    const path = projectSkill(".claude");
    writeFileSync(path, "custom skill\n");

    const res = run(["skill", "install", "--agent", "claude", "--dry-run"]);
    expect(res.code).toBe(0);
    expect(envelope(res.stdout).data.targets).toEqual([
      { agent: "claude", path, action: "would-update" },
    ]);
    expect(readFileSync(path, "utf8")).toBe("custom skill\n");
  });
});

describe("skill add alias", () => {
  test("`skill add` installs the skill", () => {
    const res = run(["skill", "add", "--agent", "opencode"]);
    expect(res.code).toBe(0);
    expect(envelope(res.stdout).data.targets).toEqual([
      { agent: "opencode", path: projectSkill(".opencode"), action: "created" },
    ]);
    expect(existsSync(projectSkill(".opencode"))).toBe(true);
  });
});

describe("skill template", () => {
  const template = readFileSync(TEMPLATE, "utf8");

  test("is concise and carries valid hashpilot frontmatter", () => {
    const lines = template.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(60);
    expect(lines.length).toBeLessThanOrEqual(110);
    expect(template.startsWith("---\nname: hashpilot\ndescription: ")).toBe(true);
    const end = template.indexOf("\n---\n", 4);
    expect(end).toBeGreaterThan(0);
    expect(template.slice(0, end)).toContain("description: ");
  });

  test("documents the edit hierarchy, core commands, and contract", () => {
    for (const token of [
      "AST",
      "replace-hash",
      "--range N:M",
      "read-many",
      "read-hash",
      "ast find-symbols",
      "ast rename-symbol",
      "ast replace-body",
      "ast add-import",
      "ast remove-import",
      "ast insert-before",
      "ast insert-after",
      "route-edit",
      "batch",
      "verify-changes",
      "intent",
      "mcp --stdio",
      "apiVersion",
      "data.result",
      "error.code",
      "error.recovery",
      "ROUTE_FALLBACK",
      "ANCHOR_RELOCATED",
      "STALE_ANCHOR",
      "newHash",
      "newRange",
      "--dry-run",
      "70",
    ]) {
      expect(template).toContain(token);
    }
  });

  test("tells the agent not to create, delete, or move files", () => {
    expect(template.toLowerCase()).toContain("does not create, delete");
  });
});
