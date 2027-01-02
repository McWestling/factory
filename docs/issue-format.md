# Issue format

Hopper reads inline tags from an implementation issue's description. Decision tickets skip the tags; see [Refinement jobs](#refinement-jobs). For `level`, the first valid value wins; for `repo`, the first value matching the repo pattern wins; for `model`, the first non-empty value wins. Invalid or empty values are skipped, anywhere in the description, including inside code spans. Linear's escaped bracket form, such as `\[level=standard\]`, means the same thing.

## Repo tag

Every implementation issue must include `[repo=owner/name]` in its Agent brief. The value must match `^[\w.-]+/[\w.-]+$` and name exactly one GitHub repo registered in Orca on the machine. Hopper reads this tag directly and does not fall back to Product → initiative routing.

## Level and optional pins

Every brief must give a level. Put the tags in **Next**, followed by a plain sentence explaining why the level fits:

```text
[level=standard]
Normal implementation with clear requirements and existing tests.
```

| Level | Meaning |
| ----- | ------- |
| `light` | Mechanical, pattern-following work |
| `standard` | Normal implementation |
| `deep` | Cross-cutting or ambiguous work, or hard debugging |

Level words are case-insensitive. A missing or unknown level is refused even when a model pin exists.

- `[model=astra]` optionally pins a model. Pins are rare: add one only when the work needs that model's strength, and explain why in the sentence after the tags.
- Matching lowercases the pin and configured model names and keeps only letters and digits. An exact normalized match wins; otherwise the pin must be a substring of exactly one name. `GPT-6 Astra`, `gpt6astra` and `astra` all match `GPT-6 Astra`; `gpt6` is ambiguous when both Astra and Luna are configured.
- A matched pin also skips the [Fable check](#fable-check).
- Pins are never refused. If a pin is unknown or ambiguous, the Runner first posts a thought naming the attempted pin, fallback level and model, then launches the model the [Picker](#picker) chooses for the level. The started thought names the model actually launched.
- The parser does not read the retired fenced metadata format or fall back to it.

## Pool settings

The pool's settings, which Cloud Inbox keeps and sends with every claim, hold a `models` map from model names to agent, model identifier and optional effort settings. A required `levels` map gives each level a list of configured model names, in order of preference:

```json
{
  "levels": {
    "light": ["GPT-6.1 Sol", "Claude Opus 5.5 low"],
    "standard": ["Claude Opus 5.5 low", "GPT-6.1 Sol"],
    "deep": ["Claude Opus 5.5 medium", "GPT-6.1 Sol"]
  }
}
```

Wherever this page says a launch uses a level, such as `levels.deep`, the [Picker](#picker) chooses one name from that level's list.

### Picker

Before each launch without a matched `[model=]` pin, the Runner reads `orca account list --json` once and picks from the level's list:

1. **Use it or lose it.** The first model whose provider's `weekly` window resets within 24 hours with under 75% used wins, unless it's running out.
2. **Preference order.** Otherwise the first model that isn't running out wins.
3. **All running out.** If every model is running out, the first one launches anyway.

A model is running out when one of its windows is at or past its cap:

| Window | Cap |
| --- | --- |
| `session` (five-hour) | 90% at every level |
| `weekly`, and a model's own weekly window | 70% for `light`, 80% for `standard`, 90% for `deep` |

The windows are those of the model's agent (`claude` or `codex`). A window named `<name>Weekly`, such as `fableWeekly`, also counts for models whose identifier contains `<name>`. A window whose reset time has passed counts as 0% used.

A model has no reading when the command fails, its provider is missing from the answer, the provider's `status` isn't `ok`, it has no usable window, or its `updatedAt` is over an hour old. A provider with one window missing is judged by the windows it has. A model with no reading isn't running out and never wins on use it or lose it; it keeps its place in the order.

The started thought ends with the reason, except when Fable launches, where the [Fable check](#fable-check) clause is the reason: `First choice for <level>.`, `<first> is running out (<window> <percent>% used, cap <cap>%).`, `<window> resets in <hours> h with <percent>% used.`, `Every <level> model is running out; launched the first.`, or `Pinned.` for a matched pin, which reads no usage. `runner.log` records one `pick` line per launch with the level, each candidate's verdict and readings, the reading's age, the choice and the reason. A relaunch of a launch that didn't finish reuses the model it saved.

To run one model at more than one effort, give it one `models` entry per effort under free-form names, such as `"Claude Opus 5.5 medium"` with effort `medium` for `deep` and `"Claude Opus 5.5 low"` with effort `low` for `standard`. A `[model=]` pin must then name the full entry: pins match names by normalized substring, so `[model=opus]` or `[model=Claude Opus 5.5]` matches both entries, is ambiguous, and falls back to the level.

Luna always launches with at least `high` effort, including when pinned: missing or lower effort is raised to `high`; `xhigh` and `max` are preserved. This minimum applies regardless of level.

All three keys are required. Each value must be a nonempty list of names, each a key in `models`, with no name twice. A plain name, such as `"standard": "GPT-6.1 Sol"`, is refused: write `"standard": ["GPT-6.1 Sol"]`. Cloud Inbox refuses invalid mappings when settings are saved, and the Runner refuses a claim that carries them. See `packages/hopper/settings.example.json` for a complete example.

The skill is not part of the issue format. An issue with a `wayfinder:` label launches `do-refine` (see [Refinement jobs](#refinement-jobs)); every other issue launches the skill that the optional `skill` pool setting selects. It defaults to `do-implement`, and its value must match `^[a-z0-9-]+$`. Hopper prompts Codex with `$<skill> <issue id>` and other agents with `/<skill> <issue id>`, followed by the delegated-run line. Orca setup runs only for `do-implement` and is skipped for other skills. The configured skill decides what it accepts.

The optional `refineRepo` pool setting names the planning repo, as `owner/name` matching `^[\w.-]+/[\w.-]+$`, that Refinement jobs run in. While it's unset, decision tickets wait in the queue.

The optional `fableCheck` pool setting is an object whose required `model` names the Fable entry in `models`, such as `{ "model": "Claude Fable 5.2" }`. With it, Refinement jobs use that model while Fable has usage left; see [Refinement jobs](#refinement-jobs). Its optional `judge` names a `models` entry whose `agent` is `claude`, such as `{ "model": "Claude Fable 5.2", "judge": "Claude Haiku 5.5" }`; with it, deep implementation issues go through the [Fable check](#fable-check). Cloud Inbox refuses a `fableCheck` whose `model` isn't a `models` key, or whose `judge` isn't a `models` key with agent `claude`. Other keys inside it are kept for later checks.

## Fable check

A `[level=deep]` implementation issue with no matched `[model=]` pin launches `levels.deep` unless `fableCheck.judge` is set. With it, the Runner checks whether the work deserves Fable before launch:

1. It checks Fable's usage as [Refinement jobs](#refinement-jobs) do. Out of usage, it launches `levels.deep` without asking the judge; the thought and `runner.log` say so the same way. No reading counts as usage left, and the thought adds `Fable usage unreadable.`
2. It asks the judge: one `claude -p` with the judge entry's model id, no tools, settings or MCP servers, run from a temporary directory and stopped after 60 seconds. The prompt, sent on stdin and never through a shell, is [`docs/fable-check.md`](fable-check.md) from the Runner's Factory checkout, then the issue's title, description and project description.
3. The judge answers `yes` or `no` on its first line, then a one-line reason. Yes launches `fableCheck.model`; no launches `levels.deep`. The started thought ends `Fable check: <yes|no> — <reason>.`, and `runner.log` records `fableCheck` as `yes` or `no` and the reason as `fableCheckReason`.
4. A timeout, nonzero exit, an answer that doesn't start with `yes` or `no`, or a missing criteria file fails the check and launches `levels.deep`. The thought ends `Fable check failed (<timeout | exit | unreadable answer | no criteria>).`, and `runner.log` records `fableCheck: "error"` with that reason.

Light, standard, refine, closeout, review and fix launches never run the judge. The Runner keeps the answer with the launch for 30 days, so the PR's automatic review can use it: after a yes, `fableCheck.model` reviews the PR; in every other case the `reviewer` pool setting does. A relaunch of a launch that didn't finish reuses the model it saved, so the check runs once per launch.

Four optional pool settings switch job kinds on and off, each `true` or `false`: `closeouts` and `refinement`, on when missing, and `reviews` and `fixes`, off when missing. `reviews` needs `reviewer`, the name of a `models` entry. While one is off, Cloud Inbox hands out none of that kind; its jobs wait in the queue with Linear's "Queued" thought and run once it's back on.

## Refinement jobs

A delegated issue with any label whose name starts with `wayfinder:` is a decision ticket, and Cloud Inbox queues it as a Refinement job. It waits in the queue while the `refinement` pool setting is off or `refineRepo` is unset. The Runner launches it like this:

- It skips the `[level=]` and `[repo=]` tags. A `[model=]` pin still applies.
- It runs in the `refineRepo` checkout, matched in Orca like a repo tag.
- If Cloud Inbox couldn't read the labels in time, it queued a plain delegation; the Runner still spots the label, and refuses while the `refinement` setting is off or `refineRepo` is unset.
- It uses `levels.deep`, unless `fableCheck` is set and no `[model=]` pin matched. Then it uses `fableCheck.model` unless Fable is out of usage: the [Picker](#picker) says it's running out at the `deep` caps. Out of usage, it uses `levels.deep`; its started thought says `Fable out of usage (<window> <percent>%).` before the Picker's reason, and `runner.log` records `fableCheck: "out-of-usage"` and the window as `fableCheckReason`.
- No reading for Fable counts as usage left: the launch uses `fableCheck.model`, its thought ends `Fable usage unreadable.`, and `runner.log` records `fableCheckReason: "unreadable"`.
- It prompts `<prefix>do-refine <issue id>` with the attended line `Attended run: a person will join this session in Orca. Ask every question with your question tool (AskUserQuestion) and wait for the answer.`, and skips Orca setup.
- Once launched, it replies `Refining in Orca on <machine>; continue there.` and isn't watched for a PR.

Launch recovery after a lost report works as for any other launch.

## Refusals

Each refusal names the field and what was expected:

- `level`: expected a `[level=…]` tag with light, standard or deep.
- `repo`: expected a `[repo=owner/name]` tag matching `^[\w.-]+/[\w.-]+$`.
- At pickup, the Runner requires exactly one matching GitHub checkout from `orca repo list --json`; missing or ambiguous registrations refuse dispatch.

Runtime and launch failures are handled separately by the Runner.

## Launch

The Runner opens Orca and reads `orca repo list --json` at each pickup. It matches
the repo tag case-insensitively to `gitRemoteIdentity.canonicalKey` on a Git repo
(`github.com/owner/name`) and uses its absolute local path. All registered GitHub
repos are eligible for allowed creators; no separate repo config or restart is needed.
Unreadable listings and missing or duplicate matches refuse before worktree creation.

The Runner resolves the model pin or level mapping and configured skill, then launches the Linear branch with Orca. A Refinement job swaps in `do-refine`, the attended line and `--setup skip`:

```text
orca worktree create --name <last segment of the branch> --repo path:<local checkout> --branch <Linear gitBranchName> --agent <agent> --model <model> [--effort <effort>] "--prompt=<agent-specific prefix><skill> <issue id>\nDelegated run: nobody is watching this session." --setup run|skip --linear-issue <issue id> --json
```

When the Runner's config sets `leanSettings`, a first implement launch runs as two calls, so the settings file is in the worktree before the agent reads it. The create keeps `--setup`, `--linear-issue`, the name and the branch, and drops the agent, model, effort and prompt; the agent launch carries them:

```text
orca worktree create --name <last segment of the branch> --repo path:<local checkout> --branch <Linear gitBranchName> --setup run --linear-issue <issue id> --json
orca agent launch --agent <agent> --worktree path:<created worktree> --model <model> [--effort <effort>] --prompt "<agent-specific prefix><skill> <issue id>\nDelegated run: nobody is watching this session." --json
```

Between the two the Runner writes `.claude/settings.local.json` in the new worktree. The two calls share the single call's two-minute allowance. If the create succeeds and the agent launch fails, delegating again launches into the worktree that exists; a lost launch reply is replayed by its id, never started twice. Refinement jobs, and runs without `leanSettings`, keep the single call above.

Orca holds an agent until the setup script finishes only for a repo that sets `setupAgentStartupPolicy: wait-for-setup`, and only when the create call starts the agent. So a repo with that setting, in `orca.yaml` or its Orca hook settings, keeps the single call and gets no settings file on its first launch. Every other repo's agent already starts beside its setup script, in one call or two.

Codex uses `$` as the prefix; Claude and other agents use `/`. The prompt's second line, `Delegated run: nobody is watching this session.`, tells the skill to make default calls instead of stopping to ask; `do-implement` lists them under **Questions along the way**. In Orca, a delegated `do-implement`, `do-review`, or `do-closeout` run whose closing report lists items under **Needs you** marks the workspace unread and may end on a question card for lettered choices after everything is posted; while that card is open, the agent stays `waiting` and holds Hopper's next launch in that worktree until it is answered or dismissed — in particular, an open card at the end of an implement run holds the automatic review.

Orca requires `--name`. The prompt is one argument in `--prompt=` form, and the Runner calls `execFile` with this argv, never a shell. It refuses an issue id or branch name that isn't plain, so neither can look like a flag.

This contract lives here; the parser and its tests live in `packages/hopper/` beside the shared job type.
