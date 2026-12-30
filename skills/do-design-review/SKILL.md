---
name: do-design-review
description: Run an attended Impeccable design pass on a finished PR branch. Critique its changed screens, fix plain defects, offer five options for any layout or look change, then push, post an Evidence comment and report the new score, with nothing left unpushed.
disable-model-invocation: true
---

`/do-design-review [<PR or issue>]`

Run it in the checkout that holds the PR's branch, after `do-implement` has opened the PR and before `do-review`, so the independent reviewer sees the final design. It wraps the `impeccable` skill: call it instead of bare `/impeccable` on a PR branch. It is optional, and separate from the one-round design review inside `do-implement`, whose one-critique limit doesn't apply here.

This skill is one of the factory's `do-` skills and expects its siblings to be installed alongside it. It borrows `do-implement`'s steps by link; read each linked step before doing it.

## Workspace values

Workspace values (statuses, labels, comment shape) live in the **tracker doc**: the file `AGENTS.md` names, or `docs/issue-tracker.md`. A doc in another repo is read from that repo's checkout, found through `orca repo list --json`. Read it once, before you touch the tracker; "per X" cites a heading in it. Repo commands (the full check or preflight, how to run the app and sign in, how Previews deploy) live in the repo's `AGENTS.md` and the docs it links.

Reach the tracker only through the doc's **Tracker** access, and probe it once with `GetCurrentUser` or its equivalent before the first tracker call. If the probe fails, carry on without the tracker and list what you would have filed in the report as not filed.

## Before you start

Stop, change nothing and say why when any of these is true:

- **Nobody is in the session:** the prompt says `Delegated run`, or the caller says so. The pass needs someone to pick.
- **No open PR** for the checked-out branch (`gh pr view`), or the PR the user named has another branch. Never switch branches.
- **No `impeccable` skill**, or **no browser** to see the screens in.

Then fetch and compare the checkout with the PR's head, before any edit:

- **Only behind it:** fast-forward to it.
- **Uncommitted edits or unpushed commits:** ask whether they belong to this pass. If they do, they ship with the first batch and count as its changes, even when the critique finds nothing. If they don't, stop until the user has moved them.
- **Diverged from it:** stop until the user has settled which side to keep.

## The remote rule

The maintainer works on a remote Orca machine. They can't see local edits or a local server. They see a change only through a pushed Preview and an Evidence comment.

- **Always pushed.** After design-review edits, a session never ends with unpushed edits or an offer to push.
- **Already authorized.** Calling this skill is the authorization to push to that PR's branch, for every batch. It never authorizes a Verifier override, a push to another branch, marking the PR ready or merging it.
- **What stops it.** Only a failed preflight or a held-back choice stops a push, and the report says which under **Needs you**. A held-back choice is one the maintainer was asked about and hasn't settled. It holds back only its own change; everything else in the batch still ships.
- **Seeing means both:** the Preview link for the pushed head, and an Evidence comment with desktop and phone screenshots. The report names both. A failed Preview is reported, and the Evidence comment still posts.

## Each batch

Work the six steps in order. A later batch in the same session starts at step 2, with the findings the last re-critique listed plus whatever the maintainer asks for. Its old score is the last re-critique's.

### 1. Critique

Run the app per `AGENTS.md`, signed in. Run one `impeccable` critique of the branch's changed screens, on desktop and phone, in critique's delegated no-questions mode: this skill asks the questions. Judge the screens against the reference the repo's design record (`DESIGN.md`, `PRODUCT.md`) names, or against the record itself when it names none. Keep the score, the screens and the sizes for step 5.

After this critique, and again after step 5's re-critique, drop every detector finding whose rule is listed in `detector.ignoreRules` in the repo's `.impeccable/config.json`, before sorting, fixing, scoring or reporting: the browser overlay doesn't read that list. Dropped findings are never fixed, filed in Triage, listed as new or counted in the `Design review:` line.

### 2. Sort the findings

