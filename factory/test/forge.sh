#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
FORGE=$(dirname "$HERE")/forge.sh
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
  unset STUB_API_FAIL_ON STUB_PR_JSON STUB_ISSUE_JSON STUB_COMMENTS_JSON
  export STUB_LOG="$CASE_DIR/stub.log" STUB_API_DIR="$CASE_DIR/api"
  export GITHUB_SERVER_URL=https://forge.test/ FACTORY_TOKEN=token-x
}

forge() {
  OUTPUT=$(PATH="$HERE/stubs:$PATH" bash -c '. "$1"; shift; "$@"' forge "$FORGE" "$@" 2>&1)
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
    sed 's/^/       log: /' "$STUB_LOG"
  fi
}

expect_status() {
  if [ "$STATUS" -ne "$1" ]; then fail "exit status $STATUS, expected $1"; fi
}

expect_output() {
  if [ "$OUTPUT" != "$1" ]; then fail "output '$OUTPUT', expected '$1'"; fi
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

expect_no_log() {
  if grep -qF -- "$1" "$STUB_LOG"; then fail "unexpected call: $1"; fi
}

label_id() {
  grep -nxF -- "$1" "$HERE/labels.txt" | cut -d: -f1
}

answer() {
  printf '%s\n' "$2" > "$STUB_API_DIR/$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-200)"
}

pulls() {
  local from=$1 to=$2
  jq -cn --argjson from "$from" --argjson to "$to" '[range($from; $to + 1) | {number: ., head: {ref: "b\(.)", sha: "s\(.)", repo: {full_name: "o/r"}}, base: {repo: {full_name: "o/r"}}, labels: []}]'
}

pull() {
  jq -cn --arg state "$1" --argjson merged "$2" '{number: 12, state: $state, merged: $merged, title: "T", body: "Closes #7", html_url: "https://forge.test/o/r/pulls/12",
    user: {login: "ownerone"}, labels: [{id: 1, name: "factory"}], mergeable: true,
    head: {sha: "abc", ref: "factory/issue-7", repo: {full_name: "o/r"}}, base: {ref: "main", repo: {full_name: "o/r"}},
    created_at: "2026-12-01T10:00:00+02:00", merged_at: null}'
}

echo "labels"

begin "a label change looks the ids up once by name, removes, then adds"
forge forge_pr_label o/r 12 -needs-fix +review-passed +needs-human
expect_status 0
expect_log_exactly \
  "curl GET /repos/o/r/labels?limit=50&page=1" \
  "curl DELETE /repos/o/r/issues/12/labels/$(label_id needs-fix)" \
  "curl POST /repos/o/r/issues/12/labels {\"labels\":[$(label_id review-passed),$(label_id needs-human)]}"
end

begin "removing a label the repository does not have is nothing to do"
forge forge_issue_label o/r 7 -no-such-label
expect_status 0
expect_log_exactly "curl GET /repos/o/r/labels?limit=50&page=1"
end

begin "adding a label the repository does not have fails and adds nothing"
forge forge_issue_label o/r 7 +no-such-label
expect_status 1
expect_no_log "POST"
end

begin "a label operation without + or - is refused before any call"
forge forge_issue_label o/r 7 approved
expect_status 2
expect_log_exactly ""
end

begin "the label lookup reads every page"
answer "GET /repos/o/r/labels?limit=50&page=1" "$(jq -cn '[range(1; 51) | {id: ., name: "l\(.)"}]')"
answer "GET /repos/o/r/labels?limit=50&page=2" '[{"id":77,"name":"late"}]'
forge forge_issue_label o/r 7 +late
expect_status 0
expect_log_exactly \
  "curl GET /repos/o/r/labels?limit=50&page=1" \
  "curl GET /repos/o/r/labels?limit=50&page=2" \
  "curl POST /repos/o/r/issues/7/labels {\"labels\":[77]}"
end

