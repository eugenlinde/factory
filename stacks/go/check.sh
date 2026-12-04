#!/usr/bin/env bash
set -uo pipefail

check=${1:-}
log=$(mktemp "${TMPDIR:-/tmp}/factory-go.XXXXXX")
trap 'rm -f "$log"' EXIT

step() {
  local label=$1
  shift
  if ! "$@" > "$log" 2>&1; then
    echo "FAIL $label"
    tail -n "${TAIL:-30}" "$log"
    exit 1
  fi
}

unformatted() {
  local diff
  diff=$(gofmt -d . 2>&1) || {
    printf '%s\n' "$diff"
    return 1
  }
  [ -z "$diff" ] || {
    printf '%s\n' "$diff"
    return 1
  }
}

case $check in
  test)
    TAIL=60 step "gofmt" unformatted
    step "go vet" go vet ./...
    step "go test" go test ./...
    echo "ok go test"
    ;;
  build)
    step "go build" go build -o /dev/null ./...
    echo "ok go build"
    ;;
  *)
    echo "factory: unknown go check: $check" >&2
    exit 2
    ;;
esac
