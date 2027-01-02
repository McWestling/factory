# Hopper

Delegate a Linear issue to `Hopper`. Cloud Inbox queues the job until a Runner
on one of your machines claims it and starts a coding agent in Orca.

## Where it runs

- **Cloud Inbox:** a Cloudflare Worker with one SQLite-backed Durable Object,
  one Linear app installation and one shared queue.
- **Runner:** a local process that claims jobs and launches Orca worktrees.
  On macOS, a menu bar app controls its LaunchAgent.

One deployment serves one Linear workspace and several machines. Each machine
has its own bearer secret; only Cloud Inbox holds Linear tokens. Installing
Factory's skills does not deploy Cloud Inbox.

## Set up your Cloud Inbox

Follow the [Cloud Inbox guide](cloud-inbox/README.md) to deploy, connect and check
it. That guide also covers secrets, routes, updates and disconnection.

## Install with setup

Use Node.js 26, Orca and the Swift compiler on macOS. From the repo root, install
the Cloud Inbox tooling if you want setup to deploy an Inbox:

```sh
npm --prefix packages/hopper ci --ignore-scripts
npm run setup
```

At a terminal, setup offers to install the Runner. It can connect to an existing
Inbox using its URL and this machine's bearer secret, or guide you through a new
Inbox's deployment and browser approvals. It writes only the Inbox URL, the
bearer secret and the machine name; [pool settings](#pool-settings) live in Cloud
Inbox. An existing valid Runner config is reused; an invalid one is refused.
Setup prints no secrets. Installation succeeds only after the Runner reaches
Cloud Inbox and the menu bar app is registered to open at login. Rerun setup to
finish an interrupted installation.

### Watch the pool from a Mac without a Runner

Decline the Runner and setup offers to install the menu bar app alone. It asks
for the Cloud Inbox URL and a [viewer secret](cloud-inbox/README.md#pool-status)
from `npm run inbox -- viewer <name>`, with hidden input, and stores both in the
macOS Keychain as the `com.mcwestling.factory-hopper.pool` item. The secret never
touches a file or a log. The menu then shows the Pool section and no Runner controls.

### Update after merging Factory changes

From a clean checkout of `main` that matches GitHub, run `npm run setup` again.
It updates the skills and an installed Runner without another installation prompt.
A running Runner first drains in-flight operations; saved PR watches survive.
Setup checks the new bundle against the config before replacement and restores
the previous bundle if the new Runner fails to return. A stopped Runner stays
stopped. Config, the Runner switch and **Start at login** are preserved.
Setup refreshes the menu bar app's LaunchAgent and restarts it through launchd after a successful install or update.

### Move pool settings into Cloud Inbox

A Runner that predates pool settings keeps them in its `config.json`. Move them
in this order, from `packages/hopper`, so no Runner claims before the Inbox
holds them:

1. `npm run inbox -- update` deploys the Inbox that stores them.
2. `npm run inbox -- settings import` uploads them from this Mac's `config.json`.
3. `npm run setup` updates the Runner, which then reads them from each claim.

The old keys can stay in `config.json`; the Runner ignores them and logs
`config` / `moved-keys` at start.

### The Runner updates itself

Cloud Inbox sends its contract version with every answer. A Runner on an older
version pulls `main` in the checkout it was installed from and runs the same
refresh, `npm run setup -- --runner-only`, which skips the agents and skills.
It does so only with no claimed Job and a clean checkout on `main`, and tries
again every ten minutes. Otherwise it keeps running and the menu says what it's
waiting for. The refresh writes to `~/Library/Logs/factory-hopper/update.log`.

A Runner on a newer version than Cloud Inbox keeps running, and the menu says
Cloud Inbox needs a deploy. The Runner never deploys Cloud Inbox.

So deploying Cloud Inbox is what updates the Runners, within ten minutes. A
version bump that needs a step between the two, like importing pool settings,
has Cloud Inbox hand out no jobs until that step is done, as the `no-settings`
answer does, rather than relying on the order of commands.

A Runner installed before this check doesn't know its checkout: run
`npm run setup` once more.

## Run the Runner

For manual configuration, copy [config.example.json](config.example.json) to
`~/.config/factory-hopper/config.json`, fill every placeholder and set mode
`600`. The config contains:

| Key | Meaning |
| --- | --- |
| `inboxUrl` | Deployed Cloud Inbox URL, including `/hopper`. |
| `bearerSecret` | This machine's secret from Cloud Inbox's `MACHINES`. |
| `machine` | Machine name used in Runner error messages. |
| `leanSettings` | Optional JSON object written unchanged to `<worktree>/.claude/settings.local.json` before an implement, review, fix or closeout launch when that file does not already exist. |

When `leanSettings` is set, the Runner writes the object to
`<worktree>/.claude/settings.local.json` before `orca agent launch` for
implement, review, fix and closeout launches, and adds
`.claude/settings.local.json` once to `<git-common-dir>/info/exclude` so
`git status --porcelain` stays clean. Existing files are never overwritten,
a symlinked `.claude` is rejected so writes stay inside the worktree, attended
refine launches write nothing, and a write or exclude failure is only logged so
the launch still goes ahead.

A first implement launch has no worktree to write into, so with `leanSettings`
set the Runner splits it in two: `orca worktree create` with no agent, then the
file, then `orca agent launch`. A repo that sets `setupAgentStartupPolicy:
wait-for-setup` (in `orca.yaml` or its Orca hook settings) keeps the single
create call and gets no file on its first launch, because Orca holds an agent
for the setup script only when the create call starts it.
[`docs/issue-format.md`](../../docs/issue-format.md#launch) has both argvs.

The Runner reads `config.json` only at startup, so after adding or changing
`leanSettings`, restart the Runner — for an installed LaunchAgent, run
`npm run setup -- --runner-only` from a clean `main` checkout (or
`sh packages/hopper/runner/launchd/install.sh --stop-runner && sh packages/hopper/runner/launchd/install.sh --start-runner`);
for a foreground run, restart `npm run runner`. For example:

```json
{
  "leanSettings": {
    "deniedMcpServers": [
      { "serverName": "claude.ai PostHog" },
      { "serverName": "claude.ai Fastmail" },
      { "serverName": "claude.ai Claude Docs" },
      { "serverName": "claude-in-chrome" }
    ]
  }
}
```

From `packages/hopper`, run the configured Runner in the foreground:

```sh
npm run runner
```

Every 15 seconds it sends one claim, carrying this Mac's `status.json` so the
[pool](cloud-inbox/README.md#pool-status) sees it; while paused or draining the claim
asks for no job, so it only keeps the Mac in the pool. It checks the delegate, allowed creator,
issue tags and branch before launching. Register one checkout per GitHub repo in
Orca first: the Runner matches the issue's repo tag against Orca's registered
GitHub identity. Missing or duplicate registrations refuse the job. Every
registered GitHub repo is eligible for an allowed creator; there is no separate
repo allowlist. After fixing a refusal, delegate again to retry; after a stop
without a PR, undelegate first, then delegate again. When the claiming machine
already has an existing worktree on the issue's branch, a retry picks up there
instead of creating a new worktree, unless an agent is still working in it.

A successful launch posts a thought and reports `launched`; Cloud Inbox queues
the started status whose name begins with the stage's emoji (`🗺️` for a
Refinement job, `🛠️` otherwise), or the team's first started status by position
when no name begins with it; the `Orca` label; and the session creator as
assignee. A failed
job clears the delegate only if it is still this app. Field writes retry through
Cloud Inbox's outbox.

The Runner marks each workspace with its [stage](../../GLOSSARY.md): after a
launch it renames the Orca workspace to the stage emoji and the branch's last
segment, and its thought and response lead with the same emoji. A review swaps the
workspace's emoji for 🔍 and a closeout for 🧹. A failed rename is only logged.

### Pool settings

Cloud Inbox keeps one settings document for the whole pool and sends it with
every claim. [settings.example.json](settings.example.json) shows its keys:

| Key | Meaning |
| --- | --- |
| `allowedCreatorIds` | Linear user ids allowed to delegate. |
| `models` | Model names mapped to Orca `agent`, `model` and optional `effort`. |
| `levels` | For each of `light`, `standard` and `deep`, a nonempty list of configured model names in order of preference, like `"standard": ["Claude Opus 5.5 low", "GPT-6.1 Sol"]`. Before each launch the Runner reads Orca's usage and picks one: a model whose weekly usage resets within 24 hours with under 75% used goes first, then the first model that isn't running out (five-hour window at 90%, or a weekly window at 70% for `light`, 80% for `standard`, 90% for `deep`). A model with no usage reading keeps its place. See [Picker](../../docs/issue-format.md#picker). A plain name is refused. |
| `skill` | Skill to launch; defaults to `do-implement`. |
| `refineRepo` | Optional `owner/name` planning repo for decision tickets, which launch `do-refine`. While it's unset, decision tickets wait in the queue. |
| `closeouts` | Optional switch, on unless `false`. While off, [closeout jobs](cloud-inbox/README.md#closeout-jobs) wait in the queue, though one still expires after 30 days. |
| `refinement` | Optional switch, on unless `false`. While off, Refinement jobs (decision tickets) wait in the queue. |
| `fixes` | Optional switch, off unless `true`. Let Hopper [fix draft PRs](#automated-fixes) when Autopilot reports a failed verifier or a merge conflict. |
| `autopilotRepos` | Optional list of `owner/name` repos where Cloud Inbox runs [Autopilot](cloud-inbox/README.md#autopilot). Missing or empty means off. Needs the GitHub App key. |
| `reviews` | Optional switch, off unless `true`. While on, each draft PR Hopper opened gets an [automated review](#automated-review) once its checks pass. Needs `reviewer`. |
| `reviewer` | The `models` name that reviews those PRs, like `"GPT-6 Astra"`, unless the Fable check said yes for the issue. Its usage isn't checked. |
| `fableCheck` | Optional `{ "model": "<models key>", "judge": "<models key>" }`. Refinement jobs without a matched pin use `model` instead of `levels.deep` unless the Picker says Fable is running out. See [Refinement jobs](../../docs/issue-format.md#refinement-jobs). With the optional `judge`, a `claude` entry, deep implementation issues without a matched pin use `model` when that judge says yes; the Runner's Mac needs the Claude Code CLI signed in. See [Fable check](../../docs/issue-format.md#fable-check). |

From `packages/hopper`, with the Inbox checkpoint on this Mac:

```sh
npm run inbox -- settings import [file]
npm run inbox -- settings show
```

`settings import` reads those keys from a JSON file, by default
`~/.config/factory-hopper/config.json`, and uploads them with the owner password.
Every Runner uses them from its next claim, without a restart. Until settings are
saved, claims answer `no-settings`, jobs keep waiting and the menu bar shows the
Runner as failed.

Model names are settings keys, selected by a level or an issue's `[model=]`
pin. Pins match without case or punctuation: exact match first, then a unique
substring. Unknown or ambiguous pins fall back to the level's model with a thought
in Linear. See the [issue format](../../docs/issue-format.md).

Closeouts use the standard level, Refinement the deep one, and reviews and fixes the model that
built the PR. To change models,
edit the file and run `settings import` again.

Cloud Inbox applies the three switches when a Runner claims: a switched-off kind's jobs
keep Linear's "Queued" thought and run once it's back on. A job already claimed or
launched carries on. A Runner older than the switches doesn't claim Refinement jobs,
so decision tickets wait until it updates itself after the deploy.

### Automated fixes

With `fixes` on, Hopper can resume work on a draft PR a Runner opened.
When Autopilot reports a failed verifier or a conflict with main, the Runner
waits for an idle worktree. It starts `do-implement` in a new tab of the same
Orca workspace, marked 🛠️, with the reason and instructions to merge the
default branch first on conflict. It uses the original model if available,
otherwise the standard level.

Each head commit launches at most one [fix job](cloud-inbox/README.md#fix-jobs),
even if the agent pushes nothing. If an agent started in the worktree before
launch, Hopper refuses that attempt and tries the same commit again once the
worktree is idle. A failed review alone stays with the maintainer.

### Automated review

With `reviews` on, a draft PR the Runner launched is reviewed without you. Once the
`verifier` check passes on the PR's newest commit, and no agent is working in its
worktree, the Runner starts `do-review` in a new tab of the PR's Orca workspace. Each
new commit gets its own review, at most once; a commit that already has a `review`
status gets none. Cloud Inbox queues the [review job](cloud-inbox/README.md#review-jobs)
for the machine that launched the PR.

The session runs on the model that built the PR, so it can fix what the reviewer finds.
When that launch's record is gone (they're kept 30 days) or its model is no longer in
the settings, it uses the standard level. Its prompt names the reviewer:

- `Reviewer: claude <model id> medium (Fable check: yes)` when the
  [Fable check](../../docs/issue-format.md#fable-check) said yes for the issue.
- `Reviewer: codex <model id> (pool reviewer)`, from the `reviewer` setting, otherwise.

The started thought and `runner.log` record the reviewer and the reason.

It needs a repo that runs Factory Verifier's `factory-verifier.yml` workflow, and a
[GitHub token](cloud-inbox/README.md#secrets) that can read Actions and commit statuses.

Nothing launches when an agent started in the worktree meanwhile: the response
says so, and Hopper queues the same commit again once the worktree is idle. While
a review or fix is waiting on a busy worktree, `runner.log` logs one waiting line
per wait.

Nothing launches when the issue was canceled, the PR is no longer an open draft
or can't be verified, or the worktree is gone. The response says which; for those
refusals the commit isn't queued again, so run `do-review` by hand.

### Automated closeout

When a PR the Runner launched merges, the Runner starts a fresh agent in the
issue's worktree to run `do-closeout`, so the after-merge steps run without you.
Cloud Inbox queues the [closeout job](cloud-inbox/README.md#closeout-jobs) for the
machine that launched the PR. The Runner starts the standard level's model with
`orca agent launch` in that worktree, posts a thought and a response, and doesn't
watch it; `do-closeout`'s completion comment lists anything still open.

Nothing launches when the issue was canceled, the merged PR can't be verified as
the launch's, or the worktree is gone from this machine. The response says which;
run `do-closeout` by hand if it's still needed. A failed launch isn't requeued.

### Install and control the Runner

From the repo root, with the config ready and `node`, `orca` and `swiftc` on PATH:

```sh
sh packages/hopper/runner/launchd/install.sh
```

This installs the app at `~/Applications/Factory Hopper.app` and separate per-user
LaunchAgents for the Runner and menu bar app. The menu bar LaunchAgent runs the
app executable directly and restarts it after any unexpected exit, while
**Quit menu bar app** exits cleanly and leaves it closed. Reinstalling restarts
the menu bar app through launchd so the new build is loaded. To install only
the app, add `--app-only`, then choose **Install Runner** in its menu once the
config is ready. The installer also accepts `--install-runner` (app already
installed), `--uninstall-runner`, or `--uninstall` to remove both. Logs
(`runner.log` and `menubar.log`) are in `~/Library/Logs/factory-hopper/`.

The **Runner** switch stops new jobs while allowing current work and PR checks
to finish. Its setting survives restarts. Turning it on starts the Runner if needed.
**Start at login** controls the menu bar app's LaunchAgent. The menu also opens
logs, config and Deep Dives. Status shows readiness, whether Deep Dives are being served, current work, PR watches, connection
failures or the last failed job; **Off** can also mean the Runner is not running.
**Clear finished worktrees** runs the [command below](#clear-finished-worktrees), shows the
list and removes nothing until you confirm; **Recent** then shows the counts.
These lines and the Runner controls appear only when a Runner is installed on this Mac;
**Install Runner** appears only once its config exists.

The **Pool** section lists every machine as idle, off or offline, then the number
of jobs waiting. The app reads Cloud Inbox's `GET /pool` when the menu opens and
at most once a minute otherwise, using the Keychain item setup stored, or on a
Runner Mac the Runner's own config. When a fetch fails, the menu keeps the last
result and adds the time it was fetched.

### Reports

The Runner is the only process that serves `~/Reports`, where deep-dive reports
live, on `http://127.0.0.1:8765/` while it runs; `do-deep-dive` checks that
port instead of starting its own server. A folder answers with its
`index.html`, or else a plain listing of its entries. The server is read-only
(`GET` and `HEAD`), listens on localhost only and never returns a file outside
the folder, symlinks included. It answers only requests addressed to
`127.0.0.1`, `localhost` or a `*.ts.net` name, so a web page whose domain is
rebound to localhost can't read reports. It answers 404 until `~/Reports`
exists. If the port is taken at start-up, the Runner logs `reports` /
`port-in-use` and carries on claiming jobs.

The menu shows whether the reports server is up (`Deep Dives: serving`,
`Deep Dives: not serving`, or `Deep Dives: not serving (port 8765 in use)`).
**Open Deep Dives** opens the listing and is disabled when the server isn't
serving.

Other devices reach it over the tailnet: `tailscale serve --bg 8765`, which
`do-deep-dive` runs on its first report, publishes the local port at the
machine's tailnet address, and that config survives restarts.

### Clear finished worktrees

The Runner can remove the Orca worktrees of finished issues, so they stop piling up.
From the Runner's menu, one click clears the worktrees of finished issues, after
showing you the list. From a shell:

```sh
node packages/hopper/runner/runner.ts --list-finished-worktrees
node packages/hopper/runner/runner.ts --remove-finished-worktrees
```

The list mode changes nothing. It prints the candidates as JSON, each with its
display name, repo, branch, path and issue id. A worktree is a candidate only when:

- it's on this Mac and isn't a repo's main checkout;
- its branch's last segment starts with an issue id, as Linear names branches;
- Cloud Inbox says the issue is completed or canceled (`🧹 Closing Out` is started,
  so a worktree stays until `do-closeout` sets `Done`);
- every agent in it is `done`;
- its working tree is clean: no uncommitted changes and no untracked files.
  Ignored files such as `node_modules` don't count.

The remove mode checks each candidate again right before it runs
`orca worktree rm --run-hooks --delete-branch`. That runs the repo's archive
script, and a failed one keeps the worktree. Orca deletes the local branch only
when it can prove the branch merged. Nothing is forced. It prints each
candidate's outcome, `removed`, `kept` or `failed`, with the reason, and one
failure never stops the rest. It adds one `worktrees` / `worktrees-cleared` entry
with the counts to `runner.log`; it isn't a job, so it never shows as the last
failed job. When Orca or Cloud Inbox can't be reached, it removes nothing, says
why and exits 1.

Both modes use the Runner's config and work whether or not the Runner is running.
They claim no jobs.

### Recovery and PR checks

Before creating a worktree, the Runner saves launch intent in `launches.json`
beside its config. Lost launch reports can be recovered on this machine without
creating another worktree. Recovery checks an interrupted intent against the
exact local Orca checkout and branch (a retry into an existing worktree is not
recovered this way, because the worktree already existed). A matching worktree proves neither agent
startup nor that the agent is still running. Keep launch state private and backed
up: corrupt state is treated as empty, losing recovery. A lost response can cause
a repeated thought; delivery is at least once.

PR watches run every 45 seconds and survive restarts in
`watching.json` under `${XDG_STATE_HOME:-~/.local/state}/factory/` (relative
`XDG_STATE_HOME` is ignored). Cloud Inbox can recover this machine's open watches.
Once the PR is linked the watch goes on quietly, so a [review](#automated-review) or [fix](#automated-fixes) can start,
until the PR merges or closes; the menu bar stops counting it.
It verifies PRs against the recorded repository and exact branch before
the Runner posts the final PR response. This ends Linear's working state; it
neither merges the PR nor marks the issue Done. It checks the PRs attached to the
issue, and when none of them is the launch's, asks GitHub for the branch's PRs, so a
repo Linear's GitHub integration doesn't cover still gets its reply, up to five minutes
later when no GitHub token is set. The branch is the
one Orca made, which carries a numeric suffix when the name was taken without a
reusable worktree on this machine.
GitHub checks use its public API, unauthenticated
unless the optional [GitHub token](cloud-inbox/README.md#secrets) is set; without it
private PRs can't be confirmed, and with a token that can't read the PR the Runner
says so once. Rate limits and outages also prevent confirmation. When `orca worktree ps`
shows the watch's agent stopped (every agent `done`, or none left) for 10 minutes
without a PR, the Runner replies that the agent stopped and ends the watch. It
counts only the one local, linked, unarchived worktree on this Mac in the repo's
one registered checkout, at the watch's exact branch (excluding the primary
checkout and archived worktrees); anything else waits for the 24 h reply. The
stopped time is kept in memory, so a restart starts it over. Otherwise, after 24 hours without
a confirmed PR, the Runner asks you to check the Orca worktree. Terminal sessions
are dropped without another response.

The same state directory holds disposable `status.json` for the menu and a
`paused` flag for the Runner switch. Creating that flag pauses new jobs;
removing it resumes them. Keep `watching.json` private: it contains claim authority.

## Test locally

Use Node.js 26. From `packages/hopper`:

```sh
npm ci --ignore-scripts
npm test
npx wrangler deploy --dry-run
```

Tests use fake Linear responses and in-memory SQLite without credentials. The dry
run checks the Worker bundle without deploying. For local Cloudflare development,
copy [.dev.vars.example](.dev.vars.example) to `.dev.vars`, fill it in and run
`npx wrangler dev`. Local storage is separate; Linear cannot deliver to localhost.

## Security

Cloud Inbox alone holds the Linear app credentials and its
`read,write,app:assignable` grant. A machine's bearer secret permits only the
named API operations on its own claims. Machines must treat job content as
untrusted input. A compromised Worker can read and edit accessible workspace data
and tamper with the shared queue: the boundary is its code, not narrower Linear
permissions. You own deployment, credentials and usage charges.
