#!/usr/bin/env bash
# shellcheck disable=SC2016
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
FACTORY=$(dirname "$HERE")
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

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

run() {
  local out status
  out=$(cd "$WORK/repo" && FACTORY_WORKSPACE="$WORK/repo" "$FACTORY/check.sh" "$@" 2>&1)
  status=$?
  printf '%s|%s\n' "$status" "$(tail -n 1 <<< "$out")"
}

run_all() {
  local out status
  out=$(cd "$WORK/repo" && FACTORY_WORKSPACE="$WORK/repo" "$FACTORY/check.sh" "$@" 2>&1)
  status=$?
  printf '%s|%s\n' "$status" "$(paste -sd ',' - <<< "$out")"
}

mkdir -p "$WORK/core/stacks/go" "$WORK/core/stacks/py" "$WORK/repo/backend-go" "$WORK/repo/.factory/stacks/go"
export FACTORY_CORE="$WORK/core"
export FACTORY_CONFIG="$WORK/repo/.factory/config"
printf '%s\n' 'checks=test lint' > "$WORK/core/stacks/go/pack.conf"
printf '%s\n' 'checks=test' > "$WORK/core/stacks/py/pack.conf"
printf '%s\n' 'echo "$PWD $1"' '[ "$1" = test ] || exit 2' > "$WORK/core/stacks/go/check.sh"
printf '%s\n' 'echo "$PWD $1"' > "$WORK/core/stacks/py/check.sh"
printf '%s\n' '#!/usr/bin/env bash' 'if [ "$1" = --list ]; then echo e2e; exit 0; fi' 'echo "project $1"' > "$WORK/repo/.factory/check.sh"
chmod +x "$WORK/repo/.factory/check.sh"
printf '%s\n' 'stacks=go@backend-go' > "$FACTORY_CONFIG"

echo "check.sh"
check "a pack check runs in its directory" "0|$WORK/repo/backend-go test" "$(run go:test)"
check "a plain name goes to the project's check.sh" "0|project e2e" "$(run e2e)"
check "a check its pack does not offer is refused" "2|factory: check not allowed: go:build" "$(run go:build)"
check "a pack not in stacks is refused" "2|factory: check not allowed: py:test" "$(run py:test)"
check "a plain name check.sh --list does not print is refused" "2|factory: check not allowed: other" "$(run other)"
check "--list itself is not a check" "2|factory: check not allowed: --list" "$(run --list)"
check "a shell metacharacter is refused" "2|factory: check not allowed: go:test;rm" "$(run 'go:test;rm')"
check "no argument is refused" "2|factory: check not allowed: " "$(run)"
check "a pack check's own failure passes through" "2|$WORK/repo/backend-go lint" "$(run go:lint)"

printf '%s\n' 'echo before >> "$FACTORY_WORKSPACE/order"' > "$WORK/repo/.factory/stacks/go/before.sh"
printf '%s\n' 'echo check >> "$FACTORY_WORKSPACE/order"' > "$WORK/core/stacks/go/check.sh"
run go:test > /dev/null
check "before.sh runs first" "before|check" "$(paste -sd '|' - < "$WORK/repo/order")"
check "before.sh output on success is not shown" "0|" "$(printf '%s\n' 'echo noisy' > "$WORK/repo/.factory/stacks/go/before.sh"; printf '%s\n' ':' > "$WORK/core/stacks/go/check.sh"; run go:test)"

rm -f "$WORK/repo/order"
printf '%s\n' 'echo starting' 'echo "db down"' 'exit 1' > "$WORK/repo/.factory/stacks/go/before.sh"
printf '%s\n' 'echo ran >> "$FACTORY_WORKSPACE/order"' > "$WORK/core/stacks/go/check.sh"
check "a failing before.sh stops the check" "1|db down" "$(run go:test)"
check "the pack check did not run" "no" "$([ -e "$WORK/repo/order" ] && echo yes || echo no)"
check "the failure names the hook and shows its output" "1|factory: before.sh failed,starting,db down" "$(run_all go:test)"
printf '%s\n' 'seq 1 50' 'exit 1' > "$WORK/repo/.factory/stacks/go/before.sh"
check "only the last 30 lines of the hook are shown" "31" "$(run_all go:test | tr ',' '\n' | wc -l | tr -d ' ')"

printf '%s\n' 'export X=from-hook' > "$WORK/repo/.factory/stacks/go/before.sh"
printf '%s\n' 'echo "$X"' > "$WORK/core/stacks/go/check.sh"
check "before.sh exports reach the check" "0|from-hook" "$(run go:test)"
printf '%s\n' 'sleep 30 &' > "$WORK/repo/.factory/stacks/go/before.sh"
printf '%s\n' 'echo done' > "$WORK/core/stacks/go/check.sh"
SECONDS=0
result=$(run go:test)
elapsed=slow
[ "$SECONDS" -lt 10 ] && elapsed=fast
check "a background daemon in before.sh does not hang the check" "0|done fast" "$result $elapsed"
pkill -f 'sleep 30' 2> /dev/null

: > "$WORK/repo/.factory/stacks/go/before.sh"
printf '%s\n' 'echo ok' > "$WORK/core/stacks/go/check.sh"
check "an empty before.sh is skipped" "0|ok" "$(run go:test)"
printf '%s\n' 'exit 1' > "$WORK/core/stacks/go/before.sh"
printf '%s\n' 'echo project' > "$WORK/repo/.factory/stacks/go/check.sh"
check "a pack's own before.sh and a project's check.sh are not used" "0|ok" "$(run go:test)"
rm "$WORK/repo/.factory/stacks/go/before.sh" "$WORK/core/stacks/go/before.sh" "$WORK/repo/.factory/stacks/go/check.sh"

rmdir "$WORK/repo/backend-go"
check "a missing directory fails" "1|factory: no directory backend-go" "$(run go:test)"
mkdir "$WORK/repo/backend-go"

rm "$WORK/core/stacks/go/check.sh"
check "a pack without check.sh fails" "2|factory: pack go has no check.sh" "$(run go:test)"

printf '%s\n' 'stacks=rust@x' > "$FACTORY_CONFIG"
check "an unknown stack passes its status through" "2|factory: unknown stack rust" "$(run rust:test)"

printf '%s\n' 'stacks=go@backend-go' 'go_version=1.27' > "$FACTORY_CONFIG"
check "an unknown config key stops every check, naming the key" "2|factory: unknown config key go_version in $FACTORY_CONFIG" "$(run e2e)"

: > "$FACTORY_CONFIG"
rm "$WORK/repo/.factory/check.sh"
check "without a project check.sh a plain name is refused" "2|factory: check not allowed: e2e" "$(run e2e)"

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
