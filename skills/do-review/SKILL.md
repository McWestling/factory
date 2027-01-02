---
name: do-review
description: Review a draft PR with an independent, read-only reviewer agent and work through its findings until it is happy or three rounds pass. Start the reviewer, triage and fix its findings on the same draft PR, have it re-review the fixes, then post one report on the issue and the PR.
disable-model-invocation: true
---

`/do-review [<PR or issue>] [<reviewer>]`

Run it in the checkout that holds the PR's branch, once the draft PR is up. The session running this skill is the **fixer**: it starts a **reviewer**, fixes what the reviewer finds, and asks it to look again until it says `happy` or three rounds pass. The skill doesn't care who starts it: a person typing it, another skill or a later job gets the same behaviour.

This skill is one of the factory's `do-` skills and expects its siblings to be installed alongside it. It borrows `do-implement`'s verify-and-push rule and its way of filing out-of-scope finds. The reviewer's instructions are in [reviewer-brief.md](reviewer-brief.md).

## Workspace values

Workspace values (statuses, comment shape, PR rules) live in the **tracker doc**: the file `AGENTS.md` names, or `docs/issue-tracker.md`. A doc in another repo is read from that repo's checkout, found through `orca repo list --json`. Read it once, before you touch the tracker; "per X" cites a heading in it. Repo commands (typecheck, tests, the full check or preflight) live in the repo's `AGENTS.md` and the docs it links.

Reach the tracker only through the doc's **Tracker** access, and probe it once with `GetCurrentUser` or its equivalent before the first tracker call. If the probe fails, carry on without the tracker: the brief comes from the PR body, work that would have been filed is listed under **Follow-ups** as not filed, and the report goes on the PR and in the session and says the issue comment wasn't posted.

## Default reviewer

This is the one place that names it; a fork changes it here.

- **Agent:** `claude`
- **Model:** `fable`
- **Effort:** `medium`

Pick the reviewer from the first of these that names one:

1. **The arguments.**
2. **The prompt's `Reviewer:` line**, which the Runner adds to a review it starts: `Reviewer: <agent> <model id> <effort> (<reason>)`, the effort optional. Use it as written; the reason is for the report.
3. **The default above.**

A reviewer in the arguments can be an agent, a model, an effort, or any of them together, such as `codex gpt-6.1-sol high`. A part it leaves out keeps the default when the agent is the same, and otherwise uses that agent's own default. Orca takes an effort only with a model, so an effort named without a model for another agent is dropped, and the report says so.

## Who is in the session

