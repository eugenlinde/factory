# factory

A small AI software factory that runs inside Forgejo Actions. You open an
issue; agents write a spec, wait for your approval, build the change as a
pull request, review it, fix what CI or the review found, and hand it back
to you. You decide what gets built and what gets merged. Nothing is merged
by the factory.

It is a set of Bash scripts, prompts and Forgejo workflow templates. A
project adopts it by copying five workflow files and a `.factory/` folder,
and receives improvements by bumping one version tag in those files.

It was built for one developer's hobby projects on a self-hosted Forgejo
and runs on a Claude Code subscription. It is shared as it is: read it
before you trust it with your repository.

## What happens, step by step

| Step | Who | What |
|---|---|---|
| 1 | You | Open an issue: a few lines of what you want. |
| 2 | Spec agent | Reads the issue and the code. Asks you questions, or writes a spec into the issue with what it assumed, how risky it is and which tests prove it. Label `spec-ready` or `needs-info`. |
| 3 | You | Read the spec. Comment to change it, or add the label `approved`. |
| 4 | Implementation agent | Opens a pull request, writes the change and its tests, runs the project's own checks. A separate trusted job checks its work and commits it. At most two factory pull requests are open at once; the rest wait as `queued`. |
| 5 | Your CI | Runs as on any pull request. |
| 6 | Review agent | Waits for CI, reviews the diff against a fixed rubric and posts the findings. Report only. |
| 7 | Gate (a script, not an agent) | Decides: passed, fix (up to two fix rounds), or `needs-human`. |
| 8 | Fix agent | Repairs the pull request from the red CI job or the review findings. Back to step 5. |
| 9 | You | Try the change, merge or close. |

Around it: a queue that starts the next approved issue when a slot frees
up and rebuilds a factory pull request that conflicts with `main`; and a
weekly table of numbers (pull requests merged, factory share, time to
merge, fix rounds, estimated cost).

## Safety rules, in code

- **Only the owner starts an agent.** The spec and build workflows start
  only on the repository owner's issues, comments and `approved` label (a
  manual start needs write access anyway), and the scripts check it again.
  Issue text is untrusted input to a model; this rule decides who may
  supply it. Comments and labels the factory's bot makes start workflows
  on Forgejo too, which is why every trigger names who may send it.
  One exception: an issue the bot opens (for example a production error a
  project reports with the bot's token) gets a spec like the owner's. The
  bot's comments start nothing, and only the owner's `approved` label
  builds it. Text such an issue carries is untrusted too: whoever can make
  the project report an error writes part of it.
- **Reviews run only on pull requests from the repository itself**, never
  from forks, and only for the owner's or the bot's (`factory`) pull
  requests.
- **No job holds both tokens.** The jobs that run the `claude` CLI get the
  Claude token and nothing else: no `FACTORY_TOKEN`, and the code is
  fetched with the job's own short-lived token. Everything that writes to
  the forge runs in other jobs, which hold `FACTORY_TOKEN` and run only the
  factory's scripts and `git`. Files pass between them as artifacts.
- **Agents write only where the project allows.** The implementation and
  fix agents may edit files only under `writable_paths` and run only
  `factory-check <name>` for the checks of the project's packs and of its
  `check.sh --list`. They do not commit. Their work leaves the agent's job
  as a diff; a trusted job applies it to a fresh checkout and refuses it
  if a path is outside `writable_paths` or under `.forgejo/`, `.github/`,
  `.factory/` or the instruction files, if it holds a symbolic link, a
  mode change, a deleted or moved file from outside, or a binary file over
  1 MB, or if the Claude token's value is in it. Only then does it commit
  as `factory <factory@forgejo.invalid>` and push.
- **Agent output is data.** Specs and reviews come back as JSON checked
  against a schema; nothing an agent writes is executed by the factory.
- **The scripts that decide what runs come from trusted code only**: the
  core at the pinned tag, the project's `.factory/` from `main`, and the
  workflows from `main` (`pull_request_target`). Never from the pull
  request. This includes stack packs: a pack's `check.sh`, `before.sh`
  and prompt add-ons come from the core tag, or from the project's
  `.factory/stacks/` on `main`. The code those scripts run is the agent's
  branch, as in normal CI. "Where the agent cannot write" means the
  agent's edit tools, not the code it writes.
- **No merge, no deploy.** The factory never merges, and has no access to
  your servers.

## Adopting it in a project

1. A runner with the label `agent`, running the job image (Node, jq, git,
   the `claude` CLI and whatever your checks need; no Docker socket).
   Every factory job runs there except the review's `which`, which waits
   for CI and so runs on a second runner labelled `host` in the same job
   image (it runs only the core and main's settings, never pull request
   code). One runner for both would wait for CI that cannot start.
2. A bot user `factory` with write access to the repository, and read
   access to the factory's core (a mirror of this repository on your
   Forgejo). Its token is the secret `FACTORY_TOKEN`.
