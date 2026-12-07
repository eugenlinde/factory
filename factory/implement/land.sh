#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo "usage: land.sh --repo OWNER/NAME --role implement|fix --issue N --pr N --base SHA --work ok|empty|token|'' --patch FILE --dir DIR" >&2
  echo "       --agent success|failure --turns N --seconds N --cost C --denials N [--refused LIST] [--said BASE64]" >&2
  exit 2
}

repo=""
role=""
issue=""
pr=""
base=""
work=""
patch=""
dir=""
agent=""
turns=""
seconds=""
cost=""
denials=""
refused=""
said=""
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:-}; shift 2 ;;
    --role) role=${2:-}; shift 2 ;;
    --issue) issue=${2:-}; shift 2 ;;
    --pr) pr=${2:-}; shift 2 ;;
    --base) base=${2:-}; shift 2 ;;
    --work) work=${2:-}; shift 2 ;;
    --patch) patch=${2:-}; shift 2 ;;
    --dir) dir=${2:-}; shift 2 ;;
    --agent) agent=${2:-}; shift 2 ;;
    --turns) turns=${2:-}; shift 2 ;;
    --seconds) seconds=${2:-}; shift 2 ;;
    --cost) cost=${2:-}; shift 2 ;;
    --denials) denials=${2:-}; shift 2 ;;
    --refused) refused=${2:-}; shift 2 ;;
    --said) said=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
count='^[0-9]{1,9}$'
[[ $repo =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] && [[ $issue =~ ^[1-9][0-9]{0,6}$ ]] && [[ $pr =~ ^[1-9][0-9]{0,6}$ ]] || usage
[[ $base =~ ^[0-9a-f]{40}$ ]] && [ -n "$patch" ] && [ -n "$dir" ] || usage
[[ $turns =~ $count ]] && [[ $seconds =~ $count ]] && [[ $denials =~ $count ]] && [[ $cost =~ ^[0-9]{1,6}(\.[0-9]{1,4})?$ ]] || usage
case $role in implement | fix) ;; *) usage ;; esac
case $work in ok | empty | token | '') ;; *) usage ;; esac
case $agent in success | failure) ;; *) usage ;; esac
[[ $refused =~ ^[A-Za-z0-9_./:,-]*$ ]] && [ "${#refused}" -le 1200 ] || refused=""
[[ $said =~ ^[A-Za-z0-9+/=]*$ ]] && [ "${#said}" -le 8000 ] || said=""

report="$HERE/report.sh"
who=build
[ "$role" = fix ] && who=fix
branch="factory/issue-$issue"
reporting=(--repo "$repo" --issue "$issue" --pr "$pr")
mkdir -p "$dir"

# shellcheck disable=SC1091
. "$HERE/../config.sh"
model=$(factory_model "$role")

nothing() {
  local why=(--agent "$agent" --denials "$denials" --refused "$refused" --said "$said")
  if [ "$role" = fix ]; then
    "$report" unchanged "${reporting[@]}" "${why[@]}"
  else
    "$report" empty "${reporting[@]}" --branch "$branch" "${why[@]}"
  fi
  exit 1
}

case $work in
  token)
    "$report" token "${reporting[@]}" --branch "$branch" --role "$who"
    exit 1
    ;;
  ok) ;;
  *) nothing ;;
esac

FETCH_TOKEN=${FACTORY_TOKEN:-} "$HERE/../fetch.sh" --dir "$dir/code" --ref "$branch" > /dev/null || {
  "$report" unchecked "${reporting[@]}" --role "$who"
  exit 1
}
answer=$("$HERE/apply-patch.sh" --repo "$repo" --issue "$issue" --role "$role" --base "$base" --patch "$patch" --code "$dir/code" --out "$dir/apply")
result=$(sed -n 's/^result=//p' <<< "$answer" | head -n 1)
echo "applied: ${result:-failed}"
case $result in
  ok) ;;
  empty) nothing ;;
  moved)
    "$report" moved "${reporting[@]}"
    exit 1
    ;;
  refused)
    "$report" outside "${reporting[@]}" --files "$dir/apply/refused.txt" --role "$who"
    exit 1
    ;;
  *)
    "$report" unchecked "${reporting[@]}" --role "$who"
    exit 1
    ;;
esac

before=()
[ "$role" = fix ] && before=(--before "$base")
answer=$("$HERE/check-branch.sh" --repo "$repo" --branch "$branch" --pr "$pr" --out "$dir/check" ${before[@]+"${before[@]}"})
result=$(sed -n 's/^result=//p' <<< "$answer" | head -n 1)
echo "read back: ${result:-failed}"
numbers=(--model "$model" --agent "$agent" --turns "$turns" --cost "$cost" --seconds "$seconds" --denials "$denials")
case $result in
  ok)
    status=0
    if [ "$role" = fix ]; then
      "$report" fixed "${reporting[@]}" "${numbers[@]}" || status=1
    else
      "$report" finished "${reporting[@]}" "${numbers[@]}" || status=1
    fi
    [ "$agent" = success ] || status=1
    exit "$status"
    ;;
  closed) "$report" closed "${reporting[@]}" --branch "$branch" --role "$who" ;;
  moved) "$report" moved "${reporting[@]}" ;;
  outside) "$report" outside "${reporting[@]}" --files "$dir/check/outside.txt" --role "$who" ;;
  too-many) "$report" too-many "${reporting[@]}" --role "$who" ;;
  *) "$report" unchecked "${reporting[@]}" --role "$who" ;;
esac
exit 1
