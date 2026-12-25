# HashPilot — Architecture & Design

A living document capturing the architecture, design decisions, and data flow of the HashPilot structured editing system.

**Landing page:** https://bigknoxy.github.io/HashPilot/ — problem statement, audience, quick start.

**Roadmap & backlog:** [../ROADMAP.md](../ROADMAP.md) — sprint-ordered work queue derived from [../AUDIT-2026-08.md](../AUDIT-2026-08.md) (historical audit; current status is tracked in GitHub issues and ROADMAP rows).

---

## Why This Document Exists

HashPilot has two complementary docs that must always be kept in sync with the code:

| Document | Purpose | Audience |
|----------|---------|----------|
| **README.md** | Product landing page — what, why, quick start | Developers, agents, teams |
| **ARCHITECTURE.md** (this) | Design doc — how it works, why it's built this way | Engineers, contributors, reviewers |

**Verification rule:** Every PR that touches `src/` must update one or both docs. `bun run lint:docs` (also exercised by `bun test`) keeps `docs/CLI-QUICKREF.md` and `ROADMAP.md` in sync with the CLI.

---

## Design Philosophy

1. **Correctness over cleverness** — Boring, readable solutions that are easy to maintain. Every edit should be verifiable.
2. **Smallest change that works** — Minimize blast radius. Don't refactor adjacent code unless it reduces risk.
3. **Leverage existing patterns** — Follow project conventions before introducing new abstractions.
4. **Cryptographic certainty** — SHA-256 content identity eliminates fuzzy matching. If the hash matches, you're editing the right content.
5. **Deterministic recovery** — Stale range anchors relocate only when exactly one same-width window matches; otherwise edits refuse. Locks + CAS prevent concurrent overwrites; rollback never claims success over a partial restore.
6. **Auditability** — Every edit records who, what, when, and why. Provenance is a first-class concern.

---

