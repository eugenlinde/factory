# shellcheck shell=bash

factory_config_file() {
  printf '%s\n' "${FACTORY_CONFIG:-.factory/config}"
}

factory_project_dir() {
  local dir
  dir=$(dirname "$(factory_config_file)")
  printf '%s\n' "$dir"
}

factory_config() {
  local key=$1 default=${2-} file value
  [[ $key =~ ^[a-z][a-z_]*$ ]] || {
    echo "factory: not a config key: $key" >&2
    return 2
  }
  file=$(factory_config_file)
  value=""
  if [ -f "$file" ]; then
    value=$(sed -n "s/^${key}[[:space:]]*=[[:space:]]*//p" "$file" | tail -n 1 | sed 's/[[:space:]]*$//')
  fi
  if [ -z "$value" ]; then
    value=$default
  fi
  printf '%s\n' "$value"
}

factory_open_limit() {
  local limit
  limit=$(factory_config open_limit 2)
  [[ $limit =~ ^[1-9]$ ]] || limit=2
  printf '%s\n' "$limit"
}

factory_writable_paths() {
  local path paths=() listed=()
  read -r -a listed <<< "$(factory_config writable_paths)"
  for path in "${listed[@]:-}"; do
    [[ $path =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*/$ ]] && paths+=("$path")
  done
  printf '%s\n' "${paths[*]:-}"
}

FACTORY_CONFIG_SH_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

factory_core_dir() {
  local dir=${FACTORY_CORE:-$(dirname "$FACTORY_CONFIG_SH_DIR")}
  printf '%s\n' "$dir"
}

factory_stacks() {
  local entry pack dir core listed=() lines=()
  core=$(factory_core_dir)
  read -r -a listed <<< "$(factory_config stacks)"
  for entry in "${listed[@]:-}"; do
    [ -n "$entry" ] || continue
    pack=${entry%%@*}
    dir=.
    [[ $entry == *@* ]] && dir=${entry#*@}
    [[ $pack =~ ^[a-z][a-z0-9-]{0,29}$ ]] || {
      echo "factory: not a stack name: $pack" >&2
      return 2
    }
    [[ $dir =~ ^(\.|[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*)$ ]] || {
      echo "factory: not a stack directory: $dir" >&2
      return 2
    }
    [ -f "$core/stacks/$pack/pack.conf" ] || {
      echo "factory: unknown stack $pack" >&2
      return 2
    }
    lines+=("$pack $dir")
  done
  [ "${#lines[@]}" -eq 0 ] || printf '%s\n' "${lines[@]}"
}

factory_pack_file() {
  local pack=$1 file=$2 project core
  [[ $pack =~ ^[a-z][a-z0-9-]{0,29}$ && $file =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] || {
    echo "factory: not a pack file: $pack/$file" >&2
    return 2
  }
  project="$(factory_project_dir)/stacks/$pack/$file"
  core="$(factory_core_dir)/stacks/$pack/$file"
  if [ -f "$project" ]; then
    [ -s "$project" ] && printf '%s\n' "$project"
  elif [ -f "$core" ]; then
    printf '%s\n' "$core"
  fi
  return 0
}

factory_checks() {
  local entry name checks=() packs=() listed=() valid=()
  read -r -a listed <<< "$(factory_config stacks)"
  for entry in "${listed[@]:-}"; do
    packs+=("${entry%%@*}")
  done
  read -r -a checks <<< "$(factory_config checks)"
  for entry in "${checks[@]:-}"; do
    if [[ $entry =~ ^[a-z0-9-]{1,30}$ ]]; then
      valid+=("$entry")
    elif [[ $entry =~ ^([a-z][a-z0-9-]{0,29}):[a-z0-9-]{1,30}$ ]]; then
      name=${BASH_REMATCH[1]}
      [[ " ${packs[*]:-} " == *" $name "* ]] && valid+=("$entry")
    fi
  done
  [ "${#valid[@]}" -eq 0 ] || printf '%s\n' "${valid[@]}"
}

factory_prompt() {
  local role=$1 core=$2 addon pack dir file list path
  addon="$(factory_project_dir)/prompts/$role.md"
  case $role in
    implement | fix) file=implement.md ;;
    review) file=review.md ;;
    *) file="" ;;
  esac
  list=""
  if [ -n "$file" ]; then
    list=$(factory_stacks) || return 2
  fi
  cat "$core"
  if [ -n "$file" ]; then
    while read -r pack dir; do
      [ -n "$pack" ] || continue
      path=$(factory_pack_file "$pack" "$file")
      if [ -n "$path" ]; then
        printf '\n## Stack: %s\n\n' "$pack"
        cat "$path"
      fi
    done <<< "$list"
  fi
  if [ -f "$addon" ]; then
    printf '\n## This project\n\n'
    cat "$addon"
  fi
}
