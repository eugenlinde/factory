# Agentic factory loop: design

Date: 2026-12-10. Status: draft for approval.

## Intent

An experiment: how far can AI drive a product on its own, and how good a
product comes out of it. A product-owner agent (PO) takes one input, the
owner's product vision, and builds the product to the end with no human in
the loop. The factory (this repository) is one of its tools. The only human
controls are writing the vision, watching, answering when the PO is stuck
and asks (it goes on with other work meanwhile), and one STOP.

If it works, the loop is meant to be reused: packaged as its own repository
and later shown to others (for example published on GitHub as a demo).

## Goals

- One long PO session (hours to days) that plans, picks tools, reads their
  results and decides the next step until it judges the product done.
- The PO builds from an empty repository, from the owner's `VISION.md`.
- The owner can open the running app at any time to see where it stands.
- Every PO decision is written down as Markdown, so the PO can re-read it
  after its context is compacted, and the owner can read it.
- Numbers afterwards: time and tokens per feature and per step, and where
  the loop got stuck.
- Everything runs in Docker on the owner's machine; only version control
  (Forgejo: repositories, issues, pull requests) lives outside.
- Only Sonnet, every agent of the loop and the factory. (The product's own
  model, which the app calls at run time, is a different thing: below.)

## Non-goals

- Preview environments per pull request. One running app is enough.
- A GitHub backend for the factory now. Forgejo only.
- A dashboard. A Markdown report from the numbers is enough.
- Human approval steps. There are none in the experiment; the owner steps
  in only when the PO asks.

## Anti-goals (a failure even if it runs)

- An agent, or a job that runs agent-written code, with the Docker socket
  or any other root-equivalent access to the owner's machine. Fixed
  programs (the deployer) may hold it.
- A loop that spins without end: the same feature built again and again,
  or errors from its own changes feeding new builds forever.
- Decisions that exist only in the PO's context and are lost on compaction.
- Changes that make the factory core project-specific.

## Constraints

- The factory's rules stay: agent text is data, no job that runs `claude`
  holds `FACTORY_TOKEN`, only `forge.sh` talks to the forge, nothing
  project-specific in the core.
- The factory starts agents only for the repository owner (issue author,
  `approved` label sender) or the bot `factory`
  (`factory/spec/collect.sh`, `factory/implement/check-issue.sh`, the
  workflow `if:`s).
- Agents may not write `.forgejo/`, `.factory/` or instruction files, so
  the app repository's workflows and settings must be seeded by hand.
- One Claude subscription: the PO, its subagents and the factory's agents
  all share the same usage limit.
- Keep it bare bones: hard-coded limits, plain scripts, no new services
  beyond what is listed here.

## Approaches considered

- **A. One long PO session.** The PO is one Claude Code session; its tools
  block until the factory has a result. A pure agentic loop in one context;
  the session lasts hours or days and survives limits by resuming.
- **B. Episodic loop.** An outer Bash loop calls a fresh PO for each step;
  memory lives only in files. Robust, but not one agent's loop.
- **C. Event-driven.** The PO starts on Forgejo events (pull request closed,
  QA finished). Closest to the factory's style, but the loop is spread over
  workflows and hard to see as one.

**Chosen: A**, by the owner. The long session is the point of the
experiment. Its weaknesses are covered by two things from B: decisions are
written to files (`decisions/`), and a thin wrapper resumes the session
after a limit or crash.

## The design

### Containers (one `compose.yml`)

| Service | What it runs | Holds |
|---|---|---|
| `po` | the PO: headless Claude Code (`claude -p`, Sonnet) in a resume wrapper; the QA and DevOps subagents run inside this session | Claude token, `PO_TOKEN` (below), read access to the app logs, network to `app` |
| `deployer` | a fixed script, no agent: polls the app repository's `main`; on a new commit runs `docker compose up --build app`; writes the deployed commit to a shared status file | Docker socket, `PO_TOKEN` |
| `logwatch` | a fixed script, no agent: tails the app's log, opens an issue for a new error | `PO_TOKEN` (not the `factory` bot's, which can write the owner's other projects) |
| `app` | the product, built from the app repository; outbound network only to `andmed.stat.ee` and `openrouter.ai` | the OpenRouter key, from a `.env` file outside the repository that the deployer passes in |

