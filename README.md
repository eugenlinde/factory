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
- **Scripts run from trusted code only**: the core at the pinned tag, the
  project's `.factory/` from `main`. Never from the pull request.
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
     | `checks` | names the agents may run as `factory-check <name>` |
     | `project_rules` | the rule book the reviewer reads (default `CLAUDE.md`) |
     | `protected_paths` | an extended regular expression; matching pull requests get `protected-area` |
     | `java_version`, `node_version` | toolchains set up for the agent's checks; leave out what you do not use |
     | `agent_artifacts` | a folder kept for 7 days after the agent's run (for example screenshots) |

   - `check.sh NAME` — runs one check; what the agent and you both use.
   - `setup.sh` — installs what the checks need on the agent's machine
     (runs on the branch, from `main`'s copy of the script).
   - `prompts/spec.md`, `implement.md`, `fix.md`, `review.md`, `rubric.md`
     — what is particular to your project (the places, the checks, the
     code rules, what counts as a test). Each is appended to the core
     prompt under "This project".
3. In the repository settings: an environment `factory` with the secret
   `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`); the variable
   `FACTORY_ENABLED` set to `true`; optionally `FACTORY_MODEL_SPEC`,
   `FACTORY_MODEL_IMPLEMENT`, `FACTORY_MODEL_REVIEW` and `FACTORY_AUTHORS`.
   Under Actions → General, allow GitHub Actions to create pull requests.
4. Install the Claude GitHub App on the repository (the agents commit
   through it, so their commits are signed and start CI).
5. Create the labels once: `factory/labels.sh --repo OWNER/NAME` from a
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
   `@v0.1.0` to `@v0.2.0` in its caller workflows. The project's CI and
   your review decide whether it goes in.

The reusable workflows check out this repository's scripts at the same tag
they were called with, so a project always runs one consistent version.

## Swapping GitHub for another forge

Every call to GitHub goes through `factory/forge.sh`, one function per
operation (`forge_issue_label`, `forge_pr_comment`, …). Read operations
return GitHub's JSON shapes. A Forgejo or Gitea adapter is a second
implementation of that file with the same functions and the same output
shapes; the workflows themselves are still GitHub Actions syntax, which
Forgejo Actions largely accepts.

## Layout

| Path | What |
|---|---|
| `factory/forge.sh` | the only place that talks to GitHub |
| `factory/config.sh` | reads the project's `.factory/config` and prompt add-ons |
| `factory/trust.sh` | who may start an agent |
| `factory/spec/`, `implement/`, `review/`, `fix/` | one folder per agent: its prompt, its schema, the scripts that prepare its input and check its output |
| `factory/gate.sh`, `state.sh`, `apply.sh`, `run-gate.sh` | the review gate |
| `factory/queue/` | the line of approved issues and conflict rebuilds |
| `factory/stats.sh`, `labels.sh` | numbers, labels |
| `factory/test/` | tests for every rule, with stubs for `gh` and `claude` |
| `.github/workflows/` | reusable workflows (`on: workflow_call`) and this repository's own CI |
| `example/` | what a project adds |
| `release.sh`, `pins.sh` | tagging a release; checking every workflow pins the same version |

## Tests

```bash
shellcheck *.sh factory/*.sh factory/*/*.sh factory/test/stubs/*
bash factory/test/run.sh && bash factory/test/review.sh && bash factory/test/implement.sh \
  && bash factory/test/spec.sh && bash factory/test/queue.sh && bash factory/test/config.sh
```

## Licence

MIT, see `LICENSE`.
