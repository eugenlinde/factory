# Stack packs: one factory core, many languages and platforms

Date: 2026-12-04 · Status: approved by the developer, 2026-12-04

## Why

The factory (`eugenlinde/factory`, v0.1.0) was cut out of activity-tracker,
where it only knew Spring (Gradle, Java) and a React/Vite frontend. Since
then activity-tracker's production backend is Go, and the next project,
`eugenlinde/audio-looper`, is an iOS app (Expo + React Native + TypeScript)
with a small Python analysis server. The developer wants one factory that
serves all their hobby projects: whatever one project teaches the factory
should reach the others by a version bump.

The developer's two rules:

1. **As much as possible lives in the factory.** Knowledge about a stack
   (how to install it, how to check it, how to write and review code in it)
   is written once and shared.
2. **A project may extend or override anything for itself**, and that
   change does not have to go back to the factory.

## Goals

- The factory core stays language-agnostic. Everything stack-specific
  lives in a *stack pack*.
- A project chooses its packs in `.factory/config` and points each at a
  directory (monorepos: Go in `backend-go/`, web in `frontend/`).
- Any file of a pack can be overridden per project; the project's copy
  wins.
- v1 packs: `go`, `node-web`. v2 packs: `expo-ios`, `python`.
- activity-tracker's factory writes Go after v1. audio-looper adopts the
  shared factory after v2, replacing its own `claude.yml`.
- iOS end-to-end tests run on a real macOS machine (the developer's Mac
  as a self-hosted runner), triggered like any other CI job.

## Non-goals

- Android. Devcontainers / running agents inside project images (iOS
  cannot run in a container). Paid cloud iOS runners or Maestro Cloud.
- Moving from GitHub to Forgejo (the forge adapter `factory/forge.sh`
  already isolates that; separate work).
- A plugin system with dependency resolution between packs. Packs are
  folders of files, combined by fixed rules.

## Anti-goals

- **A factory the developer cannot follow.** A pack must be readable in
  a few minutes: a handful of short files, each named for what it does.
- A project having to fork the factory to get its job done. If that
  happens, the override rules are wrong.
- Agent-written code running on the developer's Mac with more access
  than a CI job needs.

## Constraints

- Budget €20/month in total for the developer's projects. macOS GitHub
  runners for private repositories cost about 10× Linux minutes: not used.
- Agents run on `ubuntu-latest` (GitHub-hosted). The pinned core is
  checked out at a tag; the project's `.factory/` comes from `main`; never
  from the pull request (existing rule, kept).
- Existing safety rules stay: trusted authors only, `writable_paths`,
  `factory-check <name>` as the only command the agent may run.
- Bash + YAML, as the core is today. No new runtime.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Hooks only: the project lists tools and writes its own `setup.sh`, `check.sh`, prompts | Simplest, but every project rewrites the same Go/Expo knowledge; nothing is shared. Against rule 1. |
| **B** | **Stack packs in the core + per-project override** | Shared knowledge, local freedom. Costs: packs need upkeep and their own tests. |
| C | Agent runs inside a project container image | Uniform, but iOS cannot run in a container; heavier builds. |

