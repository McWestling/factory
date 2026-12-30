# Pull request body

Every PR body a factory skill writes follows this template, unless the repo has its own (`.github/pull_request_template.md` or one its `AGENTS.md` names). The repo's template wins; the writing rules below still apply inside it. Fill the angle brackets from the work, and drop any part marked "when" that doesn't apply.

## Writing rules

- **Reader:** a developer who isn't on the project. They should understand the PR from the PR alone.
- **Place it:** say in a sentence or two where the change sits in the overall system.
- **Explain project names, not dev terms:** explain a project-specific name the first time it appears, using the repo's glossary where it covers it. Leave common, googleable dev terms (worktree, webhook, OAuth, pull request) unexplained.
- **Answer first:** open the body with a status emoji and the verdict in bold. Put **Needs you** second as short bullets (never a dense paragraph) when the reviewer must decide or act. Follow with what was done, then checks.
- **Choices:** when **Needs you** includes decisions, number each item (`1.`, `2.`) so the reviewer can name it. List its options one level down, lettered (`a.`, `b.`), so `"1a"` is a full answer. Put the recommended option first and mark it `(recommended)`, and write every choice so `"yes"` or `"go"` accepts all recommendations.
- **Wording:** keep sentences to 20 words at most, and paragraphs to three sentences at most. Keep bullets to two lines at most on a small tablet, each opening with a bold lead of one to three words (numbered steps, link bullets in **Links**, and steps under **What you need to do** are exempt).
- **Behavior, not mechanism:** say what changes for the user or the system. Allowed in prose: PR numbers, issue ids, a command to paste, and on-screen text in quotes. Keep out of prose: commit hashes, file paths, line numbers, and function, flag and test names. **Before** and **After** describe behavior; test names move to the detail comment on the issue.
- **Emojis:** use only these six, each in front of a bold lead, never as decoration:
  - `👍` `👎` for a review verdict.
  - `✅` for done or passing.
  - `❌` for failed or not done.
  - `👉` for what the reviewer must do.
  - `⚠️` for a risk, such as a one-way door or a wide blast radius.
