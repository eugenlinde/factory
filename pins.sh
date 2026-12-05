#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
found=$(grep -hoE '^  CORE_REF: v[0-9]+\.[0-9]+\.[0-9]+$' example/.forgejo/workflows/*.yml | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+$' | sort -u)
count=$(grep -c . <<< "$found" || true)
if [ "$count" -ne 1 ]; then
  echo "the templates pin the core at more than one version: $(tr '\n' ' ' <<< "$found")" >&2
  exit 1
fi
if [ -n "${1:-}" ] && [ "$found" != "$1" ]; then
  echo "the templates pin $found, not $1" >&2
  exit 1
fi
echo "core pinned at $found"