**Chosen: B** (developer's decision, 2026-12-04).

## Design

### Layout in the factory repo

```
stacks/
  go/
    pack.conf        tool versions and check names, e.g. tools=go:1.26  checks=build test lint
    check.sh         factory-check implementation for this pack, run in the pack's directory
    implement.md     prompt add-on: how to write code in this stack
    review.md        rubric add-on: what a reviewer checks in this stack
    before.sh        optional hook run before the pack's checks (start a database, migrate)
    fixture/         a tiny project the factory's own CI runs the pack against
  node-web/  …same files…
  expo-ios/  …same files…
  python/    …same files…
.github/workflows/
  stack-go.yml       the pack's reusable CI workflow (GitHub allows reusable
  stack-node-web.yml workflows only directly under .github/workflows/)
  …
```

`release.sh` and `pins.sh` cover the `stack-*.yml` files too.

### Project side

`.factory/config`:

```
stacks=go@backend-go node-web@frontend
go_version=1.27            # optional; default: the pack reads go.mod / .nvmrc / .python-version
checks=go:test go:lint node-web:test e2e
default_branch=main        # optional, default main
ci_workflow=CI             # optional, default CI: the workflow whose result the gate reads
```

`default_branch` and `ci_workflow` replace today's hardcoded `main` and
`CI` in the core workflows (audio-looper uses `master` and `PR`). (Builder
check; my call.)

- `stacks` lists `pack@directory`. The directory is where that pack's
  checks run.
- Check names become `<pack>:<check>`. Project-only checks (like
  activity-tracker's browser `e2e`) keep plain names and stay in the
  project's `.factory/check.sh`.

### Override rule (the one rule to remember)

For every pack file, the factory looks first in the project at
`.factory/stacks/<pack>/<file>`, then in the core at `stacks/<pack>/<file>`.
**The project's file wins.** Prompts and rubrics are not replaced but
stacked, in this order: core role prompt → each pack's add-on → project's
`.factory/prompts/<role>.md`. A project that wants to drop a pack's
add-on entirely puts an empty file at the override path.

Upstreaming is optional: if a project's override turns out to be general,
the developer (or an agent, on request) moves it into the pack and tags a
new factory version.

### Toolchain setup

`agent.yml` replaces the fixed Java/Node steps with one conditional step
per known tool (`setup-go`, `setup-node`, `setup-java`, `setup-uv`), each
enabled when any chosen pack's `pack.conf` (or the project's override)
asks for it. Unknown tools are not installed by the core; a project's
`setup.sh` can still install anything.

### Checks

`factory-check <pack>:<check>` dispatches to the resolved `check.sh` of
that pack, run inside the pack's directory, with the same output shape as
today (short summary, tail of the log on failure). The agent's allowed
tools list is built from the resolved check names, as today.

Services: real projects need a database for their tests (activity-tracker's
Go tests skip silently without a migrated Postgres). A pack's `check.sh`
first runs `before.sh` if the resolved one exists. The pack ships none by
default; a project puts its own at `.factory/stacks/go/before.sh` (start
Postgres with `docker compose`, run the migrate image, export
`TEST_DATABASE_URL`). That way the project overrides a small hook, not the
pack's main check, and the pack's shared Go knowledge is really exercised.
(Builder check; my call.)

### CI

Each pack ships a reusable workflow. The project's `ci.yml` calls it with
the directory, for example
`uses: eugenlinde/factory/.github/workflows/stack-go.yml@v0.2.0` with
`directory: backend-go` and `postgres: true` (the workflow then starts a
Postgres service and runs the project's `before.sh`). The project may
instead write its own jobs (that is also an override). Required status
checks stay the project's choice.

### iOS end-to-end (v2)

- A self-hosted runner on the developer's Mac, label `macos-self`, used
  only by `expo-ios`'s e2e job: build for the simulator, run Maestro flows
  from the project (`e2e/*.yaml`).
- Agents do not run on the Mac. The implementation agent runs `tsc`,
  `lint`, `jest` on Linux; iOS e2e runs in CI, and a red e2e goes to the
  fix agent like any other red check.
- The runner runs under a separate macOS user without access to the
  developer's files and keychain.
- The iOS e2e is its own workflow (`iOS e2e`), not part of `CI`, so
  review and fix rounds run on the Linux checks without waiting for the
  Mac. The gate's verdict "passed" additionally requires a green `iOS
  e2e` on the same commit; while it is missing the pull request is
  labelled `waiting-for-mac`.
- When the Mac is off, the job waits. GitHub cancels it after ~24 h
  without a runner; the factory then labels the pull request
  `needs-human` and comments why, instead of leaving it silent. (Builder
  check; my call.)

### Testing the factory itself

The factory's CI runs every Linux pack's checks against its `fixture/`
(a passing case and one deliberately failing case per pack), plus the
existing Bash tests for the override and stacking rules. The `expo-ios`
e2e fixture runs only where `macos-self` exists; it is proven in
audio-looper.

## Rollout

0. **activity-tracker drops Spring, before any factory work** (developer's
   decision, 2026-12-04, "now"). One pull request in activity-tracker:
   the Liquibase changelog moves from `src/main/resources/db/changelog`
   to `db/changelog/` (migrate image updated, file names inside
   `databasechangelog` must stay valid); `src/`, Gradle files, the parity
   oracle and the Spring CI job are deleted; `dev.sh` and the `e2e`
   check run Go; `.factory/` prompts, paths, `java_version` and
   `CLAUDE.md` code rules are rewritten for Go. Spring stays in git
   history; the prod rollback tag `d8b91c7` keeps working.
1. **v0.2.0 — mechanism + `go` + `node-web`.** activity-tracker moves to
   `stacks=go@backend-go node-web@frontend`, `writable_paths` gains
   `backend-go/`. Proof: a real small issue goes the whole loop and the
   agent writes Go.
2. **v0.3.0 — `expo-ios` + `python`.** Mac runner set up with the
   developer. audio-looper adopts the factory, its `claude.yml` is
   retired. Proof: a real issue goes the whole loop with a green iOS e2e.

## audio-looper's own `claude.yml` (v2)

Proposal, not yet confirmed by the developer: audio-looper takes the
factory's flow as it is (spec → approval → build → review → fix). Its EAS
preview comment on pull requests moves into the `expo-ios` pack, because
every Expo project can use it. Auto-triage without approval, the rebuild
mode, the `issue-triage` skill, post-mortem tooling and its own metrics
are dropped; the factory's weekly numbers replace the metrics.

## Open for the developer

- The Mac runner: a separate macOS user on the developer's Mac is the
  proposal; it is their machine and their call (decided at v2).

## Left to the builder

File formats inside `pack.conf`, exact check names per pack, how fixtures
are laid out, the Maestro flow format, and the exact wording of the
prompt and rubric add-ons.
