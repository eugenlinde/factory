# factory

A small AI software factory that runs inside GitHub Actions. You open an
issue; agents write a spec, wait for your approval, build the change as a
pull request, review it, fix what CI or the review found, and hand it back
to you. You decide what gets built and what gets merged. Nothing is merged
by the factory.

It is a set of Bash scripts, prompts and reusable workflows. A project
adopts it by adding six short workflow files and a `.factory/` folder, and
receives improvements by bumping one version tag.

It was built for one developer's hobby projects and runs on a Claude Code
subscription. It is shared as it is: read it before you trust it with your
repository.

## What happens, step by step

| Step | Who | What |
|---|---|---|
| 1 | You | Open an issue: a few lines of what you want. |
| 2 | Spec agent | Reads the issue and the code. Asks you questions, or writes a spec into the issue with what it assumed, how risky it is and which tests prove it. Label `spec-ready` or `needs-info`. |
| 3 | You | Read the spec. Comment to change it, or add the label `approved`. |
| 4 | Implementation agent | Opens a pull request, writes the change and its tests, runs the project's own checks, commits. At most `open_limit` factory pull requests are open at once; the rest wait as `queued`. |
| 5 | Your CI | Runs as on any pull request. |
| 6 | Review agent | Reviews the diff against a fixed rubric and posts the findings. Report only. |
| 7 | Gate (a script, not an agent) | Decides: passed, fix (up to two fix rounds), or `needs-human`. |
| 8 | Fix agent | Repairs the pull request from the red CI log or the review findings. Back to step 5. |
| 9 | You | Try the change, merge or close. |

Around it: a queue that starts the next approved issue when a slot frees
up and rebuilds a factory pull request that conflicts with `main`; a label
`protected-area` on pull requests that touch paths you name; and a weekly
table of numbers (pull requests merged, factory share, time to merge, fix
rounds, estimated cost).

## Safety rules, in code

- **Only trusted authors start an agent.** `factory/trust.sh` lets the spec
  and implementation agents run only when the issue's or comment's author
  is `OWNER` or `COLLABORATOR` of the repository (a manual start needs
  write access anyway). On top of that, the scripts accept only the
  repository owner's issues, comments and `approved` label. Issue text is
  untrusted input to a model; this rule decides who may supply it.
