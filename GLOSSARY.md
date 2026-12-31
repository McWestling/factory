# Factory

The toolkit: the workflow skills, contracts and configs that every factory repo shares, plus Hopper and Verifier.

## Hopper

**Chart ticket**:
The one `wayfinder:grilling` ticket `do-triage` puts in every stub map, titled `Chart <map name>`. Delegating it charts the map. Shape: `skills/do-refine/maps.md`.
_Avoid_: charting ticket, map ticket

**Claim id**:
The identifier Cloud Inbox issues with each claim attempt; the Runner must send it to record that attempt's outcome, so an expired or superseded claim can't change the job.
_Avoid_: lease id, job id

**Cloud Inbox**:
Hopper's always-on hosted service, a Cloudflare Worker: it installs the one `Hopper` Linear app, alone holds Linear credentials, takes Linear's webhooks and keeps one shared queue that any machine's Runner can claim from.
_Avoid_: relay, proxy, server

**Contract version**:
The number in `packages/hopper/contract.ts` for what the Runner and Cloud Inbox say to each other. Cloud Inbox sends its number with every answer. A Runner on a lower number updates itself; one on a higher number says Cloud Inbox needs a deploy.
_Avoid_: API version, protocol version

**Delegated run**:
An agent session the Runner launched, with nobody watching it; a Refinement job is the exception. Its prompt says so on a second line, and `do-implement` then makes default calls instead of stopping to ask, listing them under **Questions along the way**. `do-closeout` runs the same after-merge steps an attended run does, and leaves the rest open. In Orca, a delegated `do-implement`, `do-review`, or `do-closeout` run whose closing report leaves items under **Needs you** marks the workspace unread and may end on a question card for lettered choices after everything is posted; an open card leaves the agent `waiting` and holds Hopper's next launch in that worktree until it is answered or dismissed — an open card at the end of an implement run holds the automatic review.
_Avoid_: unattended run

**Fable check**:
The Runner's question, before it launches a `[level=deep]` implementation issue with no matched `[model=]` pin, of whether the work needs Fable: with Fable's usage left, it asks the `fableCheck.judge` model, a cheap `claude` entry, against `docs/fable-check.md`. Yes launches `fableCheck.model`; no, or a failed check, launches the Picker's choice from `levels.deep`.
_Avoid_: Fable gate, judge check

**Picker**:
The Runner's rule for choosing one model from a level's list before each launch, from the usage `orca account list --json` reports. A model whose weekly usage resets within 24 hours with under 75% used goes first; otherwise the first model that isn't running out. A model with no reading keeps its place, and a matched `[model=]` pin skips the Picker. See [`docs/issue-format.md`](docs/issue-format.md#picker).
_Avoid_: usage picker, model router

**Hopper**:
The part of Factory that starts work on a machine from a Linear delegation: Cloud Inbox, the Runner, and the code they share.
_Avoid_: Delegator

**Job**:
The `{issueId, sessionId}` payload Cloud Inbox queues for whichever machine's Runner claims it first; the Runner reads the issue through Cloud Inbox at pickup.
_Avoid_: task, dispatch payload

**Job kind**:
`delegation`, the default, for a job Linear's delegation started; `refinement`, for a delegation of an issue with a `wayfinder:` label (a **Refinement job**); `closeout`, for a job Cloud Inbox queues itself when a PR the Runner launched merges; `review`, for one it queues when such a PR is a draft whose checks passed (a **Review job**), or `fix`, for an idle draft whose Autopilot failure names the verifier or a conflict with main (a **Fix job**). The `fixes` switch defaults to off. Each head gets at most one fix. All three follow-ups get a new agent session and are pinned to the machine that launched the PR. A Runner claims a closeout, review, fix or Refinement job only by asking for that kind, and only while the pool settings' switches allow it.
_Avoid_: job type

**Job state**:
One of `queued`, `claimed`, `launched`, or `failed`, tracked by the queue separately from the job payload.
_Avoid_: job status

**Lease**:
The 10 minutes a claimed job stays with the Runner that claimed it; when it expires, the job goes back on the queue for that machine only.
_Avoid_: lock, timeout

