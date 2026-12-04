#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$(dirname "$HERE")")
pack=${1:-}
[[ $pack =~ ^[a-z][a-z0-9-]{0,29}$ ]] || {
  echo "usage: packs.sh <pack>" >&2
  exit 2
}

PASSED=0
FAILED=0

check() {
  local name=$1 expected=$2 actual=$3
  if [ "$expected" = "$actual" ]; then
    PASSED=$((PASSED + 1))
    echo "  ok   $name"
  else
    FAILED=$((FAILED + 1))
    echo "  FAIL $name: expected '$expected', got '$actual'"
  fi
}

script="$ROOT/stacks/$pack/check.sh"
[ -f "$script" ] && [ -f "$ROOT/stacks/$pack/pack.conf" ] || {
  echo "no pack: $pack" >&2
  exit 1
}

run_check() {
  local dir=$1 name=$2 out status
  out=$(cd "$dir" && bash "$script" "$name" 2>&1)
  status=$?
  printf '%s\n' "$out"
  return "$status"
}

checks=$(sed -n 's/^checks=//p' "$ROOT/stacks/$pack/pack.conf")
read -r -a names <<< "$checks"
for name in "${names[@]}"; do
  run_check "$ROOT/stacks/$pack/fixture/pass" "$name" > /dev/null
  check "$pack:$name passes on fixture/pass" 0 "$?"
done

out=$(run_check "$ROOT/stacks/$pack/fixture/fail" test)
status=$?
failed=0
[ "$status" -ne 0 ] && [ "$status" -ne 2 ] && failed=1
check "$pack:test fails on fixture/fail" 1 "$failed"
said=0
grep -q FAIL <<< "$out" && said=1
check "$pack:test failure output says FAIL" 1 "$said"

run_check "$ROOT/stacks/$pack/fixture/pass" nope > /dev/null 2>&1
check "$pack unknown check exits 2" 2 "$?"

echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
