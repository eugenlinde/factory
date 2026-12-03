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

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
