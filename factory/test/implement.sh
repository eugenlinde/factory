#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
export FACTORY_CONFIG="$HERE/project/config"
IMPLEMENT=$(dirname "$HERE")/implement
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

PASSED=0
FAILED=0
CASE=""
CASE_OK=1
STATUS=0
OUTPUT=""

begin() {
  CASE=$1
  CASE_OK=1
  CASE_DIR="$WORK/$RANDOM$RANDOM"
  mkdir -p "$CASE_DIR/out" "$CASE_DIR/api"
  : > "$CASE_DIR/stub.log"
  unset GH_TOKEN GITHUB_TOKEN CLAUDE_CODE_OAUTH_TOKEN STUB_CLAUDE_OUTPUTS STUB_CLAUDE_EXIT
  export STUB_LOG="$CASE_DIR/stub.log" STUB_API_DIR="$CASE_DIR/api"
  export GITHUB_SERVER_URL=https://forge.test FACTORY_TOKEN=token-x
}

run() {
  OUTPUT=$(PATH="$HERE/stubs:$PATH" "$@" 2>&1)
  STATUS=$?
}

fail() {
  CASE_OK=0
  echo "  FAIL [$CASE] $1"
}

end() {
  if [ "$CASE_OK" -eq 1 ]; then
    PASSED=$((PASSED + 1))
    echo "  ok   $CASE"
  else
    FAILED=$((FAILED + 1))
    printf '%s\n' "$OUTPUT" | while IFS= read -r line; do echo "       | $line"; done
  fi
}

expect_status() {
  if [ "$STATUS" -ne "$1" ]; then fail "exit status $STATUS, expected $1"; fi
}

expect_output() {
  if ! printf '%s\n' "$OUTPUT" | grep -qxF -- "$1"; then fail "expected output line: $1"; fi
}

expect_not_in_output() {
  case "$OUTPUT" in
    *"$1"*) fail "output must not contain: $1" ;;
  esac
}

expect_log() {
  if ! grep -qF -- "$1" "$STUB_LOG"; then fail "expected call: $1"; fi
}

expect_no_log() {
  if grep -qF -- "$1" "$STUB_LOG"; then fail "unexpected call: $1"; fi
}

expect_no_calls() {
  if [ -s "$STUB_LOG" ]; then fail "the forge was called: $(head -n 1 "$STUB_LOG")"; fi
}

expect_file_has() {
  if ! grep -qF -- "$2" "$1" 2>/dev/null; then fail "$(basename "$1") lacks: $2"; fi
}

expect_file_lacks() {
  if grep -qF -- "$2" "$1" 2>/dev/null; then fail "$(basename "$1") must not contain: $2"; fi
}

line_of() {
  grep -nF -- "$1" "$STUB_LOG" | head -n 1 | cut -d: -f1
}

expect_order() {
  local first second
  first=$(line_of "$1")
  second=$(line_of "$2")
  if [ -z "$first" ] || [ -z "$second" ] || [ "$first" -ge "$second" ]; then fail "expected '$1' before '$2'"; fi
}

key() {
  printf '%s/%s' "$STUB_API_DIR" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-200)"
}

answer() {
  printf '%s\n' "$2" > "$(key "$1")"
}

fails() {
  : > "$(key "$1")"
  echo 22 > "$(key "$1").exit"
}

body_of() {
  local path
  case $1 in
    "issue comment "*) path="/repos/owner/repo/issues/${1##* }/comments" ;;
    "pr comment "*) path="/repos/owner/repo/issues/${1##* }/comments" ;;
  esac
  grep -F -- "curl POST $path " "$STUB_LOG" | head -n 1 | cut -d' ' -f4- | jq -r '.body // empty' 2> /dev/null
}

label_id() {
  grep -nxF -- "$1" "$HERE/labels.txt" | cut -d: -f1
}

label_off() {
  echo "curl DELETE /repos/owner/repo/issues/$1/labels/$(label_id "$2")"
}

labels_on() {
  local number=$1 name ids=""
  shift
  for name in "$@"; do
    ids+="${ids:+,}$(label_id "$name")"
  done
  echo "curl POST /repos/owner/repo/issues/$number/labels {\"labels\":[$ids]}"
}

ISSUE="GET /repos/owner/repo/issues/7"
EVENTS="GET /repos/owner/repo/issues/7/timeline?limit=50&page=1"
OPEN_PRS="GET /repos/owner/repo/pulls?state=open&limit=50&page=1"

issue() {
  local state=${1:-OPEN} author=${2:-owner} labels=${3:-approved} title=${4-Steps for one day} body=${5-Add GET /api/steps/{date\}.}
  answer "$ISSUE" "$(jq -cn --arg state "$state" --arg author "$author" --arg labels "$labels" --arg title "$title" --arg body "$body" \
    '{number: 7, state: ($state | ascii_downcase), user: {login: $author}, title: $title, body: $body, labels: ($labels | split(",") | map(select(. != "") | {name: .}))}')"
  answer "$OPEN_PRS" '[]'
  events owner
}

label_event() {
  jq -cn --arg kind "$1" --arg login "$2" --arg name "${3:-approved}" '{type: "label", body: (if $kind == "labeled" then "1" else "" end), label: {name: $name}, user: {login: $login}}'
}

events() {
  local login json="[]"
  for login in "$@"; do
    json=$(jq -c --argjson event "$(label_event labeled "$login")" '. + [$event]' <<< "$json")
  done
  answer "$EVENTS" "$json"
}

open_pr() {
  jq -cn --argjson n "$1" --arg repo "${2:-owner/repo}" --arg labels "${3:-factory}" --arg branch "${4:-factory/issue-$1}" \
    '{number: $n, head: {ref: $branch, repo: {full_name: $repo}}, base: {repo: {full_name: "owner/repo"}}, labels: ($labels | split(",") | map({name: .}))}'
}

factory_prs() {
  local item number repo labels list=()
  for item in "$@"; do
    IFS=: read -r number repo labels <<< "$item"
    list+=("$(open_pr "$number" "$repo" "$labels")")
  done
  answer "$OPEN_PRS" "$(printf '%s\n' "${list[@]}" | jq -cs .)"
}

check_issue() {
  run "$IMPLEMENT/check-issue.sh" --repo owner/repo --issue "${1-7}" --out "$CASE_DIR/out"
}

check_label() {
  run "$IMPLEMENT/check-issue.sh" --repo owner/repo --issue 7 --sender "$1" --out "$CASE_DIR/out"
}

echo "check-issue.sh"

begin "the owner's label on the owner's open issue is built"
issue
check_issue
expect_status 0
expect_output "build=yes"
expect_output "branch=factory/issue-7"
expect_file_has "$CASE_DIR/out/spec.md" "Steps for one day"
expect_file_has "$CASE_DIR/out/spec.md" "Add GET /api/steps/{date}."
expect_file_has "$CASE_DIR/out/prompt.md" "Add GET /api/steps/{date}."
expect_file_has "$CASE_DIR/out/prompt.md" "collected after your run"
expect_file_has "$CASE_DIR/out/prompt.md" "Read a file with the Read tool before you edit it"
expect_file_lacks "$CASE_DIR/out/prompt.md" "mcp__"
expect_file_has "$CASE_DIR/out/title.txt" "Steps for one day"
end

begin "a label event sent by the owner builds without reading the history"
issue
events stranger
check_label owner
expect_output "build=yes"
expect_no_log "/timeline"
end

begin "a label event sent by someone else builds nothing and reads nothing"
issue
events owner
check_label stranger
expect_output "build=no"
expect_output "reason=not-owner-label"
expect_no_calls
end

begin "the sender of a label event is compared without regard to case"
issue
check_label OWNER
expect_output "build=yes"
end

begin "a start without a label event reads who added the label: someone else builds nothing"
issue
events stranger
check_issue
expect_status 0
expect_output "build=no"
expect_output "reason=not-owner-label"
expect_log "curl $EVENTS"
if [ -e "$CASE_DIR/out/spec.md" ]; then fail "a spec was written"; fi
end

begin "the newest approved label counts: someone else's after the owner's builds nothing"
issue
events owner stranger
check_issue
expect_output "build=no"
expect_output "reason=not-owner-label"
end

begin "the newest approved label counts: the owner's after someone else's builds"
issue
events stranger owner
check_issue
expect_output "build=yes"
end

begin "no event that added the label builds nothing"
issue
events
check_issue
expect_output "build=no"
expect_output "reason=not-owner-label"
end

