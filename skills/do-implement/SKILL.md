---
name: do-implement
description: Take one implementation issue from the issue tracker to a verified draft PR. Check that it is dispatchable, claim it, build and verify the change, open the draft PR, work the hosted checks, and hand off to `do-closeout` once the PR merges.
disable-model-invocation: true
---

The user hands you one implementation issue: an id like `ABC-123`, or its URL. One run takes it to one verified **draft** PR, then works the hosted checks until the PR is ready for the maintainer. Merging is never yours; closeout waits for the merge and runs through `do-closeout`.

This skill is one of the factory's `do-` skills and expects its siblings to be installed alongside it. It checks issues against `do-refine`'s [dispatch-gates.md](../do-refine/dispatch-gates.md) and reads the lifecycle from its [brief-template.md](../do-refine/brief-template.md). PR bodies follow [pr-template.md](pr-template.md).

## Workspace values

Workspace values (statuses, labels, repo routing, dispatch targets, comment shape, PR rules) live in the **tracker doc**: the file `AGENTS.md` names, or `docs/issue-tracker.md`. A doc in another repo is read from that repo's checkout, found through `orca repo list --json`. Read it once, before you touch the tracker; "per X" cites a heading in it.

Repo commands (typecheck, tests, the full check or preflight, how to run the app and sign in, the PR template) live in the repo's `AGENTS.md` and the docs it links. So do its review rule (whether it has a PR autopilot) and the repo's own rules for the code: playbooks the change must follow, files never to edit.

If a value or command you need is missing, ask the user, use their answer, then offer to add it to the tracker doc or `AGENTS.md`, or to run `do-repo-setup`.

Reach the tracker only through the doc's **Tracker** access. Probe it once before you touch the tracker: call `GetCurrentUser`, or the tracker's equivalent. The access is unavailable only if that call fails; a tool list that seems to lack the tracker doesn't count, since hosts truncate and defer their tool lists. If the probe fails or the access is unauthorized, stop and say so; don't fall back to a browser, desktop app or raw API.

## Delegated runs

A run is **delegated** when its prompt says `Delegated run`. Nobody is in the session, so these rules apply wherever a step names this section.

