# A public factory-loop: design

## Intent

The loop experiment (`factory-loop`, private, local) worked: from one vision a product-owner agent (the PO) built a product on its own in about 44 hours, through the factory on Forgejo. The owner wants the loop as a public GitHub repository, `eugenlinde/factory-loop`:

- to use it in later projects: one copy of the loop builds one product from its vision;
- to show it to others.

The first release is a minimum: the basic setup that works, documented well. Later projects add what they need.

## Goals

- Someone, a developer or an AI agent, who has never seen the loop can read the README and the repository's `CLAUDE.md` and know what it is, how it runs, what to fill in and where to start.
- A product needs only `VISION.md` and `.env` (plus `app-config/app.env` for the app's own secrets). The vision is the only product input: goals, user-facing language, the outside services the app uses.
- One stack, `node-web`, in `stacks/node-web/`, laid out so a later stack is another folder.
- The core comes from the public `github.com/eugenlinde/factory`, at a release tag. A reader sees where it comes from.
- Nothing personal in the repository: no server address, no owner domain, no work email, no token, no internal path.
- The private repo's guarantees stay: a test for every rule, shellcheck, the PO's sandbox, the egress proxy, the limits.

## Non-goals (first release)

- Other stacks (`python-uv`, `go`, `expo`). The layout is ready for them; they come with the project that needs them.
- The eval gate, the MCP inspector (`po-mcp`) and any product-specific section of the PO's instructions.
- A worked example in the repository. The Statistikaamet product stays in the private archive.
- GitHub as the forge: Forgejo only, as today.
- An existing codebase as the start: the PO always starts from an empty repository and the stack's starting app.
- Changing the private `factory-loop` repo or the running experiment.

## Anti-goals

- A loop that works only with the owner's Forgejo, runners or unpublished core commits.
- Leaking the owner's data through history or through tokens sent to the wrong host.
- Instructions so generic that the PO loses the concrete rules that made the experiment work.

## Constraints

- The rules of the private repo and the core: bash with `set -euo pipefail`, input validated with a regex, no secret printed, a test for every rule, shellcheck, no code comments.
- The app contract the PO, deployer and QA rely on: one container on port 8080, data under `/data`, `GET /health` answers 200 within 120 s of starting, outbound traffic only through the proxy, errors logged as one JSON line with `"level":"error"`.
- The factory's checks come from the core's `node-web` pack.
- The factory's jobs run on the user's `agent` and `host` runners, in a job image with Node, as the core's README says.
- The core is released only after the loop's tests pass with it; the owner approved pushing the 9 local core commits as part of that release.

## Approaches considered

- **A. A new repository is the loop's home (chosen).** Fresh history; the current code is copied in and made generic in place; the private repo stays as the archive.
- B. Make the private repo generic and export cleaned copies. Every change twice, drift, risk of leaking.
- C. The loop as a folder of the core repository. Mixes two tools with different rules.

## Design

### Repository

- GitHub `eugenlinde/factory-loop`, public, MIT. Local folder `~/Projects/Personal/factory-loop-public`; the private folder keeps its name, so the running compose project is not disturbed.
- Fresh history, starting with one commit. Author: the owner's name with the GitHub `noreply` address (as in the core).
- `.github/workflows/test.yml` runs the tests and shellcheck, with the core checked out at the pinned tag.

### Layout

```
README.md              what the loop is, how it runs, setup from zero, what to change for a new stack
CLAUDE.md              for an agent working on the loop itself: layout, rules, how to test
VISION.example.md      the shape of a vision: what the PO reads from it
.env.example           every setting, each with one line on what it is
compose.yml            po, deployer, logwatch, egress, gateway
bin/ po/ deployer/ logwatch/ egress/ images/ report/ setup/ test/
stacks/node-web/
  app/                 the starting app, product-neutral
  rules.md             code rules for this stack, put into the app repo's CLAUDE.md and the agents' prompts
  ci.yml               the CI workflow for this stack
  compose.env          extra environment for the app container (NODE_USE_ENV_PROXY=1)
template/              what every app repo gets, whatever the stack: CLAUDE.md frame, .factory/ config and prompts
```

### Settings

All in `.env`, validated by regex where they are read:

- `FORGE_URL`, `APP_REPO`, `PO_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`: as today.
- `CORE_URL`: default `https://github.com/eugenlinde/factory`. `CORE_REF`: a release tag or a full commit.
- `STACK`: `node-web`, the only value the first release accepts.
- `EGRESS_HOSTS`: the hosts the app may reach, separated by spaces; the egress filter is built from it. The vision says which services the app uses; the owner writes their hosts here and their keys into `app-config/app.env` and the app repo's CI secrets.

### What changes from the private repo

- **PO instructions** (`po/CLAUDE.md`, `START.md`, `qa`, `devops`): Statistikaamet, OpenRouter, Estonian, the eval gate and MCP journeys come out. The language and outside services come from `VISION.md`; the stack line comes from `stacks/<stack>/`; the allowed hosts from `EGRESS_HOSTS`. Everything about how the loop works stays as written.
- **`po-mcp`** and the MCP inspector leave the `po` image.
- **Seed**: pushes two branches, `main` (the stack's starting app, `template/`, the stack's `ci.yml` and rules, the core's factory workflows with `CORE_URL` and `CORE_REF` set, `VISION.md`) and `journal`. No `factory-core` branch, no local core checkout needed.
- **Images** fetch the core from `CORE_URL` at `CORE_REF`, without a token.
- **Personal-data test**: fails on an IPv4 address other than loopback and documentation ranges, and on an email that is not `noreply`; locally it also fails on each pattern in a git-ignored `.private-patterns` file, so the owner's own domains are never written into the repository.

### Core change (goes into the same core release)

Today the core's workflow templates fetch the core from the same Forgejo, `$GITHUB_SERVER_URL/$CORE_REPO`, and send `FACTORY_TOKEN` with the request. Fetching from GitHub that way would send the token to GitHub. The templates gain `CORE_URL`: when set, the core is fetched from that full URL with no token; without it, as today. Tests in the core cover both, including that no token header is sent to `CORE_URL`.

### Order of work

1. Core: `CORE_URL` in the workflow templates, with tests. All core tests, `packs.sh node-web`, shellcheck, `pins.sh`.
2. New folder, fresh `git init`, the private repo's code copied in.
3. Make it generic as above; rewrite the README and `CLAUDE.md`; add the personal-data test.
4. All loop tests and shellcheck against the local core; the starting app passes the `node-web` pack's checks, and its container starts and answers `/health`.
5. Push the core's commits, release the tag, pin it in the loop; create the GitHub repo and push. Its first CI run must be green.

## Left to the builder

- How the stack's parts are joined into the app repo's files during the seed.
- Wording of the README and `CLAUDE.md`, as long as a newcomer can start from zero.
- How the tests are split.

## Not done before the release

No full loop run with the generic instructions. The stack is the one the experiment proved; the first real project on the public loop is its end-to-end test.
