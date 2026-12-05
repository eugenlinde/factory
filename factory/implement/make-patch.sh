#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: make-patch.sh --code DIR --base SHA --out FILE" >&2
  exit 2
}

code=""
base=""
out=""
while [ $# -gt 0 ]; do
  case $1 in
    --code) code=${2:-}; shift 2 ;;
    --base) base=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[ -d "$code" ] && [[ $base =~ ^[0-9a-f]{40}$ ]] && [ -n "$out" ] || usage

git -C "$code" add -A
git -C "$code" diff --cached --binary --full-index "$base" > "$out"
files=$(git -C "$code" diff --cached --name-only "$base" | wc -l | tr -d ' ')

token=${CLAUDE_CODE_OAUTH_TOKEN:-}
if [ -n "$token" ] && grep -qF -- "$token" "$out"; then
  rm -f "$out"
  echo "result=token"
  echo "files=$files"
  exit 0
fi

if [ "$files" -eq 0 ]; then
  echo "result=empty"
else
  echo "result=ok"
fi
echo "files=$files"