## Module Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                        hashpilot CLI                        │
│                    (Commander-based, Bun runtime)                  │
├───────────┬───────────┬──────────┬──────────┬────────────────────┤
│   Read    │    AST    │   Hash   │   Diff   │  Verify + Batch    │
│   Search  │   Ops     │   Ops    │   Ops    │  + Intent + Route  │
├───────────┴───────────┴──────────┴──────────┴────────────────────┤
│                        Router (auto-select)                       │
│               chooseRoute(): AST → Hash → Diff                    │
│               routeEdit(): execute + telemetry + provenance        │
├──────────────────────────────────────────────────────────────────┤
│                     Cross-Cutting Layers                          │
│   • Telemetry (JSONL)     • Provenance (agent git blame)          │
│   • Config (env→CLI→project→global)  • Error/exit codes           │
│   • Doctor (health check)  • Batch (parallel/serial edits)        │
└──────────────────────────────────────────────────────────────────┘
```

**Telemetry timing:** Every CLI command measures `elapsed_ms` via `Date.now() - start`
recorded at command entry. This is enforced by a regression test that asserts no
command reports a hardcoded zero. Previously `replace-hash` hardcoded `elapsed_ms: 0`
(issue #51, defect #3), poisoning health-report averages since it is one of the
highest-frequency operations.

### Module Responsibilities

#### `src/cli-node.cjs` — Node-parseable Launcher
- The `bin` target for the published package. Deliberately plain CommonJS so any Node can parse it.
- Spawns `bun run src/cli.ts` with an **array** argv (never a shell string — edit payloads contain code, quotes, and newlines).
- Forwards Bun's exit status verbatim, preserving the 0/1/2/3/4/5/70 contract.
- Bun missing → one actionable install line on stderr and exit **127**, instead of a syntax-error stack trace ([#35](../../issues/35)).

#### `src/cli.ts` — CLI Entry Point (~200 lines)
- Wiring only: root options, the `preAction` hook, the top-level error handlers, and one `register(program)` call per command group. No command actions live here ([#48](../../issues/48)).
- The registration order in `cli.ts` is the order groups appear in `--help`; reshuffling it changes user-visible output.

#### `src/commands/*.ts` — Command Groups
- One module per group, each exporting `register(program: Command): void`: `read`, `hash`, `ast`, `edit`, `intent`, `diff`, `verify`, `telemetry`, `provenance`, `mcp`, `maintenance`, `route`, `search`, `skill`.
- Every command wraps its action in `recordEvent({...})` for telemetry.
- `shared.ts` holds the command flag blocks (`withProvenance`, `withEditFlags`, `withPreview`), `parseIntFlag`/`parsePolicyFlag`, and direct-edit lock/CAS helpers; `parseRange` lives in `src/core/cli-args.ts` so the MCP registry shares the exact same parser. Helpers **wrap** a Commander chain rather than being chained onto it, and append their options last so `--help` order is unchanged.
- Subcommands: `read-many`, `read-hash`, `replace-hash`, `grep-many`, `symbol-lookup-many`, `ast *`, `diff *`, `route-edit`, `batch`, `intent`, `verify-changes`, `telemetry *`, `provenance *`, `changesets`, `undo`, `mcp`, `search`, `skill install|add`, `doctor`, `config`, `upgrade`, `uninstall`, `route`

#### `src/core/resolve-content.ts` — CLI Content Arguments
- `resolveContent(val)`: `@path` reads the file, anything else is literal. An explicit empty string is a deletion, so only `undefined` short-circuits ([#40](../../issues/40)). Single definition, shared by `route-edit` and `batch`.

#### `src/core/skill-install.ts` — Agent Skill Installer (#255)
- `hashpilot skill install [--global|-g] [--agent <agent...>] [--force] [--dry-run]` (alias `skill add`) writes the canonical `templates/hashpilot-skill.md` into the enumerated skill paths for Claude (`.claude/skills/hashpilot/SKILL.md` / `~/.claude/skills/hashpilot/SKILL.md`), OpenCode (`.opencode/skills/hashpilot/SKILL.md` / `~/.config/opencode/skills/hashpilot/SKILL.md`), and Pi (`.pi/skills/hashpilot/SKILL.md` / `~/.pi/agent/skills/hashpilot/SKILL.md`).
- Omitted `--agent` auto-detects existing agent roots in the chosen scope and falls back to `claude`. Identical files report `unchanged`; differing files require `--force` (`SKILL_EXISTS`, exit 1, via `ErrorCode.SKILL_EXISTS`); `--dry-run` plans without writing.
- Writes bypass `safeWrite` by design because the global Claude target lives under hard-denied `~/.claude`; no caller-supplied target path is accepted.

#### `src/router.ts` — Route Selection & Dispatch
- `chooseRoute(file, operation)`: Determines AST vs Hash vs Diff based on:
  - File extension and language detection
  - Operation type (rename, replace, insert, etc.)
  - User-configured route policies that can override per language or per operation
  - Conflict resolution: `"language"`, `"operation"`, or `"strictest"`
- `routeEdit(file, operation, args)`: Unified execution entry point
  - Routes the edit, applies it, records telemetry event
  - Returns `{ route, success, error?, message? }`
- Route policy merge priority: env var → CLI flag → project config → global config → defaults

#### `src/ast-edit.ts` — Tree-Sitter AST Operations
- Tree-sitter parsing for TS, TSX, JS, Python, Go, Rust
- `insert-before`/`insert-after` anchor only on a per-language allowlist of statement- and declaration-level node types; a name that resolves to a parameter, import specifier, or type parameter is refused rather than spliced into an expression
- Insertion anchors that match more than once are refused with every candidate named; inserted content is re-indented to the anchor
- Symbol search walks the tree with an explicit work stack bounded by `MAX_AST_DEPTH` (200), not recursion: the old walk stopped at depth 10 and reported the symbol as absent. A search that hits the bound sets `truncated: true` and attaches a `SEARCH_TRUNCATED` warning, and an edit that fails after an incomplete walk returns `SEARCH_TRUNCATED` rather than `SYMBOL_NOT_FOUND`
- `.d.ts` files excluded from AST editing
- Operations:
  - `findSymbols(file)` — enumerate all functions, classes, methods, variables. Reports
    1-indexed `startLine`/`endLine`/`startColumn`/`endColumn` (matching the hash tier's
    `range` and `read-hash`) alongside the raw 0-indexed tree-sitter
    `startRow`/`endRow`/`startCol`/`endCol` kept for compatibility (#99).
  - `renameSymbol(file, oldName, newName)` — rename + all references via tree queries
  - `replaceBody(file, symbolName, newBody)` — replace function/method body
  - `addImport(file, specifier, source)` — add an import, merging into an existing
    statement for the same module rather than emitting a duplicate one. TS/TSX/JS
    merge named and default bindings into the existing clause (namespace imports
    have no merge form and still get their own statement); Python merges
    `from X import Y`; Go merges into an existing `import ( ... )` block. A binding
    already bound from that module — including under an alias — is refused with
    `changes: 0`. Type-only and value imports never merge into each other:
    `import type { .. }` erases its bindings at compile time, so folding a value
    import into one would silently delete it. A newly inserted statement consumes
    exactly one newline after the last import, so the blank line separating the
    import block from the code below it survives; when the last import ends at EOF
    with no trailing newline, one is opened so the statements never glue onto a
    single line (#103).
  - `removeImport(file, specifier)` — remove a binding or a whole import statement.
    Matching is against parsed binding tokens, not source substrings: a name that is
    one of several bindings is removed from the clause and the surviving bindings are
    rewritten; the statement is deleted only when nothing survives it. Accepts the bare
    name, the exact module path, and the full `{ X } from "mod"` / `from mod import X`
    forms. TS/TSX/JS, Python, Go, and Rust all take this path (#102).
  - `insertBefore(file, symbolName, content)` — insert content before symbol
  - `insertAfter(file, symbolName, content)` — insert content after symbol
- Per-language configs for import formatting and grouped import handling
- Every tree walk is iterative (explicit work stack), so 50k-deep valid trees do
  not overflow the call stack; `tests/ast-deep-tree.test.ts` pins this.
- Returns `{ success, symbolFound, edits: SyntaxEdits[], error? }`

#### `src/hash-edit.ts` — SHA-256 Anchored Content Replacement
- `replaceHash(file, hash, content, options?)`:
  - Computes SHA-256 of target file content
  - Matches against provided hash
  - If match: performs the replacement at byte range
  - If stale: a range anchor relocates when exactly one same-width window matches (`stale: true`, `retries: 1`, `relocatedTo`); whole-file or ambiguous/absent matches refuse with `STALE_ANCHOR`/`AMBIGUOUS_ANCHOR`. `--no-recover` disables relocation.
  - Returns `{ success, stale, newHash?, fileHash?, newRange?, error? }`
  - Reads the file once: the decoded raw text is reused to encode the write and
    to snapshot the pre-edit bytes, instead of re-reading the target three
    times across `readDecoded` → `recordSnapshot` → `atomicWrite`.
  - **`newHash` is the hash of the content that was written, not of the file (#101).**
    The success path used to return the whole-file hash while every `STALE_ANCHOR`
    path returned the range hash, so the one field meant two incompatible things and
    the value an agent naturally chained on could never match its own next call. The
    whole-file hash is now `fileHash` (informational, not an anchor), and `newRange`
    reports where the written content landed — a replacement with a different line
    count moves the region, so `{newHash, newRange}` is the pair that chains.
- Stale-anchor recovery protocol:
  1. Read current file content and hash
  2. Match against expected hash
  3. If mismatch: report stale anchor, re-read, retry with new hash
- Critical for concurrent editing scenarios where two agents may edit the same file

#### `src/diff-engine.ts` — LCS-Based Unified Diff
- Longest Common Subsequence (LCS) algorithm, preceded by common
  prefix/suffix trimming. A one-line edit in a 12,000-line file reduces to a
  1×1 LCS table instead of a 144M-cell matrix; the table itself is a flat
  `Uint32Array` (4 bytes/cell) and an oversized middle falls back to a valid
  remove-all/add-all hunk instead of allocating an unbounded matrix.
- Generates unified diffs (`diff -u` format)
- Applies patches with fuzzy matching, tolerance in lines (`fuzzyMatch`, default 3)
- `fuzzyMatch: 0` is **strict mode**: the hunk applies at exactly the recorded offset
  with exactly the recorded content, or it refuses. Strict mode also refuses a patch
  that has already been applied, so a retry cannot duplicate an inserted block
- The fuzzy window is `±fuzzy` lines around the recorded offset. It deliberately does
  not widen by the hunk body length, which used to let a hunk land a whole body away
  from where it was recorded and silently patch the wrong region ([#31](../../issues/31))
- A window with more than one match is **ambiguous, not decisive**: the engine refuses
  and names every candidate line rather than taking the first, which in repetitive code
  (case arms, fixture tables, generated blocks) patched a different block than the one
  asked for, with a success exit code ([#33](../../issues/33))
- Every applied hunk reports a `HunkPlacement` — `expectedAt`, `appliedAt`, `offset` —
  on `PatchResult.placements`, with `fuzzyPlacements` filtered to the non-zero offsets
  and the result message calling out that hunks matched off their recorded position
- Hunk bodies are consumed by the line counts the `@@` header declares rather than by
  scanning for the next marker: every body line is prefixed, so a removed line whose
  content starts with `-- ` renders as `--- ...` and a marker scan mistook file content
  for the next file header, truncating the hunk ([#31](../../issues/31))
- `toPreview` turns a **dry-run** result into a preview: a unified diff of the changed
  hunks plus `sourceOmitted: true`, in place of the whole post-edit file. A dry run
  exists so a caller can decide whether to commit the edit, and for an agent that
  decision is paid in context tokens — returning the file made previewing an edit more
  expensive than making it, so the cheapest correct move became "skip the dry run".
  The full text stays available behind `--include-source` / `includeSource: true`
  ([#98](../../issues/98))
- Duplicate detection: if oldContent matches multiple locations, fails with disambiguation hints
- `applyPatch` (non-dry-run) holds the advisory lock and performs the same CAS
  re-read before `safeWrite` as the other edit routes; CAS/lock failures add
  `errorCode`, `stale: true`, and `recovery` to `PatchResult` and omit the
  discarded `newSource`.
- Fallback route for unsupported languages and operations
- Covered by property tests (`tests/diff-property.test.ts`): `apply(diff(A,B)) === B` over a
  generated alphabet containing every reserved unified-diff token, plus empty and
  whitespace-only lines, repeated identical lines, CR characters, long lines, and
  astral-plane characters. Seeded for CI reproducibility; `FC_RANDOM_SEED=1` runs unseeded

#### `src/read.ts` — Batch & Contextual File Reading
- `readMany(files, { concurrency? })`: Batch read files returning content + SHA-256 hashes
  through `mapWithConcurrency` (default cap 8; order preserved; errors per file).
- `readHash(file, line)`: Read single line with surrounding context + hashes
- Both return structured JSON for agent consumption

#### `src/grep.ts` — Regex Search
- `grepMany(pattern, paths, { maxResults? })`: System grep wrapper that streams
  stdout line-by-line and kills the child once the global `maxResults` cap is
  reached; roots are sorted once and the column regex compiled once per call.
- `symbolLookupMany(paths, names)`: Regex-based symbol definition search
- Compact, deterministic output

#### `src/core/search.ts` — Optional Workspace Search
- `search(query, paths, { engine, sourceGlobs, root, zgBin })` prefers an installed
  `zg` (zvec-grep) binary when configured/available, filters hits by source globs,
  validates index presence, and degrades to `grepMany` parity results. `--engine off`
  returns empty results without spawning anything. See `docs/zvec-grep-integration.md`.

#### `src/intent.ts` — Intent-Based Editing (M5)
- Parses structured intents (e.g., `{"operation":"add-parameter","symbol":"fn","param":{"name":"x"}}`)
- Resolves symbol definitions and all call sites
- Generates an `EditPlan` with:
  - Ordered steps (definition first, then references)
  - Blast radius summary (how many files affected)
  - Prerequisite checks
  - `unresolved: UnresolvedItem[]` — work the planner could not compute, each with `{file, operation, reason, resolution}`
- Returns `{ success, plan: EditPlan, steps: EditStep[], error? }`
- **No invented source text (#16).** `add-parameter` without a `param.default`
  has no argument to pass at the call sites. The planner used to emit a C-style
  `/* TODO */` placeholder there — not a comment in Python, so a "successful"
  plan wrote a syntax error to disk. It now records an `unresolved` entry
  instead; the executor refuses the whole plan with `UNSUPPORTED_OPERATION`
  (exit 1) unless `--yes` is given, in which case only the computable steps run.



- **Tree-sitter reference resolution (#15).** \`findReferences\` was replaced by
 \`resolveReferences\`, which walks every parsable file in the project with the
 same \`getParser()\` as the AST route. A call site is a bare \`identifier\`/ \`type_identifier\` that is neither a declaration name, a member access, nor an
 import binding. Per-language \`REF_QUERIES\` cover TS/TSX/JS/Python/Go/Rust.
  The \`EditPlan\` now carries an optional \`reconciliation\` field
 (\`{resolved, unresolved, ambiguous}\`): \`unresolved\` counts files in
 languages HashPilot does not parse; \`ambiguous\` counts caller files that
 bind the same name multiple times; both trigger refusal via the
 \`plan.unresolved\` guard.

#### `src/plan-executor.ts` — Edit Plan Execution
- Executes `EditPlan` steps through the router
- Supports: dry-run mode, per-step verify, revert-on-failure
- Non-dry-run plans acquire sorted advisory locks for all existing impacted files
  before snapshotting and hold them through verification/rollback. Each step
  re-reads and compares the file hash (CAS) before `safeWrite`; a concurrent edit
  fails the step with `STALE_ANCHOR`, never a silent overwrite. Contended locks
  return `LOCK_TIMEOUT` (exit 3).
- `executeIntent(intentJSON)`: Top-level entry:
  1. Parse intent JSON
  2. Resolve symbols and references
  3. Generate EditPlan
  4. Execute through router
  5. Verify results
  6. Return `{ success, changeset, steps: [{file, operation, status, error?}] }`

**Rollback & verification invariants (issues #10, #17)**:
- Verification failure (`VerifyResult.overall === "fail"`), not just step failure, must
  trigger rollback when `revertOnFailure` is true. `PlanResult.success` reflects both
  dimensions; it is `false` when either the steps fail *or* the post-edit verification
  fails. The `errorCode` of `VERIFY_FAILED` maps to exit code 4.
- A half-reverted tree must never claim `reverted: true`. The revert loop now tracks
  every snapshot file whose `safeWrite` threw and returns them in `unrevertedFiles`.
  `reverted` is `true` only when every snapshot file was fully restored to its pre-edit
  state; otherwise `reverted: false` and `unrevertedFiles` names the files still in
  their post-edit state.
- **Verification is skipped entirely when a step has already failed.** The tree is
  half-applied at that point, so the suite would report failures that are a
  consequence of the incomplete edit, not findings about the change — at the cost of
  a full test run on work that is about to be reverted. It also used to corrupt the
  diagnosis: `errorCode` became `VERIFY_FAILED` (exit 4, "the edit applied but tests
  failed") when the edit had never applied at all (exit 2).
- **An incomplete rollback outranks every other error code.** `unrevertedFiles`
  being non-empty yields `ROLLBACK_INCOMPLETE`, which maps to exit **5** (I/O) rather
  than 4. Exit 4 sits in the band an agent reads as "your edit landed, the tests are
  red" — safe to retry. A half-reverted tree is not safe to retry, so it must not
  share that code.
- **The rollback snapshot's own read failures count as unreverted.** A file that
  could not be read when the pre-edit snapshot was taken has nothing to write back,
  so the revert loop — which iterates the snapshot — would neither restore it nor
  report it, reproducing the exact defect #17 closed on the write side. Such a file
  is folded into `unrevertedFiles` when a step actually modified it. Both the
  snapshot and the step read through `Bun.file().text()`, so today this requires the
  file to become readable between the two — a race window, not a reproducible path.
  It is guarded by construction so the invariant survives future step types.
- **The rollback decision reports *why* it fired.** `PlanResult.revertReason` carries
  `"verification-failed"` (every step applied but a check reported `overall: "fail"`)
  or `"step-failed"` (a step could not apply, so the tree is half-applied); it is
  absent when nothing was reverted (#10). This is what lets a caller tell a red
  verification (fix the check, then retry) apart from a broken plan. A verification
  *timeout* is its own verdict (`VERIFY_TIMEOUT`, exit 4) and never reverts, so it
  yields no `revertReason`.

#### `src/provenance.ts` — Edit History (M6)
- ChangeSet-based tracking (group of related edits)
- `provenanceQuery(file, line?)`: Shows edit history per file/line
- Like `git blame` for agent edits
- Records: actor, taskId, reason, timestamp, operation, file, hash
- Unified diffs are **opt-in** (`provenance.captureDiffs`, default off) and are
  never captured for files `isSensitiveFile` matches; hashes still record that
  the file changed

#### `src/paths.ts` — Write Boundary
- `assertWritable(path, opts)`: resolves symlinks, then requires the target to sit
  inside the project root (or an explicitly allowed root). Otherwise `PATH_DENIED`.
- Hard deny-list that no option can override: `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.claude`, `~/.config/hashpilot`, `~/.agentic-tools`, `/etc`, shell/tool config
  files (`.zshrc`, `.bashrc`, `.profile`, `.netrc`, `.npmrc`, `.gitconfig`), and
  HashPilot's own telemetry log. Deny targets are themselves realpath-resolved (on
  macOS `/etc` is a symlink to `/private/etc`) and also checked lexically against the
  raw target. `hashpilot skill install` is the single enumerated exception: it writes
  only its own `SKILL.md` paths and accepts no caller-supplied target.
- Widened by `allowedRoots` in config or `--allowed-root`; disabled by `--allow-outside-root`.
- The resolved hard-deny list is cached per `homedir()` and project-root lookups
  are cached per lexical directory; both caches are invalidated by
  `configureWriteBoundary`/`resetWriteBoundary`. Target paths are still resolved
  through symlinks on every call, and lexical+resolved deny checks keep the cache
  safe if a deny path becomes a symlink later.
- `safeWrite` is the single write path used by every edit route. It reads the
  target once (encoding + pre-edit snapshot share that read), then writes
  atomically: sibling temp file → `fsync` → `rename` over the target → `fsync`
  of the directory, with the target's mode preserved. A crash mid-write leaves
  the original byte-identical. Orphaned `.hashpilot-tmp-*` files older than an
  hour are swept at most once per directory per 5 minutes, rather than
  `readdirSync`-scanning the whole directory on every single write.
- `atomicWrite(resolved, content, { encoded: true })` lets a caller that already
  encoded for the target skip the redundant read/decode/re-encode pass.
- Direct `ast *` and `replace-hash` commands take the same advisory lock and
  (for AST edits) compare-and-swap check as `routeEdit`; see `locking.ts`.

#### `src/core/encoding.ts` — Byte Fidelity (#30)
- A structured editor's one non-negotiable property is that it must not change
  bytes it was not asked to change. Reading with `.split("\n")` and writing back
  with `.join("\n")` breaks that three ways: it deletes `\r` from every line of a
  CRLF file, folds a BOM into line 1 where it corrupts that line's hash, and drops
  or invents a trailing newline. A one-line edit then produces a whole-file diff.
- **Normalize at the boundary.** `decodeText(raw)` strips the BOM and converts
  CRLF/CR/LF to plain `\n`, returning that text plus a `FileEncoding` record
  (`bom`, dominant `eol`, per-line `endings` when the file was inconsistent,
  `trailingNewline`). Every tier — hashing, line splitting, AST offsets — operates
  on plain-LF text and never sees a `\r`. `encodeText(text, encoding)` puts the
  original layout back at write time. `readDecoded(path)` is the read-side entry
  point, used by `read.ts`, `hash-edit.ts`, `diff-engine.ts`, `plan-executor.ts`,
  and `router.ts`. It decodes raw bytes with `TextDecoder(..., { ignoreBOM: true })`
  because `Bun.file().text()` strips a leading BOM; `decodeText` gets the real
  `bom` flag and writes cannot silently drop it.
- **Fast path for the common LF-only file.** `decodeText` checks `indexOf("\r")`
  before the regex/line-array loop, and `encodeText` skips the per-line split for
  consistent BOM-free files, using a single `replace` for CRLF/CR. Behavior is
  identical for every layout; only the allocation and scan work changes.
- **Write side.** `paths.ts` re-applies the *target file's* layout inside both
  `safeWrite` and `atomicWrite`. It re-decodes the incoming content first, so the
  transform is correct whether the caller handed back normalized text or text still
  carrying the file's endings, and applying it twice changes nothing. Encoding runs
  **before** `recordSnapshot`, or the snapshot would hash bytes that never reached
  disk and `undo` would fail its own verification.
- Trailing-newline presence follows the original file, not the edit: an agent
  handing back content without a final newline is describing lines, not asking to
  change how the file terminates. The one exception is emptying a file, which
  yields an empty file rather than a lone blank line.
- **Known limitation.** A mixed-ending file restores endings *by line position*, so
  lines after an inserted line take the ending that used to belong to the line at
  that index. Lines the edit created take the dominant style. Consistent files —
  effectively all real ones — are unaffected.
- Astral-plane content is safe without special handling: tree-sitter node
  `startIndex`/`endIndex` are UTF-16 code units, matching JS string offsets, so
  emoji and CJK Extension B characters do not shift AST edits.

#### `src/core/path-normalize.ts` — Path Canonicalization for Comparison (#41)
- `normalizePath(file)` resolves `./`, `../`, and trailing slashes, then expresses
  the result **relative to `process.cwd()`** when it lives underneath it, and
  leaves it absolute otherwise. `pathsEqual(a, b)` is the normalized comparison.
- Used by `intent.ts` to dedupe plan steps. Without it, the same file reached via
  `src/a.ts`, `./src/a.ts`, and `/abs/proj/src/a.ts` produced one plan step per
  spelling, and a reference spelled differently from the definition escaped the
  `!== definition.file` filter and got renamed twice.
- **Deliberately separate from `paths.ts`.** That module is the write boundary and
  must not accumulate comparison helpers — a permissive canonicalizer sitting next
  to `assertWritable` invites using it where a realpath check is required.
- **Not interchangeable with lock keys.** Output is cwd-relative, so it is only
  valid for comparisons made within a single process at a fixed cwd. Persisted or
  cross-process keys must stay cwd-independent — see `locking.ts` below.

#### `src/core/module-system.ts` — JavaScript Module-System Detection (#139)
- `detectModuleSystem(filePath, source)` answers ESM or CommonJS, and returns the
  signal it used so a refusal can explain itself. Signals, first match wins:
  a `.cjs`/`.mjs` extension; the nearest `package.json` `type` field (walking up
  from the file — an **absent** field is CommonJS, per Node's own default, not
  silence); then a content sniff for `require`/`module.exports` versus a
  top-level `import`/`export`.
- **Why it has to exist at all.** The parse-validity gate cannot substitute for
  it. tree-sitter's JavaScript grammar accepts `import` and `require` in the same
  file, so ESM syntax written into a CommonJS file parses cleanly, passes the
  gate, reports success, and then fails to load at runtime — the silent
  corruption class the gate was built to stop. Module system is a *packaging*
  fact, not a syntactic one, so it cannot be read off the tree.
- `ast-edit.ts` consults it for **JavaScript only** before choosing import
  syntax. TypeScript and TSX compile to whichever system their own config
  selects, so their emission stays ESM unconditionally.
- Both markers present with no extension or `package.json` to settle it yields
  **no verdict**, and `add-import` refuses with `MODULE_SYSTEM_MISMATCH` rather
  than picking. No signal at all defaults to ESM, reported as
  `signal: "default"` so a caller can tell a guess from a finding.
- Deliberately free of tree-sitter: every signal is a path or a regex, so it
  costs nothing and works on a file that does not parse.

#### `src/core/locking.ts` — Advisory Locks and Concurrency (#21 / B18)
- Lockfiles under `<project root>/.hashpilot/locks/`, named by a SHA-256 of the
  **absolute** target path, holding `{pid, nonce, ts, targets}`.
- The direct `ast *` and `replace-hash` CLI commands use the same lock and CAS
  path as `routeEdit` (through `commands/shared.ts` helpers), so bypassing the
  router no longer bypasses multi-agent safety.
- **Both halves of the lock path must be cwd-independent.** The directory is
  anchored to the *target file's* project root, not to `process.cwd()`: a
  cwd-relative directory combined with an absolute key means two agents editing
  one file from different working directories write to different lockfiles and
  exclude nobody. The key is a cryptographic hash rather than a 32-bit string
  fold, whose collisions made unrelated files share a lockfile — and since locks
  are not re-entrant, a collision inside one batch self-deadlocks until timeout.
- **Acquisition is atomic.** The lockfile is created with `O_CREAT|O_EXCL`
  (`writeFileSync` flag `wx`), so the existence check and the create are one
  syscall. An `existsSync` guard followed by a plain write is check-then-act:
  two processes can both observe no lockfile and both write.
- **The heartbeat is real.** A held lock refreshes its `ts` every 5s on an
  `unref`'d timer. Reclaim requires *both* a heartbeat older than 30s and a dead
  PID. Without the refresh, any lock held longer than the threshold was stealable
  from a live, working holder.
- **Release is ownership-checked.** Each acquisition mints a `nonce`; release
  unlinks only a lockfile still carrying it. A blind unlink-by-path would delete
  the lockfile of whoever reclaimed and re-acquired after us, handing a third
  writer the same file.
- Waiting always yields (50ms) between attempts rather than spinning, so a waiter
  does not burn a core starving the very edit it is waiting on.
- `acquireLock(file)` for a single file; `acquireSortedLocks(files)` sorts and
  dedupes **by lock path** (not by input path) so two plans touching `{A,B}` and
  `{B,A}` cannot deadlock and no set can block against itself.
- `pruneStaleLocks(root?)` sweeps reclaimable leftovers from crashed processes.
- **Compare-and-swap is necessary but not sufficient.** CAS re-reads the file and
  compares hashes before writing, but between that compare and `safeWrite` another
  writer can land — and CAS then reports success over an edit it never saw. So
  `routeEdit` holds the lock across the entire read → edit → compare → write
  window; CAS is checking a snapshot nobody else can invalidate.
- **Locks are deliberately not re-entrant.** Refcounting by path would let two
  genuinely concurrent writers *inside one process* both "hold" the lock, which is
  the lost update the lock exists to prevent. `batch-edit` already locks its whole
  file set up front, so it passes `alreadyLocked: true` to the router rather than
  nesting an acquire that would wait on itself until the timeout.
- Release functions are idempotent: a `finally` that runs twice must not unlink a
  lockfile a later acquirer now owns.
- A contended lock surfaces as a retryable `LOCK_TIMEOUT` (exit 3), not a hard
  edit failure, so callers reuse the retry path they already have. It is
  deliberately *not* reported as `STALE_ANCHOR`: that code tells the caller to
  re-read the file, which changes nothing here, and it inflated the stale-anchor
  health metric. `batch-edit` reports the same code for the same condition.

```mermaid
sequenceDiagram
    participant A as Writer A
    participant L as .hashpilot/locks
    participant F as file.ts
    A->>L: acquireLock(file.ts)
    L-->>A: held
    A->>F: read + hash (CAS ref)
    Note over A,F: edit computed
    A->>F: re-read, compare, safeWrite
    A->>L: release
    Note over L: Writer B waited here,<br/>then reads A's committed bytes
