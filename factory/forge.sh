# shellcheck shell=bash

_forge_label_flags() {
  FORGE_FLAGS=()
  local op
  for op in "$@"; do
    case $op in
      +?*) FORGE_FLAGS+=(--add-label "${op#+}") ;;
      -?*) FORGE_FLAGS+=(--remove-label "${op#-}") ;;
      *)
        echo "forge: a label operation starts with + or -: $op" >&2
        return 2
        ;;
    esac
  done
}

forge_issue_view() {
  gh issue view "$2" --repo "$1" --json "$3"
}

forge_issue_comment() {
  gh issue comment "$2" --repo "$1" --body "$3"
}

forge_issue_comment_file() {
  gh issue comment "$2" --repo "$1" --body-file "$3"
}

forge_issue_label() {
  local repo=$1 issue=$2
  shift 2
  _forge_label_flags "$@" || return
  gh issue edit "$issue" --repo "$repo" "${FORGE_FLAGS[@]}"
}

forge_issue_set_body() {
  local repo=$1 issue=$2 file=$3
  shift 3
  _forge_label_flags "$@" || return
  gh issue edit "$issue" --repo "$repo" --body-file "$file" "${FORGE_FLAGS[@]}"
}

forge_issue_events() {
  gh api --paginate "repos/$1/issues/$2/events"
}

forge_issues_labelled() {
  gh api --paginate "repos/$1/issues?labels=$2&state=all&per_page=100"
}

forge_issues_open_count() {
  gh issue list --repo "$1" --state open --label "$2" --json number --jq length
}

forge_pr_view() {
  if [ $# -ge 4 ]; then
    gh pr view "$2" --repo "$1" --json "$3" --jq "$4"
  else
    gh pr view "$2" --repo "$1" --json "$3"
  fi
}

forge_pr_get() {
  gh api "repos/$1/pulls/$2"
}

forge_pr_comment() {
  gh pr comment "$2" --repo "$1" --body "$3"
}

forge_pr_comment_file() {
  gh pr comment "$2" --repo "$1" --body-file "$3"
}

forge_pr_label() {
  local repo=$1 pr=$2
  shift 2
  _forge_label_flags "$@" || return
  gh pr edit "$pr" --repo "$repo" "${FORGE_FLAGS[@]}"
}

forge_pr_close() {
  gh pr close "$2" --repo "$1" --comment "$3"
}

forge_pr_diff() {
  gh pr diff "$2" --repo "$1"
}

forge_pr_files() {
  gh api "repos/$1/pulls/$2/files" --paginate --jq "$3"
}

forge_pr_commits() {
  gh api --paginate "repos/$1/pulls/$2/commits"
}

forge_pr_create() {
  gh api -X POST "repos/$1/pulls" -f title="$2" -f head="$3" -f base="$4" -F "body=@$5"
}

forge_pr_add_labels() {
  local repo=$1 number=$2 label
  shift 2
  local fields=()
  for label in "$@"; do
    fields+=(-f "labels[]=$label")
  done
  gh api -X POST "repos/$repo/issues/$number/labels" "${fields[@]}"
}

forge_prs_open() {
  gh api --paginate "repos/$1/pulls?state=open&per_page=100"
}

forge_prs_open_from() {
  gh pr list --repo "$1" --head "$2" --state open --json number,isCrossRepository
}

forge_prs_merged_since() {
  gh pr list --repo "$1" --state merged --search "merged:>=$2" --limit 200 --json "$3"
}

forge_commit_prs() {
  gh api "repos/$1/commits/$2/pulls" --jq "$3"
}

forge_commit_author_verified() {
  gh api "repos/$1/commits/$2" --jq '(.author.login // "") + " " + (.commit.verification.verified | tostring)'
}

forge_commit_diff() {
  gh api "repos/$1/commits/$2" -H "Accept: application/vnd.github.diff"
}

forge_compare() {
  gh api "repos/$1/compare/$2...$3"
}

forge_compare_diff() {
  gh api "repos/$1/compare/$2...$3" -H "Accept: application/vnd.github.diff"
}

forge_branch_get() {
  if [ $# -ge 3 ]; then
    gh api "repos/$1/git/ref/heads/$2" --jq "$3"
  else
    gh api "repos/$1/git/ref/heads/$2"
  fi
}

forge_branch_create() {
  gh api -X POST "repos/$1/git/refs" -f ref="refs/heads/$2" -f sha="$3"
}

forge_branch_delete() {
  gh api -X DELETE "repos/$1/git/refs/heads/$2"
}

forge_git_commit_get() {
  gh api "repos/$1/git/commits/$2"
}

forge_git_commit_create() {
  gh api -X POST "repos/$1/git/commits" -f message="$2" -f tree="$3" -f "parents[]=$4"
}

forge_label_ensure() {
  gh label create "$2" --repo "$1" --force --color "$3" --description "$4"
}

forge_workflow_start() {
  gh workflow run "$2" --repo "$1" --ref "$3" -f "$4"
}

forge_run_first_failed_job() {
  gh api "repos/$1/actions/runs/$2/jobs" --jq '[.jobs[] | select(.conclusion == "failure")][0] | (.id | tostring) + "\t" + .name'
}

forge_job_failed_log() {
  gh run view --job "$2" --repo "$1" --log-failed
}
