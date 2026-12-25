import { describe, test, expect } from "bun:test";
import { redactSecrets, redactEvent, isSensitiveFile } from "../src/core/redact";

describe("redactSecrets", () => {
  const cases: Array<[string, string]> = [
    ["aws access key id", "AKIAIOSFODNN7EXAMPLE"],
    ["openai key", "sk-abcdefghijklmnopqrstuvwx"],
    ["anthropic key", "sk-ant-api03-abcdefghijklmnopqrstuvwx"],
    ["github pat", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["slack token", "xoxb-123456789012-abcdefghij"],
    ["google api key", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
  ];

  for (const [name, secret] of cases) {
    test(`redacts ${name}`, () => {
      const out = redactSecrets(`value = ${secret}`);
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
    });
  }

  test("redacts a private key block", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nsecretbytes\n-----END RSA PRIVATE KEY-----";
    const out = redactSecrets(pem);
    expect(out).not.toContain("secretbytes");
  });

  test("redacts a bearer authorization header", () => {
    const out = redactSecrets('Authorization: Bearer abc123def456');
    expect(out).not.toContain("abc123def456");
  });

  test("redacts the password in a connection string", () => {
    const out = redactSecrets("postgres://user:hunter2pass@db.example.com:5432/app");
    expect(out).not.toContain("hunter2pass");
    expect(out).toContain("db.example.com");
  });

  test("redacts secret-named assignments regardless of value shape", () => {
    for (const line of [
      'const apiKey = "zzzzzzzzzzzz"',
      "DB_PASSWORD=correcthorse",
      'client_secret: "abcdefghijkl"',
      "ACCESS_TOKEN = qwertyuiopas",
    ]) {
      expect(redactSecrets(line)).toContain("[REDACTED]");
    }
  });

  test("leaves ordinary source untouched", () => {
    const src = "function add(a: number, b: number) { return a + b; }";
    expect(redactSecrets(src)).toBe(src);
  });

  test("redacts bare cloud-credential *Key assignments", () => {
    for (const line of [
      // Azure Storage AccountKey: real keys are ~88-char base64.
      "AccountKey=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==",
      // Cosmos DB PrimaryKey: also ~88-char base64.
      '"primaryKey": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4/QA=="',
      "MasterKey: AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4/QA==",
      // Redis-style AUTH key: ~40 chars.
      "AuthKey = M7QF37edo9r238hXn+g83iEnfiPKmU2YhAoZEUuU",
      "PrivateKey=M7QF37edo9r238hXn+g83iEnfiPKmU2YhAoZEUuU",
    ]) {
      expect(redactSecrets(line)).toContain("[REDACTED]");
    }
  });

  test("redacts bare Azure-style *Key names beyond the original account/primary/master/auth/private set", () => {
    // #179/B74: subscriptionKey (Cognitive Services), storageKey (Azure Storage),
    // encryptionKey, clientKey (OAuth/encryption) all follow the identical shape
    // as the already-covered names but weren't in the word list.
    for (const line of [
      "subscriptionKey: a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
      "storageKey=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==",
      '"encryptionKey": "M7QF37edo9r238hXn+g83iEnfiPKmU2YhAoZEUuU"',
      "clientKey = M7QF37edo9r238hXn+g83iEnfiPKmU2YhAoZEUuU",
    ]) {
      expect(redactSecrets(line)).toContain("[REDACTED]");
    }
  });

  test("does not redact ordinary identifiers that merely contain 'key'", () => {
    for (const line of [
      "const primaryKeyColumn = 'user_id'",
      "function keyboardHandler(event) { return event.key; }",
      "const keyCode = 13",
      'obj["someKey"] = getValue()',
    ]) {
      expect(redactSecrets(line)).not.toContain("[REDACTED]");
    }
  });

  test("does not redact short, non-secret *Key business identifiers", () => {
    // Motivating false positive: a DB/ORM row identifier named like a credential
    // field but far too short to be a real Azure/Cosmos/Redis key.
    for (const line of [
      '{"primaryKey": "ord_8827441"}',
      "MasterKey: row-42",
      "AccountKey=acct_001",
      "clientKey=abc123",
    ]) {
      expect(redactSecrets(line)).not.toContain("[REDACTED]");
    }
  });
});

describe("bare npm/Stripe tokens (#173/B72)", () => {
  // Synthetic fixtures built from a low-entropy charset so CI secret scanners
  // do not treat them as real credentials; the token shapes are what matter.
  const npmToken = `npm_${Array.from({ length: 36 }, (_, i) => "0123456789abcdef"[i % 16]).join("")}`;
  const stripeLive = "sk_live_abcdefghijklmnopqrstuv";
  const stripePublishable = "pk_live_abcdefghijklmnopqrstuv";

  test("redacts a bare npm automation token with no adjacent secret-named variable", () => {
    const line = `curl -u ${npmToken} https://registry.npmjs.org/-/npm/left-pad`;
    const out = redactSecrets(line);
    expect(out).not.toContain(npmToken);
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("registry.npmjs.org");
  });

  test("redacts bare Stripe live secret and publishable keys", () => {
    const out = redactSecrets(`using stripe key ${stripeLive} and ${stripePublishable}`);
    expect(out).not.toContain(stripeLive);
    expect(out).not.toContain(stripePublishable);
    expect(out).toContain("[REDACTED]");
  });

  test("does not redact npm config vars, npm scripts, or Stripe test keys", () => {
    for (const line of [
      "npm_config_userconfig=/home/runner/.npmrc",
      "npm_package_version=1.2.3",
      "npm run build",
      "const stripeMode = 'test'",
      "sk_test_abcdefghijklmnopqrstuv",
      "pk_test_abcdefghijklmnopqrstuv",
    ]) {
      expect(redactSecrets(line)).toBe(line);
    }
  });
});

describe("isSensitiveFile", () => {
  const sensitive = [".env", ".env.local", "server.pem", "tls.key", "id_rsa", "id_ed25519.pub",
    "credentials", ".npmrc", ".netrc", "cert.p12", "secrets.yaml"];
  const ordinary = ["index.ts", "keyboard.ts", "environment.md", "README.md", "credentials.test.ts"];

  for (const f of sensitive) {
    test(`${f} is sensitive`, () => expect(isSensitiveFile(`/repo/${f}`)).toBe(true));
  }
  for (const f of ordinary) {
    test(`${f} is not sensitive`, () => expect(isSensitiveFile(`/repo/${f}`)).toBe(false));
  }
});

describe("redactEvent", () => {
  test("walks nested strings and arrays without changing structure", () => {
    const out = redactEvent({
      operation: "replace-hash",
      success: true,
      retries: 1,
      diff: "+ const token = ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      failed_in: ["lint: AKIAIOSFODNN7EXAMPLE"],
      nested: { reason: "rotate sk-abcdefghijklmnopqrstuvwx" },
    });
    expect(out.success).toBe(true);
    expect(out.retries).toBe(1);
    expect(JSON.stringify(out)).not.toContain("ghp_");
    expect(JSON.stringify(out)).not.toContain("AKIA");
    expect(out.nested.reason).toContain("[REDACTED]");
  });
});
