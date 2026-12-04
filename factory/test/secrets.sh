#!/usr/bin/env bash
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 1
pass=0
fail=0

for workflow in .github/workflows/*.yml; do
  grep -q 'secrets\.CLAUDE_CODE_OAUTH_TOKEN' "$workflow" || continue
  grep -q 'workflow_call:' "$workflow" || continue
  name=$(basename "$workflow")
  if awk '/^on:/,/^permissions:/' "$workflow" | grep -q '^      CLAUDE_CODE_OAUTH_TOKEN:'; then
    pass=$((pass + 1))
  else
    echo "FAIL $name uses the Claude token but does not declare it under workflow_call secrets"
    fail=$((fail + 1))
  fi
  caller="example/.github/workflows/$name"
  if [ -f "$caller" ]; then
    if grep -qF "CLAUDE_CODE_OAUTH_TOKEN: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}" "$caller"; then
      pass=$((pass + 1))
    else
      echo "FAIL example caller $name does not pass the Claude token"
      fail=$((fail + 1))
    fi
  fi
done

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