```

#### `src/snapshot.ts` — Pre-Edit Snapshots and Undo (#12)
- Content-addressed store at `~/.agentic-tools/snapshots/` (`objects/<sha256>` +
  `index.jsonl`), outside the project tree so it never appears in `git status`.
- Keyed by changeSet ID — the CLI mints one per invocation via `createChangeSet()`,
  so every write in one command undoes as a unit.
- `undoChangeSet(id, {force, dryRun})` restores the pre-*first*-edit bytes per file,
  removes files the changeSet created, and refuses any file whose current hash no
  longer matches what the edit wrote (`HASH_MISMATCH`, exit 3) unless `--force`.
- An undo is not itself snapshotted, so `undo --last` cannot ping-pong.
- Retention: 200 changeSets / 7 days by default, enforced lazily on the next
  recorded snapshot (schedule via the CLI preAction, prune when a snapshot is
  written) so read-only commands that never query snapshots (`read-hash`,
  `doctor`, ...) never parse `index.jsonl` (`changesets` still reads it); configurable under
  `snapshots` in `.hashpilot.json`. The prune path parses `index.jsonl` once (it
  used to call `readIndex()` and then `listChangeSets()`, which read the whole
  index a second time) and swallows unreadable-index errors as best effort.
- All index mutations (`recordSnapshot`, `pruneSnapshots`) serialize on
  `snapshotRoot()/index.lock` with nonce-checked release and stale reclaim;
  prune rewrites `index.jsonl` atomically via temp + rename. `readIndex()`
  validates each record and counts skipped malformed lines
  (`lastSnapshotIndexSkipped()`), which `changesets`/`undo` surface as
  `SNAPSHOT_INDEX_CORRUPT` warnings on the envelope and stderr.

#### `src/exit-codes.ts` — Agent-Facing Exit Contract
- Maps `ErrorCode` → process exit code: `0` ok, `1` usage, `2` edit failed,
  `3` stale/precondition (retryable), `4` verify failed, `5` I/O, `70` internal.
- `finish(payload)` prints JSON and sets the code; batch commands take the worst.

#### `src/core/output.ts` — Verbosity and Color (#47)
- Global flags `-q, --quiet`, `-v, --verbose`, `--no-color`, resolved once in the
  CLI's `preAction` hook via `configureOutput()` and read from anywhere after that.
- **Color is veto-only.** There is no `--color` force flag, so an escape sequence
  can never enter a pipe. It requires *all* of: `--format text`, a TTY stdout,
  `NO_COLOR` unset, `TERM !== "dumb"`, and no `--no-color`. JSON output is
  therefore never colorized — the apiVersion 1 envelope stays byte-clean.
- `--quiet` beats `--verbose` when both are passed; the quieter ask is the safer
  one. It drops the text-mode success line and all verbose diagnostics, but never
  the JSON envelope: a caller who asked for JSON and got silence cannot tell
  success from a crash.
- `verboseLog()` writes to **stderr** only, so `--verbose` never corrupts a
  stdout parse. `routeEdit` emits the chosen tier, the reasons behind it, and the
  elapsed time — routing being the most opaque decision HashPilot makes.
- Glyph colorization happens at exactly one `write()` choke point in `format.ts`,
  so no renderer has to know whether color is on.

#### `src/redact.ts` — Credential Scrubbing
- `redactSecrets(text)`: replaces credential shapes (AWS, OpenAI, Anthropic,
  GitHub, Slack, Google, JWT, private-key blocks, auth headers, connection-string
  passwords, and secret-named assignments) with `[REDACTED]`. A single superset
  trigger regex short-circuits benign strings so the 13 rule passes do not run
  on every field.
- `isSensitiveFile(path)`: basename denylist (`.env*`, `*.pem`, `*.key`, `id_rsa`,
  `credentials`, `.npmrc`, `.netrc`, `secrets.*`) used to suppress diff capture.
- `redactEvent(event)`: recursive walk applied to every telemetry record.

#### `src/telemetry.ts` — Structured JSONL Logging
- Logs to `~/.agentic-tools/logs/` (dir `0700`, file `0600`; older logs tightened
  on write). Steady-state `recordEvent` makes one `stat` for the log file and one
  for the prune marker; per-home directory permission checks are cached after the
  first event and reset if the log disappears or `HOME` changes.
- Kill switch, highest priority first: `--no-telemetry` → `HASHPILOT_TELEMETRY=0`
  → `telemetry.enabled` in config → on
- Every record passes through `redactEvent` before it is written
- Records are capped at `telemetry.maxRecordBytes` (default 4 KB). A captured diff is the
  one unbounded field, so an oversized one spills to a content-addressed payload store at
  `~/.agentic-tools/logs/payloads/` and the record keeps `diffRef` + `diffBytes` — 27.5 KB
  down to 185 B on a real edit. Readers rehydrate `diff` transparently, so the query
  contract is unchanged, and `prunePayloads()` sweeps objects no record references ([#20](../../issues/20))
- Every CLI command records: operation name, route, file, language, success, elapsed_ms
- Health reports with threshold warnings:
  - Stale-anchor rate (warns >10%)
  - Diff fallback rate (warns >15%)
  - Verify failure rate (warns >5%)
  - Per-language failure rate (warns >10%)
- Trend comparison: compares current window vs previous window
- Sessions: group events by session ID

#### `src/verify.ts` — Verification Bundling
- `verifyChanges(files, options)`: Run checks on specified files
- All checks opt-in via CLI flags
- Auto-detects tools from:
  - `package.json` (lint-staged, eslint, prettier, typescript, jest, vitest, bun:test)
  - `pyproject.toml` (ruff, mypy, pytest)
  - `go.mod` (gofmt, go vet)
  - `Cargo.toml` (cargo fmt, cargo clippy, cargo test)
- Revert-on-failure: if verify fails, undo the edit
- **A run with no checks is `overall: "skipped"`, not `"pass"` (#106).** Every
  check being opt-in meant a call that requested none had an empty check set, and
  "all checks passed" is vacuously true over one — so nothing-was-verified was
  reported identically to a fully green run, and `revertOnFailure` could never
  fire. `skipped` carries `errorCode: VERIFY_NO_CHECKS` (exit 4) and a warning
  naming the recovery; `checksRun` lists what actually ran on every result.
- **Binary allowlist (B19).** Verification spawns tools, so the command string is
  an execution surface. Commands are split on whitespace and spawned as an argv
  array — never through a shell — and the executable is checked three ways:
  - A bare name must be on the allowlist (`prettier`, `tsc`, `pytest`, …).
  - A *path* is resolved with `realpathSync` and must land in the project's own
    `node_modules/.bin`. Matching on the basename instead let `/tmp/evil/tsc`
    through: an allowlisted name on a file the caller chose to place there.
  - Arguments are checked too. Several allowlisted tools have a flag that turns
    them into a general-purpose interpreter (`node -e`, `python -c`, `go run`,
    `bun -e`, `npx --call`), which defeats the allowlist entirely; those are
    denied on any argument position.
- `--allow-arbitrary-tool` bypasses all three, and logs a `WARNING` naming the
  command so an audit can tell a vetted tool from a bypassed one.
- **Scoping, baselines, and timeouts (#24).** Verification used to run the whole
  suite and treat any red as "your edit broke this", which meant an unrelated
  pre-existing failure could drive `--revert-on-failure` into deleting correct
  work. Three changes close that:
  - `src/verify-scope.ts` — `buildTestInvocation()` narrows the run to the tests
    related to the changed files, per runner (`jest --findRelatedTests`,
    `vitest --related=`, changed/convention-derived test files for `bun test`
    and `pytest`, per-package `./dir` for `go test`, `--test <name>` for
    `cargo test` when every change is an integration test). Every result reports
    `testScope.scoped` and a `reason`, so an unscoped fallback is visible rather
    than silent. `parseFailures()` extracts individual test names and returns
    `null` — never an empty list — when the output shape is unrecognised. Its
    jest/vitest file marker is `FAIL` only: `✗` also prefixes a failing test
    name, and matching it as a filename swallowed every failure on that line.
  - `src/verify-baseline.ts` — a pre-edit run of the same scope, cached under
    `~/.agentic-tools/verify-baselines/` keyed by root + commit SHA + runner +
    scope signature. `recordVerifyBaseline()` is called by `plan-executor` on the
    pristine tree (the only honest moment) and exposed as `--record-baseline`.
    With `--use-baseline`, only tests that were *not* already failing count.
    Every uncertainty — missing baseline, runner mismatch, scope mismatch,
    unparseable output — resolves to `comparable: false`, so a doubtful baseline
    makes the caller re-check rather than suppressing a real regression.
  - Timeouts are their own outcome: `overall: "timeout"` with
    `ErrorCode.VERIFY_TIMEOUT` (still exit 4), excluded from both the verify
    revert and the plan rollback. A check that never reached a verdict is
    evidence of nothing. Child output is drained from stdout and stderr
    concurrently, retaining 256 KB but reading past it, so a chatty tool cannot
    deadlock on a full pipe and masquerade as a timeout.

#### `src/config.ts` — Layered Configuration
- Merge priority: env var → CLI flag → project `.hashpilot.json` → global `~/.config/hashpilot/config.json` → defaults
- Route policies can override routing per language or per operation; `null` in an override map unsets an inherited entry
- Invalid JSON or a missing explicit `--config` path is reported via `CONFIG_PARSE_ERROR`/`CONFIG_NOT_FOUND` warnings instead of throwing; route policies and config layers merge with `null` unsets.
- Every `loadConfig` returns a deep clone — no returned config shares nested objects with the defaults or with a previous call, so a long-lived host (MCP server, library embedding) cannot leak one caller's mutation into the next

#### `src/doctor.ts` — Installation Health Check
- Verifies: core files exist, CLI is on PATH, config is valid
- Checks adapter integrations: Claude Code, OpenCode, Pi — all `skip` when absent, since nobody runs every host
- Probes every tree-sitter binding (`probeParsers`, `ast-edit.ts`). `getParser()` returns `null` on load errors and the router records a `ROUTE_FALLBACK` warning before downgrading AST → diff; `doctor` reports the real error and remediation.
- Reports: `installMode`, `summary {pass,fail,warn,skip}`, `versions {hashpilot,bun,node}`, `parsers[]`, `configPaths`, and a `remediation` command on every failure
- **Install-mode scoping** (`detectInstallMode`): `installed` (under `~/.agentic-tools`), `package` (a `node_modules` tree), or `source` (a working checkout). The `~/.agentic-tools` layout checks report `skip` outside an installed copy — without this, `bun run src/cli.ts doctor` in CI would fail on an install that was never meant to exist there
- **Health**: `healthy` is `fail === 0`. A `skip` means "does not apply here", not "broken"; requiring every check to `pass` marked a good install unhealthy whenever the user had no config file (#46)
- **Exit code**: `0` healthy · `1` warnings only · `2` failures, set through `finish()` like every other command. The old text path called `console.log` directly, so `doctor` always exited 0 and could not gate anything; `scripts/install.sh` now fails the install on `2`
- Version comes from `package.json`, not a literal — it read `0.1.0` for the whole 4.x line
- Single command: `hashpilot doctor`

#### `src/batch-edit.ts` — Batch Editing
- `editMany` acquires sorted locks up front, applies edits through
  `mapWithConcurrency` (default 8; `concurrency` option), and preserves result
  order and summary counts; `editManySerial` stays sequential.
- `editMany(params, { concurrency? })` / `editManySerial(params)`: same edit across many files.
- Parallel mode uses the bounded `mapWithConcurrency` helper (default 8) instead of unbounded `Promise.all`.

#### `src/core/operations.ts` — Operation Registry (#25)
- One declarative list of every operation both front doors expose: name, CLI command, params, and handler
- MCP tool schemas are generated from it, so the MCP surface cannot silently drift from the documented CLI
- Every mutating edit handler delegates to `routeEdit`, so an MCP caller gets the same locking, compare-and-swap, snapshot, and provenance guarantees a CLI caller does; read/search/verify handlers call their core entry points directly
- `tests/operations-parity.test.ts` drives the real Commander `--help` tree and asserts every registry param exists as a real CLI flag or argument

#### `src/mcp/server.ts` — MCP Server (#25)
- Newline-delimited JSON-RPC 2.0 over stdio, protocol revision `2024-11-05`; no SDK dependency
- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`
- Protocol errors (`-32700`/`-32600`/`-32601`/`-32603`) are the host's to handle; a failed edit comes back as `isError: true` on a successful result, for the model to read and recover from
- Requests are handled strictly in order: the advisory lock is not re-entrant, so concurrent handling would deadlock
- `hashpilot mcp --stdio` owns stdout for the whole process — it is the one command that emits no JSON envelope
- Host setup: [INTEGRATION-MCP.md](INTEGRATION-MCP.md)