begin "events that cannot be read are failed, not built"
issue
fails "$EVENTS"
check_issue
expect_output "build=no"
expect_output "reason=failed"
end

begin "events over several pages are read as one list"
issue
answer "$EVENTS" "$(jq -cn --argjson last "$(label_event labeled stranger)" '[range(49) | {type: "comment", body: "x", user: {login: "stranger"}}] + [$last]')"
answer "GET /repos/owner/repo/issues/7/timeline?limit=50&page=2" "[$(label_event labeled owner),$(label_event labeled stranger bug)]"
check_issue
expect_output "build=yes"
end

begin "a label removed by someone else does not count as adding it"
issue
answer "$EVENTS" "[$(label_event labeled owner),$(label_event unlabeled stranger)]"
check_issue
expect_output "build=yes"
end

begin "the owner's login is compared without regard to case"
issue OPEN Owner
events OWNER
check_issue
expect_output "build=yes"
end

begin "an issue written by someone else is not built"
issue OPEN stranger
check_issue
expect_output "build=no"
expect_output "reason=not-owner-issue"
if [ -e "$CASE_DIR/out/prompt.md" ]; then fail "a prompt was written"; fi
end

begin "an issue the factory bot wrote is built once the owner approves it"
issue OPEN factory
check_issue
expect_output "build=yes"
end

begin "a closed issue is not built"
issue CLOSED
check_issue
expect_output "build=no"
expect_output "reason=closed"
end

begin "an issue without the approved label is not built"
issue OPEN owner "bug,enhancement"
check_issue
expect_output "build=no"
expect_output "reason=no-label"
end

begin "an open factory pull request for the issue stops a second build"
issue
answer "$OPEN_PRS" "[$(open_pr 41 owner/repo factory factory/issue-7)]"
check_issue
expect_output "build=no"
expect_output "reason=pr-open"
expect_output "pr=41"
expect_log "curl $OPEN_PRS"
end

begin "a pull request from a fork with the same branch name does not stop a build"
issue
answer "$OPEN_PRS" "[$(open_pr 55 fork/repo factory factory/issue-7)]"
check_issue
expect_output "build=yes"
end

begin "of a fork's and an own pull request the own one is named"
issue
answer "$OPEN_PRS" "[$(open_pr 55 fork/repo factory factory/issue-7),$(open_pr 41 owner/repo factory factory/issue-7)]"
check_issue
expect_output "reason=pr-open"
expect_output "pr=41"
end

begin "two open factory pull requests put the issue in line"
issue
factory_prs 12 14
check_issue
expect_status 0
expect_output "build=no"
expect_output "reason=full"
expect_output "open=12 14"
if [ -e "$CASE_DIR/out/prompt.md" ]; then fail "a prompt was written"; fi
end

begin "the line holds two, whatever the config once said"
printf '%s\n' 'writable_paths=src/' > "$CASE_DIR/config"
issue
factory_prs 12 14
FACTORY_CONFIG="$CASE_DIR/config" check_issue
expect_output "reason=full"
end

begin "a config with a removed key stops the check before the forge is called"
printf '%s\n' 'writable_paths=src/' 'protected_paths=^infra/' > "$CASE_DIR/config"
issue
FACTORY_CONFIG="$CASE_DIR/config" check_issue
expect_status 2
expect_no_calls
end

begin "one open factory pull request leaves a free slot"
issue
factory_prs 12
check_issue
expect_output "build=yes"
end

begin "pull requests from forks take no slot"
issue
factory_prs 12 14:other/repo
check_issue
expect_output "build=yes"
end

begin "pull requests outside the factory take no slot"
issue
factory_prs 12 14:owner/repo:enhancement
check_issue
expect_output "build=yes"
end

begin "open pull requests over several pages are counted together"
issue
answer "$OPEN_PRS" "$( (open_pr 12; for n in $(seq 100 148); do open_pr "$n" owner/repo enhancement; done) | jq -cs .)"
answer "GET /repos/owner/repo/pulls?state=open&limit=50&page=2" "[$(open_pr 14)]"
check_issue
expect_output "reason=full"
expect_output "open=12 14"
end

begin "the issue's own open pull request is named before a full line"
issue
answer "$OPEN_PRS" "[$(open_pr 41 owner/repo factory factory/issue-7),$(open_pr 14)]"
check_issue
expect_output "reason=pr-open"
expect_output "pr=41"
end

begin "an open pull request list whose second page the forge refuses is failed, not built"
issue
answer "$OPEN_PRS" "$(for n in $(seq 100 149); do open_pr "$n" owner/repo enhancement; done | jq -cs .)"
fails "GET /repos/owner/repo/pulls?state=open&limit=50&page=2"
check_issue
expect_output "build=no"
expect_output "reason=failed"
end

begin "a factory pull request list that cannot be read is failed, not built"
issue
answer "$OPEN_PRS" 'not json'
check_issue
expect_output "build=no"
expect_output "reason=failed"
end

begin "an issue that cannot be read is failed, not built"
issue
fails "$ISSUE"
check_issue
expect_status 0
expect_output "build=no"
expect_output "reason=failed"
end

begin "a pull request list that cannot be read is failed, not built"
issue
fails "$OPEN_PRS"
check_issue
expect_output "build=no"
expect_output "reason=failed"
end

begin "an answer that is not JSON is failed"
issue
answer "$ISSUE" 'not json'
check_issue
expect_output "reason=failed"
end

begin "an issue with no title is not built"
issue OPEN owner approved "   "
check_issue
expect_output "build=no"
expect_output "reason=empty-spec"
end

begin "an issue with a title and no text is built from the title"
answer "$ISSUE" '{"number": 7, "state": "open", "user": {"login": "owner"}, "title": "Only a title", "body": null, "labels": [{"name": "approved"}]}'
answer "$OPEN_PRS" '[]'
events owner
check_issue
expect_output "build=yes"
expect_file_has "$CASE_DIR/out/spec.md" "Only a title"
expect_file_lacks "$CASE_DIR/out/spec.md" "null"
end

begin "the spec's text is copied, never run"
# shellcheck disable=SC2016
issue OPEN owner approved 'Title $(touch '"$CASE_DIR"'/ran-title)' 'Body `touch '"$CASE_DIR"'/ran-body` $(touch '"$CASE_DIR"'/ran-body2)'
check_issue
expect_output "build=yes"
if [ -e "$CASE_DIR/ran-title" ] || [ -e "$CASE_DIR/ran-body" ] || [ -e "$CASE_DIR/ran-body2" ]; then fail "text from the issue was executed"; fi
# shellcheck disable=SC2016
expect_file_has "$CASE_DIR/out/spec.md" '$(touch'
end

begin "the title for the pull request is one line of at most 200 characters"
issue OPEN owner approved "$(printf 'First line\nsecond line %0300d' 0)"
check_issue
expect_output "build=yes"
if [ "$(wc -l < "$CASE_DIR/out/title.txt" | tr -d ' ')" -gt 1 ]; then fail "the title has more than one line"; fi
if [ "$(wc -c < "$CASE_DIR/out/title.txt" | tr -d ' ')" -gt 201 ]; then fail "the title is longer than 200 characters"; fi
end

for NUMBER in "7;id" "0" "" "-1" "07" "12345678"; do
  begin "refused issue number: '$NUMBER'"
  issue
  check_issue "$NUMBER"
  expect_status 2
  expect_no_calls
  end
done

begin "a repository name that is not owner/name is refused"
issue
run "$IMPLEMENT/check-issue.sh" --repo "owner" --issue 7 --out "$CASE_DIR/out"
expect_status 2
expect_no_calls
end

echo "open-pr.sh"

BOT="factory <factory@forgejo.invalid>"

forge_ready() {
  local remote="$CASE_DIR/server/owner/repo.git"
  export GITHUB_SERVER_URL="file://$CASE_DIR/server"
  git init -q --bare "$remote"
  git init -q -b main "$CASE_DIR/code"
  printf 'hello\n' > "$CASE_DIR/code/README.md"
  git -C "$CASE_DIR/code" add README.md
  git -C "$CASE_DIR/code" -c user.name=dev -c user.email=dev@example.com -c commit.gpgsign=false commit -q -m "first"
  MAIN_SHA=$(git -C "$CASE_DIR/code" rev-parse HEAD)
  answer "GET /repos/owner/repo/branches/main" "{\"name\": \"main\", \"commit\": {\"id\": \"$MAIN_SHA\"}}"
  fails "GET /repos/owner/repo/branches/factory/issue-7"
  answer "POST /repos/owner/repo/pulls" '{"number": 41, "html_url": "https://forge.test/owner/repo/pulls/41"}'
  printf 'Steps for one day\n' > "$CASE_DIR/out/title.txt"
}

