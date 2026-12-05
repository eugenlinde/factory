#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
export FACTORY_CONFIG="$HERE/project/config"
FACTORY=$(dirname "$HERE")
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

HEAD_SHA=0123456789abcdef0123456789abcdef01234567
OTHER_SHA=fedcba9876543210fedcba9876543210fedcba98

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
  mkdir -p "$CASE_DIR"
  : > "$CASE_DIR/stub.log"
  unset STUB_PR_JSON STUB_ISSUE_JSON STUB_API_FAIL_ON STUB_API_DIR
  export STUB_LOG="$CASE_DIR/stub.log" GITHUB_SERVER_URL=https://forge.test FACTORY_TOKEN=token-x
  export STUB_PR_COMMITS
  STUB_PR_COMMITS=$(commits "$HEAD_SHA" factory@forgejo.invalid)
}

commits() {
  jq -cn --arg sha "$1" --arg email "$2" '[{sha: "1111111111111111111111111111111111111111", commit: {author: {email: "factory@forgejo.invalid"}}},
    {sha: $sha, commit: {author: {email: $email}}}]'
}

label_id() {
  grep -nxF -- "$1" "$HERE/labels.txt" | cut -d: -f1
}

comment_call() {
  echo "curl POST /repos/o/r/issues/$1/comments $(jq -cn --arg body "$2" '{body: $body}')"
}