- **Plain defect** (contrast, tap targets, focus, missing states): fix it directly, without asking.
- **Layout or look change:** offer five options first, in step 3, however obvious one answer seems.
- **Claim or product decision:** ask before fixing, in the same round of questions as step 3. It needs no built options.
- **Out of the PR's scope:** file it in Triage the way `do-implement`'s [step 4](../do-implement/SKILL.md#4-build) files what it finds, including the PR's related link.
- **Declined:** a finding that contradicts the design record or `AGENTS.md`, or faults work the tracker shows is planned. Put it and the reason in the issue's detail comment per **Comment shape**.

### 3. Offer five options

Skip this step when nothing needs a pick. Treat findings about the same part of a screen as one change, with one set of options.

1. **Clean start.** Commit the plain fixes locally first. The screenshot uploader refuses a tree with uncommitted changes.
2. **Build five options locally**, each a real, working and clearly different answer to the finding. Never push them. For each one, take a desktop and a phone screenshot named for the change and the option (`<change>-a-desktop.png`), save its diff outside the checkout (new files included), and restore the clean tree before the next.
3. **Upload all ten screenshots** with the uploader in `do-implement`'s [step 9](../do-implement/SKILL.md#9-open-the-draft-pr). It prints an Evidence comment: take the image links from it and don't post it.
4. **Ask.** Put all five in the question itself, lettered a to e, the recommended one first and marked, each with one line on what it changes and its desktop and phone links. When the question tool takes fewer than five choices, keep all five in the question's text, offer as many as fit, and say the rest can be typed. The maintainer can also turn down all five.
5. **Commit only the pick.** Apply its saved diff and drop the others.

With no answer, or when there are no links to show because the uploader is off or missing, or the PR has no ticket (the uploader needs an issue id), leave the change unbuilt as a held-back choice and carry on to step 4 with the rest.

### 4. Close the loop

Do all of this without being asked:

1. **Commit, preflight and push** per `do-implement`'s [step 8](../do-implement/SKILL.md#8-verify-and-push). When preflight fails, fix the cause and run it again. If it still won't pass, don't push: go to step 6 and lead with it.
2. **Post a new Evidence comment** per `do-implement`'s [step 9](../do-implement/SKILL.md#9-open-the-draft-pr), with each screen the batch changed on desktop and phone. Don't wait for the Preview first. If screenshots are off, the uploader is missing or the PR has no ticket, write the one line in **Evidence** saying they weren't taken and why, as that step says, and name the gap in the report.
3. **Fix the PR body** where the push made it wrong: the Summary, and the Test plan's steps and links.
4. **Wait for the Preview** of the pushed head, and open its link to confirm it loads. When it failed because no database slot was free, retry it the way the repo's docs say once one opens. Report any other failure, or a slot that never opens, and carry on. Never give an older head's link as this one's.

When the batch changed nothing, skip this step and step 5.

### 5. Re-critique for the score

Critique the same screens once, for the score only, in the same mode and at the same sizes as step 1.

- **Score:** report the old and new score.
- **Evidence line:** update the PR body's design review line, keeping its opening, which `do-review` matches: `Design review: 24/40 to 31/40, 9 of 11 findings fixed.` It replaces an earlier `Design review:` or `Design review not run:` line.
- **New findings:** list them without fixing them. They wait for the next batch.

### 6. Report

Report in the session per **Comment shape**:

- **Verdict:** `✅ **Design pass pushed.**` with the old and new score, `✅ **Nothing to change.**` when no finding called for a change, or `❌ **Nothing pushed.**` when preflight failed or only held-back choices were left.
- **Needs you:** the failed preflight, each held-back choice, and anything not filed.
- **Risks:** a failed or missing Preview, missing screenshots, and any check that failed or is still running.
- **New findings:** one short bullet each, so the maintainer can choose the next batch. When they don't fit the word cap, put the full list in the issue's detail comment.
- **Links:** the Preview for the pushed head, then the Evidence comment, then the PR.
- **Next move:** end on the **Next move** line. New findings and another batch are optional, so they never make it `you`.

Then stop. The maintainer asks for another batch or ends the session. Before you finish, stop the app and any other background command, and check that `git status` is clean and the branch matches its upstream. If this pass left edits or commits unpushed and preflight didn't fail, go back to step 4. If the branch differs for any other reason, such as someone else's push, don't go back: say so in the report.

## Boundaries

- Only the PR's own branch, in this checkout.
- Never push an option the maintainer didn't pick.
- Never change the issue's status or assignee.
- Never edit or delete an older Evidence comment.
- Never lower the PR's **Merge Danger** rating. Raise it when the design change calls for it.