leftover_branch() {
  answer "GET /repos/owner/repo/branches/factory/issue-7" '{"name": "factory/issue-7", "commit": {"id": "4444444444444444444444444444444444444444"}}'
  rm "$(key "GET /repos/owner/repo/branches/factory/issue-7").exit"
}

pushed() {
  git -C "$CASE_DIR/server/owner/repo.git" log -1 --format="$1" refs/heads/factory/issue-7 2> /dev/null
}

open_pr_run() {
  run "$IMPLEMENT/open-pr.sh" --repo owner/repo --issue "${1-7}" --title-file "$CASE_DIR/out/title.txt" --code "$CASE_DIR/code"
}

begin "an empty commit on main by the factory is pushed as the branch, then the pull request"
forge_ready
open_pr_run
expect_status 0
expect_output "pr=41"
expect_output "branch=factory/issue-7"
if [ "$(pushed '%P')" != "$MAIN_SHA" ]; then fail "the branch does not start from main"; fi
if [ "$(pushed '%T')" != "$(git -C "$CASE_DIR/code" rev-parse "$MAIN_SHA^{tree}")" ]; then fail "the first commit is not empty"; fi
if [ "$(pushed '%an <%ae>')" != "$BOT" ] || [ "$(pushed '%cn <%ce>')" != "$BOT" ]; then fail "the first commit is not the factory's: $(pushed '%an <%ae> %cn <%ce>')"; fi
if [ "$(pushed '%s')" != "factory: start of issue 7" ]; then fail "the first commit's message is $(pushed '%s')"; fi
CREATE=$(grep -F 'curl POST /repos/owner/repo/pulls ' "$STUB_LOG" | cut -d' ' -f4-)
if [ "$(jq -r '[.head, .base, .title] | join("|")' <<< "$CREATE")" != "factory/issue-7|main|Steps for one day" ]; then fail "the pull request is not asked for as expected: $CREATE"; fi
case "$(jq -r .body <<< "$CREATE")" in "Closes #7"*) ;; *) fail "the pull request does not close the issue" ;; esac
expect_log "$(labels_on 41 factory building review-round-1)"
expect_order "curl POST /repos/owner/repo/pulls " "/issues/41/labels"
expect_no_log "DELETE"
end

begin "a leftover branch that cannot be removed stops everything"
forge_ready
leftover_branch
fails "DELETE /repos/owner/repo/branches/factory/issue-7"
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
if [ -n "$(pushed '%H')" ]; then fail "a branch was pushed"; fi
expect_no_log "POST /repos/owner/repo/pulls"
end

begin "when the branch cannot be pushed no pull request is opened"
forge_ready
rm -rf "$CASE_DIR/server"
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_no_log "POST /repos/owner/repo/pulls"
end

begin "when the labels cannot be set the branch is removed, which closes the pull request"
forge_ready
fails "POST /repos/owner/repo/issues/41/labels"
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_not_in_output "pr="
end

begin "a branch left over from a closed pull request is replaced"
forge_ready
leftover_branch
open_pr_run
expect_status 0
expect_output "pr=41"
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_order "curl DELETE /repos/owner/repo/branches/factory/issue-7" "curl POST /repos/owner/repo/pulls "
if [ "$(pushed '%P')" != "$MAIN_SHA" ]; then fail "the branch was not pushed"; fi
end

begin "when the commit cannot be made nothing is pushed and no pull request is opened"
forge_ready
touch "$CASE_DIR/code/.git/index.lock"
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
if [ -n "$(pushed '%H')" ]; then fail "a branch was pushed"; fi
expect_no_log "POST /repos/owner/repo/pulls"
end

begin "when the pull request cannot be opened the new branch is removed"
forge_ready
fails "POST /repos/owner/repo/pulls"
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_not_in_output "pr="
end

begin "an answer without a pull request number is an error"
forge_ready
answer "POST /repos/owner/repo/pulls" '{"number": "41; id"}'
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_not_in_output "pr="
end

begin "main's commit id must look like one"
forge_ready
answer "GET /repos/owner/repo/branches/main" '{"name": "main", "commit": {"id": "main; id"}}'
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
if [ -n "$(pushed '%H')" ]; then fail "a branch was pushed"; fi
if [ "$(git -C "$CASE_DIR/code" rev-parse HEAD)" != "$MAIN_SHA" ]; then fail "a commit was made"; fi
end

begin "a checkout that is not main's newest commit is refused"
forge_ready
answer "GET /repos/owner/repo/branches/main" '{"name": "main", "commit": {"id": "5555555555555555555555555555555555555555"}}'
open_pr_run
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
if [ -n "$(pushed '%H')" ]; then fail "a branch was pushed"; fi
expect_no_log "DELETE"
end

begin "a missing title file is refused before the forge is called"
forge_ready
rm "$CASE_DIR/out/title.txt"
open_pr_run
expect_status 2
expect_no_calls
end

begin "a missing checkout is refused before the forge is called"
forge_ready
run "$IMPLEMENT/open-pr.sh" --repo owner/repo --issue 7 --title-file "$CASE_DIR/out/title.txt"
expect_status 2
expect_no_calls
end

echo "check-branch.sh"

