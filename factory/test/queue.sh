#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
export FACTORY_CONFIG="$HERE/project/config"
QUEUE=$(dirname "$HERE")/queue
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
  mkdir -p "$CASE_DIR/api"
  : > "$CASE_DIR/stub.log"
  export STUB_LOG="$CASE_DIR/stub.log" STUB_API_DIR="$CASE_DIR/api" FACTORY_WAIT_SECONDS=0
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

expect_log() {
  if ! grep -qxF -- "$1" "$STUB_LOG"; then fail "expected call: $1"; fi
}

expect_no_log() {
  if grep -qF -- "$1" "$STUB_LOG"; then fail "unexpected call: $1"; fi
}

expect_count() {
  local actual
  actual=$(grep -cxF -- "$1" "$STUB_LOG")
  if [ "$actual" -ne "$2" ]; then fail "call made $actual times, expected $2: $1"; fi
}

expect_order() {
  local first second
  first=$(grep -nxF -- "$1" "$STUB_LOG" | head -n 1 | cut -d: -f1)
  second=$(grep -nxF -- "$2" "$STUB_LOG" | head -n 1 | cut -d: -f1)
  if [ -z "$first" ] || [ -z "$second" ] || [ "$first" -ge "$second" ]; then fail "expected '$1' before '$2'"; fi
}

key() {
  printf '%s/%s' "$STUB_API_DIR" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-200)"
}

answer() {
  printf '%s\n' "$2" > "$(key "$1")"
}

expect_no_label_change() {
  if grep -qE '^curl (DELETE|POST) /repos/o/r/issues/[0-9]+/labels' "$STUB_LOG"; then fail "a label was changed"; fi
}

label_id() {
  grep -nxF -- "$1" "$HERE/labels.txt" | cut -d: -f1
}

label_off() {
  echo "curl DELETE /repos/o/r/issues/$1/labels/$(label_id "$2")"
}

labels_on() {
  local number=$1 name ids=""
  shift
  for name in "$@"; do
    ids+="${ids:+,}$(label_id "$name")"
  done
  echo "curl POST /repos/o/r/issues/$number/labels {\"labels\":[$ids]}"
}

comment_call() {
  echo "curl POST /repos/o/r/issues/$1/comments $(jq -cn --arg body "$2" '{body: $body}')"
}

answers() {
  local key n=0 text
  key=$(key "$1")
  shift
  for text in "$@"; do
    n=$((n + 1))
    printf '%s\n' "$text" > "$key.$n"
  done
}

fails() {
  local key
  key=$(key "$1")
  : > "$key"
  echo 22 > "$key.exit"
}

PULLS="GET /repos/o/r/pulls?state=open&limit=50&page=1"

pr() {
  local number=$1
  local labels=${2:-factory,review-round-1} branch=${3:-factory/issue-$((number - 5))} fork=${4:-false}
  jq -cn --argjson number "$number" --arg labels "$labels" --arg branch "$branch" --argjson fork "$fork" \
    '{number: $number, head: {ref: $branch, repo: {full_name: (if $fork then "other/r" else "o/r" end)}}, base: {repo: {full_name: "o/r"}}, labels: ($labels | split(",") | map(select(. != "") | {name: .}))}'
}

prs() {
  answer "$PULLS" "$(jq -cs . <<< "$(printf '%s\n' "$@")")"
}

view() {
  local state=$1 mergeable=$2 labels=${3:-factory,review-round-1}
  jq -cn --arg state "$state" --arg mergeable "$mergeable" --arg labels "$labels" \
    '{number: 12, state: (if $state == "OPEN" then "open" else "closed" end), merged: false,
      mergeable: ({MERGEABLE: true, CONFLICTING: false}[$mergeable]), labels: ($labels | split(",") | map(select(. != "") | {name: .}))}'
}

mergeable() {
  local number=$1 answer list=()
  shift
  for answer in "$@"; do
    list+=("$(view OPEN "$answer")")
  done
  answers "GET /repos/o/r/pulls/$number" "${list[@]}"
}

commit() {
  local email=$1 parents=${2:-1}
  jq -cn --arg email "$email" --argjson parents "$parents" \
    '{commit: {author: (if $email == "" then {} else {name: "x", email: $email} end)}, parents: [range($parents) | {sha: "x"}]}'
}

commits() {
  local number=$1
  shift
  answer "GET /repos/o/r/pulls/$number/commits?verification=false&files=false&limit=50&page=1" "$(jq -cs . <<< "$(printf '%s\n' "$@")")"
}

