# Stack packs v0.2.0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The factory core resolves stack packs (`go`, `node-web`) from a project's `.factory/config`, with project overrides winning, and activity-tracker's factory writes Go.

**Architecture:** Packs are folders under `stacks/<pack>/` in the factory repo. `factory/config.sh` gains functions that parse `stacks=pack@dir`, resolve each pack file (project `.factory/stacks/<pack>/<file>` first, core second) and stack prompt add-ons. A new dispatcher `factory/check.sh` becomes `factory-check`: `pack:check` runs the resolved pack `check.sh` in the pack's directory after an optional `before.sh`; plain names go to the project's `.factory/check.sh` as today. `agent.yml` installs tools from resolved versions. Each pack ships a reusable CI workflow `.github/workflows/stack-<pack>.yml`.

**Tech Stack:** Bash, GitHub Actions YAML, shellcheck. Packs drive Go (gofmt, go vet, go test) and Node (npm or yarn by lockfile).

**Spec:** `docs/superpowers/specs/2026-12-04-stack-packs-design.md`

**Precondition:** activity-tracker's Spring removal PR (rollout step 0, in progress in another session) is merged before Task 8.

**Out of scope here (v0.3.0):** `expo-ios`, `python`, Mac runner, `default_branch` / `ci_workflow` config, audio-looper.

## Global Constraints

- Repo rules (`CLAUDE.md`): every script `set -euo pipefail` (or `-uo` when it handles failures itself); every input validated with a regex before use; no comments in code; only `factory/forge.sh` calls `gh`; every rule has a test in `factory/test/*.sh` using the existing `check "name" expected actual` style.
- Scripts run from trusted code only: core at the pinned tag, project `.factory/` from `main`, never from the pull request.
- Override rule: project `.factory/stacks/<pack>/<file>` wins over core `stacks/<pack>/<file>`; an empty project file disables that file.
- Prompt stacking order: core role prompt → each pack's add-on (in `stacks=` order) → project `.factory/prompts/<role>.md`.
- Check names: `<pack>:<check>` for pack checks, `^[a-z0-9-]{1,30}$` for project checks.
- Version resolution per tool: project config key (`go_version`, `node_version`, `java_version`, `python_version`) → version file in the pack directory (`go.mod` `go` line; `.nvmrc`; `.python-version`) → `pack.conf` default.
- Pack names `^[a-z][a-z0-9-]{0,29}$`; pack directories follow the existing `writable_paths` path regex without trailing slash, or `.` for the repo root.
- `shellcheck` and all `factory/test/*.sh` green in CI.

## Review Focus

1. A project override file that exists but is empty → that file is skipped (no prompt add-on, no `before.sh`), never "file not found" errors.
2. `stacks=` naming a pack the core does not have → the agent setup fails early with `factory: unknown stack <name>`, not a silent skip.
3. A pack directory that does not exist in the checkout → `factory-check go:test` exits non-zero with `factory: no directory backend-go`, not a check run in the repo root.
4. Malicious values in config (`stacks=go@../etc`, `checks=go:test;rm`) → rejected by the regex, never reach a shell.
5. `before.sh` fails (Postgres does not start) → the check fails with the hook's last lines shown; the pack check is not run against a missing database.

Each line has its test in the owning task (Tasks 1 and 2).

---

### Task 1: Stack parsing, file resolution, prompt stacking in `config.sh`

**Files:**
- Modify: `factory/config.sh`
- Test: `factory/test/config.sh`

**Interfaces:**
- Consumes: `factory_config`, `factory_project_dir` (existing).
- Produces:
  - `factory_core_dir` → prints core root (dir of `factory/`), honours `FACTORY_CORE` env.
  - `factory_stacks` → prints one `pack dir` line per valid entry of `stacks=`; exits 2 with `factory: unknown stack <name>` if `<core>/stacks/<pack>/pack.conf` is missing.
  - `factory_pack_file PACK FILE` → prints the resolved path, or nothing if neither exists or the project file is empty.
  - `factory_checks` → prints valid check names from `checks=` (`pack:check` only for packs listed in `stacks=`).
  - `factory_prompt ROLE CORE_FILE` (changed) → core, then `## Stack: <pack>` + `stacks/<pack>/<role>.md` for `implement`, `fix` (uses `implement.md`), `review` (uses `review.md`), then `## This project` + project add-on.