#### `src/core/index.ts` — Barrel File
- Re-exports the public API surface from core modules.

---

## Data Flow

### The Canonical Edit Cycle

```
  READ                     EDIT                        VERIFY
  ┌─────┐                 ┌───────┐                   ┌───────┐
  │     │   hash + content │       │   edit result      │       │
  │ src/ ├────────────────▶│ route │───────────────────▶│ verify│
  │ .ts  │                 │ .edit │                    │ .ts   │
  │     │ ◀────────────────│       │                   │       │
  └─────┘  stale? re-read  └───────┘                   └───────┘
                                                             │
                                   ┌─────┐                   │
                                   │     │    pass            │
                                   │ done│◀───────────────────│
                                   │     │                   │
                                   └─────┘                   │
                                                             │ fail
                                                             ▼
                                                        ┌─────────┐
                                                        │ revert  │
                                                        └─────────┘
```

### Intent Flow (Multi-File)

```
  ┌────────┐    ┌───────────┐    ┌──────────┐    ┌──────────────┐
  │ intent │───▶│  resolve  │───▶│  plan    │───▶│  execute      │
  │ parse  │    │  symbols  │    │  steps   │    │  (via router) │
  └────────┘    │ discover  │    └──────────┘    └──────┬───────┘
                │ refs     │                      │
                └───────────┘                      ▼
                                              ┌─────────┐
                                              │ verify  │
                                              │ steps   │
                                              └─────────┘
```