**Machine**:
The computer that runs jobs, named by its key in Cloud Inbox's `MACHINES` secret, which maps it to its own bearer secret. Every machine shares the one `Hopper` app and queue. Its Runner is the process on it.
_Avoid_: host

**Owner session**:
The signed cookie Cloud Inbox sets when a listed owner finishes the optional WorkOS sign-in. It opens the owner page and every owner route for 24 hours. While WorkOS is on, the page takes only an owner session, and the owner password (`ADMIN_SECRET`) works only for the setup commands; without WorkOS, the password is the only owner sign-in. Taking someone off the owner list ends their sessions, and rotating `SESSION_SECRET` ends everyone's.
_Avoid_: login, admin session

**Pool settings**:
The one settings document Cloud Inbox keeps for every Runner and sends with each claim: `allowedCreatorIds`, `models`, `levels`, `skill`, `refineRepo`, `fableCheck`, `reviewer`, and the `closeouts`, `refinement`, `fixes` and `reviews` switches. The owner sets them with `npm run inbox -- settings import`; a machine's `config.json` keeps only how it reaches Cloud Inbox.
_Avoid_: Runner config, model routing

**Refinement job**:
A delegated issue with a `wayfinder:` label, which the Runner launches as `do-refine` in the `refineRepo` checkout, prompted as an attended run that a person joins in Orca. It replies at launch and isn't watched for a PR. It waits in the queue while the `refinement` pool setting is off or `refineRepo` is unset.
_Avoid_: refine launch, decision launch

**Runner**:
The local process on a machine that claims jobs from Cloud Inbox through its restricted machine-facing API and launches them in Orca. It also serves the reports folder on localhost. It holds no Linear credentials. Lives in `packages/hopper/runner/`.
_Avoid_: daemon, local client

**Slice ticket**:
A `wayfinder:grilling` ticket `do-refine` creates in a map when a session leaves settled build work unsliced, titled `Slice <what>`. Delegating it starts a slice session that claims and closes it. Shape: `skills/do-refine/maps.md`.
_Avoid_: slicing ticket

**Stage**:
Where a launched issue is in its life, marked with an emoji on its Orca workspace name: 🗺️ refine or 🛠️ implement or fix, then 🔍 review, 🧹 closeout and ✅ done. The Runner sets 🗺️, 🛠️, 🔍 and 🧹 at launch, on the workspace and in its Linear messages, and holds them in one constant. `do-review` also sets 🔍 when it starts the reviewer, and `do-closeout` and `do-refine` set ✅ on a **Good to close** verdict. `do-implement` sets ❌ when it stops without a verified draft PR, replacing the stage emoji until the next mark.
_Avoid_: phase, step

## Verifier

**Verifier**:
The tools that prove a change is good: the Verifier contract, its checks, preflight, the hosted checks, the review (`do-review`) and Verifier screenshots. It is separate from Hopper. Each `do-repo-setup` run fetches the selected files from `packages/verifier` at one commit on Factory’s `main`. Formerly Verify.
_Avoid_: Verify, Factory Verify, Hopper checks

**Autopilot**:
The part that drives a PR from opened to ready: it starts what's needed, waits on the required results, marks the PR ready, returns it to draft when something changes, and reports. Today's script does all of this except start the review; see [`docs/autopilot.md`](docs/autopilot.md). In repos that opt in, it also merges low-risk PRs after checks and review pass.
_Avoid_: auto-merge, which GitHub uses for merging a PR by itself

**Verifier contract**:
A repo's `.factory/verifier.toml`: the one file that declares every check the repo runs.
_Avoid_: verification policy, CI config

**Check**:
A named command that passes or fails, plus the trigger paths that select it. Its name is also its status-check name.
_Avoid_: step, job, gate

**Trigger paths**:
The globs, relative to the repo root, whose change selects a check. They may point into any app in the repo.
_Avoid_: path filters, watch paths

## Screenshots