- [ ] **Step 1: Write failing tests** in `factory/test/config.sh`, building a fake core in `$WORK/core/stacks/{go,node-web}/` and project in `$WORK/project/`:
  - `check "stacks parse pack and dir" "go backend-go|node-web frontend" "$(factory_stacks | paste -sd '|' -)"` with `stacks=go@backend-go node-web@frontend`
  - `check "a root pack dir is ." "go ." …` with `stacks=go@.`
  - `check "an unsafe dir is refused" "2" …` for `stacks=go@../etc` (exit status)
  - `check "an unknown stack stops" "2|factory: unknown stack rust" …`
  - `check "the project file wins" "$WORK/project/stacks/go/check.sh" "$(factory_pack_file go check.sh)"`
  - `check "the core file is the fallback" "$WORK/core/stacks/go/check.sh" …`
  - `check "an empty project file disables it" "" "$(factory_pack_file go before.sh)"` with an empty project `before.sh` and a core one present
  - `check "pack checks need their pack listed" "go:test|e2e" "$(factory_checks | paste -sd '|' -)"` with `checks=go:test python:test e2e go:te;st`
  - `check "pack add-ons sit between core and project" "core text|## Stack: go|go text|## This project|project text" …`
  - `check "fix uses the pack's implement add-on" …`
- [ ] **Step 2: Run** `bash factory/test/config.sh` — expected: the new checks FAIL (functions not defined).
- [ ] **Step 3: Implement** the five functions in `factory/config.sh` per Interfaces; reuse the `writable_paths` path regex for dirs.
- [ ] **Step 4: Run** `bash factory/test/config.sh && shellcheck factory/config.sh` — expected: all pass, existing ones too.
- [ ] **Step 5: Commit** `Stack packs: parse stacks, resolve pack files, stack prompt add-ons`.

### Task 2: The `factory-check` dispatcher with `before.sh`

