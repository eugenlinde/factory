#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
IMPLEMENT=$(dirname "$HERE")/implement
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

PASSED=0
FAILED=0
CASE=""
CASE_OK=1
STATUS=0
OUTPUT=""
BOT="factory <factory@forgejo.invalid>"

begin() {
  CASE=$1
  CASE_OK=1
  CASE_DIR="$WORK/$RANDOM$RANDOM"
  mkdir -p "$CASE_DIR/out"
  unset CLAUDE_CODE_OAUTH_TOKEN
  export FACTORY_CONFIG="$CASE_DIR/config" GITHUB_SERVER_URL="file://$CASE_DIR/server" FACTORY_TOKEN=token-x
  printf '%s\n' 'writable_paths=src/ docs/' > "$FACTORY_CONFIG"
  setup_repos
}

git_as() {
  git -c user.name=dev -c user.email=dev@example.com -c commit.gpgsign=false "$@"
}

setup_repos() {
  local seed="$CASE_DIR/seed"
  git init -q -b main "$seed"
  mkdir -p "$seed/src" "$seed/docs" "$seed/infra"
  printf 'class A {}\n' > "$seed/src/A.java"
  printf 'old\n' > "$seed/src/Old.java"
  printf 'notes\n' > "$seed/docs/a.md"
  printf 'deploy\n' > "$seed/infra/deploy.sh"
  printf 'test-results/\n' > "$seed/.gitignore"
  git -C "$seed" add -A
  git_as -C "$seed" commit -q -m first
  BASE=$(git -C "$seed" rev-parse HEAD)
  git init -q --bare "$CASE_DIR/server/owner/repo.git"
  git -C "$seed" push -q "$CASE_DIR/server/owner/repo.git" "HEAD:refs/heads/factory/issue-7"
  git clone -q --branch factory/issue-7 "$CASE_DIR/server/owner/repo.git" "$CASE_DIR/agent"
  git clone -q --branch factory/issue-7 "$CASE_DIR/server/owner/repo.git" "$CASE_DIR/trusted"
}

