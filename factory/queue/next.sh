#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
. "$(dirname "$0")/../forge.sh"

usage() {
  echo "usage: next.sh --repo OWNER/NAME" >&2
  exit 2
}

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
. "$HERE/../config.sh"
FACTORY_OPEN_LIMIT=$(factory_open_limit)

repo=""
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || usage

pulls=$(forge_prs_open "$repo")
open=$(jq -s --arg repo "$repo" '[add // [] | .[] | select(.head.repo.full_name == $repo and any(.labels[]?; .name == "factory"))] | length' <<< "$pulls")
[[ $open =~ ^[0-9]+$ ]] || exit 1

listed=$(forge_issues_labelled "$repo" queued)
issues=$(jq -s '[add // [] | .[] | select(has("pull_request") | not)]' <<< "$listed")
dropped=$(jq -r '.[] | select(.state != "open" or (any(.labels[]; .name == "approved") | not) or any(.labels[]; .name == "needs-human")) | .number' <<< "$issues")
waiting=$(jq -r '[.[] | select(.state == "open" and any(.labels[]; .name == "approved") and (any(.labels[]; .name == "needs-human") | not))] | sort_by((if any(.labels[]; .name == "attempt-2") then 0 else 1 end), .number) | .[].number' <<< "$issues")

status=0

for issue in $dropped; do
  [[ $issue =~ ^[1-9][0-9]{0,6}$ ]] || continue
  if forge_issue_label "$repo" "$issue" -queued > /dev/null; then
    echo "dropped=$issue"
  else
    status=1
  fi
done

free=$((FACTORY_OPEN_LIMIT - open))
for issue in $waiting; do
  [[ $issue =~ ^[1-9][0-9]{0,6}$ ]] || continue
  if [ "$free" -le 0 ]; then
    echo "waiting=$issue"
    continue
  fi
  if ! forge_issue_label "$repo" "$issue" -queued > /dev/null; then
    status=1
    continue
  fi
  if forge_workflow_start "$repo" factory-implement.yml main "issue=$issue" > /dev/null; then
    echo "started=$issue"
    free=$((free - 1))
  else
    forge_issue_label "$repo" "$issue" +queued > /dev/null || true
    status=1
  fi
done

exit "$status"
