---
name: do-closeout
description: Check that an agent thread is good to close, and finish what's left. Close out the issue after merge, run every unticked after-merge and after-pulling step that has an exact command, report local git state and loose ends, and give a Good to close or Not yet verdict, with a short checklist of what only a person can do and a next ticket when good to close.
disable-model-invocation: true
---

Run this at the end of a thread, before the user closes it. It answers one question: **is this closed out, and is the user good to close the thread?** It finishes the issue's closeout, so the user doesn't have to ask for each step.

This skill is one of the factory's `do-` skills and expects its siblings to be installed alongside it. It reads map rules from `do-refine`'s [maps.md](../do-refine/maps.md).

## Workspace values

Workspace values live in the **tracker doc**: the file `AGENTS.md` names, or `docs/issue-tracker.md`. A doc in another repo is read from that repo's checkout, found through `orca repo list --json`. Read it once, before you touch the tracker; "per X" cites a heading in it. Reach the tracker only through the doc's **Tracker** access. If that access is unavailable, say so, skip the tracker check and mark it open in the verdict.

## Running steps

This rule covers a merged PR's steps, in attended and delegated runs alike. The merge is the approval: run what it allows without asking.

- **What runs.** Every unticked **After merge** and **After pulling** step in the PR body, and every after-merge item from the repo's `AGENTS.md`, that has an exact command: one that runs as written, with no placeholder to fill in and no secret, sign-in or answer only a person can give. Judge the step itself, not its **Closeout runs it** or **You run it** label. **Before merge** steps never run.
- **Edited after the merge.** The merge approves only the PR body as it stood then, and a PR's author can still edit it. Before running any step from it, read `mergedAt` and the edit history: `gh api graphql -f query='query{viewer{login} repository(owner:"<owner>",name:"<repo>"){pullRequest(number:<n>){mergedAt userContentEdits(first:100){pageInfo{hasNextPage} nodes{createdAt editor{login}}}}}}'`. If anyone but the signed-in account (`viewer`) edited it at or after `mergedAt`, an edit names no editor, `hasNextPage` is true, or the history can't be read, every PR-body step stays open; say why in the report. Check again right before each step.
- **What stays open.** Git actions on the branch or worktree, manual checks, steps on another machine, and any step without an exact command.
- **Pass condition.** A step with a `Pass:` line passes on that line; a result that doesn't show it isn't a pass. A step without one passes on exit code 0, and the report says it passed on exit code only.
- **Production deploys.** Run one only when the repo's `AGENTS.md` says closeout may, as in `**Deploys:** Closeout may run production deploys.` Without such a line, leave every deploy step open and say once in the report that closeout deploys are off for this repo. A deploy is a command that changes a live service people or other machines use, as opposed to local setup or upkeep. A doubtful case counts as a deploy.
- **Main checkout.** Find it with `orca repo list --json`, matching the PR's remote, or without Orca as the first entry of `git worktree list`. Run `git pull --ff-only <remote> <default branch>` there, naming the remote that is the PR's repo rather than trusting the branch's upstream, only when all three guards hold: its working tree is clean, it is on the default branch, and it can fast-forward to that remote's default branch (already up to date counts). Then confirm it contains the PR's merge commit (`git merge-base --is-ancestor <merge commit> HEAD`) and run the **After pulling** steps from it. If any guard or that check fails, the pull and every **After pulling** step stay open: no stash, no branch switch. This fast-forward is the only exception to **Never**.
- **Where a deploy runs.** Always from the main checkout after that pull, even when it's listed under **After merge**, so it ships the merged code. Pull before the first deploy step; if a guard or the merge commit check fails, the deploy stays open too.
- **Order and failure.** Run the `AGENTS.md` items, then the **After merge** steps, then the **After pulling** steps, each in checklist order. Pass over a step that stays open, and leave open any later step that needs its result. Stop at the first step that fails, with no retry; that step and every later one stay open. Tick each passed step in the PR body per the [checklist procedure](#pr-after-merge-checklist).
- **Steps with no box.** An `AGENTS.md` item has no box in the PR body. When it passes, or the user says it's done or dismisses it, name it on one line in the completion comment, or in the comment a [partial landing](#2-tracker-closeout) gets: `**Repo steps (PR #<n>):** <step> done; <step> dismissed.` That line is its record, so it isn't unrecorded, and a later closeout of the same PR skips every item it names. Another PR on the issue runs its own.

## Delegated runs

A run is **delegated** when its prompt says `Delegated run`. Nobody is in the session, so these rules replace the asking wherever a step names this section. A run without that line is **attended** and follows every step as written, including every **Ask first** rule.

- **No questions during the run.** Never ask before the closing report. Each step either runs or stays open per [Running steps](#running-steps), and every other item stays open; only after everything is posted in [the verdict](#6-verdict) may a delegated run in Orca alert and ask lettered **Needs you** choices with a question card.
- **Thread loose ends.** Skip [step 4](#4-thread-loose-ends): a fresh agent has no thread history.
- **Report.** Post the completion comment per **Comment shape** after the steps have run, and list every open step under **Needs you** in it, per the [checklist](#6-verdict). Give the usual [verdict](#6-verdict) in the session; in Orca, alert with the unread dot when items remain under **Needs you** and ask lettered choices last, per [the verdict](#6-verdict).

## 1. Find the issue

One issue per run:

1. The issue the user names, by id or URL.
2. Otherwise, the issue id in the current branch's name (for example `abc-123` in `user/abc-123-fix-login`).
3. Otherwise there is **no issue**: say so, skip [Tracker closeout](#2-tracker-closeout), and run the other checks.

Fetch the issue, its comments, and the PR linked to it or opened from its branch (`gh pr list --head <branch> --state all`). Identify the issue and the PR's state. Whenever you link an issue for the user, write it as `[<ID>: <title>](<URL>)`; in the final report and tracker comments, keep links in the closing link list per **Comment shape**. PR bodies keep their own format.

## 2. Tracker closeout

**Unmerged PR.** If the PR isn't merged, or there is no PR, change nothing in the tracker. Report what's still open: the PR's state (draft, open, closed), failing checks (`gh pr checks`), and acceptance criteria not yet met. Then skip to [the verdict](#6-verdict); the verdict is **Not yet**.

**Merged PR.** Check each item and fix what's missing yourself:

1. **Status.** If **Issue statuses** has a closing-out status (merged, closeout not finished), the done status waits for a **Good to close** verdict; [the verdict](#6-verdict) sets it. Otherwise, the issue is in the done status (the tracker's automation may already have set it).
2. The merged PR is linked on the issue.
3. The acceptance criteria that the merged change meets are checked off. Read the diff to decide; don't tick a criterion you can't confirm.
4. **Completion comment.** Waits for [the verdict](#6-verdict) so it reflects the final verdict, any open **Needs you** items from steps 3–5, and any **Public page** risk (partial landings post their own comment below instead).
5. If the issue sits on a map, update the map per [maps.md](../do-refine/maps.md). Set the map to its finished status only when it meets that file's [**Finished** rule](../do-refine/maps.md#project-status); with a closing-out status, that waits for [the verdict](#6-verdict), since this issue is still open until then.

**Partial landing.** If only some criteria landed, never set the done status, whatever the verdict. The issue stays in, or goes back to, the implementing status, with a comment per **Comment shape** saying what remains to act on, plus the **Repo steps** line from [Running steps](#running-steps) when there is one. Post it after the steps have run.

## 3. Local git state

Report, and change nothing:

- Uncommitted changes (`git status --short`).
- Commits not pushed to the branch's upstream, or a branch with no upstream.
- Stash entries made on this branch (`git stash list`, matched by branch name).
- Whether the branch is merged into the default branch (a merged PR counts, since squash merges don't show in `git branch --merged`).

## 4. Thread loose ends

A delegated run skips this step, per [Delegated runs](#delegated-runs).

Read back through this session for:

- Follow-ups promised but not filed ("I'll file a ticket for…", "worth a follow-up").
- Questions the user asked, or you asked, that never got an answer.
- TODOs said aloud and not done.

Check the tracker before listing a follow-up: one already filed isn't loose.

## 5. Doc closeout

Do whatever the repo's `AGENTS.md` (and the docs it links) asks for after a merge: an item with an exact command per [Running steps](#running-steps), any other per **Ask first** below. If it asks for nothing, say so.

### PR after-merge checklist

Read the merged PR's current body with `gh pr view <n> --json body`. Under **What you need to do**, find the **After merge** and **After pulling** checklists, each stopping at the next group or section. A missing section or checklist adds nothing. Ticked boxes (`- [x]` or `- [X]`) count as done; leave them out of **Needs you** and don't rerun them.

Leave out a step an earlier completion comment on the issue names as dismissed. Then, for each unticked step [Running steps](#running-steps) allows, in order:

1. Check the command and its effects against **Never** below. If it would touch git, branches or worktrees, report it for the maintainer instead of running it. Other after-merge commands may run; they aren't git actions on the thread's branch. An **After pulling** step runs only from the main checkout, once it includes the merge.
2. Run the command and judge its result by the step's pass condition. On a fail, keep the last line of the error for the report, and stop.
3. When a step passes, re-read the PR body, find that same step in the fresh body, and tick only its box. Save the fresh body to a file and use `gh pr edit <n> --body-file <path>`, preserving every other edit. If the step changed or can't be matched confidently, leave it unticked and report it as unrecorded. If saving fails, report that its completion is still unrecorded.

A failed, unrun, non-runnable or unrecorded step stays under **Needs you** and makes the verdict **Not yet**. If the user explicitly dismisses a step as no longer needed, it isn't open; putting it off isn't dismissal.

## What you may change

- **Do by yourself:** tracker closeout items, from [step 2](#2-tracker-closeout) and the verdict's **Status** and **Completion comment**, and the steps [Running steps](#running-steps) allows, ticking each one that passes.
- **Ask first:** list the loose ends and the doc closeout items with no exact command, ask about each item with AskUserQuestion where the client has it, otherwise in chat, and do each one only after the user says yes to it. File a follow-up as a new issue in the triage status per **Issue statuses**, linked to this issue as related.
- **Never:** touch git, branches or worktrees. No commits, pushes, stash drops, branch deletes or worktree removal; report them and let the user act. The guarded `git pull --ff-only` on the main checkout, per [Running steps](#running-steps), is the only exception. Setting Orca's display name or read/unread state in [the verdict](#6-verdict) isn't a git, branch or worktree change.
- **Delegated runs:** nobody is asked before the closing report. Run what [Running steps](#running-steps) allows and leave the rest open; in Orca, only after everything is posted in [the verdict](#6-verdict) may the run alert and ask lettered **Needs you** choices, and act on an approved answer per **Ask first**.

## 6. Verdict

Before giving the verdict, ask about any remaining items you can act on per **Ask first**; a delegated run skips these questions before the closing report, per [Delegated runs](#delegated-runs). After each approved action, recheck what is still open and ask the next questions until nothing actionable remains or the user declines or defers it. Then give the verdict below.

Send the closing verdict per **Comment shape**, as plain Markdown (never fenced): status emoji and bold verdict first, then `👉 **Needs you:**` (omit when nothing is open), then the [suggested next ticket](#7-suggested-next-ticket) on **Good to close**, and a closing bullet list of labeled links (act-on links in action order, plus at most one context link such as the PR), then the **Next move** line. A delegated run in Orca, and any attended run with an open checklist step, continue to **Ask last** below; every other run ends after the verdict.

✅ **Good to close.** (or ❌ **Not yet.**)

👉 **Needs you:**

- **<Lead>:** <action the reader takes>

- [<Label>](<URL>)

✅ **Next move: nobody.** Close this thread. (or the `you` or waiting form, per **Comment shape**; a suggested next ticket never makes it `you`)

**Checklist.** Every step still open goes under **Needs you**, in the order the reader does them, each with its command to paste when it has one. When a step failed, it leads, with its command and the last line of its error; the later steps follow, marked as not run. These commands don't count toward the word cap. For passed steps, add only one line before the closing link list when any had no `Pass:` line, here and in the completion comment: `⚠️ **Exit code only:** <steps> passed on exit code only.`

**Public page.** When the merged PR changed anything under `docs/public-page/` (`gh pr view <n> --json files`), add one line just before the closing link list: `⚠️ **Public page:** out of date until it is republished.` It doesn't change the verdict, and you change nothing for it. Include the same line in the completion comment.

The verdict is ✅ **Good to close** only when nothing is left under **Needs you**. Anything open (an unmerged PR, uncommitted or unpushed work, a loose end the user wants kept) makes it ❌ **Not yet**. Always write the emoji in front of the bold lead, so the verdict is easy to spot. A loose end the user dismisses isn't open.

**Status.** For a merged PR, when **Issue statuses** has a closing-out status and the landing wasn't [partial](#2-tracker-closeout), set the status before printing the verdict:

- **Good to close:** set the done status, then finish the issue's map per item 5 of [step 2](#2-tracker-closeout) if the map now meets the **Finished** rule.
- **Not yet:** leave the issue in the closing-out status. If it's in another status that isn't canceled or duplicate, move it there.

**Completion comment.** For a merged PR that wasn't [partial](#2-tracker-closeout), post one completion comment with a dateline per **Comment shape** once the verdict is settled (in both attended and delegated runs): the verdict, any open **Needs you** items, any risk (including the **Public page** line above when it applies) or follow-up the reader must act on, and closing links per **Comment shape** (act-on links in action order, plus at most one context link such as the PR). Omit what landed and empty follow-up lines, but keep the **Repo steps** line from [Running steps](#running-steps) when there is one. Post it even when automation already moved the issue on; it's the record that closeout ran. Skip it only if a completion comment with the same verdict and open items, and the same **Repo steps** line, is already there.

**Orca mark.** On **Good to close**, when any `ORCA_*` environment variable is set and the landing wasn't [partial](#2-tracker-closeout), mark the workspace ✅ in Orca's sidebar. Run it from this thread's checkout, and only when its branch is the PR's head branch (with no PR, the branch it started on); otherwise skip it. Ignore a failure: it never changes the verdict or reaches **Needs you**. A **Not yet** verdict leaves the name alone.

```sh
b=$(git branch --show-current) && [ -n "$b" ] && orca worktree set --worktree current --display-name "✅ ${b##*/}" --json >/dev/null 2>&1 || true
```

In a delegated run in Orca (any `ORCA_*` environment variable set), when the closing report lists anything under **Needs you**, also mark the workspace unread in this step (`orca worktree set --worktree current --unread --json >/dev/null 2>&1 || true`, ignoring failure); nothing under **Needs you** sets no dot.

**Step card.** Both kinds of **Ask last** ask about a checklist step only a person can finish with one question, naming the step and offering:

- **Done:** they did it or saw it pass. Tick its box in the PR body per the [checklist procedure](#pr-after-merge-checklist), or record it on the **Repo steps** line when it has no box.
- **Dismiss:** it's no longer needed. Drop it from **Needs you**, leave its box unticked, and name it as dismissed in the updated completion comment, so a later closeout skips it.
- **Later:** it stays open.

Ask about the step that failed and the steps left for a person, not about runnable steps that only wait on one of them. Run those per [Running steps](#running-steps) only once every step they need is done and no failed step before them is still open. Check the main checkout's guards again first: dismissing the pull or any other step never counts as a guard passing, and a step that needs a dismissed step's result stays open.

**Ask last (delegated runs in Orca):** when any `ORCA_*` environment variable is set and the closing report lists anything under **Needs you**, only after everything else is done and posted (the tracker updates, the completion comment, the **Orca mark** with `--unread`, and the closing verdict):

- **Never wait before posting.** Nothing in the tracker updates, completion comment, workspace mark, or closing verdict depends on the card being answered. A card that is dismissed or never answered leaves the closeout exactly as posted, including the report's **Next move** line.
- **Point at the card.** When a card will follow, the closing report ends on `👉 **Next move: you.** Answer the card below.`
- **Ask lettered choices.** Following `do-review`'s [Ask last](../do-review/SKILL.md#5-report) rule, ask each checklist step with its **Step card**, and each numbered **Needs you** item that has lettered options with the agent's question tool (`AskUserQuestion` in Claude Code), one question per item, with the same options and the recommended option first. The tool's own "Other" covers free text. Other items without lettered options get the alert only. An agent with no question tool alerts and ends as today. Outside Orca, skip this step and end as today.
- **Act on the answer.** Treat a yes as the approval **Ask first** requires (still honoring **Never** for git, branch, and worktree actions), act on a **Step card** as it says (or file or dismiss as chosen), then recheck the verdict. If the verdict or open **Needs you** items changed, update the issue's **Status** (and map when applicable), update the completion comment (or post an updated one per **Comment shape**), and set the ✅ **Orca mark** if the verdict became **Good to close** and the landing wasn't partial. Clear the unread dot when nothing is left (`orca worktree set --worktree current --read --json >/dev/null 2>&1 || true`, ignoring failure). Finally, say in the session what was chosen and what is still left, in a short follow-up that ends on a fresh **Next move** line.

**Ask last (attended runs):** when a checklist step is still open after the closing verdict, and everything else is posted as above, ask each one with its **Step card** straight away, in Orca or not; in an agent with no question tool, ask in chat. The rules above for never waiting, pointing at the card and acting on the answer apply here too.

## 7. Suggested next ticket

Only on **Good to close**. On **Not yet**, the next step is finishing this thread, so leave this out.

Pick one ticket, read-only; change nothing in the tracker:

1. The next unblocked issue in the ready status per **Issue statuses** on the closed issue's map, if it sits on one.
2. Otherwise, the top issue in the `Factory: Ready` view per **Views** with the same Product label.
3. If neither has one, omit **Next ticket** and stop.

Add `👉 **Next ticket:**` inside the end-of-session report per **Comment shape**, opening with the action and naming the ticket by id in prose, and placing `[<ID>: <title>](<URL>)` first in the closing link list (before at most one context link, such as the PR):

- **Implementation issue:** one line telling the user to delegate it to an agent in the tracker, with no command, repo or level.
- **Decision ticket** (a `wayfinder:` label): one line telling the user to delegate it to an agent in the tracker, with no fenced `/do-refine` command, paste block, repo or level.
