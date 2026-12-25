---
name: hashpilot
description: Structured editing for coding agents. Prefer AST edits for TypeScript, TSX, JavaScript, Python, Go, and Rust, hash-anchored replace-hash edits for any file, with diff as fallback. Use when editing existing files, renaming symbols, replacing function bodies, adding or removing imports, replacing an exact range by hash, batch-reading files with hashes, or verifying changes.
---

# HashPilot — Structured Editing

`hashpilot` is on PATH. Use it to edit existing files precisely instead of
line-based search/replace.

## When to use

- Editing existing files in supported AST languages
- Renaming symbols, replacing function bodies, adding/removing imports,
  inserting code around a symbol
- Replacing an exact range in any file by its content hash
- Reading several files with hashes, or bundling verification after edits

## When NOT to use

HashPilot does not create, delete, rename, or move files. Use your own write
tool or shell/git for those.

## Edit hierarchy

1. **AST** — `hashpilot ast ...` for supported languages only: TypeScript,
   TSX, JavaScript, Python, Go, Rust. Symbol-aware and preferred.
2. **Hash-anchored** — `hashpilot replace-hash` for any file, anchored to the
   content hash of a 1-indexed inclusive `--range N:M`.
3. **Diff** — fallback when no hash is available; search-and-replace through
   `route-edit --old-content ... --new-content ...`.

Let the router choose with `route-edit <file> <operation>`, or run a tier
directly when you know which one you want. Check `warnings` for
`ROUTE_FALLBACK` when a stronger tier was not available.

## Commands

Read:
- `hashpilot read-many <files...>` — content and whole-file hash per file
- `hashpilot read-hash <file> <line> [-c 3]` — line content, `lineHash`,
  `contextHash`

AST:
- `hashpilot ast find-symbols <file>`
- `hashpilot ast rename-symbol <file> <old-name> <new-name>`
- `hashpilot ast replace-body <file> <symbol> <new-body>` — statements only, no
  braces and no indentation
- `hashpilot ast add-import <file> '{ Foo } from "./bar"'`
- `hashpilot ast remove-import <file> '{ Foo } from "./bar"'`
- `hashpilot ast insert-before <file> <symbol> <content>`
- `hashpilot ast insert-after <file> <symbol> <content>`

Hash-anchored:
- `hashpilot replace-hash <file> <old-hash> <new-content> [--range N:M]`
  (range is 1-indexed, both ends inclusive; omit it for the whole file;
  `@file` reads the new content from a file)

Routed and batched:
- `hashpilot route-edit <file> <operation> --old-name a --new-name b`
  (replace-body and insert-* use `--symbol`; hash uses `--old-hash`,
  `--new-content`, `--range`; diff uses `--old-content`, `--new-content`)
- `hashpilot batch <operation> <files...>` — same flags as `route-edit`
- `hashpilot intent '<json>'` — one planned multi-step edit
- `hashpilot verify-changes <files...> [--auto-detect]`

Every editing command accepts `--dry-run` to preview without writing anything.

MCP hosts can run `hashpilot mcp --stdio` and call the same operations as tools.

## Output contract

Every command writes one envelope to stdout:
`{ apiVersion, ok, command, data, error, warnings }`

- Read the payload from `data`; `route-edit` and `batch` wrap their outcome in
  `data.result`.
- Branch on `error.code`, never on the message. `error.recovery` names the next
  action (often a runnable command) when one exists.
- Exit codes: 0 ok · 1 usage/bad input · 2 edit failed · 3 stale anchor or
  retryable precondition · 4 verification failed · 5 I/O error · 70 internal bug.
- Check `warnings`: `ROUTE_FALLBACK` means an AST/hash edit demoted to a weaker
  tier; `ANCHOR_RELOCATED` means the anchor matched at a new line range.

## Stale anchors, chaining, and previews

- On `STALE_ANCHOR` (exit 3): re-read the file with `read-many` or `read-hash`,
  then retry with the fresh hash. Never fabricate or reuse a stale hash.
- On success, `replace-hash` returns `newHash` and `newRange`. Pass them straight
  back as `<old-hash>` and `--range` to chain another edit on the same region
  without re-reading.
- `--dry-run` writes nothing and returns the planned result; `route-edit` returns
  a diff (`--include-source` returns the full post-edit text instead).
- After a failure, follow `error.recovery` rather than retrying verbatim.
