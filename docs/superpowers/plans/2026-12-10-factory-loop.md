# factory-loop: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new repository, `factory-loop`, that runs a product-owner agent (PO) in Docker as one long Claude Code session which builds a product from `VISION.md` with the factory as its tool, until it judges the product done.

**Architecture:** One `compose.yml`: `po` (headless Claude Code in a resume wrapper, with QA and DevOps subagents), `runner` (Forgejo runner for the factory's jobs), `deployer` and `logwatch` (fixed scripts), `egress` and `gateway` (network), and the `app` started by the deployer from `compose.app.yml`. The PO acts only through `po-*` tools (Bash scripts) that call the factory core's `forge.sh` and log every call to `events.jsonl`; hard limits live in those tools. A template seeds the app repository.

**Tech Stack:** Bash, jq, curl, git, Docker Compose; Claude Code CLI (`claude -p`), Playwright MCP; the factory core at `CORE_REF=v0.5.0` (plan `2026-12-10-core-for-the-loop.md` must be released first). The app template: TypeScript, Vite, React, Ant Design, Node 24, Vitest, ESLint.

**Spec:** `docs/superpowers/specs/2026-12-10-agentic-loop-design.md` in the factory repository. Read it first; the product is `docs/superpowers/specs/2026-12-10-kysi-statistikaametilt-ticket.md`.

## Global Constraints

- Every script: `set -euo pipefail` (or `-uo` when it handles failures itself), every argument validated with a regex before use, no secret printed or written to a file in the journal or the logs.
- No comments in code.
- Only the core's `forge.sh` talks to Forgejo. The tools source `$CORE/factory/forge.sh` with `GITHUB_SERVER_URL=$FORGE_URL` and `FACTORY_TOKEN=$PO_TOKEN` set in their own process only.
- Every rule has a test in `test/*.sh`, with stubs in `test/stubs/` (`curl`, `claude`, `docker`, `git` where needed). Run all of them and `shellcheck` on every script before each commit.
- The tool names start with `po-` (plain `read`, `wait` are shell builtins).
- Models: the PO and its subagents `claude-sonnet-5-5`; the factory via `model=claude-sonnet-5-5` in the app's `.factory/config`.
- Limits, exactly: 3 builds per feature (counted since that feature's last closed `needs-owner` issue); 5 failed builds in a row across features stop every build until the owner closes an `[ALL]` `needs-owner` issue; 40 builds in total; 7 days of wall clock; `logwatch` one issue per fingerprint and at most 5 an hour; blocking tools return `pending` after 540 seconds.
- Agent-run errors are not failed builds. A factory comment shows one when it contains (case-insensitive) `the spec agent's run failed`, `run ended with an error` or `the reviewer could not be run`.
- Ids: issues and pull requests `^[1-9][0-9]{0,6}$`; features `^F[0-9]{2,3}$`, or `ALL` for `po-ask-owner`; commits `^[0-9a-f]{40}$`; repositories `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`; logins `^[A-Za-z0-9_.-]{1,40}$`.
- Test knobs, read by every polling script: `LOOP_POLL_SECONDS` (default 30, `po-deployed` 10, deployer 60), `LOOP_WAIT_LIMIT` (default 540), `LOOP_SLEEP` (default `sleep`); tests set them so nothing waits.
- Environment (from `.env`, validated by `loop_env_check`): `FORGE_URL`, `OWNER`, `APP_REPO`, `JOURNAL_REPO`, `PO_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `RUNNER_TOKEN`, `CORE_REPO`, `CORE_REF`, `OPENROUTER_API_KEY`, `LLM_MODEL`, `JOB_IMAGE`. Paths: `CORE=/core`, `JOURNAL=/po/journal`, `STATE=/state`, `LOGS=/logs`, `STATUS=/status`, all overridable for tests.

## Review Focus

- The PO calls a tool with a feature id from an issue body it did not write (a `logwatch` issue): `po-approve` must take the feature from its argument, never from the issue text. Test in Task 3.
- The forge is down mid-loop: every tool exits non-zero with one line on stderr, writes an event with `result: "error"`, and `po-wait` keeps its snapshot unchanged, so nothing is lost or counted twice. Tests in Tasks 2, 3, 5.
- The PO re-approves after an agent error while `approved` is still on the issue: `po-approve` removes and adds the label so the `labeled` event fires. Test in Task 3.
- A comment on a `needs-owner` issue from someone other than `OWNER` (the `po` user itself, a bot): `po-wait` ignores it. Test in Task 5.
- The deployer sees `main` move while a build is running: it finishes the current deploy, then deploys the new head; `po-deployed SHA` for the older commit reports it as superseded, not pending forever. Tests in Tasks 4 and 7.

---

### Task 1: Repository, test harness, shared library

**Files:**
- Create: `README.md` (one paragraph now; Task 12 fills it), `.gitignore` (`.core/`, `.env`)
- Create: `bin/lib.sh`
- Create: `test/run-all.sh`, `test/harness.sh`, `test/lib.sh`, `test/stubs/curl`
- Create: `test/fetch-core.sh` (clones `CORE_REPO` at `CORE_REF` into `.core/` unless `CORE` is set)

**Interfaces:**
- Produces in `bin/lib.sh` (sourced by every tool):
  - `loop_env_check` → exit 2 naming the first missing or malformed variable.
  - `loop_forge` → sources `$CORE/factory/forge.sh` with the forge variables exported in the current process.
  - `loop_event TOOL RESULT JSON_EXTRA` → appends one line `{"at": ISO-8601 UTC, "tool", "result", "seconds"} + JSON_EXTRA` to `$JOURNAL/events.jsonl`; `seconds` is `$SECONDS` of the calling tool.
  - `loop_valid KIND VALUE` → exit 2 unless VALUE matches the Global Constraints regex for KIND (`issue`, `feature`, `owner-feature`, `sha`, `repo`, `login`).
  - `loop_feature_of_issue N` → the feature recorded for issue N by the last `po-issue-open` or `po-approve` event, or empty.
- Produces in `test/harness.sh`: `begin NAME`, `run CMD…` (sets `STATUS`, `OUTPUT`), `expect_status`, `expect_output`, `expect_log_exactly`, `expect_event JQ_FILTER`, `answer "METHOD PATH" JSON`, `end`, modelled on the factory's `factory/test/forge.sh` (copy its `curl` stub).

- [ ] **Step 1: Write failing tests** in `test/lib.sh`: `loop_env_check` with one variable missing names it; `FORGE_URL=javascript:x` is refused; `loop_valid feature F7` fails, `F07` passes, `ALL` passes only as `owner-feature`; `loop_event po-x ok '{"issue":3}'` writes one JSON line with those keys; `loop_feature_of_issue 3` returns the feature of the last event naming issue 3.
- [ ] **Step 2: Run** `bash test/run-all.sh`; expected: the new tests FAIL.
- [ ] **Step 3: Implement** `bin/lib.sh`, `test/harness.sh`, `test/run-all.sh` (runs every `test/*.sh` except `harness.sh`, then `shellcheck bin/* test/*.sh`, exits non-zero on any failure).
- [ ] **Step 4: Run** `bash test/run-all.sh`; expected: all pass, no shellcheck output.
- [ ] **Step 5: Commit** `git commit -m "Shared library and test harness"`.

### Task 2: Simple tools

**Files:**
- Create: `bin/po-issue-open`, `bin/po-issue-comment`, `bin/po-read`, `bin/po-journal-save`, `bin/po-done`
- Test: `test/tools.sh`

**Interfaces:**
- Consumes: Task 1; core `forge_issue_create`, `forge_issue_comment_file`, `forge_issue_view`, `forge_pr_view`, `forge_commit_statuses`.
- Produces:
  - `po-issue-open FEATURE TITLE` (body on stdin) → creates the issue in `APP_REPO` with the body prefixed by the line `Feature: FEATURE` and a blank line; prints the number; event `{issue, feature}`.
  - `po-issue-comment ISSUE` (body on stdin) → comments; event `{issue}`.
  - `po-read issue N` | `po-read pr N` | `po-read ci SHA` → prints JSON: issue view with comments; pull request view plus its comments; commit statuses. Event per call.
  - `po-journal-save MESSAGE` → `git -C $JOURNAL add -A`, commit as `po <po@forgejo.invalid>` (no-op if nothing changed), push with the token passed as `http.extraHeader`, never in a URL or argument that `ps` would show beyond the git process; event.
  - `po-done REASON` → writes `$STATE/done` with the reason and time; event. Refuses if `REASON` is empty.

- [ ] **Step 1: Write failing tests**: issue-open sends `Feature: F01\n\n<body>` and prints the number; a bad feature id is refused with no forge call; a forge failure exits non-zero and writes an event with `result: "error"`; `po-read pr 5` makes the PR and comments calls; `po-journal-save` with a `git` stub never puts `PO_TOKEN` in its argument log except as the extraHeader config; `po-done ""` fails.
- [ ] **Step 2: Run** `bash test/run-all.sh`; expected FAIL.
- [ ] **Step 3: Implement** the five tools.
- [ ] **Step 4: Run** `bash test/run-all.sh`; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "PO tools: open, comment, read, save the journal, done"`.

### Task 3: Counting, `po-approve`, `po-ask-owner`

**Files:**
- Create: `bin/count.sh` (sourced), `bin/po-approve`, `bin/po-ask-owner`
- Test: `test/limits.sh`

**Interfaces:**
- Consumes: Task 1; core `forge_issue_label`, `forge_issue_view`, `forge_issue_create`, `forge_issues_labelled` (on `JOURNAL_REPO`, label `needs-owner`, state all).
- Produces in `bin/count.sh` (all read `events.jsonl` plus closed `needs-owner` issues, titled `[FEATURE] …`, with their `closed_at`):
  - `count_builds FEATURE` → `po-approve` events for FEATURE after the feature's last closed `needs-owner` issue, minus builds whose outcome is `agent-error`.
  - `count_fail_streak` → trailing `outcome` events with `result: "failed"` after the last closed `[ALL]` issue; `merged` resets it; `agent-error` is skipped.
  - `count_total` → all `po-approve` events minus those with outcome `agent-error`.
  - `loop_outcome ISSUE RESULT WHY` (`merged` | `failed` | `agent-error`) → event `{tool: "outcome", issue, feature, result, why}`; used by Tasks 4 and 5.
- Produces:
  - `po-approve ISSUE FEATURE` → refuses with exit 3 and one line naming the rule when `count_builds FEATURE ≥ 3`, `count_fail_streak ≥ 5` or `count_total ≥ 40`; otherwise removes `approved` if present, adds it, event `{issue, feature}`. The feature comes from the argument only.
  - `po-ask-owner FEATURE|ALL TITLE` (body on stdin) → creates `[FEATURE] TITLE` in `JOURNAL_REPO`, labels it `needs-owner`, prints the number; event `{feature, owner_issue}`.

- [ ] **Step 1: Write failing tests** with hand-written `events.jsonl` fixtures and stubbed `needs-owner` lists: the 4th approve of F02 is refused; after a closed `[F02]` issue newer than those builds it is allowed again; an `agent-error` outcome does not count; 5 failures across F01–F03 refuse an approve of F04; a closed `[ALL]` issue lifts it; 40 builds refuse; a re-approve sends `DELETE …/labels/<id>` before `POST …/labels`; an issue whose body says `Feature: F09` approved as F03 is recorded as F03.
- [ ] **Step 2: Run** `bash test/run-all.sh`; expected FAIL.
- [ ] **Step 3: Implement** `count.sh`, `po-approve`, `po-ask-owner`.
- [ ] **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "PO tools: approve within the limits, ask the owner"`.

### Task 4: `po-merge`, `po-close`, `po-deployed`

**Files:**
- Create: `bin/po-merge`, `bin/po-close`, `bin/po-deployed`
- Test: `test/merge.sh`

**Interfaces:**
- Consumes: Tasks 1, 3; core `forge_pr_view`, `forge_pr_get`, `forge_pr_merge`, `forge_pr_close`, `forge_issue_view`.
- Produces:
  - `po-merge PR` → refuses unless the pull request is `OPEN`, labelled `review-passed`, and its latest review comment (`**Review of \`<7 hex>\`:** No critical or major findings.`, written by the core's `factory/review/comment.sh`) names the first 7 characters of its current `headRefOid`; a head that moved after the review is refused, so only reviewed code is merged; merges at that `headRefOid`; reads `merge_commit_sha` from `forge_pr_get`; event `{pr, issue (first closingIssuesReferences), feature, sha}`; prints the merge commit.
  - `po-close PR` (reason on stdin) → closes with the reason as comment; outcome `agent-error` if any of the PR's or its issue's comments holds an agent-error marker, else `failed`.
  - `po-deployed SHA` → polls `$STATUS/deployed.json` (`{sha, ok, at, error}`) every 10 s: prints `deployed SHA` when `sha` equals SHA and `ok`; prints `build-error` with `error` and records outcome `failed` for the merge event's issue when `sha` equals SHA and not `ok`; prints `superseded by <sha>` when the deployed commit is a later merge event's; prints `pending` after 540 s. A deploy that is `ok` records outcome `merged`.

- [ ] **Step 1: Write failing tests**: merge refused without `review-passed`; merge refused when the last review comment names another head than the current one; merge sends the head sha seen; `po-close` with an agent-error comment records `agent-error`; `po-deployed` with a status file for the sha prints `deployed`, with `ok: false` prints `build-error` and records `failed`, with a later merge's sha prints `superseded`, with no change prints `pending` (use `LOOP_POLL_SECONDS=0` and `LOOP_WAIT_LIMIT=0` to make it instant in tests).
- [ ] **Step 2: Run**; expected FAIL. **Step 3: Implement.** **Step 4: Run**; expected PASS.
- [ ] **Step 5: Commit** `git commit -m "PO tools: merge, close, wait for the deploy"`.

### Task 5: `po-wait`

**Files:**
- Create: `bin/po-wait`
- Test: `test/wait.sh`

**Interfaces:**
- Consumes: Tasks 1, 3; core `forge_issue_view`, `forge_pr_view`, `forge_prs_open`, `forge_issues_labelled`.
- Produces: `po-wait` (no arguments). Watches: open issues in `APP_REPO` authored by the `po` login or `factory`; the pull requests of those issues seen so far plus open factory pull requests; `needs-owner` issues in `JOURNAL_REPO`. Keeps a snapshot in `$STATE/wait-snapshot.json` (labels, state, comment count per item). The first call with no snapshot only records it. Then polls every 30 s; on any difference prints one line per change, updates the snapshot, writes an event, and exits 0; after 540 s prints `pending`. Change lines, exactly:
  - `issue N spec-ready` / `issue N question` / `issue N needs-human` / `issue N agent-error`
  - `issue N new-error` (a new issue whose body starts with `Source: logwatch`)
  - `pr P (issue N) review-passed` / `pr P (issue N) needs-human` / `pr P (issue N) agent-error` / `pr P (issue N) scrapped` (closed, not merged, no `po-close` event for it; records outcome `failed`)
  - `owner N comment: <first 300 characters, one line>` (only comments whose author is `OWNER`) / `owner N closed`
  A forge error mid-poll leaves the snapshot unchanged and keeps polling until the time limit.

- [ ] **Step 1: Write failing tests** for each change line, the first-call-only-records rule, a non-owner comment ignored, a scrap recording `failed`, an agent-error marker on an issue labelled `needs-human` printed as `agent-error`, and a forge error leaving the snapshot unchanged.
- [ ] **Step 2: Run**; FAIL. **Step 3: Implement.** **Step 4: Run**; PASS.
- [ ] **Step 5: Commit** `git commit -m "PO tool: wait for the next change"`.

### Task 6: The resume wrapper

**Files:**
- Create: `po/run.sh`, `po/log.sh`, `test/stubs/claude`
- Test: `test/run.sh`

**Interfaces:**
- Consumes: Tasks 1, 3 (`count_total`), `po/START.md` (Task 10).
- Produces:
  - `po/run.sh` — the `po` container's command. Session id in `$STATE/session-id` (a UUID, made once); start time in `$STATE/started-at`. Loop: stop with 0 if `$STATE/done` exists; stop with 1 after 7 days, or when `count_total ≥ 40` and no build is open. First call `claude -p "$(cat /po/START.md)" --session-id ID`, later `claude -p "<nudge>" --resume ID`, both with `--model claude-sonnet-5-5 --output-format stream-json --verbose`, run in `/po`, stream appended to `$LOGS/po-stream.jsonl`. After each exit:
    - usage limit (the stream has a `rate_limit_event` with `rate_limit_info.status == "rejected"`, or a result with `api_error_status == 429`): sleep until `rate_limit_info.resetsAt` (epoch seconds) plus 60, or 900 s if absent, at most 5 h; nudge "The usage limit has reset. Continue."
    - non-zero exit otherwise: sleep 60; nudge "You were interrupted. Re-read ROADMAP.md and the open decisions file, then continue."; stop with 1 after 5 such exits in a row.
    - zero exit without `done`: sleep 60; nudge "You ended your turn without calling po-done. The loop is not finished: re-read ROADMAP.md and continue."
  - `po/log.sh` — `tail -F` of the stream, printed readable: assistant text; `→ tool(args, 200 chars)`; `← first 3 lines of the result`; `[limit until HH:MM]`.

- [ ] **Step 1: Write failing tests** with the `claude` stub (scripted outputs and exit codes, logs its arguments): first call uses `--session-id`, later ones `--resume` with the same id; `done` stops; a limit event with `resetsAt` sleeps the right time (stub `sleep` via `LOOP_SLEEP=echo`); 5 crashes stop with 1; the 7-day rule stops.
- [ ] **Step 2: Run**; FAIL. **Step 3: Implement.** Verify the `rate_limit_event` field names against one real `claude -p --output-format stream-json --verbose` run before finishing; adjust the stub if they differ. **Step 4: Run**; PASS.
- [ ] **Step 5: Commit** `git commit -m "Resume wrapper and readable log for the PO session"`.

### Task 7: Deployer

**Files:**
- Create: `deployer/deploy.sh`, `compose.app.yml`, `test/stubs/docker`, `test/stubs/git`
- Test: `test/deploy.sh`

**Interfaces:**
- Produces:
  - `deployer/deploy.sh` — loop every 60 s: `git ls-remote` of `APP_REPO` `refs/heads/main` (token as `http.extraHeader`); when the sha differs from `$STATUS/deployed.json`: fetch into `/src` at that sha; `docker compose -p loop-app -f /loop/compose.app.yml up -d --build` with `APP_SRC=/src/app`; wait up to 120 s for `curl -fsS http://app:8080/health`; write `$STATUS/deployed.json` `{sha, ok, at, error}` atomically (temp file and `mv`), `error` holding the last 30 lines of the build or health failure; restart `docker logs -f loop-app-app-1 >> $LOGS/app.log`; append to `$LOGS/deploy.log`.
  - `compose.app.yml` — service `app`: build `${APP_SRC}`; `env_file: /loop/app.env` (`OPENROUTER_API_KEY`, `LLM_MODEL`); `HTTPS_PROXY=http://egress:8888`, `HTTP_PROXY` the same, `NO_PROXY=localhost`, `NODE_USE_ENV_PROXY=1`; volume `app-data:/data`; network `loop-internal` (external).

- [ ] **Step 1: Write failing tests** with `git` and `docker` stubs: a new sha deploys and writes `ok: true`; a failing `docker compose` writes `ok: false` with the error tail; a health timeout writes `ok: false`; an unchanged sha does nothing; the token never appears in the stub logs' URLs.
- [ ] **Step 2: Run**; FAIL. **Step 3: Implement.** **Step 4: Run**; PASS.
- [ ] **Step 5: Commit** `git commit -m "Deployer: build and run main's app, report the deployed commit"`.

### Task 8: Logwatch

**Files:**
- Create: `logwatch/logwatch.sh`
- Test: `test/logwatch.sh`

**Interfaces:**
- Consumes: Task 1; core `forge_issue_create`.
- Produces: `logwatch/logwatch.sh` — reads `tail -F $LOGS/app.log`. An error line is a JSON line whose `level` is `"error"`, `"fatal"`, `50` or `60` (message: `.msg`, else `.err.message`), or a plain line matching `^[A-Za-z]*Error\b` (message: the line). Fingerprint: SHA-1 of the message with digit runs replaced by `N`, cut to 200 characters. A new fingerprint (not in `$STATE/logwatch-seen`) opens an issue in `APP_REPO`: title `Error: <message, 80 characters>`, body `Source: logwatch`, `Fingerprint: <hash>`, blank line, the line in a fenced block (2000 characters). At most 5 issues per clock hour (`$STATE/logwatch-hour`); over that, the fingerprint is not recorded, so it reports later.

- [ ] **Step 1: Write failing tests** feeding a log file: a pino error opens one issue; the same message with another number opens none; a sixth new error in the hour opens none and is reported next hour; an info line opens none; a forge failure does not record the fingerprint.
- [ ] **Step 2: Run**; FAIL. **Step 3: Implement.** **Step 4: Run**; PASS.
- [ ] **Step 5: Commit** `git commit -m "Logwatch: an issue per new error in the app's log"`.

### Task 9: Report

**Files:**
- Create: `report/report.sh`
- Test: `test/report.sh`

**Interfaces:**
- Consumes: `events.jsonl`, `$LOGS/po-stream.jsonl`, factory comments read with `forge_issue_view … comments` for every issue and pull request named in the events.
- Produces: `report/report.sh` → writes `$JOURNAL/REPORT.md`:
  - per feature: builds, merged, failed, agent errors, wall time (first to last event), PO tokens (input + output + cache), factory turns, seconds and estimated cost (summed from comments with the regex the core's `factory/stats.sh` uses, `estimated \$([0-9.]+)`, and `([0-9]+) turns`, `([0-9]+) s`);
  - per tool: calls and total seconds;
  - the 10 longest events;
  - `needs-owner` issues and how long each stayed open;
  - totals, and the PO's tokens per day.
  PO tokens go to the feature of the latest earlier event that names one; before any, to `(planning)`.

- [ ] **Step 1: Write a failing test** with fixture events, a fixture stream (two assistant messages with `usage`) and stubbed comments; compare `REPORT.md` with an expected file `test/fixtures/REPORT.md`.
- [ ] **Step 2: Run**; FAIL. **Step 3: Implement.** **Step 4: Run**; PASS.
- [ ] **Step 5: Commit** `git commit -m "Report: time and spend per feature and per tool"`.

### Task 10: The PO's instructions, subagents and skills

**Files:**
- Create: `po/CLAUDE.md`, `po/START.md`, `po/.claude/settings.json`, `po/.mcp.json`
- Create: `po/.claude/agents/qa.md`, `po/.claude/agents/devops.md`
- Create: `po/.claude/skills/qa/SKILL.md`, `po/.claude/skills/devops/SKILL.md`
- Test: `test/po-config.sh`

**Interfaces:**
- Consumes: the tool names and outputs of Tasks 2–5; `$STATUS`, `$LOGS` paths; `http://app:8080`.
- Produces:
  - `po/CLAUDE.md`, sections in this order: **Your job** (build the product in `journal/VISION.md` to done; you decide everything; the owner only answers `needs-owner` issues). **Your files** (`journal/ROADMAP.md` in the exact format below; `journal/decisions/NNN-FNN-<slug>.md` one per feature, appended as you decide: decision, why, what was tried, outcome; `journal/qa/`). **The loop** (pick the next feature → `po-issue-open` → `po-wait` → answer questions with `po-issue-comment`, read specs with `po-read` → `po-approve` → `po-wait` → on `review-passed` read the pull request and `po-merge` or `po-close` → `po-deployed` → ask the `qa` subagent → update ROADMAP and the decision → `po-journal-save`; at most 2 builds open at once). **Errors and limits** (agent errors: wait, then close and re-approve, or open the issue again for a failed spec; refusals from `po-approve` and what to do for each; `new-error` issues: adopt into a feature or decide they need nothing, and record it; ask the `devops` subagent when a deploy fails or the app is down). **When you are stuck** (block the feature, write why, `po-ask-owner`, go on with other features; when all are blocked, `po-wait` for the owner). **The eval gate** (record every threshold or gold-set change in `decisions/`; to propose another `LLM_MODEL`, `po-ask-owner`). **After a resume or compaction** (re-read `ROADMAP.md` and the open decision file before anything else). **Done** (every journey passes in a QA run of the deployed commit and no `new-error` issue is open → write the final decision, `po-journal-save`, `po-done`).
  - ROADMAP format, fixed in `po/CLAUDE.md`:
    ```
    # Roadmap
    ## Journeys
    - J01 [untested|pass|fail] <what a user does and sees> (F01)
    ## Features
    | Id | Title | Status | Issues |
    ```
    Status is one of `todo`, `building`, `done`, `blocked`, `dropped`.
  - `po/START.md`: the first prompt: read `CLAUDE.md` and `journal/VISION.md`, write the first `ROADMAP.md` (journeys from the vision's "Valmis tähendab" minus the public address), record the plan in `decisions/000-plan.md`, save, start the loop.
  - `po/.claude/settings.json`: `permissions.allow` exactly `Bash(po-issue-open:*)`, `Bash(po-issue-comment:*)`, `Bash(po-approve:*)`, `Bash(po-wait)`, `Bash(po-read:*)`, `Bash(po-merge:*)`, `Bash(po-close:*)`, `Bash(po-deployed:*)`, `Bash(po-ask-owner:*)`, `Bash(po-done:*)`, `Bash(po-journal-save:*)`, `Read`, `Glob`, `Grep`, `Edit(journal/**)`, `Write(journal/**)`, `Task`, `mcp__playwright__*`, `Bash(npx -y @modelcontextprotocol/inspector --cli:*)`; `permissions.deny` `WebFetch`, `WebSearch`; `enableAllProjectMcpServers: true`.
  - `po/.mcp.json`: `playwright` → `npx @playwright/mcp@<version pinned in the image> --headless --isolated`.
  - `qa.md`: model `sonnet`, tools `Read, Write, Glob, mcp__playwright__*, Bash`, skills `qa`; tests the deployed app at `http://app:8080` as a user, never edits code. Its skill: run each journey in ROADMAP (or those the PO names), record pass or fail with evidence (what was typed, what was seen, a screenshot path), note anything else broken; for journeys about the MCP server use the inspector CLI against the app's MCP endpoint; write `journal/qa/<sha>-<n>.json` `{sha, at, journeys: [{id, result, evidence}], findings: [{severity, what, where}]}` and return its path and a summary.
  - `devops.md`: model `sonnet`, tools `Read, Grep, Glob`, skills `devops`; read-only. Its skill: `$LOGS/deploy.log`, `$LOGS/app.log`, `$STATUS/deployed.json`; decide whether the cause is in the app's code (then write the issue text for the PO) or outside it (then say what a human must change).

- [ ] **Step 1: Write a failing test** in `test/po-config.sh`: `settings.json` parses; its `Bash(…)` entries are exactly the `po-*` tools in `bin/` plus the inspector; no `Bash(*)`, `Bash(curl…)`, `Bash(git…)`; both agents' front matter parses and names `sonnet`; `devops` has no `Write`, `Edit` or `Bash`; every tool named in `CLAUDE.md` exists in `bin/` and every tool in `bin/` is named in `CLAUDE.md`.
- [ ] **Step 2: Run**; FAIL. **Step 3: Write the files.** **Step 4: Run**; PASS.
- [ ] **Step 5: Commit** `git commit -m "PO instructions, QA and DevOps subagents and skills"`.

### Task 11: App template and seeding

**Files:**
- Create: `template/` (copied as is to the app repository's root):
  - `CLAUDE.md` (code rules: TypeScript strict; errors logged as one JSON line with `"level":"error"` via `pino`; `GET /health` answers 200; outbound HTTP only through the proxy variables; config from `LLM_MODEL`, `OPENROUTER_API_KEY`; data under `/data`)
  - `.factory/config` (`writable_paths=app/`, `stacks=node-web@app`, `model=claude-sonnet-5-5`), `.factory/setup.sh` (`cd app && npm ci`), `.factory/prompts/{spec,implement,fix,review,rubric}.md` (the app's layout; the rubric: any change to `app/eval/gold*` or the gate thresholds is a critical finding unless the issue asks for it)
  - `.forgejo/workflows/ci.yml` (name `CI`; jobs `checks` and `eval` on `loop-agent`; `checks`: `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` in `app/`; `eval`: `npm ci`, `npm run eval:gate` with `OPENROUTER_API_KEY` from secrets and `LLM_MODEL` from variables)
  - `app/`: Vite + React + Ant Design + TypeScript skeleton: `package.json` (scripts `dev`, `build`, `start`, `typecheck`, `lint`, `test`, `eval:gate` printing `no eval yet` and exiting 0), `package-lock.json`, `index.html`, `src/main.tsx`, `src/App.tsx` (antd `Layout` with the title "Küsi Statistikaametilt" and an `Input.Search`), `server/index.ts` (Node `http`: `GET /health` → `{"ok":true}`, serves `dist/`, port 8080), `test/health.test.ts`, `eslint.config.js`, `tsconfig.json`, `vite.config.ts`, `Dockerfile` (Node 24: install, build, `node server/index.ts`)
- Create: `setup/seed.sh`
- Test: `test/seed.sh`

**Interfaces:**
- Consumes: core at `CORE_REF` (`example/.forgejo/workflows/*.yml`, `factory/labels.sh`); the ticket file path as an argument.
- Produces: `setup/seed.sh TICKET_FILE` → clones the empty `APP_REPO`; copies `template/`; copies the core's five factory workflows with `runs-on: agent` → `runs-on: loop-agent`, `runs-on: host` → `runs-on: loop-host`, `CORE_REPO:` and `CORE_REF:` set from the environment; copies TICKET_FILE to `VISION.md`; commits as `po` and pushes `main`; runs the core's `labels.sh --repo APP_REPO` with `FACTORY_TOKEN=$PO_TOKEN`. Clones the empty `JOURNAL_REPO`; adds `VISION.md`, a `ROADMAP.md` with empty sections, `decisions/.gitkeep`, `qa/.gitkeep`; pushes; creates the label `needs-owner` there. Refuses to run if either repository already has a `main`.

- [ ] **Step 1: Write failing tests** (`git` and `curl` stubs, a fake core directory): the five workflows come out with only `loop-agent`/`loop-host` in `runs-on`; `CORE_REF` is set; `VISION.md` equals the ticket; a non-empty repository is refused.
- [ ] **Step 2: Run**; FAIL.
- [ ] **Step 3: Build the template** and `seed.sh`. In `template/app/` run `npm install` to produce the lock file, then `npm run typecheck && npm run lint && npm test && npm run build`; all must pass, and `docker build template/app` must succeed and answer `/health`.
- [ ] **Step 4: Run** `bash test/run-all.sh`; PASS.
- [ ] **Step 5: Commit** `git commit -m "App template and seeding"`.

### Task 12: Compose, images, network, setup guide

**Files:**
- Create: `compose.yml`, `.env.example`, `app.env.example`
- Create: `images/po/Dockerfile`, `images/po/entrypoint.sh` (clone `JOURNAL_REPO` into `/po/journal` if missing, then `po/run.sh`), `images/deployer/Dockerfile` (Docker CLI with the compose plugin, git, curl, jq; also runs `logwatch`), `images/job/Dockerfile` (the factory's job image: Node 24, jq, git, curl, the Claude Code CLI; tagged `loop-job`), `runner/config.yml`, `runner/start.sh` (registers once with `RUNNER_TOKEN`, labels `loop-agent:docker://loop-job`, `loop-host:docker://loop-job`, capacity 3, `force_pull: false`), `egress/tinyproxy.conf` (`FilterDefaultDeny Yes`, filter `^andmed\.stat\.ee$` and `^openrouter\.ai$`)
- Modify: `README.md` (what it is, the owner's setup checklist, start, watch, STOP, report)
- Test: `test/compose.sh`

**Interfaces:**
- Produces `compose.yml`:
  - networks: `default`; `loop-internal` (`internal: true`, fixed name `loop-internal`).
  - `po`: `images/po` (build arg `CORE_REF`, cloned into `/core`; `po/` at `/po`; `bin/*` on `PATH`; `claude`, `@playwright/mcp`, `@modelcontextprotocol/inspector` and Chromium pinned); env from `.env` (only `FORGE_URL`, `OWNER`, `APP_REPO`, `JOURNAL_REPO`, `PO_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`); volumes `journal:/po/journal`, `state:/state`, `logs:/logs:ro`, `status:/status:ro`; networks `default`, `loop-internal`; runs as a non-root user.
  - `runner`: `code.forgejo.org/forgejo/runner` (pinned tag), the Docker socket, `runner/`.
  - `deployer`: `images/deployer`, the Docker socket, `/loop` (this repository, read-only), `app.env`, volumes `logs`, `status`, `state`, `src`; networks `default`, `loop-internal`.
  - `logwatch`: `images/deployer` running `logwatch/logwatch.sh`; volumes `logs:ro`, `state`; env `FORGE_URL`, `APP_REPO`, `PO_TOKEN`.
  - `egress`: tinyproxy on `default` and `loop-internal`.
  - `gateway`: `alpine/socat`, `127.0.0.1:8080:8080` → `app:8080`; networks `default`, `loop-internal`.
- README's owner checklist, in order: Forgejo user `po` (owns `APP_REPO` and `JOURNAL_REPO`, both empty); `factory` bot with write access to `APP_REPO` and read access to the core mirror; a `po` token (repository and issue write) and a runner registration token for `po`; app repository secrets `FACTORY_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENROUTER_API_KEY`, variables `FACTORY_ENABLED=true`, `LLM_MODEL`; an OpenRouter key with a credit limit; choose `LLM_MODEL` (the cheapest OpenRouter model with tool calling, from its live model list) and, if OpenRouter has no usable embedding model, note that the PO must use a local one; `claude setup-token` for the PO; fill `.env` and `app.env`; `docker build -t loop-job images/job`; `bash setup/seed.sh <ticket>`; `docker compose up -d`. Watch: `docker compose exec po po/log.sh`, the app at `http://localhost:8080`, the journal repository. STOP: `docker compose stop`. Numbers: `docker compose exec po report/report.sh`.

- [ ] **Step 1: Write a failing test** in `test/compose.sh` (with `docker compose config` when Docker is present, else skipped with a message): only `runner` and `deployer` mount the Docker socket; `po` has neither `RUNNER_TOKEN` nor `OPENROUTER_API_KEY`; `gateway` binds only to `127.0.0.1`; `loop-internal` is internal; `po`'s `/logs` and `/status` are read-only.
- [ ] **Step 2: Run**; FAIL. **Step 3: Write the files.** **Step 4: Run**; PASS, and `docker compose build` succeeds.
- [ ] **Step 5: Commit** `git commit -m "Compose, images and the owner's setup guide"`.

### Task 13: Dry run with the owner

Not automated: it needs the owner's Forgejo users, tokens and keys.

- [ ] **Step 1:** The owner completes the README checklist; `docker compose up -d`; every service is `running` (`docker compose ps`).
- [ ] **Step 2:** In the `po` container, by hand: `po-issue-open F00 "Dry run"` with a one-line body → the factory's spec agent answers on the issue; `po-wait` prints `issue N spec-ready` or `question`; close the issue by hand in Forgejo.
- [ ] **Step 3:** The deployer has deployed the seeded `main`: `cat /status/deployed.json` shows `ok: true`; `http://localhost:8080` shows the skeleton; `curl` from the `app` container to `example.com` fails and to `andmed.stat.ee` succeeds.
- [ ] **Step 4:** Reset the state volume and the journal to the seeded state; start the experiment with `docker compose restart po`; watch the first ROADMAP appear in the journal repository.