**Verifier screenshots**:
Verifier's tool for screenshots of a project's app. It reads `.factory/screenshots.ts`, seeds and starts the app, runs the capture core with the project's installed Playwright, and always stops the app afterward. It takes every screenshot a project's Help articles ask for (`run.ts`), or one-off shots for a PR's Evidence that it uploads to a bucket (`shot.ts`, `upload.ts`). Source: `packages/verifier/screenshots/`; `do-repo-setup` copies it into a project with Playwright as `scripts/factory-verifier-screenshots/`.
_Avoid_: Help screenshot generator, screenshot script, capture tool

**Screenshot config**:
A repo's `.factory/screenshots.ts`: the TypeScript module whose default export tells Verifier screenshots `baseURL`, `seed`, `start`, `signIn`, `articles`, `imageRoot`, and optional `defaultPerson`, `viewports` and `cropPadding`.
_Avoid_: screenshot contract, capture config

**Capture lines**:
The lines inside a Help article's `:::figure` block (`page:`, `as:`, `click:`, `wait:`, `crop:` and `crop-height:`, optionally prefixed with `desktop` or `mobile`) that say how to reach and frame a screenshot. A figure without `page:` is skipped.
_Avoid_: screenshot directives, figure metadata

**Shot**:
One image to take from a figure: a single viewport (`desktop` or `mobile`), page path, optional person (`as`), clicks, waits, crop region, crop height cap, and output path. It is the input to the article-agnostic capture core (`packages/verifier/screenshots/capture.ts`).
_Avoid_: figure, capture

**Crop region**:
An element the app marks `data-help-crop="<name>"` so a figure's `crop:` line shoots that region plus `cropPadding` (capped by `crop-height:`). Any element marked `data-help-mask` is masked in every shot.
_Avoid_: clip selector, screenshot anchor

## Merge risk

**Merge Danger**:
The PR body section that rates how risky a PR is to merge: one result line, then a table of the four ratings, each with a reason specific to the PR. `do-implement` writes it; the reviewer checks it every round; the fixer may raise a rating, and only the maintainer lowers one. Rules: `skills/do-implement/pr-template.md`.
_Avoid_: risk level, door and blast radius sentence

**Result line**:
The first line of **Merge Danger**, opening with exactly `✅ **Low risk:**` or `⚠️ **Needs you:**` so a script can read it. Short-form PRs carry it without the table.
_Avoid_: risk summary, verdict, which is the reviewer's

**Low risk**:
A PR whose four ratings are a two-way door, a small blast radius, no relearning and nothing only the maintainer can do. Anything else is **Needs you**. Unsure means the riskier rating.
_Avoid_: safe, trivial

**Undo**:
The rating of whether a revert puts everything back: a two-way door if it does; a one-way door if rewritten or deleted data, sent email or payments, other repos' files or an interface others use stay changed. Data a command rebuilds from the repo doesn't count, except seed or demo data in a deployed environment.
_Avoid_: reversibility, door

**Blast radius**:
The rating of how much could break: small (one feature misbehaves), medium (a critical flow such as sign-in, permissions, payments, secrets, other people's data or the product's main job) or wide (the whole product or several repos).

**Relearning**:
The rating of whether people must learn something again: some when something they use is moved, renamed, removed or works differently, otherwise none. Its reason says who is affected and what to tell them.
_Avoid_: breaking change

**Only you**:
The rating listing the steps only the maintainer can do, such as creating an API key; nothing when an agent or closeout can run every step.
_Avoid_: manual steps

## Review

**Design pass**:
One `do-design-review` session on a finished PR branch, before `do-review`: the maintainer picks from five options for each layout or look change, and each batch is pushed without asking, with a Preview link and an Evidence comment. It is optional and never starts by itself. `do-implement`'s one-round design review is separate: one critique and one batch of fixes, never re-critiqued.
_Avoid_: design review, which is `do-implement`'s

**Reviewer**:
The independent, read-only agent `do-review` starts to check a draft PR: an Orca orchestration worker in Orca, otherwise the host's subagent. It may run checks but never edits, commits, pushes, posts statuses or comments.
_Avoid_: review agent, auditor

