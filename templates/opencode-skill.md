---
name: hashpilot
description: Structured editing for coding agents. Prefer AST edits for TypeScript, TSX, JavaScript, Python, Go, and Rust, hash-anchored replace-hash edits for any file, with diff as fallback. Use when editing existing files, renaming symbols, replacing function bodies, adding or removing imports, replacing an exact range by hash, batch-reading files with hashes, or verifying changes.
---

# HashPilot — Structured Editing for Coding Agents

## Install HashPilot

```bash
curl -fsSL https://raw.githubusercontent.com/bigknoxy/HashPilot/main/scripts/install.sh | bash
```

This installs `hashpilot` and registers the OpenCode skill + subagent. With the
npm package (`npm i -g @bigknoxy/hashpilot`), install just the skill with
`hashpilot skill install --global --agent opencode` (or omit `--global` for the
current project). Prefer MCP when available: `hashpilot mcp --stdio`.

## When to Use This Skill

- Editing existing files in supported AST languages (TS/TSX/JS/Python/Go/Rust)
- Renaming symbols, replacing function bodies, adding/removing imports, inserting around a symbol
- Editing any file with a SHA-256 content hash (`replace-hash`)
- Batch reading with hashes (`read-many`), searching (`grep-many`), verifying (`verify-changes`)

## When NOT to Use

HashPilot edits existing files only. Use your write tool / shell / git to create,
delete, rename, or move files. Skip it for trivial one-off reads/edits where direct
tools are cheaper.

## Routing Strategy

1. **AST** — `hashpilot ast ...` for symbol-level operations in supported languages
2. **Hash** — `hashpilot replace-hash` for exact content/range replacement in any file
3. **Diff** — `hashpilot route-edit <file> replace-content --old-content ... --new-content ...` fallback (or `hashpilot diff apply <file> --patch ...`)

Let the router choose with `hashpilot route-edit <file> <operation>`, or run a tier
directly when you know it. Check `warnings` for `ROUTE_FALLBACK`.

## Core Commands

### Reading and searching

```bash
hashpilot read-many <files...>          # envelope.data[] = { path, content, hash, lines }
hashpilot read-hash <file> <line> [-c 3] # lineHash + contextHash for 7-line context
hashpilot grep-many <pattern> <paths...> [-i] [--file-pattern <glob>] [--max-results <n>]
hashpilot symbol-lookup-many <paths...> --names name1,name2
```

### Hash-anchored replacement

```bash
hashpilot replace-hash <file> <old-hash> <new-content> [--range N:M] [--no-recover] [--dry-run]
```

- `--range N:M` is 1-indexed and **inclusive on both ends** (`5:10` lines 5–10; `5` = line 5); omit for whole-file.
- `@filepath` reads `<new-content>` from a file.
- On success, `newHash` (hash of written range) and `newRange` chain straight into the next edit without re-reading.
- `STALE_ANCHOR` (exit 3): re-read and retry with the fresh hash. Whole-file anchors refuse when stale; range anchors relocate only when exactly one same-width window matches.

### AST commands (TypeScript, TSX, JavaScript, Python, Go, Rust)

```bash
hashpilot ast find-symbols <file>
hashpilot ast rename-symbol <file> <old-name> <new-name>
hashpilot ast replace-body <file> <symbol> <body>       # body statements only (no braces/indent)
hashpilot ast add-import <file> '{ Foo } from "./bar"'  # bare module name = side-effect import
hashpilot ast remove-import <file> '{ Foo } from "./bar"'
hashpilot ast insert-before <file> <symbol> <content>
hashpilot ast insert-after <file> <symbol> <content>
```

All support `--dry-run` (returns a unified diff preview). `rename-symbol` is
file-scoped and binding-aware: ambiguous bindings refuse with `AMBIGUOUS_SYMBOL`.
AST edits refuse broken input and discard edits that fail to reparse.

### Routed, batched, verified

```bash
hashpilot route-edit <file> <operation> [flags]   # auto-routes AST → Hash → Diff
hashpilot batch <operation> <files...> [--serial]
hashpilot verify-changes <files...> [--auto-detect] [--formatter <cmd>] [--linter <cmd>] [--test-runner <runner>]
hashpilot intent '<json>' [--dry-run]
hashpilot route <file> <operation> [--policy <json>]
```

`verify-changes` checks are opt-in: pass `--auto-detect` or explicit tool flags.
No checks requested reports `overall: "skipped"` with `VERIFY_NO_CHECKS` (exit 4).
`--no-scope-tests` runs the full suite; `--use-baseline` ignores pre-existing failures.

## Output contract

Every command returns one JSON envelope on stdout:

`{ apiVersion, ok, command, data, error, warnings }`

- Read the payload from `data`; `route-edit` and `batch` wrap their outcome in `data.result`.
- Branch on `error.code`, never on the message; `error.recovery` names the next action.
- Exit codes: `0` ok · `1` usage · `2` edit failed · `3` stale anchor or retryable precondition/lock · `4` verification failed/timed out/skipped · `5` I/O · `70` internal bug.
- Check `warnings`: `ROUTE_FALLBACK`, `ANCHOR_RELOCATED`, `SEARCH_TRUNCATED`, `TELEMETRY_LOG_CORRUPT`, `SNAPSHOT_INDEX_CORRUPT`, `VERIFY_NO_CHECKS`.

## Workflow Patterns

### TypeScript symbol rename
```bash
hashpilot ast find-symbols src/api.ts
hashpilot ast rename-symbol src/api.ts oldName newName
hashpilot verify-changes src/api.ts --auto-detect
```

### Hash-anchored edit (any file)
```bash
HASH=$(hashpilot read-many config.yaml | jq -r '.data[0].hash')
hashpilot replace-hash config.yaml "$HASH" "new: content"
# stale? re-read with read-many, then retry with the fresh hash
```

### Range replace
```bash
hashpilot read-hash src/config.ts 10
hashpilot replace-hash src/config.ts <lineHash> "replacement" --range 10:10
```

## Error Recovery

| Error | Cause | Recovery |
|-------|-------|----------|
| `STALE_ANCHOR` (exit 3) | File changed since hash computed | Re-read, get fresh hash, retry |
| `AMBIGUOUS_ANCHOR` | Multiple relocation windows match | Widen range to be unique, or re-read |
| `AMBIGUOUS_SYMBOL` / `SYMBOL_NOT_FOUND` | Multi-bound or absent symbol | Disambiguate / find-symbols / use hash tier |
| `PARSE_ERROR` (exit 2) | Input or result would not parse | Fix syntax; AST edits refuse cleanly |
| `LOCK_TIMEOUT` (exit 3) | Another writer holds the advisory lock | Wait and retry |
| `VERIFY_NO_CHECKS` (exit 4) | No check flag was requested | Pass `--auto-detect` or tool flags |
