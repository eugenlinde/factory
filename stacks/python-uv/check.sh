#!/usr/bin/env bash
set -uo pipefail

check=${1:-}
log=$(mktemp "${TMPDIR:-/tmp}/factory-python-uv.XXXXXX")
trap 'rm -f "$log"' EXIT

step() {
  local label=$1
  shift
  if ! "$@" > "$log" 2>&1; then
    echo "FAIL $label"
    tail -n 40 "$log"
    exit 1
  fi
}

case $check in
  lint) step lint uv run --frozen ruff check ;;
  format) step format uv run --frozen ruff format --check ;;
  test) step test uv run --frozen pytest -q ;;
  *)
    echo "factory: unknown python-uv check: $check" >&2
    exit 2
    ;;
esac
echo "ok python-uv $check"
