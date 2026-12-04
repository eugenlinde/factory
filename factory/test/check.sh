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

mkdir -p "$WORK/core/stacks/go" "$WORK/core/stacks/py" "$WORK/repo/backend-go" "$WORK/repo/.factory"
export FACTORY_CORE="$WORK/core"
export FACTORY_CONFIG="$WORK/repo/.factory/config"
: > "$WORK/core/stacks/go/pack.conf"
: > "$WORK/core/stacks/py/pack.conf"
printf '%s\n' 'echo "$PWD $1"' '[ "$1" = test ] || exit 2' > "$WORK/core/stacks/go/check.sh"
printf '%s\n' 'echo "$PWD $1"' > "$WORK/core/stacks/py/check.sh"
printf '%s\n' 'echo "project $1"' > "$WORK/repo/.factory/check.sh"
printf '%s\n' 'stacks=go@backend-go' 'checks=go:test go:lint e2e' > "$FACTORY_CONFIG"

echo "check.sh"
check "a pack check runs in its directory" "0|$WORK/repo/backend-go test" "$(run go:test)"
check "a plain name goes to the project's check.sh" "0|project e2e" "$(run e2e)"
check "an unlisted check is refused" "2|factory: check not allowed: go:build" "$(run go:build)"
check "a pack not in stacks is refused" "2|factory: check not allowed: py:test" "$(run py:test)"
check "a plain name not listed is refused" "2|factory: check not allowed: other" "$(run other)"
check "a shell metacharacter is refused" "2|factory: check not allowed: go:test;rm" "$(run 'go:test;rm')"
check "no argument is refused" "2|factory: check not allowed: " "$(run)"
check "a pack check's own failure passes through" "2|$WORK/repo/backend-go lint" "$(run go:lint)"

printf '%s\n' 'echo before >> "$FACTORY_WORKSPACE/order"' > "$WORK/core/stacks/go/before.sh"
printf '%s\n' 'echo check >> "$FACTORY_WORKSPACE/order"' > "$WORK/core/stacks/go/check.sh"
run go:test > /dev/null
check "before.sh runs first" "before|check" "$(paste -sd '|' - < "$WORK/repo/order")"
check "before.sh output on success is not shown" "0|" "$(printf '%s\n' 'echo noisy' > "$WORK/core/stacks/go/before.sh"; printf '%s\n' ':' > "$WORK/core/stacks/go/check.sh"; run go:test)"

rm -f "$WORK/repo/order"
printf '%s\n' 'echo starting' 'echo "db down"' 'exit 1' > "$WORK/core/stacks/go/before.sh"
printf '%s\n' 'echo ran >> "$FACTORY_WORKSPACE/order"' > "$WORK/core/stacks/go/check.sh"
check "a failing before.sh stops the check" "1|db down" "$(run go:test)"
check "the pack check did not run" "no" "$([ -e "$WORK/repo/order" ] && echo yes || echo no)"
check "the failure names the hook and shows its output" "1|factory: before.sh failed,starting,db down" "$(run_all go:test)"
printf '%s\n' 'seq 1 50' 'exit 1' > "$WORK/core/stacks/go/before.sh"
check "only the last 30 lines of the hook are shown" "31" "$(run_all go:test | tr ',' '\n' | wc -l | tr -d ' ')"

printf '%s\n' 'export X=from-hook' > "$WORK/core/stacks/go/before.sh"
printf '%s\n' 'echo "$X"' > "$WORK/core/stacks/go/check.sh"
check "before.sh exports reach the check" "0|from-hook" "$(run go:test)"
printf '%s\n' 'sleep 30 &' > "$WORK/core/stacks/go/before.sh"
printf '%s\n' 'echo done' > "$WORK/core/stacks/go/check.sh"
SECONDS=0
result=$(run go:test)
elapsed=slow
[ "$SECONDS" -lt 10 ] && elapsed=fast
check "a background daemon in before.sh does not hang the check" "0|done fast" "$result $elapsed"
pkill -f 'sleep 30' 2> /dev/null

mkdir -p "$WORK/repo/.factory/stacks/go"
: > "$WORK/repo/.factory/stacks/go/before.sh"
printf '%s\n' 'echo ok' > "$WORK/core/stacks/go/check.sh"
check "an empty project before.sh is skipped" "0|ok" "$(run go:test)"
rm "$WORK/repo/.factory/stacks/go/before.sh"
rm "$WORK/core/stacks/go/before.sh"

rmdir "$WORK/repo/backend-go"
check "a missing directory fails" "1|factory: no directory backend-go" "$(run go:test)"
mkdir "$WORK/repo/backend-go"

rm "$WORK/core/stacks/go/check.sh"
check "a pack without check.sh fails" "2|factory: pack go has no check.sh" "$(run go:test)"