labels_read() {
  echo "curl GET /repos/o/r/labels?limit=50&page=1"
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

run() {
  OUTPUT=$(PATH="$HERE/stubs:$PATH" "$@" 2>&1)
  STATUS=$?
}

fail() {
  CASE_OK=0
  echo "  FAIL [$CASE] $1"
}

findings() {
  local file="$CASE_DIR/findings-$RANDOM.json"
  printf '%s' "$1" > "$file"
  echo "$file"
}

repeat_severity() {
  local severity=$1 count=$2 json="[" i
  for ((i = 0; i < count; i++)); do
    [ "$i" -gt 0 ] && json+=","
    json+="{\"severity\":\"$severity\"}"
  done
  echo "$json]"
}

expect_status() {
  if [ "$STATUS" -ne "$1" ]; then fail "exit status $STATUS, expected $1"; fi
}

expect_line() {
  local actual
  actual=$(printf '%s\n' "$OUTPUT" | sed -n "${1}p")
  if [ "$actual" != "$2" ]; then fail "line $1 is '$actual', expected '$2'"; fi
}

expect_decision() {
  expect_status 0
  expect_line 1 "$1"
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

expect_log_exactly() {
  local expected actual
  expected=$(printf '%s\n' "$@")
  actual=$(cat "$STUB_LOG")
  if [ "$actual" != "$expected" ]; then
    fail "calls differ"
    printf '    expected:\n%s\n    actual:\n%s\n' "$expected" "$actual"
  fi
}

end() {
  if [ "$CASE_OK" -eq 1 ]; then
    PASSED=$((PASSED + 1))
    echo "  ok   [$CASE]"
  else
    FAILED=$((FAILED + 1))
    printf '    output:\n%s\n' "$OUTPUT"
  fi
}

GATE="$FACTORY/gate.sh"

review() {
  run "$GATE" review --round "$1" --ci "$2" --findings "$3" --review-try "${4:-1}"
}

begin "review_did_not_run"
for outcome in failed unreadable too-large; do
  run "$GATE" review --round 2 --ci success --review "$outcome"
  expect_decision NEEDS_HUMAN
  expect_line 2 "Round 2 · CI green · review $outcome → needs human"
done
end

begin "review_did_not_run_but_ci_red"
run "$GATE" review --round 1 --ci failure --review failed
expect_decision FIX
expect_line 2 "Round 1 · CI red → fix"
end

begin "review_unknown_outcome_refused"
run "$GATE" review --round 1 --ci success --review maybe
expect_status 2
end

begin "review_empty_round1"
review 1 success "$(findings '[]')"
expect_decision PASS
expect_line 2 "Round 1 · CI green · critical 0 · major 0 → pass"
end

begin "review_majors_round1"
review 1 success "$(findings '[{"severity":"major"},{"severity":"major"}]')"
expect_decision FIX
expect_line 2 "Round 1 · CI green · critical 0 · major 2 → fix"
end

begin "review_five_critical"
review 1 success "$(findings "$(repeat_severity critical 5)")"
expect_decision FIX
expect_line 2 "Round 1 · CI green · critical 5 · major 0 → fix"
end

begin "review_six_critical"
review 1 success "$(findings "$(repeat_severity critical 6)")"
expect_decision SCRAP
expect_line 2 "Round 1 · CI green · critical 6 · major 0 → scrap (critical ≥ 6)"
end

begin "review_six_critical_round3"
review 3 success "$(findings "$(repeat_severity critical 6)")"
expect_decision SCRAP
expect_line 2 "Round 3 · CI green · critical 6 · major 0 → scrap (critical ≥ 6)"
end

begin "review_round3_one_major"
review 3 success "$(findings '[{"severity":"major"}]')"
expect_decision SCRAP
expect_line 2 "Round 3 · CI green · critical 0 · major 1 → scrap (round 3)"
end

begin "review_round3_clean"
review 3 success "$(findings '[]')"
expect_decision PASS
expect_line 2 "Round 3 · CI green · critical 0 · major 0 → pass"
end

begin "review_round2_mixed"
review 2 success "$(findings '[{"severity":"critical"},{"severity":"major"},{"severity":"major"},{"severity":"major"}]')"
expect_decision FIX
expect_line 2 "Round 2 · CI green · critical 1 · major 3 → fix"
end

begin "review_ci_red_round1"
review 1 failure "$CASE_DIR/absent.json"
expect_decision FIX
expect_line 2 "Round 1 · CI red → fix"
end

begin "review_ci_red_round3"
review 3 failure "$CASE_DIR/absent.json"
expect_decision SCRAP
expect_line 2 "Round 3 · CI red → scrap (round 3)"
end

begin "review_case_and_minor"
review 1 success "$(findings '[{"severity":"Critical"},{"severity":"MAJOR"},{"severity":"minor"}]')"
expect_decision FIX
expect_line 2 "Round 1 · CI green · critical 1 · major 1 → fix"
end

begin "review_only_minor"
review 1 success "$(findings '[{"severity":"minor"}]')"
expect_decision PASS
expect_line 2 "Round 1 · CI green · critical 0 · major 0 → pass"
end

for bad in '' 'looks fine' '{}' 'null'; do
  begin "review_not_array_try1 '$bad'"
  review 1 success "$(findings "$bad")" 1
  expect_decision RERUN_REVIEW
  expect_line 2 "Round 1 · CI green · findings unreadable → run the review again"
  end

  begin "review_not_array_try2 '$bad'"
  review 1 success "$(findings "$bad")" 2
  expect_decision NEEDS_HUMAN
  expect_line 2 "Round 1 · CI green · findings unreadable twice → needs human"
  end
done

for bad in '{} []' '[{"severity":"critical"}] []' '[{"severity":"high"}]' '[{"severity":"blocker"}]'; do
  begin "review_unreadable_shape '$bad'"
  review 1 success "$(findings "$bad")" 1
  expect_decision RERUN_REVIEW
  end
done

begin "review_severity_padded"
review 1 success "$(findings '[{"severity":" critical "},{"severity":"info"}]')"
expect_decision FIX
expect_line 2 "Round 1 · CI green · critical 1 · major 0 → fix"
end

begin "review_findings_file_missing"
review 1 success "$CASE_DIR/absent.json" 1
expect_decision RERUN_REVIEW
end

begin "review_entry_no_severity"
review 1 success "$(findings '[{"file":"a"}]')" 1
expect_decision RERUN_REVIEW
end

begin "review_bad_round"
review 4 success "$(findings '[]')"
expect_status 2
end

begin "review_bad_ci"
review 1 maybe "$(findings '[]')"
expect_status 2
end

begin "unknown_subcommand"
run "$GATE" merge
expect_status 2
end

begin "rebuild_attempt1_impl"
run "$GATE" rebuild --attempt 1 --cause implementation
expect_decision REBUILD
expect_line 2 "Attempt 1 · cause implementation → rebuild"
end

begin "rebuild_attempt1_spec"
run "$GATE" rebuild --attempt 1 --cause spec
expect_decision REBUILD
expect_line 2 "Attempt 1 · cause spec → rebuild"
end

begin "rebuild_attempt1_review"
run "$GATE" rebuild --attempt 1 --cause review
expect_decision NEEDS_HUMAN
expect_line 2 "Attempt 1 · cause review → needs human (review was wrong)"
end

begin "rebuild_attempt2"
run "$GATE" rebuild --attempt 2 --cause plan
expect_decision NEEDS_HUMAN
expect_line 2 "Attempt 2 · cause plan → needs human (rebuild already used)"
end

begin "rebuild_bad_cause"
run "$GATE" rebuild --attempt 1 --cause other
expect_status 2
end

STATE="$FACTORY/state.sh"

pr_json() {
  local issues=$1 labels="[]" name
  shift
  for name in "$@"; do
    labels=$(jq -c --arg name "$name" '. + [{name: $name}]' <<< "$labels")
  done
  local body="" n
  for n in $issues; do
    case $n in
      */*) body+="Closes $n"$'\n' ;;
      *) body+="Closes #$n"$'\n' ;;
    esac
  done
  jq -cn --arg state "${PR_STATE:-OPEN}" --argjson labels "$labels" --arg body "$body" --arg head "${PR_HEAD:-$HEAD_SHA}" \
    '{number: 12, state: (if $state == "OPEN" then "open" else "closed" end), merged: ($state == "MERGED"), labels: $labels, body: $body,
      head: {sha: $head, ref: "factory/issue-7", repo: {full_name: "o/r"}}, base: {ref: "main", repo: {full_name: "o/r"}}}'
}

issue_json() {
  local labels="[]" name
  for name in "$@"; do
    labels=$(jq -c --arg name "$name" '. + [{name: $name}]' <<< "$labels")
  done
  jq -cn --argjson labels "$labels" '{number: 7, state: "open", labels: $labels}'
}

begin "state_normal"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-2 enhancement)
STUB_ISSUE_JSON=$(issue_json attempt-1 bug)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "factory=true"
expect_output "round=2"
expect_output "issue=7"
expect_output "attempt=1"
expect_log "curl GET /repos/o/r/pulls/12"
expect_log "curl GET /repos/o/r/issues/7"
end

begin "state_attempt_2"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1)
STUB_ISSUE_JSON=$(issue_json attempt-2)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "attempt=2"
end

begin "state_not_factory"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 review-round-1)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "factory=false"
expect_log_exactly "curl GET /repos/o/r/pulls/12"
end

begin "state_no_round"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 factory)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 3
expect_output "error=no-round-label"
end

begin "state_two_rounds"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1 review-round-2)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 3
expect_output "error=many-round-labels"
end

begin "state_no_issue"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json "" factory review-round-1)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 3
expect_output "error=no-linked-issue"
end

begin "state_two_issues"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json "7 8" factory review-round-1)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 3
expect_output "error=no-linked-issue"
end

begin "state_no_attempt_label"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-3)
STUB_ISSUE_JSON=$(issue_json)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "round=3"
expect_output "attempt=1"
end

begin "state_two_attempts"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1)
STUB_ISSUE_JSON=$(issue_json attempt-1 attempt-2)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 3
expect_output "error=many-attempt-labels"
end

begin "state_forge_fails"
export STUB_API_FAIL_ON="GET /repos/o/r/pulls/12"
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 1
end

begin "state_closed_pr"
export STUB_PR_JSON
STUB_PR_JSON=$(PR_STATE=CLOSED pr_json 7 factory review-round-3)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "open=false"
expect_log_exactly "curl GET /repos/o/r/pulls/12"
end

begin "state_merged_pr"
export STUB_PR_JSON
STUB_PR_JSON=$(PR_STATE=MERGED pr_json 7 factory review-round-1)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "open=false"
end

begin "state_other_repo_issue_ignored"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json "other/repo#7" factory review-round-1)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 3
expect_output "error=no-linked-issue"
expect_no_log "GET /repos/o/r/issues/"
end

begin "state_other_repo_issue_plus_own"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json "other/repo#7 9" factory review-round-1)
STUB_ISSUE_JSON=$(issue_json)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "issue=9"
end

begin "state_checks_the_head_commit"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1)
STUB_ISSUE_JSON=$(issue_json)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "act=yes"
expect_log "curl GET /repos/o/r/pulls/12/commits?verification=false&files=false&limit=50&page=1"
end

begin "state_needs_human_stops"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-2 needs-human)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "act=no"
expect_output "reason=needs-human"
expect_no_log "/commits"
expect_no_log "GET /repos/o/r/issues/"
end

begin "state_review_passed_stops"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-2 review-passed)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "act=no"
expect_output "reason=review-passed"
expect_no_log "/commits"
end

begin "state_building_stops"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1 building)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "act=no"
expect_output "reason=building"
end

begin "state_moved_on_stops"
export STUB_PR_JSON
STUB_PR_JSON=$(PR_HEAD=$OTHER_SHA pr_json 7 factory review-round-1)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "act=no"
expect_output "reason=moved-on"
expect_no_log "/commits"
end

begin "state_commit_by_someone_else_stops"
export STUB_PR_JSON
STUB_PR_COMMITS=$(commits "$HEAD_SHA" ownerone@example.com)
STUB_PR_JSON=$(pr_json 7 factory review-round-2)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "act=no"
expect_output "reason=not-the-app"
expect_no_log "GET /repos/o/r/issues/"
end

begin "state_head_missing_from_the_commits_stops"
export STUB_PR_JSON
STUB_PR_COMMITS=$(commits "$OTHER_SHA" factory@forgejo.invalid)
STUB_PR_JSON=$(pr_json 7 factory review-round-2)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 0
expect_output "reason=not-the-app"
end

begin "state_commit_unreadable_fails"
export STUB_PR_JSON STUB_API_FAIL_ON="GET */commits?*"
STUB_PR_JSON=$(pr_json 7 factory review-round-2)
run "$STATE" --repo o/r --pr 12 --head "$HEAD_SHA"
expect_status 1
expect_no_log "GET /repos/o/r/issues/"
end

begin "state_bad_head_refused"
run "$STATE" --repo o/r --pr 12 --head main
expect_status 2
expect_log_exactly ""
end

begin "state_missing_args"
run "$STATE" --pr 12
expect_status 2
end

APPLY="$FACTORY/apply.sh"

apply() {
  run "$APPLY" --repo o/r --pr "$1" --issue 7 --round "$2" --decision "$3" --summary "S x"
}

begin "apply_pass"
apply 12 2 PASS
expect_status 0
expect_log_exactly \
  "$(comment_call 12 "S x")" \
  "$(labels_read)" \
  "$(label_off 12 needs-fix)" \
  "$(labels_on 12 review-passed)" \
  "$(comment_call 7 "**Review gate:** pull request #12 is ready for you (S x). Staging runs its newest green commit; try it there, then merge or close it.")"
end

begin "apply_fix"
apply 12 2 FIX
expect_status 0
expect_log_exactly \
  "$(comment_call 12 "S x")" \
  "$(labels_read)" \
  "$(label_off 12 review-round-2)" \
  "$(labels_on 12 review-round-3 needs-fix building)"
end

begin "apply_fix_round3_refused"
apply 12 3 FIX
expect_status 2
expect_log_exactly ""
end

begin "apply_rerun_review"
apply 12 1 RERUN_REVIEW
expect_status 0
expect_log_exactly "$(comment_call 12 "S x")"
end

begin "apply_scrap"
apply 12 3 SCRAP
expect_status 0
expect_log_exactly \
  "$(comment_call 12 "S x")" \
  "$(comment_call 12 "Scrapped by the review gate; the branch is deleted. This pull request keeps the diff and every review.")" \
  "curl PATCH /repos/o/r/pulls/12 {\"state\":\"closed\"}" \
  "curl DELETE /repos/o/r/branches/factory/issue-7" \
  "$(labels_read)" \
  "$(labels_on 7 needs-human)" \
  "$(comment_call 7 "**Review gate:** pull request #12 was scrapped (S x). Its branch is deleted; the closed pull request keeps the diff and every review. The automatic analysis and rebuild do not exist yet, so the factory stops on this issue.")"
end

begin "apply_scrap_branch_already_gone"
export STUB_API_FAIL_ON="DELETE /repos/o/r/branches/*"
apply 12 3 SCRAP
expect_status 1
expect_log "$(labels_on 7 needs-human)"
expect_log "$(comment_call 7 "**Review gate:** pull request #12 was scrapped (S x). Its branch is deleted; the closed pull request keeps the diff and every review. The automatic analysis and rebuild do not exist yet, so the factory stops on this issue.")"
end

begin "apply_needs_human"
apply 12 1 NEEDS_HUMAN
expect_status 0
expect_log_exactly \
  "$(comment_call 12 "S x")" \
  "$(labels_read)" \
  "$(labels_on 12 needs-human)" \
  "$(labels_read)" \
  "$(labels_on 7 needs-human)" \
  "$(comment_call 7 "**Review gate:** pull request #12 needs you (S x). The factory does nothing more on it.")"
end

begin "apply_needs_human_no_issue"
run "$APPLY" --repo o/r --pr 12 --issue 0 --round 1 --decision NEEDS_HUMAN --summary "S x"
expect_status 0
expect_log_exactly \
  "$(comment_call 12 "S x")" \
  "$(labels_read)" \
  "$(labels_on 12 needs-human)"
end

begin "apply_rebuild"
apply 0 1 REBUILD
expect_status 0
expect_log_exactly \
  "$(comment_call 7 "S x")" \
  "$(labels_read)" \
  "$(label_off 7 needs-analysis)" \
  "$(label_off 7 attempt-1)" \
  "$(labels_on 7 attempt-2)"
end

begin "apply_rebuild_needs_human"
apply 0 1 NEEDS_HUMAN
expect_status 0
expect_log_exactly \
  "$(comment_call 7 "S x")" \
  "$(labels_read)" \
  "$(label_off 7 needs-analysis)" \
  "$(labels_on 7 needs-human)"
end

begin "apply_close_fails"
export STUB_API_FAIL_ON="PATCH /repos/o/r/pulls/12"
apply 12 3 SCRAP
expect_status 1
expect_no_log "/issues/7/labels"
end

RUN_GATE="$FACTORY/run-gate.sh"

run_gate() {
  run "$RUN_GATE" --repo o/r --pr 12 --head "$HEAD_SHA" --ci "$1" --findings "$2" --review-try "${3:-1}"
}

begin "run_gate_not_factory"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 enhancement)
run_gate success "$(findings '[]')"
expect_status 0
expect_output "Not a factory PR, nothing to do"
expect_log_exactly "curl GET /repos/o/r/pulls/12"
end

begin "run_gate_closed_pr"
export STUB_PR_JSON
STUB_PR_JSON=$(PR_STATE=CLOSED pr_json 7 factory review-round-3)
run_gate success "$(findings '[{"severity":"major"}]')"
expect_status 0
expect_output "PR is not open, nothing to do"
expect_no_log "POST /repos/o/r/issues/12/comments"
expect_no_log "/issues/7"
end

begin "run_gate_fix"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1)
STUB_ISSUE_JSON=$(issue_json attempt-1)
run_gate success "$(findings '[{"severity":"major"},{"severity":"major"}]')"
expect_status 0
expect_log "$(comment_call 12 "Round 1 · CI green · critical 0 · major 2 → fix")"
expect_log "$(label_off 12 review-round-1)"
expect_log "$(labels_on 12 review-round-2 needs-fix building)"
expect_output "decision=FIX"
expect_output "issue=7"
end

begin "run_gate_scrap"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-3)
STUB_ISSUE_JSON=$(issue_json attempt-1)
run_gate success "$(findings '[{"severity":"major"}]')"
expect_status 0
expect_log "$(comment_call 12 "Scrapped by the review gate; the branch is deleted. This pull request keeps the diff and every review.")"
expect_log "curl PATCH /repos/o/r/pulls/12 {\"state\":\"closed\"}"
expect_log "curl DELETE /repos/o/r/branches/factory/issue-7"
expect_log "$(labels_on 7 needs-human)"
end

