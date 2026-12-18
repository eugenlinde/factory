# A graph factory: design

Status: draft from a design conversation on 2026-12-18. Nothing is built. Items the owner has not confirmed are listed under "Open decisions".

## Intent

Today the factory's workflow is a graph that nobody wrote down as one: its nodes are Forgejo workflows, its edges are labels and events, its state is spread over issues, labels and pull requests. It works, but:

- it feels slow. Measured (see "Measured"), the time is not in the runners: most of it is waiting for an approval, and the rest is the agents' and the CI's own work;
- the label system is complicated and is the part the owner likes least;
- the owner does not use the forge as a place to work. In practice the owner gives Claude Desktop an input, it opens the issue, and everything after that is automatic.

The owner wants the factory as one explicit graph that runs in one process: an input goes in, a merged and deployed change comes out, and a human takes part only when the graph asks.

## Goals

- The whole workflow is one graph in code: readable in one place, testable as a whole, runnable without a forge on the owner's machine.
- Three stages, **build**, **verify**, **deploy**, in one major loop.
- An input is not an issue. It can come from the owner, from an error log, or from another agent, and the graph sees one shape for all of them.
- Several inputs can be in work at once, and one run can do work in parallel.
- A run that cannot go on pauses with its state saved and can be resumed from the same place.
- Verify is independent of build: build does not decide what it is judged by.

## Non-goals (first version)

- More than one input source. The first version takes the owner's input only.
- A spending limit of its own. The provider's limits (Claude, OpenRouter) stop a run; the factory does not count cost.
- A user interface. The owner talks to the factory through Claude Desktop.
- Changing the current bash core. This is a new core, built as a separate prototype and compared on the same inputs.

## Anti-goals

- An agent that decides whether its own work passed.
- An agent process that holds the right to merge.
- A loop with no limit and no way out.
- Two places that both claim to hold the state of a run.

## Constraints

- The rules that made the current factory safe carry over: agent text is data, parsed against a schema and never executed; no secret reaches a process that runs an agent; every rule has a test.
- The deterministic checks (unit, feature and end-to-end tests, lint) run somewhere the build agent cannot change.
- Nothing project-specific in the core: commands, paths and code rules come from the project.

## Approaches considered

- **A. One graph in one process, the forge only as git remote and merge gate (chosen direction).** Removes the labels and makes the graph explicit. It does not make one run noticeably faster: the per-step runner overhead it removes is seconds. Costs a long-running service, a database for the state, and a sandbox the forge's jobs gave for free.
- B. Keep the forge as the engine and only write the graph down (states and allowed transitions in one file, checked by a test). Cheapest, keeps the audit trail, does not remove the labels.
- C. A hybrid: issue, approval and merge stay on the forge; the build-verify loop moves into one job. Keeps the labels and, by the measurement, gains little time.

What the measurement changes: the speed comes from the automatic gate (no waiting for an approval), from more runs in parallel, and from running the CI and the review side by side. None of these needs a new engine. The case for the graph is the labels and a workflow that is written down in one place.

On the engine: LangGraph is the working assumption. It gives shared state, checkpoints, pause and resume, parallel branches and subgraphs ready-made, and it pays off further if more workflows later share the same tools and state. The plain alternative is ordinary code around Claude Agent SDK calls: enough for a linear flow with two loops, but resume and parallel branches would be written by hand.

## Design

### The graph

```
input → GATE ──green──→ BUILD → VERIFY → DEPLOY → done
          |               ↑        |        |
         red              └─ back ─┘        |
          ↓               └──── back ───────┘
       to the source

every stage can also end in: ESCAPE (pause, state kept, a human resumes)
```

### State

One state object per run. Every node reads and writes it; nothing is passed through files, comments or labels.

- `input`: the source, the text, attachments.
- `requirement`: the sharpened requirement with its acceptance criteria. Written once by the gate, then frozen.
- `change`: the branch and the diff of the current attempt.
- `findings`: what verify or deploy sent back: failed checks, review findings, what failed on deploy and whether the previous version was restored.
- `rounds`: counters, per stage and for the major loop.
- `outcome`: where the run stands, and the reason when it escaped.