**Files:**
- Create: `factory/check.sh`
- Test: `factory/test/check.sh`; add `bash factory/test/check.sh` to `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: Task 1 functions; env `FACTORY_CORE`, `FACTORY_CONFIG`, `FACTORY_WORKSPACE` (repo checkout, default `$PWD`).
- Produces: `factory/check.sh NAME`:
  - `pack:check` → refuses unless listed by `factory_checks`; `cd "$FACTORY_WORKSPACE/<dir>"` (missing → `factory: no directory <dir>`, exit 1); runs resolved `before.sh` if any, failing with its last 30 lines; then runs resolved `check.sh <check>` and passes its exit status through.
  - plain name → `exec <project>/.factory/check.sh NAME` (today's behaviour).
  - Pack `check.sh` contract: `check.sh <check>` in the pack dir, exit 0 green, non-zero red, prints a short summary and the log tail on failure; exit 2 for an unknown check name.

- [ ] **Step 1: Write failing tests** with fake packs whose `check.sh` echoes `$PWD` and `$1`:
  - `check "a pack check runs in its directory" "$WORK/repo/backend-go test" …`
  - `check "before.sh runs first" "before|check" …`
  - `check "a failing before.sh stops the check" "1|db down" …` (status and last line; pack check output absent)
  - `check "a missing directory fails" "1|factory: no directory backend-go" …`
  - `check "an unlisted check is refused" "2" …`
  - `check "a plain name goes to the project's check.sh" "project e2e" …`
- [ ] **Step 2: Run** `bash factory/test/check.sh` — expected FAIL (no script).
- [ ] **Step 3: Implement** `factory/check.sh`.
- [ ] **Step 4: Run** `bash factory/test/check.sh && shellcheck factory/check.sh` — expected pass.
- [ ] **Step 5: Commit** `Stack packs: factory-check dispatches pack checks`.

### Task 3: Tool versions from packs

**Files:**
- Create: `factory/tools.sh`
- Test: `factory/test/check.sh` (new section `tools.sh`)

**Interfaces:**
- Consumes: Task 1; `pack.conf` lines `tools=go node` and `go_default=1.27` style keys.
- Produces: `factory/tools.sh` prints `go=<v>`, `node=<v>`, `java=<v>`, `python=<v>` (empty when no pack needs it), each version `^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$` or empty. Resolution per Global Constraints.

- [ ] **Step 1: Failing tests:** `"go version comes from go.mod" "go=1.27.4"` (fixture `go.mod` with `go 1.27.4`); `"the config overrides go.mod" "go=1.28"`; `"node falls back to pack.conf" "node=22"`; `"an unsafe version is dropped" "go="`; `"no pack, no tool" "python="`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** `factory/tools.sh`.
- [ ] **Step 4: Run** tests + shellcheck — PASS.
- [ ] **Step 5: Commit** `Stack packs: tool versions from config, version files, pack defaults`.

### Task 4: `agent.yml` uses packs

**Files:**
- Modify: `.github/workflows/agent.yml` (settings step ~lines 108–137, setup steps ~143–161)

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: in the agent job, `factory-check` = a generated wrapper `exec env FACTORY_CORE=$RUNNER_TEMP/core FACTORY_CONFIG=$RUNNER_TEMP/project-factory/config FACTORY_WORKSPACE=$GITHUB_WORKSPACE $RUNNER_TEMP/core/factory/check.sh "$@"`; outputs `go`, `node`, `java`, `python` from `tools.sh`.

- [ ] **Step 1:** Copy `core/factory` and `core/stacks` to `$RUNNER_TEMP/core/`; generate and `sudo install` the wrapper instead of the project's `check.sh`; build `Bash(factory-check <name>)` allowances from `factory_checks` (names with `:` allowed by the new regex `^[a-z][a-z0-9-]{0,29}(:[a-z0-9-]{1,30})?$`); fail the step on `factory_stacks` exit 2.
- [ ] **Step 2:** Replace the Java/Node steps with four conditional setup steps: `actions/setup-go` (`go-version`), `actions/setup-node`, `actions/setup-java` (temurin), `astral-sh/setup-uv` + `python-version`, each `if: steps.settings.outputs.<tool> != ''`. Pin each action like the existing ones.
- [ ] **Step 3: Verify** `actionlint .github/workflows/agent.yml` (install via `go install github.com/rhysd/actionlint/cmd/actionlint@latest` if missing) — expected no errors; `bash factory/test/run.sh` and `bash factory/test/implement.sh` still pass.
- [ ] **Step 4: Commit** `Stack packs: the agent job installs tools and checks from packs`.

### Task 5: The `go` pack

**Files:**
- Create: `stacks/go/{pack.conf,check.sh,implement.md,review.md}`, `stacks/go/fixture/{pass,fail}/` (each: `go.mod` with `go 1.27`, one package, one test; `fail` has a failing test), `.github/workflows/stack-go.yml`
- Modify: `.github/workflows/ci.yml` (job `packs`)

**Interfaces:**
- `pack.conf`: `tools=go`, `go_default=1.27`, `checks=test build`.
- `check.sh test`: `gofmt -l .` must print nothing, then `go vet ./...`, then `go test ./...`; `check.sh build`: `go build ./...`.
- `stack-go.yml` (`on: workflow_call`), inputs: `directory` (string, required), `postgres` (boolean, default false); when `postgres`, a `postgres:17-alpine` service with `POSTGRES_PASSWORD=postgres`, env `PGHOST=localhost`, and the caller's `.factory/stacks/go/before.sh` runs first if present; then `check.sh test` and `check.sh build`, with `setup-go` reading `go-version-file: <directory>/go.mod`.
- `implement.md`: Go rules (logic out of HTTP handlers, small packages, errors wrapped with context and returned, table tests including failure cases, `gofmt`, no comments, stdlib first). `review.md`: what a reviewer flags in Go (ignored errors, goroutine leaks, SQL built by string concat, missing context cancellation, tests only on the happy path).

- [ ] **Step 1:** Add CI job `packs` running `FACTORY_CORE=. bash factory/test/packs.sh go` which runs `check.sh test` in `fixture/pass` (expect 0) and `fixture/fail` (expect non-zero, output contains `FAIL`). Create `factory/test/packs.sh`.
- [ ] **Step 2: Run** `bash factory/test/packs.sh go` — FAIL (no pack).
- [ ] **Step 3:** Create the pack files and fixtures.
- [ ] **Step 4: Run** `bash factory/test/packs.sh go && shellcheck stacks/*/check.sh` — PASS; `actionlint .github/workflows/stack-go.yml` clean.
- [ ] **Step 5: Commit** `Stack pack: go`.

### Task 6: The `node-web` pack

**Files:**
- Create: `stacks/node-web/{pack.conf,check.sh,implement.md,review.md}`, `stacks/node-web/fixture/{pass,fail}/` (each: `package.json` with `lint`, `test`, `build` scripts using only `node` so no install is needed; `fail` has `test` exiting 1), `.github/workflows/stack-node-web.yml`

**Interfaces:**
- `pack.conf`: `tools=node`, `node_default=22`, `checks=lint test build`.
- `check.sh <lint|test|build>`: package manager from lockfile (`yarn.lock` → `yarn --silent <script>`, else `npm run --silent <script>`); runs the script of the same name.
- `stack-node-web.yml` inputs: `directory`; installs with `yarn install --frozen-lockfile` or `npm ci`, then lint, test, build.
- `implement.md` / `review.md`: React/TypeScript rules (typed props, no `any`, data fetching outside render, accessible labels, tests through user-visible behaviour).

- [ ] **Step 1:** Extend `factory/test/packs.sh` with `node-web`; run — FAIL.
- [ ] **Step 2:** Create pack and fixtures.
- [ ] **Step 3: Run** `bash factory/test/packs.sh node-web` — PASS; shellcheck, actionlint clean.
- [ ] **Step 4: Commit** `Stack pack: node-web`.

### Task 7: Example, README, release

**Files:**
- Modify: `example/.factory/config` (`stacks=node-web@.`, `checks=node-web:test`), `example/.factory/check.sh` (removed if no plain checks remain; README says when to keep it), `README.md` (section "Stack packs": the override rule, prompt stacking order, version resolution, how to add a pack, how to upstream a project override), `pins.sh` (also covers `stack-*.yml` callers in `example/`)

- [ ] **Step 1:** Update files; `bash pins.sh` — expected `core pinned at v0.1.0`.
- [ ] **Step 2:** Full local run: `shellcheck *.sh example/.factory/*.sh factory/*.sh factory/*/*.sh factory/test/stubs/* stacks/*/check.sh` and every `factory/test/*.sh` — all pass.
- [ ] **Step 3: Commit** `Stack packs: example and README`. Push a branch, open a PR in `eugenlinde/factory`, CI green.
- [ ] **Step 4:** After merge, `./release.sh v0.2.0` and `git push origin main v0.2.0` — only after the lead reports and the developer has not objected (public repo).

### Task 8: activity-tracker adopts v0.2.0

**Precondition:** Spring removal PR merged; factory `v0.2.0` tagged.

**Files (activity-tracker):**
- Modify: `.factory/config` (`stacks=go@backend-go node-web@frontend`, `checks=go:test node-web:lint node-web:test node-web:build e2e`, drop `java_version`, `node_version=22`)
- Create: `.factory/stacks/go/before.sh` (start Postgres via `docker compose up -d --wait postgres`, run the migrate image against it, export `TEST_DATABASE_URL`)
- Modify: `.factory/check.sh` (only `e2e` left), `.factory/prompts/*.md` (drop what the packs now say), `.factory/setup.sh` (drop Go install added by step 0), the six caller workflows `@v0.1.0` → `@v0.2.0`, `.github/workflows/ci.yml` jobs `go` and `frontend` → `uses: eugenlinde/factory/.github/workflows/stack-go.yml@v0.2.0` (`directory: backend-go`, `postgres: true`) and `stack-node-web.yml@v0.2.0` (`directory: frontend`); `images` keeps `needs` on them
- Docs: `docs/ARCHITECTURE.md` factory section, `.claude/DECISIONS.md`, `.claude/NOTES.md`

- [ ] **Step 1:** Make the changes on a branch; locally `FACTORY_CORE=~/Projects/Personal/factory FACTORY_CONFIG=.factory/config bash ~/Projects/Personal/factory/factory/check.sh go:test` — expected green with the DB tests running (not skipped: `go test -v ./internal/api/ | grep -c SKIP` → 0).
- [ ] **Step 2:** PR with label `protected-area`; CI green (including `deploy` skipped on PR). Merge waits for the developer.
- [ ] **Step 3: Proof run** after merge: open a small real issue (a backend change in Go plus a test). The developer approves the spec. Expected: the implementation PR touches `backend-go/` only, `factory-check go:test` appears in the run, review and gate pass, staging deploy works. Record numbers in `.claude/NOTES.md`.