printf '%s\n' 'stacks=rust@x' 'checks=rust:test' > "$FACTORY_CONFIG"
check "an unknown stack passes its status through" "2|factory: unknown stack rust" "$(run rust:test)"

printf '%s\n' 'checks=e2e' > "$FACTORY_CONFIG"
rm "$WORK/repo/.factory/check.sh"
check "a plain name without project check.sh fails" "2|factory: no project check.sh" "$(run e2e)"

tools() {
  (cd "$WORK/repo" && FACTORY_WORKSPACE="$WORK/repo" "$FACTORY/tools.sh" 2> /dev/null | paste -sd ',' -)
}

mkdir -p "$WORK/core/stacks/gop" "$WORK/core/stacks/nodep" "$WORK/core/stacks/node2" "$WORK/repo/svc-go" "$WORK/repo/web" "$WORK/repo/web2"
printf '%s\n' 'tools=go' 'go_default=1.20' > "$WORK/core/stacks/gop/pack.conf"
printf '%s\n' 'tools=node bogus' 'node_default=22' > "$WORK/core/stacks/nodep/pack.conf"
printf '%s\n' 'tools=node' 'node_default=18' > "$WORK/core/stacks/node2/pack.conf"
printf '%s\n' 'module x' 'go 1.27.4' > "$WORK/repo/svc-go/go.mod"

echo "tools.sh"
printf '%s\n' 'stacks=gop@svc-go nodep@web' > "$FACTORY_CONFIG"
check "go version comes from go.mod" "go=1.27.4,node=22,java=,python=" "$(tools)"
printf '%s\n' 'stacks=gop@svc-go' 'go_version=1.28' >> "$FACTORY_CONFIG"
check "the config overrides go.mod" "go=1.28" "$(tools | cut -d, -f1)"
printf '%s\n' 'stacks=nodep@web' > "$FACTORY_CONFIG"
check "node falls back to pack.conf" "node=22" "$(tools | cut -d, -f2)"
printf '%s\n' 'v20.11.1' 'ignored' > "$WORK/repo/web/.nvmrc"
check "nvmrc wins over the default and loses the v" "node=20.11.1" "$(tools | cut -d, -f2)"
printf '%s\n' 'stacks=gop@svc-go' > "$FACTORY_CONFIG"
printf '%s\n' 'module x' 'go 1.27;rm -rf' > "$WORK/repo/svc-go/go.mod"
check "an unsafe go.mod version falls through to the pack default" "go=1.20" "$(tools | cut -d, -f1)"
printf '%s\n' 'stacks=gop@svc-go' 'go_version=1.2$(x)' > "$FACTORY_CONFIG"
check "an unsafe config version falls through to the pack default" "go=1.20" "$(tools | cut -d, -f1)"
printf '%s\n' 'tools=go' 'go_default=bad;x' > "$WORK/core/stacks/gop/pack.conf"
check "a value invalid everywhere is empty" "go=" "$(tools | cut -d, -f1)"
printf '%s\n' 'tools=go' 'go_default=1.20' > "$WORK/core/stacks/gop/pack.conf"
printf '%s\n' 'stacks=nodep@web' > "$FACTORY_CONFIG"
printf '%s\n' 'lts/*' > "$WORK/repo/web/.nvmrc"
check "an invalid nvmrc falls through to the pack default" "node=22" "$(tools | cut -d, -f2)"
printf '%s\n' '20.11.1   ' > "$WORK/repo/web/.nvmrc"
check "trailing whitespace in a version file is trimmed" "node=20.11.1" "$(tools | cut -d, -f2)"
printf '%s\n' 'stacks=gop@svc-go' > "$FACTORY_CONFIG"
check "no pack, no tool" "python=" "$(tools | cut -d, -f4)"
printf '%s\n' 'stacks=nodep@web node2@web2' > "$FACTORY_CONFIG"
rm "$WORK/repo/web/.nvmrc"
printf '%s\n' '16' > "$WORK/repo/web2/.nvmrc"
check "the first pack wins for a shared tool" "node=22" "$(tools | cut -d, -f2)"
printf '%s\n' 'stacks=nodep@web' 'node_version = 24' > "$FACTORY_CONFIG"
check "spaces around = in config are allowed" "node=24" "$(tools | cut -d, -f2)"
printf '%s\n' 'stacks=nope' > "$FACTORY_CONFIG"
check "an unknown stack exits 2 with no output" "2|" "$(cd "$WORK/repo" && out=$(FACTORY_WORKSPACE="$WORK/repo" "$FACTORY/tools.sh" 2> /dev/null); echo "$?|$out")"
: > "$FACTORY_CONFIG"
check "no stacks prints four empty lines" "go=,node=,java=,python=" "$(tools)"

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