begin "an existing label is updated, a new one created"
forge forge_label_ensure o/r factory 5319e7 "Factory PR"
expect_status 0
forge forge_label_ensure o/r brand-new 000000 "New"
expect_status 0
expect_log_exactly \
  "curl GET /repos/o/r/labels?limit=50&page=1" \
  "curl PATCH /repos/o/r/labels/$(label_id factory) {\"name\":\"factory\",\"color\":\"#5319e7\",\"description\":\"Factory PR\"}" \
  "curl GET /repos/o/r/labels?limit=50&page=1" \
  "curl POST /repos/o/r/labels {\"name\":\"brand-new\",\"color\":\"#000000\",\"description\":\"New\"}"
end

echo "pagination"

begin "120 open pull requests are all read, page by page"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" "$(pulls 1 50)"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=2" "$(pulls 51 100)"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=3" "$(pulls 101 120)"
OUTPUT=$(PATH="$HERE/stubs:$PATH" bash -c '. "$1"; forge_prs_open o/r | jq "length"' forge "$FORGE" 2>&1)
expect_output 120
expect_log_exactly \
  "curl GET /repos/o/r/pulls?state=open&limit=50&page=1" \
  "curl GET /repos/o/r/pulls?state=open&limit=50&page=2" \
  "curl GET /repos/o/r/pulls?state=open&limit=50&page=3"
end

begin "a full last page asks for one more, which is empty"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" "$(pulls 1 50)"
OUTPUT=$(PATH="$HERE/stubs:$PATH" bash -c '. "$1"; forge_prs_open o/r | jq "length"' forge "$FORGE" 2>&1)
expect_output 50
expect_log_exactly \
  "curl GET /repos/o/r/pulls?state=open&limit=50&page=1" \
  "curl GET /repos/o/r/pulls?state=open&limit=50&page=2"
end

begin "a failing page fails the whole list"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" "$(pulls 1 50)"
export STUB_API_FAIL_ON="GET /repos/o/r/pulls?state=open&limit=50&page=2"
forge forge_prs_open o/r
expect_status 1
end

begin "an answer that is not a list fails"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" '{"message":"x"}'
forge forge_prs_open o/r
expect_status 1
end

echo "pull requests"

begin "an open pull request reads as OPEN, with its own fields"
export STUB_PR_JSON
STUB_PR_JSON=$(pull open false)
forge forge_pr_view o/r 12 state,headRefOid,headRefName,isCrossRepository,author,mergeable,closingIssuesReferences
expect_status 0
expect_output '{"state":"OPEN","author":{"login":"ownerone"},"headRefOid":"abc","headRefName":"factory/issue-7","isCrossRepository":false,"mergeable":"MERGEABLE","closingIssuesReferences":[{"number":7,"url":"https://forge.test/o/r/issues/7"}]}'
expect_log_exactly "curl GET /repos/o/r/pulls/12"
end

begin "a merged pull request reads as MERGED"
export STUB_PR_JSON
STUB_PR_JSON=$(pull closed true)
forge forge_pr_view o/r 12 state .state
expect_output MERGED
end

begin "a closed, unmerged pull request reads as CLOSED"
export STUB_PR_JSON
STUB_PR_JSON=$(pull closed false)
forge forge_pr_view o/r 12 state .state
expect_output CLOSED
end

begin "a pull request from another repository is cross-repository"
export STUB_PR_JSON
STUB_PR_JSON=$(pull open false | jq -c '.head.repo.full_name = "fork/r"')
forge forge_pr_view o/r 12 isCrossRepository .isCrossRepository
expect_output true
end

begin "a pull request in conflict reads as CONFLICTING"
export STUB_PR_JSON
STUB_PR_JSON=$(pull open false | jq -c '.mergeable = false')
forge forge_pr_view o/r 12 mergeable .mergeable
expect_output CONFLICTING
end

begin "a failed HTTP call returns non-zero"
export STUB_API_FAIL_ON="GET /repos/o/r/pulls/12"
forge forge_pr_view o/r 12 state
expect_status 1
end

begin "without a token nothing is called"
unset FACTORY_TOKEN
forge forge_pr_view o/r 12 state
expect_status 1
expect_log_exactly ""
end

