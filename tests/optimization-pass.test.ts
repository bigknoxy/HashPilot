import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock } from "../src/core/locking";
import { computeHash } from "../src/core/read";
import { routeEdit } from "../src/core/router";
import { configureWriteBoundary, resetWriteBoundary } from "../src/core/paths";
import { guardedDirectEdit } from "../src/commands/shared";
import { readEvents, clearEvents } from "../src/core/telemetry";
import { resetSnapshots, setCurrentChangeSet } from "../src/core/snapshot";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

let work = "";
let home = "";

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "hp-work-"));
  home = mkdtempSync(join(tmpdir(), "hp-home-"));
  writeFileSync(join(work, "sample.ts"), "const a = 1;\nconst b = 2;\n");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    HASHPILOT_TELEMETRY: "0",
    ...env,
  };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined) delete merged[k];
  }
  const res = spawnSync("bun", ["run", CLI, ...args], {
    cwd: work,
    encoding: "utf8",
    env: merged as NodeJS.ProcessEnv,
  });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("process-level optimizations and direct-command safety", () => {
  test("a missing --config emits one warning, not one per config load", () => {
    const res = run([
      "--config", join(work, "missing-config.json"),
      "route-edit", "sample.ts", "rename-symbol",
      "--old-name", "a", "--new-name", "z",
    ]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout);
    const configWarnings = (parsed.warnings || []).filter((w: any) => w.code === "CONFIG_NOT_FOUND");
    expect(configWarnings.length).toBe(1);
  });

  test("direct ast commands record the real errorCode in telemetry, not PARSE_ERROR", () => {
    const res = run(
      ["ast", "rename-symbol", "sample.ts", "missingSymbol", "x"],
      { HASHPILOT_TELEMETRY: undefined },
    );
    expect(res.code).toBe(2);
    const log = readFileSync(join(home, ".agentic-tools", "logs", "telemetry.jsonl"), "utf8");
    const events = log.trim().split("\n").map((l) => JSON.parse(l));
    const event = events.find((e) => e.operation === "rename-symbol");
    expect(event).toBeDefined();
    expect(event.success).toBe(false);
    expect(event.errorCode).toBe("SYMBOL_NOT_FOUND");
  });

  test("replace-hash waits for an advisory lock held by another writer", async () => {
    const file = join(work, "sample.ts");
    const anchor = computeHash("const a = 1;");
    const release = await acquireLock(file, { timeoutMs: 2000 });
    const proc = Bun.spawn(
      ["bun", "run", CLI, "replace-hash", file, anchor, "CONST_A", "--range", "1:1"],
      {
        cwd: work,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home, HASHPILOT_TELEMETRY: "0" },
      },
    );
    // Wait long enough for an unguarded command to have exited, then prove it
    // is still blocked on the lock before releasing it.
    await Bun.sleep(300);
    expect(proc.exitCode).toBeNull();
    release();
    const exit = await proc.exited;
    expect(exit).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("CONST_A");
  });

  test("direct ast edits also wait for the advisory lock", async () => {
    const file = join(work, "sample.ts");
    const release = await acquireLock(file, { timeoutMs: 2000 });
    const proc = Bun.spawn(
      ["bun", "run", CLI, "ast", "rename-symbol", file, "a", "renamed"],
      {
        cwd: work,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home, HASHPILOT_TELEMETRY: "0" },
      },
    );
    await Bun.sleep(300);
    expect(proc.exitCode).toBeNull();
    release();
    expect(await proc.exited).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("renamed");
  });

  test("route-edit and batch reject a malformed --range as a usage error", () => {
    for (const args of [
      ["route-edit", "sample.ts", "replace-hash", "--old-hash", "x", "--new-content", "y", "--range", "nope"],
      ["batch", "replace-hash", "sample.ts", "--old-hash", "x", "--new-content", "y", "--range", "nope"],
    ]) {
      const res = run(args);
      expect(res.code).toBe(1);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.error.message).toContain("Invalid --range");
    }
  });

  test("hash route reads the target twice and never after replaceHash returns", async () => {
    const target = join(work, "sample.ts");
    const origFile = Bun.file;
    let reads = 0;
    configureWriteBoundary({ allowedRoots: [work] });
    Bun.file = ((p: any, ...rest: any[]) => {
      const f = (origFile as any)(p, ...rest);
      if (String(p).endsWith("sample.ts")) {
        return new Proxy(f, {
          get(obj, prop) {
            if (prop === "bytes") {
              return async () => {
                reads++;
                return (obj as any).bytes();
              };
            }
            const v = (obj as any)[prop];
            return typeof v === "function" ? v.bind(obj) : v;
          },
        });
      }
      return f;
    }) as any;
    try {
      const hash = computeHash("const a = 1;\nconst b = 2;\n");
      const res = await routeEdit({
        filePath: target,
        operation: "replace-hash",
        oldHash: hash,
        newContent: "const A = 1;\nconst b = 2;",
        dryRun: true,
      });
      expect(res.result.success).toBe(true);
      expect(reads).toBe(2);
      expect(res.result.newSource).toBeUndefined();
    } finally {
      Bun.file = origFile;
      resetWriteBoundary();
    }
  });

  test("an unreadable snapshot index does not fail an unrelated read-only command", () => {
    mkdirSync(join(home, ".agentic-tools", "snapshots", "index.jsonl"), { recursive: true });
    const res = run(["read-hash", "sample.ts", "1"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout).ok).toBe(true);
  });

  test("malformed --policy is a usage error on route-edit and route", () => {
    for (const args of [
      ["route-edit", "sample.ts", "rename-symbol", "--old-name", "a", "--new-name", "b", "--policy", "{"],
      ["route", "sample.ts", "rename-symbol", "--policy", "{"],
    ]) {
      const res = run(args);
      expect(res.code).toBe(1);
      expect(JSON.parse(res.stdout).error.code).toBe("INVALID_ARGUMENT");
    }
  });

  test("direct ast CAS refuses to overwrite a concurrent writer", async () => {
    const file = join(work, "sample.ts");
    configureWriteBoundary({ allowedRoots: [work] });
    try {
      const { result } = await guardedDirectEdit(file, "rename-symbol", false, () => {
        writeFileSync(file, "const concurrent = 9;\n");
        return {
          success: true,
          path: file,
          operation: "rename-symbol",
          changes: 1,
          message: "would rename",
          newSource: "const ours = 1;\n",
        };
      });
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe("STALE_ANCHOR");
      expect(readFileSync(file, "utf8")).toBe("const concurrent = 9;\n");
    } finally {
      resetWriteBoundary();
    }
  });

  test("lazy snapshot prune still enforces retention through the CLI", () => {
    writeFileSync(join(work, ".hashpilot.json"), JSON.stringify({ snapshots: { maxChangeSets: 1 } }));
    const first = run(["route-edit", "sample.ts", "rename-symbol", "--old-name", "a", "--new-name", "x"]);
    expect(first.code).toBe(0);
    const second = run(["route-edit", "sample.ts", "rename-symbol", "--old-name", "x", "--new-name", "y"]);
    expect(second.code).toBe(0);
    const index = readFileSync(join(home, ".agentic-tools", "snapshots", "index.jsonl"), "utf8");
    const ids = new Set(
      index.split("\n").filter(Boolean).map((l) => JSON.parse(l).changeSetId)
    );
    expect(ids.size).toBe(1);
  });

  test("MCP server reloads project config between tool calls", async () => {
    writeFileSync(join(work, ".hashpilot.json"), JSON.stringify({ routePolicy: { operationOverrides: { "rename-symbol": "diff" } } }));
    const proc = Bun.spawn(["bun", "run", CLI, "mcp", "--stdio"], {
      cwd: work,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, HASHPILOT_TELEMETRY: "0" },
    });
    const reader = proc.stdout.getReader();
    let buf = "";
    const decoder = new TextDecoder();
    async function nextResponse(): Promise<any> {
      while (!buf.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("MCP server closed stdout");
        buf += decoder.decode(value, { stream: true });
      }
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      return JSON.parse(line);
    }
    const req = (id: number) => JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "route_edit",
        arguments: {
          file: "sample.ts",
          operation: "rename-symbol",
          oldName: "a",
          newName: "b",
          oldContent: "const a = 1;",
          newContent: "const b = 1;",
          dryRun: true,
        },
      },
    });
    try {
      proc.stdin.write(req(1) + "\n");
      const first = await nextResponse();
      expect(first.result.structuredContent.data.route).toBe("diff");
      writeFileSync(join(work, ".hashpilot.json"), JSON.stringify({ routePolicy: { operationOverrides: { "rename-symbol": "ast" } } }));
      proc.stdin.write(req(2) + "\n");
      const second = await nextResponse();
      expect(second.result.structuredContent.data.route).toBe("ast");
      proc.stdin.end();
      await proc.exited;
    } finally {
      try { proc.kill(); } catch {}
      reader.releaseLock();
    }
  });

  test("hash-route provenance afterHash matches the written normalized file", async () => {
    const file = join(work, "sample.ts");
    const priorHome = process.env.HOME;
    process.env.HOME = home;
    configureWriteBoundary({ allowedRoots: [work] });
    resetSnapshots();
    setCurrentChangeSet(null);
    try {
      clearEvents();
      const hash = computeHash("const a = 1;\nconst b = 2;\n");
      const success = await routeEdit({
        filePath: file,
        operation: "replace-hash",
        oldHash: hash,
        newContent: "const A = 1;\nconst b = 2;",
      });
      expect(success.result.success).toBe(true);
      const events = readEvents(100).filter((e) => e.operation === "replace-hash");
      expect(events.length).toBe(1);
      expect(events[0]!.afterHash).toBe(computeHash("const A = 1;\nconst b = 2;\n"));

      const at = readFileSync(file, "utf8");
      expect(at).toBe("const A = 1;\nconst b = 2;\n");
      const dry = await routeEdit({
        filePath: file,
        operation: "replace-hash",
        oldHash: computeHash(at),
        newContent: at,
        dryRun: true,
      });
      expect(dry.result.success).toBe(true);
      const afterDry = readEvents(100).filter((e) => e.operation === "replace-hash");
      expect(afterDry[afterDry.length - 1]!.afterHash).toBeUndefined();
    } finally {
      if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
      resetWriteBoundary();
      resetSnapshots();
    }
  });

  test("invalid enum/numeric flags fail as usage errors", () => {
    const search = run(["search", "--engine", "bogus", "query"]);
    expect(search.code).toBe(1);
    expect(JSON.parse(search.stdout).error.code).toBe("INVALID_ARGUMENT");

    const prune = run(["telemetry", "prune", "--older-than", "abc"]);
    expect(prune.code).toBe(1);
    expect(JSON.parse(prune.stdout).error.code).toBe("INVALID_ARGUMENT");

    const verify = run(["verify-changes", "--timeout", "abc", "sample.ts"]);
    expect(verify.code).toBe(1);
    expect(JSON.parse(verify.stdout).error.code).toBe("INVALID_ARGUMENT");

    const intent = run(["intent", '{"operation":"rename-exported-symbol","symbol":"x","newName":"y"}', "--timeout", "abc"]);
    expect(intent.code).toBe(1);
    expect(JSON.parse(intent.stdout).error.code).toBe("INVALID_ARGUMENT");

    const diff = run(["diff", "generate", "f", "a", "b", "--context", "abc"]);
    expect(diff.code).toBe(1);
    expect(JSON.parse(diff.stdout).error.code).toBe("INVALID_ARGUMENT");

    const prov = run(["provenance", "query", "sample.ts", "--limit", "abc"]);
    expect(prov.code).toBe(1);
    expect(JSON.parse(prov.stdout).error.code).toBe("INVALID_ARGUMENT");
  });
});
