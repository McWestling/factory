---
name: do-factory-fridays
description: Review the days since the last Factory Fridays report for repeated prompts, spend and process friction, write one Linear report, and file the findings the maintainer picks to Triage.
disable-model-invocation: true
---

The maintainer starts this skill by hand with `/do-factory-fridays`. There is no schedule or launcher. One run inspects the days since the previous report across all four inputs, publishes one Linear report document, asks the maintainer which proposed fixes to file, and files only the ticked ones to Triage.

## Workspace values

Read the **tracker doc** named in `AGENTS.md` (or `docs/issue-tracker.md`) before touching Linear. Look up **Tracker**, **Team**, **Issue statuses**, **Labels**, **Priority**, **Comment shape**, and **Factory Fridays** (the initiative where reports live, and the optional first window start). Never hard-code the initiative name here.

Probe the tracker once via `GetCurrentUser` before reading or writing Linear.

## 1. Find the window and the previous report

1. Look up the initiative named under **Factory Fridays** in the tracker doc and list its non-trashed documents.
2. Find the latest document whose title matches `Factory Fridays: <start> to <end>` (comparing `<end>` dates).
3. **Window rule:** compute one inclusive UTC-day window `<start>` through `<end>` (`YYYY-MM-DD`) and apply it to all four inputs:
   - **`<start>`:** the day after the previous report's `<end>` date.
   - **`<end>`:** the last complete UTC day (yesterday in UTC — the UTC date before the current UTC date, so an in-progress UTC day is never cut short).
4. **First run:** when no prior `Factory Fridays: <start> to <end>` document exists on the initiative, `<start>` is `2026-12-30` (the day after the one-off review ends), or the start date under **Factory Fridays** in the tracker doc if it sets a different one.
5. **No full day remaining:** if `<start>` is after `<end>` (for example, the previous report already ends on or after the last complete UTC day, or a configured start such as `2026-12-31` on `2026-12-31` UTC leaves no complete UTC day), tell the maintainer there are no new complete UTC days to review and stop before collecting any inputs or publishing a report.
6. Read the previous report document (when present) so step 3 can compare headline numbers against it.

If Linear is unavailable (`GetCurrentUser` fails), fall back to `2026-12-30` (or ask the maintainer for the start date in chat), apply the same `<end>` rule (last complete UTC day; stop before collecting or publishing if `<start>` is after `<end>`), mark Linear as a missing input, and continue with the remaining inputs.

## 2. Collect all four inputs

Run all four inputs on every run using the same inclusive UTC-day window (`<start>` through `<end>`). Each input's commands, queries, and pitfalls live in its own file beside this `SKILL.md`:

1. **Transcripts and token spend:** [transcripts.md](transcripts.md)
2. **GitHub Actions bill per repo:** [actions-bill.md](actions-bill.md)
3. **Per-workflow Actions split:** [actions-split.md](actions-split.md)
4. **Linear friction sweep:** [linear-friction.md](linear-friction.md)

**Missing inputs never stop the run.** When an input cannot be read (missing `user` scope on `gh`, GitHub API 403/limit, Linear unavailable, or missing local transcript directories), record which input is missing and why, and carry on with the rest.

## 3. Write the report before asking

Create one Linear document on the initiative named under **Factory Fridays** in the tracker doc, titled:

`Factory Fridays: <start> to <end>`

Write the report **before** asking the maintainer which findings to file. (If Linear is unavailable, present the full report in chat instead and note that the Linear document could not be created.)

Include these sections in order:

1. **Headline numbers vs. previous report:** a few lines comparing Claude API-equivalent spend (explicitly labeled as an API-equivalent estimate, not actual billing), GitHub Actions net and gross spend (and minutes), top repeated prompts, and Linear friction counts against the previous report. Note when a run is the first baseline with no prior report to compare against.
2. **Missing inputs** (only when any input failed): name each missing input and why it could not be read.
3. **Agent transcripts:** short version, ranked repeated prompts (including newly named asks from unmatched prompts), token spend breakdown, and ranked costliest habits — each finding with counts and a proposed fix or `Nothing`.
   - **Explain Claude usage estimates:** state plainly in the published report that Claude dollar figures are API-equivalent estimates from token usage, not actual billing or money paid on a subscription, and label Claude dollar figures as API-equivalent estimates (both individual habits and totals, such as "$42 of $58 API-equivalent estimate").
   - **Weigh plan capacity before recommending a model switch:** consider the subscription's remaining allowance (unused plan capacity) and weekly reset timing before proposing a switch to a cheaper model — using unused capacity ahead of a weekly reset is not wasted spend. When remaining allowance or reset timing is unknown, state that explicitly instead of assuming the estimated amount could be saved, and weigh that uncertainty before recommending a switch.
4. **GitHub Actions spend:** short version, spend per repo, workflows ranked by cost, proposed simplifications (or `Nothing`), and confidence notes (including any `[bill minus rest]` workflow or 404 deleted repo).
5. **Linear work:** what was read, headline numbers, ranked friction patterns with counts, example issue ids, and a proposed fix or `Nothing`, plus notable one-offs.

**Privacy:** include counts, patterns, and short redacted excerpts only. Never include secrets, credentials, or long transcript text. Keep intermediate extraction files outside any repo and never upload or commit them.

## 4. Hand-back

Only **after** the report document is written:

1. Show **one** question card (`AskUserQuestion` with multi-select, or a numbered list in chat when the tool is missing) listing the top findings that have a proposed fix. Omit findings whose proposed fix is `Nothing`. Give each item a concise label, its count/cost, and the proposed fix.
2. Wait for the maintainer's selection.
3. For each finding the maintainer ticks, file one flat issue in Linear per the tracker doc:
   - Status: the triage status per **Issue statuses** (`Triage`).
   - Priority: **No priority** per **Priority**.
   - Labels: the matching Product label per **Labels** when obvious.
   - No parent issue (flat issues per **Team**).
   - Body: what the review found, the counts/cost, the proposed fix, and a link to the report document.
4. **File nothing unticked.**
5. End with a short report per **Comment shape**: lead with a status emoji and bold verdict, list any missing input or follow-up the maintainer must act on under `👉 **Needs you:**` (omit when none), close with the labeled link list (the report document and any filed Triage issues), and end on the **Next move** line.

## Boundaries

- Never run on a schedule or install a launcher.
- Never build the fixes a report finds or edit any existing skill or product repo.
- Never store run data anywhere besides the report document (keep temporary extraction files outside any repo and never upload them).
- Read transcripts only on the machine this session runs on.
- Always write the report before asking which findings to file, and file only ticked findings.
