# Graph Factory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A prototype factory that runs as one LangGraph.js graph in one process: an input goes through a gate, then build, verify and deploy, and ends as a merged and deployed change or as a paused run a human can resume.

**Architecture:** A new repository `~/Projects/Personal/factory-graph`. The graph, its routing and its limits are pure TypeScript with every outside effect injected (agent, container, git workspace, forge, deploy shell), so the whole workflow is tested with fakes. An agent runs as the `claude` CLI inside a Docker container that holds only the run's workspace and the Claude token; the orchestrator outside holds the forge token, applies the agent's diff, pushes, merges and deploys. State is checkpointed in one SQLite file per run.

**Tech Stack:** Node 22+, TypeScript 7.1, `@langchain/langgraph` 1.8, `@langchain/langgraph-checkpoint-sqlite` 1.1, `zod` 4.6, `vitest` 5.1, Docker, the `claude` CLI (`@anthropic-ai/claude-code`) in the agent image, Forgejo's REST API.

**Spec:** `docs/superpowers/specs/2026-12-18-graph-factory-design.md` in the core repository (`~/Projects/Personal/factory`).

## Global Constraints

- Node `>=22` in `package.json` `engines`. ES modules, `strict` TypeScript.
- Code style: no comments; a function takes at most 3 positional arguments, beyond that the last is an options object with destructured defaults; no chained call passed inline as an argument; a `return` returns a named variable.
- Every rule has a test. `npm test` (vitest) and `npm run typecheck` pass before every commit.
- Agent text is data: every agent reply is parsed against a Zod schema and never executed.
- No secret is printed, logged, written into a workspace, or passed to a container that runs an agent, except the Claude token to the agent container.
- Every value from the environment or the command line is validated with a regex or a Zod schema before use.
- Processes are started with an argument array, never through a shell string, except the project's own `setup`, check, `deploy.command` and `deploy.rollback` commands, which run as `sh -c <command>`.
- Nothing personal in the repository: no server address, owner domain, email or token.
- Limits, as constants in `src/limits.ts`: `MAX_BUILD_PASSES = 3`, `MAX_STAGE_TRIES = 3`, `RECURSION_LIMIT = 100`, `AGENT_TIMEOUT_MS = 1_800_000`, `CHECKS_TIMEOUT_MS = 900_000`, `CI_TIMEOUT_MS = 1_800_000`, `CI_POLL_MS = 10_000`, `DEPLOY_TIMEOUT_MS = 900_000`, `HEALTH_TIMEOUT_S = 120`.
- Commit trailer: `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- The repository stays local. Nothing is pushed and no forge repository is created until Task 12, which starts only on the owner's word.

## Review Focus

1. The forge token: never in an agent container's environment or arguments, never in a workspace's `.git/config`, never in a diff, a log line or an error message. Pinned in Tasks 4, 5 and 6.
2. The project's config comes from `origin/main`, never from the agent's branch: an agent that edits `.factory/graph.json` has its diff refused and the edit is not read. Pinned in Tasks 4 and 8.
3. A paused run survives the process: a new process with the same SQLite file resumes at the stage that escaped, with counters reset. Pinned in Task 11.
4. An agent that returns garbage (not JSON, the wrong shape, `is_error`, nothing before the timeout) ends the stage as `again` and, after `MAX_STAGE_TRIES`, as `escape`. It never throws out of the graph. Pinned in Tasks 6 and 3.
5. Hostile input text (quotes, `$(...)`, newlines, 100 000 characters): reaches the agent as data through a file, never through a shell string or an argument. Pinned in Task 6.

---

### Task 1: Repository, config and limits

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (`node_modules/`, `dist/`, `data/`, `.env`), `.env.example`, `CLAUDE.md` (the Global Constraints above, in the repository's own words)
- Create: `src/limits.ts`, `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type Env = { forgeUrl: string; forgeToken: string; forgeRepo: string; claudeAuth: { name: 'CLAUDE_CODE_OAUTH_TOKEN' | 'ANTHROPIC_API_KEY'; value: string }; dataDir: string; agentImage: string };
  type ProjectConfig = { setup: string | null; checks: { name: string; command: string }[]; writablePaths: string[]; outOfReach: string[]; requiredChecks: string[]; deploy: { command: string; rollback: string | null; healthUrl: string | null } };
  function readEnv(source: Record<string, string | undefined>): Env;
  function parseProjectConfig(json: string): ProjectConfig;
  ```
- `.env.example` names: `FORGE_URL`, `FORGE_TOKEN`, `FORGE_REPO`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `DATA_DIR` (default `./data`), `AGENT_IMAGE` (default `factory-graph-agent`).

- [ ] **Step 1:** `git init` the folder, `npm init`, install the Tech Stack versions, scripts `test` (`vitest run`), `typecheck` (`tsc --noEmit`), `build` (`tsc`).
- [ ] **Step 2: Write the failing tests** in `test/config.test.ts`:
  - `readEnv` accepts `FORGE_URL=https://forge.example`, `FORGE_REPO=owner/app`; refuses `FORGE_URL=http://x`, `FORGE_REPO=owner/app;rm`, `FORGE_REPO=../x`, a missing `FORGE_TOKEN`, and neither Claude variable set. When both Claude variables are set, `claudeAuth.name` is `ANTHROPIC_API_KEY`.
  - The error thrown for a bad value names the variable and does not contain any variable's value.
  - `parseProjectConfig` accepts a full config; refuses `writablePaths` containing `..`, an absolute path or `.factory/`; refuses an empty `checks`; refuses unknown keys; a `healthUrl` that is not `http://` or `https://`.