begin "run_gate_ci_red"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-2)
STUB_ISSUE_JSON=$(issue_json)
run_gate failure "$CASE_DIR/absent.json"
expect_status 0
expect_log "$(comment_call 12 "Round 2 · CI red → fix")"
end

begin "run_gate_unreadable_twice"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1)
STUB_ISSUE_JSON=$(issue_json)
run_gate success "$(findings 'looks fine')" 2
expect_status 0
expect_log "$(labels_on 12 needs-human)"
expect_log "$(labels_on 7 needs-human)"
end

begin "run_gate_broken_state_no_round"
export STUB_PR_JSON
STUB_PR_JSON=$(pr_json 7 factory)
run_gate success "$(findings '[]')"
expect_status 1
expect_log "$(comment_call 12 "Factory state is broken (no-round-label) → needs human")"
expect_log "$(labels_on 12 needs-human)"
expect_no_log "/issues/7"
end

begin "run_gate_broken_state_two_attempts"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-2)
STUB_ISSUE_JSON=$(issue_json attempt-1 attempt-2)
run_gate success "$(findings '[]')"
expect_status 1
expect_log "$(comment_call 12 "Factory state is broken (many-attempt-labels) → needs human")"
expect_log "$(labels_on 7 needs-human)"
expect_no_log "[$(label_id review-passed)]"
end

