---
name: do-repo-setup
description: Set up a repo for the factory skills. Points AGENTS.md at the home repo's tracker doc when the values live in another repo, removing any local copy; otherwise writes the repo's values-only tracker doc (`docs/issue-tracker.md`) from Linear and a fixed template, asking only what neither settles, and links it from AGENTS.md. It points AGENTS.md at the shared principles doc when the home repo has one. It writes the repo's own Review rule into AGENTS.md, offers to let closeout run production deploys, copies the Tool Stack's scripts-language rule into AGENTS.md, links the repo's Help guide under `## Help` when it has one, offers to run the Adding a repo blocks on the Tool Stack's service pages, fills in any missing parts of the README's non-developer intro, writes a first public page when the repo has none, moves the repo's setup into `scripts/setup` when it has any, installs Factory Verifier and optional Autopilot, offers to install or update the pinned Impeccable skill for the current agent, offers to turn on Impeccable's design feedback for this clone, and installs the dev-port convention in a repo with a dev server. Re-running fills gaps and offers each template line the doc has drifted from. It ends by offering a draft PR of what it wrote.
disable-model-invocation: true
---

The other factory skills (`do-post-its`, `do-triage`, `do-refine`, `do-implement`, `do-closeout`) hold all of the procedure and none of the workspace values. Those values live in one short **tracker doc**, kept in one **home repo**; every other repo's `AGENTS.md` points to it. Your job is to set the repo you are in up so the other skills can run here: point it at the home repo's doc, or, when this repo is the home repo or there is no other, write the doc here. If the repo has something to set up, you give it [`scripts/setup`](#7-setup-script). If it has a dev server, you also install the [dev-port convention](https://github.com/mcwestling/factory/blob/main/tools/orca/README.md), so parallel Orca workspaces each get their own ports.

Setup is opinionated and deterministic: the same Linear workspace always gives the same doc. The doc is the template in [tracker-template.md](tracker-template.md), copied verbatim, with only its `{{…}}` slots filled from Linear. Never reword, reorder or add to the template's text.

The run asks at most one round of easy questions. It reports whether dependencies are usable, saying "Looks good, we're set up!" only when they are, and offers a draft PR when it wrote files. Never end with a list of notes for the user to parse.

## Linear

Use the Linear MCP server for every read. If it is unavailable or unauthorized, stop and report that; don't fall back to a browser, the app, or the API. Write to Linear only when the user picks that option in a question.

## Machine check

Run this before anything else; it asks nothing, so it doesn't count toward the question round.

- **`gh`:** run `gh auth status`. If `gh` is missing or the command fails, stop and tell the user to install it or run `gh auth login`, then run setup again.
- **Upstream skills:** inspect the current agent's advertised skills for `grilling`, `domain-modeling`, `research`, `prototype`, `tdd`, `codebase-design` and `code-review`, either all prefixed `mattpocock-skills:` or all bare from `mattpocock/skills`. The last two support upstream TDD. Use the agent's existing plugin list and skills-CLI list/lock to distinguish an enabled installation from one merely cached on disk. An installation that this session cannot discover is pending, not usable. Do not invoke a dependency just to check setup: it may start an interview or edit files.
- **Impeccable:** when the current agent is Claude Code, Codex or Antigravity, run `node impeccable.ts <agent> --check` (the `impeccable.ts` beside this file), with `<agent>` as `claude`, `codex` or `antigravity`. Skip it for any other agent. When the agent's own plugin list has an enabled `impeccable@…` plugin, don't run it either: that plugin already provides the skill, so treat it as `conflict.` and name removing that plugin as the way to let Factory manage it. See [Impeccable](#impeccable). When the line isn't `conflict.` or `failed.` and the repo has `.impeccable/config.json` at its root, also run `node impeccable-hooks.ts status <repo root>`. See [Design feedback](#design-feedback).
- **Orca:** recommended, never required. It's found if any `ORCA_*` environment variable is set or `orca` is on the `PATH`. If not, carry on and mention it in [Finish](#10-finish).

### Dependency installation

Factory owns the workflow; [Matt's upstream skills](https://github.com/mattpocock/skills#installation-30-second-setup) supply the supporting practices. Install the full upstream set so its sibling calls and references are supplied too. Use one form per agent, and only target the agent running setup. On a Mac, `npm run setup` in the home repo's checkout follows these same rules for the agents it's run for, so mention it when the dependencies are missing.

- **Already usable:** keep the existing form; offer no install. If both forms are present, report the duplication for the maintainer to resolve; do not install or remove anything.
- **Installed but undiscovered:** request a fresh session of the current agent and rerun setup; do not install another form.
- **Missing or partial:** include the dependency question in step 3. Prefer the plugin when the current agent supports it. Keep an existing CLI installation on the CLI route rather than adding a plugin over it. Use the current upstream installation instructions for other plugin-capable agents.

Commands for a missing plugin:

```sh
# Claude Code only
claude plugin install mattpocock-skills@claude-plugins-official
# Codex only
codex plugin marketplace add mattpocock/skills
codex plugin add mattpocock-skills@mattpocock
```

For an agent without plugin support, or to complete an existing CLI installation:

```sh
npx skills add mattpocock/skills --skill '*' -g -a <current-agent> -y
```

Replace `<current-agent>` with that agent's skills-CLI identifier (for example `claude-code`); resolve it from the installer's supported agents, never guess or use `--all`. Never run `-y` without `-a`. This may use the installer's shared canonical store; it must create links only for the selected agent. Never install the CLI form for an agent already using the plugin. Before a CLI install, check whether its shared store would also expose bare skills to another plugin-enabled agent on this machine. If it would, defer the install and report the conflict so the maintainer can choose one form for the affected agents; do not build alternate storage or wrappers.

After the step 3 answer, run only the approved route, then recheck the current agent's discovery. On failure or skipped install, report missing dependencies. When installed but not advertised, say: "Dependencies installed; start a fresh session and rerun do-repo-setup before using do-refine or do-implement." Continue independent repo setup, but keep overall setup pending.

### Impeccable

Factory pins one release of the [Impeccable](https://github.com/pbakaus/impeccable) design skill, and installs it per agent at user level, the same way `npm run setup` does on a Mac. The script checks the release against its pinned digest, and installs no hooks, settings, subagents or repo files. The check writes nothing to the agent's skills or engine. Each line it prints starts with `impeccable (<agent>):` and then a state:

- **`install.` or `update.`:** include the Impeccable question in step 3.
- **`adopt.`:** a copy Factory didn't install already matches the pin. Include the adoption question in step 3.
- **`current.`:** ask nothing.
- **`conflict.` or `failed.`:** ask nothing. Factory left the copy as it is; report the line in [Finish](#10-finish).

After the step 3 answer, run `node impeccable.ts <agent>` for **Install** or **Update**, or `node impeccable.ts <agent> --adopt` for **Let Factory manage it**. Skipping or leaving it runs nothing.

### Design feedback

Impeccable can check UI edits as an agent makes them, and feed its findings back to the agent. Factory turns this on per clone, never per repo or for everything. Hooks registered in each app's user settings run a small Factory check on every edit and stop in every repo. The check starts Impeccable only when all of these hold, and otherwise does nothing:

- The edit is in a clone the person approved.
- The worktree has a valid `.impeccable/config.json` at its root.
- Neither that file nor `.impeccable/config.local.json` sets `hook.enabled` to `false`.
- The launcher is the copy Factory installed, unchanged.

One approval covers every agent app Factory manages Impeccable for (Claude Code, Codex and Antigravity) and every linked worktree of the clone. Factory keys it by the clone's Git common directory, in Factory's state folder on this Mac, never in the repo. A separate clone of the same repo needs its own approval. The first approval registers the hooks in every app Factory manages Impeccable for. Each later `npm run setup` refreshes them and adds any app configured since. Factory leaves a settings file untouched when it already runs Impeccable without Factory's check, or isn't valid JSON, and says so.

The status line reads `impeccable hooks: the clone at <path> is approved.` or `… is not approved.` When it isn't approved, include the design feedback question in step 3. When it is, ask nothing.

After the step 3 answer, for **Turn on design feedback**, run `node impeccable-hooks.ts approve <repo root>` after any Impeccable install, and report its lines. Then tell the person to restart each agent app to load the hooks. Codex also asks them to approve the new hooks with `/hooks`. Claude Code and Antigravity load them on restart, with their usual prompts.

To turn it off, when the person asks, run `node impeccable-hooks.ts revoke <repo root>`. That turns it off for every app and worktree of the clone at once. The hooks stay registered and do nothing there. A person can also turn it off for one repo by setting `hook.enabled` to `false` in `.impeccable/config.json`, or for their own checkout in `.impeccable/config.local.json`.

## 1. Find what exists

1. **Tracker doc path:** Find it through `AGENTS.md`, which names either a path in this repo or a doc in another repo (like `docs/issue-tracker.md` in `owner/name`); read another repo's doc from its checkout, found through `orca repo list --json`. If `AGENTS.md` names none, use `docs/issue-tracker.md`.
   - **Pointer repo:** `AGENTS.md` names a doc in another repo, so that repo is the **home repo** and this one is settled: never ask the home repo question, never write a local doc, and never edit the home repo's checkout. Find its checkout in `orca repo list --json` by matching its `origin` remote, and read the doc there. If there is no checkout, no Orca, or no doc at that path, note it for [Finish](#10-finish). Skip the doc's gaps, drift and template questions below: they belong to the home repo's run.
   - **Otherwise:** list the candidate home repos for [step 3](#3-ask-once): each repo in `orca repo list --json`, other than this one, whose checkout holds a tracker doc and whose `AGENTS.md` doesn't point elsewhere. Without Orca there are none.
2. **Existing doc:** if it exists, read it. Every value already in it is settled: you never overwrite it, only fill gaps. A **gap** is a template heading that is missing or empty, or a line starting `TODO:`.
3. **AGENTS.md:** note whether it links the tracker doc, whether it has a `## Principles` pointer, any other links to a local doc, whether it has a `## Scripts` section (and, if not, whether it states a scripts rule elsewhere, such as a bullet on which language scripts use), whether it has a `## Help` heading (and whether the repo has a Help guide — a doc telling contributors how to write the repo's Help articles, such as `docs/help.md`; Help articles alone are not a guide), whether it says how PRs are reviewed (a **Review** line under `## Pull requests`), and whether it says if closeout may run production deploys (a **Deploys** line there, or the same rule elsewhere). Note any production deploy command the repo has: a `deploy` script, or one its docs tell a person to run.
4. **README:** read `README.md`, if any, and note which parts of the intro it has, using [step 6](#6-readme-intro)'s check, and whether `docs/public-page/README.md` exists.
5. **Setup and dev server:** read `scripts/setup`, the CI workflows, the `dev` script in the root `package.json` (the workspace root's, in a monorepo), `scripts/dev-port`, and `orca.yaml`. No `package.json` or no `dev` script means no dev server: skip [Dev ports](#8-dev-ports).
   When writing or checking `orca.yaml` setup, recommend setting Orca's setup policy to off by default in the repo settings. This lets Linear-only sessions start without installing dependencies; delegated `do-implement` runs still get setup from the Runner when they request it.
6. **Working tree:** note the current branch, whether this is the main checkout (the first entry in `git worktree list`) or a linked worktree, and which files `git status` already shows as changed, so [Finish](#10-finish) can tell setup's changes from the user's. Note the issue the run is for, when the user named one or the current branch name holds its id.

7. **Verifier:** even in pointer repos and repos without a dev server, check Git, Python 3.11+, authenticated `gh`, the contract, vendored files, hooks and root `prepare`. Keep the repo's Review rule from `AGENTS.md`, falling back to a repo-specific rule in the old local tracker doc before migration. Ignore the shared pointer to each repo's rule.
8. **GitHub:** confirm the destination against origin. Read its default branch, squash setting, effective rulesets, Actions variables, owner type (`gh api repos/<owner>/<repo> --jq .owner.type`) and reporter secret **names only**: the repo's own (`gh secret list`) and, for an organization-owned repo, the organization secrets available to it (`gh api --paginate repos/<owner>/<repo>/actions/organization-secrets --jq '.secrets[].name'`, which needs only repo access). A secret in either counts as present. Distinguish missing from unreadable. The shipped Verifier workflow targets `main`. For another default branch, flag the mismatch and defer hosted settings and Autopilot. Never guess a target or change protections you can't inspect.

## 2. Read Linear

When the run is for an issue, `RetrieveEntities` for its `title`, `url` and `gitBranchName`, in any repo. In a pointer repo, read the Tool stack, its Adding a repo blocks and the initiative mapping needed for the reporter. Otherwise, read in parallel:

- **Workspace and team:** `GetCurrentUser` selecting `organization` for the workspace name; `ListTeams`, ignoring retired teams.
- **Issue statuses:** `RetrieveEntities` on the team selecting `issueStates` (or `ListTeams` with `issueStates`), sorted by `stateType` then `position` for workflow order.
- **Labels:** `ListIssueLabels` with `includeGroups: true`, for the team and the workspace.
- **Initiatives:** `ListInitiativesInView`, with each description's first line.
- **Views:** `ListIssueViews` and `ListProjectViews`.
- **Tool stack:** `SearchEntities` with `entityType: "Document"` and query `Tool Stack`, then `RetrieveEntities` on the one titled exactly `Tool Stack`. Its **Scripts row** is the table row whose first cell is `Scripts`; its rule is that row's second cell.
- **Adding a repo blocks:** `RetrieveEntities` on each Linear document the Tool Stack links to, one hop only (never follow links from those pages). A page's **block** is the first ```` ```toml ```` code block under a heading that reads exactly `## Adding a repo`. Most pages have none; skip them silently.

## 3. Ask, once

Collect everything below that applies, and ask it all in one AskUserQuestion round (at most 4 questions per call; more calls only if needed). Write each question for someone new to the factory: say what you found in plain words, say what each option will do, and put the recommended one first. If someone new couldn't answer it, don't ask: use the default. Skip anything the existing doc already settles.

- **Home repo:** unless this is a pointer repo, ask once whether this repo's tracker values live in another repo. Ask it first, in its own call, since its answer decides which questions below apply. Offer each candidate from step 1 as `owner/name`, and **This repo holds them**; recommend the first candidate when there is one, otherwise **This repo holds them**. The user can type another `owner/name`. Picking another repo makes it the home repo and this a pointer repo for the rest of the run: check its doc as step 1 does, and skip the doc questions below. Picking this repo, or skipping, writes the doc here as usual.
- **Review:** if unsettled, offer Autopilot (recommended) or manual readiness and merge. Explain that once merged to the default branch, Autopilot marks same-repo drafts ready only when `verifier` passes, Hopper's `do-review` posts success on `review` for that head and there is no conflict. Confirm the repo has a review source. Falling behind alone is fine. It returns PRs it marked ready to draft if they stop qualifying. The `no-autopilot` label holds a PR. Autopilot neither needs Linear credentials nor comments there. A repo whose `AGENTS.md` review rule says Hopper runs Autopilot is already settled: keep the rule and don't offer the workflows.
- **Merges:** only with Autopilot and no settled choice, offer **Manual merges** (default) or **Enable low-risk squash merges** separately. Preview the exact repo variable change. Warn that token merges can skip push-triggered deploys. Respect existing settings, including a live `AUTOPILOT_MERGE=true`. If the rule and live setting disagree, flag it and ask before reconciling. Treat an enabled switch on a repo without Autopilot as a conflict before installing it. Defer activation unless the maintainer explicitly approves automatic merges or disables the switch. Never infer consent from enabling Autopilot.
- **Closeout deploys:** only when step 1 found a deploy command and no rule on closeout deploys, offer **Keep deploys off** (default) or **Let closeout deploy**. Name the command. Explain that after a merge `do-closeout` runs the PR's other steps by itself, and that this lets it run production deploys too, without asking. Never infer consent from the command, from Autopilot or from past deploys.
- **GitHub settings:** show only missing or differing settings from step 9, naming the destination, current and proposed values. Offer **Apply shown changes** or **Skip for now**. Exclude the merge switch from this approval. If new workflows must land first, explain what must wait. Ask nothing for matching settings.
- **Dependencies:** when the machine check finds missing upstream skills, offer **Install for this agent** (recommended) or **Skip for now**, naming the route and exact commands from [Dependency installation](#dependency-installation). If the current agent cannot be identified, ask which agent to target in this same round before running any installer.
- **Impeccable:** for `install.` or `update.`, offer **Install Impeccable** or **Update Impeccable** (recommended) or **Skip for now**, quoting the check's line. For `adopt.`, offer **Let Factory manage it** (recommended), so future runs keep it on the pinned version, or **Leave it as is**.
- **Design feedback:** when the clone is `not approved`, offer **Turn on design feedback** or **Not now** (recommended). Explain that it registers hooks in every agent app Factory manages Impeccable for. Those hooks run on every edit in every repo, but start Impeccable only in approved clones with `.impeccable/config.json`. The approval covers this clone's linked worktrees, not other clones, and the person can turn it off later by asking setup to.
- **Team:** more than one active team. Which one does this repo's work live in?
- **Repo line:** a product initiative whose first description line isn't exactly `Repo: owner/name` or `Repo: none`. Offer the likely repo (this one, if the name fits), `Repo: none`, and leaving it for later. Offer to write the answer to the initiative.
- **Product label:** an initiative with no Product label of the same name, or the reverse. Offer to create the missing label or skip.
- **Unknown names:** an issue status, or a label in the Dispatch target group, that the template doesn't have a row for. Ask what it's for, with your best guess as the first option.
- **Default target:** the Dispatch target group has no `Orca` label. Which tool should do work by default?
- **Missing views:** a `Factory:` view from the template that Linear doesn't have, or an initiative with status `Active` that has no shared `Work: <Product>` view. Say the user needs to create it by hand in Linear (the MCP can't), with the filters, grouping and row properties from the tracker doc's **Views** section (the template for a new doc); offer "I'll do it" or "Skip for now".
- **Dev command:** the `dev` script doesn't start the server itself (it calls a custom wrapper such as `node infra/scripts/dev-config.mjs`, or a task runner like `turbo dev`), so you can't tell with confidence how the server takes its port. Say in one sentence which file picks the port, then offer to edit that file so each workspace gets its own port, or to skip for now (every workspace keeps the current port). Never guess.
- **Scripts:** `AGENTS.md` has a `## Scripts` section whose text differs from the Scripts row's rule, with its Linear mentions written as links. Offer to replace the section's text with the rule (recommended) or keep it. If the Tool Stack has a Scripts row and `AGENTS.md` has no `## Scripts` section but states a scripts rule elsewhere, quote that rule and offer to move it into a new `## Scripts` section: **Move and use the Tool Stack's rule** (recommended) or **Move as written**. Skipping leaves `AGENTS.md` as it is.
- **Adding a repo:** before checking any blocks, run this to find Python. It goes through the absolute `PATH` entries in order, tries each one's `python3` and `python3.<minor>`, and prints the first that runs and reports Python 3.11 or newer. It skips relative entries, so a repo can't supply the interpreter.

  ```sh
  sh -c 'IFS=:
  for dir in $PATH; do
    case $dir in /*) ;; *) continue ;; esac
    for py in "$dir"/python3 "$dir"/python3.[0-9] "$dir"/python3.[0-9][0-9]; do
      [ -x "$py" ] || continue
      version=$("$py" --version 2>&1 </dev/null) || continue
      case $version in "Python 3.1"[1-9].* | "Python 3."[2-9][0-9].*) echo "$py"; exit 0 ;; esac
    done
  done
  exit 1'
  ```

  Use the printed path as `<python>` for every `adopt.py` call in this setup run. If it prints nothing, skip the blocks and name their pages in [Finish](#10-finish). Otherwise pipe each block to `<python> adopt.py check` (the `adopt.py` beside this file), from the repo root. The check only reads: it runs none of the block's commands, so it can't tell whether a service is already set up, and you must not run them yourself to find out. For each page whose check prints `applies: yes`, ask: **Run** (recommended) or **Skip for now**, naming the page, with the check's `done-check:`, `run:` and `maintainer:` lines verbatim in the option's preview. Explain that **Run** approves the `done` command first and the steps only if it does not exit 0. Ask nothing for a page that doesn't apply.
- **Template change:** a line or section in the doc that differs from the template with its slots filled, including one the template no longer has. Ask: "Factory's template now reads <new text>. Switch, or keep yours?", with **Switch** first.
- **Drift:** on a re-run, a value in the doc that Linear contradicts (a renamed status, a deleted view). Offer to update the doc line or keep it.

Labels Linear has that the template doesn't use (like a `Release` label) are fine: say nothing about them.

Skipping any GitHub action makes no corresponding write. If the user skips a question that fills a slot, write `TODO:` and the question in place of the slot's line.

## 4. Write

1. **Tracker doc:** in a pointer repo, write no doc; if a local copy exists, delete it, and repoint every other `AGENTS.md` link to it at the same file in the home repo. Otherwise, fill the gaps from the template and make the switches the user picked in step 3, keeping every other line as it was. For a new doc, write the whole template. Keep tables column-aligned.
2. **AGENTS.md:** if it doesn't link the doc, add the line below under an `## Issue tracker` heading, replacing any link to a local copy there, and touch nothing else. Create `AGENTS.md` with just that if the repo has none. In a repo that holds the doc, use the path from step 1:

   ```markdown
   The workspace values the skills read are in [`docs/issue-tracker.md`](docs/issue-tracker.md).
   ```

   In a pointer repo, name the home repo and the doc's path there (the path its own `AGENTS.md` names, or `docs/issue-tracker.md`):

   ```markdown
   The workspace values the skills read are in [`docs/issue-tracker.md`](https://github.com/owner/name/blob/HEAD/docs/issue-tracker.md) in `owner/name`.
   ```

3. **Principles:** if the repo that holds the tracker doc also has `docs/principles.md` beside it, and `AGENTS.md` has no `## Principles` section, add one after `## Issue tracker` with the line below, and touch nothing else. In a repo that holds the doc:

   ```markdown
   Read the design rules every repo follows in [`docs/principles.md`](docs/principles.md) before designing a change.
   ```

   In a pointer repo, link the home repo's copy, as the tracker line does:

   ```markdown
   Read the design rules every repo follows in [`docs/principles.md`](https://github.com/owner/name/blob/HEAD/docs/principles.md) in `owner/name` before designing a change.
   ```

4. **Review rule:** preserve or migrate the repo's rule under `## Pull requests` in `AGENTS.md`. Record a new choice there, never in the shared tracker. For Autopilot write “**Review:** Open drafts. Autopilot marks them ready after checks and review pass without conflicts. The maintainer merges.” For approved automatic merges replace the last sentence with “Autopilot squash-merges low-risk PRs. The maintainer merges the rest.” When the rule says Hopper runs Autopilot, keep it as “**Review:** Open drafts. Autopilot, run by Hopper, marks them ready after checks and review pass without conflicts. The maintainer merges.” Preserve custom wording and record any pending activation. For manual review use:

   ```markdown
   - **Review:** no PR autopilot in this repo. PRs open as drafts; the maintainer marks them ready and merges.
   ```

5. **Closeout deploys:** if the user picked **Let closeout deploy** in step 3, add the line below under `## Pull requests`, after the Review rule. Otherwise write nothing: no line means off. Never change or remove a rule already there.

   ```markdown
   - **Deploys:** Closeout may run production deploys.
   ```

6. **Scripts:** if the Tool Stack has a Scripts row and `AGENTS.md` has no `## Scripts` section and states no scripts rule elsewhere, append one: the heading, then the row's rule verbatim as its only paragraph, writing each Linear mention as a plain Markdown link (`[name](url)`). If the user picked replace in step 3, swap the section's text for the rule. If they picked a move, delete the rule where it was and append the section with the text they picked, so `AGENTS.md` states it once. A scripts rule outside the section that the user didn't move gets no second copy. No Tool Stack or no Scripts row: skip this, and say nothing about it.
7. **Help:** if the repo has a Help guide (a doc telling contributors how to write the repo's Help articles, such as `docs/help.md`; Help articles alone are not a guide) and `AGENTS.md` has no `## Help` heading, append a `## Help` section: the heading, then the line below, and touch nothing else.

   ```markdown
   Read the Help guide in [`<path>`](<path>) before changing what a person sees.
   ```

   If the repo has no Help guide, skip this and leave out the heading.
8. **Linear:** make the changes the user picked in step 3, and nothing else.

Don't commit yet; [Finish](#10-finish) offers that.

## 5. Adding a repo

Skip this step if no page has a block or the user picked Run for none. Otherwise, for each page they picked, in Tool Stack order, pipe its block to `<python> adopt.py run` from the repo root, using the interpreter selected in [the interview](#3-ask-once). It first runs the approved `done` command, if present; exit 0 prints `done: yes` and skips the steps. Otherwise it runs the approved steps in order, stops at the first failure, and prints only `ok:` and `failed:` lines (never the commands' output) and the `maintainer:` steps it didn't run. Keep those lines for [Finish](#10-finish).

A failed page doesn't stop setup: carry on with the next page and the steps below. Never retry, fix or work around a failed step, install a tool a step needs, or fetch a credential for it; the maintainer does that.

The hook is generic: this step, `adopt.py` and the block format in [`adding-a-repo.example.toml`](adding-a-repo.example.toml). The blocks are each workspace's own, written on its own Tool Stack pages in Linear; this repo holds none.

## 6. README intro

The README opens with an intro for non-developers. It has a loose, fixed shape, plain headings and no machine markers:

1. **Name and one-line pitch:** the `#` title, then one sentence on what it is.
2. **What it does:** a `## What it does` section: a short paragraph or a few bullets, in plain words.
3. **Who it's for:** a `## Who it's for` section: one short paragraph.
4. **Links:** a section of links to deeper docs in the repo (setup, contributing, license).

Check each part by structure, never by judging the wording:

- **Title:** the first non-blank line is a `#` heading.
- **Pitch:** the next non-blank block after the title is a plain paragraph, not a heading, list or code.
- **What it does** and **Who it's for:** a `##` heading with that text, ignoring case and straight or curly apostrophes.
- **Links:** a `##` heading, before any setup or code, whose section is only a list of links.

Skip the README edits if the README has the title, pitch, What it does and Who it's for; the [public page check](#first-public-page) below runs either way. Otherwise write the missing parts, Links included if it has none, in the shape's order, above any developer sections. Keep the parts already there as they are, and leave developer sections alone. With no `README.md`, write the whole intro.

Draft it from the repo itself (code, existing docs, the product's initiative description). If you can't tell what the product does or who it's for, ask in step 3.

**Public safety:** say what it does and who it's for. Never include secrets, internal URLs, workspace or machine ids, personal data, or client details, unless the client is already public about it.

### First public page

The public page is the folder `docs/public-page/`, which the product's page on a site is published from; its contract is [`docs/public-page-contract.md`](https://github.com/mcwestling/factory/blob/main/docs/public-page-contract.md). If the repo already has `docs/public-page/README.md`, leave it alone, whatever it says. Otherwise write that file, to the contract: frontmatter with `name`, `pitch`, `url` when the product has its own address, and `created` and `updated` both set to today's date (`YYYY-MM-DD`), then What it does, Who it's for and How to get it.

Draft it from the README intro (as it stands after the step above) and the repo itself, for someone who has never seen the repo: no install steps and no links into the repo. The public-safety rule above applies in full, even in a private repo, because the file is published.

## 7. Setup script

`scripts/setup` is the one command that gets a checkout ready, the same in every repo, so people and agents can name it without knowing the repo. It is safe to rerun, Orca's worktree hook and CI both run it, and after it has run once, every new shell in that checkout can run the repo's documented commands. A repo with nothing to set up has no script.

1. **Find the setup:** the commands a fresh clone needs before its documented commands work: `orca.yaml` `scripts.setup` (excluding the dev-port and Verifier hook commands owned by steps 8 and 9), the install steps CI runs before its checks, and any install step `AGENTS.md` or the README tells a reader to run. These often name the same install in different forms: take each install once, in the `orca.yaml` or docs form, and leave out a CI install that differs from it. If there are none, skip this step: never write an empty script.
2. **Write it:** if `scripts/setup` exists, keep it. Otherwise write it, executable, running those installs in order from the repo root, within the repo's `## Scripts` rule (a few lines of shell usually do). It must not rely on anything set in the shell that runs it, and must leave nothing a later shell has to set: anything later commands need goes in the checkout's files, never in exported variables.
3. **Orca:** make sure `orca.yaml` `scripts.setup` runs `./scripts/setup`, replacing the commands it now holds and keeping dev-port then Verifier hook commands after it when present. Preserve any other commands not moved into the script. If `orca.yaml` is missing, create it with just `scripts:` and `setup: ./scripts/setup`. Dev ports chains after it.
4. **CI:** in each CI workflow, replace the install steps it now holds with one step that runs `./scripts/setup`, after any toolchain step (like `actions/setup-node`). Leave a step that installs differently from the script (other flags, a cache) as it is.
5. **Docs:** where `AGENTS.md` or the README tells a reader to run one of those install commands, name `scripts/setup` instead.

## 8. Dev ports

Skip this step if step 1 found no dev server. Otherwise do each part that isn't already in place. Never touch the per-machine registry; the script manages it.

1. **Vendor:** copy the `dev-port` beside this file to `scripts/dev-port`, executable. If `scripts/dev-port` exists and differs (`cmp`), replace it: the skill's copy is the canonical one.
2. **Claim early:** make sure `orca.yaml` `scripts.setup` runs `./scripts/dev-port`, so the worktree claims its ports when Orca creates it. If `orca.yaml` is missing, create it with just:

   ```yaml
   scripts:
     setup: ./scripts/dev-port
   ```

   Insert before any Verifier hook. If `scripts.setup` already has another command, chain after it (`<existing> && ./scripts/dev-port`, or a new last line in a block scalar). Never replace it.

3. **Wrap the dev command:** in place when the `dev` script already mentions `scripts/dev-port`. Otherwise prefix the server command so it starts on the workspace's port, passing it the way the server takes one:

   ```sh
   PORT="${PORT:-$(./scripts/dev-port)}" && export PORT && next dev -p "$PORT"
   ```

   Use `vite --port "$PORT"` for Vite, and no flag for a server that reads `PORT` itself. Keep the rest of the command as it was. If the [questions](#3-ask-once) covered the dev command and the user said edit, change that file to take its port from `PORT` and start the `dev` script with the `PORT=…` prefix above. If they skipped, leave it.

## 9. Factory Verifier

Run independently of steps 7 and 8. Leave user edits alone. If prerequisites are missing or a selected vendored file had uncommitted edits in step 1, report what prevented installation. For a previous setup left uncommitted, tell the maintainer to review and commit its files before rerunning. Stop this step on failure and skip dependent settings.

1. **Vendor once per run.** From the consuming repo root run `python3 <skill-dir>/vendor.py` with the Python 3.11+ interpreter and the helper beside this skill. Append `--autopilot` only for an enabled repo, and never for one whose review rule says Hopper runs Autopilot: a repo uses one version or the other, so don't add the workflows back. If that repo still has Autopilot workflows, leave them and say in [Finish](#10-finish) that both versions are on and the maintainer should delete the workflows. It resolves Factory main once at the start of installation and fetches the selected scripts and workflows at that SHA before replacing differing copies. Committing the copies pins them until setup runs again. Never remove existing Autopilot files on a manual run.

   **Verifier screenshots** come in the same step when the root `package.json` lists Playwright (`playwright`, `@playwright/test` or `playwright-core`) or the root `node_modules` has it. It copies the screenshot commands to `scripts/factory-verifier-screenshots/` and writes a starter `.factory/screenshots.ts` only when none exists. Each gets a `package.json` marking it ESM, so CommonJS projects load them; an existing `.factory/package.json` is kept. Help articles aren't needed, since PR evidence uses none. Without Playwright at the root, it skips screenshots; say so in [Finish](#10-finish). Reruns update the commands and leave the config alone. Tell the maintainer to fill in the starter config.
2. **Contract.** Only if absent, create `.factory/verifier.toml` with:

   ```toml
   version = 1
   # [checks.build]
   # run = "npm run build"
   # paths = ["**"]
   ```

   An empty contract verifies nothing. Tell the maintainer to declare real build and integration checks. Leave existing contracts intact.
3. **Hook.** Run `./scripts/factory-verifier install-hook` now. Chain it once at the end of `orca.yaml` → `scripts.setup` as in step 8, creating the mapping if missing.
   - When the root manifest exists, use `<existing> && (./scripts/factory-verifier install-hook || true)` for `prepare`, or just the parenthesized part for a new entry. Keep existing failures fatal. Package builds may lack Git, Python or the script. Recognize the guarded form on reruns and wrap an existing bare hook in place.
   - Check `git config --get core.hooksPath` now and again after any setup or prepare commands, which can change it. Compare the resolved hooks directory with the common Git directory's `hooks`. If redirected or the installer warns of a foreign pre-push hook, leave the configuration and hook untouched. In Finish report the Factory guard as inactive and tell the maintainer to chain `./scripts/factory-verifier pre-push "$@"` into the active hook, passing the full ref updates on stdin to each consumer and propagating failures.
4. **Push instructions.** Add the following once under Checks in `AGENTS.md`, keeping the repo's full check:

   > Integrate the latest default branch and commit. Before every branch push run `scripts/factory-verifier preflight` on the clean tree. All local checks count regardless of paths. Identical trees reuse passing evidence. A tree that already passed preflight needs no second run. Checks with `local = false` are hosted only. Hooks can be bypassed. Autopilot neither receives nor validates local proof. Main advancing can change the merge result.
   >
   > Only for a specific unverified push, use `FACTORY_VERIFIER_OVERRIDE="<reason>" git push`. Agents need explicit user authorization for that push. The reason goes in `<git-common-dir>/factory-verifier/overrides.jsonl`. Never persist the override or routinely bypass hooks.

5. **Apply only approved changes** in the destination repo. Leave skipped, ambiguous or inaccessible settings alone. Report failures and pending steps.
   - For the main-run reporter, use `gh variable set` with `--body` for `FACTORY_VERIFIER_LINEAR_TEAM` (Team key) and `FACTORY_VERIFIER_PRODUCT_LABEL` (this repo's Product label). In pointer repos use the home tracker’s Team and match the destination against its Repo routing via Linear MCP. Skip unresolved values.
   - Once the hosted check is available, use `gh api` to create or update the default branch ruleset. Require only `verifier` with “require branches to be up to date” off. Preserve unrelated rules, checks and bypass permissions. Flag conflicting protections instead of weakening them. Never require `review` or `autopilot` in the ruleset.
   - Only with separate explicit approval, squash allowed and both current workflows and scripts already on the default branch, run `gh variable set AUTOPILOT_MERGE --body true`. For a deferred activation, offer the change again once eligible. Otherwise keep manual merges for new installs. Never change an existing switch silently. Recheck approved settings after writing.

## 10. Finish

Include vendored files in the file summary. Report missing checks, pending settings and any need to rerun after workflows land. When automatic merging is chosen, ask the maintainer to check deployment after the first Autopilot merge. For each reporter secret that neither the repo nor its organization provides, or that step 8 couldn't confirm, give the maintainer its command to run personally, saying whether it is missing or unconfirmed; give none when both are present. Never ask for, read or set secret values. Both values must come from the same Linear app, and a repo secret overrides an organization secret of the same name. For an organization-owned repo, give the organization form, which shares the secrets with every repo. Warn that it replaces any organization secret of that name and opens it to every repo; if one already exists, the maintainer should add this repo to its access list instead. Private repos in a GitHub Free organization can't use organization secrets, so tell the maintainer to use the repo form there:

```sh
gh auth refresh -h github.com -s admin:org
gh secret set FACTORY_LINEAR_CLIENT_ID --org <owner> --visibility all
gh secret set FACTORY_LINEAR_CLIENT_SECRET --org <owner> --visibility all
```

Otherwise, give the repo form:

```sh
gh secret set FACTORY_LINEAR_CLIENT_ID
gh secret set FACTORY_LINEAR_CLIENT_SECRET
```

When you give any command, point to the Verifier README's **Main-run reporting** for making the Linear app the secrets come from.

If all dependencies are advertised and usable, say "Looks good, we're set up!". Otherwise say "Repo setup finished; supporting skills are still pending", name the missing skills or failed install, and give the fresh-session instruction above when needed. Add a few words if the setup script was skipped for having nothing to set up, if dev ports were skipped for having no dev server, or if you replaced a `scripts/dev-port` that had drifted. If an Adding a repo block ran, failed or was skipped for want of Python, add one line naming the maintainer steps left to do and any page that failed, with its failed step and exit code. In a pointer repo whose home repo doc couldn't be read, add one line saying why (no checkout in `orca repo list`, no Orca, or no doc at that path). If the Impeccable step reported `conflict.` or `failed.`, or was skipped, add its line verbatim. Add any `impeccable hooks` line that reports `conflict.` or `failed.` verbatim too. When design feedback is on for this clone, add one line saying so, and that asking setup to turn it off revokes it for every app. If the [machine check](#machine-check) didn't find Orca, add one line recommending it, with the link <https://onorca.dev/download>. If you wrote a first public page, add one line saying so and that the maintainer should read it before it's published. If you wrote nothing, stop there.

If you wrote files, name them in one line, then ask once (AskUserQuestion): **Open a draft PR** (recommended) or **Leave the changes for me**. Leaving them ends the run with the working tree as it is, for the user to review with `git diff`.

To open the PR:

1. **Pick setup's files:** a file the user had already changed before the run (step 1) stays out, with its setup edits: say which, so they can commit it themselves. Leave every other uncommitted change as it was, and say so if there were any. If that leaves nothing to commit, say so and stop.
2. **Branch:** with an issue, use its branch per the tracker doc's **Pull requests** heading (in Linear, the issue's branch name, or a host branch whose name holds the issue id). Without one, use `repo-setup` while its PR is open, otherwise the first free `repo-setup-<n>`. Never commit or push to the default branch.
3. **Worktree:** never commit in the main checkout or switch its branch, so it stays on the branch the run found it on.
   - **Already there:** if setup ran in a linked worktree on that branch (without an issue, any branch but the default), commit there. Integrate the latest default branch first; stop if that would disturb user changes.
   - **Checked out elsewhere:** if `git worktree list` shows the branch in a clean linked worktree, carry setup's files into it as below. In the main checkout or a worktree with changes, stop and say so, leaving the files where they are.
   - **Otherwise:** `git fetch`, then add a worktree beside the main checkout on the branch (`git worktree add <path> <branch>` when it exists, else `git worktree add -b <branch> <path> origin/<default>`), and carry the files into it.
   - **Carry the files:** mark new ones with `git add -N -- <new files>`, then `git diff --binary HEAD -- <paths> | git -C <path> apply --3way`. Undo the `add -N` marks either way. If the patch doesn't apply cleanly, remove a worktree this run added (`git worktree remove --force`) and any branch it made, or reset a clean one that was already there (`git -C <path> reset --hard`), leave the run's checkout as it is, and report it. Once it applies, restore those files in the run's checkout (checkout tracked ones from `HEAD`, delete new ones), so it is as the run found it. Run `scripts/setup` in the worktree when the repo has one.
4. **Commit** setup's files by path, with a plain imperative subject, like `Set up the factory tracker doc`.
5. **Verify and push:** follow step 9's push instructions. Run the repo's documented full check as well. Push only if both pass. If unrelated edits prevent clean evidence, leave them intact and report the blocked push.
6. **Draft PR:** open it as a draft, titled per **Pull requests**; with no issue, use the commit subject. The body follows do-implement's [pr-template.md](../do-implement/pr-template.md), picking the short or full form by its **Pick a form** rules. Say what setup wrote, and when it deleted a local tracker doc copy in favor of the home repo's. Put this Finish report's maintainer steps (secrets, pending settings, a rerun after workflows land) under **What you need to do**. With an issue, link it under **Links**. Write the body to a file and send it with `gh pr create --body-file`. Never mark it ready or merge it.

End with the PR link, and name the worktree when you carried files into one. When the run's checkout gave up a vendored `scripts/factory-verifier`, say pushes from it fail the pre-push hook until the PR merges and it pulls.

## Stale skills check

This is per machine, so it isn't part of a setup run. To get warned about out-of-date factory skills, add a `SessionStart` command hook that runs `node ~/.agents/skills/do-repo-setup/check-skills.ts`. It reads the repo the skills were installed from, so it works for forks, and its fix is `npm run setup` in that checkout.