`app` publishes one port on `localhost` so the owner can open it.

### Forgejo

- The owner's existing Forgejo, next to real projects. The factory's jobs
  and CI run on the server, on the runners `agent` and `host` the owner's
  other factory projects use (changed on 2026-12-15 on the owner's word;
  before, a local runner took them). The experiment's jobs queue with the
  other projects' jobs.
- The PO polls Forgejo every 30 seconds; no webhook, so the server needs no
  way in to the owner's machine.
- The PO only delegates: a short issue (what and why), answers, a yes or no
  to the spec the factory wrote, the merge. It opens the next issue before
  QA starts on the deployed one.
- One private repository in the owner's account holds the whole experiment
  (changed on 2026-12-15 on the owner's word; before, a user `po` owned an
  app repository and a journal repository): the app on `main`, the PO's
  working files (below) on the branch `journal`, and this core with the
  loop's changes on the branch `factory-core`. The app's workflows set
  `CORE_REPO` to the repository itself and `CORE_REF` to that branch's
  commit, so the shared core and the projects that use it do not change.
  Whether the changes ever go to the shared core is decided after the
  experiment.
- One token, `PO_TOKEN`: the owner's, limited to this one repository. The PO
  acts as the owner, so the factory takes its issues and its `approved`
  label. No change to the factory's trust model.
- Because the PO and the owner share a login, the PO's tools refuse to
  comment on, approve or close an issue labelled `needs-owner`, or to merge
  a pull request that would close one: what is written there is the
  owner's. The factory starts no spec for such an issue
  (`factory/spec/collect.sh`).
- The bot `factory` is set up as for any factory project.
- The app repository is seeded by hand from a template: the five factory
  workflows, a `CI` workflow, `.factory/` (config, prompts, `setup.sh`),
  `CLAUDE.md` with the code rules, a `Dockerfile` the deployer builds,
  `VISION.md`. Everything else the factory writes.

### The app's runtime (decided by the owner)

The app is one container. Its data lives inside it or on one fixed volume
(SQLite, files). The template puts the `Dockerfile` and the dependency
files under `writable_paths`, so the factory's agents may change how the
app is built; the deployer builds it with `docker build`, which gives the
build no access to the host. The `app` service in `compose.yml`, `CI`,
`.factory/` and secrets (the OpenRouter key) stay fixed. When the product needs something only
a human could add (another service, a secret, a change to `CI`), the PO
records the wall in `decisions/`, blocks that feature and asks the owner
(see Stuck): where the AI hit its limit is itself a result of the
experiment.

### The PO's tools

Small Bash scripts on the `po` container's `PATH`, which the PO may run
(Claude Code's allowed tools: these scripts, read/write in its journal, the
two subagents; no general network, no `git push` to the app repository).

| Tool | Does | Returns |
|---|---|---|
| `issue-open` | opens an issue in the app repository | issue number |
| `issue-comment` | comments on an issue (answering the spec agent) | ok |
| `approve` | adds `approved` | ok |
| `wait` | blocks until an issue or pull request changes state (spec written, question asked, pull request `review-passed`, `needs-human`, scrapped, closed), a new issue from `logwatch` appears, or the owner answers a `needs-owner` issue | the new state and a short summary |
| `ask-owner` | opens an issue labelled `needs-owner`: the feature, what is needed, what was tried | issue number |
| `read` | an issue, pull request, review or CI status | text |
| `merge` / `close` | merges or closes a factory pull request | ok |
| `deployed` | blocks until the deployer has deployed a given commit | commit, time, ok or build error |

Each tool appends one line to `events.jsonl` in the journal: tool, arguments,
start, seconds, result.