begin "run_gate_not_the_app"
export STUB_PR_JSON
STUB_PR_COMMITS=$(commits "$HEAD_SHA" ownerone@example.com)
STUB_PR_JSON=$(pr_json 7 factory review-round-2)
run_gate success "$(findings '[{"severity":"major"}]')" 2
expect_status 0
expect_output "Nothing to do: not-the-app"
expect_output "decision=NONE"
expect_no_log "POST /repos/o/r/issues/12/comments"
expect_no_log "/issues/12/labels"
expect_no_log "/issues/7"
end

begin "run_gate_review_failed"
export STUB_PR_JSON STUB_ISSUE_JSON
STUB_PR_JSON=$(pr_json 7 factory review-round-1)
STUB_ISSUE_JSON=$(issue_json)
run "$RUN_GATE" --repo o/r --pr 12 --head "$HEAD_SHA" --ci success --review failed
expect_status 0
expect_log "$(comment_call 12 "Round 1 · CI green · review failed → needs human")"
expect_log "$(labels_on 12 needs-human)"
end

begin "run_gate_gh_down"
export STUB_API_FAIL_ON="GET /repos/o/r/pulls/12"
run_gate success "$(findings '[]')"
expect_status 1
expect_no_log "POST /repos/o/r/issues/12/comments"
end