- **Links:** put no links inside sentences. When there is anything to link, close the body above **What you need to do** with a short `## Links` section of labeled links, one bullet per line; drop the section when there is nothing to link. When the PR has an issue, include its id in the body in either form so the tracker links the PR.
- **Layouts:**
  - **No tables,** except the **Merge Danger** table (see [Rate merge risk](#rate-merge-risk)), whose ratings open with `✅` or `⚠️`.
  - **No `text` blocks as visuals.** Apart from the one Mermaid diagram, a fenced code block holds only something to paste, such as a command or prompt.
  - **At most one visual:** the PR body holds no images; screenshots go in dated Evidence comments on the PR. Use at most one top-to-bottom Mermaid diagram (`flowchart TD`), only for a real flow or branching: at most six boxes, labels of four words or fewer, in plain words with no code expressions, function signatures or SQL. Put a one-sentence plain summary immediately above it.
  - **Nested bullets:** at most one level, and only for the lettered options of a choice.
- **Length:** a PR body is at most 200 words above `## What you need to do`, **Needs you**, **Questions along the way**, any Mermaid block, and **Links** included. In a repo's own template, count only the words you write. Check it before opening the PR, and after any body rewrite: `sed '/^## What you need to do/,$d' <body file> | wc -w`. Over 200 words, cut in this order until it fits:
  1. **Evidence:** extra check results, case-by-case outcomes, and mutation checks.
  2. **Summary:** secondary bullets, edge cases, and **Why** reasoning a reviewer doesn't need to judge the change.
  3. **Questions along the way:** reasoning, down to the question and the choice, plus a brief why for each applied design-review choice.
  4. **Merge Danger:** detail in a reason past the main failure.

  Never cut the opening verdict line, **Needs you**, the **Merge Danger** result line and **Relearning** reason, the **Place it** sentence, **Before** and **After** behavior, the Evidence screenshots line (pointer or off-state), the Evidence design review line (`Design review:` or `Design review not run:`), the line on what wasn't verified, the **Links** section (when present, including the issue link and any `Related to` lines), or any **What you need to do** step. A body still over 200 words after these cuts goes out as it is.
- **Detail goes on the issue:** whatever you cut for length (plus test names, file paths, commit hashes, case-by-case results, declined design-review findings, and full reasoning) goes in a detail comment on the tracker issue (opening with `**Reference detail:**`, per **Comment shape**). Link to it in `## Links` when you have the comment URL; on first open, before the comment is posted, the issue link already covers it.
- **Leave out:** preamble, file lists, review history, follow-up lists, tracker closeout (moving the issue, its completion comment; PR steps still go under **What you need to do**), and private details (people's names, machine names, workspace ids).

## Pick a form

- **Short form:** for tiny PRs, where nothing changes at runtime and reverting is trivial (a docs fix, a pinned dev tool, a typo).
- **Full form:** everything else.

Skill or template text that agents follow counts as a runtime change: agents run it. A change that migrates other repos' files (a tracker template change, say) is never trivial to revert, since a revert here won't undo what already ran there.

## Rate merge risk

Every PR body has a `## Merge Danger` section: one result line, then a table rating four things. The short form carries only the result line. Write the result line's bold lead exactly as shown, so a script can read it:

```markdown
✅ **Low risk:** <the worst case, in a few words.>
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

- **Undo:** `One-way door` when reverting the PR leaves something changed. That means data deleted or rewritten, email or payments sent, files written in other repos, or an interface others already use. It includes the effects of the PR's own merge steps. A migration that only adds is `Two-way door`. Data a command rebuilds from the repo is `Two-way door`, such as a local or CI test database, the rows a test writes there, or seed data that setup reloads. Seed or demo data in a deployed environment counts the same as live data, even when a command can reload it: a merge or deploy step that rewrites or deletes it is `One-way door`, and a step that only adds stays `Two-way door`.
- **Blast radius:** `Small` when the worst case is one feature misbehaving while people carry on. `Medium` when it could break a critical flow: sign-in, permissions, payments, secrets, other people's data, or the product's main job. `Wide` when it could break the whole product or several repos.
- **Relearning:** `None` when everything people already use stays where it was and works as it did. New things beside it, bug fixes that make something work as expected, and polish are `None`. `Some` when something people use is moved, renamed, removed or works differently. The reason says who is affected and what to tell them. "People" includes the maintainer using Factory's own commands and skills.
- **Only you:** `Nothing`, or `Steps` with the reason listing the steps only the maintainer can do, such as creating an API key. A step an agent or closeout can run, such as pulling `main` and running setup, isn't one.

**Rate from the diff, not the ticket.** Rate what this PR's diff does, not the feature the ticket names. Whether you write the ratings or review them, take these steps before sending:

1. **Undo:** list what merging and deploying this PR leaves behind: data rewritten or deleted (leave out what the **Undo** rule calls rebuildable, but keep deployed seed or demo data), email or data sent outside, files in other repos, and tickets or names an agent sets. Any of these is `One-way door`.
2. **Blast radius:** list the shared code the diff touches (components, hooks, guards, triggers, workflows). Rate by everything that uses it, not only the feature in the ticket.
3. **Relearning:** look for anything people already use that is moved, renamed, put in a menu or given a new default. Any of these is `Some`.

The rules:

- **Low risk:** only when the ratings are `Two-way door`, `Small`, `None` and `Nothing`. Anything else is `Needs you`.
- **Unsure:** pick the riskier rating.
- **Specific reasons:** each reason is about this PR, never the scale's generic wording. For example: "Medium: could make payments inaccessible for people with an old autopay entry."
- **Emojis:** `✅` on a rating that allows low risk, `⚠️` on any other.

## Short form

Add `👉 **Needs you:**` second if the reviewer must decide or act. Drop `## Links` when there is no issue or other link.

```markdown
<✅, ⚠️ or ❌> **<Verdict, such as "Ready for review.">**

<A short paragraph: what was wrong or missing, and what this PR changes.>

**Why <choice>:** <reason behind the one choice a reviewer might question, when there is one.>

✅ **Checked:** <what you ran or compared, and that it passed.>

<When the repo root has `.impeccable/config.json` and the change touches UI files a person can see, include "Design review: 24/40, 14 of 17 findings fixed." or "Design review not run: <reason>." Omit otherwise.>

## Merge Danger

<✅ **Low risk:** or ⚠️ **Needs you:**> <a few words, per Rate merge risk.>

## Links

- [<ABC-123>: the issue](<issue URL>)

## What you need to do

<Steps as in the full form, or the one no-steps line.>
```

## Full form

Example of a Mermaid diagram:

Each person sees only their orchestra's sections.

```mermaid
flowchart TD
  A[Open sections] --> B{Orchestra set?}
  B -->|Orchestra A| C[Show A's sections]
  B -->|Orchestra B| D[Show B's sections]
  B -->|None| E[Show nothing]
```

Example of **Needs you** with choices:

```markdown
👉 **Needs you:**

1. **Revert risk:** is a revert still a two-way door?
   - **a. Yes (recommended):** leave Merge Danger as it is.
   - **b. No:** change it to one-way and say why.
```

Full-form skeleton (use `⚠️` on the verdict line for a one-way door or a wide blast radius, `❌` when checks fail, and `✅` otherwise):

````markdown
<✅, ⚠️ or ❌> **<Verdict, such as "Ready for review.">**

👉 **Needs you:**

- **<Lead>:** <short action, when the reviewer must act.>

1. **<Choice lead>:** <short question, when the reviewer must choose?>
   - **a. <Option> (recommended):** <what happens.>
   - **b. <Option>:** <what happens.>

## Summary

<What the user or system can now do, in plain words.> <A sentence or two placing the change in the overall system.>

<One-sentence plain summary above one optional top-to-bottom Mermaid diagram, only for a real flow or branching.>

- **<Lead>:** <what one part of the change does, in plain behavior terms.>
- **<Lead>:** <up to five bullets; include what's deliberately left out when helpful.>

**Why <choice>:** <reason for the one choice that looks most surprising, when there is one.>

## Questions along the way

- **<Lead>:** <question, choice, and brief reason, only for default calls made with nobody in the session, or a design-review choice applied with or without someone in the session.>

## Evidence

- ❌ **Before:** <what failed or was missing, in behavior terms.>
- ✅ **After:** <what works now, and that the repo's full check passes.>

<When screenshots were posted, include "Screenshots are in the latest Evidence comment." (never rewrite it on a refresh). When screenshots are off or upload is unavailable (for example, no ticket), write one line saying they weren't taken and why. Omit for changes nobody can see; put no images in the PR body.>

<When the repo root has `.impeccable/config.json` and the change touches UI files a person can see, include one line: "Design review: 24/40, 14 of 17 findings fixed." (or "Design review not run: <reason>." when the skill or browser is unavailable). Put declined findings and their reasons in the issue's detail comment. Omit otherwise.>

**Test plan**

1. <step, only when a person can see or use the change.>

<One line on what wasn't verified, when something wasn't.>

## Merge Danger

<✅ **Low risk:** or ⚠️ **Needs you:**> <a few words, per Rate merge risk.>

| | Rating | Why |
|---|---|---|
| Undo | <✅ Two-way door or ⚠️ One-way door> | <reason specific to this PR> |
| Blast radius | <✅ Small, ⚠️ Medium or ⚠️ Wide> | <reason> |
| Relearning | <✅ None or ⚠️ Some> | <reason: who is affected and what to tell them> |
| Only you | <✅ Nothing or ⚠️ Steps> | <reason: the steps> |

## Links

- [<ABC-123>: the issue](<issue URL>)
- Related to <ABC-124>: [<title>](<issue URL>)
- [<Detail label, when detail went to a detail comment and its URL is known>](<comment URL>)

## What you need to do

<Open with "Merging changes nothing that's running." when that's true.>

👉 **Before merge**

- [ ] **You run it:** <step>

👉 **After merge**

- [ ] **Closeout runs it:** <step>

  ```sh
  <exact command>
  ```

  Pass: <what a pass looks like.>

👉 **After pulling**

- [ ] **You run it:** <step>
````

With no steps in any group, the section holds one line:

```markdown
## What you need to do

Nothing to do before or after merge.
```

Every PR body has this section, in both forms. List every step, including the ones closeout runs, so the maintainer sees all that happens around the merge. Keep only the checkbox groups that have steps.

Open each step with who runs it. The label is for the reader; closeout judges the step itself:

- **Closeout runs it:** an **After merge** or **After pulling** step with an exact command, which `do-closeout` runs after the merge without asking. A command that changes a live service (a production deploy) counts only where the repo's `AGENTS.md` says closeout may run production deploys. Git actions on the branch or worktree, manual checks, and steps on another machine aren't, even with a command.
- **You run it:** every other step, including every **Before merge** step.

Write each step so the maintainer can do it without working anything out:

- **Something to paste:** under the checkbox, a fenced block with the exact command or prompt, then a `Pass:` line on what a pass looks like.
- **Existing state:** point the step at an issue, branch or file that already exists. Never ask the maintainer to make a scratch one.
- **Refresh first:** when the PR changes installed skills or a locally installed service, the first **After pulling** step is the repo's upkeep or reinstall command from its README, if it has one, with its pass line.
- **Setup:** when the PR changes what a checkout needs (dependencies, generated files, local tools), an **After pulling** step runs `scripts/setup`, never the install commands it holds.
- **New shell:** every **After pulling** command must work in a new shell at the repo root, with nothing left over from your session: no exported variables, no `cd`, no activated toolchain. Before writing the step, run it that way (for example `env -i HOME="$HOME" "$SHELL" -lc '<command>'` from the repo root: a clean login shell) and fix the step or `scripts/setup` until it passes. Never rehearse a command that changes a live service (a production deploy) or can't be undone: use its dry run if it has one, otherwise check only that the command exists, and say in **Evidence** that it wasn't run.
