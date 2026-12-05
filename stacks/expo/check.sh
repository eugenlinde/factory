#!/usr/bin/env bash
set -uo pipefail

check=${1:-}
log=$(mktemp "${TMPDIR:-/tmp}/factory-expo.XXXXXX")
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
    yarn --silent "$@"
  else
    npm run --silent "$@"
  fi
}

case $check in
  types) step types run_script typecheck ;;
  lint) step lint run_script lint ;;
  format) step format run_script format:check ;;
  test) step test run_script test -- --ci --maxWorkers=1 ;;
  *)
    echo "factory: unknown expo check: $check" >&2
    exit 2
    ;;
esac
echo "ok expo $check"