compare() {
  local files=()
  local entry
  for entry in "$@"; do
    files+=("$(jq -cn --arg name "${entry%%<-*}" --arg previous "$([ "$entry" != "${entry%%<-*}" ] && echo "${entry#*<-}")" \
      '{filename: $name, status: "modified"} + (if $previous != "" then {previous_filename: $previous, status: "renamed"} else {} end)')")
  done
  if [ ${#files[@]} -eq 0 ]; then
    answer "$COMPARE" '{"commits": [{"sha": "1111111111111111111111111111111111111111"}], "files": []}'
  else
    answer "$COMPARE" "$(printf '%s\n' "${files[@]}" | jq -cs '{commits: [{sha: "2222222222222222222222222222222222222222"}, {sha: "1111111111111111111111111111111111111111"}], files: .}')"
  fi
  answer "GET /repos/owner/repo/pulls/main/factory/issue-7" '{"number": 41}'
  branch_diff 'diff --git a/x b/x\n+ordinary line\n'
  commit_diffs 'diff --git a/x b/x\n+ordinary line\n'
  answer "$PULL" '{"number": 41, "state": "open"}'
}

COMPARE="GET /repos/owner/repo/compare/main...factory/issue-7"
PULL="GET /repos/owner/repo/pulls/41"

branch_diff() {
  printf '%b' "$1" > "$(key "GET /repos/owner/repo/pulls/41.diff")"
}

commit_diffs() {
  local sha
  for sha in 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222; do
    printf '%b' "$1" > "$(key "GET /repos/owner/repo/git/commits/$sha.diff")"
  done
}

newest_commit() {
  answer "$COMPARE" "$(jq -c --arg parent "$1" --arg email "$2" '.commits[0] += {parents: [{sha: $parent}], commit: {author: {email: $email}}}' "$(key "$COMPARE")")"
}

listed_files() {
  answer "$COMPARE" "$1"
  answer "GET /repos/owner/repo/pulls/main/factory/issue-7" '{"number": 41}'
  branch_diff '+x\n'
  answer "$PULL" '{"number": 41, "state": "open"}'
}

check_branch() {
  run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch "${1-factory/issue-7}" --pr "${2-41}" --out "$CASE_DIR/out"
}

begin "a change inside the allowed places is ok"
compare "src/main/java/A.java" "src/test/java/ATest.java" "frontend/src/App.tsx" "frontend/e2e/a.spec.ts" "http/steps.http" "docs/a/b.md"
check_branch
expect_status 0
expect_output "result=ok"
expect_output "files=6"
expect_log "curl $COMPARE"
end

begin "a fix that committed nothing leaves the branch unchanged"
compare "src/main/java/A.java"
run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch factory/issue-7 --pr 41 --out "$CASE_DIR/out" \
  --before 2222222222222222222222222222222222222222
expect_status 0
expect_output "result=unchanged"
end

begin "a fix that landed on another commit than the one it started from is not trusted"
compare "src/main/java/A.java"
newest_commit 3333333333333333333333333333333333333333 factory@forgejo.invalid
run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch factory/issue-7 --pr 41 --out "$CASE_DIR/out" \
  --before 1111111111111111111111111111111111111111
expect_status 0
expect_output "result=moved"
end

begin "a newest commit by someone else after a fix is not trusted"
compare "src/main/java/A.java"
newest_commit 1111111111111111111111111111111111111111 owner@example.com
run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch factory/issue-7 --pr 41 --out "$CASE_DIR/out" \
  --before 1111111111111111111111111111111111111111
expect_status 0
expect_output "result=moved"
end

begin "a fix that committed something is checked as usual"
compare "src/main/java/A.java" "infra/deploy.sh"
newest_commit 1111111111111111111111111111111111111111 factory@forgejo.invalid
run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch factory/issue-7 --pr 41 --out "$CASE_DIR/out" \
  --before 1111111111111111111111111111111111111111
expect_status 0
expect_output "result=outside"
end

begin "an unchanged branch whose pull request was closed is closed"
compare "src/main/java/A.java"
answer "$PULL" '{"number": 41, "state": "closed"}'
run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch factory/issue-7 --pr 41 --out "$CASE_DIR/out" \
  --before 2222222222222222222222222222222222222222
expect_output "result=closed"
end

begin "a malformed commit before the fix is refused"
compare "src/main/java/A.java"
run "$IMPLEMENT/check-branch.sh" --repo owner/repo --branch factory/issue-7 --pr 41 --out "$CASE_DIR/out" --before main
expect_status 2
end

begin "a branch with no changed file is empty"
compare
check_branch
expect_output "result=empty"
expect_output "files=0"
end

for OUTSIDE in ".github/workflows/ci.yml" "infra/deploy.sh" "factory/gate.sh" "CLAUDE.md" ".claude/settings.json" ".claude/NOTES.md" \
  "frontend/package.json" "frontend/package-lock.json" "frontend/vite.config.ts" "gradlew" "gradle/wrapper/gradle-wrapper.properties" \
  "settings.gradle" "docker-compose.yml" "README.md" "src/../infra/deploy.sh" "srcx/A.java" "docs" "src" "frontend/srcs/a.ts" "/src/a" "build.gradle.kts" \
  "build.gradle" "src/CLAUDE.md" "docs/CLAUDE.md" "docs/sub/claude.md" "src/.claude/skills/x/SKILL.md" "src/main/resources/.mcp.json" "docs/.github/workflows/x.yml" "src/.git/config" "src/AGENTS.md" ".forgejo/workflows/x.yml" "src/.forgejo/x.yml" "src/.factory/check.sh"; do
  begin "outside the allowed places: $OUTSIDE"
  compare "src/main/java/A.java" "$OUTSIDE"
  check_branch
  expect_output "result=outside"
  expect_file_has "$CASE_DIR/out/outside.txt" "$OUTSIDE"
  expect_file_lacks "$CASE_DIR/out/outside.txt" "src/main/java/A.java"
  end
done

begin "a file moved out of a forbidden place counts as outside"
compare "src/deploy.sh<-infra/deploy.sh"
check_branch
expect_output "result=outside"
expect_file_has "$CASE_DIR/out/outside.txt" "infra/deploy.sh"
end

begin "a file name with a line break in it cannot pass as two allowed names"
listed_files "$(jq -cn '{commits: [{sha: "a"}, {sha: "b"}], files: [{filename: "infra/x\nsrc/evil.sh", status: "added"}]}')"
check_branch
expect_output "result=outside"
if [ "$(wc -l < "$CASE_DIR/out/outside.txt" | tr -d ' ')" -ne 1 ]; then fail "the name was split over lines"; fi
end

begin "a file name with a line break in it is outside even under an allowed place"
listed_files "$(jq -cn '{commits: [{sha: "a"}, {sha: "b"}], files: [{filename: "src/a\nb.java", status: "added"}]}')"
check_branch
expect_output "result=outside"
end

begin "the project's config decides which places are writable"
printf '%s\n' 'writable_paths=docs/' > "$CASE_DIR/config"
compare "docs/a.md" "src/main/java/A.java"
FACTORY_CONFIG="$CASE_DIR/config" check_branch
expect_output "result=outside"
expect_file_has "$CASE_DIR/out/outside.txt" "src/main/java/A.java"
expect_file_lacks "$CASE_DIR/out/outside.txt" "docs/a.md"
end

begin "without writable places in the config every file is outside"
: > "$CASE_DIR/config"
compare "docs/a.md"
FACTORY_CONFIG="$CASE_DIR/config" check_branch
expect_output "result=outside"
expect_file_has "$CASE_DIR/out/outside.txt" "docs/a.md"
end

begin "a pull request closed while the agent worked is reported as closed"
compare "src/main/java/A.java"
answer "$PULL" '{"number": 41, "state": "closed"}'
check_branch
expect_output "result=closed"
end

begin "a pull request whose state cannot be read is failed"
compare "src/main/java/A.java"
fails "$PULL"
check_branch
expect_output "result=failed"
end

begin "the token in a commit that a later commit took out again is still found"
compare "src/main/java/A.java"
printf '+String key = "claude-secret-value";\n' > "$(key "GET /repos/owner/repo/git/commits/1111111111111111111111111111111111111111.diff")"
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=token"
expect_log "curl GET /repos/owner/repo/git/commits/1111111111111111111111111111111111111111.diff"
end

begin "a commit that cannot be read is failed, not ok"
compare "src/main/java/A.java"
fails "GET /repos/owner/repo/git/commits/2222222222222222222222222222222222222222.diff"
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=failed"
end

for BROKEN in $'claude-secret\n-value' $'claude-secret-value\n\n' "claude secret"; do
  begin "a token with a space or line break in it is failed, never a false alarm ($(printf '%s' "$BROKEN" | tr -d 'a-z-' | od -An -c | tr -d ' '))"
  compare
  export CLAUDE_CODE_OAUTH_TOKEN="$BROKEN"
  check_branch
  expect_output "result=failed"
  end
done

begin "more commits than can be read one by one is not ok"
listed_files "$(jq -cn '{commits: [range(0; 60) | {sha: ("c" + (. | tostring))}], files: [{filename: "src/A.java", status: "added"}]}')"
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=too-many"
end

begin "the Claude token's text in the change is found, and not repeated"
compare "src/main/java/A.java"
branch_diff 'diff --git a/src/A b/src/A\n+String key = "claude-secret-value";\n'
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=token"
expect_not_in_output "claude-secret-value"
end

begin "the token in a commit message alone is found"
compare "src/main/java/A.java"
answer "$COMPARE" "$(jq -c '.commits[1].commit = {message: "fix: use claude-secret-value"}' "$(key "$COMPARE")")"
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=token"
expect_not_in_output "claude-secret-value"
end

begin "the token is looked for before the places"
compare ".github/workflows/ci.yml"
branch_diff '+claude-secret-value\n'
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=token"
end

begin "without a token to look for the change is judged by its places"
compare "src/main/java/A.java"
check_branch
expect_output "result=ok"
end

begin "a comparison that cannot be read is failed"
compare "src/main/java/A.java"
fails "$COMPARE"
check_branch
expect_status 0
expect_output "result=failed"
end

begin "a diff that cannot be read is failed, not ok"
compare "src/main/java/A.java"
fails "GET /repos/owner/repo/pulls/41.diff"
export CLAUDE_CODE_OAUTH_TOKEN="claude-secret-value"
check_branch
expect_output "result=failed"
end

begin "three hundred files is more than the forge lists and is not ok"
listed_files "$(jq -cn '{commits: [{sha: "a"}, {sha: "b"}], files: [range(0; 300) | {filename: ("src/F" + (. | tostring) + ".java"), status: "added"}]}')"
check_branch
expect_output "result=too-many"
end

for BRANCH in "main" "factory/issue-7; id" "factory/issue-" "factory/issue-07" "probe/x" ""; do
  begin "refused branch name: '$BRANCH'"
  compare "src/main/java/A.java"
  check_branch "$BRANCH"
  expect_status 2
  expect_no_calls
  end
done

for NUMBER in "0" "41; id" ""; do
  begin "refused pull request number: '$NUMBER'"
  compare "src/main/java/A.java"
  check_branch factory/issue-7 "$NUMBER"
  expect_status 2
  expect_no_calls
  end
done

echo "agent.sh"

stream() {
  printf '%s\n' '{"type":"system","subtype":"init"}' \
    "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":$1,\"num_turns\":3,\"duration_ms\":5000,\"total_cost_usd\":0.1,\"permission_denials\":[]}" > "$CASE_DIR/stream.jsonl"
  export STUB_CLAUDE_OUTPUTS="$CASE_DIR/stream.jsonl" STUB_CLAUDE_COUNT="$CASE_DIR/claude-count"
}

agent_run() {
  mkdir -p "$CASE_DIR/code"
  printf 'Build it.\n' > "$CASE_DIR/prompt.md"
  printf '%s\n' 'writable_paths=src/ docs/' 'stacks=go@.' > "$CASE_DIR/config"
  run env FACTORY_CONFIG="$CASE_DIR/config" FACTORY_CORE="$(dirname "$(dirname "$HERE")")" AGENT_KEEP_ENV="STUB_LOG STUB_CLAUDE_OUTPUTS STUB_CLAUDE_COUNT STUB_CLAUDE_EXIT STUB_CLAUDE_STDERR" \
    "$IMPLEMENT/agent.sh" --role "${1:-implement}" --prompt "$CASE_DIR/prompt.md" --code "$CASE_DIR/code" --out "$CASE_DIR/out"
}

begin "the agent runs on the CLI with the role's model, its places and its checks, and nothing more"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret
agent_run implement
expect_status 0
expect_output "outcome=success"
expect_output "turns=3"
ROOT="/$(cd "$CASE_DIR/code" && pwd -P)"
for ARGUMENT in -p --model claude-sonnet-5-5 --tools Read,Grep,Glob,Edit,Write,Bash \
  --allowedTools "Edit($ROOT/src/**),Write($ROOT/src/**),Edit($ROOT/docs/**),Write($ROOT/docs/**),Bash(factory-check go:test),Bash(factory-check go:build)" \
  --disallowedTools "Read($ROOT/.git/**),Edit($ROOT/.git/**),Write($ROOT/.git/**)" --permission-mode dontAsk --max-budget-usd 10 \
  --output-format stream-json --verbose; do
  if ! grep -qxF -- "claude-arg: $ARGUMENT" "$STUB_LOG"; then fail "argument missing: $ARGUMENT"; fi
done
if grep -qE '^claude-arg: (bypassPermissions|acceptEdits|--dangerously-skip-permissions)$' "$STUB_LOG"; then fail "the agent was given a free hand"; fi
expect_log "claude-cwd: code"
if ! cmp -s "$CASE_DIR/stream.jsonl" "$CASE_DIR/out/run.jsonl"; then fail "the stream was not kept"; fi
end

begin "the places the agent may write are named from the root of the disk, so a cd in the agent's shell does not move them"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret
agent_run fix
RULES=$(grep -A1 -xF -- "claude-arg: --allowedTools" "$STUB_LOG" | tail -n 1; grep -A1 -xF -- "claude-arg: --disallowedTools" "$STUB_LOG" | tail -n 1)
case "$RULES" in *"(./"* | *"(src/"* | *"(docs/"* | *"(.git/"*) fail "a rule depends on the directory the agent is in: $RULES" ;; esac
if [ "$(grep -oE '(Edit|Write|Read)\([^)]*\)' <<< "$RULES" | grep -vcE '^(Edit|Write|Read)\(//')" != 0 ]; then fail "a file rule does not start at the root of the disk: $RULES"; fi
end

begin "a checkout whose path could break a rule is refused"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret
mkdir -p "$CASE_DIR/co de),Write(" "$CASE_DIR/code"
printf 'Build it.\n' > "$CASE_DIR/prompt.md"
printf '%s\n' 'writable_paths=src/' 'stacks=go@.' > "$CASE_DIR/config"
run env FACTORY_CONFIG="$CASE_DIR/config" FACTORY_CORE="$(dirname "$(dirname "$HERE")")" AGENT_KEEP_ENV="STUB_LOG STUB_CLAUDE_OUTPUTS STUB_CLAUDE_COUNT" \
  "$IMPLEMENT/agent.sh" --role fix --prompt "$CASE_DIR/prompt.md" --code "$CASE_DIR/co de),Write(" --out "$CASE_DIR/out"
expect_status 2
expect_no_log "claude-arg"
end

begin "the agent's environment holds the Claude token and no forge token"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret FACTORY_TOKEN=bot-secret GH_TOKEN=gh-secret
agent_run fix
ENVIRONMENT=$(sed -n 's/^claude-env: //p' "$STUB_LOG" | head -n 1)
for NAME in FACTORY_TOKEN GH_TOKEN GITHUB_TOKEN; do
  case " $ENVIRONMENT " in *" $NAME "*) fail "$NAME reached the agent" ;; esac
