# factory

A small software factory run as one LangGraph.js graph. You hand it a request in plain text. It turns the request into a requirement, builds the change on a branch with an agent, verifies it, merges it and deploys it. When it cannot go on by itself it pauses, keeps its state in a checkpoint, and waits for your answer.

The command is `factory-graph`. It is a prototype: it has run on a small trial repository (a new endpoint from the request to a live deploy in under a minute, an out-of-reach request stopped at the gate, a failed deploy paused and resumed). Not tried yet on a real project: a review that sends a change back, a red CI, a merge conflict, a project with dependencies, a rollback. The design and the measurements are in `docs/superpowers/specs/2026-12-18-graph-factory-design.md`.

### The earlier factory

Up to `v0.5.0` this repository held a different factory: Bash scripts and Forgejo workflow templates, driven by issues and labels. Projects that pin `CORE_REF: v0.5.0` (or an older tag) keep working, because the tag does not move. That code is no longer developed; read it at the tag `v0.5.0`.

## The graph

```
        gate  -->  build  -->  verify  -->  deploy  -->  done
          |         ^  ^         |             |
          |         |  +- back --+             |
          |         +------- back (merge) -----+
          v
       escape  (red verdict, limit reached, no progress)
          |
          +-- resume <id> <guidance>  --> back to the stage that paused
```

- gate: an agent reads the request and answers with a requirement (summary, acceptance criteria, assumptions) or with questions.
- build: an agent changes the work tree; the change is refused if it touches anything outside `writablePaths`; the project's checks run in a container on a snapshot; a green change is committed and pushed.
- verify: a pull request is opened; required CI checks are awaited while a second agent reviews the pushed commit in a read-only copy. Findings send the run back to build.
- deploy: the pull request is merged (only if the head is still the verified commit and it is mergeable; the merge request itself names that commit; a pull that is already merged is not merged again), then the project's deploy command runs on the merged main, then an optional health check. A failed deploy runs the rollback command and sends the run back to build. Until a deploy succeeds the run is marked `undeployed`: a run that pauses then deploys main again on `resume`, without a new merge.
- escape: the run pauses with a reason. The pause is stored in the checkpoint; the process may end.

## Requirements

- Node 22 or newer
- Docker (agents and checks run in containers)
- git
- a Forgejo (or compatible) repository, and a bot user with write access to it

## Setup

1. `npm install`
2. `cp .env.example .env` and fill it in:
   - `FORGE_URL`: the forge base URL, `https://...` (a trailing slash is ignored)
   - `FORGE_TOKEN`: API token of the bot user
   - `FORGE_REPO`: `owner/name`
   - `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`: the agent credential (the API key wins when both are set)
   - `DATA_DIR`: where runs are kept (default `./data`)
   - `AGENT_IMAGE`: image used for agents and checks (default `factory-graph-agent`)
3. Build the agent image: `docker build -t factory-graph-agent images/agent`
4. Build the program: `npm run build`
5. Branch protection on `main` in the forge: require the checks you list in `requiredChecks`, forbid direct pushes, and allow the bot user to merge.

The program reads the process environment, not `.env` itself. Load the file with `node --env-file=.env dist/cli.js <command>`, or export the variables first and use `npm start -- <command>`.

## The project side: `.factory/graph.json`

The target repository holds `.factory/graph.json` on its `main` branch. It is read from the commit recorded at the start of a stage, never from the agent's work tree.

```json
{
  "setup": "npm ci",
  "checks": [
    { "name": "typecheck", "command": "npm run typecheck" },
    { "name": "test", "command": "npm test" }
  ],
  "writablePaths": ["src", "test"],
  "outOfReach": ["payment provider", "database migrations"],
  "requiredChecks": ["ci/test"],
  "deploy": {
    "command": "./deploy.sh",
    "rollback": "./rollback.sh",
    "healthUrl": "https://app.example.test/health"
  }
}
```

- `setup`: optional command run once before the checks (install dependencies here). Default `null`.
- `checks`: at least one `{ name, command }`; every one runs in a container, all must pass.
- `writablePaths`: relative paths the agent may change. Anything else in a change is refused. Never inside `.factory`. Default none.
- `outOfReach`: things the gate must treat as outside the factory's reach; a request needing one pauses as a question. Default none.
- `requiredChecks`: CI status contexts on the forge that must be green before merge, written exactly as the forge names them (Forgejo Actions contexts look like `CI / test (pull_request)`). A wrong name is never reported green: it costs up to 3 tries of 30 minutes each before the run pauses. With `[]` no CI is awaited. Default none.
- `deploy.command`: runs as `sh -c` on this host, in a fresh clone of merged `main`, with the caller's environment minus `FORGE_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`. The merged code is trusted at that point: it was reviewed, checked and merged. Keep `.env` outside `DATA_DIR`.
- `deploy.rollback`: optional command run when the deploy or its health check fails. Default `null`.
- `deploy.healthUrl`: optional `http(s)` URL polled until a 2xx answer (up to 120 s). Default `null`.

