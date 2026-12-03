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

factory_prompt() {
  local role=$1 core=$2 addon
  addon="$(factory_project_dir)/prompts/$role.md"
  cat "$core"
  if [ -f "$addon" ]; then
    printf '\n## This project\n\n'
    cat "$addon"
  fi
}
