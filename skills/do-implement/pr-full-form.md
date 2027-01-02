# Pull request body: full form

Read this when [pr-template.md](pr-template.md)'s **Pick a form** chooses **Full form**, or whenever a PR has steps under **What you need to do**. All rules in [pr-template.md](pr-template.md) apply.

## Examples

Optional Mermaid diagram (one-sentence plain summary directly above):

Each person sees only their orchestra's sections.

```mermaid
flowchart TD
  A[Open sections] --> B{Orchestra set?}
  B -->|Orchestra A| C[Show A's sections]
  B -->|Orchestra B| D[Show B's sections]
  B -->|None| E[Show nothing]
```

**Needs you** with choices:

```markdown
👉 **Needs you:**

1. **Revert risk:** is a revert still a two-way door?
   - **a. Yes (recommended):** leave Merge Danger as it is.
   - **b. No:** change it to one-way and say why.
```

## Full-form skeleton

Use `⚠️` on the verdict line for a one-way door or wide blast radius, `❌` when checks fail, and `✅` otherwise:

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

## What you need to do steps

Every PR body has `## What you need to do` (in both forms). List every step, including what closeout runs, keeping only checkbox groups that have steps.

Open each step with who runs it (the label is for the reader; closeout judges the step itself):

- **Closeout runs it:** an **After merge** or **After pulling** step with an exact command, which `do-closeout` runs after merge without asking. A production deploy counts only where the repo's `AGENTS.md` allows closeout to run production deploys. Git actions on the branch/worktree, manual checks, and steps on another machine aren't runnable by closeout, even with a command.
- **You run it:** every other step, including every **Before merge** step.

Write each step so the maintainer needs no guesswork:

- **Something to paste:** under the checkbox, a fenced block with the exact command or prompt, then a `Pass:` line on what a pass looks like.
- **Existing state:** point at an existing issue, branch, or file; never ask the maintainer to create a scratch one.
- **Refresh first:** when the PR changes installed skills or a locally installed service, the first **After pulling** step is the repo's upkeep or reinstall command from its README (if any) with its pass line.
- **Setup:** when the PR changes what a checkout needs (dependencies, generated files, local tools), an **After pulling** step runs `scripts/setup`, never the install commands inside it.
- **New shell:** every **After pulling** command must work in a clean login shell at the repo root (`env -i HOME="$HOME" "$SHELL" -lc '<command>'`), with no leftover env vars, `cd`, or activated toolchain; rehearse and fix the step or `scripts/setup` until it passes. Never rehearse a command that changes a live service (a production deploy) or can't be undone: use its dry run if it has one, otherwise check only that the command exists, and note in **Evidence** that it wasn't run.
