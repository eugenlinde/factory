#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
. "$(dirname "$0")/../forge.sh"

usage() {
  echo "usage: conflicts.sh --repo OWNER/NAME [--merged N]" >&2
  exit 2
}

repo=""
merged=""
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:-}; shift 2 ;;
    --merged) merged=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || usage
[ -z "$merged" ] || [[ $merged =~ ^[1-9][0-9]{0,6}$ ]] || usage

wait_seconds=${FACTORY_WAIT_SECONDS:-10}
[[ $wait_seconds =~ ^[0-9]{1,3}$ ]] || wait_seconds=10
tries=6

after=""
if [ -n "$merged" ]; then
  after=" after #$merged was merged"
fi

say() {
  forge_issue_comment "$repo" "$1" "**Conflict check:** $2"
}

read_pr() {
  local pr=$1 try view="" state="" previous="" result=UNKNOWN
  for ((try = 1; try <= tries; try++)); do
    view=$(forge_pr_view "$repo" "$pr" state,mergeable,labels) || return 1
    state=$(jq -r 'if .state != "OPEN" then "CLOSED" elif any(.labels[]?; .name == "needs-human" or .name == "building") then "SKIPPED" else .mergeable end' <<< "$view") || return 1
    if [ "$state" = CONFLICTING ] && [ "$previous" = CONFLICTING ]; then
      result=CONFLICTING
      break
    fi
    if [ "$state" != UNKNOWN ] && [ "$state" != CONFLICTING ]; then
      result=$state
      break
    fi
    previous=$state
    if [ "$try" -lt "$tries" ]; then sleep "$wait_seconds"; fi
  done
  echo "$result"
}

others_commits() {
  forge_pr_commits "$repo" "$1" |
    jq -s --arg bot "$(forge_bot_email)" 'add // [] | map(select((.parents | length) == 1 and (.commit.author.email // "") != $bot)) | length'
}

stop_on() {
  local pr=$1 issue=$2 text=$3
  forge_pr_label "$repo" "$pr" +needs-human || return 1
  forge_issue_label "$repo" "$issue" +needs-human || return 1
  say "$issue" "$text"
}

rebuild() {
  local pr=$1 issue=$2 deleted=0
  forge_issue_label "$repo" "$issue" -attempt-1 +attempt-2 +queued || return 1
  if ! forge_pr_close "$repo" "$pr" "Closed: in conflict with \`main\`. The issue is built again from its spec on the current \`main\`; this pull request keeps the diff and every review."; then
    forge_issue_label "$repo" "$issue" -attempt-2 -queued || true
    return 1
  fi
  forge_branch_delete "$repo" "factory/issue-$issue" > /dev/null || deleted=1
  say "$issue" "pull request #$pr was in conflict with \`main\`$after. Built again from the spec, first in line." || return 1
  return "$deleted"
}

check() {
  local pr=$1 issue=$2 state others labels
  state=$(read_pr "$pr") || return 1
  case $state in
    CONFLICTING) ;;
    MERGEABLE) echo "pr=$pr result=mergeable"; return 0 ;;
    CLOSED) echo "pr=$pr result=closed"; return 0 ;;
    SKIPPED) echo "pr=$pr result=skipped"; return 0 ;;
    *) echo "pr=$pr result=unknown"; return 0 ;;
  esac
  others=$(others_commits "$pr") || return 1
  [[ $others =~ ^[0-9]+$ ]] || return 1
  labels=$(forge_issue_view "$repo" "$issue" labels) || return 1
  jq -e 'type == "object"' <<< "$labels" > /dev/null 2>&1 || return 1
  if [ "$others" -gt 0 ]; then
    stop_on "$pr" "$issue" "pull request #$pr is in conflict with \`main\` and has your own commits, so the factory does not rebuild it. Resolve the conflict, or close it and remove and add \`approved\` to build it again." || return 1
    echo "pr=$pr result=own-commits"
  elif jq -e 'any(.labels[]?; .name == "attempt-2")' <<< "$labels" > /dev/null; then
    stop_on "$pr" "$issue" "pull request #$pr is in conflict with \`main\` again after its rebuild. The factory stops here." || return 1
    echo "pr=$pr result=limit"
  else
    rebuild "$pr" "$issue" || return 1
    echo "pr=$pr result=rebuild"
  fi
}

list=$(forge_prs_open "$repo")
rows=$(jq -rs --arg repo "$repo" 'add // [] | .[] | select(.head.repo.full_name == $repo and any(.labels[]?; .name == "factory")) | [(.number | tostring), .head.ref] | @tsv' <<< "$list")

status=0
while IFS=$'\t' read -r pr branch; do
  [ -n "$pr" ] || continue
  [[ $pr =~ ^[1-9][0-9]{0,6}$ ]] || continue
  [[ $branch =~ ^factory/issue-([1-9][0-9]{0,6})$ ]] || continue
  issue=${BASH_REMATCH[1]}
  if ! check "$pr" "$issue"; then
    echo "pr=$pr result=failed"
    status=1
  fi
done <<< "$rows"

exit "$status"