begin "pull requests merged since a day, with their comments, times in UTC"
answer "GET /repos/o/r/pulls?state=closed&sort=recentclose&limit=50&page=1" "$(jq -cn '[
  {number: 3, title: "new", merged: true, merged_at: "2026-12-02T01:00:00+02:00", created_at: "2026-12-01T00:00:00Z", labels: []},
  {number: 2, title: "closed", merged: false, merged_at: null, created_at: "2026-12-01T00:00:00Z", labels: []},
  {number: 1, title: "old", merged: true, merged_at: "2026-11-20T00:00:00Z", created_at: "2026-11-19T00:00:00Z", labels: []}]')"
answer "GET /repos/o/r/issues/3/comments?limit=50&page=1" '[{"user":{"login":"bot"},"body":"Round 1 x","created_at":"2026-12-02T00:00:00Z"}]'
forge forge_prs_merged_since o/r 2026-12-01 number,mergedAt,comments
expect_output '[{"number":3,"mergedAt":"2026-12-01T23:00:00Z","comments":[{"author":{"login":"bot"},"body":"Round 1 x","createdAt":"2026-12-02T00:00:00Z"}]}]'
end

begin "the pull requests of a commit: open ones with it as head, and the one it merged"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" "$(pulls 1 3)"
answer "GET /repos/o/r/commits/s2/pull" '{"number":9,"merged_at":"2026-12-01T00:00:00Z"}'
forge forge_commit_prs o/r s2 '[.[].number] | join(" ")'
expect_output "2 9"
end

begin "a commit no pull request merged gives only the open ones"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" "$(pulls 1 3)"
answer "GET /repos/o/r/commits/s3/pull" '{"message":"not found"}'
printf '22\n' > "$STUB_API_DIR/$(printf '%s' "GET /repos/o/r/commits/s3/pull" | tr -c 'A-Za-z0-9._-' '_').exit"
forge forge_commit_prs o/r s3 '[.[].number] | join(" ")'
expect_output "3"
end

begin "the open pull requests from a branch"
answer "GET /repos/o/r/pulls?state=open&limit=50&page=1" "$(pulls 1 3 | jq -c '.[1].head.repo.full_name = "fork/r"')"
forge forge_prs_open_from o/r b2
expect_output '[{"number":2,"isCrossRepository":true}]'
end

begin "closing comments first, then closes"
forge forge_pr_close o/r 12 "Bye"
expect_status 0
expect_log_exactly \
  "curl POST /repos/o/r/issues/12/comments {\"body\":\"Bye\"}" \
  "curl PATCH /repos/o/r/pulls/12 {\"state\":\"closed\"}"
end

begin "a pull request is merged at the head the caller saw"
forge forge_pr_merge o/r 12 0123456789abcdef0123456789abcdef01234567
expect_status 0
expect_log_exactly "curl POST /repos/o/r/pulls/12/merge {\"Do\":\"merge\",\"head_commit_id\":\"0123456789abcdef0123456789abcdef01234567\",\"delete_branch_after_merge\":true}"
end

begin "a merge without a full commit id is refused"
forge forge_pr_merge o/r 12 abc123
expect_status 2
expect_log_exactly ""
end

begin "a merge with a bad number is refused"
forge forge_pr_merge o/r 9/../../x 0123456789abcdef0123456789abcdef01234567
expect_status 2
expect_log_exactly ""
end

begin "a refused merge fails"
export STUB_API_FAIL_ON="POST /repos/o/r/pulls/12/merge*"
forge forge_pr_merge o/r 12 0123456789abcdef0123456789abcdef01234567
if [ "$STATUS" -eq 0 ]; then fail "exit status 0, expected non-zero"; fi
end

echo "issues"

