#!/usr/bin/env bash
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$(dirname "$HERE")")
TEMPLATES="$ROOT/example/.forgejo/workflows"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

PASSED=0
FAILED=0

check() {
  local name=$1 expected=$2 actual=$3
  if [ "$expected" = "$actual" ]; then
    PASSED=$((PASSED + 1))
    echo "  ok   $name"
  else
    FAILED=$((FAILED + 1))
    echo "  FAIL $name: expected '$expected', got '$actual'"
  fi
}

as_json() {
  ruby -ryaml -rjson -e 'print JSON.generate(YAML.safe_load(File.read(ARGV[0])))' "$1" 2> /dev/null
}

lint() {
  local file=$1 json
  json=$(as_json "$file") || {
    echo "not YAML"
    return
  }
  jq -r '
    def claude: [.steps[]?.run // "" | test("agent\\.sh|run-spec\\.sh|run-review\\.sh|(^|[^a-z_-])claude ")] | any;
    (if (.env // {} | tostring | test("FACTORY_TOKEN|CLAUDE_CODE_OAUTH_TOKEN")) then "a token for every job" else empty end),
    ((.on // .["true"] // {}) | if type == "object" then has("pull_request") else tostring | test("pull_request($|[^_])") end) as $pr_file |
    (.jobs // {} | to_entries[] | .key as $job | .value |
      (if .["runs-on"] == "agent" then empty
       elif .["runs-on"] == "host" and ($pr_file | not) and (claude | not) and ((.container.image // .container // "") == "factory-job:latest") then empty
       else "\($job): runs on \(.["runs-on"])" end),
      (if ((.if // "") | tostring | contains("vars.FACTORY_ENABLED == '\''true'\''") | not) then "\($job): not switched by FACTORY_ENABLED" else empty end),
      (if claude and (tostring | contains("FACTORY_TOKEN")) then "\($job): the agent sees FACTORY_TOKEN" else empty end),
      (if (claude | not) and (tostring | contains("CLAUDE_CODE_OAUTH_TOKEN")) then "\($job): the Claude token outside an agent" else empty end),
      (.steps[]?.uses // empty | select(. != "actions/upload-artifact@v3" and . != "actions/download-artifact@v3") | "\($job): uses \(.)"))
  ' <<< "$json"
}

problems() {
  lint "$1" | paste -sd '|' -
}

echo "the templates"
count=0
for file in "$TEMPLATES"/*.yml; do
  count=$((count + 1))
  check "$(basename "$file") keeps every rule" "" "$(problems "$file")"
done
check "five templates" 5 "$count"
for name in factory-spec factory-implement factory-review factory-queue factory-stats; do
  check "$name.yml exists" yes "$([ -f "$TEMPLATES/$name.yml" ] && echo yes || echo no)"
done

owner_only() {
  as_json "$TEMPLATES/$1.yml" | jq -r --arg job "$2" '.jobs[$job].if | contains("github.event.sender.login == github.repository_owner")'
}
check "the spec agent starts only on the owner's events" true "$(owner_only factory-spec collect)"
bot_opens() {
  as_json "$TEMPLATES/$1.yml" | jq -r --arg job "$2" '.jobs[$job].if | contains("(github.event_name == '"'"'issues'"'"' && github.event.sender.login == '"'"'factory'"'"')")'
}
check "the spec agent also starts on an issue the factory bot opened" true "$(bot_opens factory-spec collect)"
check "the factory bot cannot start a build" false "$(bot_opens factory-implement prepare)"
check "a build starts only on the owner's label, or by hand" true "$(owner_only factory-implement prepare)"

skips_start=$(as_json "$TEMPLATES/factory-review.yml" | jq -r '.jobs.which.if | contains("!(github.event.action == '"'"'opened'"'"' && startsWith(github.head_ref, '"'"'factory/'"'"'))")')
check "the review skips the factory's empty start commit" true "$skips_start"

pinned=$(grep -hoE '^  CORE_REF: v[0-9]+\.[0-9]+\.[0-9]+$' "$TEMPLATES"/*.yml | sort -u | wc -l | tr -d ' ')
check "every template pins one core version" 1 "$pinned"

echo "the rules catch what they should"
bad() {
  printf '%s\n' "$2" > "$WORK/$1.yml"
  problems "$WORK/$1.yml"
}
GOOD_STEP='      - run: core/factory/queue/next.sh'
check "another runner is caught" "a: runs on ubuntu-latest" "$(bad runner "jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: ubuntu-latest
    steps:
$GOOD_STEP")"
check "a trusted job on host, in a workflow that never runs a pull request's own file, passes" "" "$(bad host "on:
  pull_request_target:
jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: host
    container:
      image: factory-job:latest
    steps:
$GOOD_STEP")"
check "a job on host in a workflow a pull request can change is caught" "a: runs on host" "$(bad hostpr "on:
  pull_request:
jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: host
    container:
      image: factory-job:latest
    steps:
$GOOD_STEP")"
check "an agent on host is caught" "a: runs on host" "$(bad hostagent "on:
  pull_request_target:
jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: host
    container:
      image: factory-job:latest
    steps:
      - run: claude -p x")"
check "a job on host without the job image is caught" "a: runs on host" "$(bad hostimage "on:
  pull_request_target:
jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: host
    steps:
$GOOD_STEP")"
check "a job without the switch is caught" "a: not switched by FACTORY_ENABLED" "$(bad switch "jobs:
  a:
    runs-on: agent
    steps:
$GOOD_STEP")"
check "the bot's token next to the agent is caught" "a: the agent sees FACTORY_TOKEN" "$(bad token "jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: agent
    steps:
      - run: hand/core/factory/implement/agent.sh --role fix
        env:
          FACTORY_TOKEN: \${{ secrets.FACTORY_TOKEN }}
          CLAUDE_CODE_OAUTH_TOKEN: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}")"
check "the bot's token in a later step of the agent's job is caught" "a: the agent sees FACTORY_TOKEN" "$(bad later "jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: agent
    steps:
      - run: claude -p x
      - run: git push
        env:
          T: \${{ secrets.FACTORY_TOKEN }}")"
check "the Claude token in a job without an agent is caught" "a: the Claude token outside an agent" "$(bad claude "jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: agent
    env:
      CLAUDE_CODE_OAUTH_TOKEN: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    steps:
$GOOD_STEP")"
check "a token for every job is caught" "a token for every job" "$(bad global "env:
  FACTORY_TOKEN: \${{ secrets.FACTORY_TOKEN }}
jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: agent
    steps:
$GOOD_STEP")"
check "artifact actions v4 are caught" "a: uses actions/upload-artifact@v4|a: uses actions/download-artifact@v4" "$(bad v4 "jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: agent
    steps:
      - uses: actions/upload-artifact@v4
      - uses: actions/download-artifact@v4")"
check "any other action is caught" "a: uses actions/checkout@v7" "$(bad checkout "jobs:
  a:
    if: \${{ vars.FACTORY_ENABLED == 'true' }}
    runs-on: agent
    steps:
      - uses: actions/checkout@v7")"
check "a file that is not YAML is caught" "not YAML" "$(bad broken "jobs: [a")"

echo
echo "the core comes from CORE_URL without a token"
declares_url=0
for file in "$TEMPLATES"/*.yml; do
  as_json "$file" | jq -e '.env | has("CORE_URL")' > /dev/null && declares_url=$((declares_url + 1))
done
check "every template declares CORE_URL" 5 "$declares_url"

mkdir -p "$WORK/bin"
cat > "$WORK/bin/git" << 'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GIT_LOG"
EOF
chmod +x "$WORK/bin/git"

run_fetch() {
  local script=$1 url=$2
  rm -f "$WORK/git.log"
  (cd "$(mktemp -d "$WORK/run.XXXXXX")" && env -i PATH="$WORK/bin:$PATH" GIT_LOG="$WORK/git.log" \
    CORE_URL="$url" CORE_REF=v9.9.9 FACTORY_TOKEN=tok-secret GITHUB_SERVER_URL=https://forge.test CORE_REPO=o/factory \
    bash -c "$script") > /dev/null 2>&1
  cat "$WORK/git.log" 2> /dev/null
}

for file in "$TEMPLATES"/*.yml; do
  name=$(basename "$file" .yml)
  scripts=$(as_json "$file" | jq -c '[.jobs[].steps[]?.run // empty | select(contains("git init -q core"))]')
  total=$(jq 'length' <<< "$scripts")
  check "$name has a step that fetches the core" yes "$([ "$total" -ge 1 ] && echo yes || echo no)"
  for ((index = 0; index < total; index++)); do
    script=$(jq -r --argjson i "$index" '.[$i]' <<< "$scripts")
    log=$(run_fetch "$script" https://github.example/o/factory)
    check "$name #$index: fetches from CORE_URL" yes "$(grep -qF 'https://github.example/o/factory v9.9.9' <<< "$log" && echo yes || echo no)"
    check "$name #$index: sends no token to CORE_URL" no "$(grep -qF tok-secret <<< "$log" && echo yes || echo no)"
    log=$(run_fetch "$script" "")
    check "$name #$index: falls back to the forge with the token" yes "$(grep -qF 'https://forge.test/o/factory.git v9.9.9' <<< "$log" && grep -qF 'Authorization: token tok-secret' <<< "$log" && echo yes || echo no)"
  done
done

echo "$PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
