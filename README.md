# factory-graph

A small software factory run as one LangGraph.js graph. You hand it a request in plain text. It turns the request into a requirement, builds the change on a branch with an agent, verifies it, merges it and deploys it. When it cannot go on by itself it pauses, keeps its state in a checkpoint, and waits for your answer.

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
- verify: a pull request is opened; required CI checks are awaited while a second agent reviews the diff. Findings send the run back to build.
- deploy: the pull request is merged (only if the head is still the verified commit and it is mergeable; the merge request itself names that commit), then the project's deploy command runs on the merged main, then an optional health check. A failed deploy runs the rollback command and sends the run back to build.
- escape: the run pauses with a reason. The pause is stored in the checkpoint; the process may end.

## Requirements

- Node 22 or newer
- Docker (agents and checks run in containers)
- git
- a Forgejo (or compatible) repository, and a bot user with write access to it

## Setup

1. `npm install`
2. `cp .env.example .env` and fill it in:
   - `FORGE_URL`: the forge base URL, `https://...`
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
- `requiredChecks`: names of CI status contexts on the forge that must be green before merge. Default none.
- `deploy.command`: runs as `sh -c` on a fresh clone of merged `main`.
- `deploy.rollback`: optional command run when the deploy or its health check fails. Default `null`.
- `deploy.healthUrl`: optional `http(s)` URL polled until a 2xx answer (up to 120 s). Default `null`.

Unknown keys are an error.

## Commands

```
factory-graph submit <text>        start a run; "-" reads the text from stdin
factory-graph status [id]          list runs, or show one in detail; changes nothing
factory-graph resume <id> [guidance...]   continue a paused run
```

`submit` and `resume` stay in the foreground and print one line per stage result: `<stage> <outcome>: <reason>`, then a final line.

Exit codes: `0` done, `2` paused (the reason is printed, and the run waits for `resume`; a gate that answers with questions is a pause too), `1` error (bad usage, bad configuration, unknown or not-paused run, failure of the program itself).

## Where state lives

Under `DATA_DIR/runs/<id>/` (the id is 12 lowercase letters and digits; the thread id of the run):

- `checkpoints.sqlite`: the graph state and the pause
- `repo`, `git`: the work tree and its git directory
- `prompts`: prompt files handed to the agent container (outside the work tree)
- `lock`: present only while a process drives the run
- `snapshot`, `main`: the exported tree the checks run on, and the clone used to deploy

## Security boundaries

- The forge token goes only to the forge client and to git for the remote; the agent container gets only the Claude credential; check containers get no credential.
- Agent replies are parsed against a schema and never executed; the agent's raw output is never printed.
- Git runs with fixed safe settings (no hooks, no global config) and a minimal environment; the change is refused if it has symlinks, nested repositories, mode changes, files over 1 MB, a token value, or anything under `.factory`, `.forgejo`, `.github`, `.claude` or an instruction file.
- Containers and processes are started with argument arrays; only the project's own `setup`, checks, `deploy.command` and `deploy.rollback` run as `sh -c`.
- Every value from the environment or the command line is validated before use; known secrets are redacted from printed errors.

## Notes and known limits

- `DATA_DIR` must be a path without whitespace, `:` or `,` (it is mounted into containers).
- Checks run on an export of the committed tree, with no git-ignored folders, so the project's `setup` command must install dependencies.
- Git runs with a minimal environment, so proxy and custom CA variables (`HTTPS_PROXY`, `SSL_CERT_FILE`) are not passed to it.
- Whether a Claude subscription token may be used for unattended automation is for the owner to check against Anthropic's terms. An API key is the documented way.
- A run is driven by one process at a time: `submit` and `resume` hold a `lock` file in the run folder, and a second one fails with `run <id> is already running`. If a process was killed, remove `DATA_DIR/runs/<id>/lock` by hand. `status` takes no lock.
- One input source: the owner's text. No other trigger.
- No egress proxy: the agent container has the network access Docker gives it.
- No queue between runs: parallel runs on one repository are independent and may conflict at merge time (which sends them back to build).
- Loops are bounded: 3 build passes, 3 tries per stage, no repeat of the same findings; then the run pauses.
