#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC1091
. "$(dirname "$0")/forge.sh"

repo=${1:?usage: stats.sh OWNER/NAME [DAYS]}
days=${2:-7}
since=$(date -u -d "$days days ago" +%Y-%m-%d 2>/dev/null || date -u -v-"$days"d +%Y-%m-%d)

pulls=$(forge_prs_merged_since "$repo" "$since" number,title,createdAt,mergedAt,labels,comments)

jq -r --arg since "$since" --arg days "$days" '
  def hours: ((.mergedAt | fromdate) - (.createdAt | fromdate)) / 3600;
  def median: sort | if length == 0 then 0 else .[(length / 2 | floor)] end;
  def factory: any(.labels[]; .name == "factory");
  def rounds: [.comments[].body | capture("^Round (?<n>[0-9]+) ").n | tonumber] | max // 0;
  def cost: [.comments[].body | capture("estimated \\$(?<c>[0-9.]+)").c | tonumber] | add // 0;
  (map(select(factory))) as $f
  | "Factory numbers, last \($days) days (merged since \($since))",
    "",
    "| | |",
    "|---|---|",
    "| Pull requests merged | \(length) |",
    "| ... built by the factory | \($f | length) |",
    "| Factory share | \(if length == 0 then 0 else ($f | length) * 100 / length | floor end)% |",
    "| Open to merge, median hours (all) | \(map(hours) | median * 10 | floor / 10) |",
    "| Open to merge, median hours (factory) | \($f | map(hours) | median * 10 | floor / 10) |",
    "| Factory pull requests that passed in round 1 | \($f | map(select(rounds <= 1)) | length) |",
    "| Factory pull requests that needed a fix round | \($f | map(select(rounds > 1)) | length) |",
    "| Estimated agent cost, USD (build and fix runs) | \($f | map(cost) | add // 0 | . * 100 | floor / 100) |",
    "| ... per factory pull request, USD | \(if ($f | length) == 0 then 0 else ($f | map(cost) | add // 0) / ($f | length) * 100 | floor / 100 end) |",
    "| Merged pull requests that revert an earlier one | \(map(select(.title | test("^Revert "))) | length) |"
' <<< "$pulls"

waiting=$(forge_issues_open_count "$repo" needs-human)
echo "| Open issues waiting as needs-human | $waiting |"