Claude Code ends a shell command after at most 10 minutes. A build takes
longer, so the blocking tools (`wait`, `deployed`) return `pending` after
about 9 minutes and the PO calls them again (or they are served as MCP
tools with a longer timeout: the builder's choice).

Factory outcomes the PO must handle without a human: `needs-human` and
scrap mean "failed, with this reason"; the PO decides to retry, split the
work, or drop it.

A factory run stopped by the shared usage limit is not a failure. `wait`
recognises it from the factory's comment (the run's failure detail names
the limit, `429` or `rejected`) and returns the state `limit`. The PO then
waits for the reset and starts the work again the way the factory already
allows, with no core change: a spec run by closing the issue and opening
it again as a new issue; a build by closing the pull request, removing
`approved` and adding it again (the build starts on the `labeled` event). Neither counts against the limits below.

### Subagents and their skills

- **QA** (`.claude/agents/qa.md`, Sonnet): tests the running app as a user
  would, with Playwright (browser in the `po` container, pointed at `app`).
  Its skill says how: run each user journey from `ROADMAP.md`, record pass
  or fail with evidence, look for anything broken on the way. Returns a
  JSON report; the PO reads it.
- **DevOps** (`.claude/agents/devops.md`, Sonnet): reads the app's logs and
  the deployer's status file, diagnoses failures outside the code (build
  failed, app does not start, port not open). Read-only: no Docker socket,
  no deploy. Its skill says where the logs are and how to read them.
  Returns a diagnosis the PO can turn into an issue.

### The PO's memory (the branch `journal`)

- `VISION.md`: a copy of the owner's input.
- `ROADMAP.md`: the PO's plan, its own work: features in order, each with
  status, and the list of user journeys that define "done".
- `decisions/NNN-<feature>.md`: one file per feature: what was decided,
  why, what was tried, outcome. Written as decisions are made.
- `events.jsonl`: the tools' lines.

The PO's instructions tell it to re-read `ROADMAP.md` and the open
`decisions/` file after a compaction or a resume.

### When it is done

The PO turns `VISION.md` into user journeys in `ROADMAP.md` and keeps that
list current. The PO declares the product done when every journey passes in
a QA run against the deployed app and no error issue is open. Then it
writes a final decision file and ends the session. The wrapper does not
restart a session that ended this way. A blocked feature keeps the product
from being done until the owner answers (or tells the PO to drop it, and
the PO removes its journeys and records why).

### Stuck

When the PO is stuck on a feature, it does not stop: it blocks that
feature and goes on with the others until the owner steps in.

- A feature becomes `blocked` in `ROADMAP.md` when its builds are used up
  (below), when it needs something only a human can add, or when the PO
  judges it stuck. The PO writes why in the feature's `decisions/` file and
  calls `ask-owner`.
- The PO then works on any feature that is not blocked.
- The owner answers by commenting on the `needs-owner` issue and closing it
  (or does the change and closes it). Only the owner's comments count:
  the tools ignore any other author. Closing it gives the feature a fresh
  set of builds; the PO reads the answer, records it, and unblocks or drops
  the feature.
- When every remaining feature is blocked, the PO waits on `wait` for the
  owner. The session stays alive; it does not end.

### Limits (hard-coded, in the tools)

Terms the tools count by:

- **Feature:** an entry in `ROADMAP.md` with an id (`F01`, `F02`…).
  `issue-open` takes `--feature ID` and writes it into the issue, so every
  issue belongs to one feature, splits and retries included. An error
  issue from `logwatch` has none until the PO adopts it into a feature
  (an existing one or a new `Fnn`); building it needs that.
- **Build:** one `approve`. The factory's own fix rounds and its automatic
  conflict rebuild are part of that build, not new ones. Spec runs are not
  builds.
