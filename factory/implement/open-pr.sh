#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
. "$(dirname "$0")/../forge.sh"

usage() {
  echo "usage: open-pr.sh --repo OWNER/NAME --issue N --title-file FILE --code DIR" >&2
  echo "       --code: a checkout of main's newest commit; the first, empty commit is made there and pushed" >&2
  exit 2
}

repo=""
issue=""
title_file=""
code=""
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:-}; shift 2 ;;
    --issue) issue=${2:-}; shift 2 ;;
    --title-file) title_file=${2:-}; shift 2 ;;
    --code) code=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] && [[ $issue =~ ^[1-9][0-9]{0,6}$ ]] && [ -f "$title_file" ] && [ -d "$code" ] || usage

branch="factory/issue-$issue"
commit_id='^[0-9a-f]{40}$'

stop() {
  echo "$1" >&2
  exit 1
}

server=${GITHUB_SERVER_URL:-}
[ -n "$server" ] || stop "GITHUB_SERVER_URL is not set"

main=$(forge_branch_get "$repo" main .object.sha)
[[ $main =~ $commit_id ]] || stop "Could not read main's commit"
[ "$(git -C "$code" rev-parse HEAD 2> /dev/null)" = "$main" ] || stop "The checkout is not main's newest commit"

if forge_branch_get "$repo" "$branch" > /dev/null 2>&1; then
  forge_branch_delete "$repo" "$branch" > /dev/null
fi

GIT_AUTHOR_NAME=$(forge_bot_name) GIT_AUTHOR_EMAIL=$(forge_bot_email) \
  GIT_COMMITTER_NAME=$(forge_bot_name) GIT_COMMITTER_EMAIL=$(forge_bot_email) \
  git -C "$code" -c commit.gpgsign=false commit --allow-empty --no-verify -q -m "factory: start of issue $issue" \
  || stop "Could not make the first commit"
git -C "$code" -c http.extraHeader="Authorization: token ${FACTORY_TOKEN:-}" push -q "${server%/}/$repo.git" "HEAD:refs/heads/$branch" \
  || stop "Could not push the branch"

remove_branch() {
  forge_branch_delete "$repo" "$branch" > /dev/null 2>&1 || true
}

title=$(head -n 1 "$title_file" | cut -c1-200)
body=$(mktemp)
cat > "$body" <<TEXT
Closes #$issue

Written by the factory's implementation agent from the text of issue #$issue.

The first commit is empty on purpose: the pull request has to exist before the agent's commit arrives, so that the commit starts CI. The agent cannot run commands, so nothing here has been compiled or tested by it. CI is the first test of this code.
TEXT

if ! created=$(forge_pr_create "$repo" "$title" "$branch" main "$body"); then
  remove_branch
  stop "Could not open the pull request"
fi
number=$(jq -r '.number // "" | tostring' <<< "$created" 2>/dev/null || true)
if [[ ! $number =~ ^[1-9][0-9]{0,6}$ ]]; then
  remove_branch
  stop "The pull request's number could not be read"
fi

if ! forge_pr_add_labels "$repo" "$number" factory building review-round-1 > /dev/null; then
  remove_branch
  stop "Could not label the pull request"
fi

echo "pr=$number"
echo "branch=$branch"
