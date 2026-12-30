# Factory Verifier

Verifier selects and runs checks declared in `.factory/verifier.toml`. The core
requires Python 3.11+ and Git and uses only the Python standard library.

Its tests, and actionlint on its workflows, run with `npm test` from the Factory root.

Projects get a committed copy from `do-repo-setup`, whose `vendor.py` fetches these files from Factory's main branch. A fork changes the source repo name in `vendor.py` to deliver its own copy.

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

## Impeccable

Preflight and PR planning also run the [Impeccable](https://github.com/pbakaus/impeccable)
design detector when the repo root has `.impeccable/config.json`. Without that
file it does nothing. To adopt it, commit that file; `{}` is enough. The hosted
workflow needs no change: its existing `plan` job runs the check on PRs.

It scans existing UI files that changed since the merge base with `origin/main`,
counting commits, staged, unstaged and untracked files that Git doesn't ignore.
A rename's new path counts; deleted files don't. It uses the detector's file
extensions plus any in the config's `detector.extensions`, and skips the folders,
hidden folders and generated files the detector skips. With nothing selected it
prints `SKIP impeccable (no changed UI files)` and downloads nothing.

On a PR, `plan --base <sha> --head <sha>` selects the same way from the PR's own
changes (`base...head`), so changes that reached main after the branch point
don't count. It scans the files as they are in the checkout, which in the hosted
workflow is GitHub's merge commit. Results print to stderr, so stdout stays the
plan JSON; a failure exits 1, which fails the `plan` job and so the `verifier`
gate, and skips the matrix. `plan --all`, used on main and by dispatched runs,
never runs it.

Verifier downloads detector engine 0.1.51, the engine paired with Impeccable
skill 4.13.16, from Impeccable's GitHub releases into
`${XDG_CACHE_HOME:-~/.cache}/factory/impeccable/0.1.51/`. It checks the download
and every cached copy against a reviewed SHA-256 pinned in the script. No local
Impeccable install or skill is needed, and none is used. Builds are pinned for
macOS and Linux on arm64 and x64.

To bump the engine, change `IMPECCABLE_ENGINE` and the four `IMPECCABLE_SHA256`
digests in the script in the same commit as the skill pin in
[Bumping Impeccable](../../README.md#bumping-impeccable). Take the digests from
`scripts/engine-checksums.txt` in that skill release's bundle, and check the
UI file rules (`UI_EXTENSIONS` through `GENERATED_PATH`) against the new engine's. Consuming repos get
the new pin when setup next refreshes their copy of the script.

The scan reads the `detector` section of each shared `.impeccable/config.json`,
design context such as `DESIGN.md`, and inline waivers. In every `.impeccable`
folder, root or nested, it leaves out `config.local.json`, the `hook` section and
`critique`, so personal settings can't change the result.

To accept a finding, use an exception every agent and run shares: the `detector`
section of a committed `.impeccable/config.json`, or an inline waiver in the file.
Take the narrowest, as Impeccable's hooks guide says: `ignoreValues` for one value
or one rule in one file, then `ignoreFiles`, and `ignoreRules` only when the
maintainer wants that rule off for the whole repo. Local ignores don't count.

Every finding prints its severity, rule, `file:line` and message, even on a pass.

- `PASS impeccable`: no findings, or only advisories.
- `FAIL impeccable: primary findings`: any primary finding in a selected file blocks.
- `FAIL impeccable: scan incomplete (engine exit N)`: the engine stopped partway
  or printed output Verifier can't read; the last 20 lines of its stderr follow.
- `FAIL impeccable: engine unavailable: …`: the download failed, the cache can't
  be written, the engine can't run, or there is no pinned build for this machine.
- `FAIL impeccable: engine corrupt: …`: the download or cached copy doesn't
  match its pin. Delete the named file to download it again.
- `FAIL impeccable: invalid .impeccable/config.json: …`: the config isn't valid JSON
  or has the wrong shape.
- `FAIL impeccable: missing history: …`: there is no merge base with
  `origin/main`. Run `git fetch origin main`, unshallowing a shallow clone.

A pass is saved with the tree's other proof as `impeccable:<merge-base>`, so
the same tree on a newer `origin/main` scans again. Runs with uncommitted changes
save no proof. When the pushed commit has the config, the pre-push hook also
requires this proof for its current merge base.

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
`scripts/factory-verifier` and that repo's `.factory/verifier.toml`. Factory runs
its own installed copy.

Give the consuming repo's default branch a ruleset that requires the `verifier`
check, without requiring branches to be up to date. Checks run against the merge
commit as of their run, so a PR can pass and still break main once another PR
merges first; the run on each push to main catches that and files a Bug.

PRs into main, including drafts, run triggered checks against GitHub's merge
commit, after planning runs the [Impeccable](#impeccable) check when the repo has
its config. Pushes to main run every check the merged PR hasn't already
[proven](#checks-main-skips). After a token merge, Autopilot dispatches
the same run on main with the squash commit as `after`. Its parent supplies
the failure report's `before` commit. Each matrix job uses the check's name, and
the final `verifier` gate fails if planning or any check fails or is cancelled.
An empty plan passes. New PR runs cancel older runs for that PR; main runs never
cancel each other. Checks can use an optional repo-owned composite action at
`.github/actions/factory-verifier-setup` to install tools before running.

Matrix jobs run on `ubuntu-latest`. The seconds-long jobs around them, and all
of Autopilot's, run on GitHub's cheaper 1-vCPU `ubuntu-slim`, since every job
bills at least a whole minute.

### Checks main skips

A main run skips a check only when all of these hold for the commit it verifies
(the pushed commit, or `after` on a dispatched run):

- GitHub lists a merged PR for the commit.
- The commit's tree is identical to the PR head's tree.
- This workflow's PR run on that head has a job with the check's name that concluded
  `success`. A same-named job in another workflow, or this workflow's own `plan` or
  `verifier` job, doesn't count.

Every other check runs, including one the PR never triggered, so a missing
trigger still gets reported. If anything is in doubt, the check runs: no merged
PR, several merged PRs or several attempts at the check that disagree (a failure
that passed on a rerun counts), or a failed GitHub lookup. The `plan` job reads
this live from GitHub with `actions: read` and `pull-requests: read`, and stores
nothing. When every check is skipped, the `verifier` gate passes and nothing is
reported.

## Main-run reporting

`report --before <sha> --after <sha> --failed <name>[,<name>…]` files main
failures in Linear Triage. An empty or omitted failure list does nothing. A
failure selected by the push plan is broken (`Bug` plus the repo's Product
label); another failure is a miss (`Factory`). Missing or all-zero before SHAs
classify every failure as broken. Open marker matches get a comment; closed
matches stay closed and the newest is linked to a new issue.

The report job reads failed check runs for this workflow run with `checks: read`,
including checks that hit their job time limit (which GitHub concludes as `cancelled`).
It skips when the workflow run itself was cancelled, so a hand-cancelled main run
files nothing.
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

To set it up:

1. In Linear's API settings, create a private OAuth app and turn on
   client-credentials tokens.
2. Use this app only for the reporter. A client-credentials request replaces an
   existing authorization-code install of the same app, so sharing it with an
   app that uses that grant (such as an agent's) would break that install.
3. Store its client ID and secret as `FACTORY_LINEAR_CLIENT_ID` and
   `FACTORY_LINEAR_CLIENT_SECRET`. Organization secrets visible to the repo work,
   so one app can serve every repo in an organization; repo secrets work too.
   Private repos in a GitHub Free organization can't read organization secrets,
   so they need repo secrets. Both values must come from the same app.
