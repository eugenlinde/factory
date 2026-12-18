# Public factory-loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A public, minimal, product-neutral `eugenlinde/factory-loop` on GitHub, with the `node-web` stack, that fetches the public core from GitHub.

**Architecture:** A new local repository `~/Projects/Personal/factory-loop-public` starts as a copy of the private `~/Projects/Personal/factory-loop` and is made generic in place: product specifics leave, the stack moves to `stacks/node-web/`, settings come from `.env`. The core (`~/Projects/Personal/factory`) gains `CORE_URL` so its workflows fetch the core from a public URL without a token, and is released as `v0.5.0`.

**Tech Stack:** bash, Docker compose, Forgejo Actions YAML, GitHub Actions (for the loop's own tests), Node 24 (starting app).

**Spec:** `docs/superpowers/specs/2026-12-18-public-factory-loop-design.md` in the core repository.

## Global Constraints

- Every script: `set -euo pipefail` (or `-uo` when it handles failures itself); input validated with a regex before use; no secret printed.
- Every rule has a test; `bash test/run-all.sh` (loop) and every `factory/test/*.sh`, `factory/test/packs.sh node-web`, `bash pins.sh` (core) pass, and `shellcheck` is clean.
- No comments in code. Functions at most 3 positional arguments.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- The private repo `~/Projects/Personal/factory-loop` and the running `loop` compose project are never modified.
- Nothing personal in the new repo: no IPv4 address outside `127.0.0.0/8` and the documentation ranges `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`; no email except `*@users.noreply.github.com`, `noreply@anthropic.com` and `*.invalid`/`example.com` test addresses; no owner domain (listed only in the git-ignored `.private-patterns`).
- Settings in `.env`: `FORGE_URL`, `APP_REPO`, `PO_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CORE_URL` (default `https://github.com/eugenlinde/factory`), `CORE_REF` (tag `vX.Y.Z` or 40-hex commit), `STACK` (only `node-web`), `EGRESS_HOSTS` (space-separated host names).
- The app contract: one container, port 8080, data under `/data`, `GET /health` → 200 within 120 s, outbound only through `HTTPS_PROXY`/`HTTP_PROXY`, errors as one JSON line with `"level":"error"`.
- The core is pushed and released only in Task 9, after every other task is green; the controller confirms with the owner right before the pushes.

## Review Focus

1. A `CORE_URL` on GitHub: no request to it ever carries `FACTORY_TOKEN` or `PO_TOKEN` (workflow fetch, image build, seed, test fetch).
2. `EGRESS_HOSTS` with a malformed host (`a.b;rm`, `*.x.com`, empty, a URL with scheme): refused at build/prepare time, not turned into a permissive regex.
3. `STACK` set to anything but `node-web`, or to `../x`: refused before any file is read from `stacks/`.
4. A fresh user following only the README from zero: every file the README tells them to copy exists, every setting it names is in `.env.example`, and the seed works with no local core checkout.
5. The PO's instructions after the cut: no reference left to `po-mcp`, the eval gate, Statistikaamet, OpenRouter or Estonian, while the Playwright browser for QA stays.

---

### Task 1: Core fetches itself from `CORE_URL` without a token

**Files (core repo `~/Projects/Personal/factory`):**
- Modify: `example/.forgejo/workflows/factory-{spec,implement,review,queue,stats}.yml` (env block and the 9 `git init -q core && … fetch …` lines)
- Modify: `factory/test/templates.sh`
- Modify: `README.md` ("Adopting it in a project", step 2/3)

**Interfaces:**
- Produces: every template's top `env:` has `CORE_URL: ""` beside `CORE_REPO` and `CORE_REF`. Each core fetch is: when `CORE_URL` is non-empty, `git -C core fetch -q --depth 1 "$CORE_URL" "$CORE_REF"` with no `http.extraHeader`; otherwise today's command unchanged.

- [ ] **Step 1: Write the failing tests** in `factory/test/templates.sh`:
  - `check "every template declares CORE_URL" 5 <count of templates with a top-level env CORE_URL>`
  - For each template, extract each `run:` that contains `git init -q core`, run it in a temp dir with a stub `git` on `PATH` that appends its argv to a file, twice:
    - with `CORE_URL=https://github.example/o/factory CORE_REF=v9.9.9 FACTORY_TOKEN=tok-secret GITHUB_SERVER_URL=https://forge.test CORE_REPO=o/factory`: `check "<name>: fetches from CORE_URL" yes` (argv contains `https://github.example/o/factory`) and `check "<name>: sends no token to CORE_URL" no` (argv file contains `tok-secret`);
    - with `CORE_URL=` (empty): `check "<name>: falls back to the forge" yes` (argv contains `https://forge.test/o/factory.git` and `Authorization: token tok-secret`).
- [ ] **Step 2: Run** `bash factory/test/templates.sh` — expected: the new checks FAIL.
- [ ] **Step 3: Implement** the env line and the `if [ -n "$CORE_URL" ]; then …; else …; fi` form in all 9 places.
- [ ] **Step 4: Run** every `factory/test/*.sh`, `bash factory/test/packs.sh node-web`, `bash pins.sh`, `shellcheck` on the core's scripts — expected: all pass.
- [ ] **Step 5: README**: in "Adopting it in a project", say the core can be fetched from the public GitHub repository by setting `CORE_URL: https://github.com/eugenlinde/factory` (no mirror, no read access needed); `CORE_REPO` is used only when `CORE_URL` is empty.
- [ ] **Step 6: Commit** `Workflows fetch the core from CORE_URL without a token`.

### Task 2: New repository from the private copy

**Files:**
- Create: `~/Projects/Personal/factory-loop-public/` (all files of the private repo's `HEAD`, via `git -C ~/Projects/Personal/factory-loop archive HEAD | tar -x -C …`; not `.idea/`, not `.env`, not `app-config/app.env`, not `template/app/node_modules`, not `template/app/dist`)
- Create: `.gitignore` additions: `.private-patterns`, `build/`, `.core/`
- Create: `LICENSE` (MIT, `Copyright (c) 2026 Eugen Linde`, as in the core)

- [ ] **Step 1:** Copy, `git init -b main`, set local `user.name "Eugen Linde"` and `user.email 54354961+eugenlinde@users.noreply.github.com`.
- [ ] **Step 2: Run** `CORE=~/Projects/Personal/factory bash test/run-all.sh` — expected: the same pass count as the private repo (546 passed, 0 failed). This is the baseline.
- [ ] **Step 3: Commit** `Start from the experiment's code`. (History is squashed in Task 9.)

### Task 3: Settings and fetching the core from `CORE_URL`

**Files:**
- Modify: `bin/lib.sh` (`_loop_kind_of_variable`, `_loop_pattern`), `images/fetch-core.sh`, `test/fetch-core.sh`, `compose.yml` (`x-core-args`), `images/po/Dockerfile`, `images/deployer/Dockerfile`, `.env.example`
- Test: `test/lib.sh`, `test/fetch.sh`, `test/compose.sh`

**Interfaces:**
- Produces: `loop_env_check` knows `CORE_URL` (kind `coreurl`: `^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._-]+)+$`), `STACK` (kind `stack`: `^node-web$`), `EGRESS_HOSTS` (kind `hosts`: one or more `^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$` separated by single spaces). `CORE_REPO`, `OPENROUTER_API_KEY`, `LLM_MODEL` are no longer known names.
- Produces: `images/fetch-core.sh DIR` reads `CORE_URL` and `CORE_REF`, fetches `"$CORE_URL"` at `CORE_REF` with no token and no `FORGE_URL`, prints `fetched <CORE_URL> at <CORE_REF>`.

- [ ] **Step 1: Write the failing tests:**
  - `test/lib.sh`: `GOOD_ENV` and `ALL_NAMES` use `CORE_URL=https://github.example/o/factory STACK=node-web EGRESS_HOSTS="api.example.com data.example.org"` instead of `CORE_REPO`, `OPENROUTER_API_KEY`, `LLM_MODEL`; new cases: `STACK=python-uv` refused, `STACK=../x` refused, `EGRESS_HOSTS='a.b;rm'`, `'*.x.com'`, `'https://x.com'`, `'x.com  y.com'` refused, `CORE_URL=http://x/y` refused.
  - `test/fetch.sh`: with a stub `git` recording argv and a token file present, `images/fetch-core.sh` fetches `CORE_URL` and argv never contains the token.
  - `test/compose.sh`: the build args of `po` and `deployer` are `CORE_URL` and `CORE_REF`; no service gets `CORE_REPO`.
- [ ] **Step 2: Run** `bash test/lib.sh; bash test/fetch.sh; bash test/compose.sh` — expected: new cases FAIL.
- [ ] **Step 3: Implement.** `test/fetch-core.sh` (the suite's own core fetch) takes `CORE_URL`/`CORE_REF` the same way. `.env.example` lists every setting from Global Constraints with one line above each saying what it is; `CORE_URL=https://github.com/eugenlinde/factory`, `CORE_REF=v0.5.0`, `STACK=node-web`.
- [ ] **Step 4: Run** `CORE=~/Projects/Personal/factory bash test/run-all.sh` — expected: all pass.
- [ ] **Step 5: Commit** `Settings: CORE_URL, STACK and EGRESS_HOSTS; the core comes from CORE_URL without a token`.

### Task 4: Egress allowlist from `EGRESS_HOSTS`

**Files:**
- Modify: `egress/Dockerfile`, `compose.yml` (`egress.build.args: EGRESS_HOSTS`), delete `egress/filter`
- Create: `egress/filter.sh` (prints one `^host\.with\.dots$` line per host; exits 2 on a malformed list, using the `hosts` pattern from Task 3 inlined, since `bin/lib.sh` is not in the egress build context)
- Test: `test/compose.sh`

- [ ] **Step 1: Write the failing tests:** `egress/filter.sh "a.example.com b.example.org"` prints exactly `^a\.example\.com$` and `^b\.example\.org$`; each malformed value from Task 3 exits 2 and prints nothing to stdout; the Dockerfile runs `filter.sh` with the build arg and the build fails when it exits non-zero; `compose.sh` no longer expects `andmed.stat.ee`/`openrouter.ai`.
- [ ] **Step 2: Run** `bash test/compose.sh` — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `CORE=~/Projects/Personal/factory bash test/run-all.sh` — expected: all pass.
- [ ] **Step 5: Commit** `The egress allowlist comes from EGRESS_HOSTS`.

### Task 5: The `node-web` stack and a product-neutral seed

**Files:**
- Create: `stacks/node-web/app/` (moved from `template/app/`, product-neutral: package name `app`, page title `App`, page shows only the title), `stacks/node-web/rules.md`, `stacks/node-web/ci.yml`, `stacks/node-web/po.md`
- Modify: `template/CLAUDE.md`, `template/.factory/config`, `template/.factory/prompts/{spec,implement,fix,rubric}.md`; delete `template/.forgejo/workflows/ci.yml`
- Modify: `setup/seed.sh`; `app-config/app.env.example` becomes an empty file (the README says what goes in it); `app-config/compose.app.yml` keeps `NODE_USE_ENV_PROXY: "1"`, which other stacks ignore
- Test: `test/compose.sh` and `test/deploy.sh` build their `app.env` from test values, not from `app.env.example`
- Test: `test/seed.sh`

**Interfaces:**
- Consumes: `images/fetch-core.sh DIR` (Task 3).
- Produces: `setup/seed.sh VISION_FILE` with `.env` loaded: validates `STACK`, fetches the core into a temp dir with `images/fetch-core.sh` unless `CORE` points at a checkout (tests), and pushes exactly `main` and `journal`.
- `main` holds: `app/` from `stacks/$STACK/app/`; `CLAUDE.md` = `template/CLAUDE.md` + `stacks/$STACK/rules.md`; `.factory/config` with `stacks=$STACK@app`; the prompts = template prompt + the stack's rules where the template says so; `.forgejo/workflows/ci.yml` = `stacks/$STACK/ci.yml`; the core's `example/.forgejo/workflows/factory-*.yml` with `CORE_URL:` set to `$CORE_URL` and `CORE_REF:` to `$CORE_REF`; `VISION.md`.
- `stacks/node-web/po.md`: the stack facts for the PO (TypeScript, the `node-web` pack, a Vite frontend; CI runs `typecheck`, `lint`, `test`, `build`; you pick the rest).

- [ ] **Step 1: Write the failing tests** in `test/seed.sh` (stubbed `git`/`curl` as today): the pushed branches are exactly `main journal`; no `factory-core`; every pushed `factory-*.yml` has `CORE_URL: <CORE_URL>` and `CORE_REF: <CORE_REF>`; `ci.yml` has no `eval` job; `CLAUDE.md` contains the stack rules and none of `Statistik`, `OpenRouter`, `LLM_MODEL`, `Estonian`, `eval`; `STACK=go` exits 2 with nothing pushed; a seed with no `CORE` and a `CORE_URL` fetches through `fetch-core.sh` (stub) and sends no token there; the final message is `seeded <APP_REPO>: main and journal, core <CORE_REF> from <CORE_URL>`.
- [ ] **Step 2: Run** `bash test/seed.sh` — expected: FAIL.
- [ ] **Step 3: Implement.** Template and prompts keep every loop rule (app contract, JSON error lines, secrets only from the environment, data under `/data`, a test beside every function, no comments); user-facing language becomes "the language `VISION.md` names"; Node/pino/TypeScript rules move to `stacks/node-web/rules.md`; the rubric's eval-gate rule goes.
- [ ] **Step 4: Run** `CORE=~/Projects/Personal/factory bash test/run-all.sh` — expected: all pass.
- [ ] **Step 5: Commit** `The node-web stack in stacks/; the seed pushes main and journal and points the workflows at CORE_URL`.

### Task 6: Product-neutral PO, without `po-mcp`

**Files:**
- Modify: `po/CLAUDE.md`, `po/START.md`, `po/.claude/agents/{qa,devops}.md`, `po/.claude/skills/{qa,devops}/SKILL.md`, `po/bash-guard.sh`, `images/po/Dockerfile`, `images/po/managed-settings.json`, `po/.claude/settings.json`, `README.md` (only the PO tool list here; the rewrite is Task 8)
- Create: `images/po/render.sh` (replaces `@STACK_FACTS@` with `stacks/$STACK/po.md` and `@EGRESS_HOSTS@` with the host list in `po/CLAUDE.md` and `START.md` at image build; refuses an unknown placeholder left over)
- Delete: `bin/po-mcp`, `po/INSPECTOR_VERSION`, `test/mcp.sh`, `test/stubs/inspector-node`
- Test: `test/po-config.sh`, `test/guard.sh`, `test/tools.sh`

- [ ] **Step 1: Write the failing tests:** `po-config.sh`: after `render.sh`, `CLAUDE.md` and `START.md` contain the stack facts and the hosts and no `@…@` placeholder; none of the PO files contains `po-mcp`, `Statistik`, `stat.ee`, `OpenRouter`, `LLM_MODEL`, `Estonian`, `eval gate`, `eval:gate`; `CLAUDE.md` still names `mcp__playwright` QA, `po-wait`, the limits, `po-ask-owner`; the vision is named as the source of the user-facing language. `guard.sh`: `po-mcp list x` is refused as an unknown tool. `tools.sh`: the PO's `PATH` has no `po-mcp`.
- [ ] **Step 2: Run** those three tests — expected: FAIL.
- [ ] **Step 3: Implement.** Keep every sentence about how the loop works; cut product sentences; the "Fixed by the owner" paragraph becomes: stack facts (`@STACK_FACTS@`), the app contract, outbound network only to `@EGRESS_HOSTS@`, config from `app.env`, and the unchanged list of what neither the PO nor the factory may change.
- [ ] **Step 4: Run** `CORE=~/Projects/Personal/factory bash test/run-all.sh` — expected: all pass.
- [ ] **Step 5: Commit** `A product-neutral PO; po-mcp leaves`.

### Task 7: Personal-data test

**Files:**
- Create: `test/private.sh`
- Modify: `test/run-all.sh` (runs it like the others)

- [ ] **Step 1: Write the test** over `git ls-files` plus untracked non-ignored files: fail on an IPv4 outside the ranges in Global Constraints, on an email outside the allowed forms, and on each non-empty line of `.private-patterns` when that file exists (case-insensitive fixed string). Self-check cases on temp files: `10.1.2.3` caught, `127.0.0.1` and `203.0.113.5` pass, `a@b.com` caught, `x@users.noreply.github.com` passes, a pattern from a temp `.private-patterns` caught.
- [ ] **Step 2: Create** the owner's local `.private-patterns` (git-ignored) with the owner's own domains and server address, written by the controller, never committed.
- [ ] **Step 3: Run** `bash test/private.sh` — expected: pass; fix any finding in the files.
- [ ] **Step 4: Commit** `A test that nothing personal is in the repository`.

### Task 8: Documentation, GitHub CI, local acceptance

**Files:**
- Rewrite: `README.md`, `CLAUDE.md` (for an agent working on the loop itself)
- Create: `VISION.example.md`, `.github/workflows/test.yml`, `test/stack-app.sh`, `test/docs.sh`
- Modify: `test/run-all.sh` (shellcheck covers `egress/*.sh`, `images/po/render.sh`, `test/stack-app.sh`)

**Interfaces:**
- `test/stack-app.sh`: skipped with a printed reason when `docker` is missing. For `stacks/$STACK/app`: `npm ci`, then the core pack's `bash "$CORE/stacks/node-web/check.sh" lint|test|build` and `npm run typecheck`; `docker build`; `docker run -d -p 127.0.0.1:0:8080`; `GET /health` answers 200 within 120 s; container removed on exit.
- `test.yml`: on push and pull request; checks out this repo and `eugenlinde/factory` at the `CORE_REF` in `.env.example` into `.core`; installs `shellcheck`, `jq`; runs `CORE=$PWD/.core bash test/run-all.sh`.

- [ ] **Step 1: README**, in this order: what the loop is (one paragraph) and what it is not; how it runs (the five steps, what runs where, the two branches); the app contract; setup from zero (Forgejo repo and bot, token, runners with the job image, Claude token, CI secrets, `.env`, `app-config/app.env`, `VISION.md`, seed, build, start, stop, read the journal); the limits; adding a stack (what goes in `stacks/<name>/`, which core pack, `STACK` pattern and its test); tests. Every file and setting it names exists.
- [ ] **Step 2: `CLAUDE.md`**: the layout in one table, the global rules, how to run tests (`CORE=… bash test/run-all.sh`, `test/stack-app.sh`), the private-data rule.
- [ ] **Step 3: `VISION.example.md`**: the headings a vision needs (what, for whom, user-facing language, outside services and their hosts, "Done means" list of checkable items, open questions), each with one line of guidance.
- [ ] **Step 4: `test/docs.sh`**: every variable in `.env.example` is named in the README and in `bin/lib.sh`'s known names; every repository path the README writes in backticks (`stacks/node-web/app/`, `setup/seed.sh`, …) exists; the README names no `po-mcp`, `factory-core` or `CORE_REPO`.
- [ ] **Step 5: Run** `CORE=~/Projects/Personal/factory bash test/run-all.sh` and `CORE=~/Projects/Personal/factory bash test/stack-app.sh` — expected: all pass, `/health` 200.
- [ ] **Step 6: Commit** `README, CLAUDE.md and vision example; GitHub CI; a local check of the stack's app`.

### Task 9: Release

Controller-only; confirm with the owner in one line right before step 2.

- [ ] **Step 1: Final local run:** core tests, `packs.sh node-web`, `pins.sh`, shellcheck; loop `run-all.sh`, `stack-app.sh`, `private.sh`.
- [ ] **Step 2: Core:** `./release.sh v0.5.0`; `git push origin main v0.5.0`; check the core's GitHub CI on that push is green.
- [ ] **Step 3: Loop:** `CORE_REF=v0.5.0` in `.env.example` (already); squash to one commit: `git reset --soft $(git rev-list --max-parents=0 HEAD) && git commit --amend -m "factory-loop: a product-owner agent over the factory"` with the noreply author; run `private.sh` once more on the final tree and `git log -p | grep` for the patterns in `.private-patterns` (expect nothing).
- [ ] **Step 4:** `gh repo create eugenlinde/factory-loop --public --description "…" --source . --push`; check the first `test.yml` run is green.