- [ ] **Step 3:** Run `npm test`. Expected: FAIL, `readEnv` not defined.
- [ ] **Step 4:** Implement `src/limits.ts` (the constants above) and `src/config.ts` with Zod schemas (`z.strictObject`). `forgeRepo` matches `^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$` and has no `..`.
- [ ] **Step 5:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 6:** Commit `Repository, config and limits`.

### Task 2: State, stage results and routing

**Files:**
- Create: `src/state.ts`, `src/route.ts`
- Test: `test/route.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type Stage = 'gate' | 'build' | 'verify' | 'deploy';
  type Outcome = 'done' | 'again' | 'back' | 'red' | 'escape';
  type Finding = { source: 'diff' | 'checks' | 'ci' | 'review' | 'merge' | 'deploy'; rule: string; file: string | null; line: number | null; what: string; why: string };
  type Requirement = { summary: string; criteria: string[]; assumed: string[] };
  type Change = { branch: string; sha: string; pull: number | null };
  type StageResult = { outcome: Outcome; reason: string; requirement?: Requirement; change?: Change | null; findings?: Finding[]; merged?: boolean };
  const State: StateSchema  // fields: runId, input { source: 'owner'; text: string; notes: string[] }, requirement: Requirement | null, change: Change | null, merges: number, findings: Finding[], seen: string[], rounds { builds: number; tries: number }, last: { stage: Stage; outcome: Outcome; reason: string } | null, guidance: string[], status: 'running' | 'done'
  type Run = typeof State.State;
  function fingerprint(findings: Finding[]): string;
  function advance(state: Run, stage: Stage, result: StageResult): Partial<Run>;
  function next(state: Run): Stage | 'escape' | 'end';
  function resumed(state: Run, text: string): Partial<Run>;
  ```
- `advance` always sets `last` and copies `requirement`, `change` and `findings` from the result when they are present.
- Rules `advance` and `next` implement, all decided by code:
  - `done`: gate → build, build → verify, verify → deploy, deploy → end with `status: 'done'`. `tries` resets to 0. Entering build from gate sets `builds` to 1.
  - `again`: the same stage, `tries + 1`. When `tries` would reach `MAX_STAGE_TRIES`, `last.outcome` becomes `escape` with the reason `"<stage>: <reason> (3 tries)"`.
  - `back` (verify or deploy only): to build, `builds + 1`, `tries` 0. It becomes `escape` with the reason `"limit: 3 build passes"` when `builds` is already `MAX_BUILD_PASSES`, and with `"no progress: the same findings again"` when `fingerprint(result.findings)` is in `seen`; otherwise the fingerprint is appended to `seen`.
  - `back` with `merged: true` (deploy failed after the merge): also `merges + 1` and `change: null`.
  - `red` (gate only) and `escape`: `next` returns `'escape'`.
  - `fingerprint`: SHA-256 of the findings' `source|rule|file|what` lines, sorted.
  - `resumed`: `rounds` to `{ builds: 1, tries: 0 }`, `seen` to `[]`; the text is appended to `input.notes` when `last.stage` is `gate`, otherwise to `guidance`.

