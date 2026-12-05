#!/usr/bin/env bash
# shellcheck disable=SC1091,SC1090
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/config.sh"

name=${1:-}
workspace=${FACTORY_WORKSPACE:-$PWD}

absolute() {
  local path=$1
  [[ $path == /* ]] || path="$PWD/$path"
  printf '%s\n' "$path"
}

allowed=$(factory_checks) || exit 2
if [[ ! $name =~ ^([a-z][a-z0-9-]{0,29}:)?[a-z0-9-]{1,30}$ ]] || ! grep -qxF -- "$name" <<< "$allowed"; then
  echo "factory: check not allowed: $name" >&2
  exit 2
fi

if [[ $name != *:* ]]; then
  script="$(absolute "$(factory_project_dir)")/check.sh"
  [ -f "$script" ] || {
    echo "factory: no project check.sh" >&2
    exit 2
  }
  exec bash "$script" "$name"
fi

pack=${name%%:*}
check=${name#*:}

stacks=$(factory_stacks) || exit 2
dir=""
while read -r listed_pack listed_dir; do
  if [ "$listed_pack" = "$pack" ]; then
    dir=$listed_dir
    break
  fi
done <<< "$stacks"
[ -n "$dir" ] || {
  echo "factory: check not allowed: $name" >&2
  exit 2
}

pack_check=$(factory_pack_file "$pack" check.sh) || exit 2
[ -n "$pack_check" ] || {
  echo "factory: pack $pack has no check.sh" >&2
  exit 2
}
pack_check=$(absolute "$pack_check")
before=$(factory_pack_file "$pack" before.sh) || exit 2
[ -z "$before" ] || before=$(absolute "$before")

target="$workspace/$dir"
[ -d "$target" ] || {
  echo "factory: no directory $dir" >&2
  exit 1
}

log=$(mktemp)
failed="$log.failed"
(
  cd "$target" || exit 1
  if [ -n "$before" ]; then
    : > "$failed"
    . "$before" > "$log" 2>&1 || exit 1
    rm -f "$failed"
  fi
  rm -f "$log"
  exec bash "$pack_check" "$check"
)
status=$?
if [ -e "$failed" ]; then
  echo "factory: before.sh failed" >&2
  tail -n 30 "$log" >&2
  rm -f "$log" "$failed"
  exit 1
fi
rm -f "$log"
exit "$status"