done
case " $ENVIRONMENT " in *" CLAUDE_CODE_OAUTH_TOKEN "*) ;; *) fail "the Claude token did not reach the agent" ;; esac
expect_log "claude-arg: claude-sonnet-5-5"
expect_not_in_output "claude-secret"
end

begin "a run that reports an error is a failure"
stream true
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret
agent_run
expect_status 0
expect_output "outcome=failure"
end

begin "a run that exits non-zero is a failure"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret STUB_CLAUDE_EXIT=1
agent_run
expect_output "outcome=failure"
unset STUB_CLAUDE_EXIT
end

begin "a token with a line break in it does not start the agent"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=$'claude\nsecret'
agent_run
expect_output "outcome=failure"
expect_no_log "claude-arg"
end

begin "relative paths from the job's workspace reach the agent: the prompt is its input"
stream false
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret STUB_CLAUDE_STDIN=1
mkdir -p "$CASE_DIR/code"
printf 'Build it.\n' > "$CASE_DIR/prompt.md"
printf '%s\n' 'writable_paths=src/' 'stacks=go@.' > "$CASE_DIR/config"
(cd "$CASE_DIR" && run env FACTORY_CONFIG="$CASE_DIR/config" FACTORY_CORE="$(dirname "$(dirname "$HERE")")" AGENT_KEEP_ENV="STUB_LOG STUB_CLAUDE_OUTPUTS STUB_CLAUDE_COUNT STUB_CLAUDE_STDIN" \
  "$IMPLEMENT/agent.sh" --role implement --prompt prompt.md --code code --out run
  printf '%s\n' "$OUTPUT" > "$CASE_DIR/output.txt")
OUTPUT=$(cat "$CASE_DIR/output.txt")
expect_output "outcome=success"
expect_log "claude-stdin: Build it."
if [ ! -s "$CASE_DIR/run/run.jsonl" ]; then fail "the stream was not kept in the relative out folder"; fi
unset STUB_CLAUDE_STDIN
end

begin "a failed run shows the CLI's error in the job log, without the token"
stream true
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret STUB_CLAUDE_EXIT=1 STUB_CLAUDE_STDERR="Error: something broke"
agent_run
expect_output "outcome=failure"
case "$OUTPUT" in *"Error: something broke"*) ;; *) fail "the CLI's error is not in the log" ;; esac
expect_not_in_output "claude-secret"
unset STUB_CLAUDE_EXIT STUB_CLAUDE_STDERR
end

begin "an unknown role is refused"
stream false
agent_run boss
expect_status 2
expect_no_log "claude-arg"
end

echo "run-numbers.sh"

begin "the numbers of a run and the tools it called, from the CLI's stream of events"
cat > "$CASE_DIR/run.jsonl" <<'JSON'
{"type":"system","subtype":"init","session_id":"s1","tools":["Read","Grep","Glob","Edit","Write","Bash"],"model":"claude-sonnet-5-5","permissionMode":"dontAsk"}
{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"x"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/A.java"}}]},"session_id":"s1"}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"class A {}"}]},"session_id":"s1"}
{"type":"assistant","message":{"id":"m2","role":"assistant","content":[{"type":"tool_use","id":"t2","name":"Edit","input":{"file_path":"src/A.java"}},{"type":"tool_use","id":"t3","name":"Bash","input":{"command":"factory-check go:test"}}]},"session_id":"s1"}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"ok"},{"type":"tool_result","tool_use_id":"t3","content":"PASS"}]},"session_id":"s1"}
{"type":"assistant","message":{"id":"m3","role":"assistant","content":[{"type":"tool_use","id":"t4","name":"Read","input":{"file_path":"src/B.java"}}]},"session_id":"s1"}
{"type":"result","subtype":"success","is_error":false,"duration_ms":93400,"duration_api_ms":80000,"num_turns":14,"result":"Done.","session_id":"s1","total_cost_usd":0.4179,"usage":{"input_tokens":10,"output_tokens":20},"permission_denials":[{"tool_name":"Bash","tool_use_id":"t9","tool_input":{"command":"git push"}},{"tool_name":"Write","tool_use_id":"t10","tool_input":{"file_path":".github/x"}}]}
JSON
run "$IMPLEMENT/run-numbers.sh" "$CASE_DIR/run.jsonl"
expect_status 0
expect_output "turns=14"
expect_output "seconds=93"
expect_output "cost=0.42"
expect_output "denials=2"
expect_output "tools=Bash_gotest.1,Edit.1,Read.2"
expect_output "refused=Bash:git,Write:.github/x"
expect_output "said=RG9uZS4="
end

