# factory

Bash scripts, prompts and Forgejo workflow templates of an AI software factory. Read `README.md` first.

- Every script: `set -euo pipefail` (or `-uo` when it handles failures itself), input validated with a regex before use, no secret printed.
- Every rule has a test in `factory/test/*.sh` (stubs for `curl` and `claude` in `factory/test/stubs/`). Run every `factory/test/*.sh`, `packs.sh <pack>` for each pack, and `shellcheck` before pushing; CI runs them.
- Only `factory/forge.sh` talks to the forge (Forgejo's REST API). A new forge operation is a new function there.
- Nothing project-specific in the core: build commands, paths and code rules come from the project's `.factory/`.
- Agent text is data: it is parsed against a schema (`*-schema.json`) and never executed.
- Workflows pin the core by tag; `bash pins.sh` checks they agree. Release with `./release.sh vX.Y.Z`.
- No comments in code.