begin "labels_all_created"
run "$FACTORY/labels.sh" --repo o/r
expect_status 0
for label in approved factory building review-round-1 review-round-2 review-round-3 needs-fix review-passed attempt-1 attempt-2 needs-analysis needs-human needs-info queued spec-ready; do
  if ! grep -qE "^curl PATCH /repos/o/r/labels/$(label_id "$label") \\{\"name\":\"$label\",\"color\":\"#[0-9a-f]{6}\",\"description\":\".+\"\\}$" "$STUB_LOG"; then
    fail "label $label not updated"
  fi
done
if [ "$(grep -c '^curl GET /repos/o/r/labels?limit=50&page=1$' "$STUB_LOG")" -ne 15 ]; then fail "expected 15 label lookups"; fi
if [ "$(wc -l < "$STUB_LOG")" -ne 30 ]; then fail "expected 30 calls"; fi
end

begin "labels_missing_created"
mkdir -p "$CASE_DIR/api"
export STUB_API_DIR="$CASE_DIR/api"
echo '[]' > "$CASE_DIR/api/GET__repos_o_r_labels_limit_50_page_1"
run "$FACTORY/labels.sh" --repo o/r
expect_status 0
expect_log 'curl POST /repos/o/r/labels {"name":"approved","color":"#0e8a16","description":"Spec approved by the owner: the implementation agent builds it"}'
expect_no_log "PATCH"
end

begin "labels_missing_repo"
run "$FACTORY/labels.sh"
expect_status 2
end

begin "apply_unknown_decision"
apply 12 1 MERGE
expect_status 2
expect_log_exactly ""
end

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