- **Claim check.** It passes only when the issue's delegate is set to an agent app, whatever its assignee and whether it is still ready or already in progress. A delegate that is unset or isn't an agent app is an unrelated active claim: report it per **Stops** below, then stop.
- **No field writes.** Cloud Inbox's `launched` write-back owns assignee and status. Only check the dispatch label per **Dispatch targets**.
- **Default calls.** Never stop during the run to ask a product or design question (except design-review findings [step 6](#6-design-review) holds back, which stay unfixed under **Needs you** instead of picking a default). Pick the option closest to the brief, the decisions it links and the repo's existing patterns; between equals, pick the easiest to reverse. The accepted brief's test seams count as agreed; if it names none, pick an existing public seam consistent with the brief. Record each call (the question, what you chose, and why) for the **Questions along the way** list in [step 9](#9-open-the-draft-pr). A run that isn't delegated but has nobody in the session makes default calls the same way. Only after the closing report in [Final check](#final-check) may a delegated run in Orca alert and ask lettered **Needs you** choices with a question card.
- **Stops.** Default calls cover only those questions. Every other stop in this skill still holds: a failed dispatch gate, an unrelated active claim, the wrong repo, a failed tracker probe or missing permissions, a testing skill that can't be located or read, verification that won't pass, three failed fix rounds, and the [Boundaries](#boundaries). On any of them, comment per **Comment shape** with what stopped the run, what comes next, and "undelegate to release"; write no fields; set the **Orca mark** below; then stop. Skip the comment only when the tracker probe itself has failed; still set the mark. A blocked stop in a delegated run gets the unread dot only (in the **Orca mark** step below), never a question card.
- **Bad calls.** A tracker call that fails on its own arguments is the run's mistake: fix the call and retry it. Only a failed probe means the tracker doesn't answer.

**Before ending a run,** delegated or not, check that you have either a verified draft PR matching the issue or an evidenced stop this skill explicitly permits. If neither is true, take the next available step. An unread comment, a test not yet run, an environment signal not yet checked, or any other prerequisite you haven't attempted is work remaining, not a blocker. Verify a suspected blocker with the available tool before claiming it. In a delegated run, a stop counts only once its stop comment is posted or the probe has failed.

**Orca mark.** On every stop this skill permits (the **Stops** list above), delegated or not, when any `ORCA_*` environment variable is set, mark the workspace ❌ in Orca's sidebar, so the person sees the run needs them. Run it from this thread's checkout. Do it last, after the stop comment and any field writes (or straight away when a failed tracker probe rules those out), so nothing renames the workspace after it. Ignore a failure: it never changes the stop or reaches the report. Never clear it; the next mark replaces it. A run that ends with a verified draft PR leaves the name alone. In a delegated run, also mark the workspace unread (`orca worktree set --worktree current --unread --json >/dev/null 2>&1 || true`, ignoring failure) and stop without opening a question card.

```sh
b=$(git branch --show-current) && [ -n "$b" ] && orca worktree set --worktree current --display-name "❌ ${b##*/}" --json >/dev/null 2>&1 || true
```

## 1. Read and check

1. **One issue.** If the user names several, ask which to take first.
2. **Fetch** the issue and its comments. Whenever you link an issue for the user, write it as `[<ID>: <title>](<URL>)`; in the final report and tracker comments, keep links in the closing link list per **Comment shape**. PR bodies keep their own format. Comments can amend the brief; read them all.
3. **Dispatchable.** It must be an implementation issue (no `wayfinder:` label), in the ready status (or claimed, as below) per **Issue statuses**, and pass every gate in [dispatch-gates.md](../do-refine/dispatch-gates.md): in particular, every blocker done and no open human gate. A delegated run uses the claim check in [Delegated runs](#delegated-runs). In a non-delegated run, an issue already in progress and assigned to you also counts; an issue assigned to someone else and not delegated is an unrelated active claim. For an unrelated active claim or a failed gate, stop and report which claim or gate, following the stop rule in [Delegated runs](#delegated-runs) when delegated.

   **Resuming:** if the issue already has your branch or PR, check it out and carry on from where it stands, usually [Build](#4-build) or [the hosted checks](#10-work-the-hosted-checks). A PR that is only behind the default branch needs nothing new: when its head's checks have passed, go straight to the [final check](#final-check). Any change you do push still goes through [step 8](#8-verify-and-push), which brings in the latest default branch. Don't open a second PR.
4. **Repo.** Read the repo tag from the description. If it has none, resolve it per **Repo routing** and add the tag before starting, as the first line of the **Agent brief**, where [brief-template.md](../do-refine/brief-template.md) puts it. Check that this checkout's `origin` is that repo, and run the cross-check **Repo routing** gives. If the repo can't be resolved, isn't this checkout, or anything disagrees, stop and report which repo the issue needs, following the stop rule in [Delegated runs](#delegated-runs) when delegated. Never guess, and never work in another repo.
5. **Context.** Read the brief's Context, the decisions and specs it links, and the code on its **Touches:** line. Use the repo's domain language if it keeps a glossary. When reading code, here and in later steps, search first, then read only the range you need, in shell reads (`cat`, `sed`) as well as the host's file tool. Read a whole file only when it's short or you're changing most of it.

## 2. Claim

Before any other work:

- **Delegated run:** run the claim check and write no fields, per [Delegated runs](#delegated-runs). If it fails, report the unrelated active claim per its stop rule, then stop.
- **Non-delegated run:** assign the issue to yourself, move it to the implementing status (the one claimed status, such as `In Progress`, where **Issue statuses** has no implementing row), and set the dispatch target label per **Dispatch targets**.

Pick the label from the host environment, not from the model you run on. The tracker doc says which signal maps to which label; hosts usually announce themselves through environment variables (for example an Orca workspace id). Use a plain CLI label (for example Claude or Codex) only when no orchestrator's signal is set. In a non-delegated run, if the issue is already in progress and claimed by you or a dispatch integration for this run, only check the label.

If you can't start after claiming (the repo won't build, access is missing), comment per **Comment shape** with what stopped it and what comes next. A non-delegated run then moves the issue back to the ready status and unassigns itself; a delegated run follows its stop rule in [Delegated runs](#delegated-runs).

## 3. Ask before guessing

When the brief leaves a product or design fork open, or its acceptance criteria conflict with the code, don't guess silently.

- **Someone in the session:** ask the user.
- **Nobody in the session:** make the default call per [Delegated runs](#delegated-runs) and carry on.

A small, reversible call inside the brief's requirements is yours to make. Note it in the PR's Summary only if it matters to a reviewer.

## 4. Build

1. **Branch.** If the current branch was made by the host for this issue and its name already contains the issue id, in any case (for example a Runner's `<prefix>/abc-123-…`), keep it: don't rename it or switch away. The prefix shows whether a delegated agent or a person did the work. Otherwise name it per **Pull requests**; if the doc is silent, use the branch name the tracker gives the issue. If that branch already exists, locally or on `origin`, switch to it. Otherwise, if the current branch is a fresh one the host made for this workspace (no commits beyond the default branch), rename it (`git branch -m <name>`); orchestrators often create their own prefixed branches. Otherwise create the branch from the latest default branch. Never rename the default branch, or a branch holding another issue's commits. A host that must choose its own branch name keeps it. If the repo's PR autopilot needs a label for that branch, per its `AGENTS.md`, apply it when you open the PR.
2. **Test first.** Where the change has a testable seam:
   - **Agree the seam.** In an interactive run, confirm seams with the user before writing tests. Otherwise take them per [Delegated runs](#delegated-runs).
   - **Load TDD.** Select advertised `mattpocock-skills:tdd`, otherwise bare `tdd`. Use the Skill tool if present; otherwise read the advertised `SKILL.md`, then search installed-skill locations if needed. Stop only if the skill can't be located or read: report what was tried and failed, stop as [Claim](#2-claim) says, and name `do-repo-setup` as the next step.
   - **Run the loop.** Follow TDD with the seam policy above: run a failing test, implement, then run it to green. A red test starts implementation; it isn't a handoff.
3. **Check as you go.** Run the repo's typecheck and the test files you touch, per `AGENTS.md`.
   If a required dependency is missing, run `scripts/setup` once (or, in a repo without it, the `orca.yaml` setup command), then retry verification. Check the dependencies the verification command needs (for example, the package's `node_modules` directory); do not run setup just because the worktree is new.
4. **Stay in scope.** Build only the brief's requirements, and respect its **Out of scope**. File anything else you find as a new issue in the triage status per **Issue statuses**: a short title, what you saw, this issue's project, and a Product label when the product is obvious. Keep it flat (no parent issue, even if a host tool offers one) and link it to this issue as related. In the PR body's `## Links` section, list each filed issue on its own line as `- Related to <ID>: [<title>](<URL>)`, using the issue URL returned by the tracker; other phrasings move the filed issue's status.
5. **Follow the repo's rules.** Follow every repo playbook the change touches, and never edit what `AGENTS.md` says not to.
6. **Help.** When the repo's `AGENTS.md` has a `## Help` heading and the brief's **Help:** line names an article, writing or updating it is part of the build, following the Help guide linked under `## Help`.

## 5. See it work

For changes a person can see or use (UI, sign-in), run the app per `AGENTS.md` and walk each acceptance criterion by hand, in a browser where there is one. Write the steps you took as a numbered **Test plan** for the PR, in the format the repo's docs set, if any. Changes nobody can see skip this step.

## 6. Design review

Run this while the app from [step 5](#5-see-it-work) is still running and signed in, before reviewing your diff.

- **Trigger:** run only when the repo root has `.impeccable/config.json` and the change touches UI files a person can see (the same condition Verifier's Impeccable check uses). Otherwise skip this step and leave no design-review line in **Evidence**.
- **What runs:** run one `impeccable` critique of the branch's changed screens through the skill, in critique's delegated no-questions mode. Critique's own closing questions are skipped; handle judgment calls yourself, as below.
- **One round:** critique once, fix once. Never re-critique to compare scores, on this push or a later one for the same PR.
- **Fixing and declining:** fix in one batch every plain defect you agree with (contrast, tap targets, missing states, focus, and the like) without asking. Decline a finding that goes beyond the brief or its **Out of scope**, faults work the tracker shows is planned, or contradicts the repo's design record (`DESIGN.md`, `PRODUCT.md`) or `AGENTS.md`. No finding blocks the push.
- **Judgment calls:** a finding is a judgment call when it would change structure or flow, make a product or scope choice, reword a claim, or has two or more reasonable options.
- **Judgment calls you apply:** when one has a clear recommended option, is easy to undo, and doesn't change a claim or scope, fix it in the same batch as the plain defects, without asking, whether or not someone is in the session. List each one under **Questions along the way** in the PR body (the question, what you chose, and why), so the maintainer can overturn it.
- **Judgment calls you hold back:** leave a finding unfixed when it has no clear winner, is hard to undo (a one-way door), or changes a claim or scope. For these only, this step overrides `do-implement`'s "never ask a design question" default:
  - **Someone in the session:** ask before fixing, in one batch of questions.
  - **Nobody in the session:** leave the finding unfixed and list it under **Needs you** in the PR body as a numbered choice with lettered options, the recommended one first, per [pr-template.md](pr-template.md)'s **Choices** rule. The PR still opens and everything else carries on.
- **Record:** add one line in the PR body's **Evidence** section, like `Design review: 24/40, 14 of 17 findings fixed.` Put declined findings and their reasons in the issue's detail comment per **Comment shape**.
- **Can't run:** when you have no `impeccable` skill or no browser (a cloud session, for example), write `Design review not run: <reason>.` in **Evidence** and carry on. It is never a stop.

## 7. Review your own diff

Make a careful pass by hand over the diff against the default branch. Fix what it finds, or say in the PR's Summary why a finding stands.

## 8. Verify and push

1. Merge the latest default branch and commit everything. Commits use plain imperative subjects.
2. In repos adopting Factory Verifier, run `scripts/factory-verifier preflight` after incorporating the latest default branch and committing, before **every** push. It runs all local checks and saves evidence for the committed tree. Any later code change needs evidence for its new tree; a message-only amend can reuse evidence. A tree that already passed preflight needs no second run. Repos without Verifier run their documented full check per `AGENTS.md`.
3. Push only the commit that passed. Agents need explicit user authorization for that specific push to use `FACTORY_VERIFIER_OVERRIDE="<reason>"`; the reason must be non-empty. Local evidence covers the verified tree; main advancing can change the eventual merge result.
4. Once the PR is open, update its Summary, Evidence or Merge Danger with every later push that makes them wrong. Start every PR body update, in this step or a later one, from the PR's live body (`gh pr view <number> --json body -q .body > <path>`), never from a file saved earlier: a review may have raised a rating since. After each later push, rate the whole diff again per **Rate merge risk** in [pr-template.md](pr-template.md) and raise any rating it now calls for; only the maintainer lowers one. When a later push changes what a person sees, retake the screenshots at the new head, upload them, and post a new Evidence comment per [step 9](#9-open-the-draft-pr): leave older Evidence comments alone (never edit or delete one) and don't rewrite the PR body's screenshots pointer line on a refresh.

## 9. Open the draft PR

- **Title** per **Pull requests**: a plain imperative subject ending with the issue id in parentheses, like `Fix the login redirect bug (ABC-123)`.
- **Body:** follow [pr-template.md](pr-template.md), unless the repo has its own PR template; then the repo's wins. Add any doc closeout line `AGENTS.md` asks for. Write the body to a file and send it with `gh pr create --body-file <path>` (or `gh pr edit --body-file <path>`), never inline with shell escapes: escaped backticks reach GitHub as literal backslashes.
- **Merge Danger:** rate the change per the template's **Rate merge risk** section.
- **Questions along the way:** when you made calls under [step 3](#3-ask-before-guessing) or applied design-review judgment calls under [step 6](#6-design-review), add a `## Questions along the way` section after the Summary, one bullet per call: a bold lead of one to three words, then the question, what you chose and why, within the template's wording limits. Leave it out when there were none.
- **Length:** check the body against the template's **Length** limit before sending it, and cut in its order.
- Open it as a **draft**. Never mark it ready by hand.
- **Screenshots:** for a change a person can see, once the draft PR exists and its head is pushed, take one screenshot per visible **Test plan** step, writing PNGs with unique basenames outside the checkout or to a gitignored folder so the tree stays clean. Where the repo has a configured `.factory/screenshots.ts`, run `node scripts/factory-verifier-screenshots/shot.ts` (one `--page` per visible step, each followed by a distinct `--out <file.png>` with a unique basename across the upload, plus `--as`, `--click`, `--wait` and `--viewport` as needed); elsewhere, use PNGs with unique basenames from your own browser walk of the pushed head. Upload them with `node scripts/factory-verifier-screenshots/upload.ts --issue <ID> --pr <number> [--page <path>] [--as <person>] <file.png> ...`, save stdout to a file, and post it as a new PR comment (`gh pr comment <number> --body-file <path>`). Never edit or delete an older Evidence comment, never embed images in the PR body, and never post screenshots to the tracker issue. Once posted, include the fixed pointer line (`Screenshots are in the latest Evidence comment.`) in the PR body's **Evidence** section (updating with `gh pr edit --body-file <path>` if needed; never rewrite it on later refreshes). If `upload` reports screenshots are off (or `scripts/factory-verifier-screenshots/upload.ts` isn't installed in the repo), instead write one line in **Evidence** saying screenshots weren't taken and why, and carry on — it is not a stop.
- Post the **PR opened** comment per **Comment shape** on the issue: the **PR opened** dateline, any **Needs you** item or non-passing/running check (no done-gist or passing checks), and closing links per **Comment shape** (act-on links in action order such as the PR, plus at most one context link such as the detail comment when posted). When there is a **Questions along the way** list, declined design-review findings, test names, or any other detail cut from or kept out of the PR body, post it as a separate **detail comment** on the issue per **Comment shape**, and point to it from the **PR opened** comment and the PR body. The issue stays in progress; only the automation named under **Issue statuses** moves it to review. If a host tool offers to change the status when the PR opens, skip that.

## 10. Work the hosted checks

Wait for the checks with the host's PR monitor if it has one, otherwise `gh pr checks <number> --watch`. On a repo with Autopilot, `gh pr checks --watch` won't exit on its own while `autopilot` is pending, so wait for every hosted check except `autopilot` and `review` (poll checks instead, or stop any watcher as soon as the rule below holds), then stop waiting once the only pending items are `autopilot` with description exactly `waiting on: review` and any `review` status, and go to the [final check](#final-check). When `do-review`'s final check sent you here, stop watching once only its own `review` status, and an `autopilot` status waiting on it, are pending, and go back to the [final check](#final-check).

- **PR autopilot** (per the repo's review rule in `AGENTS.md`): it posts a verdict for each head commit. Wait for every hosted check except `autopilot` and `review`, and read `autopilot`'s state and description on the head commit `<sha>` with `gh api "repos/{owner}/{repo}/commits/<sha>/status" --jq '.statuses[] | select(.context == "autopilot") | {state, description}'` (`gh pr view --json statusCheckRollup` omits commit status descriptions). When the only pending items are `autopilot` with description exactly `waiting on: review` and any `review` status, stop waiting, run the [final check](#final-check), then stop and report that the PR is waiting for its review. Any other pending `autopilot` description (such as `waiting on: verifier, review` or `waiting on: mergeability`), or an `autopilot` status not yet posted on the head commit, still means wait. On "ready", run the [final check](#final-check), then stop and report the PR and its verdict. On "needs a fix", follow its hand-back steps in order.
- **No PR autopilot:** when every check passes, run the [final check](#final-check), then stop and report the PR. The maintainer reviews, marks it ready and merges.
- **A failure:** reproduce it locally, fix its cause, then repeat step 8 and push.
- After **three** fix rounds that still fail, stop. Comment on the PR and the issue per **Comment shape** with what is still failing and what you tried (putting long logs or failure detail in a detail comment).

Before finishing the session, end any checks watcher or other background command so nothing stays running in the worktree. A cloud session that ends before the checks finish is fine; a later session picks up from the PR.

### Final check

This is the last step before any report that the PR is ready or waiting for review, after its checks pass. Being behind the default branch doesn't block that: a PR that merges cleanly is ready for review as it stands, and the default branch's own checks test the combined result after the merge. Never merge the default branch, run preflight, push or ask for another review only because the default branch moved.

1. **One read.** Fetch, then read `gh pr view <number> --json headRefOid,mergeable,statusCheckRollup`. On a repo with Autopilot, also read `autopilot`'s status on that same `headRefOid` (`<sha>`) with `gh api "repos/{owner}/{repo}/commits/<sha>/status" --jq '.statuses[] | select(.context == "autopilot") | {state, description}'`, since `statusCheckRollup` omits commit status descriptions. Judge each read as a whole; every re-read below repeats items 2 to 4 on it, so the head, its checks and its mergeable state always come from the same answer.
2. **Same head.** `headRefOid` must equal your `HEAD`. If it differs, read again; if it still differs, pull and go back to [step 10](#10-work-the-hosted-checks). A new head waits for its own checks, verdict and review; it never inherits the old head's.
3. **Checks on that head.** Every entry in `statusCheckRollup` has passed. On a repo with Autopilot (outside `do-review`), `autopilot` must have posted on this head commit; if it hasn't yet, go back to step 10. Two exceptions allow pending statuses:
   - **PR autopilot:** on a repo with Autopilot, every hosted check other than `autopilot` and `review` has passed, and the only pending items are `autopilot` (with `state` `pending` and `description` exactly `waiting on: review` from the commit status read above) and any `review` status. Any other pending `autopilot` description sends you back to step 10.
   - **From `do-review`:** its own `review` status, and an `autopilot` status waiting on it, may be pending, since the review's report settles them.

   A failed status, or any other pending one, sends you back to step 10; never report it as green.
4. **Mergeable.** `MERGEABLE` passes. `UNKNOWN` means GitHub is still working it out: read again every few seconds for about a minute, counted from the first `UNKNOWN` for this head. Still `UNKNOWN` after that, stop and report the PR as not confirmed mergeable, noting the state last seen. `CONFLICTING` means merge the default branch, repeat step 8, push, and go back to step 10; the new head starts this check over once its checks pass.
5. **Merge requirement.** If the PR is behind (`git merge-base --is-ancestor origin/<default> HEAD` fails), check whether the repo requires up-to-date branches. It does when `gh api repos/{owner}/{repo}/rules/branches/<default>` lists a `required_status_checks` rule with `strict_required_status_checks_policy` set to `true`, or `gh api repos/{owner}/{repo}/branches/<default>/protection/required_status_checks` shows `strict` set to `true`. A "Branch not protected" 404 means no; any other failure means you can't tell, so say so in the report. If it does, leave the branch as it is and list "update the branch before merging" under **Needs you**. That rule applies at merge time; it isn't a reason to refresh the draft.
6. **Report per Comment shape.** First end any checks watcher or other background command so no process is still running when the session finishes. In a delegated run in Orca (any `ORCA_*` environment variable set), when the closing report lists anything under **Needs you**, mark the workspace unread (`orca worktree set --worktree current --unread --json >/dev/null 2>&1 || true`, ignoring failure); nothing under **Needs you** sets no dot. Send the closing report per **Comment shape**: lead with a status emoji and bold verdict (`✅ **Draft PR waiting for review.**` when stopping on Autopilot's `waiting on: review`, `✅ **Draft PR ready for review.**` otherwise, or `⚠️ **Not confirmed mergeable.**` / `❌ **Blocked.**` on a stop), then `👉 **Needs you:**` when anything needs the maintainer, including design-review findings held back in [step 6](#6-design-review) or a merge requirement or unconfirmed mergeability or branch rule from items 4–5 (omit when none). Omit what was built and passing checks; include a **Checks** line only when a check failed, was skipped, or is still running. Close with a bullet list of labeled links per **Comment shape**: act-on links in action order (the PR), plus at most one context link (the issue `[<ID>: <title>](<URL>)` or the detail comment). End on the **Next move** line per **Comment shape**: with nothing under **Needs you**, a delegated run whose PR waits for its review names Hopper only when the repo's review rule in `AGENTS.md` says Hopper reviews its drafts. Without that rule you can't tell, so name `you`: `Check whether a review is queued, and run do-review if not.` In any other run, a PR nobody else will pick up names `you` with the review or merge. Keep commit hashes out of the short report prose; record the checked head commit in a detail comment on the issue if needed. Don't keep watching after you stop. Outside Orca (no `ORCA_*` variable set), when someone is in the session, or on a stop verdict (`❌ **Blocked.**` or `⚠️ **Not confirmed mergeable.**`, which end after the unread alert and report without opening a question card), end after the report; in a delegated run in Orca on a non-stop report (when `do-implement` itself is finishing; `do-review` runs its own alert and ask-last step in its report), continue to **Ask last** below.

**Ask last (delegated runs in Orca):** when any `ORCA_*` environment variable is set and a non-stop closing report (`✅ **Draft PR waiting for review.**` or `✅ **Draft PR ready for review.**`, never a `❌ **Blocked.**` or `⚠️ **Not confirmed mergeable.**` stop) lists anything under **Needs you**, only after everything else is done and posted (the PR, tracker comments, the final check, background commands ended, the unread alert, and the closing report):

- **Never wait before posting.** Nothing in the PR, tracker comments, final check, or closing report depends on the card being answered. A card that is dismissed or never answered leaves everything as posted, including the report's **Next move** line.
- **Point at the card.** When a card will follow, the closing report ends on `👉 **Next move: you.** Answer the card below.`
- **Ask lettered choices.** Following `do-review`'s [Ask last](../do-review/SKILL.md#5-report) rule, ask each numbered **Needs you** item that has lettered options with the agent's question tool (`AskUserQuestion` in Claude Code), one question per item, with the same options and the recommended option first. The tool's own "Other" covers free text. Items without lettered options get the alert only. An agent with no question tool alerts and ends as today. Outside Orca, skip this step and end as today.
- **Act on the answer.** Apply the chosen option as an attended run would. When the choice changes code, run [step 8](#8-verify-and-push) (verify-and-push) and [step 10](#10-work-the-hosted-checks) / [Final check](#final-check) (final-check rules, confirming checks and mergeability on the new head without re-asking answered items); otherwise leave the pushed head as it is. Then update the PR body's **Needs you** section, post a short follow-up comment on the issue per **Comment shape** saying what was chosen and what is still left, and clear the unread dot when nothing is left (`orca worktree set --worktree current --read --json >/dev/null 2>&1 || true`, ignoring failure). Finally, say in the session what was chosen and what is still left, in a short follow-up that ends on a fresh **Next move** line.

## After the merge

Closeout happens only once the PR has merged: in a later session the user starts, or in this one if the user merges while you're still here. An unmerged PR never makes the issue done, however green its checks.

To close out, run the sibling [`do-closeout`](../do-closeout/SKILL.md) skill on the issue. It owns the post-merge steps.

## Boundaries

- One issue, one PR.
- Never merge the PR or mark it ready.
- Never set the review or done status, or post a completion comment, before the merge.
- Never set priority beyond what **Priority** says.
- Never push unverified work without the maintainer's say-so for that push.
- When the brief leaves a product decision open, ask if someone is in the session; otherwise make the default call and list it ([Delegated runs](#delegated-runs)), except design-review findings [step 6](#6-design-review) holds back: ask about those before fixing, or leave them unfixed under **Needs you** when nobody is in the session.
- Never end a run without a verified draft PR or a permitted stop; see the check under [Delegated runs](#delegated-runs).