run() {
  OUTPUT=$("$@" 2>&1)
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

expect_refused() {
  expect_output "result=refused"
  if ! grep -qxF -- "$1" "$CASE_DIR/out/refused.txt" 2> /dev/null; then fail "refused.txt lacks: $1"; fi
  expect_nothing_pushed
}

expect_nothing_pushed() {
  if [ "$(git -C "$CASE_DIR/server/owner/repo.git" rev-parse refs/heads/factory/issue-7)" != "$BASE" ]; then fail "the branch moved"; fi
}

make_patch() {
  run "$IMPLEMENT/make-patch.sh" --code "$CASE_DIR/agent" --base "$BASE" --out "$CASE_DIR/work.patch"
}

apply_patch() {
  run "$IMPLEMENT/apply-patch.sh" --repo owner/repo --issue 7 --role "${1:-implement}" --base "$BASE" \
    --patch "$CASE_DIR/work.patch" --code "$CASE_DIR/trusted" --out "$CASE_DIR/out"
}

work() {
  make_patch
  apply_patch "$@"
}

echo "make-patch.sh"

begin "edits and new files are in the patch, ignored files are not"
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
printf 'class B {}\n' > "$CASE_DIR/agent/src/B.java"
mkdir -p "$CASE_DIR/agent/test-results"
printf 'shot\n' > "$CASE_DIR/agent/test-results/a.png"
make_patch
expect_status 0
expect_output "result=ok"
expect_output "files=2"
if ! grep -q '^+class B {}$' "$CASE_DIR/work.patch"; then fail "the new file is missing"; fi
if grep -q 'test-results' "$CASE_DIR/work.patch"; then fail "an ignored file is in the patch"; fi
end

begin "no change is an empty patch"
make_patch
expect_status 0
expect_output "result=empty"
expect_output "files=0"
end

begin "the Claude token in the work removes the patch and is not repeated"
export CLAUDE_CODE_OAUTH_TOKEN=claude-secret-value
printf 'String key = "claude-secret-value";\n' > "$CASE_DIR/agent/src/K.java"
make_patch
expect_status 0
expect_output "result=token"
expect_not_in_output "claude-secret-value"
if [ -e "$CASE_DIR/work.patch" ]; then fail "the patch was kept"; fi
end

begin "a base that is not a commit id is refused"
run "$IMPLEMENT/make-patch.sh" --code "$CASE_DIR/agent" --base main --out "$CASE_DIR/work.patch"
expect_status 2
end

echo "apply-patch.sh"

begin "work inside the writable places is committed by the factory and pushed"
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
printf 'class B {}\n' > "$CASE_DIR/agent/src/B.java"
rm "$CASE_DIR/agent/src/Old.java"
work
expect_status 0
expect_output "result=ok"
expect_output "files=3"
pushed=$(git -C "$CASE_DIR/server/owner/repo.git" log -1 --format='%P|%an <%ae>|%cn <%ce>|%s' refs/heads/factory/issue-7)
if [ "$pushed" != "$BASE|$BOT|$BOT|factory: implementation agent's work on issue 7" ]; then fail "pushed: $pushed"; fi
if [ "$(git -C "$CASE_DIR/server/owner/repo.git" show refs/heads/factory/issue-7:src/B.java)" != "class B {}" ]; then fail "the new file did not land"; fi
end

begin "relative paths from the job's workspace work, as the workflows pass them"
printf 'class B {}\n' > "$CASE_DIR/agent/src/B.java"
OUTPUT=$(cd "$CASE_DIR" && PATH="$HERE/stubs:$PATH" "$IMPLEMENT/make-patch.sh" --code agent --base "$BASE" --out work.patch 2>&1)
expect_output "result=ok"
OUTPUT=$(cd "$CASE_DIR" && PATH="$HERE/stubs:$PATH" "$IMPLEMENT/apply-patch.sh" --repo owner/repo --issue 7 --role implement --base "$BASE" \
  --patch work.patch --code trusted --out out 2>&1)
expect_output "result=ok"
if [ "$(git -C "$CASE_DIR/server/owner/repo.git" show refs/heads/factory/issue-7:src/B.java 2> /dev/null)" != "class B {}" ]; then fail "the new file did not land"; fi
end

begin "a fix is named as the fix agent's work"
printf 'class A { int y; }\n' > "$CASE_DIR/agent/src/A.java"
work fix
expect_output "result=ok"
if [ "$(git -C "$CASE_DIR/server/owner/repo.git" log -1 --format=%s refs/heads/factory/issue-7)" != "factory: fix agent's work on issue 7" ]; then fail "wrong message"; fi
end

begin "a file outside the writable places is refused"
printf 'evil\n' > "$CASE_DIR/agent/infra/deploy.sh"
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
work
expect_status 0
expect_refused "infra/deploy.sh (outside the writable places)"
if grep -q 'src/A.java' "$CASE_DIR/out/refused.txt"; then fail "an allowed file was listed"; fi
end

for FORBIDDEN in .forgejo/workflows/x.yml .github/workflows/x.yml .factory/config src/.forgejo/workflows/x.yml src/.github/x.yml src/.factory/check.sh src/CLAUDE.md docs/.claude/settings.json src/.git/config; do
  begin "a forbidden place is refused: $FORBIDDEN"
  mkdir -p "$(dirname "$CASE_DIR/agent/$FORBIDDEN")"
  printf 'x\n' > "$CASE_DIR/agent/$FORBIDDEN"
  git -C "$CASE_DIR/agent" add -f "$FORBIDDEN" 2> /dev/null
  work
  if [ "$FORBIDDEN" = src/.git/config ]; then
    case "$OUTPUT" in *"result=ok"*) fail "a .git path was applied" ;; esac
    expect_nothing_pushed
  else
    expect_refused "$FORBIDDEN (outside the writable places)"
  fi
  end
done

begin "a symbolic link is refused"
ln -s ../infra/deploy.sh "$CASE_DIR/agent/src/link"
work
expect_refused "src/link (a symbolic link)"
end

begin "a mode change is refused"
chmod +x "$CASE_DIR/agent/src/A.java"
work
expect_refused "src/A.java (a mode change)"
end

begin "a new executable file is refused"
printf '#!/bin/sh\n' > "$CASE_DIR/agent/src/run.sh"
chmod +x "$CASE_DIR/agent/src/run.sh"
work
expect_refused "src/run.sh (a mode change)"
end

begin "deleting a file outside the writable places is refused"
rm "$CASE_DIR/agent/infra/deploy.sh"
work
expect_refused "infra/deploy.sh (outside the writable places)"
end

begin "moving a file out of a forbidden place is refused"
git -C "$CASE_DIR/agent" mv infra/deploy.sh src/deploy.sh
work
expect_refused "infra/deploy.sh (outside the writable places)"
end

begin "a binary file over 1 MB is refused"
head -c 1100000 /dev/zero > "$CASE_DIR/agent/src/big.bin"
work
expect_refused "src/big.bin (a binary file over 1 MB)"
end

begin "a small binary file is applied"
head -c 1000 /dev/zero > "$CASE_DIR/agent/src/small.bin"
work
expect_output "result=ok"
end

begin "a large text file is applied"
seq 1 200000 > "$CASE_DIR/agent/src/numbers.txt"
work
expect_output "result=ok"
end

begin "an empty patch commits nothing"
work
expect_status 0
expect_output "result=empty"
expect_nothing_pushed
end

