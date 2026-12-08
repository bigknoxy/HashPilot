import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * #23: the config file layers must reach routing. `route` (preview) and
 * `route-edit` (execute) must agree for identical inputs, `--config` must
 * change routing, and `--no-default-config` must mean "ignore the config file".
 */

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

type Layers = { global?: object; project?: object; cli?: object; env?: object };

function setup(layers: Layers) {
  const home = mkdtempSync(join(tmpdir(), "hp-home-"));
  const work = mkdtempSync(join(tmpdir(), "hp-work-"));
  if (layers.global) {
    mkdirSync(join(home, ".config", "hashpilot"), { recursive: true });
    writeFileSync(join(home, ".config", "hashpilot", "config.json"), JSON.stringify(layers.global));
  }
  if (layers.project) writeFileSync(join(work, ".hashpilot.json"), JSON.stringify(layers.project));
  let cliPath: string | undefined;
  if (layers.cli) {
    cliPath = join(work, "cli-override.json");
    writeFileSync(cliPath, JSON.stringify(layers.cli));
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    HASHPILOT_TELEMETRY: "0",
    HOME: home,
    HASHPILOT_ROUTE_POLICY: layers.env ? JSON.stringify(layers.env) : undefined,
  };
  const cleanup = () => {
    rmSync(home, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  };
  return { home, work, cliPath, env, cleanup };
}

function invoke(args: string[], ctx: ReturnType<typeof setup>) {
  const res = spawnSync("bun", ["run", CLI, ...args], {
    encoding: "utf8",
    cwd: ctx.work,
    env: ctx.env as NodeJS.ProcessEnv,
  });
  return JSON.parse(res.stdout || "{}");
}

// Forced routes are the cleanest signal: an operation override names the route.
const OP = "replace-body";
const FILE = "sample.ts";

/**
 * The route each command chose for the same input. `route-edit` may fall back to
 * `diff` when the chosen route lacks its arguments, so compare the chosen route
 * (`explanation.route`), not the route it finally executed.
 */
function routesFor(extra: string[], ctx: ReturnType<typeof setup>) {
  const preview = invoke(["route", FILE, OP, ...extra], ctx);
  const executed = invoke(["route-edit", FILE, OP, "--dry-run", ...extra], ctx);
  return { preview: preview.data?.route, executed: executed.data?.explanation?.route };
}

describe("config layers reach routing (#23)", () => {
  test("project config is honored by default by route and route-edit, and both agree", () => {
    const ctx = setup({ project: { routePolicy: { operationOverrides: { [OP]: "hash" } } } });
    try {
      expect(routesFor([], ctx)).toEqual({ preview: "hash", executed: "hash" });
    } finally {
      ctx.cleanup();
    }
  });

  test("--no-default-config ignores the config file on both commands", () => {
    const ctx = setup({ project: { routePolicy: { operationOverrides: { [OP]: "hash" } } } });
    try {
      expect(routesFor(["--no-default-config"], ctx)).toEqual({ preview: "ast", executed: "ast" });
    } finally {
      ctx.cleanup();
    }
  });

  test("--config <path> changes routing on both commands", () => {
    const ctx = setup({
      project: { routePolicy: { operationOverrides: { [OP]: "hash" } } },
      cli: { routePolicy: { operationOverrides: { [OP]: "diff" } } },
    });
    try {
      expect(routesFor(["--config", ctx.cliPath!], ctx)).toEqual({ preview: "diff", executed: "diff" });
    } finally {
      ctx.cleanup();
    }
  });

  test("the documented priority chain: env > CLI --config > project > global", () => {
    const layers: Layers = {
      global: { routePolicy: { operationOverrides: { [OP]: "diff" } } },
      project: { routePolicy: { operationOverrides: { [OP]: "hash" } } },
      cli: { routePolicy: { operationOverrides: { [OP]: "ast" } } },
      env: { operationOverrides: { [OP]: "diff" } },
    };
    // Each run removes the highest layer still present, so every level must win once.
    const expectations: Array<[Partial<Layers>, string]> = [
      [{}, "diff"], // env wins over all four layers
      [{ env: undefined }, "ast"], // CLI --config wins over project and global
      [{ env: undefined, cli: undefined }, "hash"], // project wins over global
      [{ env: undefined, cli: undefined, project: undefined }, "diff"], // global is the only layer left
    ];
    for (const [drop, want] of expectations) {
      const present: Layers = { ...layers, ...drop };
      const ctx = setup(present);
      try {
        const args = present.cli ? ["--config", ctx.cliPath!] : [];
        expect(routesFor(args, ctx)).toEqual({ preview: want, executed: want });
      } finally {
        ctx.cleanup();
      }
    }
  });
});