---

## Edit Lifecycle (Step by Step)

1. **Agent reads** a file via `read-many` → gets content + SHA-256 hash
2. **Agent calls** `route-edit` (or `replace-hash`, `ast rename-symbol`, etc.)
3. **Router determines** the best strategy:
   - AST route: for supported languages + operations, tree-sitter guarantees structural validity
   - Hash route: for all other cases, SHA-256 anchor guarantees content identity
   - Diff route: fallback, LCS-based with fuzzy matching
4. **Edit is applied** — returns success/failure + new hash if applicable
5. **Telemetry records** the event (operation, route, file, language, success, elapsed_ms)
6. **Provenance records** the change (actor, taskId, reason, timestamp)
7. **(Optional) Verify** runs format + lint + typecheck + tests
8. **(Optional) Auto-revert** if verify fails

---

## Key Design Decisions

### 1. Tree-sitter for AST (not Babel, not TypeScript Compiler API)
- **Why:** Tree-sitter is incremental, fast, and supports multiple languages in one library. Babel/TypeScript are JS-only and require full project context. Tree-sitter queries are declarative and composable.
- **Cost:** Limited to 6 languages. Rust/Go work well; no Java, Kotlin, Swift, C#, or PHP support yet.
- **Mitigation:** Hash and Diff routes cover all languages. AST is a best-effort optimization, not a requirement.

