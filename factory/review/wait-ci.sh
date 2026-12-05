#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
. "$(dirname "$0")/../forge.sh"

usage() {
  echo "usage: wait-ci.sh --repo OWNER/NAME --head SHA" >&2
  exit 2
}

repo=""
head=""
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:-}; shift 2 ;;
    --head) head=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] && [[ $head =~ ^[0-9a-f]{40}$ ]] || usage

wait_seconds=${FACTORY_WAIT_SECONDS:-30}
tries=${FACTORY_WAIT_TRIES:-80}
[[ $wait_seconds =~ ^[0-9]{1,3}$ ]] || wait_seconds=30
[[ $tries =~ ^[1-9][0-9]{0,3}$ ]] || tries=80

for ((try = 1; try <= tries; try++)); do
  ci=$(forge_commit_statuses "$repo" "$head" 2> /dev/null | jq -c '[.[] | select((.context // "") | startswith("CI / "))]' 2> /dev/null || echo '[]')
  if jq -e 'length > 0 and all(.[]; .state != "pending")' <<< "$ci" > /dev/null 2>&1; then
    failed=$(jq -c '[.[] | select(.state == "failure" or .state == "error")][0] // empty' <<< "$ci")
    if [ -z "$failed" ]; then
      echo "ci=success"
      exit 0
    fi
    job=$(jq -r '.context | ltrimstr("CI / ") | sub(" \\([a-z_]+\\)$"; "")' <<< "$failed" | tr -cd 'A-Za-z0-9 ._-' | cut -c1-60)
    url=$(jq -r '.url // ""' <<< "$failed")
    [[ $url =~ ^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9._~/-]*)?$ ]] || url=""
    echo "ci=failure"
    echo "job=${job:-CI}"
    echo "url=$url"
    exit 0
  fi
  if [ "$try" -lt "$tries" ]; then sleep "$wait_seconds"; fi
done
echo "ci=timeout"