- [ ] **Step 1: Write the failing tests**, one per rule above, with these names: `done moves gate to build and starts build pass 1`, `done from deploy ends the run`, `again repeats the stage and counts tries`, `the third again escapes`, `back from verify goes to build and counts a pass`, `back at pass 3 escapes with the limit reason`, `back with findings seen before escapes with no progress`, `back after a merge clears the change and counts the merge`, `red from the gate goes to escape`, `fingerprint ignores the order of findings`, `resumed resets rounds and files the text by stage`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement `src/state.ts` with `StateSchema` from `@langchain/langgraph` and Zod fields (every field a plain last-value field, no reducers) and `src/route.ts`.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `State, stage results and routing`.

### Task 3: The graph and the escape node

**Files:**
- Create: `src/graph.ts`
- Test: `test/graph.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces:
  ```ts
  type Stages = Record<Stage, (state: Run) => Promise<StageResult>>;
  function buildGraph(stages: Stages): StateGraph;   // uncompiled
  type Pause = { stage: Stage; outcome: 'red' | 'escape'; reason: string };
  ```
- Each stage node calls its stage function inside `try`/`catch`; a thrown error becomes `{ outcome: 'again', reason: <message> }`. It returns `advance(state, stage, result)`. Each stage node has one `addConditionalEdges(stage, next, pathMap)`.
- The `escape` node is the only place that calls `interrupt`: `const text = interrupt(pause)`, then `return new Command({ goto: state.last.stage, update: resumed(state, text) })`. It is added with `{ ends: ['gate', 'build', 'verify', 'deploy'] }`, has no static edge, and `interrupt` is not inside a `try`.

- [ ] **Step 1: Write the failing tests** with fake stages (scripts of `StageResult`s per stage) and `new MemorySaver()`, config `{ configurable: { thread_id }, recursionLimit: RECURSION_LIMIT }`:
  - `a green run visits gate, build, verify, deploy once and ends done`.
  - `verify sending back twice then passing ends done with 3 build passes`.
  - `verify sending back three times pauses with the limit reason` and build ran exactly 3 times.
  - `a stage that throws three times pauses, and nothing is thrown out of invoke`.
  - `a red gate pauses; resuming with text runs the gate again with the text in input.notes`.
  - `resuming an escaped verify continues at verify with guidance set and rounds reset`.
  - `deploy sending back after a merge runs build again with change null`.
  - The pause is read as `result.__interrupt__[0].value` and equals `{ stage, outcome, reason }`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement `buildGraph`.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `The graph and the escape node`.

### Task 4: Workspace and the trusted apply

**Files:**
- Create: `src/workspace.ts`
- Test: `test/workspace.test.ts` (temporary git repositories with a local bare remote)

**Interfaces:**
- Consumes: `ProjectConfig`, `Finding`.
- Produces:
  ```ts
  type Remote = { url: string; token: string };
  type Workspace = {
    dir: string;
    prepare(branch: string): Promise<void>;              // clone if absent, fetch, checkout -B <branch> origin/main, clean
    trustedConfig(): Promise<ProjectConfig>;             // git show origin/main:.factory/graph.json
    refusals(config: ProjectConfig): Promise<Finding[]>; // source 'diff'; [] when the working tree may be committed
    isEmpty(): Promise<boolean>;
    commitAndPush(message: string): Promise<string>;     // the new sha
    mergedMain(): Promise<string>;                       // fresh checkout of origin/main for deploy, returns its dir
  };
  function openWorkspace(runDir: string, remote: Remote): Workspace;
  ```
- `refusals` refuses, each as one finding with `rule: 'diff-refused'`: a path outside `writablePaths`; a path under `.factory/`, `.forgejo/`, `.github/`, `.claude/` or named `CLAUDE.md`/`AGENTS.md`; a symbolic link; a file-mode change; a file over 1 MB; a deleted or renamed file outside `writablePaths`; either token's value anywhere in the diff.
- The token reaches git only as `git -c http.extraHeader="Authorization: token <t>"` on the `clone`, `fetch` and `push` commands. Commits are authored as `factory <factory@forgejo.invalid>`. Push is `--force-with-lease`.

- [ ] **Step 1: Write the failing tests:** one per refusal above; `a change inside writablePaths has no refusals`; `trustedConfig reads main even when the working tree's .factory/graph.json differs`; `after commitAndPush the remote branch has the commit and .git/config does not contain the token`; `an error from a failed push does not contain the token`; `prepare on an existing workspace discards untracked and modified files`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement with `node:child_process` `execFile` and argument arrays.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `Workspace and the trusted apply`.