- **Failed build:** a build whose pull request ends as `needs-human`,
  scrapped, closed by the PO, or merged and then not deployed (the
  deployer's build failed). A merged, deployed build that later fails QA
  is a success for these limits: QA findings become new work under the
  same feature, which the per-feature limit still caps.

- At most 3 builds per feature, counted since the feature's last closed
  `needs-owner` issue. The 4th `approve` fails with a message; the PO
  blocks the feature and asks the owner.
- 5 failed builds in a row across features (a sign that something shared
  is broken, such as `CI` or the deployer): `approve` refuses every build;
  the PO asks the owner with one `needs-owner` issue and waits. Closing it
  resets the count.
- At most 40 builds in total, at most 7 days of wall clock: the wrapper
  stops.
- `logwatch`: at most one issue per distinct error (first line, hashed) and
  at most 5 issues an hour.

### Resume wrapper

Runs `claude -p` with stream-json output to a log file, the owner reads it
with `tail -f` (a small filter makes it readable). On exit it looks at why:
usage limit (the `rate_limit_event` the factory already detects) → sleep
until the reset time, then `claude -p --resume <session>` with "continue";
crash → resume once at once; the PO said done or a limit above → stop.

### STOP

`docker compose stop` stops the PO: no new issue, approval or merge. Runs
already started on the server end by themselves; `FACTORY_ENABLED` set to
`false` and a cancel under Actions stop those too.

### Numbers

`report.sh` reads `events.jsonl`, the factory's run numbers and the PO's
own stream log, and writes `REPORT.md`: time and spend per feature and per
tool, the longest steps, builds per feature, scraps and their causes.

Spend is measured two ways, both good enough: the PO's own session in
tokens (from its stream log); the factory's agents in turns, seconds and
the estimated cost the factory already posts in its comments
(`implement/report.sh`, `spec/write.sh`, `review/comment.sh`), which the
report reads through the forge API. The estimated cost stands in for their
tokens; no core change for exact token counts.

### Factory core change

One config key, `model=<id>`: when set, every role uses that model and
there is no fallback. Validated by regex, tested in `factory/test/`,
documented in the README, released as a new version.

### Where the code lives

A new repository, `factory-loop`, separate from the factory core: the
compose file, the PO's instructions, subagents, skills and tools, the
wrapper, `report.sh`, and the app template. It pins the factory version as
the workflows do. Mirrored to GitHub later if the experiment is worth
showing.

## Left to the builder

- The tools' exact flags and output format, and how `wait` polls.
- The readable filter for the PO's log.
- The Playwright setup in the `po` container.
- Which OpenRouter model is the cheapest that can do the job: chosen when
  the template is made, from OpenRouter's live model list (price, tool
  calling), and set in the template's `.env` as `LLM_MODEL`. The PO may
  propose another in `decisions/` if the eval shows the cheap one fails;
  the owner changes `.env`.

## The experiment's product

The first run builds "Küsi Statistikaametilt"
(`docs/superpowers/specs/2026-12-10-kysi-statistikaametilt-ticket.md`): a
web page that answers Estonian questions about health and life expectancy
with a chart from Statistics Estonia's open API, with an MCP server, table
retrieval, and an eval with a CI gate. The ticket becomes `VISION.md`
unchanged; its open questions (search, embeddings, gold set, gate
thresholds, how to split the work) are the PO's to settle.

Fixed before the start, in the app template (by the owner):

- **Stack:** TypeScript, the `node-web` pack, a Vite frontend with Ant
  Design. The PO picks the rest (backend framework, chart library, search).
- **Run-time model and embeddings:** OpenRouter, one key, with a credit
  limit set on the key at OpenRouter. The same key is a Forgejo secret for
  `CI`, which runs the eval, and in the app's `.env`. Agent-written code in
  `CI` can read it; the credit limit is the protection. If OpenRouter
  offers no usable embedding model, a local one in the container.
- **The eval in `CI`:** the template's `CI` runs fixed npm script names
  (`typecheck`, `lint`, `test`, `eval:gate`); the factory's agents write
  what they do. The full gold set runs on every pull request; with the
  cheapest model it costs little.
- **Guarding the gate:** agents could pass the gate by editing the gold
  set or the thresholds. The project's review rubric
  (`.factory/prompts/rubric.md`) makes any change to them a critical
  finding unless the issue asks for it, and the PO records every threshold
  change in `decisions/`.
- **Not in the experiment:** the public address and hosting. "Done" for
  the PO is the ticket's "Valmis tähendab" list without the public page;
  the owner publishes it later if the result is good.

Claude tokens: the factory's agents use the Claude token already in the
Forgejo secrets. The `po` container needs one too (`claude setup-token`);
the QA and DevOps subagents run inside the PO's session on it and need
none of their own. All of them share the subscription's usage limit.
