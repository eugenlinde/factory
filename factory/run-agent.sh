#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: run-agent.sh --work DIR --out DIR --code DIR --model MODEL [--fallback MODEL] --prompt FILE --schema FILE --check SCRIPT [--code-label TEXT]" >&2
  exit 2
}

work=""
out=""
code=""
model=""
fallback=""
prompt_file=""
schema_file=""
check=""
code_label=""
while [ $# -gt 0 ]; do
  case $1 in
    --work) work=${2:-}; shift 2 ;;
    --out) out=${2:-}; shift 2 ;;
    --code) code=${2:-}; shift 2 ;;
    --model) model=${2:-}; shift 2 ;;
    --fallback) fallback=${2:-}; shift 2 ;;
    --prompt) prompt_file=${2:-}; shift 2 ;;
    --schema) schema_file=${2:-}; shift 2 ;;
    --check) check=${2:-}; shift 2 ;;
    --code-label) code_label=" ${2:-}"; shift 2 ;;
    *) usage ;;
  esac
done
[ -d "$work" ] && [ -d "$code" ] && [ -n "$out" ] && [[ $model =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ ]] || usage
[ -f "$prompt_file" ] && [ -f "$schema_file" ] && [ -x "$check" ] || usage
[ -z "$fallback" ] || [[ $fallback =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ ]] || usage

schema=$(jq -c . "$schema_file")
prompt="$(cat "$prompt_file")

The repository$code_label is in: $code"
mkdir -p "$out"
rm -f "$out/answer.json"

find "$code" -type l -delete

turns=0
cost=0
seconds=0
denials=0
outcome=unreadable
detail=""

number() {
  jq -r "$1" "$2" 2>/dev/null | grep -Ex '[0-9]+(\.[0-9]+)?' || echo 0
}

at_limit() {
  jq -e -Rn '[inputs | fromjson? | select(type == "object")]
    | any(.type == "rate_limit_event" and .rate_limit_info.status? == "rejected")
      or any(.type == "result" and .is_error == true and .terminal_reason == "api_error" and .api_error_status == 429)' "$1" >/dev/null 2>&1
}

keep=(PATH="$PATH" HOME="${HOME:-/tmp}" CLAUDE_CODE_OAUTH_TOKEN="${CLAUDE_CODE_OAUTH_TOKEN:-}")
for name in ${AGENT_KEEP_ENV:-}; do
  [[ $name =~ ^[A-Z_][A-Z0-9_]*$ ]] && keep+=("$name=${!name:-}")
done

tries=2
if [[ ${CLAUDE_CODE_OAUTH_TOKEN:-} =~ [[:space:][:cntrl:]] ]]; then
  tries=0
  outcome=failed
  detail="token-has-a-line-break-or-a-space"
fi

attempt=0
calls=0
while [ "$attempt" -lt "$tries" ]; do
  attempt=$((attempt + 1))
  calls=$((calls + 1))
  stream="$out/stream-$calls.jsonl"
  result="$out/result-$calls.json"
  status=0
  (
    cd "$work" && env -i "${keep[@]}" claude -p "$prompt" \
      --restricted --tools "Read,Grep,Glob" --strict-mcp-config --permission-mode dontAsk \
      --no-session-persistence --output-format stream-json --verbose --json-schema "$schema" \
      --model "$model" --add-dir "$code" --max-budget-usd 5 < /dev/null
  ) > "$stream" 2> "$out/stderr-$calls.txt" || status=$?
  jq -cRn '[inputs | fromjson? | select(type == "object" and .type == "result")] | last // empty' "$stream" > "$result" 2>/dev/null || : > "$result"

  if [ -n "$fallback" ] && [ "$model" != "$fallback" ] && at_limit "$stream" \
    && ! { [ "$status" -eq 0 ] && [ "$(jq -r '.is_error' "$result" 2>/dev/null)" = false ]; }; then
    turns=$((turns + $(number '.num_turns | floor' "$result")))
    cost=$(jq -rn --arg before "$cost" --arg now "$(number '.total_cost_usd' "$result")" '($before | tonumber) + ($now | tonumber)')
    seconds=$((seconds + $(number '(.duration_ms // 0) / 1000 | floor' "$result")))
    echo "$model is at its usage limit; $fallback takes over"
    model=$fallback
    attempt=$((attempt - 1))
    continue
  fi

  if ! jq -es 'length == 1 and (.[0] | type == "object" and (.is_error | type == "boolean")
        and (.num_turns | type == "number") and (.permission_denials | type == "array"))' "$result" >/dev/null 2>&1; then
    outcome=failed
    detail="no-result"
    [ "$status" -ne 0 ] && detail="exit-$status"
    break
  fi

  turns=$((turns + $(number '.num_turns | floor' "$result")))
  cost=$(jq -rn --arg before "$cost" --arg now "$(number '.total_cost_usd' "$result")" '($before | tonumber) + ($now | tonumber)')
  seconds=$((seconds + $(number '(.duration_ms // 0) / 1000 | floor' "$result")))
  denials=$((denials + $(number '.permission_denials | length' "$result")))

  if [ "$status" -ne 0 ] || [ "$(jq -r '.is_error' "$result")" != "false" ]; then
    outcome=failed
    detail=$(jq -r '"error-" + ((.subtype // "none") | tostring) + "-" + ((.terminal_reason // "none") | tostring) + "-" + ((.api_error_status // "none") | tostring)' "$result" \
      | tr -cd 'A-Za-z0-9_.-' | cut -c1-80)
    if [ "$(jq -r '.terminal_reason // ""' "$result")" = "api_error" ] \
      && ! { [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && grep -qF -- "$CLAUDE_CODE_OAUTH_TOKEN" "$result"; }; then
      said=$(jq -r '.result // "" | tostring' "$result" | tr -s '[:space:]' '-' | tr -cd 'A-Za-z0-9_.-' | tr -s '-' | cut -c1-100 | sed 's/^-//; s/-$//')
      [ -n "$said" ] && detail="$detail-$said"
    fi
    break
  fi

  jq -c '.structured_output // empty' "$result" > "$out/candidate.json"
  if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && grep -qF -- "$CLAUDE_CODE_OAUTH_TOKEN" "$stream"; then
    rm -f "$out/candidate.json" "$result" "$stream"
    outcome=failed
    detail="answer-held-the-token"
    break
  fi
  if [ "$(number '.num_turns | floor' "$result")" -ge 2 ] && "$check" "$out/candidate.json" 2>/dev/null; then
    mv "$out/candidate.json" "$out/answer.json"
    outcome=answer
    break
  fi
  rm -f "$out/candidate.json"
  echo "attempt $attempt: the answer was not in the required shape, or nothing was read"
done

echo "outcome=$outcome"
echo "model=$model"
echo "turns=$turns"
echo "cost=$(jq -rn --arg cost "$cost" '(($cost | tonumber) * 100 | round) / 100')"
echo "seconds=$seconds"
echo "denials=$denials"
if [ -n "$detail" ]; then
  echo "detail=$detail"
fi
