#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: fetch.sh --dir DIR --ref REF" >&2
  echo "       fetches REF of GITHUB_REPOSITORY from GITHUB_SERVER_URL with the token in FETCH_TOKEN" >&2
  exit 2
}

dir=""
ref=""
while [ $# -gt 0 ]; do
  case $1 in
    --dir) dir=${2:-}; shift 2 ;;
    --ref) ref=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
repo=${GITHUB_REPOSITORY:-}
server=${GITHUB_SERVER_URL:-}
[ -n "$dir" ] && [ -n "$server" ] && [[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || usage
[[ $ref =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]{0,200}$ ]] && [[ $ref != *..* ]] || usage

git init -q "$dir"
git -C "$dir" -c http.extraHeader="Authorization: token ${FETCH_TOKEN:-}" fetch -q --depth 1 "${server%/}/$repo.git" "$ref"
git -C "$dir" checkout -q --detach FETCH_HEAD
echo "sha=$(git -C "$dir" rev-parse HEAD)"
