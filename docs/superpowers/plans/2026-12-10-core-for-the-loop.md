# Core changes for the agentic loop: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the factory core what the `factory-loop` experiment needs: one config key that puts every agent on one model, and the three forge operations the PO's tools call.

**Architecture:** `factory/config.sh` learns the key `model`; `factory_model` and `factory_fallback_model` honour it. `factory/forge.sh` gets three functions, each one REST call, in the style of the existing ones. Released as `v0.5.0`.

**Tech Stack:** Bash, jq, curl; tests are plain Bash with the stubs in `factory/test/stubs/`.

**Spec:** `docs/superpowers/specs/2026-12-10-agentic-loop-design.md` ("Factory core change"). Deviation from the spec, agreed in the plan review: the spec allowed one core change; the forge functions are a second one, because the project rule is that only `factory/forge.sh` talks to the forge and the loop's tools reuse it.

## Global Constraints

- Every script: `set -euo pipefail` (or `-uo` when it handles failures itself), input validated with a regex before use, no secret printed.
- No comments in code.
- Every rule has a test in `factory/test/*.sh`; run every `factory/test/*.sh`, `bash factory/test/packs.sh <pack>` for each pack, `bash pins.sh` and `shellcheck` on changed files before committing.
- Model ids match `^[A-Za-z0-9][A-Za-z0-9._:-]*$` (the regex `run-agent.sh` already uses).

## Review Focus

- `model=` with spaces or an invalid id (`model = claude sonnet`, `model=$(x)`): every role fails with exit 2 naming the value; nothing runs on a half-parsed model. Test in Task 1.
- `model=` set while the config also has an unknown key: the unknown key still fails loudly. Covered by the existing tests, unchanged.
- `model=` empty (`model=`): same as absent, the fixed models and fallbacks apply. Test in Task 1.
- `forge_pr_merge` on a head that moved since the PO looked: the forge refuses and the function fails, so the PO never merges code it did not see. Test in Task 2.
- `forge_issue_create` with a body holding quotes, newlines and `$`: sent verbatim as JSON. Test in Task 2.

---

### Task 1: The `model` config key

**Files:**
- Modify: `factory/config.sh` (`factory_config_check`, `factory_model`, `factory_fallback_model`)
- Modify: `factory/test/config.sh`
- Modify: `README.md` (the config table and the paragraph on models under "Adopting it in a project", step 4)

**Interfaces:**
- Produces: `.factory/config` key `model=<id>`. `factory_model ROLE` prints that id for every role when set; `factory_fallback_model ROLE` prints an empty line for every role when set. Unknown roles still fail with exit 2.

- [ ] **Step 1: Write the failing tests** in `factory/test/config.sh`, after the existing model checks, each with the config written first:

```bash
printf '%s\n' 'model=claude-sonnet-5-5' > "$FACTORY_CONFIG"
check "model= puts the spec agent on that model" "claude-sonnet-5-5" "$(factory_model spec)"
check "model= puts the review agent on that model" "claude-sonnet-5-5" "$(factory_model review)"
check "model= puts the implementation agent on that model" "claude-sonnet-5-5" "$(factory_model implement)"
check "model= leaves the spec agent without a fallback" "" "$(factory_fallback_model spec)"
check "model= leaves the review agent without a fallback" "" "$(factory_fallback_model review)"
check "model= does not make an unknown role valid" "2|" "$(out=$(factory_model boss 2> /dev/null); echo "$?|$out")"
printf '%s\n' 'model=' > "$FACTORY_CONFIG"
check "an empty model= keeps the fixed models" "claude-fable-5-2" "$(factory_model spec)"
check "an empty model= keeps the fallback" "claude-opus-5-5" "$(factory_fallback_model spec)"
printf '%s\n' 'model=claude sonnet' > "$FACTORY_CONFIG"
check "a model id with a space is refused, naming it" "2|factory: not a model id: claude sonnet" "$(out=$(factory_model spec 2>&1); echo "$?|$out")"
printf '%s\n' 'model=$(touch x)' > "$FACTORY_CONFIG"
check "a model id with shell characters is refused" "2" "$(factory_model implement > /dev/null 2>&1; echo $?)"
check "a bad model id fails the fallback too" "2" "$(factory_fallback_model spec > /dev/null 2>&1; echo $?)"
rm "$FACTORY_CONFIG"
```

- [ ] **Step 2: Run them and see them fail**

Run: `bash factory/test/config.sh`
Expected: the new checks FAIL (`unknown config key model` for the first ones).

- [ ] **Step 3: Implement**

