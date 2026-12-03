#!/usr/bin/env bash
set -uo pipefail

case "${1:-}" in
  all)
    env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 CI=true npm test > "${TMPDIR:-/tmp}/check.log" 2>&1
    status=$?
    tail -n 60 "${TMPDIR:-/tmp}/check.log"
    exit "$status"
    ;;
  *)
    echo "usage: check.sh all" >&2
    exit 2
    ;;
esac
