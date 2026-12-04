#!/usr/bin/env bash
# shellcheck disable=SC1091,SC1090
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/config.sh"

workspace=${FACTORY_WORKSPACE:-$PWD}
version_pattern='^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$'
all_tools=(go node java python)

pack_conf() {
  local file=$1 key=$2
  [ -n "$file" ] && [ -f "$file" ] || return 0
  sed -n "s/^${key}[[:space:]]*=[[:space:]]*//p" "$file" | tail -n 1 | sed 's/[[:space:]]*$//'
}

first_line() {
  local file=$1 line
  [ -f "$file" ] || return 0
  IFS= read -r line < "$file" || true
  line=${line%$'\r'}
  line=${line%"${line##*[![:space:]]}"}
  line=${line#v}
  printf '%s\n' "$line"
}

version_file() {
  local tool=$1 dir=$2 version=""
  case $tool in
    go)
      if [ -f "$dir/go.mod" ]; then
        version=$(sed -n 's/^go[[:space:]]\{1,\}\([^[:space:]]*\).*/\1/p' "$dir/go.mod" | head -n 1)
      fi
      ;;
    node) version=$(first_line "$dir/.nvmrc") ;;
    python) version=$(first_line "$dir/.python-version") ;;
  esac
  printf '%s\n' "$version"
}

valid_version() {
  local version=$1
  [[ $version =~ $version_pattern ]] && printf '%s\n' "$version"
  return 0
}

stacks=$(factory_stacks) || exit 2

resolved=()
for tool in "${all_tools[@]}"; do
  configured=$(factory_config "${tool}_version")
  resolved+=("$(valid_version "$configured")")
done

while read -r pack dir; do
  [ -n "$pack" ] || continue
  conf=$(factory_pack_file "$pack" pack.conf)
  listed=()
  read -r -a listed <<< "$(pack_conf "$conf" tools)"
  for index in "${!all_tools[@]}"; do
    tool=${all_tools[$index]}
    [ -z "${resolved[$index]}" ] || continue
    [[ " ${listed[*]:-} " == *" $tool "* ]] || continue
    version=$(valid_version "$(version_file "$tool" "$workspace/$dir")")
    [ -n "$version" ] || version=$(valid_version "$(pack_conf "$conf" "${tool}_default")")
    resolved[index]=$version
  done
done <<< "$stacks"

for index in "${!all_tools[@]}"; do
  printf '%s=%s\n' "${all_tools[$index]}" "${resolved[$index]}"
done