3. The repository's main branch must be called `main`: the factory reads
   the project's settings from it and opens its pull requests against it.
   Copy `example/.forgejo/workflows/*.yml` into your repository. Set
   `CORE_REPO` in each to where the core's mirror lives, and `CORE_REF` to
   the version. Your own CI workflow must be called `CI`: the review waits
   for the statuses `CI / <job> (pull_request)`.
4. Copy `example/.factory/` and fill it in:
   - `config` — one `key=value` per line, two keys, `#` for a comment:

     | Key | Meaning |
     |---|---|
     | `writable_paths` | folders the agents may write, each ending in `/`, separated by spaces |
     | `stacks` | stack packs the project uses, as `pack@directory`, separated by spaces (see Stack packs) |

     Any other key stops the factory with an error that names it, so a
     config written for an older version fails loudly instead of being
     half read. What used to be configurable is now fixed: two factory
     pull requests open at once, the reviewer's rule book is `CLAUDE.md`,
     each agent's model, the agent may run every check of its packs plus
     the project's own, and the folders kept after the agent's run are
     every `test-results/` (Playwright's default).

   - `check.sh` — only if you have checks no pack covers. It must be
     executable. `check.sh --list` prints its check names, one per line,
     each made of `a-z`, `0-9` and `-`; `check.sh NAME` runs one. The
     example has none: its checks come from the `node-web` pack, so it has
     no `check.sh`.
   - `setup.sh` — installs what the checks need in the agent's job (runs
     on the branch, from `main`'s copy of the script). Packs do not install
     libraries; the example's runs `npm ci`.
   - `stacks/<pack>/` — only to override or extend a pack (see Stack
     packs).
   - `prompts/spec.md`, `implement.md`, `fix.md`, `review.md`, `rubric.md`
     — what is particular to your project (the places, the checks, the
     code rules, what counts as a test). Each is appended to the core
     prompt under "This project".
5. Secrets `FACTORY_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` (from
   `claude setup-token`), and the variable `FACTORY_ENABLED` set to
   `true`. Forgejo refuses secret names that start with `FORGEJO_`,
   `GITHUB_` or `GITEA_`.
6. Create the labels once: `GITHUB_SERVER_URL=https://your.forge FACTORY_TOKEN=... factory/labels.sh --repo OWNER/NAME`
   from a clone of this repository.

The workflows fetch the core at `CORE_REF` in a step (`git clone` with the
bot's token), so a project always runs one consistent version.

### The workflows

| File | Jobs |
|---|---|
| `factory-spec.yml` | `collect` (reads the issue) → `agent` (the spec agent) → `write` (writes the spec or the questions on the issue) |
| `factory-implement.yml` | `prepare` (checks the issue, opens the pull request) → `agent` (the implementation agent; its work as a diff) → `apply` (checks the diff, commits, pushes, reports) |
| `factory-review.yml` | `which` (waits for CI, collects the diff) → `review` (the review agent) → `gate` (posts the review, decides) → `fix` and `apply`, as for a build |
| `factory-queue.yml` | rebuilds conflicting factory pull requests and starts the next queued issue, on a push to `main`, a closed factory pull request, every hour and by hand |
| `factory-stats.yml` | the weekly numbers |

## Stack packs

A stack pack is a folder in this repository, `stacks/<name>/`, that
knows one kind of project: which checks to run and what the agents
should know about writing code in that stack.
Today there are four: `go`, `node-web` (a web frontend built with npm or
yarn), `expo` (a React Native / Expo app: npm scripts `typecheck`, `lint`,
`format:check`, `test`) and `python-uv` (a Python project managed by `uv`:
`ruff check`, `ruff format --check`, `pytest`). A project that uses a pack writes almost nothing of its own.

A pack holds these files:

| File | What it is for |
|---|---|
| `pack.conf` | `checks=` (the check names it offers; the agent may run each as `pack:check`, and the pack's own tests run them all) |
| `check.sh NAME` | runs one check in the project's folder; exit 0 is green. Prints a short summary, and the end of the log when it fails |
| `implement.md` | rules added to the implementation and fix agents' prompt |
| `review.md` | rules added to the review agent's prompt |
| `before.sh` | optional, see below. No shipped pack has one |
| `fixture/` | tiny projects the pack's own tests run against |

### Using a pack

In `.factory/config`:

```
stacks=go@backend node-web@frontend
```

- `pack@directory` says where in the repository that pack's project lives.
  `@.` or no `@` means the repository root. A repository with a Go backend
  and a web frontend lists both. The directory is a plain relative path;
  anything with `..` or odd characters is refused.
- Pack checks are named `pack:check`; every check in a listed pack's
  `pack.conf` is allowed. The agent runs one as `factory-check go:test`,
  which goes to the pack's folder and runs the pack's `check.sh test`
  there. A plain name (`all`, `e2e`) means your own `.factory/check.sh`,
  allowed when `check.sh --list` prints it, and run as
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
the project's `main`, never from the pull request.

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
5. Release with `./release.sh vX.Y.Z`.

### Upstreaming a project's override

When the same override is wanted in more than one project, or you find the
pack itself is wrong:

1. Copy the project's `.factory/stacks/<pack>/<file>` into
   `stacks/<pack>/<file>` in a clone of this repository, on a branch.
2. Add or adjust the pack's test and fixture so the change is covered, and
   open a pull request here.
3. After merging, release, and bump `CORE_REF` in the project's
   `.forgejo/workflows/factory-*.yml`.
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
| `factory/config.sh` | reads the project's `.factory/config`, stacks, pack files, prompt add-ons and the fixed settings |
| `factory/check.sh` | `factory-check`: runs a pack's or the project's check |
| `factory/fetch.sh` | fetches one ref of the repository into a new checkout |
| `stacks/<pack>/` | stack packs (checks, prompt add-ons, fixtures) |
| `factory/spec/`, `implement/`, `review/`, `fix/` | one folder per agent: its prompt, its schema, the scripts that prepare its input, run it, and check and land its output |
| `factory/gate.sh`, `state.sh`, `apply.sh`, `run-gate.sh` | the review gate |
| `factory/queue/` | the line of approved issues and conflict rebuilds |
| `factory/stats.sh`, `labels.sh` | numbers, labels |
| `factory/test/` | tests for every rule, with stubs for `curl` (the forge's API) and `claude` |
| `example/` | what a project adds: `.forgejo/workflows/` and `.factory/` |
| `.github/workflows/ci.yml` | this repository's own CI |
| `release.sh`, `pins.sh` | tagging a release; checking every template pins the same version |

## Tests

```
shellcheck *.sh example/.factory/*.sh factory/*.sh factory/*/*.sh factory/test/stubs/* stacks/*/check.sh
bash pins.sh
for suite in run review implement spec queue config check templates forge patch; do bash factory/test/$suite.sh || break; done
bash factory/test/packs.sh go          # needs Go
bash factory/test/packs.sh node-web    # needs Node and corepack
bash factory/test/packs.sh expo        # needs Node
bash factory/test/packs.sh python-uv   # needs uv
```

`templates.sh` needs `ruby` (to read YAML) and `jq`; `patch.sh` needs `git`.
