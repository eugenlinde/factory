#!/usr/bin/env bash
set -uo pipefail

file=${1:-}
root=${2:-}
events=$(jq -cRn '[inputs | fromjson? | select(type == "object")]' "$file" 2>/dev/null) || events='[]'
last='[.[] | select(.type == "result")] | last'

number() {
  jq -r "$last | $1" <<< "$events" 2>/dev/null | grep -Ex '[0-9]+(\.[0-9]+)?' || echo 0
}

turns=$(number '.num_turns | floor')
seconds=$(number '(.duration_ms // 0) / 1000 | floor')
cost=$(number '((.total_cost_usd // 0) * 100 | round) / 100')
denials=$(number 'if (.permission_denials | type) == "array" then (.permission_denials | length) else 0 end')
tools=$(jq -r '[.[] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")
    | (if .name == "Bash" then "Bash_" + ((.input.command // "") | tostring | split(" ") | last) else .name end)
    | select(type == "string") | gsub("[^A-Za-z0-9_]"; "") | select(. != "")]
  | group_by(.) | map(.[0] + "." + (length | tostring)) | join(",")' <<< "$events" 2>/dev/null) || tools=""
refused=$(jq -r --arg root "$root" "$last"' | [.permission_denials[]? | select(type == "object")
    | (.tool_name // "" | tostring | gsub("[^A-Za-z0-9]"; "")) as $tool
    | (.tool_input // {} | if type == "object" then . else {} end) as $input
    | (if $tool == "Bash" then ($input.command // "" | tostring | split(" ")[0] // "")
       else ($input.file_path // "" | tostring | ltrimstr($root + "/")) end) as $what
    | select($tool != "")
    | $tool + ":" + ($what | gsub("[^A-Za-z0-9_./-]"; "") | .[0:80])]
  | unique | .[0:12] | join(",")' <<< "$events" 2>/dev/null) || refused=""
said=$(jq -r "$last"' | .result // "" | if type == "string" then .[0:1200] else "" end' <<< "$events" 2>/dev/null) || said=""
token=${CLAUDE_CODE_OAUTH_TOKEN:-}
if [ -n "$token" ] && grep -qF -- "$token" <<< "$said"; then
  said=""
fi
said=$(jq -rn --arg said "$said" '$said | @base64')

echo "turns=$turns"
echo "seconds=$seconds"
echo "cost=$cost"
echo "denials=$denials"
echo "tools=${tools:-none}"
echo "refused=$refused"
echo "said=$said"