### 2. SHA-256 for Content Identity (not line numbers, not CRC)
- **Why:** SHA-256 is the standard for content verification. Collision-resistant, fast, and universally understood. Line numbers drift. CRCs are weak.
- **Cost:** Must read the file to compute the hash. Cannot hash without I/O.
- **Mitigation:** `read-many` returns both content and hash in one call. Cached by the agent.

### 3. LCS for Diff (not Myers, not Patience)
- **Why:** LCS is simple, well-understood, and sufficient for search-and-replace with fuzzy matching. Myers and Patience are better for human diffs but overkill for machine-driven replacements.
- **Cost:** The dense LCS table is bounded at 4M cells (16 MB with `Uint32Array`); above that, the differing middle is emitted as a non-minimal remove-all/add-all hunk.
- **Mitigation:** Common prefix/suffix trimming makes typical small edits linear in the surrounding file, and the fallback keeps a pathological whole-file rewrite from allocating an unbounded matrix while still producing a valid patch.

### 4. 3-Tier Routing (not just one strategy)
- **Why:** No single strategy works for all files and all edits. AST requires a supported language. Hash requires knowing the old content. Diff is the catch-all.
- **Cost:** Routing logic adds complexity to the codebase.
- **Mitigation:** The router is a simple decision tree (~100 lines). Defaults are safe for all cases.

