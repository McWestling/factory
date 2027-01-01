# Agent PR autopilot

Agents open their PRs as drafts. Autopilot watches those drafts on GitHub and,
once Factory Verifier's checks pass, the review passes and the PR merges
cleanly, marks the PR ready. By default a person merges it. If any of that stops being
true, it returns the PR to draft.

It comes in two versions with the same rules: one runs in the repo's GitHub
Actions, the other in [Hopper's Cloud Inbox](#the-hopper-version). A repo uses
one or the other.

In the [glossary](../GLOSSARY.md), Autopilot is the part that drives a PR from
opened to ready. This script does all of that except starting the review.

## Turning it on

Run [do-repo-setup](../skills/do-repo-setup/SKILL.md) and choose Autopilot.
Setup records the review rule in the repo's `AGENTS.md`. Merging stays manual
unless you separately enable [low-risk merges](#optional-low-risk-merges).
Rerun setup after the workflows land to apply any deferred settings.

For manual installation, use the files in [`packages/verifier/`](../packages/verifier).

1. Install [Factory Verifier](../packages/verifier/README.md) in the repo first.
   Autopilot waits on its `verifier` check.
2. Have the review post a `review` commit status. `do-review` does this.
3. Copy `autopilot.mjs` to `scripts/autopilot.mjs` and both `autopilot.yml` and
   `autopilot-pr.yml` to `.github/workflows/`. Merge all three into the default branch.
4. Give the default branch a ruleset that requires only the `verifier` check.
   Don't require branches to be up to date: a PR that is behind but merges
   cleanly stays ready.

## What happens

The `factory-autopilot` workflow runs when a PR changes (opened, pushed to,
reopened, edited, or labeled), when any check, commit status or workflow
finishes, when a `factory-verifier` run starts, and on each push to the default
branch. It looks at each PR it finds,
using the script from the default branch so a PR can't change how it is judged.

The read-only `factory-autopilot-pr` workflow signals PR changes, including label
removal. Its completion wakes Autopilot through `workflow_run`. GitHub skips
`pull_request` workflows while a PR has merge conflicts, so label changes then
wait for another evaluation.

It acts on open PRs from a branch in the same repo, into the default branch. A
PR is ready when all three of these hold for its head commit:

- the `verifier` check passed
- the `review` commit status is `success`
- GitHub says the PR merges cleanly

It reports its result as a commit status named `autopilot`:

| `autopilot` status | What it does |
| --- | --- |
| pending: `waiting on ...` | Keeps a draft a draft; it looks again on the next event |
| success: `ready to merge` | Marks the draft ready and adds the `ready-to-merge` label |
| failure: `needs fix: ...` | Keeps a draft a draft. Names `verifier`, `review` or `conflicts with main` |
| success: `skipped: no-autopilot` | Nothing; the PR has the `no-autopilot` label. Remove it to turn autopilot back on |

### Optional low-risk merges

With both workflows above current and squash merging allowed, set the repository
variable `AUTOPILOT_MERGE` to exactly `true`. Any other value, including leaving
it unset, keeps merges manual. Add `no-autopilot` to hold an individual PR.
Returning it to draft alone lets Autopilot mark it ready and merge it again.

For an already ready PR, Autopilot requires both the label and a latest
ready event from `github-actions[bot]`. The body must have exactly
one line starting with `✅ **Low risk:**` and no `**Needs you:**` anywhere.
Missing, ambiguous or higher-risk ratings leave the PR ready for a person.
Editing a ready PR to meet those conditions triggers another evaluation.

Autopilot squash-merges only the head commit it checked. If GitHub refuses,
the PR stays ready and Autopilot tries again on the next event.

GitHub's [workflow token](https://docs.github.com/en/actions/concepts/security/github_token)
doesn't trigger push workflows. Autopilot uses `actions: write` to dispatch full
Factory Verifier checks on the squash commit on `main` and separately dispatches
the conflict check below. Each dispatch gets three attempts. If one still fails,
the job names the merged commit and the missing check.
**Other workflows that rely on a push to main won't
start.** Check that your deploy starts after the first Autopilot merge.

### Back to draft

Autopilot only returns PRs it marked ready, the ones with the `ready-to-merge`
label. A PR a person marked ready is left alone.

A labeled ready PR goes back to draft as soon as its head stops passing: a new
commit, a failed or re-run `verifier`, a `review` that isn't `success`, or a
conflict. Autopilot converts it to draft, removes `ready-to-merge` and sets
`autopilot` to `failure: needs fix: ...`. A new commit or a re-run gets
`pending: waiting on ...` instead, since nothing has failed yet. The PR then
goes through the same steps as any draft.

On each push to the default branch, Autopilot reads whether each labeled ready
PR still merges cleanly, waiting briefly while GitHub works it out. It returns
any that conflict with `failure: needs fix: conflicts with main`. It never
re-runs checks or updates a branch, so a PR that is only behind stays ready.

### Automated fixes

Hopper watches PRs its Runners opened. With the pool's `fixes` switch on
(off by default), an idle draft gets one fix job per failing head when
`autopilot` reports a failed `verifier` or a conflict with main. The Runner
resumes `do-implement` in the original workspace. A new commit starts the
checks again. A failed `review` alone leaves the remaining work to a person.

### Linear

Autopilot posts nothing to Linear. Linear's GitHub automation moves an issue to
🔍 In Review when its PR goes ready.

When Autopilot returns a PR to draft, Linear moves the issue back out of
🔍 In Review, to the status it uses for a draft PR. Tested on 2026-12-15 with a
scratch PR returned to draft by `github.token`: Linear moved its issue from
🔍 In Review to 🛠️ Implementing within seconds
([run](https://github.com/McWestling/factory/actions/runs/49600422816)).

## The Hopper version

Cloud Inbox can run Autopilot instead, so a repo spends no Actions minutes on
it. It reads the rules from the same `autopilot.mjs`, so the table above and
[Back to draft](#back-to-draft) hold for both. These parts differ:

- **When it looks:** about every 2 minutes at every open PR in each listed
  repo, whether or not a Runner is on. It doesn't wait for GitHub events.
- **Who it is:** a GitHub App you create, which holds a token for one repo at a
  time. It writes the `autopilot` status only when the state or description
  changes.
- **Merging:** it never merges. [Low-risk merges](#optional-low-risk-merges)
  need the Actions version.
- **When Cloud Inbox is down:** PRs stop moving until it is back.

A repo that uses it has no `autopilot.yml`, `autopilot-pr.yml` or
`scripts/autopilot.mjs`: two versions on one repo would write over each other.
It still needs Factory Verifier, the `review` status and the ruleset from
[Turning it on](#turning-it-on). Its `AGENTS.md` review rule says Hopper runs
Autopilot, which is how `do-repo-setup` knows to leave the workflows out.

Create the App and list the repo in
[Cloud Inbox's README](../packages/hopper/cloud-inbox/README.md#autopilot).

## Limits

- It doesn't start the review. It only waits on the `review` status.
- It only reads GitHub's results. It does not see the agent's local test runs;
  Factory Verifier's push hook covers those.
- Its changes to a PR don't start other workflows: GitHub doesn't let one
  workflow's `github.token` trigger others. Nothing that listens for
  `ready_for_review` or `converted_to_draft` fires from Autopilot.
- It needs `contents: write` to change a PR's draft state. That is safe only
  because the workflow checks out the default branch and never runs PR code.
