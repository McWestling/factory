# Issue tracker

McWestling's values-only tracker config (other repos link here from `AGENTS.md`). Keep headings stable: skills cite them by name.

## Tracker

- **Tool:** Linear, workspace **McWestling**.
- **Access:** Linear MCP only; unavailable only if `GetCurrentUser` fails.
- **Tools:** `GetCurrentUser`, `DescribeEntityTypes`, `RetrieveEntities`, `SearchEntities`, `ListTeams`, `ListIssueLabels`, `CreateIssueLabel`, `ListInitiativesInView`, `UpdateInitiative`, `ListIssueViews`, `ListProjectViews`, `ListDocuments`, `CreateDocument`, `UpdateDocument`, `ListIssues`, `CreateIssue`, `UpdateIssue`, `PostComment`, `ListProjects`, `CreateProject`, `UpdateProject`. Prefix with your Linear MCP server prefix (e.g. `mcp__linear__`, `mcp__claude_ai_Linear__`) and load by exact name; never search the catalog by keyword.
- **Load once:** load every Linear tool schema needed this session in one lookup, by exact name.
- **Select fields:** pass a field selection on every retrieve, search, and list call. Read an issue with this `selectByType` on `RetrieveEntities`, no `DescribeEntityTypes` first:
  `{"Issue": {"title": true, "url": true, "description": true, "status": true, "assignee": true, "delegate": true, "labels": true, "project": true, "relations": true, "comments": {"limit": 10}}}`
- **Fetch once:** don't re-fetch fields or pages already read this session unless time has passed and you're about to edit; request only what's missing.
- **Window long lists:** comments come oldest first. If `hasMore` is true, fetch the tail with `"offset": <max(10, totalCount - 10)>` first; read the newest ten across both pages, newest first; read older comments only when the brief or a comment points there.

## Team

- **Name:** McWestling | **Key:** `DO` (`DO-<number>`)
- **Scope:** one team holds every product and company issue.
- **Flat issues:** no parents (including follow-ups); link related work as related.

## Issue statuses

| Status | Meaning |
| --- | --- |
| `Triage` | Captured, not yet reviewed. Default for new issues. |
| `Backlog` | In a map, not ready yet. |
| `Todo` | Ready; blockers still decide if work can start. |
| `🗺️ Refining` | Claimed, with a `wayfinder:` label. |
| `🛠️ Implementing` | Claimed, any other issue (including draft PRs). |
| `🔍 In Review` | PR out of draft and ready to merge (draft PRs stay `🛠️ Implementing`). Set only by Linear's GitHub automation, never agents. |
| `🧹 Closing Out` | PR merged, closeout not finished. Set by Linear's GitHub automation on merge; `do-closeout` sets `Done`. |
| `Done` | Decision resolved, or closeout finished. |
| `Canceled` | Declined or won't do. |
| `Duplicate` | Duplicate of another issue. |

## Project statuses

