---
name: do-implement
description: Take one implementation issue from the issue tracker to a verified draft PR. Check that it is dispatchable, claim it, build and verify the change, open the draft PR, work the hosted checks, and hand off to `do-closeout` once the PR merges.
disable-model-invocation: true
---

Take one implementation issue (id like `ABC-123` or URL) to one verified **draft** PR, then work hosted checks until ready for the maintainer. Never merge; closeout runs via `do-closeout` after merge.

Sibling files: check issues against `do-refine`'s [dispatch-gates.md](../do-refine/dispatch-gates.md) and read the lifecycle from [brief-template.md](../do-refine/brief-template.md); PR bodies follow [pr-template.md](pr-template.md).

## Workspace values

Read the **tracker doc** (`AGENTS.md`'s link, or `docs/issue-tracker.md`; another repo's checkout comes from `orca repo list --json`) once before touching the tracker; "per X" cites a heading in it. Repo commands, review rule (PR autopilot), playbooks, and do-not-edit rules live in `AGENTS.md` and its linked docs. If any needed value or command is missing, ask the user, use their answer, and offer to add it or run `do-repo-setup`.

Reach the tracker only through **Tracker** access. Probe it once with `GetCurrentUser` (or equivalent); access is unavailable only if that call fails (truncated/deferred tool lists don't count). On failure or unauthorized access, stop — never fall back to a browser, app, or raw API.

## Delegated runs

Applies when the prompt says `Delegated run` (nobody is watching).

- **Claim check.** Passes only when `delegate` is set to an agent app, whatever assignee or ready/in-progress status. Unset or non-agent-app delegate is an unrelated active claim → **Stops**.
- **No field writes.** Cloud Inbox's `launched` write-back owns assignee and status; only check the dispatch label per **Dispatch targets**.
- **Default calls.** Never stop during the run to ask product or design questions (except design-review findings [step 6](#6-design-review) holds back, which stay unfixed under **Needs you**). Pick the option closest to the brief, linked decisions, and repo patterns; break ties toward easiest to reverse. Accepted brief test seams count as agreed; if none are named, pick an existing public seam consistent with the brief. Record each call (question, choice, why) for **Questions along the way** ([step 9](#9-open-the-draft-pr)). Unattended non-delegated runs make default calls the same way. Only after the closing report in [Final check](#final-check) may a delegated Orca run alert and ask lettered **Needs you** choices with a question card.
- **Stops.** Every permitted stop still holds: failed dispatch gate, unrelated active claim, wrong repo, failed tracker probe or missing permissions, testing skill not located/read, verification that won't pass, three failed fix rounds, and [Boundaries](#boundaries). On any stop: comment per **Comment shape** with what stopped the run, what comes next, and "undelegate to release" (skip comment only if the tracker probe failed); write no fields; set the **Orca mark**; stop. A blocked stop gets the unread dot only, never a question card.
- **Bad calls.** Fix invalid tracker arguments and retry; only a failed probe means unavailable.

**Before ending a run** (delegated or not), confirm either a verified draft PR matching the issue or an evidenced permitted stop. An unread comment, unrun test, unchecked env signal, or unattempted prerequisite is work remaining, not a blocker; verify suspected blockers with a tool first. In a delegated run, a stop counts only after its stop comment posts or the probe fails.

**Orca mark.** On every permitted stop when any `ORCA_*` env var is set, run this last from the checkout (after any stop comment/field writes, or immediately on a failed probe), ignoring failures; never clear it (a verified draft PR leaves the name alone). In a delegated run, also mark unread (`orca worktree set --worktree current --unread --json >/dev/null 2>&1 || true`) and stop without a question card.

```sh
b=$(git branch --show-current) && [ -n "$b" ] && orca worktree set --worktree current --display-name "❌ ${b##*/}" --json >/dev/null 2>&1 || true
```

## 1. Read and check

1. **One issue.** If several are named, ask which to take first.
2. **Fetch** the issue and all comments (comments can amend the brief). Link issues for the user as `[<ID>: <title>](<URL>)`; in final reports and tracker comments, keep links in the closing list per **Comment shape** (PR bodies keep their own format).
3. **Dispatchable.** Implementation issue (no `wayfinder:` label), in ready or claimed status per **Issue statuses**, passing every gate in [dispatch-gates.md](../do-refine/dispatch-gates.md) (blockers done, no open human gate). Delegated runs use **Claim check** above; non-delegated runs also accept in-progress issues assigned to you, while issues assigned to someone else without delegation are unrelated active claims. On a failed gate or unrelated claim, stop and name it (per **Stops** when delegated).

   **Resuming:** if your branch or PR exists, check it out and continue from where it stands (usually [step 4](#4-build) or [step 10](#10-work-the-hosted-checks)). A PR only behind the default branch whose head checks passed goes straight to [Final check](#final-check). Any pushed change still goes through [step 8](#8-verify-and-push). Never open a second PR.
4. **Repo.** Read the repo tag from the description; if missing, resolve per **Repo routing** and add it as the first line of **Agent brief** per [brief-template.md](../do-refine/brief-template.md). Confirm `origin` matches and run **Repo routing**'s cross-check. On any unresolved repo or mismatch, stop and name the required repo (per **Stops** when delegated) — never guess or work in another repo.
5. **Context.** Read Context, linked decisions/specs, and **Touches:** code; use the repo's domain language if it keeps a glossary. When reading code, here and in later steps, search first, then read only the range you need, in shell reads (`cat`, `sed`) as well as the host's file tool. Read a whole file only when it's short or you're changing most of it.

## 2. Claim

Before any other work:

- **Delegated:** run **Claim check** and write no fields per [Delegated runs](#delegated-runs); stop on failure.
- **Non-delegated:** assign yourself, move to implementing status (or the single claimed status like `In Progress`), and set the dispatch target label per **Dispatch targets** from host env signals (never the model; plain CLI label only when no orchestrator signal is set). If already in progress and claimed by you or a dispatch integration for this run, only check the label.

If unable to start after claiming (won't build, missing access), comment per **Comment shape** with what stopped it and what comes next; non-delegated moves back to ready and unassigns; delegated follows **Stops**.

## 3. Ask before guessing

On an open product/design fork or AC-vs-code conflict, ask if someone is in the session; otherwise make a default call per [Delegated runs](#delegated-runs). Make small reversible calls inside the brief yourself, noting them in PR Summary only if relevant to a reviewer.

## 4. Build

1. **Branch.** Keep a host-created branch whose name already contains the issue id (any case, e.g. `<prefix>/abc-123-…`). Otherwise use the name per **Pull requests** (if silent, the tracker's `gitBranchName`): switch if it exists locally or on `origin`; else rename a fresh host branch with no commits beyond default (`git branch -m <name>`); else branch from latest default. Never rename the default branch or a branch with another issue's commits. Keep host-required branch names; apply any PR autopilot branch label `AGENTS.md` requires when opening the PR.
2. **Test first.** Where there is a testable seam:
   - Confirm seams with the user before writing tests in an interactive run; otherwise take them per [Delegated runs](#delegated-runs).
   - Load `mattpocock-skills:tdd` (else bare `tdd`) via the Skill tool if present; otherwise read `SKILL.md` (searching installed-skill locations if needed). Stop only if unlocatable/unreadable: report what failed, stop per [Claim](#2-claim), and name `do-repo-setup` as next step.
   - Follow TDD (red → implement → green); a red test starts implementation, never a handoff.
3. **Check as you go.** Run typecheck and touched test files per `AGENTS.md`. If a required dependency (e.g. `node_modules`) is missing, run `scripts/setup` once (if absent, the `orca.yaml` setup command) and retry — never run setup just because the worktree is new.
4. **Stay in scope.** Build only the brief's requirements and respect **Out of scope**. File anything else as a flat triage issue per **Issue statuses** (no parent, linked as related, short title, what you saw, this issue's project, Product label if obvious), and list each in PR `## Links` as `- Related to <ID>: [<title>](<URL>)` using the tracker URL (other phrasings change status).
5. **Follow repo rules.** Follow playbooks touched by the change; never edit files `AGENTS.md` forbids.
6. **Help.** When `AGENTS.md` has `## Help` and the brief's **Help:** line names an article, write or update it per the linked Help guide.

## 5. See it work

For changes a person can see or use (UI, sign-in), run the app per `AGENTS.md`, walk each AC by hand (in a browser where available), and record a numbered **Test plan** for the PR in the repo's format if any. Skip for invisible changes.

## 6. Design review

Run while the app from [step 5](#5-see-it-work) is still running and signed in, before reviewing your diff, only when the repo root has `.impeccable/config.json` and the change touches UI files a person can see. When triggered, read [design-review.md](design-review.md) and follow it. Otherwise skip this step and leave no design-review line in **Evidence**.

## 7. Review your own diff

Manually review the diff against the default branch. Fix findings, or explain in PR Summary why a finding stands.

## 8. Verify and push

1. Merge the latest default branch and commit everything with plain imperative subjects.
2. In Factory Verifier repos, run `scripts/factory-verifier preflight` after merging and committing, before **every** push (any code change needs fresh evidence; an already-verified tree or message-only amend reuses evidence). Repos without Verifier run `AGENTS.md`'s full check.
3. Push only the verified commit. `FACTORY_VERIFIER_OVERRIDE="<reason>"` requires explicit user authorization for that push and a non-empty reason. Main advancing can change the merge result.
4. Once the PR is open, update Summary, Evidence, or Merge Danger on any later push that makes them wrong. Start every PR body update, here or later, from the live body (`gh pr view <number> --json body -q .body > <path>`), never from a file saved earlier (reviews may have raised a rating). After each later push, rate the whole diff again per **Rate merge risk** in [pr-template.md](pr-template.md) and raise any rating it calls for; only the maintainer lowers one. When a later push changes what a person sees, retake and upload screenshots as a new Evidence comment per [screenshots.md](screenshots.md) (leave older Evidence comments alone; never rewrite the PR body's screenshots pointer line).

## 9. Open the draft PR

- **Title** per **Pull requests**: plain imperative subject ending with `(<ID>)`, e.g. `Fix the login redirect bug (ABC-123)`.
- **Body:** follow [pr-template.md](pr-template.md) (repo PR template wins), adding any doc closeout line `AGENTS.md` asks for. Write to a file and send with `gh pr create --body-file <path>` (or `gh pr edit --body-file <path>`), never inline shell escapes.
- **Merge Danger:** rate per **Rate merge risk** in [pr-template.md](pr-template.md).
- **Questions along the way:** after Summary, list [step 3](#3-ask-before-guessing) default calls and applied [step 6](#6-design-review) choices (1–3 word bold lead, question, choice, why, within template limits); omit when none.
- **Length:** check against [pr-template.md](pr-template.md)'s **Length** limit before sending, cutting in its order.
- Open as a **draft**; never mark ready by hand.
- **Screenshots:** for changes a person can see, once the draft PR exists and its head is pushed, read [screenshots.md](screenshots.md) to capture, upload, and post a new Evidence PR comment.
- Post the **PR opened** comment per **Comment shape**: dateline, any **Needs you** item or non-passing/running check (no done-gist or passing checks), and closing links (act-on links in action order such as the PR, plus at most one context link such as the detail comment). Put **Questions along the way**, declined design-review findings, test names, or cut detail in a separate **detail comment** on the issue per **Comment shape**, linked from the PR opened comment and PR body. Leave the issue in progress (automation moves it to review; skip any host prompt to change status).

## 10. Work the hosted checks

Once the draft PR is open (or when resuming at checks), read [hosted-checks.md](hosted-checks.md) and follow it through **Final check**. End any checks watcher or background command before finishing.

### Final check

Read [hosted-checks.md#final-check](hosted-checks.md#final-check) before reporting a PR ready or waiting for review (including when `do-review` sends you here).

## After the merge

Closeout runs only after merge via sibling [`do-closeout`](../do-closeout/SKILL.md). An unmerged PR never makes the issue done, however green its checks.

## Boundaries

- One issue, one PR; never merge or mark ready.
- Never set review/done status or post a completion comment before merge.
- Never set priority beyond **Priority**; never push unverified without maintainer say-so.
- Ask open product decisions when someone is in the session; otherwise make the default call ([Delegated runs](#delegated-runs)), except design-review findings [step 6](#6-design-review) holds back (ask live, or leave unfixed under **Needs you** when unattended).
- Never end without a verified draft PR or a permitted stop ([Delegated runs](#delegated-runs)).
