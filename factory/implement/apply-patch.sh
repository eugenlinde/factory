#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
. "$HERE/../forge.sh"
# shellcheck disable=SC1091
. "$HERE/../config.sh"

usage() {
  echo "usage: apply-patch.sh --repo OWNER/NAME --issue N --role implement|fix --base SHA --patch FILE --code DIR --out DIR" >&2
  exit 2
}

repo=""
issue=""
role=""
base=""
patch=""
code=""
out=""
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:-}; shift 2 ;;
    --issue) issue=${2:-}; shift 2 ;;
    --role) role=${2:-}; shift 2 ;;
    --base) base=${2:-}; shift 2 ;;
    --patch) patch=${2:-}; shift 2 ;;
    --code) code=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] && [[ $issue =~ ^[1-9][0-9]{0,6}$ ]] && [[ $base =~ ^[0-9a-f]{40}$ ]] || usage
[ -f "$patch" ] && [ -d "$code" ] && [ -n "$out" ] || usage
case $role in
  implement) who="implementation agent" ;;
  fix) who="fix agent" ;;
  *) usage ;;
esac
writable=$(factory_writable_paths) || exit 2

mkdir -p "$out"
out=$(cd "$out" && pwd)
refused="$out/refused.txt"
: > "$refused"
files=0

result() {
  echo "result=$1"
  echo "files=$files"
  exit 0
}

inside() {
  local path=$1 prefix part found=1 parts=()
  [[ $path != *[[:cntrl:]]* ]] || return 1
  for prefix in $writable; do
    [[ $path == "$prefix"* ]] && found=0
  done
  [ "$found" -eq 0 ] || return 1
  IFS=/ read -r -a parts <<< "$path"
  for part in "${parts[@]}"; do
    [ -n "$part" ] && [ "$part" != . ] && [ "$part" != .. ] || return 1
    case $(printf '%s' "$part" | tr '[:upper:]' '[:lower:]') in
      claude.md | agents.md | .claude | .mcp.json | .git | .github | .forgejo | .factory) return 1 ;;
    esac
  done
  return 0
}

refuse() {
  printf '%s (%s)\n' "$(printf '%s' "$1" | tr '\000-\037' ' ')" "$2" >> "$refused"
}

binary() {
  local all text
  all=$(head -c 8000 < <(git -C "$code" cat-file blob "$1") | wc -c)
  text=$(head -c 8000 < <(git -C "$code" cat-file blob "$1") | tr -d '\000' | wc -c)
  [ "$text" -lt "$all" ]
}

judge() {
  local old_mode=$1 new_mode=$2 sha=$3 status=$4 source=$5 target=$6 size
  case $status in
    D)
      inside "$source" || refuse "$source" "outside the writable places"
      return 0
      ;;
    R*)
      inside "$source" || refuse "$source" "outside the writable places"
      ;;
  esac
  inside "$target" || {
    refuse "$target" "outside the writable places"
    return 0
  }
  if [ "$new_mode" = 120000 ]; then
    refuse "$target" "a symbolic link"
    return 0
  fi
  if [ "$new_mode" = 160000 ]; then
    refuse "$target" "not a plain file"
    return 0
  fi
  if { [ "$status" = A ] && [ "$new_mode" != 100644 ]; } || { [ "$status" != A ] && [ "$old_mode" != "$new_mode" ]; }; then
    refuse "$target" "a mode change"
    return 0
  fi
  size=$(git -C "$code" cat-file -s "$sha" 2> /dev/null || echo 0)
  if [ "$size" -gt 1048576 ] && binary "$sha"; then
    refuse "$target" "a binary file over 1 MB"
  fi
}

code=$(cd "$code" 2> /dev/null && pwd) || result moved
[ ! -f "$patch" ] || patch=$(cd "$(dirname "$patch")" && pwd)/$(basename "$patch")
[ "$(git -C "$code" rev-parse HEAD 2> /dev/null)" = "$base" ] || result moved
[ -s "$patch" ] || result empty
git -C "$code" apply --index --binary "$patch" > "$out/apply.txt" 2>&1 || result failed

while IFS= read -r -d '' header; do
  read -r old_mode new_mode _ sha status <<< "${header#:}"
  IFS= read -r -d '' source || break
  target=$source
  case $status in
    R* | C*) IFS= read -r -d '' target || break ;;
  esac
  files=$((files + 1))
  judge "$old_mode" "$new_mode" "$sha" "$status" "$source" "$target"
done < <(git -C "$code" diff --cached --raw -z -M --no-abbrev "$base")

[ ! -s "$refused" ] || result refused
[ "$files" -gt 0 ] || result empty

server=${GITHUB_SERVER_URL:-}
[ -n "$server" ] || result failed
GIT_AUTHOR_NAME=$(forge_bot_name) GIT_AUTHOR_EMAIL=$(forge_bot_email) \
  GIT_COMMITTER_NAME=$(forge_bot_name) GIT_COMMITTER_EMAIL=$(forge_bot_email) \
  git -C "$code" -c commit.gpgsign=false commit --no-verify -q -m "factory: $who's work on issue $issue" || result failed
git -C "$code" -c http.extraHeader="Authorization: token ${FACTORY_TOKEN:-}" push -q "${server%/}/$repo.git" "HEAD:refs/heads/factory/issue-$issue" \
  > "$out/push.txt" 2>&1 || result failed
echo "commit=$(git -C "$code" rev-parse HEAD)"
result ok
