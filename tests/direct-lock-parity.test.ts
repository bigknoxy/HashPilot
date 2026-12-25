import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch, generateUnifiedDiff } from "../src/core/diff-engine";
import { executePlan } from "../src/core/plan-executor";
import { acquireLock } from "../src/core/locking";
import { configureWriteBoundary, resetWriteBoundary } from "../src/core/paths";
import { enableTelemetry, resetSnapshots, setCurrentChangeSet } from "../src/core/index";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");

let tmp = "";
function setupFile(content = "alpha\nbeta\ngamma\n"): string {
  tmp = mkdtempSync(join(tmpdir(), "hp-b98-"));
  const file = join(tmp, "sample.txt");
  writeFileSync(file, content);
  configureWriteBoundary({ allowedRoots: [tmp] });
  resetSnapshots();
  setCurrentChangeSet(null);
  enableTelemetry(false);
  return file;
}

afterEach(() => {
  resetWriteBoundary();
  resetSnapshots();
  setCurrentChangeSet(null);
  enableTelemetry(true);
  if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch {} tmp = ""; }
});

function patchText(oldSrc: string, newSrc: string): string {
  return generateUnifiedDiff(oldSrc, newSrc, "sample.txt");
}

function planFor(file: string, oldContent: string, newContent: string): any {
  return {
    intent: { operation: "add-parameter", symbol: "x", param: { name: "x" } },
    definition: { file, name: "x", kind: "function", line: 1, column: 0 },
    references: [],
    steps: [{
      order: 0,
      file,
      operation: "diff",
      description: "replace",
      params: { oldContent, newContent },
    }],
    impactSummary: "",
  };
}

/** Wrap Bun.file so the Nth bytes() call mutates the target file first. */
function interruptRead(file: string, mutateOnCall: number | ((call: number) => boolean), mutate: () => void) {
  const orig = Bun.file;
  let calls = 0;
  Bun.file = ((p: any, ...rest: any[]) => {
    const f = (orig as any)(p, ...rest);
    if (String(p) !== file) return f;
    return new Proxy(f, {
      get(target, prop) {
        if (prop === "bytes") {
          return async () => {
            calls++;
            const should = typeof mutateOnCall === "function" ? mutateOnCall(calls) : calls === mutateOnCall;
            if (should) mutate();
            return (target as any).bytes();
          };
        }
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }) as any;
  return { restore: () => { Bun.file = orig; }, calls: () => calls };
}

describe("diff apply lock and CAS (B98)", () => {
  test("CLI diff apply waits for an advisory lock; dry-run does not", async () => {
    const file = setupFile();
    const oldSrc = readFileSync(file, "utf8");
    const newSrc = "alpha\nBETA\ngamma\n";
    const patchFile = join(tmp, "p.patch");
    writeFileSync(patchFile, patchText(oldSrc, newSrc));

    const release = await acquireLock(file, { timeoutMs: 2000 });
    const proc = Bun.spawn(["bun", "run", CLI, "diff", "apply", file, "--patch", patchFile], {
      cwd: tmp,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: tmp, HASHPILOT_TELEMETRY: "0" },
    });
    try {
      await Bun.sleep(300);
      expect(proc.exitCode).toBeNull();
      release();
      expect(await proc.exited).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(newSrc);
    } finally {
      try { release(); } catch {}
      try { proc.kill(); } catch {}
    }

    // Dry-run must not block on the held lock and must not write.
    const file2 = setupFile();
    const patchFile2 = join(tmp, "p2.patch");
    writeFileSync(patchFile2, patchText(readFileSync(file2, "utf8"), "alpha\nBETA\ngamma\n"));
    const held = await acquireLock(file2, { timeoutMs: 2000 });
    try {
      const started = Date.now();
      const dry = Bun.spawnSync(
        ["bun", "run", CLI, "diff", "apply", file2, "--patch", patchFile2, "--dry-run"],
        { cwd: tmp, encoding: "utf8", env: { ...process.env, HOME: tmp, HASHPILOT_TELEMETRY: "0" } },
      );
      expect(dry.exitCode).toBe(0);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(readFileSync(file2, "utf8")).toBe("alpha\nbeta\ngamma\n");
    } finally { held(); }
  }, 20_000);

  test("applyPatch refuses with STALE_ANCHOR when the file changes before write", async () => {
    const file = setupFile();
    const patch = patchText("alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\n");
    const proxy = interruptRead(file, 2, () => writeFileSync(file, "external writer\n"));
    try {
      const result = await applyPatch(file, patch);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe("STALE_ANCHOR");
      expect(result.stale).toBe(true);
      expect(result.newSource).toBeUndefined();
      expect(readFileSync(file, "utf8")).toBe("external writer\n");
    } finally { proxy.restore(); }
  });
});

describe("executePlan lock and CAS (B98)", () => {
  test("contended lock returns LOCK_TIMEOUT; dry-run is never blocked", async () => {
    const file = setupFile("const a = 1;\n");
    const plan = planFor(file, "const a = 1;", "const a = 2;");
    const held = await acquireLock(file, { timeoutMs: 2000 });
    try {
      const started = Date.now();
      const res = await executePlan(plan, {
        verify: false,
        dryRun: false,
        revertOnFailure: false,
        lockTimeoutMs: 200,
      });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.success).toBe(false);
      expect(res.errorCode).toBe("LOCK_TIMEOUT");
      expect(readFileSync(file, "utf8")).toBe("const a = 1;\n");

      const dry = await executePlan(plan, { verify: false, dryRun: true, revertOnFailure: false });
      expect(dry.success).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("const a = 1;\n");
    } finally { held(); }
  });

  test("a step whose file changes before write fails with STALE_ANCHOR", async () => {
    const file = setupFile("const a = 1;\n");
    const plan = planFor(file, "const a = 1;", "const a = 2;");
    // Call 1 = step source read, call 2 = pre-write CAS re-read.
    const proxy = interruptRead(file, 2, () => writeFileSync(file, "const external = 9;\n"));
    try {
      const res = await executePlan(plan, {
        verify: false,
        dryRun: false,
        revertOnFailure: false,
      });
      expect(res.success).toBe(false);
      expect(res.steps[0]!.success).toBe(false);
      expect(res.steps[0]!.errorCode).toBe("STALE_ANCHOR");
      expect(res.errorCode).toBe("STALE_ANCHOR");
      expect(readFileSync(file, "utf8")).toBe("const external = 9;\n");
    } finally { proxy.restore(); }
  });

  test("replace-hash plan step does not deadlock on its own lock", async () => {
    const file = setupFile("const a = 1;\n");
    const plan = {
      intent: { operation: "add-parameter", symbol: "x", param: { name: "x" } },
      definition: { file, name: "x", kind: "function", line: 1, column: 0 },
      references: [],
      steps: [{
        order: 0,
        file,
        operation: "replace-hash",
        description: "replace",
        params: { newContent: "const a = 2;\n" },
      }],
      impactSummary: "",
    };
    const res = await executePlan(plan, { verify: false, dryRun: false, revertOnFailure: false });
    expect(res.success).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("const a = 2;\n");
  });
});