begin "a branch that moved since the agent started is not touched"
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
make_patch
printf 'z\n' > "$CASE_DIR/trusted/docs/z.md"
git -C "$CASE_DIR/trusted" add -A
git_as -C "$CASE_DIR/trusted" commit -q -m other
apply_patch
expect_status 0
expect_output "result=moved"
expect_nothing_pushed
end

begin "a patch that does not apply fails"
printf 'not a patch\n' > "$CASE_DIR/work.patch"
apply_patch
expect_status 0
expect_output "result=failed"
expect_nothing_pushed
end

begin "a push that is refused fails"
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
make_patch
rm -rf "$CASE_DIR/server"
apply_patch
expect_output "result=failed"
end

for ARGS in "--issue 07" "--role boss" "--base main" "--repo owner"; do
  begin "refused argument: $ARGS"
  touch "$CASE_DIR/work.patch"
  # shellcheck disable=SC2086
  run "$IMPLEMENT/apply-patch.sh" --repo owner/repo --issue 7 --role implement --base "$BASE" \
    --patch "$CASE_DIR/work.patch" --code "$CASE_DIR/trusted" --out "$CASE_DIR/out" ${ARGS%% *} "${ARGS#* }"
  expect_status 2
  end
done

echo "land.sh"

LAND=$(dirname "$HERE")/implement/land.sh

land_ready() {
  mkdir -p "$CASE_DIR/api"
  : > "$CASE_DIR/stub.log"
  export STUB_API_DIR="$CASE_DIR/api" STUB_LOG="$CASE_DIR/stub.log" GITHUB_REPOSITORY=owner/repo
  answer_api "GET /repos/owner/repo/pulls/41" '{"number": 41, "state": "open"}'
}

answer_api() {
  printf '%s\n' "$2" > "$STUB_API_DIR/$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-200)"
}

land() {
  local role=$1 work=$2 agent=${3:-success}
  OUTPUT=$(cd "$CASE_DIR" && PATH="$HERE/stubs:$PATH" "$LAND" --repo owner/repo --role "$role" --issue 7 --pr 41 --base "$BASE" \
    --work "$work" --patch "$CASE_DIR/work.patch" --dir "$CASE_DIR/landing" \
    --agent "$agent" --turns 3 --seconds 40 --cost 0.2 --denials 0 2>&1)
  STATUS=$?
}

comment_on() {
  grep -F "curl POST /repos/owner/repo/issues/$1/comments " "$STUB_LOG" | cut -d' ' -f4- | jq -r '.body' 2> /dev/null
}

begin "work that passes is pushed, read back and reported finished"
land_ready
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
make_patch
answer_api "GET /repos/owner/repo/compare/main...factory/issue-7" '{"commits": [{"sha": "x"}], "files": [{"filename": "src/A.java"}]}'
land implement ok
expect_status 0
if [ "$(git -C "$CASE_DIR/server/owner/repo.git" log -1 --format=%ae refs/heads/factory/issue-7)" != factory@forgejo.invalid ]; then fail "not pushed"; fi
case "$(comment_on 7)" in *"#41"*"3 turns"*) ;; *) fail "not reported finished: $(comment_on 7)" ;; esac
end

begin "refused work is not pushed and the pull request is told why"
land_ready
printf 'evil\n' > "$CASE_DIR/agent/infra/deploy.sh"
make_patch
land implement ok
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
expect_nothing_pushed
case "$(comment_on 41)" in *"infra/deploy.sh (outside the writable places)"*) ;; *) fail "the pull request is not told: $(comment_on 41)" ;; esac
end

begin "the Claude token in the work deletes the branch and tells the issue"
land_ready
land implement token
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
if ! grep -qxF "curl DELETE /repos/owner/repo/branches/factory/issue-7" "$STUB_LOG"; then fail "the branch was not deleted"; fi
case "$(comment_on 7)" in *"token"*) ;; *) fail "the issue is not told" ;; esac
end

begin "no work from the implementation agent closes the pull request"
land_ready
land implement empty failure
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
if ! grep -qF 'curl PATCH /repos/owner/repo/pulls/41 {"state":"closed"}' "$STUB_LOG"; then fail "not closed"; fi
end

begin "an agent job that left nothing behind counts as no work"
land_ready
land implement "" failure
if ! grep -qF 'curl PATCH /repos/owner/repo/pulls/41 {"state":"closed"}' "$STUB_LOG"; then fail "not closed"; fi
end

begin "no work from the fix agent stops the loop on both"
land_ready
land fix empty
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
case "$(comment_on 41)" in *"committed nothing"*) ;; *) fail "the pull request is not told: $(comment_on 41)" ;; esac
expect_nothing_pushed
end