begin "refused calls are named by tool and by path inside the checkout, and the agent's last words are kept"
cat > "$CASE_DIR/refused.jsonl" <<'JSON'
{"type":"result","is_error":false,"num_turns":21,"result":"The Edit tool was denied.\nNothing changed.","permission_denials":[{"tool_name":"Edit","tool_input":{"file_path":"/work/code/frontend/src/lib/routes.ts","old_string":"a"}},{"tool_name":"Edit","tool_input":{"file_path":"/work/code/frontend/src/lib/routes.ts"}},{"tool_name":"Write","tool_input":{"file_path":"/work/code/docs/a b`$(id).md"}},{"tool_name":"Bash","tool_input":{"command":"cd frontend/src && ls"}},"junk",{"tool_name":"Edit","tool_input":"junk"}]}
JSON
run "$IMPLEMENT/run-numbers.sh" "$CASE_DIR/refused.jsonl" /work/code
expect_status 0
expect_output "denials=6"
expect_output "refused=Bash:cd,Edit:,Edit:frontend/src/lib/routes.ts,Write:docs/abid.md"
expect_output "said=$(printf 'The Edit tool was denied.\nNothing changed.' | base64 | tr -d '\n')"
end

begin "last words that hold the Claude token are dropped"
printf '%s\n' '{"type":"result","is_error":false,"num_turns":2,"result":"the token is claude-secret","permission_denials":[]}' > "$CASE_DIR/leak.jsonl"
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret
run "$IMPLEMENT/run-numbers.sh" "$CASE_DIR/leak.jsonl"
expect_output "refused="
expect_output "said="
expect_not_in_output "$(printf 'the token is claude-secret' | base64)"
end

begin "a stream cut short before its result gives zeros but the tools seen"
head -n 3 > "$CASE_DIR/cut.jsonl" <<'JSON'
{"type":"system","subtype":"init"}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{}}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Re
JSON
run "$IMPLEMENT/run-numbers.sh" "$CASE_DIR/cut.jsonl"
expect_status 0
expect_output "turns=0"
expect_output "tools=Read.1"
end

begin "no record of the run gives zeros, not an error"
run "$IMPLEMENT/run-numbers.sh" "$CASE_DIR/missing.json"
expect_status 0
expect_output "turns=0"
expect_output "cost=0"
expect_output "denials=0"
expect_output "tools=none"
end

begin "a record with junk in it gives zeros and plain tool names"
cat > "$CASE_DIR/junk.json" <<'JSON'
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bad; $(id)\nname"}]}}
{"type":"result","num_turns":"many","duration_ms":null,"total_cost_usd":"free","permission_denials":"none"}
JSON
run "$IMPLEMENT/run-numbers.sh" "$CASE_DIR/junk.json"
expect_status 0
expect_output "turns=0"
expect_output "seconds=0"
expect_output "cost=0"
expect_output "denials=0"
expect_not_in_output ";"
expect_not_in_output "\$("
end

echo "report.sh"

report() {
  run "$IMPLEMENT/report.sh" "$@"
}

pr_head() {
  answer "GET /repos/owner/repo/pulls/41" "{\"number\": 41, \"state\": \"closed\", \"merged\": false, \"head\": {\"sha\": \"$1\"}}"
}

branch_head() {
  answer "GET /repos/owner/repo/branches/factory/issue-7" "{\"name\": \"factory/issue-7\", \"commit\": {\"id\": \"$1\"}}"
}

for REASON in not-owner-label not-owner-issue closed no-label empty-spec failed; do
  begin "a refusal is said on the issue: $REASON"
  report refuse --repo owner/repo --issue 7 --reason "$REASON"
  expect_status 0
  expect_log "curl POST /repos/owner/repo/issues/7/comments "
  if [ -z "$(body_of 'issue comment 7')" ]; then fail "the comment is empty"; fi
  end
done

begin "a refusal because a pull request is open points to it"
report refuse --repo owner/repo --issue 7 --reason pr-open --pr 41
expect_status 0
case "$(body_of 'issue comment 7')" in *"#41"*) ;; *) fail "the comment does not name the pull request" ;; esac
end

begin "a full line puts the issue in it and names the open pull requests"
report refuse --repo owner/repo --issue 7 --reason full --open "12 14"
expect_status 0
expect_log "$(labels_on 7 queued)"
BODY=$(body_of 'issue comment 7')
case "$BODY" in *"2 factory pull requests are open (#12, #14)"*) ;; *) fail "the comment does not name the open pull requests: $BODY" ;; esac
case "$BODY" in *"Starts by itself when one is merged or closed. Remove \`approved\` to take it out of the line."*) ;; *) fail "the comment does not say how the line works" ;; esac
end

begin "a full line without the open pull requests is refused"
report refuse --repo owner/repo --issue 7 --reason full
expect_status 2
expect_no_calls
end

begin "open pull requests that are not numbers are refused"
report refuse --repo owner/repo --issue 7 --reason full --open "12 x; id"
expect_status 2
expect_no_calls
end

begin "an unknown refusal reason is refused"
report refuse --repo owner/repo --issue 7 --reason 'whatever; id'
expect_status 2
expect_no_calls
end

begin "no change: the pull request is closed, the branch deleted, the issue told"
report empty --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7 --agent failure
expect_status 0
expect_log "curl PATCH /repos/owner/repo/pulls/41 {\"state\":\"closed\"}"
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_log "curl POST /repos/owner/repo/issues/7/comments "
BODY=$(body_of 'issue comment 7')
case "$BODY" in *"no change"*) ;; *) fail "the issue is not told that nothing was written" ;; esac
case "$BODY" in *"ended with an error"*) ;; *) fail "the issue is not told that the agent's run failed" ;; esac
end

begin "no change after a normal run does not speak of an error"
report empty --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7 --agent success
expect_status 0
BODY=$(body_of 'issue comment 7')
case "$BODY" in *"ended normally"*) ;; *) fail "the issue is not told the run ended normally" ;; esac
case "$BODY" in *"ended with an error"*) fail "the issue is told of an error that did not happen" ;; esac
end

begin "files outside the allowed places: needs-human and the files named safely"
# shellcheck disable=SC2016
printf '%s\n' '.github/workflows/ci.yml' 'infra/`x` @someone <b>.sh' > "$CASE_DIR/outside.txt"
report outside --repo owner/repo --issue 7 --pr 41 --files "$CASE_DIR/outside.txt"
expect_status 0
expect_log "$(labels_on 41 needs-human)"
expect_log "curl POST /repos/owner/repo/issues/41/comments "
BODY=$(body_of 'pr comment 41')
case "$BODY" in *".github/workflows/ci.yml"*) ;; *) fail "the comment does not name the file" ;; esac
# shellcheck disable=SC2016
case "$BODY" in *'(`src/`, `frontend/src/`, `frontend/e2e/`, `http/`, `docs/`)'*) ;; *) fail "the comment does not name the writable places from the config" ;; esac
# shellcheck disable=SC2016
case "$BODY" in *'`x`'*|*"<b>"*) fail "a file name was not made harmless" ;; esac
if printf '%s\n' "$BODY" | grep -qE '(^|[^`a-zA-Z0-9/])@someone'; then fail "a file name became a mention"; fi
expect_log "curl POST /repos/owner/repo/issues/7/comments "
expect_log "$(label_off 41 building)"
end

begin "a long list of files outside is cut short"
for N in $(seq 1 80); do echo "infra/file-$N.sh"; done > "$CASE_DIR/many.txt"
report outside --repo owner/repo --issue 7 --pr 41 --files "$CASE_DIR/many.txt"
BODY=$(body_of 'pr comment 41')
if [ "$(printf '%s\n' "$BODY" | grep -c 'infra/file-')" -gt 30 ]; then fail "more than 30 files listed"; fi
case "$BODY" in *"50 more"*) ;; *) fail "the rest is not counted" ;; esac
end

begin "the token in the change: the branch goes first, then the words"
report token --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7
expect_status 0
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_order "curl DELETE /repos/owner/repo/branches/factory/issue-7" "curl POST /repos/owner/repo/issues/7/comments "
case "$(body_of 'issue comment 7')" in *"token"*) ;; *) fail "the issue is not told about the token" ;; esac
end