### 5. Telemetry-First Design (not bolt-on)
- **Why:** AI agents are non-deterministic. Telemetry is the only way to know if edits are working correctly. Every CLI command records an event.
- **Cost:** Logs to `~/.agentic-tools/logs/` — disk usage proportional to usage.
- **Mitigation:** Health reports provide actionable signals (stale-anchor rate, diff-fallback rate).

### 6. Provenance as First-Class Concern (not afterthought)
- **Why:** AI-generated changes need audit trails. Teams need to know which agent changed what and why.
- **Cost:** Every edit records additional metadata. Adds storage overhead.
- **Mitigation:** Provenance data is queryable per file/line — indexed for fast retrieval.

---

## Language Support Matrix

| Language | Extensions | AST Ops | Hash Ops | Diff Ops |
|----------|-----------|---------|----------|----------|
| TypeScript | `.ts` (not `.d.ts`) | All 7 | ✓ | ✓ |
| TSX | `.tsx` | All 7 | ✓ | ✓ |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | All 7 | ✓ | ✓ |
| Python | `.py` | All 7 | ✓ | ✓ |
| Go | `.go` | All 7 | ✓ | ✓ |
| Rust | `.rs` | All 7 | ✓ | ✓ |
| Any other | any | — | ✓ | ✓ |

---

## Configuration Reference