begin "an issue with its comments, in the shape the scripts read"
export STUB_ISSUE_JSON STUB_COMMENTS_JSON
STUB_ISSUE_JSON='{"number":7,"state":"closed","title":"T","body":"B","html_url":"https://forge.test/o/r/issues/7","user":{"login":"o"},"labels":[{"id":3,"name":"x"}]}'
STUB_COMMENTS_JSON='[{"user":{"login":"o"},"body":"hi","created_at":"2026-12-01T00:00:00Z"}]'
forge forge_issue_view o/r 7 number,state,author,labels,url,comments
expect_output '{"number":7,"url":"https://forge.test/o/r/issues/7","labels":[{"name":"x"}],"state":"CLOSED","author":{"login":"o"},"comments":[{"author":{"login":"o"},"body":"hi","createdAt":"2026-12-01T00:00:00Z"}]}'
expect_log_exactly \
  "curl GET /repos/o/r/issues/7" \
  "curl GET /repos/o/r/issues/7/comments?limit=50&page=1"
end

begin "an issue that is not an object fails"
export STUB_ISSUE_JSON=null
forge forge_issue_view o/r 7 state
expect_status 5
end

begin "label events come from the timeline"
answer "GET /repos/o/r/issues/7/timeline?limit=50&page=1" '[{"type":"comment","body":"x","user":{"login":"a"}},
  {"type":"label","body":"1","label":{"name":"approved"},"user":{"login":"a"}},
  {"type":"label","body":"","label":{"name":"approved"},"user":{"login":"b"}}]'
forge forge_issue_events o/r 7
expect_output '[{"event":"labeled","label":{"name":"approved"},"actor":{"login":"a"},"created_at":null},{"event":"unlabeled","label":{"name":"approved"},"actor":{"login":"b"},"created_at":null}]'
end

begin "a new body is written before the labels change"
printf 'line 1\nline "2"\n' > "$CASE_DIR/body.md"
forge forge_issue_set_body o/r 7 "$CASE_DIR/body.md" +spec-ready
expect_status 0
expect_log_exactly \
  "curl PATCH /repos/o/r/issues/7 {\"body\":\"line 1\\nline \\\"2\\\"\\n\"}" \
  "curl GET /repos/o/r/labels?limit=50&page=1" \
  "curl POST /repos/o/r/issues/7/labels {\"labels\":[$(label_id spec-ready)]}"
end

begin "labelled issues leave pull requests out"
answer "GET /repos/o/r/issues?state=all&type=issues&labels=queued&limit=50&page=1" '[{"number":1,"pull_request":null},{"number":2,"pull_request":{"merged":false}}]'
forge forge_issues_labelled o/r queued
expect_output '[{"number":1}]'
end

begin "an issue is created from a file, verbatim"
printf '%s\n%s\n' "a \"quoted\" \$HOME" 'line 2' > "$CASE_DIR/body.md"
answer "POST /repos/o/r/issues" '{"number":41}'
forge forge_issue_create o/r "T" "$CASE_DIR/body.md"
expect_status 0
expect_output 41
expect_log_exactly "curl POST /repos/o/r/issues {\"title\":\"T\",\"body\":\"a \\\"quoted\\\" \$HOME\\nline 2\\n\"}"
end

begin "an issue is created with its labels in the same call"
printf 'B\n' > "$CASE_DIR/body.md"
answer "GET /repos/o/r/labels?limit=50&page=1" '[{"id":4,"name":"bug"},{"id":9,"name":"needs-owner"}]'
answer "POST /repos/o/r/issues" '{"number":42}'
forge forge_issue_create o/r "T" "$CASE_DIR/body.md" needs-owner
expect_status 0
expect_output 42
expect_log 'curl POST /repos/o/r/issues {"title":"T","body":"B\n","labels":[9]}'
end

begin "an issue with a label the repository lacks is not created"
printf 'B\n' > "$CASE_DIR/body.md"
answer "GET /repos/o/r/labels?limit=50&page=1" '[{"id":4,"name":"bug"}]'
forge forge_issue_create o/r "T" "$CASE_DIR/body.md" needs-owner
expect_status 1
if grep -q 'curl POST' "$STUB_LOG"; then fail "the issue was created"; fi
end

