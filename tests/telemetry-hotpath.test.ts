import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  statSync,
  chmodSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  recordEvent,
  clearEvents,
  configureTelemetry,
  readEvents,
  MAX_FILE_SIZE,
  MAX_ROTATED_FILES,
} from "../src/core/telemetry";
import { redactSecrets, redactEvent } from "../src/core/redact";

const TELEMETRY_MODULE = resolve(import.meta.dir, "..", "src", "core", "telemetry.ts");

let savedHome: string | undefined;
let sandboxHome = "";

beforeEach(() => {
  savedHome = process.env.HOME;
  sandboxHome = mkdtempSync(join(tmpdir(), "hp-telemetry-hotpath-"));
  process.env.HOME = sandboxHome;
});

afterEach(() => {
  clearEvents();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  try {
    rmSync(sandboxHome, { recursive: true, force: true });
  } catch {}
});

function logDir(home = sandboxHome): string {
  return join(home, ".agentic-tools", "logs");
}
function logFile(home = sandboxHome): string {
  return join(logDir(home), "telemetry.jsonl");
}

describe("telemetry hot path (#247/B92)", () => {
  test("steady-state recordEvent avoids repeated metadata calls", async () => {
    const script = `
      (async () => {
        const fs = require("node:fs");
        const counts = {};
        for (const name of ["existsSync", "statSync", "mkdirSync", "chmodSync", "appendFileSync", "readdirSync", "readFileSync"]) {
          const orig = fs[name];
          if (typeof orig !== "function") continue;
          counts[name] = 0;
          fs[name] = (...args) => { counts[name]++; return orig(...args); };
        }
        const tele = await import(${JSON.stringify(TELEMETRY_MODULE)});
        tele.clearEvents();
        tele.recordEvent({ operation: "warm", route: "other", success: true, elapsed_ms: 1 });
        for (const k of Object.keys(counts)) counts[k] = 0;
        tele.recordEvent({ operation: "steady", route: "other", success: true, elapsed_ms: 1 });
        console.log(JSON.stringify(counts));
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const proc = Bun.spawn(["bun", "-e", script], {
      env: { ...process.env, HOME: sandboxHome },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    expect(code, stderr).toBe(0);
    const counts = JSON.parse(stdout.trim().split("\n").pop()!);

    expect(counts.existsSync ?? 0).toBe(0);
    expect(counts.statSync ?? 0).toBeLessThanOrEqual(2);
    expect(counts.mkdirSync ?? 0).toBe(0);
    expect(counts.chmodSync ?? 0).toBe(0);
    expect(counts.readdirSync ?? 0).toBe(0);
    expect(counts.readFileSync ?? 0).toBe(0);
    expect(counts.appendFileSync).toBe(1);
  });

  test("first event in a fresh HOME creates the log dir 0700 and file 0600", () => {
    recordEvent({ operation: "fresh", route: "other", success: true, elapsed_ms: 1 });
    expect(statSync(logDir()).mode & 0o777).toBe(0o700);
    expect(statSync(logFile()).mode & 0o777).toBe(0o600);
  });

  test("first event tightens loose permissions on an existing dir and file", () => {
    mkdirSync(logDir(), { recursive: true });
    chmodSync(logDir(), 0o755);
    writeFileSync(logFile(), "");
    chmodSync(logFile(), 0o644);

    recordEvent({ operation: "loose", route: "other", success: true, elapsed_ms: 1 });

    expect(statSync(logDir()).mode & 0o777).toBe(0o700);
    expect(statSync(logFile()).mode & 0o777).toBe(0o600);
  });

  test("rotation still works after warm-up", () => {
    const origSize = MAX_FILE_SIZE;
    const origFiles = MAX_ROTATED_FILES;
    try {
      configureTelemetry({ maxFileSize: 400 });
      for (let i = 0; i < 15; i++) {
        recordEvent({ operation: `rotate-${i}`, route: "other", success: true, elapsed_ms: 1 });
      }
      const rotated = readdirSync(logDir()).filter((f) => /^telemetry-\d{4}-\d{2}-\d{2}/.test(f));
      expect(rotated.length).toBeGreaterThan(0);
      // Current log no longer holds every event recorded in this process.
      expect(readEvents(100).length).toBeLessThan(15);
    } finally {
      configureTelemetry({ maxFileSize: origSize, maxRotatedFiles: origFiles });
    }
  });

  test("changing HOME between recordEvent calls keeps logs isolated", () => {
    const otherHome = mkdtempSync(join(tmpdir(), "hp-telemetry-other-"));
    try {
      process.env.HOME = sandboxHome;
      recordEvent({ operation: "home-one", route: "other", success: true, elapsed_ms: 1 });
      process.env.HOME = otherHome;
      recordEvent({ operation: "home-two", route: "other", success: true, elapsed_ms: 1 });

      const one = readFileSync(logFile(sandboxHome), "utf8").trim().split("\n");
      const two = readFileSync(logFile(otherHome), "utf8").trim().split("\n");
      expect(one.length).toBe(1);
      expect(two.length).toBe(1);
      expect(JSON.parse(one[0]).operation).toBe("home-one");
      expect(JSON.parse(two[0]).operation).toBe("home-two");

      process.env.HOME = sandboxHome;
      expect(readEvents(10).map((e) => e.operation)).toEqual(["home-one"]);
      process.env.HOME = otherHome;
      expect(readEvents(10).map((e) => e.operation)).toEqual(["home-two"]);
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });
});

describe("redaction prefilter (#247/B92)", () => {
  const ruleSamples: Array<[string, string]> = [
    ["aws-access-key-id", "AKIAIOSFODNN7EXAMPLE"],
    ["aws-secret-access-key", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
    ["openai-key", "sk-abcdefghijklmnopqrstuvwx"],
    ["anthropic-key", "sk-ant-api03-abcdefghijklmnopqrstuvwx"],
    ["github-token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["slack-token", "xoxb-123456789012-abcdefghij"],
    ["google-api-key", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv"],
    ["private-key-block", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nsecretbytes\n-----END RSA PRIVATE KEY-----"],
    ["authorization-header", "Authorization: Bearer abc123def456"],
    ["connection-string-password", "postgres://user:hunter2pass@db.example.com:5432/app"],
    ["secretish-assignment", 'const apiKey = "zzzzzzzzzzzz"'],
    ["cloud-credential-key", "AccountKey=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw=="],
  ];

  test("prefilter does not miss any of the 13 redaction rules", () => {
    expect(ruleSamples.length).toBe(13);
    for (const [name, sample] of ruleSamples) {
      const out = redactSecrets(`value = ${sample}`);
      expect(out, name).not.toBe(`value = ${sample}`);
      expect(out, name).toContain("[REDACTED]");
    }
  });

  test("redacts secrets in every event field and nested values", () => {
    const out = redactEvent({
      detail: "AKIAIOSFODNN7EXAMPLE",
      context: "sk-abcdefghijklmnopqrstuvwx",
      diff: "+ const token = ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      reason: "rotate AIzaSyA1234567890abcdefghijklmnopqrstuv",
      file: "/tmp/xoxb-123456789012-abcdefghij",
      nested: {
        array: [
          "-----BEGIN RSA PRIVATE KEY-----\nsecretbytes\n-----END RSA PRIVATE KEY-----",
          { deep: "postgres://user:hunter2pass@db.example.com:5432/app" },
        ],
      },
    });
    const serialized = JSON.stringify(out);
    for (const secret of [
      "AKIAIOSFODNN7EXAMPLE",
      "sk-abcdefghijklmnopqrstuvwx",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "xoxb-123456789012-abcdefghij",
      "secretbytes",
      "hunter2pass",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain("[REDACTED]");
  });

  test("redactSecrets short-circuits benign strings without running rule replacements", () => {
    const benign = "const x = 1;\n".repeat(10000);
    const original = (RegExp.prototype as any)[Symbol.replace];
    let replacements = 0;
    (RegExp.prototype as any)[Symbol.replace] = function (this: RegExp, ...args: unknown[]) {
      replacements++;
      return original.apply(this, args);
    };
    let out: string;
    try {
      out = redactSecrets(benign);
    } finally {
      (RegExp.prototype as any)[Symbol.replace] = original;
    }
    expect(out!).toBe(benign);
    expect(replacements).toBe(0);
  });
});
