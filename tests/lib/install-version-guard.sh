#!/usr/bin/env bash
# Shared guard for #202.
#
# The packaging smoke must validate the branch's own packed tarball, not
# `@latest` from the public registry: on an unpublished branch those differ,
# and a green run would otherwise prove nothing about this tree.
#
# Usage (after sourcing):
#   assert_installed_version_matches <installed_dir> <expected_version>
#
# <installed_dir> is the directory containing the installed package.json
# (e.g. <prefix>/node_modules/@bigknoxy/hashpilot). Exits 0 only when that
# manifest's top-level "version" equals <expected_version>. Missing,
# unreadable, malformed, or version-less manifests fail closed.

assert_installed_version_matches() {
  local installed_dir="${1:-}"
  local expected="${2:-}"
  local manifest="${installed_dir}/package.json"

  if [ -z "$installed_dir" ] || [ -z "$expected" ]; then
    echo "install-version-guard: usage: assert_installed_version_matches <installed_dir> <expected_version>" >&2
    return 2
  fi

  if [ ! -e "$installed_dir" ]; then
    echo "install-version-guard: install directory does not exist: $installed_dir" >&2
    return 1
  fi
  if [ ! -f "$manifest" ]; then
    echo "install-version-guard: no package.json in $installed_dir — nothing was validated" >&2
    return 1
  fi
  if [ ! -r "$manifest" ]; then
    echo "install-version-guard: package.json is unreadable: $manifest" >&2
    return 1
  fi

  local installed
  installed=$(python3 - "$manifest" <<'PY'
import json
import sys

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    print(f"install-version-guard: unreadable package.json ({path}): {exc}", file=sys.stderr)
    sys.exit(1)

version = data.get("version") if isinstance(data, dict) else None
if not isinstance(version, str) or not version.strip():
    print(f"install-version-guard: package.json ({path}) has no string top-level version", file=sys.stderr)
    sys.exit(1)
print(version.strip())
PY
) || return 1

  if [ "$installed" != "$expected" ]; then
    echo "install-version-guard: wrong release — installed ${installed}, branch ${expected}. This install did not come from this branch's packed tarball (likely @latest from the public registry)." >&2
    return 1
  fi

  return 0
}