When charting, updating, or closing maps (`do-refine`, `do-triage`, `do-closeout`), read [tracker-reference.md#project-statuses](tracker-reference.md#project-statuses).

## Priority

Not used. Leave every issue at **No priority**.

## Labels

- **Product** (single-select): matches the product's initiative.
- **Dispatch target** (single-select): see [Dispatch targets](#dispatch-targets).
- **Bug:** concrete defect (a Triage item without it is a muse).
- **Decision types:** `wayfinder:research`, `wayfinder:grilling`, `wayfinder:prototype`, `wayfinder:task`.
- **Retired, never apply:** `ready-for-agent`, `ready-for-human`, `needs-triage`, `needs-info`, `wontfix`, `wayfinder:map`, the `Repo` group, `Conductor`, `Linear/Codex`, `Linear/Cursor`, `Orca/Cursor`, and any label with `retiredAt`.

## Tool stack

When choosing infrastructure or running repo setup (`do-refine`, `do-repo-setup`), read [tracker-reference.md#tool-stack](tracker-reference.md#tool-stack).

## Initiatives

Each product has an initiative matching its Product label whose description opens with `Repo:` (see [Repo routing](#repo-routing)). Company work has none.

## Repo routing

- **Source:** product initiative description opens with `Repo: owner/name` or `Repo: none` (several products may share a repo); the only product-to-repo mapping.
- **On the issue:** `` `[repo=owner/name]` `` (or Linear-escaped `\[repo=…\]`) in the description overrides everything.
- **Lookup:** Product label → matching initiative → its `Repo:` line (one hop; never infer elsewhere).
- **Cross-check:** PRs linked to other issues of the same product; a mismatch stops work.
- **Unresolved:** no tag and `Repo: none` (or no `Repo:` line); no default repo.

## Dispatch targets

| Label | Use it when |
| --- | --- |
| `Orca` | Dispatched from Orca |
| `Claude` | Claude Code outside Orca |
| `Codex` | Codex outside Orca |

Records where work was dispatched from, not the session host or model. Set on start: any `ORCA_*` env var means `Orca`. **Default target:** `Orca`. Never suggest a legacy target.

## Views

When opening, checking, or updating views (`do-triage`, `do-refine`, `do-repo-setup`), read [tracker-reference.md#views](tracker-reference.md#views).

## Triage

When running `do-triage`, read [tracker-reference.md#triage](tracker-reference.md#triage).

## Factory Fridays

When running `do-factory-fridays`, read [tracker-reference.md#factory-fridays](tracker-reference.md#factory-fridays).

## Comment shape

These rules apply to every Linear comment and every skill's end-of-session report.

- **Word cap:** 100 words.
- **Order:** lead with a status emoji and the verdict in bold (or a dateline on Linear comments), then **Needs you** as short bullets (never a dense paragraph).
- **Action first:** every bullet and sentence opens with the action the reader takes. Steps appear in the order the reader does them, with qualifiers and reasons after the action or left out. Example: "Dispatch now: DO-2315 first, then DO-2314. No overlap."
- **Relevance test:** a line stays only if the reader would act differently, or couldn't act, without it. Delete a failing line; never move it to the detail comment. Always fails: lists of what changed or was fixed, a gist of what was done, passing checks (a ✅ or 👍 verdict already means they passed), reasons outside required dateline fields, restatements, empty sections ("Follow-ups: none"), and items for a later session. Always passes: the verdict, **Needs you**, the next action, a risk, a failed, skipped or still-running check, and a follow-up the reader must act on.
- **Present state:** a result, when stated at all, says how the thing behaves now, never a before-and-after comparison.
- **Choices:** under **Needs you**, number each item so the reader can name it. List a choice's options one level down, lettered (so "1a" is a full answer), with the recommended option first and marked, phrased so "yes" or "go" accepts every recommendation.
- **Wording:** sentences of 20 words at most; paragraphs of three sentences at most; short bullets (two lines at most on a tablet), each opening with a bold lead of one to three words.
- **Allowed in prose:** PR numbers, issue ids, a command to paste, and on-screen text in quotes.
- **Kept out of prose:** commit hashes, file paths, line numbers, and function, flag and test names. Put them in a detail comment.
- **Emojis:** only 👍 👎 (review verdict), ✅ (done or passing), ❌ (failed or not done), 👉 (what the reader must do), ⚠️ (a risk, such as a one-way door or wide blast radius), and ⏳ (waiting on an agent or automation, in the **Next move** line only). Place each in front of a bold lead, never as decoration.
- **Links:** none inside sentences. Close the text with a bullet list of labeled links, one per line, holding only what the reader would open next, in the order of the actions above it, plus at most one context link (the map or the PR). An issue only mentioned gets no link.
- **Next move:** a session report, in chat only, ends on one line after the closing link list that says who acts next. Linear comments and PR bodies never carry it. It is the report's only next-action line; **Needs you** and lists of optional follow-on work stay as they are.
  - **You:** `👉 **Next move: you.** <first action, or "N items above">`
  - **Waiting:** `⏳ **Next move: <actor>.** <what it is doing>; nothing needed from you.`
  - **Nobody:** `✅ **Next move: nobody.** Close this thread.`
  - **Who:** exactly one name. `you` whenever anything is under **Needs you**; otherwise a running or queued agent or automation, by its glossary name (such as Autopilot or Hopper; the list isn't fixed); otherwise `you` when the work still waits on the reader, such as a PR to merge; otherwise `nobody`.
  - **Thread only:** the line answers for this thread's work. Optional follow-on work, such as tickets to dispatch or a suggested next ticket, never makes it `you`.
- **Layouts:** no tables; no fenced `text` blocks as visuals (a fenced block holds only something to paste); at most one Mermaid diagram, drawn top to bottom, only for a real flow or branching (six boxes at most, labels of four words or fewer), or a screenshot instead when the change is visible; nested bullets one level down, only for a choice's lettered options.
- **Detail comment:** anything a skill cuts to stay under the cap (such as findings with files and commits, test names, case lists, or full questions) goes in a separate comment on the issue, opening with `**Reference detail:**` (free of these limits). Point to it in one line from the short text or its closing link list.

Datelines in use (first line of a Linear comment, `YYYY-MM-DD — <summary>`, except where noted):

- **Triage route:** `YYYY-MM-DD — Triage: <Route>. <reason>.`
- **PR opened:** `YYYY-MM-DD — PR opened: PR #<n>`
- **Evidence (PR comment):** `YYYY-MM-DD — Evidence: screenshots at <short sha>`
- **Review:** `YYYY-MM-DD — Review: <👍 or 👎> <verdict>`, adding `, <N> left to you` when items remain under **Needs you**
- **Back to Triage:** `YYYY-MM-DD — Back to Triage: <reason>.`
- **Decision resolved:** a `## Resolution (YYYY-MM-DD)` heading

## Pull requests

- **Title:** plain imperative subject ending with ` (DO-<number>)`, e.g. `Fix the login redirect bug (DO-<number>)`.
- **Branch:** Linear's `gitBranchName` (from `RetrieveEntities`) or the host's existing branch when its name contains the issue id. Keep the host's prefix (it distinguishes delegated vs attended work); never invent or prefix one yourself.
- **Review:** each repo's `AGENTS.md` sets its review rule (PR autopilot, who marks ready, who merges).
