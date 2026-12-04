#!/usr/bin/env bash
set -uo pipefail

check=${1:-}
log=$(mktemp "${TMPDIR:-/tmp}/factory-node-web.XXXXXX")
trap 'rm -f "$log"' EXIT

step() {
  local label=$1
  shift
  if ! "$@" > "$log" 2>&1; then
    echo "FAIL $label"
    tail -n 30 "$log"
    exit 1
  fi
}

run_script() {
  if [ -f yarn.lock ]; then
    yarn --silent "$1"
  else
    npm run --silent "$1"
  fi
}

case $check in
  lint | test | build)
    step "$check" run_script "$check"
    echo "ok node-web $check"
    ;;
  *)
    echo "factory: unknown node-web check: $check" >&2
    exit 2
    ;;
esac
