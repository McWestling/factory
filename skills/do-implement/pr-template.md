# Pull request body

Every PR body follows this template unless the repo has its own (`.github/pull_request_template.md` or named in `AGENTS.md`), which wins; the writing rules below still apply inside it. Fill `<…>` from the work and drop non-applicable "when" parts.

## Writing rules

- **Reader:** a developer outside the project; the PR stands alone.
- **Place it:** 1–2 sentences placing the change in the system.
- **Explain project names, not dev terms:** define project-specific names on first use (per repo glossary); leave common dev terms (worktree, webhook, OAuth, PR) unexplained.
- **Answer first:** status emoji + bold verdict first; **Needs you** second as short bullets (never a dense paragraph) when reviewer action/decisions are needed; then what was done, then checks.
- **Choices:** under **Needs you**, number decisions (`1.`, `2.`); list options one level down, lettered (`a.`, `b.`) so `"1a"` is a full answer. Put the recommended option first marked `(recommended)`, phrased so `"yes"` or `"go"` accepts all recommendations.
- **Wording:** <= 20 words/sentence; <= 3 sentences/paragraph; <= 2 lines/bullet on a tablet, opening with a 1–3 word bold lead (numbered steps, **Links** bullets, and **What you need to do** steps exempt).
- **Behavior, not mechanism:** state user/system behavior. Allowed in prose: PR numbers, issue ids, pasteable commands, on-screen text in quotes. Keep out of prose: commit hashes, file paths, line numbers, function/flag/test names (**Before**/**After** describe behavior; test names go in the issue detail comment).
- **Emojis:** only `👍` `👎` (review verdict), `✅` (done/passing), `❌` (failed/not done), `👉` (reviewer action), `⚠️` (risk: one-way door or wide blast radius) — always before a bold lead, never decoration.
- **Links:** no inline links. Close above **What you need to do** with `## Links` (labeled links, one bullet/line; drop when empty). Include the issue id so the tracker links the PR.
- **Layouts:** no tables except **Merge Danger** (ratings open with `✅` or `⚠️`); no `text` blocks as visuals (fenced blocks hold only pasteable commands/prompts or one Mermaid diagram); at most one visual (no images in PR body — screenshots go in dated Evidence PR comments; optional `flowchart TD` Mermaid only for real flow/branching, <= 6 boxes, <= 4-word plain labels, no code/signatures/SQL, with a one-sentence plain summary above it); nested bullets at most one level, only for lettered choices.
- **Length:** <= 200 words above `## What you need to do` (**Needs you**, **Questions along the way**, Mermaid, and **Links** included; in a repo template count only words you write). Check with `sed '/^## What you need to do/,$d' <body file> | wc -w` before opening and after rewrites. Over 200 words, cut in order:
  1. **Evidence:** extra check results, case-by-case outcomes, mutation checks.
  2. **Summary:** secondary bullets, edge cases, **Why** reasoning unneeded to judge the change.
  3. **Questions along the way:** reasoning, down to question and choice, plus a brief why for each applied design-review choice.
  4. **Merge Danger:** detail past the main failure.

  Never cut the opening verdict line, **Needs you**, **Merge Danger** result line and **Relearning** reason, **Place it** sentence, **Before**/**After** behavior, Evidence screenshots line (pointer or off-state), Evidence design review line (`Design review:` or `Design review not run:`), line on what wasn't verified, **Links** (including issue link and `Related to` lines), or any **What you need to do** step. Still over 200 words after cuts -> send as is.
- **Detail goes on the issue:** cut detail, test names, file paths, commit hashes, case-by-case results, declined design-review findings, and full reasoning go in an issue detail comment (`**Reference detail:**`, per **Comment shape**); link it in `## Links` once its URL is known (on first open, the issue link covers it).
- **Leave out:** preamble, file lists, review history, follow-up lists, tracker closeout (moving issue / completion comment; PR steps still go under **What you need to do**), and private details (people's names, machine names, workspace ids).

## Pick a form

- **Short form:** tiny PRs where nothing changes at runtime and reverting is trivial (docs fix, pinned dev tool, typo).
- **Full form:** everything else. Skill or template text agents follow counts as runtime; migrating other repos' files is never trivial to revert.

## Rate merge risk

Every PR body has `## Merge Danger`: one result line, then a four-row table (short form carries only the result line). Keep the result line's exact bold lead so scripts can read it:

```markdown
✅ **Low risk:** <worst case, in a few words.>
⚠️ **Needs you:** <what needs the maintainer, in a few words.>
```

```markdown
| | Rating | Why |
|---|---|---|
| Undo | ✅ Two-way door | A revert restores the old menu |
| Blast radius | ✅ Small | Only the Manage menu changes |
| Relearning | ⚠️ Some | Tell managers Billing is now under Integrations |
| Only you | ✅ Nothing | No step needs you |
```

- **Undo:** `One-way door` when reverting leaves something changed: data deleted/rewritten, email/payments sent, files written in other repos, or an interface others already use (including the PR's own merge steps). Additive migrations are `Two-way door`. Data a command rebuilds from the repo is `Two-way door`, such as a local or CI test database, the rows a test writes there, or seed data that setup reloads. Seed or demo data in a deployed environment counts the same as live data, even when a command can reload it: a merge or deploy step that rewrites or deletes it is `One-way door`, and a step that only adds stays `Two-way door`.
- **Blast radius:** `Small` (one feature misbehaves while people carry on), `Medium` (critical flow: sign-in, permissions, payments, secrets, other people's data, or the product's main job), `Wide` (whole product or several repos).
- **Relearning:** `None` when existing user flows stay put (new things beside them, bug fixes, and polish are `None`). `Some` when something people (including the maintainer using Factory's commands/skills) already use moves, renames, disappears, or works differently; state who is affected and what to tell them.
- **Only you:** `Nothing`, or `Steps` listing actions only the maintainer can do (e.g. creating an API key); anything an agent or closeout can run isn't one.

**Rate from the diff, not the ticket.** Before writing or reviewing ratings:

1. **Undo:** list what merging/deploying leaves behind: data rewritten/deleted (leave out what the **Undo** rule calls rebuildable, but keep deployed seed or demo data), email/data sent outside, files in other repos, tickets/names an agent sets. Any of these is `One-way door`.
2. **Blast radius:** list shared code touched (components, hooks, guards, triggers, workflows); rate by everything that uses it, not only the ticket's feature.
3. **Relearning:** check for anything people already use that is moved, renamed, put in a menu, or given a new default. Any of these is `Some`.

Rules: **Low risk** only when ratings are `Two-way door`, `Small`, `None`, and `Nothing` (else `Needs you`). When unsure, pick the riskier rating. Write PR-specific reasons, never generic scale wording. Prefix low-risk ratings with `✅`, all others with `⚠️`.

## Short form

Add `👉 **Needs you:**` second when reviewer action/decisions are needed; drop `## Links` when empty.

```markdown
<✅, ⚠️ or ❌> **<Verdict, such as "Ready for review.">**

<Short paragraph: what was wrong/missing and what this PR changes.>

**Why <choice>:** <reason behind one choice a reviewer might question, when there is one.>

✅ **Checked:** <what you ran or compared, and that it passed.>

<When `.impeccable/config.json` exists and visible UI files changed, include "Design review: 24/40, 14 of 17 findings fixed." or "Design review not run: <reason>." Omit otherwise.>

## Merge Danger

<✅ **Low risk:** or ⚠️ **Needs you:**> <a few words, per Rate merge risk.>

## Links

- [<ABC-123>: the issue](<issue URL>)

## What you need to do

<Steps per [pr-full-form.md#what-you-need-to-do-steps](pr-full-form.md#what-you-need-to-do-steps), or "Nothing to do before or after merge.">
```

## Full form

For any PR not covered by **Short form**, or any PR with steps under **What you need to do**, read [pr-full-form.md](pr-full-form.md) for the full skeleton, examples, and step-writing rules.
