# Cloud Inbox

Cloud Inbox is Hopper's hosted service: one Cloudflare Worker, one
SQLite-backed Durable Object, one Linear app installation and a shared job queue.
The [Hopper guide](../README.md) covers Runner setup, recovery and security.

## Deploy and connect

Use Node.js 26. You need a Cloudflare account with Workers and SQLite-backed
Durable Objects, plus a Linear workspace admin to create and authorize a private
app. From `packages/hopper`:

```sh
npm ci --ignore-scripts
npm run inbox -- login
npm run inbox -- setup
```

Setup asks for the account ID, Worker name, stable machine key and Linear workspace
UUID. It deploys to a `workers.dev` HTTPS address, generates owner and machine
secrets, and opens a prefilled app registration page. Keep webhooks enabled, with
Agent session events, `Attachment` events (for [closeout jobs](#closeout-jobs)) and
Inbox notifications (for [delegating again](#delegating-again)) all ticked. Enter the
app credentials when asked; setup uploads the config.
It then opens a prefilled GitHub page for an optional [token](#secrets) that lets the
PR check read private repos.
Custom domains require manual configuration.

Back up `.cloud-inbox.local.json` in your secret manager. It and its generated
`.toml` are gitignored and owner-only. The checkpoint contains app credentials and
machine authority, but no Linear tokens. Rerun setup to resume; restore the original
checkpoint before operating an existing deployment. Setup refuses remote secrets
without it. Keep the Worker name and machine keys stable to preserve stored state
and claim access. Adding machines requires manual `MACHINES` configuration.

These commands require the deployed Cloud Inbox and its saved checkpoint:

```sh
npm run inbox -- connect
npm run inbox -- status
```

Approve `read,write,app:assignable` in the browser, then run status to verify the
workspace and app identity. The Runner receives a machine bearer secret, never
Linear tokens; there is no pairing flow.

## Operate and check

Also requiring the deployed Inbox and checkpoint: `npm run inbox -- update`
deploys code while preserving configuration, tokens and jobs;
`npm run inbox -- credentials` corrects the original app's credentials;
`npm run inbox -- github-token` sets or replaces the [GitHub token](#secrets);
`npm run inbox -- github-app` sets or replaces the GitHub App key that runs [Autopilot](#autopilot);
`npm run inbox -- workos` turns on [WorkOS sign-in](#sign-in-with-workos) for the owner page and sets who its owners are;
`npm run inbox -- sign-out-all` ends every owner session;
`npm run inbox -- disconnect` blocks token use and verifies revocation at Linear;
`npm run inbox -- reconnect` starts browser approval again;
`npm run inbox -- viewer <name>` issues a read-only [viewer secret](#pool-status);
`npm run inbox -- settings import [file]` uploads the [pool settings](../README.md#pool-settings)
from a JSON file, by default `~/.config/factory-hopper/config.json`, reading only
the pool settings' keys; `npm run inbox -- settings show` prints the saved ones. The owner page
edits them too; see [Edit settings on the page](#edit-settings-on-the-page).
A failed disconnect leaves credentials blocked for retry. Jobs survive disconnection. These commands
do not remove Cloudflare resources or Linear app registrations.

Delegate a disposable issue to the app and check for its queued thought while the
Runner is off. Stop the session and check for its stopped response. With a configured
Runner on, delegate a valid issue and check that Orca starts it. Local checks and
bundle validation are in [Test locally](../README.md#test-locally); they need no deployment.

Past log lines are kept in Cloudflare Workers Logs (**Workers & Pages** → the Worker →
**Observability** → **Logs** in the Cloudflare dashboard: 3 days on Workers Free, 7 days on
Workers Paid); an Inbox deployed before this change starts keeping them after
`npm run inbox -- update`. Stream live lines with `npx wrangler tail` from `packages/hopper`
(pass `--config .cloud-inbox.local.json.toml` when using setup's generated config). Query strings
are redacted from Workers Logs, and Cloud Inbox's own log lines record ids, times and outcomes
only, never secrets or payload bodies.

## Secrets

[`.dev.vars.example`](../.dev.vars.example) shows the shape. Setup uploads:

- `LINEAR_ORG_ID`: permitted workspace UUID.
- `ADMIN_SECRET`: owner password for HTTP Basic authentication (any username).
- `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET`: one app.
- `MACHINES`: JSON map of machine key to unique bearer secret, at least 32 characters.
- `VIEWERS` (optional): JSON map of viewer name to the SHA-256 hex of its secret.
- `WORKOS_API_KEY`, `WORKOS_CLIENT_ID` (optional, together): [WorkOS sign-in](#sign-in-with-workos).
  One without the other is a configuration error naming the missing one.
- `WORKOS_OWNER_IDS` (with WorkOS): JSON array of the WorkOS user ids that are owners.
- `SESSION_SECRET` (with WorkOS): signs owner sessions, at least 32 characters. Without it or
  `WORKOS_OWNER_IDS`, WorkOS sign-in lets nobody in.

- `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (optional, together): the GitHub App that runs
  [Autopilot](#autopilot). Without both, Autopilot is off.

Invalid configuration returns 503 without deleting jobs or installation state.
Only Cloud Inbox stores and refreshes Linear access and refresh tokens.

`GITHUB_TOKEN` (optional) lets the PR check read pull requests in private repos;
without it only public repos' PRs are seen. Use a fine-grained token, not a classic
one, owned by the account or org that owns the repos, with **All repositories** and
**Pull requests**, **Actions** and **Commit statuses**, each **Read-only**, nothing else, so
new repos need no change. [Review jobs](#review-jobs) and [fix jobs](#fix-jobs) need the last two: a token without
them starts neither and only logs `pr-metadata-403`. The token
has no general **Contents** access, but it can read any source code that PR diffs and
patches show, across all of that owner's repos, plus repo metadata. One token covers
one owner. An org that requires approval returns 404 until it approves the token (an
org owner's token is approved automatically). An org that caps token lifetime makes
GitHub ask for an expiry; replace the token before it ends.

Setup asks for the owner and opens GitHub's token page with the name, owner, no
expiry and the permissions filled in. GitHub can't preselect repository access, so
choose **All repositories** there, check that the three **Read-only** permissions are still
listed, generate the token and paste it; setup reads it with hidden input and stores
it only as a Worker secret. An empty owner or token skips it. Replace it, for
example when it expires, with `npm run inbox -- github-token`, which reuses the saved
owner. Cloud Inbox sends it only to `api.github.com` and never logs or returns it.

## Autopilot

Cloud Inbox can run [Autopilot](../../../docs/autopilot.md#the-hopper-version) in the repos
you list, in place of the repo's Actions workflows. It is off until it has both a GitHub App
key and a repo under **Autopilot repos**. About every 2 minutes its own alarm checks every
open PR in each listed repo, with or without a Runner connected. It marks PRs ready and
returns them to draft. It never merges.

A GitHub App holds the write access, not a personal token, so each check uses a token that
GitHub limits to one repo and expires within the hour.

1. **Create the App.** On GitHub, open **Settings** → **Developer settings** → **GitHub Apps**
   → **New GitHub App**, under the account or org that owns the repos. Give it any name and
   homepage URL, turn **Webhook** → **Active** off, and choose **Only on this account**. Under
   **Repository permissions** set exactly these and nothing else:
   - **Actions** and **Checks**: Read-only
   - **Commit statuses**, **Contents** and **Pull requests**: Read and write

   GitHub adds **Metadata** read-only itself. Never grant **Workflows** or
   **Administration**: Cloud Inbox refuses a token that carries either. Contents access is
   what GitHub requires to mark a PR ready or draft; Autopilot writes no files.
2. **Install it on chosen repos only.** On the App's page choose **Install App**, then
   **Only select repositories**, and pick the repos Autopilot should run in.
3. **Store the key.** On the App's page note the **App ID**, then **Generate a private key**,
   which downloads a `.pem` file. Run `npm run inbox -- github-app` and give it the id and
   the file's path; the path prompt hides its input. Setup stores the key only as a Worker
   secret and never prints or saves it. Delete the downloaded file.
4. **Move the repo over.** Delete the repo's `.github/workflows/autopilot.yml`,
   `.github/workflows/autopilot-pr.yml` and `scripts/autopilot.mjs`, and change its
   `AGENTS.md` review rule to the Hopper wording [do-repo-setup](../../../skills/do-repo-setup/SKILL.md)
   writes. A repo uses one version or the other.
5. **List the repo** under **Autopilot repos** on the owner page, or as `autopilotRepos` in
   the [pool settings](../README.md#pool-settings).

**Rotate the key:** generate a new private key on the App's page, run
`npm run inbox -- github-app` with it, then delete the old key on the App's page.

**Stop it at once:** clear **Autopilot repos** on the owner page, which stops the checks before
the next repo is checked, or suspend the App (**Settings** → **Applications** → **Installed GitHub
Apps** → **Configure** → **Suspend**), which makes GitHub refuse its tokens. Open PRs keep
the state they had; nothing marks them ready or returns them to draft until a version runs
again.

The repo comes only from the setting and each PR only from GitHub's list of that repo's open
PRs. No Runner, viewer or webhook request chooses what is written. The key stays a Worker
secret and the tokens stay in memory: neither goes in the checkpoint, storage, logs, pages
or Runner answers. Each write logs one line with the repo, PR, head commit, action and
outcome.

**Limits.** One check costs 4 GitHub requests per repo plus 4 per PR Autopilot judges (fork PRs cost none), so
about 24 at 5 open PRs and 124 at 30. Workers Free allows 50 outgoing requests per alarm,
which covers about 10 open PRs across the listed repos; past that the later PRs fail and show
as the repo's last error, and Workers Paid (10,000) is needed. GitHub allows each
installation at least 5,000 requests an hour, and 30 open PRs use about 3,700.

## Owner page

The signed-in owner page at `/hopper/` shows what needs you, what's running and what's
next above the saved [pool settings](#edit-settings-on-the-page), in four read-only groups:

- **Needs you:** open PRs from Hopper's launches that are ready to merge or carry a
  `**Needs you:**` line in their description.
- **Running:** claimed Jobs with a live lease, showing each job's kind, issue, PR (when
  present) and claiming machine.
- **Up next:** queued Jobs in the order they will start, with runnable jobs ahead of jobs
  held by a setting that's off (or missing settings / planning repo), noting why a held
  job is waiting.
- **Waiting:** other open PRs from Hopper's launches, showing whether each waits on
  checks, review or a fix, or has no PR reading yet.

The PRs [Autopilot](#autopilot) checks join **Needs you** when ready to merge and **Waiting**
otherwise, whoever opened them. An **Autopilot** section below lists each repo with when it
was last checked and its last error, or says Autopilot is off.

Each issue or PR appears once, in the first group that fits, linking its Linear issue and
GitHub PR. PR readings come from Cloud Inbox's in-memory watch cache and refresh when a
Runner polls, so a newly linked PR says it has no reading yet and a reading 5 minutes or
older shows its age. Empty groups say they are empty, and signed-out requests see none of
the queue or settings.

## Sign in with WorkOS

The [owner page](#owner-page) at `/hopper/` shows the queue groups above the saved pool
settings, with an Edit link on each section that has a form (see
[Edit settings on the page](#edit-settings-on-the-page)). Without
WorkOS it asks for the owner password. With WorkOS, it offers a sign-in through
WorkOS AuthKit that lets in only the WorkOS user ids you list as owners, and the page
and its forms refuse the owner password. The setup commands keep using the password.

1. In the WorkOS dashboard, create an environment for Cloud Inbox, separate from any
   product's, and turn on **AuthKit**.
2. Turn **self sign-up off**, then invite each owner under **Users**. Copy each owner's
   user id (`user_…`) from there.
3. In the application's **Redirects**, add `https://<your-host>/hopper/auth/callback`
   as a redirect URI and `https://<your-host>/hopper/` as the sign-out URI, for each
   host that routes to the Worker (the `workers.dev` address and any custom domain). If
   WorkOS asks for a sign-in endpoint, use `https://<your-host>/hopper/auth/signin`.
4. Copy the API key (`sk_…`) and Client ID (`client_…`), then run
   `npm run inbox -- workos`. Paste both, which it reads with hidden input, then type the
   owners' user ids separated by spaces. It stores them as Worker secrets, never in the
   checkpoint, along with a random `SESSION_SECRET` it makes the first time.
5. Open `https://<your-host>/hopper/` and sign in.

A sign-in sets an owner session: a cookie signed with `SESSION_SECRET`, holding only the
WorkOS user id and an expiry 24 hours out. It works on every owner route, but only while
WorkOS is on and the id is on the list, which every request checks.

- **Add or remove an owner:** rerun `npm run inbox -- workos`, press Enter to keep the API
  key and Client ID, and type the whole new list. Removing an id ends that person's
  sessions while it is off the list. If you add it back within 24 hours, run `sign-out-all` first,
  or a cookie from before works again.
- **Sign everyone out:** `npm run inbox -- sign-out-all` replaces `SESSION_SECRET`. The owner
  password stays the same. Signing out on the page clears only that browser.

### Upgrade an install that already uses WorkOS

Older versions let in anyone who finished the WorkOS sign-in. Go in this order, so there is
no time when nobody can sign in:

1. Copy each owner's user id from **Users** in the WorkOS dashboard.
2. With the new code checked out, run `npm run inbox -- workos`, press Enter to keep the API
   key and Client ID, and type the ids. The running version ignores the new secrets.
3. Run `npm run inbox -- update`.
4. Sign in again: the update ends every older session.

### Get back in

If you run `update` first or list the wrong id, the page lets nobody in and
refuses the password too. Webhooks, Runners and the setup commands keep working. Run
`npm run inbox -- workos` again with the right ids; it goes through your Cloudflare login, not
the page. A refused sign-in shows the WorkOS user id it was for, so you can copy it from there.

## Edit settings on the page

The [owner page](#sign-in-with-workos) edits the pool settings too, one section at a time: each section with an
**Edit** link opens a form at `/hopper/settings/<section>` (for now **Job kinds**, **Levels**, **Fable check**,
**Models**, **Who can delegate**, **Autopilot repos** and **Skill and planning repo**) that saves only that section. The form checks the whole
document as `settings import` does, and a refused save changes nothing and keeps your edits.
Every save bumps a settings version, and each form carries the version it loaded: a save
after anyone else's, `settings import` included, is refused as stale until you reload.
`settings import` sends no version, so it always replaces. Form posts must come from Cloud
Inbox's own origin (the `Origin` header), since a browser resends the owner password on a
post from another site. Every other owner route, sign-in and both callbacks included, refuses
a foreign `Origin` too, but accepts none at all, since the setup commands and redirects send none.

**Who can delegate** names each allowed Linear user id by name and email, read from Linear
with the app's token each time the page loads, and its form is a checkbox per active
person. App users, like Hopper itself, are left off unless one is already allowed. When
Linear doesn't answer, the page shows the bare ids with "Couldn't load names from Linear",
and the section can't be edited until it does.

**Levels** lists each level's models, most preferred first. Drag a row, or use its ↑ ↓ buttons, to
reorder; × removes it and **Add model…** appends a configured model the level doesn't list yet. Its
form is the only one with a script, which the page's Content Security Policy allows by a per-response
nonce; without JavaScript the list can't be changed.

**Fable check** picks the Fable model from the configured models, or Off to remove `fableCheck`,
and a judge from the models whose agent is `claude`, or No judge.

## Routes

All routes are under `/hopper`. Owner routes require the Basic password or, with
[WorkOS](#sign-in-with-workos) on, an owner session. With WorkOS on, the page and its forms (`/` and
`/settings/<section>`) take only the session. Owner routes, sign-in and both callbacks
answer 403 to an `Origin` that isn't Cloud Inbox's own. Runner routes require `Authorization: Bearer <machine secret>`; `GET /pool` also
accepts a viewer secret.

| Method and path | Purpose |
| --- | --- |
| `GET /` | The owner page: four read-only queue and PR groups (**Needs you**, **Running**, **Up next**, **Waiting**) above the pool settings by section, with Edit links. Otherwise a sign-in link with WorkOS on, or a password prompt. |
| `GET /settings/<section>` | Owner's form for one section (`models`, `who`, `repo`), carrying the settings version it loaded; 404 for any other; 503 for `who` when Linear can't list the workspace's users. |
| `POST /settings/<section>` | Owner saves that section's form into the current settings. 403 unless `Origin` is Cloud Inbox's own; 400 with the form and the validator's message; 409 when the settings changed since the form loaded; 503 for `who`, changing nothing, when Linear can't list the users; 303 to `/` when saved. |
| `GET /auth/signin` | With WorkOS on, starts AuthKit sign-in with a signed state that lasts 10 minutes; 403 while no owner is listed. |
| `GET /auth/callback` | Checks the state, exchanges the code with WorkOS and sets the owner session; 403 for a user who isn't a listed owner. |
| `POST /auth/signout` | Clears the owner session and returns to the page. |
| `GET /install` | Owner starts Linear OAuth with PKCE and single-use state. |
| `GET /callback` | Validates state, workspace and exact scopes; stores tokens. |
| `GET /status` | Owner verifies connection; returns `{connected: boolean}`. |
| `POST /disconnect` | Owner blocks and revokes tokens; preserves jobs. |
| `POST /webhook` | Receives signed Linear Agent session events, PR `Attachment` events and Inbox notifications. Every other event is logged as `ignored`, with its `type` and `action`. |
| `GET /settings` | Owner reads the pool settings; 404 before any are saved. |
| `PUT /settings` | Owner replaces the pool settings (JSON, at most 64 KiB); 400 names the bad key. |
| `POST /jobs/claim` | Stores the machine's latest `status.json`, sent as the body (JSON object, at most 64 KiB), and marks it seen; then claims the oldest eligible job for 10 minutes, with the pool settings as `settings`. `?kinds=` lists the [job kinds](#job-kinds) to take, such as `delegation,closeout,refinement,review,fix`; 204 when empty; `409 {"error":"no-settings"}` while no settings are saved, leaving the job queued. |
| `GET /jobs/watching` | Recovers this machine's launched jobs, with `opened: true` on one whose PR is linked and still open. |
| `GET /jobs/<id>/task` | Reads issue and delegation details for the claim; for a [closeout](#closeout-jobs), [review](#review-jobs) or [fix job](#fix-jobs), also the launch details. |
| `POST /jobs/<id>/updates` | Queues a thought, response or error (1–2000 characters); refuses a response starting `Opened `, which only `pull-request` posts. |
| `POST /jobs/<id>/launched` or `/jobs/<id>/failed` | Records outcome and queues field writes. `/failed` accepts optional `{"reason":"agent-working"}` so a refused review or fix can be queued again once the worktree is idle. |
| `GET /jobs/<id>/watch` | Reads session, issue and verified PR status, from the PRs attached to the issue or, when none is the launch's, the ones GitHub lists for its branch (without a `GITHUB_TOKEN`, asked only every five minutes); a GitHub 401, 403 or 404 that isn't a rate limit posts "Can't read the PR; check the GitHub token." once. Once the PR is linked, answers `opened: true` and the [head commit](#review-jobs) until the PR merges or closes; `&idle=true` says no agent is working in the launch's worktree, and `waiting` names a review or fix waiting on a busy worktree. |
| `POST /jobs/<id>/pull-request` | Links the first verified PR from this launch, checks again that the session is live and the PR still verified, then queues the `Opened <url>.` response, which ends the session; returns `{url}`. `409 {"error":"ended"}` when the session has ended and `409 {"error":"no-pr"}` when no PR is confirmed, with no response queued. |
| `POST /issues/states` | Reads each issue's Linear state type from `{identifiers: ["ABC-123", …]}` (1–1000 identifiers, at most 32 KiB); returns `{"ABC-123": "completed", …}`, with `unknown` for an issue Linear doesn't know. Changes nothing. |
| `GET /pool` | Lists every machine's latest snapshot, last-seen time and online state, plus queue depth. |

Per-job routes require `?claimId=<claimId>` and reject another machine's claim. Runner refusals answer JSON `{"error":"<reason>"}`: 409 for `no-settings`, `not-claimed`, `ended` and `no-pr`, and 502 for `linear`.
Expired leases return to the same machine only. Stop or delegate again if that
machine cannot return. Webhook activities and field writes retry through a durable
outbox; delivery is at least once. There is no token-sharing endpoint.

### Delegating again

Linear sends an Agent session event only the first time an issue is delegated to the
app. Delegate it again, after a stop or an undelegation, and Linear sends just an Inbox
notification (`AppUserNotification`, action `issueAssignedToYou`). Cloud Inbox waits
five seconds for a session event. If none comes and the issue is still delegated to the
app, it opens a new agent session on the issue itself and queues the job there, which
replaces the issue's earlier jobs as any new delegation does. Whoever delegated, named
in the notification, stands in for the session's creator. Each notification starts one
session at most, and an undelegation notification starts nothing.

One delegation starts one run, however late its notification or its session event
arrives. Before opening a session, Cloud Inbox reads the issue's history for when it was
last delegated to the app; if the issue's newest session is no older than that, the
notification belongs to a delegation already running and is logged as `covered`. A
session event that arrives after Cloud Inbox opened the session ends as replaced. If the
history can't be read, Cloud Inbox opens the session: a second run is better than a
delegation that starts nothing.

This needs the app's **Inbox notifications** webhook category. Setup's registration
page asks for it. An app registered before this must have it switched on by hand:
open the app in Linear's API settings, tick Inbox notifications under its webhook
events, and save. Without it, delegating again does nothing.

### Job kinds

Every job has a kind. A delegation is a `delegation` job, unless its issue has a label
starting with `wayfinder:`: then it's a `refinement` job, which the Runner gives to
`do-refine`. Cloud Inbox reads the issue's labels when it queues the job, giving the read
two seconds so the webhook still answers in time; a read that fails or runs late queues a
plain delegation. Labels that change after that don't change the kind. Cloud Inbox
queues `closeout`, `review` and `fix` jobs itself, as below.

A claim names the kinds it takes; absent or unknown kinds take nothing, so a claim
asking for none only marks the machine seen. On top of that, the pool settings withhold a kind:
no `closeout` job while `closeouts` is `false`, no `refinement` job while
`refinement` is `false` or `refineRepo` is unset, no `fix` job unless `fixes` is `true`, and no `review` job unless `reviews` is
`true`. Withheld jobs keep waiting and are handed out once the setting allows them, though
a follow-up still expires after 30 days;
a job already claimed or launched is unaffected.

### Closeout jobs

When a PR the Runner launched merges, Cloud Inbox queues a closeout job for the
machine that launched it. It acts only on an `Attachment` update that moves a PR to
`merged`, and only when the issue's newest launch that no newer delegation replaced
recorded that PR's repo (case-insensitive) and head branch. A Refinement job records
neither, so it never matches. Each launch queues one closeout at most, so replays and
`closed` → `open` → `merged` flips add nothing. Each `Attachment` event is logged as
`queued`, `no-match`, `duplicate` or `ignored`.

The outbox then creates a new agent session on the issue, beside the launch's thread,
and retries until Linear accepts it; only then is the job queued, with the session id
as its id and pinned to the launch's machine. The job records the launch it closes out
and the PR's URL. A claim gets a closeout job only when it asks with `?kinds=closeout`,
so older Runners never see one. A new delegation of the issue replaces a waiting
closeout, and one that arrives first drops it. Finishing a closeout job, as `launched`
or `failed`, writes nothing back to the issue: no status, label or delegate change. One
no machine claims within 30 days is ended.

A closeout job's task adds `kind: "closeout"` and `launch`, the `{repo, branch}` its
launch recorded. It adds `skip: "canceled"` when the issue is canceled. Otherwise it
checks the issue's PR attachments the way `watch` does, base and head repo equal to the
launch's repo and head branch equal to its branch, and also needs that PR merged. If
none passes, it adds `skip: "unreadable"` when GitHub refused one of them with a 401, 403
or 404 that isn't a rate limit, which points at its token, and `skip: "unverified"`
otherwise, including a timeout, a 5xx or a rate limit. A launch's record is kept while
a closeout of it is, so a closeout claimed late still names its launch. The Runner
turns a skip into the session's final response instead of launching. A merge whose
webhook never arrives, or that comes more than 30 days after its launch, gets no
closeout job; run `do-closeout` by hand.

Linear also sends a `created` webhook for the new session, possibly before the create
returns, or when its response is lost. A `created` session with no human creator, on an
issue with a closeout, is logged `own-session` and never queued as a delegation; if its
closeout is still waiting on the create, the session becomes the closeout job.

### Review jobs

Linking a launch's PR ends its session, not its watch: the watch goes on until the PR
merges or closes. Each answer then carries `head`, from Cloud Inbox's last read of GitHub:

- `sha`: the PR's newest commit.
- `draft`: whether the PR is a draft.
- `verifier`: the newest `factory-verifier.yml` run on that commit: `none`, `pending`,
  `success` or `failure`. A fine-grained token can't read checks in a private repo, so
  this reads the workflow run instead.
- `autopilot` gives the commit status state and description when present.
- `reviewed`: whether the commit has a `review` status, in any state.

It reads GitHub every two minutes per open PR while `reviews` or `fixes` is on and there is a
`GITHUB_TOKEN`, and every 30 minutes otherwise.

When a read finds a draft with `verifier` green and no `review` status, `reviews` is on and
the Runner says the worktree is idle, Cloud Inbox queues a review job. While the worktree is
busy, `watch` answers `waiting: "review"` instead. Each commit launches one review at most: a
review failed with `{"reason":"agent-working"}` releases that commit so it can be queued again
once the worktree is idle, while a launch or any other failure keeps it from retrying. From
there it works as a [closeout job](#closeout-jobs) does: a new agent
session, pinned to the launch's machine, claimed only with `?kinds=review`, replaced by a
newer delegation, ended after 30 days unclaimed, and nothing written back to the issue.

Its task adds `kind: "review"`, `launch`, and `retryable: true` when Cloud Inbox has the commit key to release on `agent-working`. It can add `skip: "canceled"`, `"unreadable"` or
`"unverified"` as a closeout's does, or `"not-draft"` when the PR was marked ready, merged or
closed while the job waited. PRs linked before Cloud Inbox had review jobs aren't watched,
and a PR that is closed and reopened isn't picked up again.

### Fix jobs

With `fixes` enabled (off by default), an idle draft gets a `fix` job when its
`autopilot` status is `failure` and lists `verifier` or `conflicts with main`.
A review failure alone needs human attention. A fix takes precedence if the
same read would also start a review.

Each head launches at most one fix, independently of its review; like a review, a fix
failed with `{"reason":"agent-working"}` can be queued again once the worktree is idle,
and `watch` answers `waiting: "fix"` while it waits on a busy worktree. Cloud Inbox opens
a new Linear session pinned to the launch machine. A claim with `?kinds=fix`
gets the same draft checks as a review and a task with `kind: "fix"`, `launch`
and the Autopilot description in `fixReason`. If the head changed while the job
waited, the task returns `skip: "new-head"` instead of launching the old fix.

### Pool status

Each Runner poll is one claim carrying its `status.json`, even while the Runner is paused
or draining: then it asks for no kinds. Cloud Inbox stores the snapshot and marks the
machine seen in the same step as the claim, keeping only each machine's latest snapshot.
A machine is offline after 5 minutes unseen, so a long job can show offline until it ends.
`queueDepth` counts issues waiting to be claimed, expired leases and withheld Refinement jobs included. Follow-up jobs wait for their own machine, so they don't count.

`npm run inbox -- viewer <name>` prints a viewer secret once and uploads only its
hash. A viewer secret reads `GET /pool` and gets 403 everywhere else; running the
command again for the same name replaces the secret.