begin "a finished run is reported on the issue with its numbers"
report finished --repo owner/repo --issue 7 --pr 41 --model claude-sonnet-5-5 --agent success --turns 14 --cost 0.42 --seconds 93 --denials 2
expect_status 0
BODY=$(body_of 'issue comment 7')
for PART in "#41" "claude-sonnet-5-5" "14 turns" "93 s" "0.42" "2 refused"; do
  case "$BODY" in *"$PART"*) ;; *) fail "the comment lacks: $PART" ;; esac
done
expect_no_log "[$(label_id needs-human)]"
expect_log "$(label_off 41 building)"
end

begin "a finished run with screenshots links them on the issue and on the pull request"
report finished --repo owner/repo --issue 7 --pr 41 --model m --agent success --turns 1 --cost 0.1 --seconds 5 --denials 0 --shots https://forge.test/owner/repo/actions/runs/123/artifacts/screenshots
expect_status 0
for WHERE in 'issue comment 7' 'pr comment 41'; do
  case "$(body_of "$WHERE")" in *"(https://forge.test/owner/repo/actions/runs/123/artifacts/screenshots)"*) ;; *) fail "no link in: $WHERE" ;; esac
done
end

begin "a finished run without screenshots says nothing on the pull request"
report finished --repo owner/repo --issue 7 --pr 41 --model m --agent success --turns 1 --cost 0.1 --seconds 5 --denials 0
expect_status 0
expect_no_log "/issues/41/comments"
end

begin "a screenshots link that is not an artifact on the forge is refused"
report finished --repo owner/repo --issue 7 --pr 41 --model m --agent success --turns 1 --cost 0.1 --seconds 5 --denials 0 --shots 'https://evil.example/x'
expect_status 2
expect_no_log "/comments"
end

begin "a fix is reported on the pull request with its numbers, and the round goes on"
report fixed --repo owner/repo --issue 7 --pr 41 --model claude-sonnet-5-5 --agent success --turns 9 --cost 0.2 --seconds 40 --denials 0
expect_status 0
BODY=$(body_of 'pr comment 41')
for PART in "Fix agent" "claude-sonnet-5-5" "9 turns" "40 s" "0.2" "0 refused"; do
  case "$BODY" in *"$PART"*) ;; *) fail "the comment lacks: $PART" ;; esac
done
expect_log "$(label_off 41 building)"
expect_log "$(label_off 41 needs-fix)"
expect_no_log "[$(label_id needs-human)]"
expect_no_log "/issues/7/comments"
end

begin "a fix whose run ended in an error after its commit is marked needs-human"
report fixed --repo owner/repo --issue 7 --pr 41 --model m --agent failure --turns 9 --cost 0.2 --seconds 40 --denials 0
expect_status 0
expect_log "$(labels_on 41 needs-human)"
expect_log "$(labels_on 7 needs-human)"
end

begin "a fix that committed nothing: needs-human on both, the round cannot go on"
report unchanged --repo owner/repo --issue 7 --pr 41 --agent success
expect_status 0
expect_log "$(labels_on 41 needs-human)"
expect_log "$(labels_on 7 needs-human)"
expect_log "$(label_off 41 building)"
expect_log "$(label_off 41 needs-fix)"
case "$(body_of 'issue comment 7')" in *"#41"*) ;; *) fail "the issue is not pointed to the pull request" ;; esac
case "$(body_of 'pr comment 41')" in *"Fix agent"*"committed nothing"*) ;; *) fail "the pull request is not told" ;; esac
end

begin "a fix that committed nothing names the refused calls and gives the agent's last words"
SAID=$(printf "The Edit tool was denied, so nothing changed.\n\nAsk @owner, see <b>http://x.example</b> and \`this\`." | base64 | tr -d '\n')
report unchanged --repo owner/repo --issue 7 --pr 41 --agent success --denials 3 \
  --refused "Bash:cd,Edit:frontend/src/lib/routes.ts,Write:frontend/e2e/plan-start.spec.ts" --said "$SAID"
expect_status 0
BODY=$(body_of 'pr comment 41')
case "$BODY" in *"committed nothing"*"Refused tool calls (3 in all): \`Bash cd\`, \`Edit frontend/src/lib/routes.ts\`, \`Write frontend/e2e/plan-start.spec.ts\`."*) ;; *) fail "the refused calls are not named: $BODY" ;; esac
case "$BODY" in *"The agent's last words:"*"> The Edit tool was denied, so nothing changed."*"> Ask "*) ;; *) fail "the agent's last words are missing: $BODY" ;; esac
case "$BODY" in *"@owner"* | *"<b>"* | *"http://"* | *"and \`this\`"*) fail "the agent's words were not made harmless: $BODY" ;; esac
end

begin "an implementation that wrote nothing tells the issue the same"
SAID=$(printf 'The spec needs a new dependency.' | base64 | tr -d '\n')
report empty --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7 --agent success --denials 0 --refused "" --said "$SAID"
expect_status 0
case "$(body_of 'issue comment 7')" in *"no change was written"*"> The spec needs a new dependency."*) ;; *) fail "the issue is not told why" ;; esac
end

begin "refused calls or last words in another shape are not posted"
report unchanged --repo owner/repo --issue 7 --pr 41 --agent success --refused 'Edit:x; id'
expect_status 2
report unchanged --repo owner/repo --issue 7 --pr 41 --agent success --said 'not base64 <b>'
expect_status 2
expect_no_calls
end

begin "the fix agent's other reports carry its name"
printf 'infra/deploy.sh\n' > "$CASE_DIR/outside.txt"
report outside --repo owner/repo --issue 7 --pr 41 --files "$CASE_DIR/outside.txt" --role fix
expect_status 0
case "$(body_of 'pr comment 41')" in "**Fix agent:**"*) ;; *"**Fix agent:**"*) ;; *) fail "the pull request comment is not the fix agent's" ;; esac
case "$(body_of 'issue comment 7')" in *"Implementation agent"*) fail "the issue comment names the wrong agent" ;; esac
end

begin "an unknown role is refused"
report too-many --repo owner/repo --issue 7 --pr 41 --role boss
expect_status 2
expect_no_calls
end

begin "a moved branch is reported and needs a human"
report moved --repo owner/repo --issue 7 --pr 41
expect_status 0
expect_log "$(labels_on 41 needs-human)"
expect_log "$(labels_on 7 needs-human)"
case "$(body_of 'pr comment 41')" in *"Fix agent"*) ;; *) fail "the pull request is not told" ;; esac
end

begin "a pull request closed while the agent worked: branch deleted, the issue told"
pr_head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch_head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
report closed --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7
expect_status 0
expect_log "curl GET /repos/owner/repo/pulls/41"
expect_log "curl GET /repos/owner/repo/branches/factory/issue-7"
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_log "curl POST /repos/owner/repo/issues/7/comments "
case "$(body_of 'issue comment 7')" in *"closed"*) ;; *) fail "the issue is not told" ;; esac
end

begin "closed: a branch that now belongs to a newer pull request is kept"
pr_head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch_head bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
report closed --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7
expect_status 0
expect_no_log "DELETE"
case "$(body_of 'issue comment 7')" in *"newer pull request"*) ;; *) fail "the issue is not told why the branch stays" ;; esac
end

begin "closed: when neither commit can be read the branch is kept"
report closed --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7
expect_status 0
expect_no_log "DELETE"
end

begin "closed: a branch whose newest commit cannot be read is kept"
pr_head aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
fails "GET /repos/owner/repo/branches/factory/issue-7"
report closed --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7
expect_status 0
expect_no_log "DELETE"
end

begin "the token: when the branch cannot be deleted the issue is still told, and the report fails"
fails "DELETE /repos/owner/repo/branches/factory/issue-7"
report token --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_log "curl POST /repos/owner/repo/issues/7/comments "
case "$(body_of 'issue comment 7')" in *"could not be deleted"*) ;; *) fail "the issue is not told the branch is still there" ;; esac
end

begin "files outside: when the label cannot be set the files are still named, and the report fails"
printf '%s\n' 'infra/deploy.sh' > "$CASE_DIR/outside.txt"
fails "POST /repos/owner/repo/issues/41/labels"
report outside --repo owner/repo --issue 7 --pr 41 --files "$CASE_DIR/outside.txt"
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
case "$(body_of 'pr comment 41')" in *"infra/deploy.sh"*) ;; *) fail "the files are not named" ;; esac
expect_log "curl POST /repos/owner/repo/issues/7/comments "
end

