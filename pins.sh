#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
found=$(grep -hoE '(eugenlinde/factory/\.github/workflows/[a-z-]+\.yml@|^ +ref: )v[0-9]+\.[0-9]+\.[0-9]+' .github/workflows/*.yml example/.github/workflows/*.yml | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+$' | sort -u)
count=$(grep -c . <<< "$found" || true)
if [ "$count" -ne 1 ]; then
  echo "the workflows pin the core at more than one version: $(tr '\n' ' ' <<< "$found")" >&2
  exit 1
fi
if [ -n "${1:-}" ] && [ "$found" != "$1" ]; then
  echo "the workflows pin $found, not $1" >&2
  exit 1
fi
echo "core pinned at $found"
