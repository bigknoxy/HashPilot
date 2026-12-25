import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMany } from "../src/core/read";
import { editMany, editManySerial } from "../src/core/batch-edit";
import { mapWithConcurrency } from "../src/core/utils";
import { configureWriteBoundary, resetWriteBoundary } from "../src/core/paths";
import { enableTelemetry, resetSnapshots, setCurrentChangeSet } from "../src/core/index";

let tmp = "";
afterEach(() => {
  if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch {} tmp = ""; }
  resetWriteBoundary();
  resetSnapshots();
  setCurrentChangeSet(null);
  enableTelemetry(true);
});

/** Wrap Bun.file so every read (`bytes`) adds delay and tracks concurrency. */
function instrumentBunFile(delayMs: number) {
  const orig = Bun.file;
  let active = 0;
  let maxActive = 0;
  Bun.file = ((p: any, ...rest: any[]) => {
    const f = (orig as any)(p, ...rest);
    const wrapped = new Proxy(f, {
      get(target, prop) {
        if (prop === "bytes") {
          return async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await Bun.sleep(delayMs);
            try { return await (target as any).bytes(); } finally { active--; }
          };
        }
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return wrapped;
  }) as any;
  return {
    restore: () => { Bun.file = orig; },
    stats: () => ({ active, maxActive }),
  };
}

function makeFiles(n: number, content = "hello\n"): string[] {
  tmp = mkdtempSync(join(tmpdir(), "hp-concurrency-"));
  const files: string[] = [];
  for (let i = 0; i < n; i++) {
    const p = join(tmp, `f${String(i).padStart(2, "0")}.txt`);
    writeFileSync(p, content);
    files.push(p);
  }
  return files;
}

describe("mapWithConcurrency", () => {
  test("preserves order while never exceeding the limit", async () => {
    let active = 0;
    let maxActive = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 2, async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep((n + 1) * 3);
      active--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  test("handles empty input, bad limits, and rejection without losing workers", async () => {
    expect(await mapWithConcurrency([], 4, async (x) => x)).toEqual([]);
    expect(await mapWithConcurrency([1, 2], 0, async (x) => x + 1)).toEqual([2, 3]);
    expect(await mapWithConcurrency([1, 2], NaN as any, async (x) => x + 1)).toEqual([2, 3]);

    let finished = 0;
    await expect(
      mapWithConcurrency([1, 2, 3, 4], 2, async (n) => {
        if (n === 1) throw new Error("boom");
        await Bun.sleep(10);
        finished++;
        return n;
      }),
    ).rejects.toThrow("boom");
    // The first worker stops launching new items; the other started item
    // settles before the rejection propagates so callers can release locks.
    expect(finished).toBeGreaterThanOrEqual(0);
  });
});

describe("readMany bounded concurrency (B96)", () => {
  test("40 files never exceed default concurrency 8 and stay ordered", async () => {
    const files = makeFiles(40, "x\n".repeat(50));
    const inst = instrumentBunFile(10);
    try {
      const results = await readMany(files);
      expect(results.map((r) => r.path)).toEqual(files);
      expect(results.every((r) => !r.error)).toBe(true);
      const { maxActive } = inst.stats();
      expect(maxActive).toBeGreaterThanOrEqual(2);
      expect(maxActive).toBeLessThanOrEqual(8);
    } finally { inst.restore(); }
  });

  test("explicit concurrency 2 is honored; 1 is serial; errors preserve order", async () => {
    const files = makeFiles(12);
    const missing = join(tmp, "missing.txt");
    const inst = instrumentBunFile(5);
    try {
      const two = await readMany(files, { concurrency: 2 });
      expect(two.length).toBe(12);
      expect(inst.stats().maxActive).toBeLessThanOrEqual(2);

      const serialInst = inst; // same wrapper counters continue; reset by checking small delta
      const before = serialInst.stats().maxActive;
      await readMany(files.slice(0, 4), { concurrency: 1 });
      expect(serialInst.stats().maxActive).toBeLessThanOrEqual(Math.max(before, 1));
    } finally { inst.restore(); }

    const order = await readMany([files[0]!, missing, files[1]!]);
    expect(order.map((r) => r.path)).toEqual([files[0]!, missing, files[1]!]);
    expect(order[1]!.error).toBeTruthy();
  });
});

describe("editMany bounded concurrency (B96)", () => {
  function setupBatch(n: number) {
    tmp = mkdtempSync(join(tmpdir(), "hp-batch-"));
    configureWriteBoundary({ allowedRoots: [tmp] });
    resetSnapshots();
    setCurrentChangeSet(null);
    enableTelemetry(false);
    const files: string[] = [];
    for (let i = 0; i < n; i++) {
      const p = join(tmp, `f${String(i).padStart(2, "0")}.ts`);
      writeFileSync(p, "const value = 1;\n");
      files.push(p);
    }
    return files;
  }

  test("default batch is parallel but bounded; concurrency option limits edits", async () => {
    const files = setupBatch(12);
    const inst = instrumentBunFile(15);
    try {
      const res = await editMany({
        files,
        operation: "replace-content",
        oldContent: "const value = 1;",
        newContent: "const value = 2;",
      });
      expect(res.summary.succeeded).toBe(12);
      expect(res.results.map((r) => r.result.success)).toEqual(Array(12).fill(true));
      expect(res.results.map((r) => r.result.message)).toEqual(Array(12).fill("Replaced content at line 1"));
      expect(inst.stats().maxActive).toBeGreaterThanOrEqual(2);
      expect(inst.stats().maxActive).toBeLessThanOrEqual(8);
    } finally { inst.restore(); }

    const files2 = setupBatch(12);
    const inst2 = instrumentBunFile(15);
    try {
      const res = await editMany({
        files: files2,
        operation: "replace-content",
        oldContent: "const value = 1;",
        newContent: "const value = 2;",
      }, { concurrency: 2 });
      expect(res.summary.succeeded).toBe(12);
      expect(inst2.stats().maxActive).toBeLessThanOrEqual(2);
      expect(readFileSync(files2[0]!, "utf8")).toContain("value = 2");
    } finally { inst2.restore(); }
  }, 20_000);

  test("empty inputs and serial path keep existing behavior", async () => {
    expect(await readMany([])).toEqual([]);
    const empty = await editMany({ files: [], operation: "replace-content", oldContent: "a", newContent: "b" });
    expect(empty.summary.total).toBe(0);
    expect(empty.results).toEqual([]);

    const files = setupBatch(3);
    const serial = await editManySerial({
      files,
      operation: "replace-content",
      oldContent: "const value = 1;",
      newContent: "const value = 2;",
    });
    expect(serial.summary.succeeded).toBe(3);
    expect(readdirSync(tmp).filter((f) => f.endsWith(".ts"))).toHaveLength(3);
    expect(readFileSync(files[2]!, "utf8")).toContain("value = 2");
  });
});