In `factory_config_check` accept `model` next to `writable_paths | stacks`. Add `factory_model_override` (no arguments): reads `factory_config model`; empty → prints nothing, exit 0; matches the Global Constraints regex → prints it; otherwise prints `factory: not a model id: <value>` to stderr and returns 2. `factory_model ROLE`: validate the role first (unknown → exit 2 as today), then use the override when it printed something, else the fixed table. `factory_fallback_model ROLE`: same, and an override means an empty line.

- [ ] **Step 4: Run them and see them pass**

Run: `bash factory/test/config.sh`
Expected: `N passed, 0 failed`.

- [ ] **Step 5: Document it in `README.md`**

Config table: add the row `` | `model` | optional: one model id for every agent; no fallback then (see below) | ``. Change "two keys" to "three keys". After the paragraph on Fable and Opus, add: "With `model=<id>` every agent runs on that model and none falls back: a run stopped by the usage limit fails, as the implementation agents' runs do today."

- [ ] **Step 6: Run every test, shellcheck, commit**

Run: `for t in factory/test/*.sh; do bash "$t" || echo "FAILED $t"; done; for p in stacks/*/; do bash factory/test/packs.sh "$(basename "$p")"; done; shellcheck factory/config.sh factory/test/config.sh`
Expected: no `FAILED`, no shellcheck output.

```bash
git add factory/config.sh factory/test/config.sh README.md
git commit -m "Config key model= puts every agent on one model"
```

### Task 2: Forge operations for the loop

**Files:**
- Modify: `factory/forge.sh`
- Modify: `factory/test/forge.sh` (new cases under `echo "issues"` and next to the pull request cases)

**Interfaces:**
- Produces (all read `GITHUB_SERVER_URL` and `FACTORY_TOKEN` like the rest of `forge.sh`):
  - `forge_issue_create REPO TITLE BODY_FILE` → prints the new issue's number; exit non-zero on a forge error. Call: `POST /repos/REPO/issues {"title":…, "body":…}`.
  - `forge_issue_close REPO NUMBER` → `PATCH /repos/REPO/issues/NUMBER {"state":"closed"}`.
  - `forge_pr_merge REPO NUMBER HEAD_SHA` → `POST /repos/REPO/pulls/NUMBER/merge {"Do":"merge","head_commit_id":HEAD_SHA,"delete_branch_after_merge":true}`. `HEAD_SHA` must match `^[0-9a-f]{40}$`, else exit 2 and no call.

- [ ] **Step 1: Write the failing tests** (use the file's `begin`/`forge`/`expect_*`/`end` and `answer` helpers):

  - "an issue is created from a file, verbatim": body file holding `a "quoted" $HOME` + newline + `line 2`; `answer "POST /repos/o/r/issues …"` returning `{"number":41}`; expect output `41`, status 0, and the log line with the body JSON-escaped exactly (`"body":"a \"quoted\" $HOME\nline 2\n"`).
  - "a created issue without a number fails": answer `{}`; expect status non-zero.
  - "an issue is closed": expect the single log line `curl PATCH /repos/o/r/issues/9 {"state":"closed"}`.
  - "a pull request is merged at the head the caller saw": `forge forge_pr_merge o/r 12 <40 hex>`; expect the one POST with `Do`, `head_commit_id`, `delete_branch_after_merge`.
  - "a merge without a full commit id is refused": `abc123` → status 2, empty log.
  - "a refused merge fails": `STUB_API_FAIL_ON="POST /repos/o/r/pulls/12/merge*"` → status non-zero.

- [ ] **Step 2: Run them and see them fail**

Run: `bash factory/test/forge.sh`
Expected: the new cases FAIL (`command not found`).

- [ ] **Step 3: Implement the three functions** in `factory/forge.sh` next to their kin (`forge_issue_*`, `forge_pr_close`). Build JSON with `jq -n --arg/--rawfile` as `forge_pr_create` does; `forge_issue_create` prints `.number` with `jq -er '.number'`.

- [ ] **Step 4: Run them and see them pass**

Run: `bash factory/test/forge.sh`
Expected: `N passed, 0 failed`.

- [ ] **Step 5: Run every test, shellcheck, commit**

Same command as Task 1 Step 6, with `factory/forge.sh factory/test/forge.sh` for shellcheck.

```bash
git add factory/forge.sh factory/test/forge.sh
git commit -m "Forge: create and close issues, merge a pull request at a given head"
```

### Task 3: Release

- [ ] **Step 1: Release** (on `main`, after this branch is merged; `release.sh` needs a clean tree)

Run: `./release.sh v0.5.0`
Expected: `Tagged v0.5.0. Publish it: git push origin main v0.5.0`. Pushing is the owner's call.
