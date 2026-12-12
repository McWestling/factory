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
  - **No tables.**
  - **No `text` blocks as visuals.** Apart from the one Mermaid diagram, a fenced code block holds only something to paste, such as a command or prompt.
  - **At most one visual:** use a screenshot when the change is something a person can see. Otherwise use at most one top-to-bottom Mermaid diagram (`flowchart TD`), only for a real flow or branching: at most six boxes, labels of four words or fewer, in plain words with no code expressions, function signatures or SQL. Put a one-sentence plain summary immediately above the visual.
  - **Nested bullets:** at most one level, and only for the lettered options of a choice.
- **Length:** a PR body is at most 200 words above `## What you need to do`, **Needs you**, **Questions along the way**, any Mermaid block, and **Links** included. In a repo's own template, count only the words you write. Check it before opening the PR, and after any body rewrite: `sed '/^## What you need to do/,$d' <body file> | wc -w`. Over 200 words, cut in this order until it fits:
  1. **Evidence:** extra check results, case-by-case outcomes, and mutation checks.
  2. **Summary:** secondary bullets, edge cases, and **Why** reasoning a reviewer doesn't need to judge the change.
  3. **Questions along the way:** reasoning, down to the question and the choice.
  4. **Merge Danger:** failure modes past the main one.

  Never cut the opening verdict line, **Needs you**, the **Place it** sentence, **Before** and **After** behavior, the line on what wasn't verified, the **Links** section (when present, including the issue link and any `Related to` lines), or any **What you need to do** step. A body still over 200 words after these cuts goes out as it is.
- **Detail goes on the issue:** whatever you cut for length (plus test names, file paths, commit hashes, case-by-case results, and full reasoning) goes in a detail comment on the tracker issue (opening with `**Reference detail:**`, per **Comment shape**). Link to it in `## Links` when you have the comment URL; on first open, before the comment is posted, the issue link already covers it.
- **Leave out:** preamble, file lists, review history, follow-up lists, post-merge closeout steps, and private details (people's names, machine names, workspace ids).

## Pick a form

- **Short form:** for tiny PRs, where nothing changes at runtime and reverting is trivial (a docs fix, a pinned dev tool, a typo).
- **Full form:** everything else.

Skill or template text that agents follow counts as a runtime change: agents run it. A change that migrates other repos' files (a tracker template change, say) is never trivial to revert, since a revert here won't undo what already ran there.

## Short form

Add `👉 **Needs you:**` second if the reviewer must decide or act. Drop `## Links` when there is no issue or other link.

```markdown
<✅, ⚠️ or ❌> **<Verdict, such as "Ready for review.">**

<A short paragraph: what was wrong or missing, and what this PR changes.>

**Why <choice>:** <reason behind the one choice a reviewer might question, when there is one.>

✅ **Checked:** <what you ran or compared, and that it passed.>

## Links

- [<ABC-123>: the issue](<issue URL>)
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

Full-form skeleton (use `⚠️` on the verdict and Merge Danger lines for a one-way door or a wide blast radius, `❌` when checks fail, and `✅` otherwise):

```markdown
<✅, ⚠️ or ❌> **<Verdict, such as "Ready for review.">**

👉 **Needs you:**

- **<Lead>:** <short action, when the reviewer must act.>

1. **<Choice lead>:** <short question, when the reviewer must choose?>
   - **a. <Option> (recommended):** <what happens.>
   - **b. <Option>:** <what happens.>

## Summary

<What the user or system can now do, in plain words.> <A sentence or two placing the change in the overall system.>

<One-sentence plain summary above one optional visual: a screenshot for visible changes, or one top-to-bottom Mermaid diagram for a real flow or branching.>

- **<Lead>:** <what one part of the change does, in plain behavior terms.>
- **<Lead>:** <up to five bullets; include what's deliberately left out when helpful.>

**Why <choice>:** <reason for the one choice that looks most surprising, when there is one.>

## Questions along the way

- **<Lead>:** <question, choice, and brief reason, only when default calls were made with nobody in the session.>

## Evidence

- ❌ **Before:** <what failed or was missing, in behavior terms.>
- ✅ **After:** <what works now, and that the repo's full check passes.>

**Test plan**

1. <step, only when a person can see or use the change.>

<One line on what wasn't verified, when something wasn't.>

## Merge Danger

<✅ or ⚠️> **<Two-way or one-way> door, <small, medium or wide> blast radius.** <Why, and the main thing that could break and for whom.>

## Links

- [<ABC-123>: the issue](<issue URL>)
- Related to <ABC-124>: [<title>](<issue URL>)
- [<Detail label, when detail went to a detail comment and its URL is known>](<comment URL>)

## What you need to do

<Only when a person must act. Open with "Merging changes nothing that's running." when that's true.>

👉 **Before merge**

- [ ] <step>

👉 **After merge**

- [ ] <step>

👉 **After pulling**

- [ ] <step>
```

Keep only the checkbox groups that have steps. Write each step so the maintainer can do it without working anything out:

- **Something to paste:** under the checkbox, a fenced block with the exact command or prompt, then one line on what a pass looks like.
- **Existing state:** point the step at an issue, branch or file that already exists. Never ask the maintainer to make a scratch one.
- **Refresh first:** when the PR changes installed skills or a locally installed service, the first **After pulling** step is the repo's upkeep or reinstall command from its README, if it has one, with its pass line.
- **Setup:** when the PR changes what a checkout needs (dependencies, generated files, local tools), an **After pulling** step runs `scripts/setup`, never the install commands it holds.
- **New shell:** every **After pulling** command must work in a new shell at the repo root, with nothing left over from your session: no exported variables, no `cd`, no activated toolchain. Before writing the step, run it that way (for example `env -i HOME="$HOME" "$SHELL" -lc '<command>'` from the repo root: a clean login shell) and fix the step or `scripts/setup` until it passes.
