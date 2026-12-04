#!/usr/bin/env bash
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

trust() {
  local out status
  out=$("$FACTORY/trust.sh" "$@" 2>&1)
  status=$?
  printf '%s %s\n' "$status" "$(sed -n 's/^trusted=//p' <<< "$out")"
}

echo "trust.sh"
check "the owner may start an agent" "0 yes" "$(trust --event issues --association OWNER)"
check "a collaborator may start an agent" "0 yes" "$(trust --event issue_comment --association COLLABORATOR)"
check "a stranger may not" "1 no" "$(trust --event issue_comment --association NONE)"
check "a contributor may not" "1 no" "$(trust --event issues --association CONTRIBUTOR)"
check "a first-time contributor may not" "1 no" "$(trust --event issues --association FIRST_TIME_CONTRIBUTOR)"
check "an organisation member is not enough" "1 no" "$(trust --event issues --association MEMBER)"
check "a missing association is refused" "1 no" "$(trust --event issues --association '')"
check "lower case is not the owner" "1 no" "$(trust --event issues --association owner)"
check "a manual start passes: it needs write access" "0 yes" "$(trust --event workflow_dispatch --association '')"
check "a review after CI is checked like any other" "1 no" "$(trust --event workflow_run --association NONE)"
check "no event is a usage error" "2 " "$(trust --association OWNER)"
check "a strange event name is a usage error" "2 " "$(trust --event 'issues; rm' --association OWNER)"

echo "config.sh"
# shellcheck disable=SC1091
. "$FACTORY/config.sh"
mkdir -p "$WORK/project/prompts"
export FACTORY_CONFIG="$WORK/project/config"
printf '%s\n' 'open_limit = 3' 'writable_paths=src/ docs/ ../up/ /abs/ a/../b/ .git/ */ ok/' 'open_limit=4' > "$FACTORY_CONFIG"
check "the last line of a key wins, spaces around = allowed" "4" "$(factory_config open_limit)"
check "a missing key gives the default" "x" "$(factory_config nothing x)"
check "a bad key is refused" "2" "$(factory_config 'a;b' > /dev/null 2>&1; echo $?)"
check "unsafe writable paths are dropped" "src/ docs/ ok/" "$(factory_writable_paths)"
check "the open limit comes from the config" "4" "$(factory_open_limit)"
printf '%s\n' 'open_limit=40' > "$FACTORY_CONFIG"
check "an open limit out of range falls back to 2" "2" "$(factory_open_limit)"
rm "$FACTORY_CONFIG"
check "without a config nothing is writable" "" "$(factory_writable_paths)"
check "without a config the open limit is 2" "2" "$(factory_open_limit)"
printf 'core text\n' > "$WORK/core.md"
check "without an add-on the prompt is the core" "core text" "$(factory_prompt implement "$WORK/core.md")"
printf 'project text\n' > "$WORK/project/prompts/implement.md"
check "the project's add-on follows the core" "core text|## This project|project text" "$(factory_prompt implement "$WORK/core.md" | grep . | paste -sd '|' -)"