### The gate

One node before the loop. It answers two questions about an input:

1. Is it precise enough to build from?
2. Is it something the factory can do at all, that is, a change to this repository's code, and not something outside it (infrastructure, secrets, DNS, third-party accounts, manual data fixes)?

- **Green:** the gate writes the frozen requirement with acceptance criteria into the state. Build and verify both read it.
- **Red:** the gate returns the reason to the source: the questions it needs answered, or what is out of the factory's reach.

The gate and the sharpening of the requirement are one step. This is what the current spec agent does (`spec-ready` or `needs-info`), with an automatic decision in place of the owner's approval.

The gate is one pass, not a loop. Its decision is schema-validated output, so code decides the edge. It is an agent and will sometimes be wrong: a false green is caught later, more expensively, by build's escape. It is a cheap filter, not a guarantee.

### Build

Turns the requirement into a change: code and its tests. On a later round it reads `findings` and repairs them; it does not start over.

Build may run the project's deterministic checks itself before handing over, so that a typo does not cost a whole round. Build is ready when those checks are green, not when the agent says so.

### Verify

Its own system. Build knows nothing about how it works. It decides whether the change meets the requirement, from two parts:

- **Deterministic:** the pipeline: unit tests, feature tests, end-to-end tests where needed, lint.
- **Agent review:** a reviewer with its own context and a fixed rubric, run after the deterministic part is green.

Verify reads the requirement from the state, not from build. If it does not pass the change, its findings go into the state and the flow goes back to build.

The pass or fail decision is made by code over the review's schema-validated output, as the current gate script does.

### Deploy

Merges and gets the change live. If it fails, it writes what failed into the state and the flow goes back to build.

What comes out of a live deploy (errors, feedback) is input for a later run.

### Stage outcomes

Every stage ends in one of:

| Outcome | Meaning |
|---|---|
| done | hand over to the next stage |
| again | one more round inside the same stage |
| escape | pause, keep the state and the reason, hand to a human |

Verify and deploy have a fourth: **back**, to build, with findings.

"Again" means different things. In build it is real work: write, run the checks, repair. In verify and deploy it is only for passing failures (a broken test runner, review output that fails its schema, a network error).

### Limits and escape

- The major loop (verify back to build) runs at most 3 times. Then escape.
- Every stage can call escape.
- Escape is a pause, not an end. The state is saved, a human can add guidance, and the run resumes from the same place.
- Reaching the provider's limit is an escape, not a crash: the state stays and the run resumes when the limit is back.

### What stays of the forge

- The git remote.
- Branch protection and one CI workflow: merge only on green checks, a rule the agent cannot change.
- The pull request as the trail: the requirement and a summary of the reviews in its description.

Labels, the issue as input, the queue and the per-step workflows go away.

### Security boundaries

- The orchestrator holds the forge token. An agent node runs in a separate process without it.
- Each run works on its own clean copy of the repository in its own container.
- The reviewer does not share a context with the builder.

## Decided for the prototype

By the owner, on 2026-12-18:

- **The engine is LangGraph.js, in TypeScript.**
- **A new repository**, apart from this one. This repository's rules (bash only, shellcheck) do not fit the new code.
- **The whole loop in the first version**: gate, build, verify, deploy and the edges back, ending in a merged and deployed change.

What follows from the last one: the current factory's rule "No merge, no deploy" ends here. The graph merges and deploys, so the token boundary and the branch protection carry the weight that the owner's own merge carried before.

## Open decisions

Proposed in the conversation, not confirmed by the owner:

