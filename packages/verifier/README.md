# Factory Verifier

Verifier selects and runs checks declared in `.factory/verifier.toml`. The core
requires Python 3.11+ and Git and uses only the Python standard library.

Its tests, and actionlint on its workflows, run with `npm test` from the Factory root.

The core supports `plan --base <sha> --head <sha>`, `plan --all`, `run <check>`
and `run --all`. With no command, it runs `preflight`: all checks except those with
`local = false`, regardless of trigger paths. Preflight installs the shared pre-push
hook and saves passing checks by tree SHA under the common Git directory, only
while the worktree is clean and HEAD is unchanged. Repeated runs reuse that proof.
Checks run one at a time on each machine, across every repo and worktree, so each check must fit the machine by itself.
Failures print a log path and its last 20 lines before continuing.

`install-hook` preserves foreign hooks. The hook requires proof for all local
checks in each pushed branch commit’s contract; tags and deletes are ignored.
`FACTORY_VERIFIER_OVERRIDE="<reason>" git push` logs and allows an unverified push;
agents need explicit user authorization to use it. Local proof does not test a
later merge result or replace hosted checks.

[Verifier screenshots](screenshots/README.md) take screenshots of a project's app,
for its Help articles or as a pull request's evidence.

This folder also holds [agent PR autopilot](../../docs/autopilot.md), a
workflow that marks an agent's draft PR ready once its checks and review pass,
and returns it to draft when that stops being true. Repos can opt into automatic
squash merges of low-risk PRs.
Run [do-repo-setup](../../skills/do-repo-setup/SKILL.md) in the consuming repo.
It fetches the script and workflow from the same Factory main commit via GitHub,
installs the hook and offers GitHub settings. Rerun setup to refresh the copies.
Add real build and integration checks to `.factory/verifier.toml`. The starter
verifies nothing. The hosted workflow expects a default branch named `main`.

For manual installation, copy `factory-verifier` to the consuming
repo's `scripts/factory-verifier`, keeping it executable. The committed copy is
the version pin. Create `.factory/verifier.toml` with `version = 1` and your
checks, then run `./scripts/factory-verifier install-hook`. If you use a custom
hooks directory or already have a pre-push hook, integrate Verifier into the
active hook as described in [repo setup](../../skills/do-repo-setup/SKILL.md#9-factory-verifier).

## Hosted checks

Copy `factory-verifier.yml` to
`.github/workflows/factory-verifier.yml` in a consuming repo. It expects
`scripts/factory-verifier` and that repo's `.factory/verifier.toml`. Factory itself
does not run this workflow.

Give the consuming repo's default branch a ruleset that requires the `verifier`
check, without requiring branches to be up to date. Checks run against the merge
commit as of their run, so a PR can pass and still break main once another PR
merges first; the full run on each push to main catches that and files a Bug.

PRs into main, including drafts, run triggered checks against GitHub's merge
commit. Pushes to main run every check. After a token merge, Autopilot dispatches
the same full run on main with the squash commit as `after`. Its parent supplies
the failure report's `before` commit. Each matrix job uses the check's name, and
the final `verifier` gate fails if planning or any check fails or is cancelled.
An empty plan passes. New PR runs cancel older runs for that PR; main runs never
cancel each other. Checks can use an optional repo-owned composite action at
`.github/actions/factory-verifier-setup` to install tools before running.


## Main-run reporting

`report --before <sha> --after <sha> --failed <name>[,<name>…]` files main
failures in Linear Triage. An empty or omitted failure list does nothing. A
failure selected by the push plan is broken (`Bug` plus the repo's Product
label); another failure is a miss (`Factory`). Missing or all-zero before SHAs
classify every failure as broken. Open marker matches get a comment; closed
matches stay closed and the newest is linked to a new issue.

The report job reads failed check runs for this workflow run with `checks: read`.
It needs `FACTORY_LINEAR_CLIENT_ID` and `FACTORY_LINEAR_CLIENT_SECRET` secrets,
and `FACTORY_VERIFIER_LINEAR_TEAM` and `FACTORY_VERIFIER_PRODUCT_LABEL` repo
variables. `FACTORY_VERIFIER_REPO` defaults to `GITHUB_REPOSITORY`. Outside GitHub,
set `GITHUB_RUN_URL` for the CI run link. Reporter errors fail only the report job.

The Linear app must have client-credentials tokens enabled. The reporter requests
`read,write` scopes because it reads team metadata and issues, creates issues and
comments, and creates related-issue links. It exchanges credentials at
`https://api.linear.app/oauth/token` once per report and uses the returned token
only in memory. Client-credentials tokens act as the app, last 30 days, and have
no refresh token; no separate `actor` parameter is required for this grant.
See [Linear's OAuth documentation](https://linear.app/developers/oauth-2-0-authentication#client-credentials-tokens).
Creating the app and setting secrets remain rollout work.