mkdir -p "$WORK/core/stacks/go" "$WORK/core/stacks/node-web" "$WORK/project/stacks/go"
export FACTORY_CORE="$WORK/core"
: > "$WORK/core/stacks/go/pack.conf"
: > "$WORK/core/stacks/node-web/pack.conf"
printf 'core check\n' > "$WORK/core/stacks/go/check.sh"
printf 'core before\n' > "$WORK/core/stacks/go/before.sh"
printf 'go text\n' > "$WORK/core/stacks/go/implement.md"
printf 'go review\n' > "$WORK/core/stacks/go/review.md"
printf 'stacks=go@backend-go node-web@frontend\n' > "$FACTORY_CONFIG"
check "stacks parse pack and dir" "go backend-go|node-web frontend" "$(factory_stacks | paste -sd '|' -)"
printf 'stacks=go@.\n' > "$FACTORY_CONFIG"
check "a root pack dir is ." "go ." "$(factory_stacks)"
printf 'stacks=go@../etc\n' > "$FACTORY_CONFIG"
check "an unsafe dir is refused" "2" "$(factory_stacks > /dev/null 2>&1; echo $?)"
printf 'stacks=go@a;b\n' > "$FACTORY_CONFIG"
check "a shell metacharacter in a dir is refused" "2" "$(factory_stacks > /dev/null 2>&1; echo $?)"
printf 'stacks=Go@.\n' > "$FACTORY_CONFIG"
check "an unsafe pack name is refused" "2" "$(factory_stacks > /dev/null 2>&1; echo $?)"
printf 'stacks=rust@backend\n' > "$FACTORY_CONFIG"
check "an unknown stack stops" "2|factory: unknown stack rust" "$(out=$(factory_stacks 2>&1); echo "$?|$out")"
printf 'stacks=go@.\n' > "$FACTORY_CONFIG"
check "a project without stacks has none" "" "$(printf '' > "$FACTORY_CONFIG"; factory_stacks)"
printf 'stacks=go@.\n' > "$FACTORY_CONFIG"
printf 'project check\n' > "$WORK/project/stacks/go/check.sh"
check "the project file wins" "$WORK/project/stacks/go/check.sh" "$(factory_pack_file go check.sh)"
check "the core file is the fallback" "$WORK/core/stacks/go/before.sh" "$(factory_pack_file go before.sh)"
: > "$WORK/project/stacks/go/before.sh"
check "an empty project file disables it" "" "$(factory_pack_file go before.sh)"
check "a file in neither place gives nothing" "" "$(factory_pack_file go nothing.sh)"
check "an unsafe file name is refused" "2" "$(factory_pack_file go '../x' > /dev/null 2>&1; echo $?)"
printf 'stacks=go@.\nchecks=go:test python:test e2e go:te;st\n' > "$FACTORY_CONFIG"
check "pack checks need their pack listed" "go:test|e2e" "$(factory_checks | paste -sd '|' -)"
printf 'checks=a;b E2E x:y:z go:\n' > "$FACTORY_CONFIG"
check "malformed checks are dropped" "" "$(factory_checks | paste -sd '|' -)"
printf 'stacks=go@.\n' > "$FACTORY_CONFIG"
check "pack add-ons sit between core and project" "core text|## Stack: go|go text|## This project|project text" "$(factory_prompt implement "$WORK/core.md" | grep . | paste -sd '|' -)"
check "fix uses the pack's implement add-on" "core text|## Stack: go|go text" "$(factory_prompt fix "$WORK/core.md" | grep . | paste -sd '|' -)"
check "review uses the pack's review add-on" "core text|## Stack: go|go review" "$(factory_prompt review "$WORK/core.md" | grep . | paste -sd '|' -)"
check "spec gets no pack add-on" "core text" "$(factory_prompt spec "$WORK/core.md" | grep . | paste -sd '|' -)"
: > "$WORK/project/stacks/go/implement.md"
check "an empty project add-on is skipped" "core text|## This project|project text" "$(factory_prompt implement "$WORK/core.md" | grep . | paste -sd '|' -)"
printf 'stacks=rust@x\n' > "$FACTORY_CONFIG"
check "an unknown stack stops the prompt before any output" "2|" "$(out=$(factory_prompt implement "$WORK/core.md" 2> /dev/null); echo "$?|$out")"
rm "$WORK/project/stacks/go/implement.md"
printf 'node text\n' > "$WORK/core/stacks/node-web/implement.md"
printf 'stacks=node-web@frontend go@.\n' > "$FACTORY_CONFIG"
check "pack add-ons keep the stacks= order" "core text|## Stack: node-web|node text|## Stack: go|go text|## This project|project text" "$(factory_prompt implement "$WORK/core.md" | grep . | paste -sd '|' -)"
unset FACTORY_CORE
check "the core dir defaults to the repo root" "$(dirname "$FACTORY")" "$(factory_core_dir)"
check "FACTORY_CORE overrides the core dir" "/x/core" "$(FACTORY_CORE=/x/core factory_core_dir)"

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
