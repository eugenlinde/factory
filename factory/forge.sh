# shellcheck shell=bash

forge_bot_name() {
  printf '%s\n' factory
}

forge_bot_email() {
  printf '%s\n' factory@forgejo.invalid
}

_forge_web() {
  [ -n "${GITHUB_SERVER_URL:-}" ] || {
    echo "forge: GITHUB_SERVER_URL is not set" >&2
    return 1
  }
  printf '%s\n' "${GITHUB_SERVER_URL%/}"
}

_forge_call() {
  local method=$1 path=$2 url
  url="$(_forge_web)/api/v1$path" || return
  [ -n "${FACTORY_TOKEN:-}" ] || {
    echo "forge: FACTORY_TOKEN is not set" >&2
    return 1
  }
  local args=(-q -sS --fail --max-time 60 -X "$method"
    -H "Authorization: token $FACTORY_TOKEN"
    -H "Accept: application/json")
  if [ $# -ge 3 ]; then
    printf '%s' "$3" | curl "${args[@]}" -H "Content-Type: application/json" --data-binary @- "$url" || return 1
  else
    curl "${args[@]}" "$url" < /dev/null || return 1
  fi
}

_forge_pages() {
  local path=$1 page=1 separator='?' chunk count pages
  [[ $path == *\?* ]] && separator='&'
  pages=$(mktemp)
  while :; do
    if ! chunk=$(_forge_call GET "$path${separator}limit=50&page=$page"); then
      rm -f "$pages"
      return 1
    fi
    if ! count=$(jq -e 'if type == "array" then length else error("not a list") end' <<< "$chunk" 2> /dev/null); then
      echo "forge: not a list: $path" >&2
      rm -f "$pages"
      return 1
    fi
    printf '%s\n' "$chunk" >> "$pages"
    [ "$count" -ge 50 ] || break
    page=$((page + 1))
  done
  jq -cs 'add // []' "$pages"
  rm -f "$pages"
}

_forge_defs() {
  cat <<'JQ'
def utc:
  if type != "string" or . == "" then null
  elif test("Z$") then sub("\\.[0-9]+Z$"; "Z")
  else capture("^(?<t>.{19})(\\.[0-9]+)?(?<s>[+-])(?<h>[0-9]{2}):(?<m>[0-9]{2})$")
    | ((.t + "Z") | fromdate) - ((if .s == "+" then 1 else -1 end) * ((.h | tonumber) * 3600 + (.m | tonumber) * 60))
    | todate
  end;
def object: if type == "object" then . else error("forge: not an object") end;
def labels: [.labels[]? | {name}];
def comment: {author: {login: (.user.login // "")}, body: (.body // ""), createdAt: (.created_at | utc)};
def pick($fields): with_entries(select(.key as $key | $fields | split(",") | index($key)));
def issue_view:
  object
  | {number, title, body: (.body // ""), url: .html_url, labels: labels,
     state: (if .state == "open" then "OPEN" else "CLOSED" end),
     author: {login: (.user.login // "")}, createdAt: (.created_at | utc)};
def pr_view($web; $repo):
  object
  | {number, title, body: (.body // ""), url: .html_url, labels: labels,
     state: (if .merged == true then "MERGED" elif .state == "open" then "OPEN" else "CLOSED" end),
     author: {login: (.user.login // "")},
     headRefOid: .head.sha, headRefName: .head.ref, baseRefName: .base.ref,
     isCrossRepository: ((.head.repo.full_name // "") != (.base.repo.full_name // "-")),
     mergeable: (if .mergeable == true then "MERGEABLE" elif .mergeable == false then "CONFLICTING" else "UNKNOWN" end),
     createdAt: (.created_at | utc), mergedAt: (.merged_at | utc),
     closingIssuesReferences: ([(.body // "")
       | scan("(?:^|[^A-Za-z0-9_/#])(?:[Cc]lose[sd]?|[Ff]ix(?:e[sd])?|[Rr]esolve[sd]?)[ \\t]+#([0-9]{1,7})(?![A-Za-z0-9_])")
       | .[0] | tonumber] | unique | map({number: ., url: "\($web)/\($repo)/issues/\(.)"}))};
JQ
}

_forge_label_ids() {
  local labels
  labels=$(_forge_pages "/repos/$1/labels") || return
  jq -c 'map({(.name): .id}) | add // {}' <<< "$labels"
}

_forge_label_check() {
  local op
  for op in "$@"; do
    case $op in
      +?* | -?*) ;;
      *)
        echo "forge: a label operation starts with + or -: $op" >&2
        return 2
        ;;
    esac
  done
}

_forge_labels() {
  local repo=$1 number=$2 ids op id adds=() body
  shift 2
  _forge_label_check "$@" || return
  [ $# -gt 0 ] || return 0
  ids=$(_forge_label_ids "$repo") || return
  for op in "$@"; do
    id=$(jq -r --arg name "${op#?}" '.[$name] // empty' <<< "$ids")
    case $op in
      +*)
        [ -n "$id" ] || {
          echo "forge: no label ${op#+} in $repo" >&2
          return 1
        }
        adds+=("$id")
        ;;
      -*)
        [ -n "$id" ] || continue
        _forge_call DELETE "/repos/$repo/issues/$number/labels/$id" > /dev/null || return
        ;;
    esac
  done
  [ "${#adds[@]}" -gt 0 ] || return 0
  body=$(printf '%s\n' "${adds[@]}" | jq -cs '{labels: .}')
  _forge_call POST "/repos/$repo/issues/$number/labels" "$body" > /dev/null
}

_forge_comments() {
  local comments
  comments=$(_forge_pages "/repos/$1/issues/$2/comments") || return
  jq -c "$(_forge_defs) map(comment)" <<< "$comments"
}

_forge_comment_file() {
  local body
  body=$(jq -Rsc '{body: .}' < "$3") || return
  _forge_call POST "/repos/$1/issues/$2/comments" "$body" > /dev/null
}

_forge_filter() {
  if [ -n "$2" ]; then
    jq -r "$2" <<< "$1"
  else
    printf '%s\n' "$1"
  fi
}

forge_issue_view() {
  local repo=$1 number=$2 fields=$3 issue view comments
  issue=$(_forge_call GET "/repos/$repo/issues/$number") || return
  view=$(jq -c --arg fields "$fields" "$(_forge_defs) issue_view | pick(\$fields)" <<< "$issue") || return
  if [[ ,$fields, == *,comments,* ]]; then
    comments=$(_forge_comments "$repo" "$number") || return
    view=$(jq -c --argjson comments "$comments" '. + {comments: $comments}' <<< "$view") || return
  fi
  _forge_filter "$view" "${4:-}"
}

forge_issue_comment() {
  local body
  body=$(jq -cn --arg body "$3" '{body: $body}') || return
  _forge_call POST "/repos/$1/issues/$2/comments" "$body" > /dev/null
}

forge_issue_comment_file() {
  _forge_comment_file "$1" "$2" "$3"
}

forge_issue_create() {
  local repo=$1 title=$2 file=$3 body created ids id name labels=()
  shift 3
  if [ "$#" -gt 0 ]; then
    ids=$(_forge_label_ids "$repo") || return
  fi
  for name in "$@"; do
    id=$(jq -r --arg name "$name" '.[$name] // empty' <<< "$ids")
    [ -n "$id" ] || {
      echo "forge: no label $name in $repo" >&2
      return 1
    }
    labels+=("$id")
  done
  body=$(printf '%s\n' ${labels[@]+"${labels[@]}"} | jq -cs --arg title "$title" --rawfile body "$file" \
    '{title: $title, body: $body} + (if length > 0 then {labels: .} else {} end)') || return
  created=$(_forge_call POST "/repos/$repo/issues" "$body") || return
  jq -er '.number' <<< "$created"
}

forge_issue_close() {
  [[ $2 =~ ^[1-9][0-9]{0,6}$ ]] || {
    echo "forge: not an issue or pull request number: $2" >&2
    return 2
  }
  _forge_call PATCH "/repos/$1/issues/$2" '{"state":"closed"}' > /dev/null
}

forge_issue_label() {
  _forge_labels "$@"
}

forge_issue_set_body() {
  local repo=$1 issue=$2 file=$3 body
  shift 3
  _forge_label_check "$@" || return
  body=$(jq -Rsc '{body: .}' < "$file") || return
  _forge_call PATCH "/repos/$repo/issues/$issue" "$body" > /dev/null || return
  _forge_labels "$repo" "$issue" "$@"
}

forge_issue_events() {
  local timeline
  timeline=$(_forge_pages "/repos/$1/issues/$2/timeline") || return
  jq -c '[.[] | select(.type == "label" and .label != null)
    | {event: (if .body == "1" then "labeled" else "unlabeled" end),
       label: {name: .label.name}, actor: {login: (.user.login // "")}, created_at}]' <<< "$timeline"
}

forge_issues_labelled() {
  local issues
  issues=$(_forge_pages "/repos/$1/issues?state=all&type=issues&labels=$2") || return
  jq -c '[.[] | select(.pull_request == null) | del(.pull_request)]' <<< "$issues"
}

forge_issues_open_count() {
  local issues
  issues=$(_forge_pages "/repos/$1/issues?state=open&type=issues&labels=$2") || return
  jq '[.[] | select(.pull_request == null)] | length' <<< "$issues"
}

forge_pr_view() {
  local repo=$1 number=$2 fields=$3 pull view web
  pull=$(_forge_call GET "/repos/$repo/pulls/$number") || return
  web=$(_forge_web) || return
  view=$(jq -c --arg fields "$fields" --arg web "$web" --arg repo "$repo" \
    "$(_forge_defs) pr_view(\$web; \$repo) | pick(\$fields)" <<< "$pull") || return
  _forge_filter "$view" "${4:-}"
}

forge_pr_get() {
  _forge_call GET "/repos/$1/pulls/$2"
}

forge_pr_comment() {
  forge_issue_comment "$1" "$2" "$3"
}

forge_pr_comment_file() {
  _forge_comment_file "$1" "$2" "$3"
}

forge_pr_label() {
  _forge_labels "$@"
}

forge_pr_close() {
  forge_issue_comment "$1" "$2" "$3" || return
  _forge_call PATCH "/repos/$1/pulls/$2" '{"state":"closed"}' > /dev/null
}

forge_pr_merge() {
  local body
  [[ $2 =~ ^[1-9][0-9]{0,6}$ ]] || {
    echo "forge: not an issue or pull request number: $2" >&2
    return 2
  }
  [[ $3 =~ ^[0-9a-f]{40}$ ]] || {
    echo "forge: a head commit id is 40 hex digits: $3" >&2
    return 2
  }
  body=$(jq -cn --arg sha "$3" '{Do: "merge", head_commit_id: $sha, delete_branch_after_merge: true}') || return
  _forge_call POST "/repos/$1/pulls/$2/merge" "$body" > /dev/null
}

forge_pr_diff() {
  _forge_call GET "/repos/$1/pulls/$2.diff"
}

forge_pr_files() {
  local files
  files=$(_forge_pages "/repos/$1/pulls/$2/files") || return
  jq -r "$3" <<< "$files"
}

forge_pr_commits() {
  _forge_pages "/repos/$1/pulls/$2/commits?verification=false&files=false"
}

forge_pr_create() {
  local body
  body=$(jq -cn --arg title "$2" --arg head "$3" --arg base "$4" --rawfile body "$5" \
    '{title: $title, head: $head, base: $base, body: $body}') || return
  _forge_call POST "/repos/$1/pulls" "$body"
}

forge_pr_add_labels() {
  local repo=$1 number=$2 name ops=()
  shift 2
  for name in "$@"; do
    ops+=("+$name")
  done
  _forge_labels "$repo" "$number" "${ops[@]}"
}

forge_prs_open() {
  _forge_pages "/repos/$1/pulls?state=open"
}

forge_prs_open_from() {
  local pulls
  pulls=$(_forge_pages "/repos/$1/pulls?state=open") || return
  jq -c --arg branch "$2" '[.[] | select(.head.ref == $branch)
    | {number, isCrossRepository: ((.head.repo.full_name // "") != (.base.repo.full_name // "-"))}]' <<< "$pulls"
}

forge_prs_merged_since() {
  local repo=$1 since=$2 fields=$3 pulls merged number view comments list web
  web=$(_forge_web) || return
  pulls=$(_forge_pages "/repos/$repo/pulls?state=closed&sort=recentclose") || return
  merged=$(jq -c --arg since "$since" --arg web "$web" --arg repo "$repo" \
    "$(_forge_defs) [.[] | select(.merged == true and ((.merged_at | utc) // \"\") >= \$since) | pr_view(\$web; \$repo)]" <<< "$pulls") || return
  if [[ ,$fields, != *,comments,* ]]; then
    jq -c --arg fields "$fields" "$(_forge_defs) map(pick(\$fields))" <<< "$merged"
    return
  fi
  list=$(mktemp)
  for number in $(jq -r '.[].number' <<< "$merged"); do
    if ! comments=$(_forge_comments "$repo" "$number"); then
      rm -f "$list"
      return 1
    fi
    view=$(jq -c --argjson n "$number" --argjson comments "$comments" '.[] | select(.number == $n) | . + {comments: $comments}' <<< "$merged")
    printf '%s\n' "$view" >> "$list"
  done
  jq -cs --arg fields "$fields" "$(_forge_defs) map(pick(\$fields))" "$list"
  rm -f "$list"
}

forge_commit_prs() {
  local repo=$1 sha=$2 open merged list
  open=$(_forge_pages "/repos/$repo/pulls?state=open") || return
  merged=$(_forge_call GET "/repos/$repo/commits/$sha/pull" 2> /dev/null) || merged=null
  jq -e 'type == "object"' <<< "$merged" > /dev/null 2>&1 || merged=null
  list=$(jq -c --arg sha "$sha" --argjson merged "$merged" \
    '[.[] | select(.head.sha == $sha)] + (if $merged == null then [] else [$merged] end)' <<< "$open") || return
  jq -r "$3" <<< "$list"
}

forge_commit_statuses() {
  local combined
  combined=$(_forge_call GET "/repos/$1/commits/$2/status?limit=50") || return
  jq -c '[.statuses[]? | {context, state: .status, url: .target_url}]' <<< "$combined"
}

forge_commit_diff() {
  _forge_call GET "/repos/$1/git/commits/$2.diff"
}

forge_compare() {
  local compare
  compare=$(_forge_call GET "/repos/$1/compare/$2...$3") || return
  jq -c 'if (.commits | type) == "array" then .commits |= reverse else . end' <<< "$compare"
}

forge_compare_diff() {
  local pull number
  pull=$(_forge_call GET "/repos/$1/pulls/$2/$3") || return
  number=$(jq -r '.number // empty' <<< "$pull" 2> /dev/null)
  [[ $number =~ ^[0-9]+$ ]] || {
    echo "forge: no pull request from $3 into $2" >&2
    return 1
  }
  forge_pr_diff "$1" "$number"
}

forge_branch_get() {
  local branch
  branch=$(_forge_call GET "/repos/$1/branches/$2") || return
  branch=$(jq -c '{ref: ("refs/heads/" + .name), object: {sha: .commit.id}}' <<< "$branch") || return
  _forge_filter "$branch" "${3:-}"
}

forge_branch_delete() {
  _forge_call DELETE "/repos/$1/branches/$2"
}

forge_label_ensure() {
  local repo=$1 ids id body
  ids=$(_forge_label_ids "$repo") || return
  id=$(jq -r --arg name "$2" '.[$name] // empty' <<< "$ids")
  body=$(jq -cn --arg name "$2" --arg color "#$3" --arg description "$4" \
    '{name: $name, color: $color, description: $description}') || return
  if [ -n "$id" ]; then
    _forge_call PATCH "/repos/$repo/labels/$id" "$body" > /dev/null
  else
    _forge_call POST "/repos/$repo/labels" "$body" > /dev/null
  fi
}

forge_workflow_start() {
  local body
  [[ $4 == ?*=* ]] || {
    echo "forge: a workflow input is key=value: $4" >&2
    return 2
  }
  body=$(jq -cn --arg ref "$3" --arg key "${4%%=*}" --arg value "${4#*=}" '{ref: $ref, inputs: {($key): $value}}') || return
  _forge_call POST "/repos/$1/actions/workflows/$2/dispatches" "$body" > /dev/null
}
