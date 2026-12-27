# factory

A software factory (gate, build, verify, deploy) run as one LangGraph.js graph. TypeScript, ES modules, Node 22 or newer.

- Strict TypeScript. `npm test` (vitest) and `npm run typecheck` pass before every commit.
- Every rule has a test.
- No comments in code. A function takes at most 3 positional arguments; beyond that the last is an options object with destructured defaults. No chained call passed inline as an argument; assign it to a named const first. A `return` returns a named variable.
- Agent text is data: every agent reply is parsed against a Zod schema and never executed.
- No secret is printed, logged, written into a workspace, or passed to a container that runs an agent, except the Claude token to the agent container.
- Every value from the environment or the command line is validated with a regex or a Zod schema before use.
- Processes start with an argument array, never a shell string, except the project's own `setup`, check, `deploy.command` and `deploy.rollback` commands, which run as `sh -c <command>`.
- Nothing personal in the repository: no server address, owner domain, email or token.
- Limits live as constants in `src/limits.ts`.
- CI (`.github/workflows/ci.yml`) runs the typecheck, the tests and the build on every push and pull request.
- The Bash factory of `v0.5.0` and older is not on `main`; projects pinned to those tags keep working. Do not bring it back.
