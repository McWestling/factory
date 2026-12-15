# Agent PR autopilot

Agents open their PRs as drafts. Autopilot watches those drafts on GitHub and,
once Factory Verifier's checks pass, the review passes and the PR merges
cleanly, marks the PR ready so a person can merge it. If any of that stops being
true, it returns the PR to draft.

In the [glossary](../GLOSSARY.md), Autopilot is the part that drives a PR from
opened to ready. This script does all of that except starting the review.

## Turning it on

Nothing installs autopilot for you yet. Its two files are in
[`packages/verifier/`](../packages/verifier); copy them by hand.

1. Install [Factory Verifier](../packages/verifier/README.md) in the repo first.
   Autopilot waits on its `verifier` check.
2. Have the review post a `review` commit status. `do-review` does this.
3. Copy `autopilot.mjs` to `scripts/autopilot.mjs` and `autopilot.yml` to
   `.github/workflows/autopilot.yml`, then merge them into the default branch.
   GitHub only runs this kind of workflow from the copy on the default branch.
4. Give the default branch a ruleset that requires only the `verifier` check.
   Don't require branches to be up to date: a PR that is behind but merges
   cleanly stays ready.

## What happens

The `factory-autopilot` workflow runs when a PR changes (opened, pushed to,
reopened, edited, or labeled), when any check, commit status or workflow
finishes, when a `factory-verifier` run starts, and on each push to the default
branch. It looks at each PR it finds,
using the script from the default branch so a PR can't change how it is judged.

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

### Linear

Autopilot posts nothing to Linear. Linear's GitHub automation moves an issue to
🔍 In Review when its PR goes ready.

When Autopilot returns a PR to draft, Linear moves the issue back out of
🔍 In Review, to the status it uses for a draft PR. Tested on 2026-12-15 with a
scratch PR returned to draft by `github.token`: Linear moved its issue from
🔍 In Review to 🛠️ Implementing within seconds
([run](https://github.com/McWestling/factory/actions/runs/49600422816)).

## Limits

- It never merges. A person does.
- It doesn't start the review. It only waits on the `review` status.
- It only reads GitHub's results. It does not see the agent's local test runs;
  Factory Verifier's push hook covers those.
- Its changes to a PR don't start other workflows: GitHub doesn't let one
  workflow's `github.token` trigger others. Nothing that listens for
  `ready_for_review` or `converted_to_draft` fires from Autopilot.
- It needs `contents: write` to change a PR's draft state. That is safe only
  because the workflow checks out the default branch and never runs PR code.