begin "no change: when the pull request cannot be closed the branch is still deleted and the issue told"
fails "PATCH /repos/owner/repo/pulls/41"
report empty --repo owner/repo --issue 7 --pr 41 --branch factory/issue-7 --agent success
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_log "curl DELETE /repos/owner/repo/branches/factory/issue-7"
expect_log "curl POST /repos/owner/repo/issues/7/comments "
end

begin "a run that ended in an error after a commit is marked needs-human"
report finished --repo owner/repo --issue 7 --pr 41 --model claude-sonnet-5-5 --agent failure --turns 3 --cost 0.1 --seconds 20 --denials 0
expect_status 0
expect_log "$(labels_on 41 needs-human)"
case "$(body_of 'issue comment 7')" in *"incomplete"*) ;; *) fail "the issue is not told the work may be incomplete" ;; esac
end

begin "a too-large change is marked needs-human"
report too-many --repo owner/repo --issue 7 --pr 41
expect_status 0
expect_log "$(labels_on 41 needs-human)"
expect_log "curl POST /repos/owner/repo/issues/7/comments "
expect_log "$(label_off 41 building)"
end

begin "a change that could not be read back is marked needs-human and stays unjudged"
report unchecked --repo owner/repo --issue 7 --pr 41
expect_status 0
expect_log "$(labels_on 41 needs-human)"
expect_no_log "$(label_off 41 building)"
expect_log "curl POST /repos/owner/repo/issues/41/comments "
expect_log "curl POST /repos/owner/repo/issues/7/comments "
end

for JUNK in "--turns 1;id" "--cost \$(id)" "--seconds 9x" "--denials -1" "--pr 0" "--pr 41;id" "--model a b" "--agent maybe"; do
  begin "refused report value: $JUNK"
  # shellcheck disable=SC2086
  report finished --repo owner/repo --issue 7 --pr 41 --model m --agent success --turns 1 --cost 0 --seconds 1 --denials 0 ${JUNK%% *} "${JUNK#* }"
  expect_status 2
  expect_no_calls
  end
done

begin "when the forge refuses a comment the report fails"
fails "POST /repos/owner/repo/issues/7/comments"
report refuse --repo owner/repo --issue 7 --reason closed
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
end

begin "an unknown report is refused"
report celebrate --repo owner/repo --issue 7
expect_status 2
expect_no_calls
end

echo "fix/prompt.sh"

FIX=$(dirname "$HERE")/fix

findings_file() {
  printf '%s' "$1" > "$CASE_DIR/answer.json"
}

fix_prompt() {
  run "$FIX/prompt.sh" --repo owner/repo --issue 7 --out "$CASE_DIR/out" "$@"
}

begin "an issue the factory bot wrote becomes the fix agent's prompt"
issue OPEN factory
findings_file '{"reviewed":true,"summary":"s","findings":[{"severity":"major","rule":"no-test","file":"src/main/java/A.java","line":12,"what":"No test.","why":"None."}]}'
fix_prompt --findings "$CASE_DIR/answer.json"
expect_output "ready=yes"
end

begin "an issue written by someone else is not the fix agent's prompt"
issue OPEN stranger
findings_file '{"reviewed":true,"summary":"s","findings":[{"severity":"major","rule":"no-test","file":"src/main/java/A.java","line":12,"what":"No test.","why":"None."}]}'
fix_prompt --findings "$CASE_DIR/answer.json"
expect_output "reason=not-owner-issue"
end

begin "review findings become the fix agent's prompt, after the spec"
issue OPEN owner factory
findings_file '{"reviewed":true,"summary":"s","findings":[{"severity":"major","rule":"no-test","file":"src/main/java/A.java","line":12,"what":"The new endpoint has no test.","why":"No test calls it."},{"severity":"critical","rule":"security","file":"src/main/java/B.java","line":null,"what":"Another user reads the entry.","why":"No owner check."}]}'
fix_prompt --findings "$CASE_DIR/answer.json"
expect_status 0
expect_output "ready=yes"
expect_file_has "$CASE_DIR/out/prompt.md" "You are the fix agent"
expect_file_has "$CASE_DIR/out/prompt.md" "collected after your run"
expect_file_has "$CASE_DIR/out/prompt.md" "Read a file with the Read tool before you edit it"
expect_file_lacks "$CASE_DIR/out/prompt.md" "mcp__"
expect_file_has "$CASE_DIR/out/prompt.md" "Add GET /api/steps/{date}."
expect_file_has "$CASE_DIR/out/prompt.md" "src/main/java/A.java"
expect_file_has "$CASE_DIR/out/prompt.md" "The new endpoint has no test."
expect_file_has "$CASE_DIR/out/prompt.md" "no-test"
expect_file_has "$CASE_DIR/out/prompt.md" "Another user reads the entry."
end

begin "a red CI becomes the prompt: the failed job and the end of its log"
issue OPEN owner factory
seq 1 1000 | sed 's/^/log line /' > "$CASE_DIR/ci.log"
fix_prompt --ci-log "$CASE_DIR/ci.log" --ci-job backend
expect_status 0
expect_output "ready=yes"
expect_file_has "$CASE_DIR/out/prompt.md" "backend"
expect_file_has "$CASE_DIR/out/prompt.md" "log line 1000"
expect_file_has "$CASE_DIR/out/prompt.md" "log line 701"
if grep -q "log line 700$" "$CASE_DIR/out/prompt.md"; then fail "more than the last 300 lines of the log"; fi
end

begin "a red CI without a log points the agent to the run"
issue OPEN owner factory
: > "$CASE_DIR/ci.log"
fix_prompt --ci-log "$CASE_DIR/ci.log" --ci-job backend --ci-url https://forge.test/owner/repo/actions/runs/9
expect_status 0
expect_output "ready=yes"
expect_file_has "$CASE_DIR/out/prompt.md" "The job \`backend\` failed."
expect_file_has "$CASE_DIR/out/prompt.md" "https://forge.test/owner/repo/actions/runs/9"
expect_file_has "$CASE_DIR/out/prompt.md" "Its log could not be read"
expect_file_lacks "$CASE_DIR/out/prompt.md" "~~~~"
end

begin "a red CI without a log or a run address still gives a prompt"
issue OPEN owner factory
: > "$CASE_DIR/ci.log"
fix_prompt --ci-log "$CASE_DIR/ci.log" --ci-job backend
expect_status 0
expect_output "ready=yes"
expect_file_has "$CASE_DIR/out/prompt.md" "Its log could not be read"
end

begin "a run address that is not a plain web address is refused"
issue OPEN owner factory
printf 'x\n' > "$CASE_DIR/ci.log"
fix_prompt --ci-log "$CASE_DIR/ci.log" --ci-job backend --ci-url 'javascript:alert(1)'
expect_status 2
end

begin "control characters in the log are dropped"
issue OPEN owner factory
printf 'ok \033[31mred\033[0m end\n' > "$CASE_DIR/ci.log"
fix_prompt --ci-log "$CASE_DIR/ci.log" --ci-job backend
expect_status 0
if LC_ALL=C grep -q $'\033' "$CASE_DIR/out/prompt.md"; then fail "an escape character reached the prompt"; fi
end

begin "an issue written by someone else gives no prompt"
issue OPEN stranger factory
findings_file '{"reviewed":true,"summary":"s","findings":[]}'
fix_prompt --findings "$CASE_DIR/answer.json"
expect_status 0
expect_output "ready=no"
if [ -s "$CASE_DIR/out/prompt.md" ]; then fail "a prompt was written"; fi
end

begin "an issue that cannot be read gives no prompt"
fails "$ISSUE"
findings_file '{"reviewed":true,"summary":"s","findings":[]}'
fix_prompt --findings "$CASE_DIR/answer.json"
expect_status 0
expect_output "ready=no"
end

begin "findings that are not the review's answer give no prompt"
issue OPEN owner factory
findings_file 'looks fine'
fix_prompt --findings "$CASE_DIR/answer.json"
expect_status 0
expect_output "ready=no"
end

begin "a job name that is not plain is refused"
issue OPEN owner factory
printf 'x\n' > "$CASE_DIR/ci.log"
fix_prompt --ci-log "$CASE_DIR/ci.log" --ci-job 'backend; id'
expect_status 2
end

begin "neither findings nor a log is refused"
fix_prompt
expect_status 2
expect_no_calls
end

echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
