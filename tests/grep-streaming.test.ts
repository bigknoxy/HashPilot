// B91 (#246): grepMany streams grep's stdout line by line and terminates the
// child as soon as the global maxResults cap is reached, instead of buffering
// all output and slicing after parsing. This file mocks child_process.spawn so
// the early-stop and partial-line behavior can be observed deterministically.
import { describe, test, expect, mock, afterAll } from "bun:test";
import { EventEmitter } from "node:events";

const CHILD_PROCESS_MODULE = "child_process";
const actualChildProcess = await import(CHILD_PROCESS_MODULE);
const realSpawn = actualChildProcess.spawn;

interface Scenario {
  chunks: string[];
  closeCode: number | null;
  stderrChunks?: string[];
}

let scenario: Scenario = { chunks: [], closeCode: 0 };
let killCount = 0;
let emittedAll = false;

function fakeSpawn(_cmd: string, _args: string[]) {
  const proc = new EventEmitter() as any;
  const stdout = new EventEmitter() as any;
  const stderr = new EventEmitter() as any;
  stdout.setEncoding = () => {};
  stderr.setEncoding = () => {};
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = () => {
    killCount++;
    return true;
  };

  queueMicrotask(() => {
    for (const chunk of scenario.chunks) {
      if (killCount > 0) {
        proc.emit("close", null, "SIGTERM");
        return;
      }
      stdout.emit("data", chunk);
    }
    if (killCount > 0) {
      proc.emit("close", null, "SIGTERM");
      return;
    }
    for (const chunk of scenario.stderrChunks ?? []) stderr.emit("data", chunk);
    emittedAll = true;
    proc.emit("close", scenario.closeCode, scenario.closeCode === 0 ? null : "1");
  });

  return proc;
}

mock.module(CHILD_PROCESS_MODULE, () => ({
  ...actualChildProcess,
  spawn: fakeSpawn,
}));

afterAll(() => {
  mock.module(CHILD_PROCESS_MODULE, () => ({
    ...actualChildProcess,
    spawn: realSpawn,
  }));
});

const { grepMany } = await import("../src/core/grep");

function reset(next: Scenario) {
  scenario = next;
  killCount = 0;
  emittedAll = false;
}

describe("grepMany streaming and early stop (#246/B91)", () => {
  test("streams lines and kills the child once the global cap is reached", async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `/root/f.txt:${i + 1}:needle ${i}`).join("\n") + "\n";
    reset({ chunks: [lines, "/root/f.txt:1001:needle late\n"], closeCode: 0 });

    const result = await grepMany("needle", ["/root"], { maxResults: 1 });

    expect(result.error).toBeUndefined();
    expect(result.results.length).toBe(1);
    expect(result.results[0]).toMatchObject({ path: "/root/f.txt", line: 1, content: "needle 0", column: 1 });
    expect(killCount).toBe(1);
    expect(emittedAll).toBe(false);
  });

  test("processes a final line that has no trailing newline", async () => {
    reset({
      chunks: ["/root/a.txt:1:needle one\n/root/a.txt:2:needle two"],
      closeCode: 0,
    });

    const result = await grepMany("needle", ["/root"]);

    expect(result.error).toBeUndefined();
    expect(result.results.map((r) => r.line)).toEqual([1, 2]);
    expect(result.results[1].content).toBe("needle two");
  });

  test("no-match exit code 1 with empty stderr resolves cleanly", async () => {
    reset({ chunks: [], closeCode: 1, stderrChunks: [] });
    const result = await grepMany("needle", ["/root"]);
    expect(result.results).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  test("nonzero exit with stderr is still reported as an error", async () => {
    reset({ chunks: [], closeCode: 2, stderrChunks: ["grep: /missing: No such file or directory\n"] });
    const result = await grepMany("needle", ["/missing"]);
    expect(result.results).toEqual([]);
    expect(result.error).toContain("Command failed");
  });
});