begin "a created issue without a number fails"
printf 'B\n' > "$CASE_DIR/body.md"
answer "POST /repos/o/r/issues" '{}'
forge forge_issue_create o/r "T" "$CASE_DIR/body.md"
if [ "$STATUS" -eq 0 ]; then fail "exit status 0, expected non-zero"; fi
end

begin "an issue is closed"
forge forge_issue_close o/r 9
expect_status 0
expect_log_exactly "curl PATCH /repos/o/r/issues/9 {\"state\":\"closed\"}"
end

begin "closing an issue with a bad number is refused"
forge forge_issue_close o/r 9/../../x
expect_status 2
expect_log_exactly ""
end

echo "branches, commits, diffs"

begin "a branch reads as a ref with its commit"
answer "GET /repos/o/r/branches/factory/issue-7" '{"name":"factory/issue-7","commit":{"id":"abc"}}'
forge forge_branch_get o/r factory/issue-7 .object.sha
expect_output abc
end

begin "a compare lists its commits oldest first"
answer "GET /repos/o/r/compare/main...factory/issue-7" '{"commits":[{"sha":"new"},{"sha":"old"}],"files":[]}'
forge forge_compare o/r main factory/issue-7
expect_output '{"commits":[{"sha":"old"},{"sha":"new"}],"files":[]}'
end

begin "a compare diff is the diff of the pull request between the two"
answer "GET /repos/o/r/pulls/main/factory/issue-7" '{"number":12}'
answer "GET /repos/o/r/pulls/12.diff" 'diff --git a/x b/x'
forge forge_compare_diff o/r main factory/issue-7
expect_output 'diff --git a/x b/x'
end

begin "a commit diff"
answer "GET /repos/o/r/git/commits/abc.diff" 'diff --git a/y b/y'
forge forge_commit_diff o/r abc
expect_output 'diff --git a/y b/y'
end

echo "actions"

begin "a commit's statuses, as context, state and address"
answer "GET /repos/o/r/commits/abc/status?limit=50" '{"state":"pending","statuses":[{"context":"CI / test (pull_request)","status":"failure","target_url":"https://forge.test/o/r/actions/runs/3/jobs/1"}]}'
forge forge_commit_statuses o/r abc
expect_output '[{"context":"CI / test (pull_request)","state":"failure","url":"https://forge.test/o/r/actions/runs/3/jobs/1"}]'
end


begin "a workflow is started with its ref and one input"
forge forge_workflow_start o/r implement.yml main issue=7
expect_status 0
expect_log_exactly "curl POST /repos/o/r/actions/workflows/implement.yml/dispatches {\"ref\":\"main\",\"inputs\":{\"issue\":\"7\"}}"
end

begin "curl reads no .curlrc: -q is its first argument for a read and a write"
mkdir -p "$CASE_DIR/spy"
cat > "$CASE_DIR/spy/curl" <<SPY
#!/usr/bin/env bash
printf '%s\n' "\$1" >> "$CASE_DIR/first"
exec "$HERE/stubs/curl" "\$@"
SPY
chmod +x "$CASE_DIR/spy/curl"
answer "GET /repos/o/r/pulls/12" '{"number":12}'
OUTPUT=$(PATH="$CASE_DIR/spy:$HERE/stubs:$PATH" bash -c '. "$1"; forge_issue_comment o/r 12 Hi && forge_pr_view o/r 12' forge "$FORGE" 2>&1)
STATUS=$?
expect_status 0
OUTPUT=$(cat "$CASE_DIR/first" 2> /dev/null)
expect_output "-q
-q"
end

begin "a workflow input without = is refused"
forge forge_workflow_start o/r implement.yml main issue
expect_status 2
expect_log_exactly ""
end

begin "labels.sh creates every label the factory sets"
created=$(sed -nE 's/^label ([a-z0-9-]+) .*/\1/p' "$HERE/../labels.sh" | sort)
used=$(sort "$HERE/labels.txt")
missing=$(comm -13 <(printf '%s\n' "$created") <(printf '%s\n' "$used") | paste -sd ' ' -)
[ -z "$missing" ] || fail "labels.sh does not create: $missing"
end

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
