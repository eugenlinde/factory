#!/usr/bin/env bash
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
. "$HERE/../config.sh"

usage() {
  echo "usage: agent.sh --role implement|fix --prompt FILE --code DIR --out DIR" >&2
  exit 2
}

role=""
prompt=""
code=""
out=""
while [ $# -gt 0 ]; do
  case $1 in
    --role) role=${2:-}; shift 2 ;;
    --prompt) prompt=${2:-}; shift 2 ;;
    --code) code=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
case $role in implement | fix) ;; *) usage ;; esac
[ -f "$prompt" ] && [ -d "$code" ] && [ -n "$out" ] || usage
code=$(cd "$code" && pwd -P)
[[ $code =~ ^/[A-Za-z0-9._/-]+$ ]] || usage
root="/$code"

model=$(factory_model "$role")
writable=$(factory_writable_paths)
checks=$(factory_checks)
allowed=""
for path in $writable; do
  allowed+="Edit($root/$path**),Write($root/$path**),"
done
for check in $checks; do
  allowed+="Bash(factory-check $check),"
done
allowed=${allowed%,}

mkdir -p "$out"
prompt=$(cd "$(dirname "$prompt")" && pwd)/$(basename "$prompt")
out=$(cd "$out" && pwd)
rm -f "$out/run.jsonl"
: > "$out/run.jsonl"

keep=(PATH="$PATH" HOME="${HOME:-/tmp}" CLAUDE_CODE_OAUTH_TOKEN="${CLAUDE_CODE_OAUTH_TOKEN:-}"
  BASH_DEFAULT_TIMEOUT_MS=900000 BASH_MAX_TIMEOUT_MS=900000)
for name in ${AGENT_KEEP_ENV:-}; do
  [[ $name =~ ^[A-Z_][A-Z0-9_]*$ ]] && keep+=("$name=${!name:-}")
done

outcome=failure
if [[ ! ${CLAUDE_CODE_OAUTH_TOKEN:-} =~ [[:space:][:cntrl:]] ]]; then
  status=0
  (
    cd "$code" && env -i "${keep[@]}" claude -p \
      --model "$model" \
      --tools "Read,Grep,Glob,Edit,Write,Bash" \
      --allowedTools "$allowed" \
      --disallowedTools "Read($root/.git/**),Edit($root/.git/**),Write($root/.git/**)" \
      --permission-mode dontAsk \
      --max-budget-usd 10 \
      --no-session-persistence \
      --output-format stream-json --verbose < "$prompt"
  ) > "$out/run.jsonl" 2> "$out/stderr.txt" || status=$?
  result=$(jq -cRn '[inputs | fromjson? | select(type == "object" and .type == "result")] | last // {}' "$out/run.jsonl")
  if [ "$status" -eq 0 ] && [ "$(jq -r '.is_error' <<< "$result")" = false ]; then
    outcome=success
  fi
fi
if [ "$outcome" = failure ] && [ -s "$out/stderr.txt" ]; then
  token=${CLAUDE_CODE_OAUTH_TOKEN:-}
  while IFS= read -r line; do
    [ -n "$token" ] && line=${line//"$token"/***}
    printf '%s\n' "$line" >&2
  done < <(tail -n 20 "$out/stderr.txt")
fi

echo "outcome=$outcome"
"$HERE/run-numbers.sh" "$out/run.jsonl" "$code"