labels_of_issue() {
  local issue=$1 labels=${2:-}
  answer "GET /repos/o/r/issues/$issue" "$(jq -cn --arg labels "$labels" '{number: 1, state: "open", labels: ($labels | split(",") | map(select(. != "") | {name: .}))}')"
}

app_only() {
  commits "$1" "$(commit factory@forgejo.invalid)" "$(commit factory@forgejo.invalid)"
}

conflicts() {
  run "$QUEUE/conflicts.sh" --repo o/r "$@"
}

CLOSE_12_TEXT="$(comment_call 12 "Closed: in conflict with \`main\`. The issue is built again from its spec on the current \`main\`; this pull request keeps the diff and every review.")"
CLOSE_12='curl PATCH /repos/o/r/pulls/12 {"state":"closed"}'
PR_VIEW_12="curl GET /repos/o/r/pulls/12"
REQUEUE_7="$(labels_on 7 attempt-2 queued)"

echo "conflicts.sh"

begin "a pull request that can be merged is left alone"
prs "$(pr 12)"
mergeable 12 MERGEABLE
conflicts
expect_status 0
expect_output "pr=12 result=mergeable"
expect_no_log "PATCH /repos/o/r/pulls"
expect_no_log "/issues/12/labels"
expect_no_log "/issues/"
end

begin "a conflict with only the factory's commits closes the pull request and puts the issue first in line"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved,enhancement"
conflicts --merged 9
expect_status 0
expect_output "pr=12 result=rebuild"
expect_log "$CLOSE_12_TEXT"
expect_log "$CLOSE_12"
expect_log "curl DELETE /repos/o/r/branches/factory/issue-7"
expect_log "$(label_off 7 attempt-1)"
expect_log "$REQUEUE_7"
expect_log "$(comment_call 7 "**Conflict check:** pull request #12 was in conflict with \`main\` after #9 was merged. Built again from the spec, first in line.")"
end

begin "without a merged pull request the comment leaves out which merge caused it"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved"
conflicts
expect_output "pr=12 result=rebuild"
expect_log "$(comment_call 7 "**Conflict check:** pull request #12 was in conflict with \`main\`. Built again from the spec, first in line.")"
end

begin "a conflict on a pull request with the developer's commit asks for the developer"
prs "$(pr 12)"
mergeable 12 CONFLICTING
commits 12 "$(commit factory@forgejo.invalid)" "$(commit factory@forgejo.invalid)" "$(commit ownerone@example.com)"
labels_of_issue 7 "approved"
conflicts --merged 9
expect_status 0
expect_output "pr=12 result=own-commits"
expect_log "$(labels_on 12 needs-human)"
expect_log "$(labels_on 7 needs-human)"
expect_log "$(comment_call 7 "**Conflict check:** pull request #12 is in conflict with \`main\` and has your own commits, so the factory does not rebuild it. Resolve the conflict, or close it and remove and add \`approved\` to build it again.")"
expect_no_log "PATCH /repos/o/r/pulls"
expect_no_log "DELETE"
expect_no_log "$REQUEUE_7"
end

begin "a merge commit from Update branch is not the developer's work"
prs "$(pr 12)"
mergeable 12 CONFLICTING
commits 12 "$(commit factory@forgejo.invalid)" "$(commit factory@forgejo.invalid)" "$(commit ownerone@example.com 2)"
labels_of_issue 7 "approved"
conflicts
expect_output "pr=12 result=rebuild"
end

begin "a commit in another address than the factory's counts as someone else's"
prs "$(pr 12)"
mergeable 12 CONFLICTING
commits 12 "$(commit factory@forgejo.invalid)" "$(commit factory@example.com)"
labels_of_issue 7 "approved"
conflicts
expect_output "pr=12 result=own-commits"
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "a commit with no author address counts as someone else's"
prs "$(pr 12)"
mergeable 12 CONFLICTING
commits 12 "$(commit factory@forgejo.invalid)" "$(commit "")"
labels_of_issue 7 "approved"
conflicts
expect_output "pr=12 result=own-commits"
end

begin "a second conflict after the rebuild stops the factory on the issue"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved,attempt-2"
conflicts --merged 9
expect_status 0
expect_output "pr=12 result=limit"
expect_log "$(labels_on 12 needs-human)"
expect_log "$(labels_on 7 needs-human)"
expect_log "$(comment_call 7 "**Conflict check:** pull request #12 is in conflict with \`main\` again after its rebuild. The factory stops here.")"
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "an answer that stays unknown is left for the next run"
prs "$(pr 12)"
mergeable 12 UNKNOWN
conflicts
expect_status 0
expect_output "pr=12 result=unknown"
expect_count "$PR_VIEW_12" 6
expect_no_log "PATCH /repos/o/r/pulls"
expect_no_log "/issues/12/labels"
expect_no_log "/issues/"
end

begin "an answer that becomes known is used"
prs "$(pr 12)"
mergeable 12 UNKNOWN UNKNOWN CONFLICTING
app_only 12
labels_of_issue 7 "approved"
conflicts
expect_output "pr=12 result=rebuild"
expect_count "$PR_VIEW_12" 4
end

begin "a conflict is believed only when it is read twice in a row"
prs "$(pr 12)"
mergeable 12 CONFLICTING MERGEABLE
conflicts
expect_status 0
expect_output "pr=12 result=mergeable"
expect_count "$PR_VIEW_12" 2
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "a conflict read only on the last try is left for the next run"
prs "$(pr 12)"
mergeable 12 UNKNOWN UNKNOWN UNKNOWN UNKNOWN UNKNOWN CONFLICTING
conflicts
expect_output "pr=12 result=unknown"
expect_count "$PR_VIEW_12" 6
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "a pull request waiting for the developer or for an agent is skipped"
prs "$(pr 12)" "$(pr 13)"
answer "GET /repos/o/r/pulls/12" "$(view OPEN CONFLICTING factory,review-round-2,needs-human)"
answer "GET /repos/o/r/pulls/13" "$(view OPEN CONFLICTING factory,review-round-1,building)"
conflicts
expect_status 0
expect_output "pr=12 result=skipped"
expect_output "pr=13 result=skipped"
expect_no_log "PATCH /repos/o/r/pulls"
expect_no_log "/issues/"
expect_count "$PR_VIEW_12" 1
end

begin "the labels read with the pull request count, not those in the list"
prs "$(pr 12 factory,review-round-1,needs-human)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved"
conflicts
expect_output "pr=12 result=rebuild"
end

begin "a pull request that is closed by the time it is read is left alone"
prs "$(pr 12)"
answer "GET /repos/o/r/pulls/12" "$(view CLOSED CONFLICTING)"
conflicts
expect_status 0
expect_output "pr=12 result=closed"
expect_no_log "PATCH /repos/o/r/pulls"
expect_no_log "/issues/"
end

begin "a pull request closed while its answer is still unknown is read once"
prs "$(pr 12)"
answer "GET /repos/o/r/pulls/12" "$(view CLOSED UNKNOWN)"
conflicts
expect_output "pr=12 result=closed"
expect_count "$PR_VIEW_12" 1
end

begin "open pull requests over several pages are all looked at"
answer "$PULLS" "$(jq -cs . <<< "$(pr 12; for n in $(seq 100 148); do pr "$n" enhancement feature/x; done)")"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=2" "[$(pr 14)]"
mergeable 12 MERGEABLE
mergeable 14 MERGEABLE
conflicts
expect_output "pr=12 result=mergeable"
expect_output "pr=14 result=mergeable"
end

begin "a pull request without the factory label in the list is ignored"
prs "$(pr 12 enhancement)"
conflicts
expect_status 0
expect_no_log "GET /repos/o/r/pulls/"
end

begin "a pull request from a fork or on another branch is ignored"
prs "$(pr 12 factory,review-round-1 factory/issue-7 true)" "$(pr 13 factory,review-round-1 feature/x)" "$(pr 14 factory,review-round-1 'factory/issue-7;id')"
conflicts
expect_status 0
expect_no_log "GET /repos/o/r/pulls/"
end

begin "of two pull requests only the one in conflict is rebuilt"
prs "$(pr 12)" "$(pr 14)"
mergeable 12 MERGEABLE
mergeable 14 CONFLICTING
app_only 14
labels_of_issue 9 "approved"
conflicts --merged 3
expect_output "pr=12 result=mergeable"
expect_output "pr=14 result=rebuild"
expect_log "curl DELETE /repos/o/r/branches/factory/issue-9"
expect_no_log "PATCH /repos/o/r/pulls/12"
end

begin "the issue is put in line before the pull request is closed"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved"
conflicts
expect_order "$REQUEUE_7" "$CLOSE_12_TEXT"
end

begin "when the pull request cannot be closed the issue is taken out of line again"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved"
fails "PATCH /repos/o/r/pulls/12"
conflicts
expect_status 1
expect_log "$(label_off 7 attempt-2)"
expect_log "$(label_off 7 queued)"
expect_no_log "DELETE /repos/o/r/branches"
expect_no_log "POST /repos/o/r/issues/7/comments"
end

begin "when the issue cannot be put in line the pull request stays open"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved"
fails "DELETE /repos/o/r/issues/7/labels/$(label_id attempt-1)"
conflicts
expect_status 1
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "a branch that cannot be deleted still puts the issue in line, and the run fails"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
labels_of_issue 7 "approved"
fails "DELETE /repos/o/r/branches/factory/issue-7"
conflicts
expect_status 1
expect_log "$(label_off 7 attempt-1)"
expect_log "$REQUEUE_7"
expect_log "$(comment_call 7 "**Conflict check:** pull request #12 was in conflict with \`main\`. Built again from the spec, first in line.")"
end

begin "issue labels that are not JSON are not read as a first attempt"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
answer "GET /repos/o/r/issues/7" 'not json'
conflicts
expect_status 1
expect_output "pr=12 result=failed"
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "a failure on one pull request does not stop the next"
prs "$(pr 12)" "$(pr 14)"
mergeable 12 CONFLICTING
mergeable 14 CONFLICTING
fails "GET /repos/o/r/pulls/12/commits?verification=false&files=false&limit=50&page=1"
app_only 14
labels_of_issue 9 "approved"
conflicts
expect_status 1
expect_output "pr=12 result=failed"
expect_output "pr=14 result=rebuild"
expect_no_log "PATCH /repos/o/r/pulls/12"
end

begin "an issue whose labels cannot be read is not rebuilt"
prs "$(pr 12)"
mergeable 12 CONFLICTING
app_only 12
fails "GET /repos/o/r/issues/7"
conflicts
expect_status 1
expect_output "pr=12 result=failed"
expect_no_log "PATCH /repos/o/r/pulls"
end

begin "a list of pull requests that cannot be read fails"
fails "$PULLS"
conflicts
expect_status 1
expect_no_log "GET /repos/o/r/pulls/"
end

begin "the list of factory pull requests is asked for"
prs
conflicts
expect_status 0
expect_log "curl $PULLS"
end

for MERGED in "9;id" "0" "x" "-1"; do
  begin "refused merged pull request: '$MERGED'"
  prs "$(pr 12)"
  conflicts --merged "$MERGED"
  expect_status 2
  if [ -s "$STUB_LOG" ]; then fail "the forge was called"; fi
  end
done

begin "a repository name that is not owner/name is refused"
run "$QUEUE/conflicts.sh" --repo "o"
expect_status 2
if [ -s "$STUB_LOG" ]; then fail "the forge was called"; fi
end

echo
echo "next.sh"

QUEUED="GET /repos/o/r/issues?state=all&type=issues&labels=queued&limit=50&page=1"

open_prs() {
  local number list=()
  for number in "$@"; do
    case $number in
      fork:*) list+=("$(pr "${number#fork:}" factory,review-round-1 factory/issue-1 true)") ;;
      plain:*) list+=("$(pr "${number#plain:}" enhancement feature/x)") ;;
      *) list+=("$(pr "$number")") ;;
    esac
  done
  if [ "${#list[@]}" -eq 0 ]; then
    answer "$PULLS" "[]"
  else
    prs "${list[@]}"
  fi
}

queued() {
  local item json="[]" number state labels
  for item in "$@"; do
    IFS=: read -r number state labels <<< "$item"
    json=$(jq -c --argjson n "$number" --arg state "$state" --arg labels "queued,$labels" \
      '. + [{number: $n, state: ($state | ascii_downcase), labels: ($labels | split(",") | map(select(. != "") | {name: .}))}]' <<< "$json")
  done
  answer "$QUEUED" "$json"
}

next() {
  run "$QUEUE/next.sh" --repo o/r
}

start_call() {
  echo "curl POST /repos/o/r/actions/workflows/factory-implement.yml/dispatches {\"ref\":\"main\",\"inputs\":{\"issue\":\"$1\"}}"
}

START_20=$(start_call 20)
START_22=$(start_call 22)
START_25=$(start_call 25)

begin "two open pull requests start nothing"
open_prs 12 14
queued 20:OPEN:approved
next
expect_status 0
expect_output "waiting=20"
expect_no_log "/dispatches"
expect_no_label_change
end

begin "more open pull requests than the limit start nothing"
open_prs 12 14 16
queued 20:OPEN:approved
next
expect_status 0
expect_no_log "/dispatches"
end

begin "one free slot starts the rebuild before a lower number"
open_prs 12
queued 20:OPEN:approved 25:OPEN:approved,attempt-2
next
expect_status 0
expect_output "started=25"
expect_output "waiting=20"
expect_log "$(label_off 25 queued)"
expect_log "$START_25"
expect_order "$(label_off 25 queued)" "$START_25"
expect_no_log "$START_20"
end

begin "two free slots start two, lowest number after the rebuilds"
open_prs
queued 22:OPEN:approved 20:OPEN:approved 25:OPEN:approved,attempt-2
next
expect_status 0
expect_output "started=25"
expect_output "started=20"
expect_output "waiting=22"
expect_log "$START_25"
expect_log "$START_20"
expect_no_log "$START_22"
expect_order "$START_25" "$START_20"
end

begin "a pull request from a fork takes no slot"
open_prs 12 fork:14
queued 20:OPEN:approved
next
expect_output "started=20"
end

begin "a pull request outside the factory takes no slot"
open_prs 12 plain:14
queued 20:OPEN:approved
next
expect_output "started=20"
end

begin "a pull request in the list of queued issues is not an issue"
open_prs
answer "$QUEUED" '[{"number": 30, "state": "open", "labels": [{"name": "queued"}, {"name": "approved"}], "pull_request": {"url": "x"}}]'
next
expect_status 0
expect_no_log "30"
end

begin "a queued issue without approved is taken out of the line"
open_prs
queued 20:OPEN:enhancement 22:OPEN:approved
next
expect_status 0
expect_output "dropped=20"
expect_output "started=22"
expect_log "$(label_off 20 queued)"
expect_no_log "$START_20"
end

begin "a closed queued issue is taken out of the line"
open_prs 12 14
queued 20:CLOSED:approved
next
expect_status 0
expect_output "dropped=20"
expect_log "$(label_off 20 queued)"
expect_no_log "/dispatches"
end

begin "a queued issue that needs the developer is taken out of the line"
open_prs
queued 20:OPEN:approved,needs-human
next
expect_output "dropped=20"
expect_no_log "$START_20"
end

begin "a closed queued issue is not started even with a free slot"
open_prs
queued 20:CLOSED:approved
next
expect_output "dropped=20"
expect_no_log "/dispatches"
end

begin "queued issues over several pages are all read"
open_prs
answer "$QUEUED" "$(jq -cn '[{number: 20, state: "open", labels: [{name: "queued"}, {name: "approved"}]}] + [range(100; 149) | {number: ., state: "open", labels: [{name: "queued"}, {name: "enhancement"}]}]')"
answer "GET /repos/o/r/issues?state=all&type=issues&labels=queued&limit=50&page=2" '[{"number": 22, "state": "open", "labels": [{"name": "queued"}, {"name": "approved"}]}]'
next
expect_output "started=20"
expect_output "started=22"
end

begin "nothing queued does nothing"
open_prs
queued
next
expect_status 0
expect_no_label_change
expect_no_log "/dispatches"
end

begin "the queued issues are asked for, open and closed"
open_prs
queued
next
expect_log "curl $QUEUED"
expect_log "curl $PULLS"
end

begin "when a build cannot be started the issue goes back in line"
open_prs
queued 20:OPEN:approved 22:OPEN:approved
answers "POST /repos/o/r/actions/workflows/factory-implement.yml/dispatches" "" ""
echo 22 > "$(key "POST /repos/o/r/actions/workflows/factory-implement.yml/dispatches").1.exit"
next
expect_status 1
expect_log "$(labels_on 20 queued)"
expect_output "started=22"
end

begin "a list of queued issues that cannot be read fails"
open_prs
fails "$QUEUED"
next
expect_status 1
expect_no_log "/dispatches"
end

begin "a list of pull requests that cannot be read fails"
fails "$PULLS"
queued 20:OPEN:approved
next
expect_status 1
expect_no_log "/dispatches"
expect_no_label_change
end

begin "an old open_limit in the config stops the queue before the forge is called"
printf '%s\n' 'writable_paths=src/' 'open_limit=5' > "$CASE_DIR/config"
open_prs
queued 20:OPEN:approved
FACTORY_CONFIG="$CASE_DIR/config" next
expect_status 2
if [ -s "$STUB_LOG" ]; then fail "the forge was called"; fi
case "$OUTPUT" in *"config key open_limit"*) ;; *) fail "the key is not named" ;; esac
end

begin "a repository name that is not owner/name is refused"
run "$QUEUE/next.sh" --repo "o"
expect_status 2
if [ -s "$STUB_LOG" ]; then fail "the forge was called"; fi
end

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