- **Reviews run only on pull requests from the repository itself**, never
  from forks, and only for the owner or the logins listed in the variable
  `FACTORY_AUTHORS` (for example the factory's own bot).
- **Agents write only where the project allows.** The implementation and
  fix agents may edit files only under `writable_paths` and run only
  `factory-check <name>` for the names in `checks`. After the run a script
  reads back what landed on the branch and stops with `needs-human` if any
  file is outside those places, or if the token's value appears in the diff.
- **Agent output is data.** Specs and reviews come back as JSON checked
  against a schema; nothing an agent writes is executed.
- **The scripts that decide what runs come from trusted code only**: the
  core at the pinned tag, the project's `.factory/` from `main`. Never from
  the pull request. This includes stack packs: a pack's `check.sh`,
  `before.sh` and prompt add-ons come from the core tag, or from the
  project's `.factory/stacks/` on `main`, never from the branch the agent
  is changing. The code those scripts run is the agent's branch, as in
  normal CI: `go test` and the project's npm or yarn scripts execute it,
  on a runner where the code has sudo. "Where the agent cannot write"
  means the agent's edit tools, not the code it writes.
- **The agent job caches nothing.** The setup actions for Go, Node and
  Python run with caching switched off. A cache written by one run is read
  by the next; a poisoned cache would put someone else's files into a job
  that holds the token. Slower, but nothing carries over between runs.
- **The reusable CI workflows are ordinary CI.** `stack-go.yml` and
  `stack-node-web.yml` check out the caller's pull request and run its
  code, like any CI, with read-only permissions and no secrets. The pack's
  own scripts still come from the core tag, unless the project overrides
  them. The agent job also runs the branch's code through the checks, but
  there the token is present and the project's overrides come from
  `main`.
- **No merge, no deploy.** The factory never merges, and has no access to
  your servers.

## Adopting it in a project

1. Copy `example/.github/workflows/*.yml` and `example/.github/dependabot.yml`
   into your repository. The caller workflows must keep their names
   (`implement.yml` is started by the queue by that name). Your CI
   workflow must be called `CI`.
2. Copy `example/.factory/` and fill it in:
   - `config` — one `key=value` per line:

     | Key | Meaning |
     |---|---|
     | `open_limit` | factory pull requests open at once (1–9, default 2) |
     | `writable_paths` | folders the agents may write, each ending in `/`, separated by spaces |
     | `stacks` | stack packs the project uses, as `pack@directory`, separated by spaces (see Stack packs) |
     | `checks` | names the agents may run as `factory-check <name>`: `pack:check` for a pack's checks, a plain name for the project's own `check.sh` |
     | `project_rules` | the rule book the reviewer reads (default `CLAUDE.md`) |
     | `protected_paths` | an extended regular expression; matching pull requests get `protected-area` |
     | `go_version`, `node_version`, `java_version`, `python_version` | force a toolchain version for the agent's checks; normally leave out and let the packs decide |
     | `agent_artifacts` | a folder kept for 7 days after the agent's run (for example screenshots) |

   - `check.sh NAME` — only if you have checks no pack covers (a plain
     name in `checks`). The example has none: its checks come from the
     `node-web` pack, so it has no `check.sh`.
   - `setup.sh` — installs what the checks need on the agent's machine
     (runs on the branch, from `main`'s copy of the script). Packs do not
     install libraries; the example's runs `npm ci`.
   - `stacks/<pack>/` — only to override or extend a pack (see Stack
     packs).
   - `prompts/spec.md`, `implement.md`, `fix.md`, `review.md`, `rubric.md`
     — what is particular to your project (the places, the checks, the
     code rules, what counts as a test). Each is appended to the core
     prompt under "This project".
3. For each stack you use, add a CI caller (see "The reusable CI
   workflows" below) so your own CI runs the same checks.
4. In the repository settings: an environment `factory` with the secret
   `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`); the variable
   `FACTORY_ENABLED` set to `true`; optionally `FACTORY_MODEL_SPEC`,
   `FACTORY_MODEL_IMPLEMENT`, `FACTORY_MODEL_REVIEW` and `FACTORY_AUTHORS`.
   Under Actions → General, allow GitHub Actions to create pull requests.
   The callers of `spec`, `implement` and `review` pass the token on with
   `secrets: CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`
   (see `example/.github/workflows/`); without it the agent's job sees no
   token.
5. Install the Claude GitHub App on the repository (the agents commit
   through it, so their commits are signed and start CI).
6. Create the labels once: `factory/labels.sh --repo OWNER/NAME` from a
   clone of this repository.

To stop the factory: set `FACTORY_ENABLED` to anything but `true`.

## How a fix flows back

1. A project finds a problem in the factory itself.
2. Fix it here, on a branch, with a test, and open a pull request against
   this repository. CI here runs shellcheck and every test.
3. After merging, release: `./release.sh v0.2.0` rewrites the version the
   workflows pin themselves to, commits and tags; then
   `git push origin main v0.2.0`.
4. Dependabot in each project opens a pull request that bumps
   the tag in its caller workflows to the current one. The project's CI and
   your review decide whether it goes in.

The reusable workflows check out this repository's scripts at the same tag
they were called with, so a project always runs one consistent version.

## Stack packs

A stack pack is a folder in this repository, `stacks/<name>/`, that
knows one kind of project: which checks to run, which tool versions it
needs, and what the agents should know about writing code in that stack.
Today there are two: `go` and `node-web` (a web frontend built with npm or
yarn). A project that uses a pack writes almost nothing of its own.

A pack holds these files:

| File | What it is for |
|---|---|
| `pack.conf` | `tools=` (which of go, node, java, python it needs), `<tool>_default=` (the version when nothing else says), `checks=` (the check names it offers; used by the pack's own tests; the project's `checks=` decides what the agent may run) |
| `check.sh NAME` | runs one check in the project's folder; exit 0 is green. Prints a short summary, and the end of the log when it fails |
| `implement.md` | rules added to the implementation and fix agents' prompt |
| `review.md` | rules added to the review agent's prompt |
| `before.sh` | optional, see below. Neither shipped pack has one |
| `fixture/` | tiny projects the pack's own tests run against |

### Using a pack

In `.factory/config`:

```
stacks=go@backend node-web@frontend
checks=go:test go:build node-web:lint node-web:test node-web:build
```

- `pack@directory` says where in the repository that pack's project lives.
  `@.` or no `@` means the repository root. A repository with a Go backend
  and a web frontend lists both. The directory is a plain relative path;
  anything with `..` or odd characters is refused.
- Pack checks are named `pack:check`. A name only counts if its pack is in
  `stacks`. The agent runs one as `factory-check go:test`, which goes to the
  pack's folder and runs the pack's `check.sh test` there. A plain name
  (`all`, `lint`) still means your own `.factory/check.sh`, run as
  `bash <project>/check.sh NAME`, so it must be a bash script.
- A pack name the core does not have stops the agent job at once with
  `factory: unknown stack <name>`. It is never skipped quietly.

### Overriding a pack file

One rule: for any file `<file>` of a pack, if the project has
`.factory/stacks/<pack>/<file>`, that file is used instead of the core's.
If the project's file exists but is empty, the file is switched off: no
prompt add-on, no `before.sh`. Otherwise the core's file is used.
The override replaces the whole file; there is no merging. Overrides come
from `main`, like everything in `.factory/`.

### What the agent is told

The prompt for the implementation, fix and review agents is built in this
order: the core's prompt for that role, then each pack's `implement.md` (or
`review.md` for the reviewer) in the order the packs appear in `stacks=`,
then the project's own `.factory/prompts/<role>.md`. Later text is closer to
the end and so has the last word. The spec agent's prompt gets no pack
text.

### Tool versions

For each tool (go, node, java, python) the version is the first of these
that exists:

1. the project's config key: `go_version`, `node_version`, `java_version`,
   `python_version`;
2. the version file in the pack's directory: the `go` line of `go.mod`,
   `.nvmrc`, `.python-version`;
3. the pack's default in `pack.conf` (`go_default`, `node_default`, ...).

A tool is installed when a listed pack needs it or the project sets its
version key. A value that is not a plain
version number (like `22` or `1.27.3`) is dropped, so nothing odd reaches
a setup step. `factory/tools.sh` does this; run it to see the result.

### before.sh: preparing the check

Some checks need something running first, such as a database. A pack, or
your project through an override, can have a `before.sh`. `factory-check`
runs it in the project's directory for that stack right before the check. It is sourced, not
started as a separate program, so anything it `export`s is visible to the
check. For example, a project that tests against Postgres might put this
in `.factory/stacks/go/before.sh`:

```bash
host=${PGHOST:-localhost}
if ! (exec 3<>"/dev/tcp/$host/5432") 2> /dev/null; then
  docker run -d --name test-db -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine
  until docker exec test-db pg_isready -U postgres; do sleep 1; done
fi
./migrate.sh "postgres://postgres:postgres@$host:5432/postgres?sslmode=disable"
export TEST_DATABASE_URL="postgres://postgres:postgres@$host:5432/postgres?sslmode=disable"
```

The script starts Postgres only if nothing answers on port 5432, so the
same file works in CI, where the workflow's Postgres service is used.
(`./migrate.sh` stands for however your project creates its tables.)

If `before.sh` fails, the check does not run: `factory-check` prints
`factory: before.sh failed` and the last 30 lines of its output, and
exits non-zero. This way a missing database is reported as that, not as a
confusing test failure. In the agent job, like every pack file, it comes from the core tag or
the project's `main`, never from the pull request. (The reusable CI
workflows run the caller's checkout, as normal CI does.)

### The reusable CI workflows

Your own CI should run the same checks the agent runs. Each pack that
needs it ships a reusable workflow. A caller is a few lines:

```yaml
name: CI
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  backend:
    uses: eugenlinde/factory/.github/workflows/stack-go.yml@v0.2.0
    with:
      directory: backend
      postgres: true
  frontend:
    uses: eugenlinde/factory/.github/workflows/stack-node-web.yml@v0.2.0
    with:
      directory: frontend
```

`stack-go.yml` takes `directory` and `postgres` (starts a Postgres
service). `stack-node-web.yml` takes `directory` and `node-version`
(used only when the folder has no `.nvmrc`). Both check out the pull
request and the core (moved to the runner's temp folder, so the project's
linters do not scan it), set up the toolchain without caching, and run the
pack's `check.sh`.

They follow the same override rule as the agent: for `check.sh` (and
`before.sh` in `stack-go.yml`), the project's
`.factory/stacks/<pack>/<file>` is used if it exists (switched off if
empty), else the core's. An empty `check.sh` override fails the job, as it
does for the agent. `before.sh` runs before the test only when
`postgres: true`. The override comes from the pull request's checkout, as
in normal CI. Your CI workflow must keep the name `CI`.

### Adding a pack

1. Make `stacks/<name>/` (name: lower-case letters, digits and `-`, at
   most 30, starting with a letter) with `pack.conf`, `check.sh`,
   `implement.md` and `review.md`.
2. Make `fixture/pass` (a tiny project whose checks pass) and `fixture/fail`
   (one whose checks fail) for the pack to test against.
3. Add the pack to `factory/test/packs.sh`: run each check against both
   fixtures and check the exit status and output.
4. Add the pack's job to `packs` in `.github/workflows/ci.yml` and its
   `check.sh` to the shellcheck line.
5. If projects will want it in CI, add `.github/workflows/stack-<name>.yml`
   modelled on the existing ones.
6. Release (see "How a fix flows back").

### Upstreaming a project's override

When the same override is wanted in more than one project, or you find the
pack itself is wrong:

1. Copy the project's `.factory/stacks/<pack>/<file>` into
   `stacks/<pack>/<file>` in a clone of this repository, on a branch.
2. Add or adjust the pack's test and fixture so the change is covered, and
   open a pull request here.
3. After merging, release, and bump the tag in the project (Dependabot
   does it).
4. Delete the project's override file, so the project uses the pack's
   again. Leaving it in place would keep hiding future pack changes.

## The forge: Forgejo

Every call to the forge goes through `factory/forge.sh`, one function per
operation (`forge_issue_label`, `forge_pr_comment`, …), on Forgejo's REST
API with `curl` and `jq`. It reads `GITHUB_SERVER_URL` and the token
`FACTORY_TOKEN`; Forgejo Actions sets the first. Lists are read 50 at a
time until a short page. Labels are changed by id, looked up by name once
per change. Read operations hand the scripts one fixed JSON shape (`state`
as `OPEN`, `CLOSED` or `MERGED`, `headRefOid`, `author.login`,
`labels[].name`, `closingIssuesReferences` from `Closes #N` in the body, …),
so the scripts do not see Forgejo's own field names.

What Forgejo does not have, and what the factory does instead:

- **No job log API.** The fix agent for a red CI gets the job's name and a
  link to the run, not the end of its log.
- **No raw diff of a comparison.** The diff of `main...branch` is the diff
  of the pull request between the two.
- **No signed app commits.** The factory's own commits are made with the
  identity `factory <factory@forgejo.invalid>`; the review loop and the
  conflict check tell them apart from yours by that author address.
- **No "still checking" state for mergeability.** A pull request reads as
  in conflict only when two reads in a row, a few seconds apart, say so.

## Layout

| Path | What |
|---|---|
| `factory/forge.sh` | the only place that talks to the forge (Forgejo's API) |
| `factory/config.sh` | reads the project's `.factory/config`, stacks, pack files and prompt add-ons |
| `factory/check.sh` | `factory-check`: runs a pack's or the project's check |
| `factory/tools.sh` | decides which tool versions the agent job installs |
| `stacks/<pack>/` | stack packs (checks, defaults, prompt add-ons, fixtures) |
| `factory/trust.sh` | who may start an agent |
| `factory/spec/`, `implement/`, `review/`, `fix/` | one folder per agent: its prompt, its schema, the scripts that prepare its input and check its output |
| `factory/gate.sh`, `state.sh`, `apply.sh`, `run-gate.sh` | the review gate |
| `factory/queue/` | the line of approved issues and conflict rebuilds |
| `factory/stats.sh`, `labels.sh` | numbers, labels |
| `factory/test/` | tests for every rule, with stubs for `curl` (the forge's API) and `claude` |
| `.github/workflows/` | reusable workflows (`on: workflow_call`, including `stack-*.yml`) and this repository's own CI |
| `example/` | what a project adds |
| `release.sh`, `pins.sh` | tagging a release; checking every workflow pins the same version |

## Tests

```bash
shellcheck *.sh example/.factory/*.sh factory/*.sh factory/*/*.sh factory/test/stubs/* stacks/*/check.sh
bash factory/test/run.sh && bash factory/test/review.sh && bash factory/test/implement.sh \
  && bash factory/test/spec.sh && bash factory/test/queue.sh && bash factory/test/config.sh \
  && bash factory/test/check.sh && bash factory/test/secrets.sh && bash factory/test/forge.sh
bash factory/test/packs.sh go          # needs Go
bash factory/test/packs.sh node-web    # needs Node and corepack
```

## Licence

MIT, see `LICENSE`.