- **How the owner's input comes in.** Proposed: an MCP server with three tools (submit, status, answer a question), so that Claude Desktop is the interface.
- **Where the work items live.** Proposed: a table in the same database as the checkpoints.
- **Where the factory's reach is written down.** Proposed: a file in the project that lists what is in (code, tests, migrations) and what is out, read by the gate.
- **Whether the owner can override a red gate.**
- **When the gate says red.** Proposed: only when the ambiguity changes what gets built; for smaller gaps it makes an assumption and writes it into the requirement.
- **Limits inside a stage**, and whether "the CI is red" and "the reviewer found something" count separately.
- **Escape on no progress.** Proposed: escape at once when verify returns the same findings twice in a row.
- **Conflicts with `main`.** With parallel runs they become frequent; proposed as an explicit edge back to build.
- **Trust per source**, before a second source is added. An error log is untrusted text: whoever can cause an error writes part of the prompt. Each source needs a rule for how far it goes on its own.
- **The self-feeding loop.** A deploy that causes an error that becomes an input needs a rule, for example: the same error after two attempts goes to a human.
- **Tools.** Proposed: internal tools, databases and APIs are MCP servers, so they work with any engine.
- **How this relates to `factory-loop`,** which already has a product-owner agent, a deployer and a log watcher around the current core.

## Measured

From the forge's run history of the loop experiment's product (`kysi-statistikaametilt`): 33 merged factory pull requests, from the issue to the merge.

| Phase | Median | Share of all time |
|---|---|---|
| Issue → spec ready | 1.0 min | 1% |
| Spec ready → `approved` | 2.3 min | 68% |
| `approved` → pull request opened | 0.1 min | 4% |
| Pull request opened → review passed | 4.7 min | 15% |
| Review passed → merged | 0.4 min | 12% |
| Issue → merged | 11.6 min | 100% |

- **Waiting for the approver is 80% of the time**: the `approved` label on the spec and the merge at the end. The medians are small; a few issues that waited for hours make the share.
- **Nothing waits for a runner.** Between the pull request opening and the review passing, some job is running 94% of the time. With no job running: 6%, a median of 6 seconds per pull request. A run starts a median of 1 to 2 seconds after it is created.
- **The pipeline's time is agent work and CI.** Agent jobs are 61% of it (the implementation agent: median 135 s, 90th percentile 346 s); CI jobs sum to 40%.
- **The one measurable overhead is polling.** The review starts a median of 16 s after the CI ends (90th percentile 31 s).
- **Few fix rounds.** 30 of 33 passed in the first round, 2 in the second, 1 in the third.

Limits of the measurement:

- The approver was mostly the loop's product-owner agent, not a person. The waiting is its work (reading the spec, trying the change), not a human's delay.
- Setup time inside a job (checkout, fetching the core) was not read from the logs. A skipped job takes about 1 s and the whole gate job 5 s, so it is probably a few seconds per job.
- Two merged pull requests were left out: no `review-passed` label, or no link to an issue.

## Measured: the prototype's trial

Four real runs of the prototype (`factory-graph`) on 2026-12-18 against a throwaway repository on the forge: a small Node app with no dependencies, one required CI check, deploy by `docker compose up -d --build` on the machine that ran the factory. Seconds from `submit`, one run each.

| Run | Gate | Build | Verify | Deploy | Total | Result |
|---|---|---|---|---|---|---|
| A new endpoint with a test | 19 | 13 | 11 | 12 | 55 | done, pull request merged, endpoint live |
| An input out of reach (DNS, a new server) | 4 | | | | 4 | gate red with the reason, exit code 2 |
| An endpoint with five criteria | 18 | 23 | 10 | 7 | 58 | done in the first pass |
| A new endpoint while the deploy command was broken | 11 | 15 | 10 | 1 | 57 | deploy failed after the merge, paused |
| The same run resumed after the command was fixed | | 6 | | 7 | 13 | done, endpoint live |

- **Issue to merged and deployed in under a minute**, against a median of 11.6 minutes for the label-driven loop. The two are not the same measurement: the trial app is far smaller, there is no approver, and verify's CI is one job of a few seconds.
- **Verify is about 10 s** with CI and the review running side by side; CI state is polled every 10 s, so that is the floor.
- **The review loop was not exercised.** The run meant to fail its first review passed it. Verify sending a run back to build is covered only by tests.
- **The trial found a defect the tests had not.** When a deploy fails after the merge and the code has nothing to fix, build answered "no change" until the run paused, and a resume could not reach deploy. Build now answers `done` without a change when merged work is undeployed, and the run goes straight to deploy. The resume in the table is with that fix.
- Not tried: a second build pass, a merge conflict, a CI failure, a run with a moved `main`, a project with dependencies to install, a rollback command.