```json
{
  "routePolicy": {
    "languageOverrides": { "python": "hash", "javascript": "ast" },
    "operationOverrides": { "add-import": "diff", "replace-body": "ast" },
    "conflictResolution": "operation"
  },
  "telemetry": {
    "enabled": true,
    "maxFileSize": 10485760,
    "maxRotatedFiles": 10,
    "retentionDays": 30,
    "maxRecordBytes": 4096
  },
  "provenance": {
    "defaultActor": "claude",
    "maxContextLength": 500,
    "captureDiffs": false
  },
  "snapshots": { "enabled": true, "maxChangeSets": 200, "maxAgeDays": 7 },
  "search": { "engine": "auto", "sourceGlobs": ["*.ts", "*.js", "*.py"], "zgBin": null },
  "allowedRoots": []
}
```

Merge priority: `env var` → `CLI --config` → `.hashpilot.json` → `~/.config/hashpilot/config.json` → defaults.

Route policies:
- `languageOverrides`: force a route for a specific language (e.g., Python → hash). An explicit `null` **unsets** an override inherited from a lower-priority config, so a project can opt out of a global rule.
- `operationOverrides`: force a route for a specific operation (e.g., add-import → diff). Also accepts `null` to unset.
- `conflictResolution`: when language and operation rules conflict — `"language"`, `"operation"`, or `"strictest"` (the most restrictive wins)

---

## Adapters

HashPilot integrates with three coding agent platforms via the [Adapter Contract](ADAPTER-CONTRACT.md):

| Platform | Mechanism | Files |
|----------|-----------|-------|
| **Claude Code** | CLAUDE.md injection | `~/.claude/CLAUDE.md` + agent bindings |
| **OpenCode** | Skill + subagent | `~/.config/opencode/skills/hashpilot/` + `~/.config/opencode/agent/hashpilot.md` |
| **Pi** | Native extension | `~/.pi/agent/extensions/hashpilot.ts` + 7 custom tools |
| **Any MCP host** | MCP server | `hashpilot mcp --stdio` (typed tools from `operations.ts`) |
| **Any agent** | `hashpilot skill install` | project/global `SKILL.md` for Claude, OpenCode, or Pi |

Each adapter teaches the agent to use `hashpilot` commands instead of raw file editing.

---

## Telemetry & Health

### Event Schema
```json
{
  "timestamp": "2026-12-25T00:00:00.000Z",
  "sessionId": "uuid",
  "operation": "replace-hash",
  "route": "hash",
  "file": "src/main.ts",
  "language": "typescript",
  "success": true,
  "elapsed_ms": 42,
  "actor": "claude",
  "taskId": "abc123",
  "reason": "Refactor port to config"
}
```

### Health Thresholds
| Metric | Warning threshold |
|--------|-------------------|
| Stale-anchor rate | >10% of `replace-hash` events |
| Diff fallback rate | >10% of all events |
| Verify failure rate | >20% of `verify-changes` events |
| Per-language failure | >30% when a language has ≥3 operations |
| Telemetry store size | >100 MB on disk |

### Trend Tracking
Health reports compare the current window against the previous window (same duration), reporting delta counts/rates, new vs resolved warnings, and per-language failure-rate regressions.

---

## Error Handling

### Error Codes
The full current `ErrorCode` enum is documented in [ADAPTER-CONTRACT.md](ADAPTER-CONTRACT.md#error-handling) and mirrored in `schema/hashpilot-envelope.schema.json`. Common cases:

| Code | Meaning | Typical recovery |
|------|---------|------------------|
| `PARSE_ERROR` | Input or result does not parse | Fix the syntax, or use another tier |
| `SYMBOL_NOT_FOUND` / `AMBIGUOUS_SYMBOL` | Symbol absent or multi-bound | Verify the name; scope or use hash tier |
| `STALE_ANCHOR` / `AMBIGUOUS_ANCHOR` | Anchor mismatch / multiple relocation candidates | Re-read, retry with the fresh hash (or `--no-recover`) |
| `LOCK_TIMEOUT` | Another writer holds the advisory lock | Wait and retry |
| `DUPLICATE_MATCH` | Diff content matched more than once | Provide more context |
| `FILE_NOT_FOUND` / `READ_FAILED` / `WRITE_FAILED` / `PATH_DENIED` | Filesystem/boundary failure | Check path, permissions, `allowedRoots` |
| `VERIFY_FAILED` / `VERIFY_TIMEOUT` / `VERIFY_NO_CHECKS` | Verification outcome | Inspect verify output; timeout/skip never reverts |
| `SKILL_EXISTS` | Skill target differs and `--force` was omitted | Re-run with `--force` |
| `UNKNOWN` / `INTERNAL_ERROR` | Unmapped failure / HashPilot bug | Report with command and envelope |

### Recovery Strategy
- **Stale anchors:** Re-read the file, compute the new hash, retry. A stale range anchor relocates only when exactly one same-width window matches; `--no-recover` forces refusal.
- **Failed verifies:** With `--revert-on-failure`, failed checks restore originals; a timeout or `VERIFY_NO_CHECKS` verdict never reverts.
- **Parse errors:** AST edits refuse broken input/output; hash and diff edits get the post-parse check when a parser exists. Protocol guidance is in `error.recovery`.

---

## Future Directions

### Planned
- **More AST languages:** Java, Kotlin, PHP, C#, Swift (blocked on tree-sitter grammar quality)
- **Batch verification:** Parallel verify across changed files
- **Provenance UI:** Web-based timeline of agent edits

### Exploratory
- **Intent library:** Pre-built intents for common refactoring patterns
- **Learning mode:** Telemetry-driven route optimization (auto-select best route based on success rates)
- **Stale-anchor prediction:** Warn before stale anchor occurs (based on file change frequency)

---

## Post-Deploy Verification

Every deploy to GitHub Pages **must** be verified with browser automation:

```yaml
# In gh-pages.yml — after peaceiris/actions-gh-pages
- name: Verify site with browser automation
  run: |
    SITE_URL="https://bigknoxy.github.io/HashPilot/"
    agent-browser open "$SITE_URL"
    agent-browser wait --load networkidle
    TITLE=$(agent-browser eval "document.title")
    HAS_PILOT=$(agent-browser eval "document.body.innerText.includes('HashPilot')")
    if [ "$HAS_PILOT" = "true" ]; then
      echo "✓ Site verified — $TITLE"
    else
      echo "✗ Verification failed"
      agent-browser screenshot /tmp/deploy-failed.png
      exit 1
    fi
    agent-browser screenshot /tmp/deploy-verified.png
    agent-browser close
```

**Why:** `curl` alone cannot verify JavaScript-rendered SPAs, console errors, or layout issues. Browser automation catches: broken assets, missing content, JS errors, incorrect routing, and visual regressions.

**Rule:** A deploy is not complete until browser verification passes with evidence (screenshot + text assertion). The verification must check for the correct branding/content on the live URL.

---

## How to Update This Document

1. **When adding a new module:** Update the Module Architecture section. Add the module file to the table.
2. **When changing routing logic:** Update the Router description. Note any new route policies.
3. **When adding a new language:** Update the Language Support Matrix.
4. **When changing the edit cycle:** Update the Data Flow section.
5. **Every PR that touches `src/`:** Confirm that README.md and/or ARCHITECTURE.md reflects the change.
6. **After every deploy:** Browser-verify the live site (see Post-Deploy Verification above).

`bun test` and `bun run lint:docs` keep the CLI quickref and ROADMAP in sync; update README/ARCHITECTURE whenever behavior described here changes.

---

_Last updated: 2026-12-25 (v4.10.0)_