### Task 5: Containers and the project's checks

**Files:**
- Create: `src/container.ts`, `src/checks.ts`, `images/agent/Dockerfile`
- Test: `test/container.test.ts`, `test/checks.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type ContainerRequest = { name: string; image: string; workdir: string; command: string[]; env: Record<string, string>; timeoutMs: number; stdinFile?: string };
  type ContainerResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
  type RunContainer = (request: ContainerRequest) => Promise<ContainerResult>;
  function dockerArgs(request: ContainerRequest): string[];   // pure
  const runContainer: RunContainer;
  type ChecksResult = { green: boolean; findings: Finding[] };  // source 'checks', what = name, why = last 4000 characters of output
  function runChecks(workspaceDir: string, deps: { config: ProjectConfig; image: string; run: RunContainer; runId: string }): Promise<ChecksResult>;
  ```
- `dockerArgs` yields `run --rm --name <name> -v <workdir>:/work -w /work`, one `-e NAME` per env key (the value goes through the child's environment, never the argument list), the image, the command. `name` matches `^fg-[a-z0-9-]+$`. On timeout the container is stopped with `docker kill <name>` and `timedOut` is true.
- `runChecks` runs `setup` (when set) and then each check as `sh -c <command>` with an empty `env`. A failed `setup` is one finding named `setup`.
- The image: `node:24`, `git`, `npm install -g @anthropic-ai/claude-code`, a non-root user, `WORKDIR /work`.

- [ ] **Step 1: Write the failing tests:** `dockerArgs never contains an env value`; `dockerArgs refuses a name outside the pattern`; `runChecks is green when every command exits 0`; `runChecks reports each failed check with the tail of its output`; `runChecks passes no environment to the container`; `a failed setup stops before the checks`. `runChecks` is tested with a fake `RunContainer`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run typecheck`, then `docker build -t factory-graph-agent images/agent` and `docker run --rm factory-graph-agent claude --version`. Expected: tests PASS, a version printed.
- [ ] **Step 5:** Commit `Containers and the project's checks`.

### Task 6: The agent runner

**Files:**
- Create: `src/agent.ts`
- Test: `test/agent.test.ts`

**Interfaces:**
- Consumes: `RunContainer`, `Env['claudeAuth']`.
- Produces:
  ```ts
  type AgentRequest<T> = { role: 'gate' | 'build' | 'review'; prompt: string; schema: z.ZodType<T>; workspaceDir: string; tools: string[] };
  type AgentResult<T> = { ok: true; value: T } | { ok: false; reason: string };
  type RunAgent = <T>(request: AgentRequest<T>) => Promise<AgentResult<T>>;
  function makeRunAgent(deps: { run: RunContainer; image: string; auth: Env['claudeAuth']; runId: string }): RunAgent;
  ```
- The prompt is written to a file outside the workspace and fed to the container's standard input. The command is `claude -p --output-format json --json-schema <draft-7 schema> --permission-mode dontAsk --allowedTools <tools joined by ","> --tools <tools joined by ",">`. The schema comes from `z.toJSONSchema(schema, { target: 'draft-7' })`. The container's `env` is exactly `{ [auth.name]: auth.value }`.
- The reply is JSON with `is_error`, `subtype` and `structured_output`; `value` is `structured_output` parsed again with `schema`. Any other shape, `is_error: true`, a non-zero exit code or a timeout is `{ ok: false, reason }`. `reason` never contains the auth value.

- [ ] **Step 1:** In the image from Task 5 run `claude --help` and confirm the flag names above (`--json-schema`, `--permission-mode`, `--allowedTools`, `--tools`, prompt on standard input with `-p`). Where a name differs, use the CLI's and note it in the commit message.
- [ ] **Step 2: Write the failing tests** with a fake `RunContainer`: `a valid reply returns the parsed value`; `output that is not JSON is not ok`; `structured_output of the wrong shape is not ok`; `is_error is not ok`; `a timeout is not ok`; `the container env has only the Claude variable`; `a prompt with quotes, $(...) and newlines appears in no argument and is the content of the stdin file`; `a 100 000 character prompt is passed whole`; `the reason does not contain the auth value even when stderr does`.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 6:** Commit `The agent runner`.

### Task 7: The forge

**Files:**
- Create: `src/forge.ts`
- Test: `test/forge.test.ts` (a local `node:http` server as the forge)

**Interfaces:**
- Produces:
  ```ts
  type CiState = 'pending' | 'success' | 'failure';
  type Forge = {
    openPull(input: { branch: string; title: string; body: string }): Promise<number>;   // returns the open pull for the branch when one exists
    setPullBody(pull: number, body: string): Promise<void>;
    ciState(sha: string, required: string[]): Promise<{ state: CiState; failed: string[] }>;
    mergeable(pull: number): Promise<boolean>;
    merge(pull: number): Promise<{ merged: boolean; reason: string }>;
  };
  function makeForge(env: Pick<Env, 'forgeUrl' | 'forgeToken' | 'forgeRepo'>): Forge;
  ```
- Endpoints under `<forgeUrl>/api/v1/repos/<forgeRepo>`: `POST /pulls`, `GET /pulls?state=open`, `PATCH /pulls/<n>`, `GET /commits/<sha>/status`, `GET /pulls/<n>` (`mergeable`), `POST /pulls/<n>/merge` with `{"Do":"merge","delete_branch_after_merge":true}`.
- `ciState` with an empty `required` is `success`. Otherwise it is `success` only when every required context is `success`, `failure` when any is `failure` or `error`, else `pending`.
- A refused merge (HTTP 405 or 409) is `{ merged: false, reason }`, not an exception. Errors never contain the token.

- [ ] **Step 1: Write the failing tests:** one per method; `openPull returns the existing pull for the branch`; `ciState is pending while a required context is missing`; `ciState lists the failed contexts`; `a 405 on merge is merged false`; `an error for a 500 does not contain the token`; `sha is refused unless it matches ^[0-9a-f]{40}$`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement with `fetch`.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `The forge`.

### Task 8: The gate and build stages

**Files:**
- Create: `src/schemas.ts`, `src/stages/gate.ts`, `src/stages/build.ts`, `prompts/gate.md`, `prompts/build.md`
- Test: `test/stages/gate.test.ts`, `test/stages/build.test.ts`

**Interfaces:**
- Consumes: `RunAgent`, `Workspace`, `runChecks`, `Run`, `StageResult`.
- Produces:
  ```ts
  const GateReply: z.ZodType<{ verdict: 'green' | 'red'; kind: 'ready' | 'questions' | 'out-of-reach'; questions: string[]; reason: string; requirement: Requirement }>;
  const BuildReply: z.ZodType<{ summary: string }>;
  function gate(state: Run, deps: { agent: RunAgent; workspace: Workspace }): Promise<StageResult>;
  function build(state: Run, deps: { agent: RunAgent; workspace: Workspace; checks: (dir: string, config: ProjectConfig) => Promise<ChecksResult> }): Promise<StageResult>;
  function branchName(state: Run): string;   // factory/<runId>-<merges + 1>
  ```
- The prompts start from the core's `factory/spec/prompt.md`, `factory/implement/prompt.md` and `factory/fix/prompt.md`, with every mention of issues, labels and comments removed.
- `gate`: `workspace.prepare(branchName)`, then the agent with tools `Read,Glob,Grep`. The prompt carries `input.text`, `input.notes`, and the trusted config's `outOfReach` and `writablePaths`. Green → `done` with `requirement`. Red → `red`, with the reason being the questions joined by newlines, or `reason`. A red verdict with no question and no reason, or a green one with empty `criteria`, is `again`. An agent that is not ok is `again`.
- `build`, in order: `workspace.prepare(branchName)` only when `change` is null or the findings include `source: 'merge'`; the agent with tools `Read,Glob,Grep,Edit,Write,Bash`, the prompt carrying the requirement, the findings, the guidance, `writablePaths` and the check names; agent not ok → `again`; `refusals` not empty → `again` with those findings; `isEmpty` → `again` with the reason `"no change"`; checks not green → `again` with the checks' findings; otherwise `commitAndPush` and `done` with `change: { branch, sha, pull: state.change?.pull ?? null }` and `findings: []`.

- [ ] **Step 1: Write the failing tests** with fake deps. Gate: `green returns done with the requirement`; `questions return red with the questions as the reason`; `out-of-reach returns red with the reason`; `green without criteria is again`; `an agent that is not ok is again`; `the prompt contains the notes and the config's outOfReach`. Build: `a clean pass returns done with the pushed sha`; `refusals return again and nothing is pushed`; `an empty diff is again`; `red checks return again with the check findings and nothing is pushed`; `a second pass does not prepare the workspace again`; `a merge finding prepares the workspace again`; `the prompt on a later pass contains the findings and the guidance`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `The gate and build stages`.

### Task 9: The verify stage

**Files:**
- Create: `src/stages/verify.ts`, `prompts/review.md`, `prompts/rubric.md`
- Modify: `src/schemas.ts`
- Test: `test/stages/verify.test.ts`

**Interfaces:**
- Consumes: `Forge`, `RunAgent`, `Workspace`.
- Produces:
  ```ts
  const ReviewReply: z.ZodType<{ reviewed: boolean; summary: string; findings: { severity: 'critical' | 'major'; rule: 'data-loss' | 'security' | 'cannot-start' | 'opposite-of-spec' | 'wrong-main-path' | 'criterion-not-met' | 'no-test' | 'unhandled-error' | 'project-rule'; file: string; line: number | null; what: string; why: string }[] }>;
  function verify(state: Run, deps: { forge: Forge; agent: RunAgent; workspace: Workspace; sleep: (ms: number) => Promise<void>; now: () => number }): Promise<StageResult>;
  function pullBody(state: Run, review: string | null): string;
  ```
- `prompts/rubric.md` and `prompts/review.md` start from the core's `factory/review/rubric.md` and `factory/review/prompt.md`. The review prompt carries the requirement, not anything the build agent wrote about its own work.
- `verify`: `openPull` (title = `requirement.summary`, body = `pullBody(state, null)`); then, started together, the CI wait (`ciState` every `CI_POLL_MS` until not pending or `CI_TIMEOUT_MS`) and the review agent (tools `Read,Glob,Grep`). The decision, by code: the CI timed out → `again`; the review agent not ok or `reviewed: false` → `again`; CI `failure` → findings with `source: 'ci'`, `what` = the context; review findings → `source: 'review'`. Any finding → `back` with all of them. None → `setPullBody(pull, pullBody(state, summary))` and `done`. The result's `change` carries the pull number.

- [ ] **Step 1: Write the failing tests:** `green CI and no findings is done and the pull body gets the review summary`; `a failed CI context is back with a ci finding`; `review findings are back with review findings`; `a failed CI and review findings come back together`; `reviewed false is again`; `the CI wait times out as again`; `the review prompt contains every criterion and not the build summary`; `the CI wait and the review start before either finishes`; `no required checks means no polling`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `The verify stage`.

### Task 10: The deploy stage

**Files:**
- Create: `src/stages/deploy.ts`, `src/shell.ts`
- Test: `test/stages/deploy.test.ts`, `test/shell.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type ShellResult = { exitCode: number; output: string; timedOut: boolean };
  type RunShell = (command: string, options: { cwd: string; timeoutMs: number }) => Promise<ShellResult>;
  const runShell: RunShell;   // sh -c, with FORGE_TOKEN, CLAUDE_CODE_OAUTH_TOKEN and ANTHROPIC_API_KEY removed from the environment
  function deploy(state: Run, deps: { forge: Forge; workspace: Workspace; shell: RunShell; health: (url: string) => Promise<boolean>; sleep: (ms: number) => Promise<void>; now: () => number }): Promise<StageResult>;
  ```
- `deploy`, in order: not `mergeable` → `back` with one finding `source: 'merge'`, `merged` unset; `merge` refused → `again` with the forge's reason; then `workspace.mergedMain()` and `deploy.command` there with `DEPLOY_TIMEOUT_MS`; then, when `healthUrl` is set, poll it every 2 s for up to `HEALTH_TIMEOUT_S`. A failed command or health check runs `deploy.rollback` when set, and is `back` with `merged: true` and one finding `source: 'deploy'` whose `what` is `"deploy command failed"` or `"health check failed"` and whose `why` is the last 4000 characters of output followed by `previous version restored: yes`, `no` or `not configured`. Success → `done`.

- [ ] **Step 1: Write the failing tests:** `a green deploy is done`; `a pull that is not mergeable is back with a merge finding and no merge call`; `a refused merge is again`; `a failed command is back with merged true and runs the rollback`; `a failed health check is back and says whether the rollback succeeded`; `no rollback configured is reported as not configured`; `no healthUrl skips the health check`; `runShell's child does not see FORGE_TOKEN`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `The deploy stage`.

### Task 11: The command line and the README

**Files:**
- Create: `src/cli.ts`, `src/runs.ts`, `README.md`
- Modify: `package.json` (`bin: { "factory-graph": "dist/cli.js" }`)
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  ```ts
  function newRunId(): string;                        // 12 characters of [a-z0-9]
  function main(argv: string[], deps: { stages: (runId: string) => Stages; dataDir: string; print: (line: string) => void }): Promise<number>;   // the exit code
  ```
- Commands: `submit <text>` starts a run and stays in the foreground until it ends or pauses; `status` lists every run (id, `status`, the stage and reason of `last`, whether it is paused); `status <id>` adds the requirement, the findings and the pull number; `resume <id> <text>` continues a paused run.
- A run's files: `<dataDir>/runs/<id>/checkpoints.sqlite` (`SqliteSaver.fromConnString`), `<dataDir>/runs/<id>/repo`, `<dataDir>/runs/<id>/prompts`. The thread id is the run id. `<id>` is refused unless it matches `^[a-z0-9]{12}$`.
- Exit codes: 0 done, 2 paused, 1 a usage or configuration error.
- `submit` and `resume` print one line per stage result as it happens: `<stage> <outcome>: <reason>`.
- The README: what it is and the graph (from the spec); setup (the agent image, `.env`, `.factory/graph.json` with every key, a forge token for a bot user with write access, branch protection on `main` with the required checks and the bot allowed to merge); the three commands; the limits; what the prototype does not do (one input source, no egress proxy for the agent container, no queue between parallel runs).

- [ ] **Step 1: Write the failing tests** with fake stages and a temporary `dataDir`: `submit runs to done and exits 0`; `submit that pauses exits 2 and status shows the run as paused with the reason`; `resume in a new main call, as a new process would, continues at the escaped stage and ends done`; `resume of a run that is not paused exits 1`; `an id with a slash is refused`; `two runs have separate folders and both appear in status`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The real `stages` wiring (the deps from Tasks 4 to 10 bound to the run's folder and the environment) is the default when `deps.stages` is not given.
- [ ] **Step 4:** `npm test && npm run typecheck && npm run build`. Expected: PASS.
- [ ] **Step 5:** Commit `The command line and the README`.

### Task 12: A trial on a real repository

Starts only on the owner's word: it creates a repository on the owner's forge, uses a forge token and the Claude token, and merges and deploys for real.

- [ ] **Step 1:** Confirm with the owner: the forge repository to create (a throwaway, for example `factory-graph-trial`), which bot user's token to use, and the deploy target (proposed: a container on the owner's own machine, `docker compose up -d --build`, health on `http://127.0.0.1:8080/health`).
- [ ] **Step 2:** Create the trial repository with a small Node app, its CI workflow, `.factory/graph.json`, and branch protection on `main`.
- [ ] **Step 3:** `factory-graph submit "<a small feature>"`. Expected: the four stages print `done`, the pull request is merged, the health check passes.
- [ ] **Step 4:** Submit an input that is out of reach ("point the domain at a new server"). Expected: the gate is `red` with the reason; exit code 2.
- [ ] **Step 5:** Submit an input whose review must fail once (a criterion the first pass is likely to miss). Expected: verify `back`, a second build pass, then `done`.
- [ ] **Step 6:** Break the deploy command in the trial repository's config by hand, submit, and expect `deploy back` with `merged true`, then an escape after the limit; fix the config; `resume` with guidance; expect `done`.
- [ ] **Step 7:** Record the times of each stage for the runs above next to the measurements in the spec, and report to the owner.
