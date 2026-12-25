# HashPilot — Deterministic Structured Editing for AI Coding Agents

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun_1.2%2B-black)](https://bun.sh)
[![Tree-sitter](https://img.shields.io/badge/ast-tree--sitter-green)](https://tree-sitter.github.io)
[![Tests](https://img.shields.io/badge/tests-passing-brightgreen)](tests/)
[![Live Site](https://img.shields.io/badge/site-gh--pages-blue)](https://bigknoxy.github.io/HashPilot/)

**AI agents edit code blind. HashPilot gives them cryptographic certainty.**

> **HashPilot is the *safe, verifiable, observable* file-editing primitive for coding agents.**
> While other tools match text or rewrite whole files, HashPilot anchors every edit to a
> cryptographic digest — **if the hash doesn't match, nothing changes.** With AST-native editing,
> provenance trails, and a verify pipeline, it gives agents deterministic control over how code
> changes land on disk. It occupies the one position no competitor does: hash-anchored +
> AST-aware + provenance-tracked. See [`docs/COMPETITIVE-ANALYSIS.md`](docs/COMPETITIVE-ANALYSIS.md).

Landing page: **[https://bigknoxy.github.io/HashPilot/](https://bigknoxy.github.io/HashPilot/)**
Architecture: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** · MCP setup: **[docs/INTEGRATION-MCP.md](docs/INTEGRATION-MCP.md)** · CLI reference: **[docs/CLI-QUICKREF.md](docs/CLI-QUICKREF.md)** · Roadmap & backlog: **[ROADMAP.md](ROADMAP.md)**

Every edit is verified: hash and diff edits are anchored by SHA-256 or exact content checks, and AST edits are parse-gated before and after. If the hash doesn't match, nothing changes. No guessing, no silent corruption.

---

## What This Is

HashPilot is a CLI (`hashpilot`) and editing protocol that replaces fuzzy text editing with precision operations:

- **Hash-anchored replacement** — target content by its cryptographic fingerprint
- **AST-aware refactoring** — rename symbols, replace function bodies, manage imports (TypeScript, JS, Python, Go, Rust)
- **Stale-anchor detection** — catch race conditions before they corrupt files
- **Plan-and-execute intents** — describe a multi-file change, HashPilot discovers call sites and executes every step
- **Provenance tracking** — every edit records who, what, when, and why (like `git blame` for agents)

It's a global, tool-agnostic core. Claude Code, OpenCode, Pi, Codex CLI, Cursor — any agent that edits files.

---

## Why This Exists

### The Pain (If You're an Agent Editing Code)

You're editing files fundamentally differently than a human. You don't have an IDE. You can't visually locate the right line. You don't keep a working memory of the file structure. Yet most tools expect you to edit the same way a human would:

| Problem | What Happens | Cost |
|---------|-------------|------|
| **Line counting** | `"Replace line 42"` breaks when one import shifts every line | +3 retries, corrupted file |
| **Fuzzy find-replace** | Guess the right text to match — or match the wrong occurrence | Silent corruption, wasted tokens |
| **Race conditions** | Two edits to the same file interleave | Invalid syntax, agent confusion |
| **No verification** | Edit, move on. No check that it compiles | Bug ships to production |

### The Remedy

| HashPilot Feature | What It Does | For Whom |
|------------------|-------------|----------|
| SHA-256 anchors | Target content by its fingerprint — not a line number | **Agents** — never edit the wrong content |
| 3-tier routing | AST → Hash → Diff. Auto-selects the best strategy per file+op | **Agents** — one command, right tool |
| Stale-anchor safety | Detects out-of-date anchors; relocates only when the match is unambiguous, otherwise refuses | **Agents** — survive race conditions without silent overwrites |
| Intents (M5) | `"Add a parameter to processData"` → discovers call sites, plans, executes | **Agents** — multi-file refactors in one shot |
| Verification bundling | Run formatter + linter + typechecker + tests in one command | **Developers** — know it works |
| Provenance | `provenance query src/utils.ts` shows edit history per line | **Teams** — audit trail for AI changes |
| Telemetry | Structured JSONL with health reports and trend analysis | **Operators** — monitor agent edit reliability |

---

## Who It's For

### 👤 You, the Developer

You use AI coding agents to ship faster. When your agent uses HashPilot:

- **Edits work on the first try.** No more "oops, that was the wrong line."
- **Every change is auditable.** Provenance tells you who changed what and why.
- **You can trust AI refactors.** Multi-file renames execute correctly across your whole codebase.
- **It's invisible.** The agent uses HashPilot automatically — you just see better results.

### 🤖 You, the AI Agent

You edit source files every time a user asks for a change. With HashPilot:

- **You know the hash is correct.** `replace-hash` targets content by its SHA-256 fingerprint. No ambiguity.
- **You don't need to re-read the file.** The hash from `read-many` is valid until the file changes. That's one less API round-trip.
- **AST edits are syntax-safe.** `rename-symbol`, `replace-body`, `add-import` — tree-sitter guarantees the edit is structurally valid. `rename-symbol` is **file-scoped and binding-aware**: it renames a symbol and its references within the target file, but refuses with `AMBIGUOUS_SYMBOL` when the same name binds more than one symbol in that file — a shadowed local, a foreign `import`, or a duplicate top-level declaration — so a file-wide rename never clobbers an unintended binding. Disambiguate by scoping the rename or renaming each declaration separately.
- **Intents handle the blast radius.** One `intent` command handles definition + all call sites + verification.
- **Telemetry tells you when something's wrong.** Stale-anchor rates, per-language failure rates, verify pass rates — all queryable.

### 🏢 You, the Engineering Team

You need reproducible, auditable AI workflows:

- **Provenance = compliance.** Every edit logged with actor, task ID, and reason.
- **Config = consistency.** Team-wide route policies in `.hashpilot.json`.
- **Batch = scale.** Same edit applied across 100+ files, parallel or serial.
- **Verify = confidence.** Auto-detect project tools, run checks, revert on failure.

---

## Quick Start

### One-Line Install (auto-installs Bun if missing)

```bash
curl -fsSL https://raw.githubusercontent.com/bigknoxy/HashPilot/main/scripts/install.sh | bash
```

**What it does:** Downloads HashPilot, auto-installs Bun 1.2+ if not present, installs all dependencies, configures adapters for **Claude Code**, **OpenCode**, and **Pi** automatically.

<details>
<summary><strong>📋 Copy-paste for your agent's install method</strong></summary>

**For any agent that runs shell commands:**
```bash
curl -fsSL https://raw.githubusercontent.com/bigknoxy/HashPilot/main/scripts/install.sh | bash
```

**For agents with a "run command" or "execute" tool:**
```json
{
  "command": "curl -fsSL https://raw.githubusercontent.com/bigknoxy/HashPilot/main/scripts/install.sh | bash",
  "description": "Install HashPilot structured editing CLI"
}
```

**Claude Code:** The installer adds HashPilot commands to `~/.claude/CLAUDE.md` automatically.

**OpenCode:** The installer adds the skill at `~/.config/opencode/skills/hashpilot/` and subagent at `~/.config/opencode/agent/hashpilot.md`.

**Pi:** The installer adds the extension at `~/.pi/agent/extensions/hashpilot.ts` with `/hp` slash command.

</details>

### Install from npm

```bash
npm i -g @bigknoxy/hashpilot     # or: npx @bigknoxy/hashpilot doctor
```

The package name is scoped because the bare `hashpilot` on npm belongs to an
unrelated project. The **binary is still `hashpilot`** — only the package name is
scoped. Bun ≥ 1.2 must be on PATH; the npm package does not install it (see the
runtime support matrix below).

**What you get, and what you don't.** The npm install is the whole CLI, including
the MCP server — every command works, `doctor` reports `installMode: "package"`,
and the `~/.agentic-tools` layout checks are skipped rather than failed. It does
not inject the legacy installer integrations (the CLAUDE.md section, OpenCode
subagent, or Pi extension), but you can install the concise agent skill from the
npm CLI itself with `hashpilot skill install --global --agent all` (or project
scope without `--global`).

| | `curl … install.sh` | `npm i -g @bigknoxy/hashpilot` |
|---|---|---|
| CLI + MCP server | ✅ | ✅ |
| Auto-installs Bun | ✅ | ❌ (must already be on PATH) |
| Claude Code / OpenCode / Pi legacy integrations | ✅ | ❌ (use `hashpilot skill install` for skills, or configure MCP) |
| Concise `SKILL.md` install | ✅ (and `hashpilot skill install`) | ✅ `hashpilot skill install` |
| Version pinning / `npx` | ❌ | ✅ |

For MCP clients, point at the binary and skip the adapters entirely — see
[docs/INTEGRATION-MCP.md](docs/INTEGRATION-MCP.md).

### Install from a checkout (development)

```bash
bun install
bun run install-cli   # symlinks the launcher AND adds ~/.agentic-tools/bin to your shell rc
exec $SHELL -l        # or: export PATH="$HOME/.agentic-tools/bin:$PATH"
hashpilot doctor
```

`install-cli` writes a marked block (`# >>> hashpilot path >>>`) into the rc file
for your current `$SHELL`; `hashpilot uninstall` removes it. `doctor`'s
`bin-on-path` check reports when the directory is missing from `PATH`, so a
launcher that exists but cannot be resolved is a visible failure rather than a
silent one.

### Upgrade

```bash
hashpilot upgrade          # upgrade to the latest npm release (falls back to GitHub if npm is unreachable)
hashpilot upgrade --dry-run  # preview what would happen
hashpilot upgrade --channel some-branch  # bleeding-edge: install that exact git branch instead, skipping npm
```

### Uninstall

```bash
hashpilot uninstall              # remove everything (prompts for confirmation)
hashpilot uninstall --keep-config  # remove binaries, keep config + telemetry
hashpilot uninstall --dry-run    # preview what would be removed
hashpilot uninstall --force      # skip confirmation prompt
```

### Runtime support matrix

HashPilot is Bun-only today. The core uses Bun APIs and ships as TypeScript source, so
there is no Node-compatible build yet.

| Runtime | Supported | Notes |
|---------|-----------|-------|
| Bun ≥ 1.2 | ✅ | The only supported runtime. Enforced by `engines.bun`. |
| Bun < 1.2 | ❌ | `npm`/`bun` warn at install time via `engines`. |
| Node.js (any version) | ❌ | `hashpilot` exits **127** with an install message pointing at https://bun.sh. |

Installing from npm on a platform with no prebuilt `tree-sitter` binding (notably
**linux-arm64**) requires a C++20-capable toolchain to build it from source, and
fails at install time without one. linux-x64, darwin-x64, darwin-arm64, and
win32-x64 ship prebuilds and need no toolchain.

The `hashpilot` binary is a small CommonJS shim (`src/cli-node.cjs`) that any Node can
parse. It hands off to Bun and forwards Bun's exit status unchanged, so a Node-only machine
gets one actionable line instead of a syntax-error stack trace.

```bash
# Verify it works — human-readable by default in a TTY, JSON when piped or in CI
hashpilot doctor           # TTY: human-readable summary
hashpilot doctor --format json
# --json still works but is deprecated (emits a warning on stderr)
hashpilot doctor --json

# See your merged config
hashpilot config
```

### Your First Edit

```bash
# 1. Read a file — get its content hash
hashpilot read-many src/main.ts

# 2. Edit by hash — target the exact content
HASH="abc123..."  # from read-many output
hashpilot replace-hash src/main.ts "$HASH" "  port: 8080" --range 5:5

# 3. Verify nothing broke
hashpilot verify-changes src/main.ts --auto-detect
```

Editing the same region twice needs no second read: a successful `replace-hash`
returns `newHash` — the hash of the content it just wrote — plus `newRange`,
where that content now lives. Feed the pair back as the next call's `oldHash`
and `--range`. (`fileHash` is the whole file after the edit; it is reported for
information and is not an anchor.)

A dry run previews rather than dumps. `--dry-run` (MCP `dryRun: true`) returns a
unified `diff` of the changed hunks plus `sourceOmitted: true` — not the whole
post-edit file, which used to make previewing an edit cost more context than
making it. Pass `--include-source` (`includeSource: true`) when you really want
the full text back.

Telemetry stays a log, not an object store. Every record is capped at `telemetry.maxRecordBytes` (4 KB by default); a captured diff larger than that is written to a content-addressed store under `~/.agentic-tools/logs/payloads/` and referenced from the record by hash, which took one real edit's record from 27,526 bytes to 185. Reads rehydrate the diff, so `provenance query` and `telemetry health` see exactly what they saw before.

Every check is opt-in, so `--auto-detect` (or an explicit `--formatter` /
`--linter` / `--typecheck` / `--test-runner`) is what makes the command verify
anything. A run with no check reports `overall: "skipped"` and exits 4 rather
than the vacuous `"pass"` it used to return over an empty check set.

---

## How It Works

### The 3-Tier Routing Model

```
  ┌─────────────┐
  │  Your Edit   │
  └──────┬──────┘
         │
         ▼
  ┌──────────────────────┐
  │  1. AST Route        │  ◄── tree-sitter syntax-aware edits
  │  (TS/TSX/JS/Python/  │      rename-symbol, replace-body,
  │   Go/Rust)           │      add-import, remove-import,
  │                      │      insert-before/after
  └──────────┬───────────┘
             │ unsupported
             ▼
  ┌──────────────────────┐
  │  2. Hash Route       │  ◄── SHA-256 anchored replacement
  │  (any file)          │      replace-hash with stale-anchor
  │                      │      detection + unique relocation or refusal
  └──────────┬───────────┘
             │ no hash provided
             ▼
  ┌──────────────────────┐
  │  3. Diff Route       │  ◄── LCS-based search-and-replace
  │  (fallback)          │      with duplicate detection and
  │                      │      fuzzy matching
  └──────────────────────┘
```

The router auto-selects. A single `route-edit` command tries AST first, falls back to Hash, then Diff. Every route records telemetry and provenance.

### The Canonical Flow

```
  ┌─────────┐    ┌──────────┐    ┌──────────┐    ┌──────────┐
  │  read-  │    │ replace- │    │ verify-  │    │  done.   │
  │  many   │───▶│  hash    │───▶│ changes  │───▶│          │
  │         │    │          │    │          │    │          │
  │ hash:   │    │ content  │    │ lint     │    │ audited, │
  │ abc123  │    │ matched  │    │ typecheck│    │ verified │
  └─────────┘    │ by hash  │    │ tests    │    └──────────┘
                 └──────────┘    │ revert?  │
                                 └──────────┘
```

**Read → Edit → Verify.** Every step outputs structured JSON for agent consumption.

---

## Measured Behavior

HashPilot ships a benchmark harness so its safety claims are checkable rather
than asserted. `bun run bench` replays every case in [`bench/`](bench/) through
the real routing entry point and classifies the result.

**Baseline — harness v1, HashPilot v4.10.0, 42 cases:**

| Metric | Value |
|--------|-------|
| Correct | 32 |
| Correct refusals (ambiguous / stale / unparseable input, refused untouched) | 10 |
| False refusals | 0 |
| **Silent corruption** — reported success, wrong bytes on disk | **0 (0.0%)** |
| Correctness rate (excludes correct refusals) | 100% |

All 42 cases are green across AST (24/24), hash (9/9), and diff (9/9). The suite
still includes regression guards for the earlier grouped-import defects
([#102](https://github.com/bigknoxy/HashPilot/issues/102),
[#103](https://github.com/bigknoxy/HashPilot/issues/103)), stale-anchor refusal,
anchor relocation, ambiguous-content refusal, and unified-diff reserved tokens
(`---`, `+++`, `@@`) appearing as ordinary file content.

**Silent corruption is the number that matters.** An apply-success rate counts an
edit that "succeeded" while quietly deleting three imports as a win; this harness
counts it as corruption. A refusal costs a retry — a confident wrong answer gets
committed.

Methodology, case format, and the honest scope limits are in
[`bench/README.md`](bench/README.md). Results are committed as JSON
([`bench/results/latest.json`](bench/results/latest.json)) so trends are
diffable, and CI fails on any case that regresses from green.

---

## Commands

### Read & Search

| Command | What It Does |
|---------|-------------|
| `read-many <files...>` | Batch read files with SHA-256 content hashes |
| `read-hash <file> <line>` | Read a specific line with context hash |
| `grep-many <pattern> <paths...>` | Regex search across files. Both forms work: `hashpilot grep-many "safeWrite" src/` or `hashpilot grep-many --pattern "safeWrite" --path src/` (`--path` repeatable); supplying both is a usage error. Any parse error — unknown flag, missing argument, unknown subcommand — returns the JSON usage envelope with `INVALID_ARGUMENT` and exit 1 rather than a bare Commander line on stderr |
| `symbol-lookup-many <paths...> --names n1,n2` | Find symbol definitions by name |

### Upgrade

| Command | What It Does |
|---------|-------------|
| `upgrade [--dry-run] [--channel <branch>] [--target <dir>] [--keep-telemetry] [--force]` | Upgrade HashPilot to the latest version — npm by default, falling back to GitHub; `--channel <branch>` installs that exact git branch instead |

### Edit — Hash Route

| Command | What It Does |
|---------|-------------|
| `replace-hash <file> <hash> <content>` | Replace content identified by SHA-256 hash. `--range N:M` is 1-indexed inclusive; a stale range anchor relocates only when exactly one matching window exists, otherwise it refuses. Direct edits take the advisory lock and CAS path; `--no-recover` disables relocation. |

### Undo

| Command | What It Does |
|---------|-------------|
| `changesets [--limit N]` | List undoable changeSets, newest first |
| `undo <changeSetId>` | Restore every file in a changeSet to its pre-edit contents |
| `undo --last` | Undo the most recent changeSet |

Every write goes to a sibling temp file, is `fsync`ed, and is renamed over the
target, so an interrupted write can never leave a truncated source file — a reader
sees either the whole old file or the whole new one, and the target's permissions
are preserved. Before the write, the file's original bytes are stored in a
content-addressed snapshot store under `~/.agentic-tools/snapshots/`, keyed by the
changeSet the invocation belongs to. `undo` refuses any file that changed after the
edit was applied unless `--force` is passed, and `--dry-run` reports without writing.
Retention defaults to 200 changeSets / 7 days, configurable under `snapshots` in
`.hashpilot.json`.

### Edit — AST Route

| Command | What It Does |
|---------|-------------|
| `ast capabilities` | Show supported languages, operations, and limitations |
| `ast find-symbols <file>` | List all symbols (functions, classes, variables), with 1-indexed `startLine`/`endLine`/`startColumn`/`endColumn` (matching the hash tier's `range`) alongside the raw 0-indexed tree-sitter `startRow`/`endRow`/`startCol`/`endCol`. Returns `{ symbols, truncated }`; the walk is bounded at depth 200, and `truncated: true` (plus a `SEARCH_TRUNCATED` warning) means symbols nested deeper were not visited |
| `ast rename-symbol <file> <old> <new>` | Rename a symbol and all its references within **one file**, binding-aware — refuses with `AMBIGUOUS_SYMBOL` (exit `2`) when the name binds more than one symbol (a shadowed local, a foreign import, or a duplicate declaration) |
| `ast replace-body <file> <symbol> <body>` | Replace a function/method body. The body is **statements only** — no surrounding braces, no leading indentation; the command owns both and re-indents each line to the symbol. Passing either back is silent: the file still parses (#108) |
| `ast add-import <file> <spec>` | Add an import with grouped-import merging. Full import clauses quote the module path (`'{ Foo } from "./bar"'`); a bare module name in TS/JS is a side-effect import (`import "fs";`). CommonJS `.cjs` files get `require` syntax automatically |
| `ast remove-import <file> <spec>` | Remove a binding or an entire import statement. Matching is token-based (bare name, module path, or full clause); surviving bindings are rewritten |
| `ast insert-before <file> <symbol> <content>` | Insert content before a named symbol. Only declarations anchor an insertion — a name that is only a parameter or import specifier is refused, and an ambiguous name lists every candidate. Content is indented to match the anchor |
| `ast insert-after <file> <symbol> <content>` | Insert content after a named symbol (same anchor rules and indentation as `insert-before`) |

AST edits are guarded at both ends. A file that does not already parse is refused
(`PARSE_ERROR`, exit 2, with the line and column of the break) rather than edited
against a tree tree-sitter had to error-recover; and every edit is reparsed before
anything reaches disk, so an edit that would corrupt a file that parsed cleanly is
discarded instead of written. The same post-edit check applies to hash and diff
edits whenever a parser exists for the language. `--allow-parse-errors` waives the
pre-check for deliberately editing a broken file; the post-check always stands.

There is no file-size ceiling. Through v3.0.0 every AST operation failed on any
source over 32KB — the binding's string-marshalling limit — which silently
demoted large files to the diff route.

### Edit — Diff Route (Fallback)

| Command | What It Does |
|---------|-------------|
| `diff generate <file> <old> <new>` | Generate a unified diff |
| `diff apply <file> --patch <patch>` | Apply a patch with fuzzy matching (`--fuzzy 0` = strict: exact offset and content). Takes the advisory lock and CAS guard; an ambiguous window is refused with every candidate line named, and each applied hunk reports `expectedAt` / `appliedAt` / `offset` so a hunk that slid is visible |

### Multi-File & Intents

| Command | What It Does |
|---------|-------------|
| `route-edit <file> <operation>` | Auto-routed edit through AST → Hash → Diff |
| `batch <operation> <files...>` | Same edit on many files in parallel or serial |
| `intent <json>` | Declarative multi-file edit — plan, discover references, execute |
| `route <file> <operation>` | Preview which route would be chosen |

`intent` never invents source text. If part of the intent cannot be computed —
`add-parameter` with no `param.default` leaves nothing to pass at the call
sites — it lists the gap under `plan.unresolved` (`file`, `operation`, `reason`,
`resolution`) and refuses the whole plan with `UNSUPPORTED_OPERATION` rather
than applying it halfway. Give the parameter a default, or pass `--yes` to
apply only the steps it could compute.

### Verification

| Command | What It Does |
|---------|-------------|
| `verify-changes <files...>` | Run formatter + linter + typechecker + tests with auto-detection and revert-on-failure |

### Telemetry & Provenance

| Command | What It Does |
|---------|-------------|
| `telemetry summary` | Operation counts and timing |
| `telemetry health [-w <days>] [--trend]` | Health report with per-language stats and threshold warnings |
| `telemetry sessions` | List session summaries |
| `provenance query <file> [line]` | Edit history for a file (like `git blame` for agent edits) |
| `provenance changeset <id>` | All edits in a changeSet |

> Edit commands accept `--actor`, `--task-id`, and `--reason` for provenance tracking (read/search/telemetry queries are not edits). Every command outputs the apiVersion 1 JSON envelope (except raw modes such as `diff generate --raw` and JSON-RPC stdio for `mcp`).

---

## Output Control

Global flags, valid on every command:

| Flag | Effect |
|------|--------|
| `--format json\|text` | JSON if piped or in CI, text on a TTY (default) |
| `-q, --quiet` | Drop the text-mode success line. **Never** suppresses the JSON envelope |
| `-v, --verbose` | Routing and timing diagnostics, written to **stderr** |
| `--no-color` | Disable ANSI color (`NO_COLOR` and `TERM=dumb` are honored too) |

Color is veto-only — there is no flag that forces it on. It appears only with
`--format text` on a TTY, so **JSON output is never colorized** and a piped
stdout stays byte-clean. `--quiet` wins over `--verbose` when both are passed.

Because verbose output goes to stderr, `hashpilot --verbose ... | jq` still works:

```bash
hashpilot --verbose route-edit src/app.ts rename-symbol \
  --old-name greet --new-name hello --dry-run | jq .data
# stderr: [verbose] route: ast for rename-symbol on src/app.ts (Language 'typescript' supports AST operations)
# stderr: [verbose] result: ok via ast in 3ms
```

---

## Output Envelope

Every command writes the same JSON shape to stdout, so an adapter has one parse path:

```json
{
  "apiVersion": "1",
  "ok": true,
  "command": "read-many",
  "data": [{ "path": "src/api.ts", "hash": "a1b2c3d4e5f6", "content": "...", "lines": 42 }],
  "error": null,
  "warnings": []
}
```

- `data` — the per-command payload (what used to sit at the top level).
- `error` — `null` when `ok`, else `{ code, message, recovery? }`. Branch on `code`, never on `message`.
- `warnings` — non-fatal notices: `ROUTE_FALLBACK`, `ANCHOR_RELOCATED`,
  `SEARCH_TRUNCATED`, `TELEMETRY_LOG_CORRUPT`, `SNAPSHOT_INDEX_CORRUPT`,
  `VERIFY_NO_CHECKS`, `CONFIG_NOT_FOUND`, and `CONFIG_PARSE_ERROR`. Each carries
  `{ code, message, ... }`; see `docs/ADAPTER-CONTRACT.md`.
- `ok` is derived from the exit code below, so the two never disagree.

Schema: [`schema/hashpilot-envelope.schema.json`](schema/hashpilot-envelope.schema.json).
Raw modes for piping: `diff generate --raw`, `telemetry export --ndjson`.

**Breaking in v3.0.0** (from v2.x, which returned a different shape per command) — see
[`docs/ADAPTER-CONTRACT.md`](docs/ADAPTER-CONTRACT.md) for migration.

---

## Exit Codes

Every command exits with a stable code so agents and CI can branch on the result
without parsing text.

| Code | Meaning | What to do |
|------|---------|-----------|
| `0` | Success | Continue |
| `1` | Usage error — bad arguments, denied path, unsupported operation | Fix the invocation |
| `2` | Edit failed | Try another route or report |
| `3` | Stale anchor / precondition failed (including `LOCK_TIMEOUT`) | **Retryable:** re-read and retry with the fresh hash, or wait for the held lock and retry |
| `4` | Verification failed, timed out, or ran no checks (`VERIFY_FAILED`/`VERIFY_TIMEOUT`/`VERIFY_NO_CHECKS`) | Inspect the verify output; a timeout is not a failure and never reverts |
| `5` | I/O error | Check the path and permissions |
| `70` | Internal error | File a bug |

Batch commands return the worst code across all items.

### `doctor` reuses codes 1 and 2 with its own meaning

`doctor` is a health report, not an edit, so it maps its result onto the same
numbers: `0` healthy, `1` warnings only (degraded, still usable), `2` one or
more checks failed. The overlap with `1` (usage) and `2` (edit failed) is
deliberate — "non-zero means do not proceed" is the property scripts actually
branch on, and `scripts/install.sh` fails the install on `2`.

Doctor's checks are scoped to how HashPilot is running (`installMode` in the
report): `installed`, `source` (a working checkout), or `package` (npm). The
`~/.agentic-tools` layout checks report `skip` outside an installed copy, and a
missing agent-host integration (OpenCode, Pi, Claude) is a `skip` too — nobody
has every host on one machine. **Only a `fail` makes an install unhealthy.**
Every `fail` carries a `remediation` string: the exact command that fixes it.

```console
$ hashpilot --format text doctor
HashPilot 4.10.0 — ✓ healthy (source install)
  pass 4  fail 0  warn 0  skip 13
  ✓ ast-parsers: All 6 tree-sitter parsers load
  ...
```

The `ast-parsers` check catches a class of silent failure: `getParser()` returns
`null` on tree-sitter load errors and the router logs a `ROUTE_FALLBACK` warning
before downgrading AST edits. `doctor` probes every language and reports the real
error, with `bun install` as the remediation.

---

## Where HashPilot Will Write

By default HashPilot only writes inside the project root (the nearest ancestor
containing `.git`). Anything else fails with `PATH_DENIED` and exit code `1`.

```bash
hashpilot --allowed-root /srv/generated ast rename-symbol ...   # widen for one run
hashpilot --allow-outside-root ...                              # disable containment
```

```json
{ "allowedRoots": ["/srv/generated"] }
```

Some locations are **never** writable, and neither `allowedRoots` nor
`--allow-outside-root` re-enables them: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.claude`,
`~/.config/hashpilot`, `~/.agentic-tools`, `/etc`, shell/tool config files
(`~/.zshrc`, `~/.bashrc`, `~/.profile`, `~/.netrc`, `~/.npmrc`, `~/.gitconfig`), and
HashPilot's own telemetry log. Symlinks are resolved before the check, so a link
inside the project that points outside it is still refused. The one explicit
exception is `hashpilot skill install`, which writes only its enumerated `SKILL.md`
paths (including `~/.claude`) and accepts no caller-supplied target path.

---

## Telemetry and Privacy

HashPilot writes a local JSONL event log to `~/.agentic-tools/logs/`. Nothing is
ever sent off the machine.

**Turning it off** — highest priority first:

```bash
hashpilot --no-telemetry ast rename-symbol ...   # one invocation
export HASHPILOT_TELEMETRY=0                           # whole shell (also: false, off, no)
```

```json
{ "telemetry": { "enabled": false } }
```

**What is in the log.** Operation name, route, file path, language, success,
elapsed time, and any `--actor` / `--task-id` / `--reason` you pass. Source code
is *not* recorded by default: the log holds content hashes, not content.

**Diff capture is opt-in.** Setting `provenance.captureDiffs` records a unified
diff of each edit, which puts real source lines on disk in plaintext:

```json
{ "provenance": { "captureDiffs": true } }
```

Even then, files that are secret by definition are never diffed — `.env*`,
`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`/`id_ed25519`, `credentials`,
`.npmrc`, `.netrc`, `secrets.{yaml,json,toml}`. Their hashes still record *that*
the file changed.

**Redaction.** Everything written to the log is scrubbed for credential shapes
first — AWS keys, OpenAI/Anthropic/GitHub/Slack/Google tokens, JWTs, private-key
blocks, `Authorization` headers, passwords in connection strings, and any
`secret`/`token`/`password`/`api_key`-named assignment. Matches are replaced with
`[REDACTED]`. The log directory is created `0700` and the log file `0600`;
pre-existing logs from older versions are tightened on the next write.

**Retention is enforced automatically.** The log rotates at
`telemetry.maxFileSize` (10 MB) keeping `telemetry.maxRotatedFiles` (10), and
rotated logs past `telemetry.retentionDays` (30) are deleted without anyone
running `hashpilot telemetry prune` — the sweep is gated by a marker file to at
most once a day, so the cost on every other invocation is a single `stat`.
Orphaned diff payloads are collected in the same pass. `telemetry health`
reports `diskBytes` and `hashpilot doctor` reports the store size, both warning
past 100 MB.

---

## Integrations

HashPilot installs adapters for the three major coding agent platforms:

| Platform | What Gets Installed |
|----------|-------------------|
| **Claude Code** | HashPilot section injected into `~/.claude/CLAUDE.md` teaching Claude to use `hashpilot` commands |
| **OpenCode** | Skill at `~/.config/opencode/skills/hashpilot/` + subagent at `~/.config/opencode/agent/hashpilot.md` |
| **Pi** | Native extension at `~/.pi/agent/extensions/hashpilot.ts` with 7 custom tools and `/hp` slash command |

### MCP (recommended)

HashPilot is also an MCP server, which is the recommended way to wire it into any
MCP-capable host — Claude Code, Claude Desktop, Cursor, Zed, and others:

```bash
claude mcp add hashpilot -- hashpilot mcp --stdio
```

Every tier shows up as a typed tool with the same locking, provenance, and
undo guarantees the CLI has, and multi-line content with quotes or backticks
rides inside JSON instead of fighting the shell. Copy-paste configs per host:
**[docs/INTEGRATION-MCP.md](docs/INTEGRATION-MCP.md)**. The CLI remains fully
supported and is the fallback for hosts without MCP, and for shell and CI use.

### Agent skill install

Install a concise, self-contained HashPilot skill (`SKILL.md`) for your agent:

```bash
hashpilot skill install                       # auto-detect agent dirs, else Claude
hashpilot skill install --agent claude        # or opencode, pi, all
hashpilot skill install --agent opencode,pi
hashpilot skill install --global --agent all  # user-level (~/.claude, ~/.config/opencode, ~/.pi/agent)
hashpilot skill install --dry-run             # preview without writing
hashpilot skill install --force               # overwrite a differing SKILL.md
```

`skill add` is an alias. The default scope is the current project; `--global`
writes under `$HOME`. An existing identical file is reported `unchanged`; a
differing file fails `SKILL_EXISTS` (exit 1) until you pass `--force`.

All adapters follow the [Adapter Contract](docs/ADAPTER-CONTRACT.md) — a machine-readable JSON protocol any agent can consume.

---

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                   hashpilot CLI                         │
│                  (Commander-based, Bun)                       │
├─────────┬──────────┬──────────┬──────────┬───────────────────┤
│   Read  │   AST    │   Hash   │   Diff   │  Verify + Batch   │
│  Search │  Ops     │   Ops    │   Ops    │  + Intent + Route │
├─────────┴──────────┴──────────┴──────────┴───────────────────┤
│                    Router (auto-select)                       │
│           chooseRoute(): AST → Hash → Diff                   │
│           routeEdit(): execute + telemetry + provenance       │
├──────────────────────────────────────────────────────────────┤
│              Cross-Cutting Layers                             │
│  • Telemetry (JSONL)   • Provenance (agent git blame)        │
│  • Config (env→CLI→project→global)  • Error/exit codes       │
└──────────────────────────────────────────────────────────────┘
```

**Key Modules:** `cli.ts` (entry), `router.ts` (dispatch), `ast-edit.ts` (tree-sitter), `hash-edit.ts` (SHA-256), `diff-engine.ts` (LCS + lock/CAS), `read.ts`, `grep.ts`, `search.ts`, `intent.ts` (M5), `plan-executor.ts` (locks + CAS), `verify.ts`, `provenance.ts`, `telemetry.ts`, `config.ts`, `batch-edit.ts`, `paths.ts` (write boundary), `snapshot.ts` (undo store), `locking.ts`, `skill-install.ts`, `operations.ts`, `mcp/server.ts`, `doctor.ts`.

For deep design rationale, module internals, data flow, and all architecture decisions, see the **[design doc](docs/ARCHITECTURE.md)**.

**AST Language Support:**

| Language | Extensions | All 7 Operations |
|----------|-----------|-----------------|
| TypeScript | `.ts` (not `.d.ts`) | ✓ |
| TSX | `.tsx` | ✓ |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | ✓ |
| Python | `.py` | ✓ |
| Go | `.go` | ✓ |
| Rust | `.rs` | ✓ |

---

## Configuration

Layered config. Highest priority wins:

1. `HASHPILOT_ROUTE_POLICY` env var
2. `--config <path>` CLI flag
3. `.hashpilot.json` in project root
4. `~/.config/hashpilot/config.json`
5. Built-in defaults

```json
{
  "routePolicy": {
    "languageOverrides": { "python": "hash", "go": null },
    "operationOverrides": { "add-import": "diff" },
    "conflictResolution": "operation"
  },
  "telemetry": { "enabled": true },
  "provenance": { "captureDiffs": false },
  "allowedRoots": []
}
```

In `languageOverrides` and `operationOverrides`, `null` **unsets** an entry inherited
from a lower-priority config — the example above forces Python to the hash tier while
opting out of whatever `go` rule the global config set.

See [Telemetry and Privacy](#telemetry-and-privacy) and
[Where HashPilot Will Write](#where-hashpilot-will-write) for what those last two do.

---

## Development

```bash
git clone https://github.com/bigknoxy/HashPilot.git
cd HashPilot
bun install
bun test              # full test suite (CI runs this and a tsc type-check)
bunx tsc --noEmit     # type-check src/
bun run build         # Build CLI to dist/
bun test tests/hash-edit.test.ts   # Single test file
bun test -t "test name pattern"    # Filter by test name
```

---

## Why Not Just Use sed / grep / awk?

| Tool | Problem | HashPilot |
|------|---------|-----------|
| `sed` | Line-number based, fragile | Hash-anchored, recovery on stale anchors |
| `grep + sed` | Wrong match on first occurrence | Cryptographic content identity |
| `awk` | Pattern-based, no AST awareness | Tree-sitter AST for syntax-safe edits |
| Manual edit | 3-5 retries per change | 1-2 operations, no re-reading |

HashPilot isn't competing with Unix tools — it's the infrastructure layer that lets AI agents use those tools correctly.

---

## License

MIT — see [LICENSE](LICENSE).

---

## Project Status

Active development. Core editing engine, AST operations, telemetry, and all three adapter integrations are production-ready. Intent-based editing (M5) and provenance tracking (M6) are available as preview features.

**Docs policy:** The landing page (README.md) and [design doc](docs/ARCHITECTURE.md) are living documents. `bun run lint:docs` (also exercised by `bun test`) keeps `docs/CLI-QUICKREF.md` and `ROADMAP.md` synced; the GitHub Pages workflow browser-verifies the deployed site after publishing.

**Agent quick reference:** [docs/CLI-QUICKREF.md](docs/CLI-QUICKREF.md) is the one page an agent should read before invoking the CLI — every command, flag, output shape, exit code, and the gotchas that otherwise cost a guess-and-retry loop. Its command reference is generated from the CLI's own `--help`, and `bun run lint:docs` (run in CI and by `bun test`) fails if the doc drifts from the binary or if `ROADMAP.md` grows a duplicate or out-of-order row.

Latest release — [Release notes](https://github.com/bigknoxy/HashPilot/releases)

<!-- agent-skills:doc-keeper:start -->
## Reference (auto-tracked by doc-keeper)

### Environment Variables
- `HASHPILOT_TELEMETRY`: set to `0`/`false`/`off`/`no` to disable telemetry logging. Overridden by `--no-telemetry`.
- `HASHPILOT_ROUTE_POLICY`: JSON route policy, highest-priority config layer.
- `ZG_BIN`: optional path to the `zg` binary for `hashpilot search`.
- `HASHPILOT_VERIFY_BASELINE_DIR`: optional override for the verification baseline cache directory.
<!-- agent-skills:doc-keeper:end -->