**Fixer**:
The session running `do-review`, usually the one that built the PR. It starts the reviewer, fixes the findings it agrees with on the same draft PR, and posts the report.
_Avoid_: implementer, author

**Finding**:
One numbered problem the reviewer reports: a `file:line`, a severity (`blocker`, `should-fix` or `nit`), the concrete failure scenario and the fix wanted.
_Avoid_: issue, which is a tracker ticket; comment

**Verdict**:
The reviewer's last line each round: `happy`, or `not happy until N, M are fixed`. `do-review` posts each round's result as the `review` commit status on the commit it reviewed: `success` only for a `happy` Verdict with nothing left to the person under **Needs you**, otherwise `failure`.
_Avoid_: approval, which GitHub uses for something else

## Reports

**Research subagent**:
The agent `do-refine` starts to resolve one `wayfinder:research` ticket in parallel. It can still be running when the session reports.
_Avoid_: researcher, background agent

**Next move line**:
The last line of a skill's session report, after the links and in chat only: it opens with `Next move:` and names who acts next on that thread's work, either you, one running or queued agent or automation, or nobody. Rules: **Comment shape** in `docs/issue-tracker.md`.
_Avoid_: next step, next action, **Next ticket**, which is `do-closeout`'s optional suggestion

## Setup

**Home repo**:
The repo that holds your tracker doc and where planning sessions run; every other repo's `AGENTS.md` points to it. For McWestling it is this repo; someone building their own uses their fork.
_Avoid_: hub repo, main repo

**Level**:
One of `light`, `standard` or `deep` that tells the Runner which list of models in the pool settings to use for an implementation issue; the Picker chooses one name from it. The issue may also have an optional `[model=]` pin; see [`docs/issue-format.md`](docs/issue-format.md).

**Machine setup**:
`npm run setup` from a checkout of the home repo. It installs or refreshes the Factory and supporting skills for the chosen agents, grants them read access to the chosen read roots, updates an existing Runner, and verifies each agent can reach Linear and discover the skills. `do-repo-setup` sets up a repo; machine setup sets up a computer.
_Avoid_: upkeep

**Read root**:
A folder machine setup lets the chosen agents read, so a session in one checkout can read the others. It covers everything beneath it, including repos added there later. It grants no write or shell access.
_Avoid_: additional directory, which in Claude Code also grants edits

**Machine check**:
The check `do-repo-setup` runs first on the computer it's on: it stops if `gh` isn't signed in, and mentions a missing Orca when it finishes.
_Avoid_: preflight, which is Factory Verifier's term

**Adding a repo block**:
The first `toml` code block under an exact `## Adding a repo` heading on a service page linked from a workspace's Tool Stack document. It lists the commands and maintainer steps that set a repo up for that service; `do-repo-setup` runs it through `adopt.py`. Format: `skills/do-repo-setup/adding-a-repo.example.toml`.
_Avoid_: setup script, onboarding steps

**Public page**:
The text a product's page on a site is published from. It lives in the folder `docs/public-page/` in the product repo, as `README.md`: frontmatter with `name`, `pitch`, an optional `url`, and the `created` and `updated` dates, then markdown for someone who has never seen the repo, with any images in `images/` beside it. Agents keep it current; the root README's intro is only an input to it. Contract: [`docs/public-page-contract.md`](docs/public-page-contract.md).
_Avoid_: product page source, README intro, marketing copy

**Work view**:
One shared Linear issue view per active product (an initiative with status `Active`), named `Work: <Product>`. It shows issues with that Product label in `Todo` and not blocked, `🗺️ Refining`, `🛠️ Implementing`, `🔍 In Review` or `🧹 Closing Out`, grouped by status with Project and Labels as row properties.

## Decisions

**ADR**:
An architecture decision record: a short record of one decision, kept in a repo's `docs/adr/`. The decision ticket in Linear holds the reasoning; the ADR keeps the rule beside the code it governs. Write one only for a rule reviewers must cite or a future agent could unknowingly undo, and link it to the decision ticket for the reasoning. For any other decision, the closed decision ticket is the record.
_Avoid_: design doc, decision log
