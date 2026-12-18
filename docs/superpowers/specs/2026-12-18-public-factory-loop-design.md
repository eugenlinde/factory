# A public factory-loop: design

## Intent

The loop experiment (`factory-loop`, private, local) worked: from one vision a product-owner agent (the PO) built "Küsi Statistikaametilt" on its own in about 44 hours, through the factory on Forgejo. The owner wants the loop as a public GitHub repository, `eugenlinde/factory-loop`, for two reasons:

- to use it in other projects: start a new product from a vision, with any stack the factory supports;
- to show it to others: what the loop is, how it runs, and what it built.

## Goals

- A new product starts from a vision file and one product config, with one of four stacks: `node-web`, `python-uv`, `go`, `expo` (tested as its web build).
- Nothing about Statistikaamet, OpenRouter or Estonian is in the generic code, prompts or tests. They live in the example product.
- "Küsi Statistikaametilt" is kept as the worked example: its vision, its product config, and a short account of the result (eval numbers, time, builds, what the PO decided).
- The repository holds nothing personal: no server address, no domain of the owner, no work email, no token, no internal path.
- Everything the private repo enforces today (tests for every rule, shellcheck, the PO's sandbox, the egress proxy, the limits) holds for every stack.

## Non-goals

- Working on an existing codebase. The PO always starts from an empty repository and a template.
- GitHub as the forge. Forgejo only, as today; the README says so.
- Checking the Expo app on a phone. QA tests its web build in a browser; the README says that this does not prove phone behaviour.
- Hosting the product publicly.
- Changing the private `factory-loop` repo or the running experiment. It stays as it is, the archive of the experiment.

## Anti-goals

- A public repo that only works on the owner's machine or Forgejo: a hidden dependency on the owner's Forgejo, on the owner's runners, or on core commits that are not public.
- Leaking the owner's data through history: the private repo's 95 commits mention the server address, the domain or the work email 95 times.
- A generic layer so abstract that the PO's instructions lose the concrete rules that made the experiment work.

## Constraints

- Same rules as the private repo and the core: bash with `set -euo pipefail`, input validated with a regex, no secret printed, a test for every rule, shellcheck, no code comments. Only the core's `forge.sh` talks to the forge from the factory's jobs; the PO's tools keep their own forge calls in `bin/`.
- The PO, deployer and QA assume only this of an app, for every stack: one container, listening on port 8080, data under `/data`, `GET /health` answers 200 within 120 s of starting, outbound traffic only through the proxy in `HTTPS_PROXY`/`HTTP_PROXY`.
- The factory's checks come from the core's stack packs (`stacks/<pack>/check.sh`). The loop does not reimplement them.
- The factory's jobs run on the owner's `agent` runner, in a job image that must hold each stack's toolchain (Node with corepack, `uv`, Go). The public repo says so and ships a reference job image.
- The core release: the 9 local core commits (forge issue create/close, merge at a head, `model=`, labels on issue creation, no spec for `needs-owner`, and the loop's earlier design docs) are pushed to `eugenlinde/factory` and released as a tag only after the public loop passes its tests. The public loop pins that tag. The owner approved this.

## Approaches considered

- **A. A new repository is the loop's home (chosen).** A new local folder with fresh history: the current code is copied in and made generic in place. The private repo stays untouched as the archive; all further work happens in the public one. Clean history, one place to work.
- B. Make the private repo generic and export cleaned copies to the public one. Keeps the history, but every change is made twice, the two drift, and something personal can slip into an export.
- C. Put the loop into the core repository as a folder. One public repo, but the core is small and single-purpose; Docker, the PO and the deployer would come under the core's rules and the other way round.

## Design

### Repository

- GitHub `eugenlinde/factory-loop`, public, MIT (as the core). Local folder `~/Projects/Personal/factory-loop-public`; the private folder keeps its name, so the running compose project is not disturbed.
- First commit: the generic code, the four stacks, the example. Author: the owner's name with GitHub's `noreply` address, not the work email.
- `.github/workflows/test.yml` runs the bash tests and shellcheck on GitHub, as the core's CI does.

### Layout

```
compose.yml                 the five services, as today
bin/ po/ deployer/ logwatch/ egress/ images/ report/ setup/ test/   as today, made generic
stacks/<stack>/             one folder per stack:
  app/                        the starting app (Dockerfile, /health, port 8080, one passing test)
  ci-checks.yml               the CI job's steps for this stack
  rules.md                    code rules for CLAUDE.md and the agents' prompts
  po.md                       the stack line of the PO's instructions
  compose.env                 extra environment for the app container (e.g. NODE_USE_ENV_PROXY=1)
template/                   what is the same for every product: .factory/ prompts, workflows, CLAUDE.md frame
examples/kysi-statistikaametilt/
  VISION.md  product.conf  RESULTS.md
runner/Dockerfile           reference job image with all four toolchains, jq, git, claude
```

### The product config

One file, `product.conf`, `key=value` per line, validated with a regex per key; the seed and the build refuse an unknown key or a bad value.

| Key | Example | Used for |
|---|---|---|
| `name` | `Küsi Statistikaametilt` | CLAUDE.md title, the app's title |
| `stack` | `node-web` | which `stacks/<stack>/` folder |
| `language` | `Estonian` | the PO's and the spec agent's rule for user-facing text |
| `egress` | `andmed.stat.ee openrouter.ai` | the egress proxy's allowlist, the PO's and the devops agent's view of the network |
| `app_secrets` | `OPENROUTER_API_KEY` | names in `app.env.example` and as CI secrets; the PO never sees their values |
| `app_vars` | `LLM_MODEL` | names in `app.env.example` and as CI variables |
| `eval` | `on` / `off` | adds the eval CI job, the eval-gate section of the PO's instructions and the rubric rule that protects the gold set and thresholds |
| `mcp` | `on` / `off` | gives the PO `po-mcp` journeys and the MCP inspector |

`.env` names the product folder (`PRODUCT=examples/kysi-statistikaametilt` or a path outside the repo). The seed and `docker compose build` read it.

### What is generated from it

- The egress `filter` file, one anchored regex per host, at image build time.
- `app-config/app.env.example` from `app_secrets` and `app_vars`.
- On `main` of the app repo, by the seed: `app/` from `stacks/<stack>/app/`, `CLAUDE.md` (frame + `name` + stack `rules.md` + product rules), `.factory/config` (`stacks=<pack>@app`, `writable_paths=app/`, `model=`), the prompts (frame + stack rules + language), `.forgejo/workflows/ci.yml` (fetch step + the stack's `ci-checks.yml` + the eval job when `eval=on`), the factory workflows from the core, and `VISION.md`.
- The PO's `CLAUDE.md` and `START.md` from a frame plus the stack's `po.md`, the product's `egress`, `language`, and the `eval`/`mcp` sections. Built into the `po` image, root-owned, as today.

Generation is plain bash with placeholders, no template engine. Every generated file has a test that checks it for each of the four stacks and for `eval`/`mcp` on and off.

### Stacks

All four start as the smallest app that meets the app contract and passes its pack's checks:

| Stack | Starting app | Checks (from the core pack) |
|---|---|---|
| `node-web` | today's template, made product-neutral (Vite + React, Node server, pino) | `lint test build` and `typecheck` |
| `python-uv` | a FastAPI (or similar) app run by `uv`, a JSON logger, one pytest | `lint format test` |
| `go` | `net/http`, `log/slog` JSON logger, one test | `test build` |
| `expo` | an Expo app exported with `expo export --platform web`, served by a small static server that also answers `/health` | `types lint format test` |

Every stack's app logs errors as one JSON line with `"level":"error"`, because `logwatch` reads that.

### Personal data

- No owner-specific value anywhere: `FORGE_URL`, `APP_REPO`, runner labels and tokens come only from `.env`, and the examples use `git.example.com`.
- The test suite gets a rule: it fails on an IPv4 address other than loopback and documentation ranges, and on an email that is not `noreply`; locally it also fails on every pattern in a git-ignored `.private-patterns` file (the owner's domains), so the owner's domains are never written into the repository itself.
- `RESULTS.md` is written fresh from the journal and the eval; the journal itself is not copied in.

### Order of work

1. Copy the code into the new folder, fresh `git init`.
2. Product config and generation, with `node-web` and the example, until the existing test suite passes against the generated files.
3. The other three stacks, each with its starting app checked by its core pack and its container answering `/health`.
4. The reference job image, the README, `RESULTS.md`, the personal-data rule.
5. Before the release: all tests, shellcheck, `packs.sh` for every pack in the core; each stack's app built and started once locally.
6. With the tests green: push the core's commits, release the tag, pin it in the loop, create the GitHub repo and push.

## Decisions after the builder check (designer's calls)

1. **Where the core comes from.** The public loop drops the experiment's `factory-core` branch. A user adopts the core as its README says: a mirror of `eugenlinde/factory` on their Forgejo that the `factory` bot can read. `.env` gains `CORE_REPO` (that mirror) and `CORE_REF` (a release tag or a full commit). The seed no longer needs a local core checkout and no longer pushes a core branch; the workflows and `fetch-core.sh` use `CORE_REPO`. The README's setup gains the mirror step.
2. **CI of the public repo.** Locally, the tests run against the local core checkout (`CORE=`). The GitHub `test.yml` checks out `eugenlinde/factory` at the tag pinned in the repo. Order in step 6: push the core's commits and release the tag first, then pin it, then create and push the loop repo, so its first CI run is green.
3. **`eval=on` on every stack.** A stack-neutral contract: the eval lives under `app/eval/` (gold set and `thresholds.json`), and each stack folder names its gate command in `stacks/<stack>/eval-gate` (one line, e.g. `npm run eval:gate`, `uv run python -m eval.gate`, `go run ./cmd/evalgate`, and for `expo` an npm script). The CI eval job, the PO's eval section and the rubric rule are written against the contract, not npm. The starting apps carry no eval; the PO has the factory build it when the vision asks for one, as in the experiment. Tests cover the 4 stacks × `eval` on/off; `mcp` on/off is tested on one stack, since it does not touch stack files.
4. **Generic frames.** Written by hand from the experiment's files: every rule that is about how the loop works (the PO's loop, limits, trust, journal, QA, the app contract, logging as JSON error lines, secrets only from the environment, data under `/data`, no comments in code) stays in the frame; every rule about the product (Statistikaamet, OpenRouter, Estonian, the health topic) moves to the example. A product may add `rules.md` beside its `product.conf`, appended to `CLAUDE.md` and the agents' prompts.
5. **The product folder at build time.** `setup/prepare.sh` reads `PRODUCT` (any path, inside or outside the repo), validates `product.conf`, and writes every generated file into `build/` (git-ignored) inside the repo. The Docker builds and the seed read only `build/`. The `po` image keeps its current hardening; only the files copied into it come from `build/`.
6. **The PO per stack.** `po.md` gives the PO the stack's facts: what CI checks run (from the pack), how the app is started, and for `expo` that QA sees the web build only. The app contract is unchanged for `expo`: the static server listens on 8080 and answers `/health`. With `mcp=off` the PO's instructions have no MCP journeys and `po-mcp` refuses to run.
7. **Proxy per stack.** The app's internal network is what blocks traffic; every stack only needs to honour the proxy variables to reach the allowed hosts. `compose.env` sets the stack's extra variable when it has one (`NODE_USE_ENV_PROXY=1` for `node-web`); Python's `httpx`/`requests` and Go's `net/http` read `HTTPS_PROXY` already. A config test per stack is enough; the existing egress test stays.
8. **Local acceptance per stack.** `test/stacks.sh` (skipped when Docker is missing): for each stack, run its core pack's checks on the starting app, build its image, start it, `GET /health` must answer 200 within 120 s. The JSON error-line rule is checked by each starting app's own unit test of its logger.

## Left to the builder

- The exact placeholder scheme and how frames and stack parts are joined.
- The starting apps' libraries within each stack, as long as they meet the app contract and their pack's checks.
- How the tests are split across files.
- Wording of the README, which leads with what the loop is, then a short account of the example, then setup.

## Open for the owner

- Whether to run one real end-to-end loop on a new stack before the release. It costs Claude usage and hours; without it, the new stacks are proven only by their checks and a local start.