Nobody is in the session when the prompt says `Delegated run`, or when the caller says so. Otherwise a person is. It changes only who settles a **Needs you** item: see [the report](#5-report).

## The review status

Each round marks the commit it reviews with a `review` commit status, so tools and later reviews can tell which commits were reviewed. Post it with the session's own `gh` login:

```sh
gh api "repos/{owner}/{repo}/statuses/<sha>" -f context=review -f state=<state> -f description=<text> [-f target_url=<url>]
```

- **When a round starts:** `pending` on the commit it reviews, described as `Round <N> started`.
- **When a round ends:** that round's result on the same commit. It is `success` only when the Verdict is `happy` and the report leaves nothing under **Needs you** but a merge requirement from the final check (updating a behind branch before merging), which is not a review finding. Anything else is `failure`: a `not happy` Verdict, a `happy` one with items left to the person, a round cut short, or a reviewer that broke read-only.
- **Description and link:** every description is plain text with no emoji, cut to GitHub's 140 characters; the `state` already carries pass or fail. A round that isn't the last is described by its verdict line. The last round's result is described by the report's dateline verdict without its 👍 or 👎, such as `Review: happy`, and links to the PR report comment as its `target_url`; it is posted with the report, per [the report](#5-report). Leaving the emoji out is the rule, not a risk: don't report it.
- **A head past the last reviewed commit** (fixes nobody re-reviewed) gets no status.
- **If posting fails,** the review carries on, and the report says which status wasn't posted.

## 1. Find the PR

- **A PR** (number or URL): review it.
- **An issue id:** review the open PR linked to it or opened from its branch (`gh pr list --head <branch>`).
- **Nothing:** review the current branch's PR (`gh pr view`).

The PR's head branch must be the branch checked out here, with nothing uncommitted. If it isn't, stop and say which branch the review needs; never switch branches or work in another checkout. If the PR isn't a draft, say so and stop: the review runs before anyone marks it ready.

Find the issue from the argument, the PR body or the branch name. With no issue, there is **no ticket**: the brief comes from the PR body, and the report goes on the PR and in the session only.

## 2. Brief the reviewer

First find what the review covers. Run `git fetch`, then walk the PR's own commits from the head back, stopping at the first with a `review` result:

```sh
for c in $(git rev-list --first-parent HEAD ^origin/<default>); do
  s=$(gh api "repos/{owner}/{repo}/commits/$c/status" --jq '.statuses[] | select(.context == "review") | .state')
  case "$s" in success|failure) echo "$c"; break ;; esac
done
```

- **None, or the head itself** (someone asked for a re-review): the review covers the whole PR.
- **An earlier commit:** read the earlier report, the PR comment its status's `target_url` links to (`gh api "repos/{owner}/{repo}/issues/comments/<id>" --jq .body`, with the id after `#issuecomment-`). With no link (that review ended before its report), or a report saying that round was cut short or the reviewer broke read-only, the commit wasn't really reviewed: the review covers the whole PR.
- **Otherwise** that commit is the **last reviewed commit**, and the review covers the changes since it. Check whether those changes include a merge of the default branch (`git rev-list --first-parent --merges <last>..HEAD`).

Read the issue and its comments, or the PR body when there is no ticket, the PR's comments for the latest **Evidence** comment (opening with `YYYY-MM-DD — Evidence: screenshots at <short sha>`, which is the handoff from `do-implement`), and the diff against the default branch. For code around the diff, here and in later fixes, search first, then read only the range you need, in shell reads (`cat`, `sed`) as well as the host's file tool. Read a whole file only when it's short or you're changing most of it.

When a latest **Evidence** comment names a commit `<evidence>` that is an ancestor of `HEAD` (`git merge-base --is-ancestor <evidence> HEAD`) and merges of the default branch landed after it (`git rev-list --first-parent --merges <evidence>..HEAD` is non-empty), test whether the merged-in changes touch any file the PR itself changes (including files the PR changed before a merge and resolved to the default branch's version):

```sh
{
  for m in $(git rev-list --first-parent --merges <evidence>..HEAD); do
    git diff --name-only "$m^1" "$m"
  done | sort -u
  {
    git diff --name-only origin/<default>...HEAD
    for m in $(git rev-list --first-parent --merges <evidence>..HEAD); do
      git diff --name-only "$m^2...$m^1"
    done
  } | sort -u
} | sort | uniq -d
```

- **Empty output:** the merged-in changes touch no PR files, so the merge alone doesn't make Evidence stale.
- **Non-empty output:** the merged-in changes touch those PR files, so the merge makes older Evidence stale. (A commit of the PR's own after `<evidence>` that changes what a person sees, or an `<evidence>` that isn't an ancestor of `HEAD`, still makes older Evidence stale.)

Write a brief file in a scratch directory from [reviewer-brief.md](reviewer-brief.md), filling in:

- the issue's goal and acceptance criteria;
- what the change does;
- what is out of scope;
- the issue's **Help:** line (or "(missing)" when it has none), when the repo's `AGENTS.md` has a `## Help` heading;
- the latest Evidence PR comment (dateline with commit sha, labels and image URLs) or "(none)", plus any off-state or unavailable-upload line and any `Design review:` or `Design review not run:` line from the PR body;
- the riskiest places to look;
- the merge-risk rules: the **Rate merge risk** section of `do-implement`'s [pr-template.md](../do-implement/pr-template.md), copied whole;
- the commit under review (`git rev-parse HEAD`);
- the scope: the whole PR, or the changes since the last reviewed commit, with the earlier report, any merge of the default branch, and the merge-overlap test result beside it.

## 3. Start the reviewer

Before starting it, post `review` as `pending` on the commit under review, per [the review status](#the-review-status).

**In Orca** (any `ORCA_*` environment variable is set), first mark the workspace 🔍 in Orca's sidebar, so the person sees a review is running. Ignore a failure: it never stops the review or reaches the report.

```sh
b=$(git branch --show-current) && [ -n "$b" ] && orca worktree set --worktree current --display-name "🔍 ${b##*/}" --json >/dev/null 2>&1 || true
```

The reviewer is an Orca orchestration worker on this worktree, so it can be any provider. Load the version-matched guide first (`orca skills get orchestration`), then start it:

```sh
orca orchestration worker-start --spec-file <brief> --worktree current \
  --agent <agent> --model <model> --effort <effort> --task-title "Review PR #<n>"
```

Leave out `--model` or `--effort` when the reviewer has no value for it. Keep the dispatch id from the receipt (each later receipt's id replaces it), end your turn, and let Orca wake you. Don't poll. The findings and verdict arrive in the worker's `worker_done` body; if it is cut short, read the rest with `orca orchestration worker-read --dispatch <id>`.

**Outside Orca**, the reviewer is the host's own subagent, given the brief file's text as its prompt, with the reviewer's model and effort where the host lets you choose. If the host can't run that model, use its default and say so in the report.

## 4. The loop

A **round** is one review by the reviewer. The first review is round 1. The loop stops when the reviewer's verdict is `happy`, when a round's only open findings are missing or stale screenshot Evidence findings, or after round 3's verdict.

After every round, **check that the reviewer stayed read-only first**, before changing the PR body, refreshing screenshots, or continuing the loop: `git status --porcelain` must be empty and `git rev-parse HEAD` must still be the reviewed commit. If the reviewer broke read-only, stop the loop immediately without capturing or uploading screenshots, list what it did under **Needs you**, and go straight to [the report](#5-report) (which posts `failure` on the reviewed commit).

If a reply doesn't fit [reviewer-brief.md](reviewer-brief.md)'s findings shape, has no verdict line, or returns `not happy` holding up `happy` only on missing or stale screenshot Evidence findings, treat it as a malformed verdict and ask the reviewer once within the same round to restate (without starting a new round or posting a new `pending` status); a second miss counts as `not happy` for that round, preserving `failure` for a second miss or any unresolved **Needs you** item.

After every round where the reviewer stayed read-only, whatever its verdict, **raise each merge-risk rating** the reviewer found too low. Edit the PR body's **Merge Danger** table with a reason specific to this PR, and change its result line to match. Also correct a reason or result line that no longer matches the diff, keeping its rating. These are fixes, not items for the person, and they don't fail the review. Never lower a rating; only the maintainer does. Start every PR body update in this skill, including the fix step's below, from the PR's live body, as `do-implement`'s [step 8](../do-implement/SKILL.md#8-verify-and-push) says.

When the loop stops at this round (verdict is `happy`, only screenshot Evidence findings remain open after the malformed-verdict check above, or round 3 ended) and the reviewer stayed read-only and reported a missing or stale screenshot Evidence finding you agree with, **resolve it on the current pushed head** before going to the report: retake the screenshots at `HEAD` and post a new Evidence PR comment as step 5 below describes (or write the off/unavailable line in **Evidence** when screenshots are off, `upload.ts` isn't installed, or there is no ticket). Do not run a re-review round or post `review` as `pending` on the unchanged head for it. List each resolved screenshot finding in the report as fixed, naming the new Evidence comment. If you can't refresh the screenshots, list the finding under **Needs you**, so the `review` status is `failure` per [the review status](#the-review-status).

After round 1 or 2, when the verdict isn't `happy` and at least one non-screenshot finding remains open:

1. **Triage first.** Having already confirmed the reviewer stayed read-only above, post that round's `failure` on the commit it reviewed, per [the review status](#the-review-status). Then, before changing any code, say which findings you agree with, one line per finding.
2. **Fix** each finding you agree with by the smallest complete change, on the same branch and PR. Add a regression test for each fixed finding where there is a testable seam. Keep the PR a draft. If the fixes make the PR's Summary, Evidence or Merge Danger wrong, update them, raising a rating but never lowering one (and never rewriting the Evidence screenshots pointer line on a refresh).
3. **Push back** on a `should-fix` or `nit` you won't fix, with a reason. A `blocker` you won't fix is **left to the person**: ask now if someone is in the session, otherwise they go under **Needs you**. Keep fixing the rest either way.
4. **File** work a finding surfaces that is outside the PR's scope as a new issue in the triage status per **Issue statuses**, as `do-implement`'s Build step files out-of-scope finds. Tell the reviewer it was filed, not fixed.
5. **Verify and push** as `do-implement`'s [step 8](../do-implement/SKILL.md#8-verify-and-push) says: merge the latest default branch, commit, run the repo's full check or preflight, and push only the commit that passed. After pushing (or on the current pushed head when a non-screenshot finding was answered without pushing and you also accepted a screenshot Evidence finding), if your own fixes changed what a person sees or you accepted a screenshot Evidence finding, retake the screenshots at `HEAD` and post a new Evidence PR comment as `do-implement`'s [step 9](../do-implement/SKILL.md#9-open-the-draft-pr) says: leave older Evidence comments alone (never edit or delete one) and never rewrite the PR body's screenshots pointer line on a refresh (only add it when posting the first Evidence comment). If `upload` reports screenshots are off, isn't installed in the repo, or the PR has no ticket (so `upload.ts` has no `--issue` id), write one line in the PR body's **Evidence** section saying screenshots weren't taken and why, and carry on — it is not a stop. If you can't refresh the screenshots for an accepted screenshot Evidence finding (other than those off/unavailable states), list it under **Needs you**. Don't retake screenshots when your fixes don't change what a person sees, except to resolve an accepted screenshot Evidence finding. A missing `Design review:` or `Design review not run:` line in **Evidence** can be fixed in the PR body on the current pushed head without refreshing screenshots or repeating a completed critique.
6. **Ask for a re-review.** Post `review` as `pending` on the new head (or on the same head when a non-screenshot finding was answered without pushing, such as a pushback or a missing `Design review:` line in the PR body; never on an unchanged head for a screenshot-only refresh). Send the reviewer the last reviewed commit, the new head commit (noting when it is unchanged), any merge of the default branch between them along with the merge-overlap test result from [step 2](#2-brief-the-reviewer), any new Evidence comment and any off-state, unavailable-upload, or design-review line from the PR body, and what happened to each open finding: fixed (with the commit and test, or the new Evidence comment), pushed back (with the reason), filed (with the issue) or left to the person. In Orca, run `orca orchestration send --to dispatch:<id> --subject "Re-review PR #<n>" --body "$(cat <path>)"` and end your turn; it reopens a worker that has closed. Outside Orca, continue the same subagent if the host can; otherwise start a new one with the brief and the earlier findings.

After round 3, change nothing more on your own — except raising ratings, correcting Merge Danger reasons and result lines, resolving a missing or stale screenshot Evidence finding on the current head, the final check's conflict repair, and fixes the person explicitly directs when settling **Needs you** items (which get no fourth review) — and go to the report.

## 5. Report

When the loop ends, report the result per **Comment shape**. When the review pushed commits, run `do-implement`'s [final check](../do-implement/SKILL.md#final-check) on the head as the last step before posting, after any **Needs you** fixes. It confirms the head's checks and that the head still merges cleanly. A default branch that only moved on during the review doesn't restart the loop or need another push. A head it can't get to `MERGEABLE`, and any merge requirement it finds, go under **Needs you**.

Write the **full report** first to a file (never inline with shell escapes). It is reference detail per **Comment shape** (free of the word and prose limits) and holds the file paths, line numbers, commit hashes, and test names kept out of the short report:

```markdown
**Reference detail:** YYYY-MM-DD — Review: <👍 or 👎> <the last verdict, such as happy, or not happy until 2 are fixed><, N left to you, when items remain under Needs you>

**Reviewer:** <agent, model, effort, and Orca worker or host subagent>. Covered <the whole PR / changes since `<sha>`>. <N> rounds, last reviewed `<sha>`. <Named in the arguments. / Named by the Runner: <the line's reason>. / The skill's default.>

**Findings:**

1. `<severity>` `<file:line>` <the finding in a few words>. <Fixed in `<sha>`, test `<name>` / Fixed in `<sha>`, not re-reviewed / Fixed in Evidence comment <URL> / Pushed back: <reason>; the reviewer <dropped it / kept it> / Filed as <ID> / Left to you / Still open>.

**Checks:** <when the head is past the last reviewed commit, your own full check on the head; when the review pushed commits, the head commit the final check found `MERGEABLE`, and whether it was behind the default branch; any `review` status that wasn't posted, and why>.

**Follow-ups:** <each filed issue on its own line, or None>.

**Needs you:**

- <each finding left to the person, and each finding still in the verdict after round 3, with what is left to decide>
```

Leave out **Needs you** when nothing is listed under it. A `happy` review has no findings list when the first round found nothing; say "None" there.

Post the reports in this order:

1. **PR comment:** post the full report on the PR (`gh pr comment <n> --body-file <path>`), since `gh pr comment` prints the comment's URL. Then post the last round's result on the commit it reviewed, linked to that URL, per [the review status](#the-review-status); if that fails, note it in the full report and update the PR comment (`gh pr comment <n> --edit-last --body-file <path>`).
2. **Issue detail comment:** when there is a ticket, post the full report as a separate **detail comment** on the issue per **Comment shape** whenever findings, files, commits, or other details were cut from the short comment.
3. **Short issue comment:** when there is a ticket, post the **Review** comment on the issue per **Comment shape**. Open with the **Review** dateline (`YYYY-MM-DD — Review: <👍 or 👎> <verdict>`, adding `, <N> left to you` when items remain under **Needs you**), followed by `👉 **Needs you:**` when any items remain (using numbered choices with lettered options when the reader must decide) or the next action (such as `👉 **Merge:**`), any risk or follow-up the reader must act on, and a **Checks** line only when a check failed, was skipped, or is still running. Omit lists of what was fixed and passing checks. Close with a bullet list of labeled links per **Comment shape**: act-on links in action order (such as the PR), plus at most one context link (the issue detail comment, or the PR full report when no separate detail comment was posted).

When items remain under **Needs you**:

- **Someone in the session:** ask them about each item first, act on their answers (more fixes go through the loop's verify-and-push rule, and get one more re-review only if the round cap allows), then post the reports with what is still left.
- **Nobody in the session:** never wait before posting — post the reports and `review` status first. The PR stays a draft, the issue's status and assignee don't change, and this is not a stop or a failed run. Outside Orca (no `ORCA_*` variable set), end after the short session report; in Orca (any `ORCA_*` variable set), also alert with the unread dot and ask lettered choices last, below.

**In Orca**, once the reports are posted, replace the 🔍 mark: 👍 when the last verdict is `happy`, even with items under **Needs you**, and 👎 for anything else. It tells the person the review is over and it's their move. When nobody is in the session and items remain under **Needs you**, mark the workspace unread in this same step (`orca worktree set --worktree current --unread --json >/dev/null 2>&1 || true`); a report with nothing under **Needs you** sets no dot. Do this after the reports and `review` status (before any question card), so nothing in the review overwrites it if no one answers, and ignore a failure for either flag as with the 🔍 mark. `do-closeout`'s ✅ replaces it later.

```sh
m=👎  # 👍 when the last verdict is happy
b=$(git branch --show-current) && [ -n "$b" ] && orca worktree set --worktree current --display-name "$m ${b##*/}" --json >/dev/null 2>&1 || true
```

Send a short session report per **Comment shape** (omit lists of what was fixed and passing checks; close with act-on links in action order plus at most one context link; end on the **Next move** line), then end the session unless **Ask last** applies below:

```markdown
<👍 or 👎> **Review: <verdict><, N left to you when items remain>.**

👉 **Needs you:**
- **<Lead>:** <action first, or numbered choices with lettered options per Comment shape; omit when none>

❌ **Checks:** <failed, skipped or still-running check; omit when checks pass>

- [PR #<n>](<PR URL>)
- [Full report](<PR comment URL>)

<👉, ⏳ or ✅> **Next move: <you, an agent or automation, or nobody>.** <per Comment shape, such as "Merge PR #<n>.">
```

**Ask last (in Orca, when nobody is in the session):** when any `ORCA_*` environment variable is set and items remain under **Needs you**, only after every report above, the `review` commit status and the 👍/👎 mark (with `--unread`) are posted:

- **Never wait before posting.** Nothing in the reports, statuses or tracker comments depends on the card being answered. A card that is dismissed or never answered leaves the review exactly as posted, including the report's **Next move** line.
- **Point at the card.** When a card will follow, the closing report ends on `👉 **Next move: you.** Answer the card below.`
- **Ask lettered choices.** Ask each numbered **Needs you** item that has lettered options with the agent's question tool (`AskUserQuestion` in Claude Code), one question per item, with the same options and the recommended option first. The tool's own "Other" covers free text. Items without lettered options get the alert only. An agent with no question tool alerts and ends as today. Outside Orca, skip this step and end as today.
- **Act on the answer.** Treat an answer as the attended path does: explicitly directed fixes still apply after round 3 (overriding the loop's no-further-changes rule for maintainer-answered items), go through [the loop](#4-the-loop)'s verify-and-push rule, and get one more re-review only if the three-round cap allows (no fourth review; run `do-implement`'s [final check](../do-implement/SKILL.md#final-check) on the head if commits were pushed). Then post a short follow-up comment on the issue (when there is a ticket) and the PR per **Comment shape** saying what was chosen and what is still left. Per [the review status](#the-review-status), always post the final `review` commit status on a new re-reviewed commit linked to the PR follow-up comment even if the pass/fail result did not change; when no new round ran, recompute the last reviewed commit's `review` status from the remaining items, link the PR follow-up comment, and leave any unreviewed head past it unmarked. Update the 👍/👎 mark if the verdict changed, and clear the unread dot when nothing is left (`orca worktree set --worktree current --read --json >/dev/null 2>&1 || true`, ignoring failure). Finally, say in the session what was chosen and what is still left, in a short follow-up that ends on a fresh **Next move** line.

## Boundaries

- Never mark the PR ready, merge it, or change the issue's status or assignee.
- Never lower the PR's merge-risk rating (its **Merge Danger** section); only the maintainer does. Raising one the reviewer found too low is part of [the loop](#4-the-loop).
- One PR, its own branch, and this checkout only.
- Never edit or delete an Evidence comment; a refresh is always a new PR comment.
- The reviewer stays read-only. If it edits, commits, pushes, uploads screenshots or comments anyway, stop the loop and put what it did under **Needs you**.
