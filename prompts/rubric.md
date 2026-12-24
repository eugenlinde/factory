# Severity rubric

Report a finding only when it breaks one of the rules below. Name the rule by its id; the severity follows from the rule. Anything else is not reported: no style, no naming, no nice-to-haves, no "consider".

The words in brackets are examples of a rule, not its limits.

## critical

| Rule id | The change... |
|---|---|
| `data-loss` | loses or corrupts stored data |
| `security` | opens a security hole (authentication can be bypassed, one user can read or change another user's data, a secret is in the code or in the logs, input from outside reaches a query, a command or a file path unchecked) |
| `cannot-start` | stops the application from starting, or contains a database migration that cannot run |
| `opposite-of-spec` | does the opposite of what the requirement asks |

## major

| Rule id | The change... |
|---|---|
| `wrong-main-path` | behaves wrongly on the main path of the feature |
| `criterion-not-met` | leaves an acceptance criterion of the requirement unmet |
| `no-test` | adds new behaviour without a test that exercises it; a test that cannot fail counts as no test. Applies to application code and to scripts that have their own tests, not to workflows, configuration or documents |
| `unhandled-error` | does not handle an error case that will happen in normal use (a crash, a server error, lost input) |
| `project-rule` | breaks a hard rule of the project about the code itself, as written in the project's instruction files such as `CLAUDE.md` (a secret in git, a user's data written into a log line or an error report); rules about how people work do not count |