begin "no work from the fix agent tells the pull request which calls were refused and what the agent said"
land_ready
OUTPUT=$(cd "$CASE_DIR" && PATH="$HERE/stubs:$PATH" "$LAND" --repo owner/repo --role fix --issue 7 --pr 41 --base "$BASE" \
  --work empty --patch "$CASE_DIR/work.patch" --dir "$CASE_DIR/landing" \
  --agent success --turns 21 --seconds 31 --cost 0.22 --denials 3 \
  --refused "Edit:frontend/src/lib/routes.ts,Write:frontend/e2e/plan-start.spec.ts" --said "$(printf 'The Edit tool was denied.' | base64)" 2>&1)
STATUS=$?
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
case "$(comment_on 41)" in *"committed nothing"*"Refused tool calls (3 in all): \`Edit frontend/src/lib/routes.ts\`, \`Write frontend/e2e/plan-start.spec.ts\`."*"> The Edit tool was denied."*) ;; *) fail "the pull request is not told why: $(comment_on 41)" ;; esac
end

begin "refused calls and last words in another shape are left out, the report still goes out"
land_ready
OUTPUT=$(cd "$CASE_DIR" && PATH="$HERE/stubs:$PATH" "$LAND" --repo owner/repo --role fix --issue 7 --pr 41 --base "$BASE" \
  --work empty --patch "$CASE_DIR/work.patch" --dir "$CASE_DIR/landing" \
  --agent success --turns 21 --seconds 31 --cost 0.22 --denials 3 --refused 'Edit:x; id' --said '<b>' 2>&1)
case "$(comment_on 41)" in *"committed nothing"*"3 tool calls were refused"*) ;; *) fail "the pull request is not told: $(comment_on 41)" ;; esac
case "$(comment_on 41)" in *"; id"* | *"<b>"*) fail "junk reached the comment" ;; esac
end

begin "a branch that moved is reported as moved"
land_ready
printf 'class A { int x; }\n' > "$CASE_DIR/agent/src/A.java"
make_patch
printf 'z\n' > "$CASE_DIR/trusted/docs/z.md"
git -C "$CASE_DIR/trusted" add -A
git_as -C "$CASE_DIR/trusted" commit -q -m other
git -C "$CASE_DIR/trusted" push -q "$CASE_DIR/server/owner/repo.git" HEAD:refs/heads/factory/issue-7
land fix ok
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
case "$(comment_on 41)" in *"Fix agent"*) ;; *) fail "the pull request is not told" ;; esac
end

for ARGS in "--role boss" "--issue 07" "--pr x" "--base main" "--work maybe" "--turns 1x"; do
  begin "land refuses: $ARGS"
  land_ready
  # shellcheck disable=SC2086
  OUTPUT=$("$LAND" --repo owner/repo --role fix --issue 7 --pr 41 --base "$BASE" --work ok --patch "$CASE_DIR/work.patch" --dir "$CASE_DIR/landing" \
    --agent success --turns 3 --seconds 40 --cost 0.2 --denials 0 ${ARGS%% *} "${ARGS#* }" 2>&1)
  STATUS=$?
  expect_status 2
  if [ -s "$STUB_LOG" ]; then fail "the forge was called"; fi
  end
done

echo "fetch.sh"

FETCH=$(dirname "$HERE")/fetch.sh

begin "a branch is fetched into a new checkout at its newest commit"
run env GITHUB_REPOSITORY=owner/repo FETCH_TOKEN=t "$FETCH" --dir "$CASE_DIR/fetched" --ref factory/issue-7
expect_status 0
expect_output "sha=$BASE"
if [ "$(git -C "$CASE_DIR/fetched" rev-parse HEAD)" != "$BASE" ]; then fail "not checked out"; fi
if [ "$(cat "$CASE_DIR/fetched/src/A.java")" != "class A {}" ]; then fail "no files"; fi
if git -C "$CASE_DIR/fetched" config --get-regexp 'extraheader' > /dev/null; then fail "the token was kept in the checkout"; fi
end

begin "a ref that does not exist fails"
run env GITHUB_REPOSITORY=owner/repo FETCH_TOKEN=t "$FETCH" --dir "$CASE_DIR/fetched" --ref nope
if [ "$STATUS" -eq 0 ]; then fail "exit status 0"; fi
end

for REF in "-x" "a b" "../main" ""; do
  begin "refused ref: '$REF'"
  run env GITHUB_REPOSITORY=owner/repo FETCH_TOKEN=t "$FETCH" --dir "$CASE_DIR/fetched" --ref "$REF"
  expect_status 2
  end
done

begin "a repository that is not owner/name is refused"
run env GITHUB_REPOSITORY=owner FETCH_TOKEN=t "$FETCH" --dir "$CASE_DIR/fetched" --ref main
expect_status 2
end

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