Unknown keys are an error.

The project's `.gitignore` must cover everything `setup` and the checks produce (dependency folders, build output, caches): anything left unignored in the work tree becomes part of the change and is refused if it lies outside `writablePaths`.

## Commands

```
factory-graph submit <text>        start a run; "-" reads the text from stdin
factory-graph status [id]          list runs, or show one in detail; changes nothing
factory-graph resume <id> [guidance...]   continue a paused run
```

`resume` on a run whose process died mid-stage (neither paused nor done) continues it from its last checkpoint and prints `continuing an interrupted run`; the guidance is not used then. `submit` and `resume` first remove containers left over from the run (`fg-<id>-*`). `status <id>` prints `undeployed` while merged work waits for a successful deploy.

`submit` and `resume` stay in the foreground and print one line per stage result: `<stage> <outcome>: <reason>`, then a final line.

Exit codes: `0` done, `2` paused (the reason is printed, and the run waits for `resume`; a gate that answers with questions is a pause too), `1` error (bad usage, bad configuration, unknown or not-paused run, failure of the program itself).

## Where state lives

Under `DATA_DIR/runs/<id>/` (the id is 12 lowercase letters and digits; the thread id of the run):

- `checkpoints.sqlite`: the graph state and the pause
- `repo`, `git`: the work tree and its git directory
- `prompts`: prompt files handed to the agent container (outside the work tree)
- `logs`: one file per agent call, `<role>-<n>.txt`, with its exit code, whether it timed out, and the last 200 KB of its output with the known secrets redacted (mode 600). Look here when an agent fails: the printed reason stays short.
- `lock`: present only while a process drives the run; it holds that process's id
- `snapshot`, `review`, `main`: the exported tree the checks run on, the read-only copy of the pushed commit the reviewer reads, and the clone used to deploy

## Security boundaries

- The forge token goes only to the forge client and to git for the remote; the agent container gets only the Claude credential; check containers get no credential.
- Agent replies are parsed against a schema with length limits and never executed; the agent's raw output is never printed, only written to the run's `logs` with the known secrets redacted. Agent text sent to the forge (pull title and body, commit message) and kept in the state is redacted first; printed lines lose control characters and escape sequences.
- The gate and the reviewer see their folder read-only; the reviewer reads an export of the pushed commit, so nothing the build agent left uncommitted or git-ignored reaches it.
- Git runs with fixed safe settings (no hooks, no global config) and a minimal environment; the diff base is recorded in the git directory at the start of a build and survives a restart. The change is refused if it has symlinks, nested repositories, mode changes, files over 1 MB, a token value, or anything under `.factory`, `.forgejo`, `.github`, `.claude` or named `CLAUDE.md`, `CLAUDE.local.md` or `AGENTS.md`, at any depth. An instruction file the `claude` CLI would load (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, anything under `.claude`) is refused even when it is git-ignored; files inside an ignored folder such as `node_modules/` are not inspected.
- Containers and processes are started with argument arrays; only the project's own `setup`, checks, `deploy.command` and `deploy.rollback` run as `sh -c`.
- Every value from the environment or the command line is validated before use; known secrets are redacted from printed errors.

## Notes and known limits

- `DATA_DIR` must be a path without whitespace, `:` or `,` (it is mounted into containers).
- Checks run on an export of the committed tree, with no git-ignored folders, so the project's `setup` command must install dependencies.
- Git runs with a minimal environment, so proxy and custom CA variables (`HTTPS_PROXY`, `SSL_CERT_FILE`) are not passed to it.
- Whether a Claude subscription token may be used for unattended automation is for the owner to check against Anthropic's terms. An API key is the documented way.
- A run is driven by one process at a time: `submit` and `resume` hold a `lock` file in the run folder, and a second one fails with `run <id> is already running`. The lock is removed on exit, on Ctrl-C and on SIGTERM; a lock whose process no longer exists is taken over by the next `resume`. `status` takes no lock.
- One input source: the owner's text. No other trigger.
- No egress proxy: the agent container has the network access Docker gives it.
- No queue between runs: parallel runs on one repository are independent and may conflict at merge time (which sends them back to build).
- Loops are bounded: 3 build passes, 3 tries per stage, no repeat of the same findings; then the run pauses.
