# shellcheck shell=bash

factory_config_file() {
  printf '%s\n' "${FACTORY_CONFIG:-.factory/config}"
}

factory_project_dir() {
  local dir
  dir=$(dirname "$(factory_config_file)")
  printf '%s\n' "$dir"
}

factory_config_check() {
  local file key
  file=$(factory_config_file)
  [ -f "$file" ] || return 0
  while IFS= read -r key; do
    case $key in
      writable_paths | stacks | model) ;;
      *)
        echo "factory: unknown config key $key in $file" >&2
        return 2
        ;;
    esac
  done < <(sed -n 's/^[[:space:]]*\([A-Za-z0-9_]*\)[[:space:]]*=.*/\1/p' "$file")
}

factory_config() {
  local key=$1 file value
  [[ $key =~ ^[a-z][a-z_]*$ ]] || {
    echo "factory: not a config key: $key" >&2
    return 2
  }
  factory_config_check || return
  file=$(factory_config_file)
  value=""
  if [ -f "$file" ]; then
    value=$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$file" | tail -n 1 | sed 's/[[:space:]]*$//')
  fi
  printf '%s\n' "$value"
}

factory_open_limit() {
  factory_config_check || return
  printf '%s\n' 2
}

factory_rules_file() {
  printf '%s\n' CLAUDE.md
}

factory_model_override() {
  local value
  value=$(factory_config model) || return
  [ -z "$value" ] || [[ $value =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ ]] || {
    echo "factory: not a model id: $value" >&2
    return 2
  }
  printf '%s\n' "$value"
}

factory_model() {
  local override
  case $1 in
    implement | fix | review | spec) ;;
    *)
      echo "factory: no model for the role $1" >&2
      return 2
      ;;
  esac
  override=$(factory_model_override) || return
  if [ -n "$override" ]; then
    printf '%s\n' "$override"
    return 0
  fi
  case $1 in
    implement | fix) printf '%s\n' claude-sonnet-5-5 ;;
    review | spec) printf '%s\n' claude-fable-5-2 ;;
  esac
}

factory_fallback_model() {
  local override
  case $1 in
    implement | fix | review | spec) ;;
    *)
      echo "factory: no model for the role $1" >&2
      return 2
      ;;
  esac
  override=$(factory_model_override) || return
  if [ -n "$override" ]; then
    printf '\n'
    return 0
  fi
  case $1 in
    implement | fix) printf '\n' ;;
    review | spec) printf '%s\n' claude-opus-5-5 ;;
  esac
}

factory_writable_paths() {
  local path value paths=() listed=()
  value=$(factory_config writable_paths) || return
  read -r -a listed <<< "$value"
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
  local entry pack dir core value listed=() lines=()
  core=$(factory_core_dir)
  value=$(factory_config stacks) || return
  read -r -a listed <<< "$value"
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
  local pack=$1 file=$2 path
  [[ $pack =~ ^[a-z][a-z0-9-]{0,29}$ && $file =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] || {
    echo "factory: not a pack file: $pack/$file" >&2
    return 2
  }
  path="$(factory_core_dir)/stacks/$pack/$file"
  [ ! -f "$path" ] || printf '%s\n' "$path"
}

factory_before_file() {
  local pack=$1 path
  [[ $pack =~ ^[a-z][a-z0-9-]{0,29}$ ]] || {
    echo "factory: not a stack name: $pack" >&2
    return 2
  }
  path="$(factory_project_dir)/stacks/$pack/before.sh"
  [ ! -s "$path" ] || printf '%s\n' "$path"
}

factory_checks() {
  local stacks pack dir conf name script listed names=() lines=()
  stacks=$(factory_stacks) || return
  while read -r pack dir; do
    [ -n "$pack" ] || continue
    conf=$(factory_pack_file "$pack" pack.conf) || return
    [ -n "$conf" ] || continue
    read -r -a names <<< "$(sed -n 's/^checks[[:space:]]*=[[:space:]]*//p' "$conf" | tail -n 1)"
    for name in "${names[@]:-}"; do
      [[ $name =~ ^[a-z0-9-]{1,30}$ ]] && lines+=("$pack:$name")
    done
  done <<< "$stacks"
  script="$(factory_project_dir)/check.sh"
  if [ -f "$script" ] && [ -x "$script" ]; then
    listed=$("$script" --list) || {
      echo "factory: $script --list failed" >&2
      return 2
    }
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      [[ $name =~ ^[a-z0-9-]{1,30}$ ]] || {
        echo "factory: not a check name from check.sh --list: $name" >&2
        return 2
      }
      lines+=("$name")
    done <<< "$listed"
  fi
  [ "${#lines[@]}" -eq 0 ] || printf '%s\n' "${lines[@]}" | awk '!seen[$0]++'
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
