// The shared job queue every machine claims from, and the outbox of agent activities
// Cloud Inbox posts, kept in Cloud Inbox's Durable Object. Runs under Node for tests, so SQL goes through `Sql`,
// which both Cloudflare's SqlStorage and a node:sqlite adapter satisfy.

import { ENDED_STATUSES, LIVE_STATUSES, type ClaimedJob, type FailureReason, type Head, PULL_REQUEST, type IssueStates, type JobKind, type Opened, type Outcome, type Refusal, type Task, type UpdateType, type Watch, type Watching } from '../contract.ts';
import type { LaunchEvidence } from '../job.ts';
import { kindAllowed, type PoolSettings } from '../settings.ts';
import type { AppAuth } from './auth.ts';
import { checkRepo, type AutopilotPullRequest, type GithubApp } from './autopilot.ts';
import { log } from './routes.ts';

const GRAPHQL_URL = 'https://api.linear.app/graphql';
const LEASE_MS = 10 * 60_000;
/** How often Cloud Inbox runs Autopilot on the setting's repos. */
export const AUTOPILOT_EVERY_MS = 2 * 60_000;
const HISTORY_MS = 30 * 24 * 60 * 60_000;
const POST_TIMEOUT_MS = 10_000;
/**
 * How long a delegation notification waits for Linear's own `created` event before Cloud Inbox
 * opens the session itself. A first delegation sends both, within a second of each other.
 * A notification also counts as the same delegation as a session Linear made within this long of
 * it, by Linear's own timestamps, however late either arrives. Past that, `#hasSession` asks
 * Linear when the issue was last delegated, and a `created` that comes after Cloud Inbox opened
 * the session ends as replaced.
 * ponytail: delegating again within the wait of the issue's newest session starts nothing.
 * Match sessions to delegations by id if Linear ever names one in the other.
 */
export const DELEGATION_WAIT_MS = 5_000;
/** How long after a delegation notification a `created` with no human creator can be Cloud Inbox's own. */
const OWN_SESSION_MS = 10 * 60_000;
/** How long a `created` webhook waits for the issue's labels, well inside Linear's 5-second deadline. */
const LABELS_DEADLINE_MS = 2_000;
// Leave room for Linear reads and linking within the Runner's 30-second deadline.
const METADATA_TIMEOUT_MS = 5_000;
// Without a token GitHub allows 60 requests an hour, and the Runner's stop clock is 10 minutes.
const TOKENLESS_LIST_EVERY_MS = 5 * 60_000;
/**
 * How often an opened PR is read from GitHub, three requests each time: while reviews or fixes are on and
 * there is a token, and otherwise.
 * ponytail: 90 requests an hour per open PR with a token, so about 55 open PRs reach its 5,000 an
 * hour; without one 6 of the 60. GitHub webhooks would replace the reads if a pool outgrows that.
 */
const OPENED_EVERY_MS = 2 * 60_000;
const OPENED_SLOW_MS = 30 * 60_000;
/** Factory Verifier's workflow file, the same in every repo that adopts it; its last job is the `verifier` check. */
const VERIFIER_WORKFLOW = 'factory-verifier.yml';
const RETRY_MAX_MS = 60 * 60_000;
/** A machine unseen this long is reported offline: many missed 15-second polls. */
const OFFLINE_MS = 5 * 60_000;
/** The longest status update a machine may post, in characters. */
export const MAX_UPDATE_CHARS = 2000;
/** The Dispatch target label a launch sets. The Runner only launches in Orca. */
const DISPATCH_LABEL = 'Orca';

export const MESSAGES = {
  queued: (app: string) =>
    `Queued for ${app}. It starts when a machine picks it up, which can take a while if every machine is busy or asleep.`,
  replaced: 'Replaced by a newer delegation.',
  stopped: 'Stopped watching. The agent in Orca keeps running; stop it there if needed.',
  replies: "Hopper doesn't read replies; steer the agent in Orca.",
  newer: 'Replaced by a newer job on this issue.',
  expired: (kind: string) => `No machine picked up this ${kind} within 30 days, so it was dropped.`,
  unreadable: "Can't read the PR; check the GitHub token.",
};

// Every Linear document Cloud Inbox sends. Variables come only from the job, never the machine,
// except STATES, which reads the identifiers the route already checked.
const ACTIVITY = 'mutation ($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }';
const TASK = `query ($issue: String!, $session: String!) {
  issue(id: $issue) { identifier title description project { description } branchName state { type } delegate { id } labels { nodes { name } } }
  agentSession(id: $session) { creator { id } } }`;
const CLOSEOUT_TASK = TASK.replace('labels { nodes { name } }', 'labels { nodes { name } } attachments { nodes { url } }');
const WATCH = `query ($issue: String!, $session: String!) {
  issue(id: $issue) { state { type } attachments { nodes { url } } } agentSession(id: $session) { status } }`;
const LINK = `mutation ($session: String!, $url: String!) {
  agentSessionUpdate(id: $session, input: { addedExternalUrls: [{ label: "Pull request", url: $url }] }) { success } }`;
const LAUNCH = `query ($issue: String!, $session: String!) {
  issue(id: $issue) { delegate { id } state { type } team { id states(filter: { type: { eq: "started" } }) { nodes { id name position } } }
    labels { nodes { id parent { id } } } }
  agentSession(id: $session) { creator { id } }
  issueLabels(filter: { name: { eq: "${DISPATCH_LABEL}" } }) { nodes { id team { id } parent { id } } } }`;
const DELEGATE = 'query ($issue: String!) { issue(id: $issue) { delegate { id } } }';
export const LABELS = 'query ($issue: String!) { issue(id: $issue) { labels { nodes { name } } } }';
// ponytail: the newest 50 changes; a delegation buried under more than that reads as unknown, so its session is opened.
const DELEGATED_AT = 'query ($issue: String!) { issue(id: $issue) { history(first: 50) { nodes { updatedAt fromDelegate { id } toDelegate { id } } } } }';
const ISSUE_UPDATE = 'mutation ($issue: String!, $input: IssueUpdateInput!) { issueUpdate(id: $issue, input: $input) { success } }';
/** At most `STATES_PAGE` identifiers per request, so each answer fits one page. */
const STATES = `query ($filter: IssueFilter!) {
  issues(filter: $filter, first: 250, includeArchived: true) { nodes { identifier state { type } } } }`;
const ISSUE_DETAILS = `query ($filter: IssueFilter!) {
  issues(filter: $filter, first: 250, includeArchived: true) { nodes { id identifier title url } } }`;
const STATES_PAGE = 250;
// ponytail: one page of 250, deactivated users included; page through `users` if a workspace outgrows it.
const USERS = 'query { users(first: 250, includeDisabled: true) { nodes { id name email active app } } }';
const CREATE_SESSION = `mutation ($issue: String!) {
  agentSessionCreateOnIssue(input: { issueId: $issue }) { success agentSession { id } } }`;

export type Sql = {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
};

/** The verified fields of an AgentSessionEvent webhook that the queue acts on. */
export type AgentEvent = {
  action: 'created' | 'prompted';
  appUserId: string;
  sessionId: string;
  issueId?: string;
  /** Linear's stable id for a prompt. The route requires it unless `stop` is set. */
  activityId?: string;
  stop: boolean;
  /** The session's human creator; absent when the app or an automation started it. */
  creatorId?: string;
  /** When Linear made the session, on a `created`. */
  createdAt?: number;
};

/**
 * A verified Inbox notification that the issue was delegated to the app. Linear sends one for
 * every delegation, but a session event only for an issue's first. `actorId` is who delegated.
 */
export type DelegatedEvent = {
  action: 'delegated'; appUserId: string; notificationId: string; issueId: string; actorId?: string;
  /** When Linear made the notification. */
  createdAt?: number;
};
/** A waiting delegation's outbox body: the issue, and who delegated it. */
type Delegation = { issue: string; creator: string | null };
/** A merged-PR `Attachment` update: the issue, and the PR's URL, repo (`owner/name`) and head branch. */
export type MergeEvent = { action: 'merged'; issueId: string; url: string; repo: string; branch: string };
/** The kinds of job that follow a launch, on its machine. */
type FollowUpKind = NonNullable<Task['kind']>;
/** A follow-up's outbox body: the launch job it follows, its issue, machine and PR URL. */
type FollowUp = { launch: string; issue: string; machine: string; pr: string; reviewKey?: string; fixHead?: string; fixReason?: string };

/** Recovers the `reviews.head` key for a queued review or fix follow-up, including pre-v10 outbox rows. */
function followUpReviewKey(kind: FollowUpKind, followUp: FollowUp, outboxSessionId?: string): string | null {
  if (kind !== 'review' && kind !== 'fix') return null;
  if (followUp.reviewKey) return followUp.reviewKey;
  if (kind === 'fix' && followUp.fixHead) return `fix:${followUp.fixHead}`;
  if (kind === 'review' && outboxSessionId?.startsWith('review:') && outboxSessionId.length > 'review:'.length) {
    return outboxSessionId.slice('review:'.length);
  }
  if (kind === 'fix' && outboxSessionId?.startsWith('fix:') && outboxSessionId.length > 'fix:'.length) {
    return outboxSessionId;
  }
  return null;
}

/** The `reviews.head` key stored on a review or fix job, or null for pre-v10 reviews without one. */
function jobReviewKey(kind: unknown, reviewKey: unknown, fixHead: unknown): string | null {
  if (kind !== 'review' && kind !== 'fix') return null;
  if (reviewKey) return String(reviewKey);
  if (kind === 'fix' && fixHead) return `fix:${fixHead}`;
  return null;
}

/**
 * `waiting`: a delegation notification is waiting for Linear's `created`. `covered`: the
 * delegation already has a session, so this notification or late `created` starts nothing.
 */
export type WebhookResult = 'queued' | 'duplicate' | 'no-match' | 'own-session' | 'answered' | 'ended' | 'no-issue' | 'app-user'
  | 'waiting' | 'covered';
/**
 * An outbox row: an activity, or a write-back. `launch` applies a launch's field changes
 * and `release` clears the delegate; their body holds the issue id, not text. `closeout` and
 * `review` create that kind of job's session and then the job; their body is a `FollowUp`.
 * `delegation` does the same for an issue delegated without a session; its body is a `Delegation`.
 */
type RowType = UpdateType | 'launch' | 'release' | FollowUpKind | 'delegation';

/** Why a job operation was refused: no current claim, an ended session, no PR, or Linear failed. */
type JobRefusal = Exclude<Refusal, 'no-settings'>;
/** What a Runner last reported, as it writes its local `status.json`. Cloud Inbox doesn't read it. */
export type Snapshot = Record<string, unknown>;
/** A Linear workspace member, as the owner page names them. */
export type LinearUser = { id: string; name: string; email: string; active: boolean; app: boolean };
/** Linear issue metadata shown on the owner page. */
export type IssueSummary = { id: string; identifier: string; title: string; url: string };
export type OverviewClaimedJob = { sessionId: string; issueId: string; kind: JobKind; machine: string; pullRequest?: string };
export type OverviewQueuedJob = { sessionId: string; issueId: string; kind: JobKind; machine?: string; pullRequest?: string; held?: string };
export type OverviewPullRequest = {
  sessionId: string;
  issueId: string;
  machine: string;
  url: string;
  reading?: {
    ageMs: number;
    draft: boolean;
    verifier: Head['verifier'];
    reviewed: boolean;
    reviewState?: string;
    autopilot?: Head['autopilot'];
    needsYou: boolean;
  };
};
/** One repo Autopilot runs in: when Cloud Inbox last checked it, its last error, and the PRs it has a verdict on. */
export type OverviewAutopilotRepo = { repo: string; checkedAgoMs?: number; error?: string; errorAgoMs?: number; pullRequests: AutopilotPullRequest[] };
export type Overview = {
  /** Issue details keyed by issue id; undefined when Linear couldn't be read. */
  issues?: Record<string, IssueSummary>;
  claimed: OverviewClaimedJob[];
  queued: OverviewQueuedJob[];
  openPullRequests: OverviewPullRequest[];
  /** Autopilot's repos from the pool setting; empty while it is off. Absent from older callers. */
  autopilot?: OverviewAutopilotRepo[];
};
export type Pool = {
  queueDepth: number;
  machines: { name: string; online: boolean; lastSeenAt: string | null; snapshot: Snapshot | null }[];
};

type Id = { id?: string } | null | undefined;
type TaskData = {
  issue?: { identifier?: string; title?: string; description?: string | null; project?: { description?: string | null } | null; branchName?: string; state?: { type?: string }; delegate?: Id;
    labels?: { nodes?: { name?: string }[] }; attachments?: { nodes?: { url?: string }[] } };
  agentSession?: { creator?: Id };
};
type PullRequest = { html_url?: string; merged?: boolean; state?: string; draft?: boolean; body?: string | null; base?: { repo?: { full_name?: string } }; head?: { ref?: string; sha?: string; repo?: { full_name?: string } } };
/** Matches a `**Needs you:**` line in a PR description (with optional leading emoji or bullet). */
const NEEDS_YOU = /^[ \t]*(?:(?:[-*]|\u{1F449}|\u26A0\uFE0F?)[ \t]*)?\*\*Needs you:\*\*/mu;
const hasNeedsYou = (body: string | null | undefined) => typeof body === 'string' && NEEDS_YOU.test(body);
type HeadEntry = { at: number; head?: Head; readAt?: number; needsYou?: boolean; reviewState?: string };

/** Why a queued job is held by pool settings, or undefined if a claim may take it. */
function heldReason(settings: PoolSettings | null, kind: JobKind): string | undefined {
  if (!settings) return 'no pool settings saved yet';
  if (kindAllowed(settings, kind)) return undefined;
  if (kind === 'closeout') return 'Closeouts is off';
  if (kind === 'refinement') return settings.refinement === false ? 'Refinement is off' : 'no planning repo is set';
  if (kind === 'fix') return 'Fixes is off';
  if (kind === 'review') return 'Reviews is off';
  return undefined;
}
type WatchData = { issue?: { state?: { type?: string }; attachments?: { nodes?: { url?: string }[] } }; agentSession?: { status?: string } };
/** One operation's GitHub reads; see `#github`. */
type GitHubReads = { signal: AbortSignal; unreadable: boolean; get: (path: string) => Promise<unknown> };
type LaunchData = {
  issue?: {
    delegate?: Id;
    state?: { type?: string };
    team?: { id?: string; states?: { nodes?: { id: string; name: string; position: number }[] } };
    labels?: { nodes?: { id: string; parent?: Id }[] };
  };
  agentSession?: { creator?: Id };
  issueLabels?: { nodes?: { id: string; team?: Id; parent?: Id }[] };
};

// An outbox row is the head of its session when no earlier row for that session is
// pending. Only heads are sent, so a session's activities go out in the order written.
const HEAD = 'NOT EXISTS (SELECT 1 FROM outbox p WHERE p.session_id = o.session_id AND p.id < o.id)';

// A launch job whose PR is linked and, at its last read, still open.
const OPENED = "(state = 'launched' AND kind NOT IN ('closeout', 'review', 'fix') AND pull_request IS NOT NULL)";

/**
 * A job's id is its session id. Any machine may claim a new job; the claim records
 * which one did, and only that machine can use it. A job is waiting while `queued` or
 * `claimed` with an expired lease; each issue keeps only its newest waiting job.
 *
 * An expired lease doesn't prove no agent started: the launch report may be what was
 * lost, and only the claiming machine's local state can tell. So once claimed, a job
 * goes back on the queue for that machine alone. If it never returns, the job waits
 * until the session is stopped or the issue is delegated again.
 *
 * Queue changes write the activities they need to the outbox in the same synchronous
 * step and call `schedule`; `deliver()` (the Durable Object's alarm) sends them later.
 *
 * A stopped or replaced session is recorded in `ended`, so a late `created` or reply
 * can't queue it again or post after its final response. Claiming a job cancels its
 * queued thought: once the Runner owns the session, that thought is obsolete.
 *
 * Each claim gets a fresh id, and only that claim, while its lease lasts, can record the
 * job's outcome.
 */
export class JobQueue {
  #sql: Sql;
  #auth: AppAuth;
  #fetch: typeof fetch;
  #now: () => number;
  #schedule: (at: number) => void;
  #draining?: Promise<void>;
  #githubToken?: string;
  #githubApp?: GithubApp;
  #checking?: Promise<void>;
  /** When each session's launch last had its branch's PRs listed and none was its own; lost on a restart, which only lists once more. */
  #listed = new Map<string, number>();
  /** Each opened PR's last read and what it said, by launch session; lost on a restart, which only reads once more. */
  #heads = new Map<string, HeadEntry>();

  constructor(
    sql: Sql,
    auth: AppAuth,
    schedule: (at: number) => void,
    fetchFn: typeof fetch = (input, init) => fetch(input, init),
    now: () => number = Date.now,
    githubToken?: string,
    githubApp?: GithubApp,
  ) {
    this.#sql = sql;
    this.#auth = auth;
    this.#fetch = fetchFn;
    this.#now = now;
    this.#schedule = schedule;
    this.#githubToken = githubToken;
    this.#githubApp = githubApp;
    // What Autopilot last saw in each repo, for the owner page. Never the App's key or a token.
    sql.exec(`CREATE TABLE IF NOT EXISTS autopilot (repo TEXT PRIMARY KEY, checked_at INTEGER NOT NULL,
      error TEXT, error_at INTEGER, prs TEXT NOT NULL)`);
    // `machine` is the machine whose claim holds the job. A follow-up job `closes` a
    // launch job, whose PR is `pull_request`. A launch job has its own there from when the PR is
    // linked until it merges or closes. `creator` is who delegated, for a session Cloud Inbox opened.
    const added = { kind: "TEXT NOT NULL DEFAULT 'delegation'", closes: 'TEXT', pull_request: 'TEXT', creator: 'TEXT', review_key: 'TEXT', fix_head: 'TEXT', fix_reason: 'TEXT' };
    sql.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL,
      state TEXT NOT NULL, lease_until INTEGER, updated_at INTEGER NOT NULL, claim_id TEXT, machine TEXT,
      launch_repo TEXT, launch_branch TEXT)`);
    const columns = new Set(sql.exec('PRAGMA table_info(jobs)').toArray().map((column) => column.name));
    for (const [name, type] of Object.entries(added)) {
      if (!columns.has(name)) sql.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
    }
    sql.exec('CREATE TABLE IF NOT EXISTS seen (session_id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS seen_activities (id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS ended (session_id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    // Sessions already told GitHub refused to show their PR, so the thought posts once.
    sql.exec('CREATE TABLE IF NOT EXISTS unreadable (session_id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    // Sessions whose issue was delegated again, so their write-backs never apply.
    sql.exec('CREATE TABLE IF NOT EXISTS superseded (session_id TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    // Launch jobs whose merge already queued a closeout, so it queues once.
    sql.exec('CREATE TABLE IF NOT EXISTS closeouts (launch_id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, at INTEGER NOT NULL)');
    // Head commits that already queued a review or fix, once per kind.
    sql.exec('CREATE TABLE IF NOT EXISTS reviews (head TEXT PRIMARY KEY, issue_id TEXT NOT NULL, at INTEGER NOT NULL)');
    // Delegation notifications already handled, so each starts one session at most.
    sql.exec('CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, at INTEGER NOT NULL)');
    // When each issue's newest delegation session arrived, and when Linear made it if Linear did,
    // so its notification opens no second one.
    sql.exec('CREATE TABLE IF NOT EXISTS delegated (issue_id TEXT PRIMARY KEY, at INTEGER NOT NULL, created_at INTEGER)');
    // `queued` marks the queued thought, which a claim cancels.
    sql.exec(`CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      type TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, queued INTEGER NOT NULL DEFAULT 0)`);
    // Each machine's latest snapshot only; no history.
    sql.exec('CREATE TABLE IF NOT EXISTS machines (name TEXT PRIMARY KEY, snapshot TEXT NOT NULL, seen_at INTEGER NOT NULL)');
    // The pool settings: one document, replaced whole, with no history. `version` counts saves.
    sql.exec('CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)');
    if (!sql.exec('PRAGMA table_info(settings)').toArray().some((column) => column.name === 'version')) {
      sql.exec('ALTER TABLE settings ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
    }
    // A key stored after the repos were listed restarts the Worker: start Autopilot's timer then.
    if (githubApp) this.#wake();
  }

  /** The saved pool settings, or null before the owner saves any. */
  async settings(): Promise<PoolSettings | null> {
    return (await this.versionedSettings()).settings;
  }

  /** The saved pool settings and their version, which is 0 before the owner saves any. */
  async versionedSettings(): Promise<{ settings: PoolSettings | null; version: number }> {
    return this.#savedSettings();
  }

  #savedSettings(): { settings: PoolSettings | null; version: number } {
    const [row] = this.#sql.exec('SELECT body, version FROM settings WHERE id = 1').toArray();
    return row ? { settings: JSON.parse(String(row.body)), version: Number(row.version) } : { settings: null, version: 0 };
  }

  /**
   * Replaces the pool settings, which the caller has already checked, and bumps their version.
   * With `expected`, saves only while the version is still that one, returning false otherwise.
   */
  async saveSettings(settings: PoolSettings, expected?: number): Promise<boolean> {
    // No await between the read and the write, so no other save can land in between.
    const [row] = this.#sql.exec('SELECT version FROM settings WHERE id = 1').toArray();
    const version = row ? Number(row.version) : 0;
    if (expected !== undefined && expected !== version) return false;
    this.#sql.exec(`INSERT INTO settings (id, body, version) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET body = excluded.body, version = excluded.version`, JSON.stringify(settings), version + 1);
    this.#wake(); // Starts Autopilot's timer when the save turns it on.
    return true;
  }

  /** The repos Autopilot runs in: the pool setting's, and none without the GitHub App's key. */
  #autopilotRepos(): readonly string[] {
    return this.#githubApp ? this.#savedSettings().settings?.autopilotRepos ?? [] : [];
  }

  /**
   * Runs Autopilot on every open PR in the setting's repos when a check is due, from the
   * Durable Object's alarm, so it needs no Runner. The repos come from the saved setting alone.
   */
  autopilot(): Promise<void> {
    return (this.#checking ??= this.#check().finally(() => {
      this.#checking = undefined;
      this.#wake();
    }));
  }

  async #check(): Promise<void> {
    const repos = this.#autopilotRepos();
    this.#sql.exec(`DELETE FROM autopilot WHERE repo NOT IN (SELECT value FROM json_each(?))`, JSON.stringify(repos));
    if (!repos.length || this.#now() < this.#autopilotDue(repos)) return;
    for (const repo of repos) {
      // Cleared mid-check: stop before the next repo, not after the last.
      if (!this.#autopilotRepos().includes(repo)) continue;
      // The row is written first, so a check that dies midway still waits out the interval.
      this.#sql.exec(`INSERT INTO autopilot (repo, checked_at, prs) VALUES (?, ?, '[]')
        ON CONFLICT (repo) DO UPDATE SET checked_at = excluded.checked_at`, repo, this.#now());
      const { pullRequests, error } = await checkRepo(repo, this.#githubApp!, this.#fetch, this.#now(),
        // Only one alarm runs at a time, so the outbox is sent between PRs, not after the check.
        () => this.deliver().catch(() => {}));
      this.#sql.exec('UPDATE autopilot SET prs = ?, error = COALESCE(?, error), error_at = CASE WHEN ? IS NULL THEN error_at ELSE ? END WHERE repo = ?',
        JSON.stringify(pullRequests), error ?? null, error ?? null, this.#now(), repo);
    }
    // The interval runs from the end, so a slow check can't run back to back with the next.
    this.#sql.exec('UPDATE autopilot SET checked_at = ?', this.#now());
  }

  /** When the next check is due: at once for a repo never checked, else an interval after the oldest check. */
  #autopilotDue(repos: readonly string[]): number {
    const [row] = this.#sql.exec('SELECT COUNT(*) AS n, MIN(checked_at) AS at FROM autopilot').toArray();
    return Number(row!.n) < repos.length ? this.#now() : Number(row!.at) + AUTOPILOT_EVERY_MS;
  }

  /** Every named machine's latest snapshot, and how many issues wait for a claim. */
  async pool(names: string[]): Promise<Pool> {
    const now = this.#now();
    const seen = new Map(this.#sql.exec('SELECT name, snapshot, seen_at FROM machines').toArray()
      .map((row) => [String(row.name), row]));
    // A follow-up waits for its own machine, not the pool, so it isn't counted.
    const [waiting] = this.#sql.exec(`SELECT COUNT(DISTINCT issue_id) AS n FROM jobs
      WHERE kind NOT IN ('closeout', 'review', 'fix') AND (state = 'queued' OR (state = 'claimed' AND lease_until <= ?))`, now).toArray();
    return {
      queueDepth: Number(waiting?.n ?? 0),
      machines: names.map((name) => {
        const row = seen.get(name);
        if (!row) return { name, online: false, lastSeenAt: null, snapshot: null };
        const at = Number(row.seen_at);
        return { name, online: now - at < OFFLINE_MS, lastSeenAt: new Date(at).toISOString(), snapshot: JSON.parse(String(row.snapshot)) };
      }),
    };
  }

  /** Acts on a webhook whose signature, timestamp and org the Worker already checked. */
  async webhook(event: AgentEvent | MergeEvent | DelegatedEvent): Promise<WebhookResult> {
    if (event.action === 'merged') return this.#merged(event);
    const [app, kind] = await Promise.all([this.#auth.installation(),
      event.action === 'created' && event.issueId ? this.#kindOf(event.issueId) : 'delegation' as const]);
    if (!app || app.appUserId !== event.appUserId) return 'app-user';
    // No await from here on, so each change and the activities it needs are atomic.
    const now = this.#now();
    if (event.action === 'delegated') return this.#delegated(event, now);
    const ended = this.#sql.exec('SELECT 1 FROM ended WHERE session_id = ?', event.sessionId).toArray().length > 0;

    if (event.action === 'prompted') {
      // Its final response is already written, so a repeated stop adds nothing.
      if (ended) return 'ended';
      if (event.stop) {
        // A stopped session that hasn't been picked up yet shouldn't start later.
        this.#sql.exec("DELETE FROM jobs WHERE id = ? AND state = 'queued'", event.sessionId);
        this.#end(event.sessionId, MESSAGES.stopped, now);
      } else {
        const fresh = this.#sql.exec(
          'INSERT INTO seen_activities (id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING id',
          event.activityId!, now).toArray();
        if (!fresh.length) return 'duplicate';
        this.#enqueue(event.sessionId, 'thought', MESSAGES.replies, now);
      }
      this.#wake();
      return 'answered';
    }

    if (!event.issueId) return 'no-issue';
    if (this.#ownSession(event, app, kind)) return 'own-session';
    const fresh = this.#sql.exec(
      'INSERT INTO seen (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING session_id',
      event.sessionId, now).toArray();
    // A replayed delegation is older than what came after it, so it supersedes nothing.
    if (!fresh.length) return ended ? 'ended' : 'duplicate';
    // Linear made this session before the issue's newest one, so its `created` came late: a
    // newer session already runs the delegation, and this one ends without a job.
    if (event.createdAt !== undefined && this.#sessionSince(event.issueId, event.createdAt)) {
      if (!ended) this.#end(event.sessionId, MESSAGES.replaced, now);
      this.#wake();
      return 'covered';
    }
    // A new delegation supersedes the issue's older jobs, even if it was stopped before
    // this webhook arrived.
    this.#supersede(event.sessionId, event.issueId, now, event.createdAt);
    if (ended) return 'ended';
    this.#queueDelegation(event.sessionId, event.issueId, null, app.appName, now, kind);
    this.#wake();
    return 'queued';
  }

  /** True when the issue's newest delegation session was made after `time`. */
  #sessionSince(issueId: string, time: number): boolean {
    return this.#sql.exec('SELECT 1 FROM delegated WHERE issue_id = ? AND coalesce(created_at, at) > ?',
      issueId, time).toArray().length > 0;
  }

  /**
   * A new delegation session of the issue: supersedes its older jobs, and covers a delegation
   * notification still waiting, or arriving within the wait, so that one opens no second session.
   */
  #supersede(sessionId: string, issueId: string, now: number, createdAt?: number) {
    this.#sql.exec(`INSERT INTO superseded (session_id, at) SELECT id, ? FROM jobs WHERE issue_id = ? AND id != ?
      ON CONFLICT DO NOTHING`, now, issueId, sessionId);
    this.#sql.exec(`INSERT INTO delegated (issue_id, at, created_at) VALUES (?, ?, ?)
      ON CONFLICT (issue_id) DO UPDATE SET at = excluded.at, created_at = excluded.created_at`, issueId, now, createdAt ?? null);
    this.#sql.exec("DELETE FROM outbox WHERE type = 'delegation' AND json_extract(body, '$.issue') = ?", issueId);
  }

  /**
   * The kind of job a delegation of the issue queues: `refinement` when it has a `wayfinder:` label.
   * A failed or late read queues a plain delegation, so the webhook still answers within Linear's deadline.
   */
  async #kindOf(issueId: string): Promise<'delegation' | 'refinement'> {
    let stop = () => {};
    const late = new Promise<undefined>((resolve) => {
      const timer = setTimeout(resolve, LABELS_DEADLINE_MS);
      stop = () => clearTimeout(timer);
    });
    const read = this.#read<{ issue?: { labels?: { nodes?: { name?: string }[] } } }>(LABELS, { issue: issueId });
    try {
      const labels = (await Promise.race([read, late]))?.issue?.labels?.nodes ?? [];
      return labels.some((label) => label.name?.startsWith('wayfinder:')) ? 'refinement' : 'delegation';
    } finally {
      stop();
    }
  }

  /** Queues the delegation job with its queued thought, replacing the issue's older waiting jobs. */
  #queueDelegation(sessionId: string, issueId: string, creator: string | null, appName: string | undefined, now: number,
    kind: 'delegation' | 'refinement') {
    this.#sql.exec("INSERT INTO jobs (id, issue_id, state, updated_at, creator, kind) VALUES (?, ?, 'queued', ?, ?, ?)",
      sessionId, issueId, now, creator, kind);
    this.#settle(now);
    this.#enqueue(sessionId, 'thought', MESSAGES.queued(appName ?? 'Hopper'), now, true);
  }

  /**
   * Each notification counts once. Unless a `created` for the issue came within the wait, or
   * Linear made that session within the wait of the notification, it waits that long for one; `#delegation` then opens the session. A newer notification of the
   * issue replaces one still waiting.
   */
  #delegated(event: DelegatedEvent, now: number): WebhookResult {
    if (!this.#sql.exec('INSERT INTO notifications (id, issue_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id',
      event.notificationId, event.issueId, now).toArray().length) return 'duplicate';
    if (this.#sql.exec('SELECT 1 FROM delegated WHERE issue_id = ? AND (at > ? OR abs(created_at - ?) < ?)',
      event.issueId, now - DELEGATION_WAIT_MS, event.createdAt ?? null, DELEGATION_WAIT_MS).toArray().length) return 'covered';
    this.#sql.exec("DELETE FROM outbox WHERE type = 'delegation' AND json_extract(body, '$.issue') = ?", event.issueId);
    const delegation: Delegation = { issue: event.issueId, creator: event.actorId ?? null };
    this.#enqueue(`delegation:${event.notificationId}`, 'delegation', JSON.stringify(delegation), now, false, DELEGATION_WAIT_MS);
    this.#wake();
    return 'waiting';
  }

  /**
   * Queues a closeout once per launch, when the issue's newest unsuperseded launch made this
   * PR. The session is created later, from the outbox; `#followUp` then queues the job.
   */
  #merged(event: MergeEvent): WebhookResult {
    const now = this.#now();
    const [launch] = this.#sql.exec(`SELECT id, machine, launch_repo, launch_branch FROM jobs
      WHERE issue_id = ? AND state = 'launched' AND kind NOT IN ('closeout', 'review', 'fix') AND id NOT IN (SELECT session_id FROM superseded)
      ORDER BY rowid DESC LIMIT 1`, event.issueId).toArray();
    // A refine launch has no evidence, so it never matches.
    if (!launch?.launch_repo || String(launch.launch_repo).toLowerCase() !== event.repo.toLowerCase()
      || launch.launch_branch !== event.branch) return 'no-match';
    const id = String(launch.id);
    if (!this.#sql.exec('INSERT INTO closeouts (launch_id, issue_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING launch_id',
      id, event.issueId, now).toArray().length) return 'duplicate';
    const closeout: FollowUp = { launch: id, issue: event.issueId, machine: String(launch.machine), pr: event.url };
    this.#enqueue(`closeout:${id}`, 'closeout', JSON.stringify(closeout), now);
    this.#wake();
    return 'queued';
  }

  /**
   * True for Linear's `created` webhook of a session Cloud Inbox made, for a follow-up or a
   * delegation that came without one: a session with no human creator, on an issue that has a
   * closeout, a recent review, fix or delegation notification, or one still waiting. Linear may send it before, or without, the create's
   * response, so a follow-up or delegation still waiting on that create adopts the session.
   */
  #ownSession(event: AgentEvent, app: { appUserId: string; appName?: string }, kind: 'delegation' | 'refinement'): boolean {
    if (event.creatorId && event.creatorId !== app.appUserId) return false;
    const issueId = event.issueId!;
    const now = this.#now();
    if (!this.#sql.exec(`SELECT 1 FROM closeouts WHERE issue_id = ?
      UNION ALL SELECT 1 FROM notifications WHERE issue_id = ? AND at > ?
      UNION ALL SELECT 1 FROM reviews WHERE issue_id = ? AND at > ?
      UNION ALL SELECT 1 FROM jobs WHERE issue_id = ? AND kind IN ('review', 'fix') AND updated_at > ?
      UNION ALL SELECT 1 FROM outbox WHERE type IN ('delegation', 'review', 'fix') AND json_extract(body, '$.issue') = ?`,
      issueId, issueId, now - OWN_SESSION_MS, issueId, now - OWN_SESSION_MS, issueId, now - OWN_SESSION_MS, issueId).toArray().length) return false;
    // A replay of a session already handled must not take another pending create.
    if (this.#sql.exec('SELECT 1 FROM seen WHERE session_id = ?', event.sessionId).toArray().length) return true;
    const [pending] = this.#sql.exec(`SELECT id, session_id, type, body FROM outbox WHERE type IN ('closeout', 'review', 'fix', 'delegation')
      AND json_extract(body, '$.issue') = ? ORDER BY id LIMIT 1`, issueId).toArray();
    // ponytail: a retry that created a second session before this webhook arrived leaves this one
    // empty, as does a human's `created` that took the waiting delegation while its create was in
    // flight (logged `adopted`). With more than one of them pending, the oldest takes it.
    const seen = () => this.#sql.exec('INSERT INTO seen (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING', event.sessionId, now);
    if (!pending) {
      seen();
      return true;
    }
    this.#sql.exec('DELETE FROM outbox WHERE id = ?', Number(pending.id));
    if (pending.type !== 'delegation') {
      this.#queueFollowUp(event.sessionId, pending.type as FollowUpKind, JSON.parse(String(pending.body)), now, String(pending.session_id));
    } else {
      seen();
      const { creator } = JSON.parse(String(pending.body)) as Delegation;
      this.#supersede(event.sessionId, issueId, now, event.createdAt);
      this.#queueDelegation(event.sessionId, issueId, creator, app.appName, now, kind);
    }
    this.#wake();
    return true;
  }

  /**
   * Claims the oldest waiting job of `kinds` new or last held by `machine`, with a fresh
   * lease, or returns undefined. Only a Runner that asks for closeout, review, fix or Refinement jobs gets
   * them, and only while the pool settings' switches allow them; withheld jobs keep waiting.
   * The job carries the settings it was filtered with. With none saved, nothing is handed out.
   * Every claim first keeps `machine`'s latest snapshot and when it arrived, which is how the
   * pool knows the machine is online; a claim asking for no kinds does only that.
   */
  async claim(machine: string, snapshot: Snapshot, asked: readonly JobKind[]): Promise<ClaimedJob | 'no-settings' | undefined> {
    const now = this.#now();
    this.#sql.exec(`INSERT INTO machines (name, snapshot, seen_at) VALUES (?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET snapshot = excluded.snapshot, seen_at = excluded.seen_at`,
      machine, JSON.stringify(snapshot), now);
    if (!asked.length) return undefined;
    if (this.#settle(now)) this.#wake();
    const { settings } = this.#savedSettings();
    if (!settings) return 'no-settings';
    const kinds = asked.filter((kind) => kindAllowed(settings, kind));
    if (!kinds.length) return undefined;
    const claimId = crypto.randomUUID();
    const [row] = this.#sql.exec(
      `UPDATE jobs SET state = 'claimed', lease_until = ?, updated_at = ?, claim_id = ?, machine = ?
       WHERE id = (SELECT id FROM jobs WHERE state = 'queued' AND (machine IS NULL OR machine = ?)
         AND kind IN (${kinds.map(() => '?').join(', ')}) ORDER BY rowid LIMIT 1)
       RETURNING id, issue_id`,
      now + LEASE_MS, now, claimId, machine, machine, ...kinds).toArray();
    if (!row) return undefined;
    // The Runner owns the session now, so its queued thought is obsolete. One already in
    // flight is never retried: a failure updates a row that is gone.
    this.#sql.exec('DELETE FROM outbox WHERE session_id = ? AND queued = 1', String(row.id));
    return { issueId: String(row.issue_id), sessionId: String(row.id), claimId, settings };
  }

  /**
   * Records a claim's outcome and queues a delegation's write-back: a launch's field changes,
   * or clearing a failed job's delegate. A follow-up has none, except that `agent-working` releases
   * a review or fix commit key so the same commit can be queued again once the worktree is idle.
   * False unless it's the job's current claim, held by `machine`, and its lease hasn't expired.
   */
  async finish(machine: string, id: string, claimId: string, outcome: Outcome, launch?: LaunchEvidence, reason?: FailureReason): Promise<boolean> {
    const now = this.#now();
    const [row] = this.#sql.exec(
      `UPDATE jobs SET state = ?, lease_until = NULL, updated_at = ?, launch_repo = ?, launch_branch = ?
       WHERE id = ? AND state = 'claimed' AND claim_id = ? AND machine = ? AND lease_until > ? RETURNING issue_id, kind, review_key, fix_head`,
      outcome, now, launch?.repo ?? null, launch?.branch ?? null, id, claimId, machine, now).toArray();
    if (!row) return false;
    if (row.kind === 'closeout' || row.kind === 'review' || row.kind === 'fix') {
      if (outcome === 'failed' && reason === 'agent-working') {
        const key = jobReviewKey(row.kind, row.review_key, row.fix_head);
        if (key) this.#sql.exec('DELETE FROM reviews WHERE head = ? AND issue_id = ?', key, String(row.issue_id));
      }
      return true;
    }
    this.#enqueue(id, outcome === 'launched' ? 'launch' : 'release', String(row.issue_id), now);
    this.#wake();
    return true;
  }

  /** `machine`'s launched jobs not over yet, or whose PR is still open, to recover watches after an upgrade or loss of its local state. */
  async watching(machine: string): Promise<Watching[]> {
    return this.#sql.exec(`SELECT id, issue_id, claim_id, updated_at, launch_repo, launch_branch, ${OPENED} AS opened FROM jobs
      WHERE state = 'launched' AND machine = ? AND (${OPENED} OR id NOT IN (SELECT session_id FROM ended))
      AND id NOT IN (SELECT session_id FROM superseded)`, machine).toArray().map((row) => ({
      sessionId: String(row.id), issueId: String(row.issue_id), claimId: String(row.claim_id), at: Number(row.updated_at),
      ...(row.launch_repo && row.launch_branch ? { launch: { repo: String(row.launch_repo), branch: String(row.launch_branch) } } : {}),
      ...(row.opened ? { opened: true as const } : {}),
    }));
  }

  /**
   * The job's issue id while `machine`'s claim `claimId` holds it: claimed with a live
   * lease, or launched by that claim.
   */
  #held(machine: string, id: string, claimId: string): string | undefined {
    const [row] = this.#sql.exec(
      `SELECT issue_id FROM jobs WHERE id = ? AND claim_id = ? AND machine = ?
       AND ((state = 'claimed' AND lease_until > ?) OR state = 'launched')`, id, claimId, machine, this.#now()).toArray();
    return row ? String(row.issue_id) : undefined;
  }

  /** Reads what the Runner checks before launch, from the job's own issue and session. */
  async task(machine: string, id: string, claimId: string): Promise<Task | JobRefusal> {
    const issueId = this.#held(machine, id, claimId);
    if (!issueId) return 'not-claimed';
    // A follow-up's launch is the job it `closes`, kept as long as it is.
    const [job] = this.#sql.exec(`SELECT c.kind, c.creator, c.review_key, c.fix_head, c.fix_reason, c.pull_request, l.launch_repo, l.launch_branch FROM jobs c
      LEFT JOIN jobs l ON l.id = c.closes WHERE c.id = ?`, id).toArray();
    const closeout = job?.kind === 'closeout';
    const data = await this.#read<TaskData>(closeout ? CLOSEOUT_TASK : TASK, { issue: issueId, session: id });
    const issue = data?.issue;
    if (!issue?.identifier || !issue.branchName || !issue.state?.type) return 'linear';
    const app = await this.#auth.installation();
    const task: Task = {
      delegated: Boolean(app && issue.delegate?.id === app.appUserId),
      // A session Cloud Inbox opened has no creator; whoever delegated stands in for them.
      creatorId: (job?.creator as string | null) ?? data?.agentSession?.creator?.id ?? null,
      identifier: issue.identifier,
      title: issue.title ?? '',
      description: issue.description ?? '',
      ...(issue.project ? { projectDescription: issue.project.description ?? '' } : {}),
      branchName: issue.branchName,
      statusType: issue.state.type,
      labels: (issue.labels?.nodes ?? []).flatMap((label) => typeof label.name === 'string' ? [label.name] : []),
    };
    const kind = job?.kind;
    if (kind !== 'closeout' && kind !== 'review' && kind !== 'fix') return task;
    const launch = job!.launch_repo && job!.launch_branch
      ? { repo: String(job!.launch_repo), branch: String(job!.launch_branch) } : undefined;
    if (issue.state.type === 'canceled') return { ...task, kind, launch, skip: 'canceled' };
    const urls = closeout ? (issue.attachments?.nodes ?? []).map((a) => a.url ?? '') : [String(job!.pull_request)];
    const github = this.#github('task', id);
    const found = launch ? await this.#launchPullRequests(github, id, urls, launch, false) : [];
    const ready = ({ pr }: { pr: PullRequest }) => closeout ? pr.merged === true : pr.state === 'open' && pr.draft === true;
    const current = found.find(ready);
    if (current && kind === 'fix' && current.pr.head?.sha !== job?.fix_head) {
      return { ...task, kind, launch, skip: 'new-head' };
    }
    const retryable = jobReviewKey(kind, job?.review_key, job?.fix_head) !== null;
    if (current) {
      return { ...task, kind, launch, ...(retryable ? { retryable: true as const } : {}), ...(job?.fix_reason ? { fixReason: String(job.fix_reason) } : {}) };
    }
    // A draft PR may have moved on while the job waited.
    if (!closeout && found.length) return { ...task, kind, launch, skip: 'not-draft' };
    return { ...task, kind, launch, skip: github.unreadable ? 'unreadable' : 'unverified' };
  }

  /**
   * Queues a status update on the job's session, behind its earlier activities. A
   * `response` or `error` ends the session, so later updates are refused.
   */
  async update(machine: string, id: string, claimId: string, type: UpdateType, body: string): Promise<'queued' | JobRefusal> {
    // Only `linkPullRequest` posts it, once it has verified the PR.
    if (type === 'response' && body.startsWith('Opened ')) return 'no-pr';
    if (!this.#held(machine, id, claimId)) return 'not-claimed';
    // No await from here on, so a stop can't land between the check and the write.
    if (this.#sql.exec('SELECT 1 FROM ended WHERE session_id = ?', id).toArray().length) return 'ended';
    const now = this.#now();
    if (type === 'thought') this.#enqueue(id, type, body, now);
    else this.#end(id, body, now, type);
    this.#wake();
    return 'queued';
  }

  /** Only PRs whose authoritative repository and head match the recorded launch, attached to the issue or not. */
  async watch(machine: string, id: string, claimId: string, idle = false): Promise<Watch | JobRefusal> {
    const issueId = this.#held(machine, id, claimId);
    if (!issueId) return 'not-claimed';
    const [opened] = this.#sql.exec(`SELECT pull_request, launch_repo, launch_branch FROM jobs WHERE id = ? AND ${OPENED}`, id).toArray();
    if (opened) {
      return this.#watchOpened(machine, id, claimId, issueId, String(opened.pull_request),
        { repo: String(opened.launch_repo), branch: String(opened.launch_branch) }, idle);
    }
    const data = await this.#read<WatchData>(WATCH, { issue: issueId, session: id });
    const status = data?.agentSession?.status;
    if (!status) return 'linear';
    if (ENDED_STATUSES.includes(status)) {
      if (this.#held(machine, id, claimId) !== issueId) return 'not-claimed';
      return { sessionStatus: status, pullRequests: [] };
    }
    if (!data?.issue) return 'linear';
    const urls = (data.issue.attachments?.nodes ?? []).map((a) => a.url ?? '');
    const [row] = this.#sql.exec('SELECT launch_repo, launch_branch FROM jobs WHERE id = ? AND claim_id = ?', id, claimId).toArray();
    const github = this.#github('watch', id);
    const found = row?.launch_repo && row.launch_branch
      ? await this.#launchPullRequests(github, id, urls, { repo: String(row.launch_repo), branch: String(row.launch_branch) }) : [];
    const pullRequests = found.map(({ url }) => url);
    // A stop, replacement or reclaim may have landed during metadata reads.
    if (this.#held(machine, id, claimId) !== issueId) return 'not-claimed';
    if (this.#sql.exec('SELECT 1 FROM superseded WHERE session_id = ?', id).toArray().length) return 'not-claimed';
    if (this.#sql.exec('SELECT 1 FROM ended WHERE session_id = ?', id).toArray().length) {
      return { sessionStatus: 'complete', pullRequests: [] };
    }
    if (github.unreadable && !pullRequests.length && this.#sql.exec(
      'INSERT INTO unreadable (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING session_id',
      id, this.#now()).toArray().length) {
      this.#enqueue(id, 'thought', MESSAGES.unreadable, this.#now());
      this.#wake();
    }
    return { sessionStatus: status, issueState: data.issue.state?.type, pullRequests };
  }

  /**
   * A launch whose PR is linked: its session is over, so only GitHub is asked, at most once per
   * `OPENED_EVERY_MS`. A PR seen merged or closed ends the watch. An idle draft can queue one
   * fix and one review per head commit.
   */
  async #watchOpened(machine: string, id: string, claimId: string, issue: string, pr: string, launch: LaunchEvidence,
    idle: boolean): Promise<Watch | JobRefusal> {
    if (this.#superseded(id)) return 'not-claimed';
    const { settings } = this.#savedSettings();
    const last = this.#heads.get(id);
    const wanted = (head?: Head): { kind: 'fix' | 'review'; key: string; fixReason?: string } | undefined => {
      if (!head?.draft) return undefined;
      const reason = head.autopilot?.description;
      // Only pass Autopilot’s known failure reasons into an agent prompt.
      const fix = settings?.fixes && head.autopilot?.state === 'failure' && reason
        && /^needs fix: (verifier|review|conflicts with main)(, (verifier|review|conflicts with main))*$/.test(reason)
        && /verifier|conflicts with main/.test(reason);
      // Keep existing review keys and give fixes their own namespace on the same head.
      if (fix) return { kind: 'fix', key: `fix:${head.sha}`, fixReason: reason };
      if (settings?.reviews && head.verifier === 'success' && !head.reviewed) return { kind: 'review', key: head.sha };
      return undefined;
    };
    const waitingFor = (head?: Head): 'fix' | 'review' | undefined => {
      if (idle) return undefined;
      const next = wanted(head);
      if (!next) return undefined;
      return this.#sql.exec('SELECT 1 FROM reviews WHERE head = ?', next.key).toArray().length ? undefined : next.kind;
    };
    const answer = (head?: Head): Watch => {
      const waiting = waitingFor(head);
      return { sessionStatus: 'complete', pullRequests: [pr], opened: true, ...(head && { head }), ...(waiting && { waiting }) };
    };
    const every = (settings?.reviews || settings?.fixes) && this.#githubToken ? OPENED_EVERY_MS : OPENED_SLOW_MS;
    if (last && this.#now() - last.at < every) return answer(last.head);
    this.#heads.set(id, { ...last, at: this.#now() });

    const github = this.#github('watch', id);
    const [found] = await this.#launchPullRequests(github, id, [pr], launch, false);
    const sha = found?.pr.head?.sha;
    const open = found?.pr.state === 'open';
    const [runs, commit] = open && sha ? await Promise.all([
      // The run, not the check: a fine-grained token can't read checks in a private repo.
      github.get(`${launch.repo}/actions/workflows/${VERIFIER_WORKFLOW}/runs?head_sha=${sha}&event=pull_request&per_page=1`),
      github.get(`${launch.repo}/commits/${sha}/status?per_page=100`),
    ]) as [{ workflow_runs?: { status?: string; conclusion?: string | null }[] } | undefined, { statuses?: { context?: string; state?: string; description?: string | null }[] } | undefined] : [];

    // No await from here on. A newer delegation may have landed during the reads.
    if (this.#held(machine, id, claimId) !== issue || this.#superseded(id)) return 'not-claimed';
    if (found && !open) {
      this.#heads.delete(id);
      this.#sql.exec('UPDATE jobs SET pull_request = NULL WHERE id = ?', id);
      // The session ended when the PR opened, which may be longer ago than history is kept.
      this.#sql.exec('INSERT INTO ended (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING', id, this.#now());
      return { sessionStatus: 'complete', pullRequests: [] };
    }
    const now = this.#now();
    // Keeps the launch from expiring while its PR is open, however long that is.
    if (found) this.#sql.exec('UPDATE jobs SET updated_at = ? WHERE id = ?', now, id);
    if (!sha || !runs?.workflow_runs || !commit?.statuses) return answer(last?.head);
    const run = runs.workflow_runs[0];
    const status = commit.statuses.find(({ context }) => context === 'autopilot');
    const head: Head = {
      ...(status?.state && { autopilot: { state: status.state, description: status.description ?? null } }),
      sha,
      draft: found!.pr.draft === true,
      verifier: !run ? 'none' : run.status !== 'completed' ? 'pending' : run.conclusion === 'success' ? 'success' : 'failure',
      reviewed: commit.statuses.some(({ context }) => context === 'review'),
    };
    const reviewState = commit.statuses.find(({ context }) => context === 'review')?.state;
    this.#heads.set(id, { at: now, readAt: now, head, needsYou: hasNeedsYou(found!.pr.body), reviewState });
    if (!idle) return answer(head);
    const next = wanted(head);
    if (next && this.#sql.exec('INSERT INTO reviews (head, issue_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING head',
      next.key, issue, now).toArray().length) {
      const followUp: FollowUp = { launch: id, issue, machine, pr, reviewKey: next.key,
        ...(next.kind === 'fix' && { fixHead: sha, fixReason: next.fixReason }) };
      this.#enqueue(`${next.kind}:${sha}`, next.kind, JSON.stringify(followUp), now);
      this.#wake();
      log({ event: next.kind, session: id, outcome: 'queued' });
    }
    return answer(head);
  }

  /**
   * The GitHub PRs whose base and head repo are the launch's repo and whose head is its branch,
   * read from GitHub under one deadline: those among `urls`, or, when none of them is, those GitHub
   * lists for the branch, since Linear attaches a PR only from a repo its GitHub integration covers.
   * Not with `list` off, as for a closeout, which starts from an attached PR's merge.
   */
  async #launchPullRequests(github: GitHubReads, session: string, urls: string[], launch: LaunchEvidence, list = true) {
    const found: { url: string; pr: PullRequest }[] = [];
    const repo = launch.repo.toLowerCase();
    const fromLaunch = (pr: PullRequest | null | undefined) => pr?.base?.repo?.full_name?.toLowerCase() === repo
      && pr.head?.repo?.full_name?.toLowerCase() === repo && pr.head?.ref === launch.branch;
    for (const url of urls.filter((url) => PULL_REQUEST.test(url))) {
      if (github.signal.aborted) break;
      const path = new URL(url).pathname.split('/');
      if (`${path[1]}/${path[2]}`.toLowerCase() !== repo) continue;
      const pr = await github.get(`${path[1]}/${path[2]}/pulls/${path[4]}`) as PullRequest | undefined;
      if (fromLaunch(pr)) found.push({ url, pr: pr! });
    }
    // ponytail: with a token, one GitHub read per watch check while no PR is attached, about 80 an
    // hour per watch; ask only once the Runner reports the agent stopped if that ever nears the
    // token's 5,000 an hour. Without one, 12 an hour per watch, so six watches at once outrun the 60.
    const due = this.#githubToken || this.#now() - (this.#listed.get(session) ?? -Infinity) >= TOKENLESS_LIST_EVERY_MS;
    if (list && due && !found.length && !github.signal.aborted) {
      const head = encodeURIComponent(`${launch.repo.split('/')[0]}:${launch.branch}`);
      const listed = await github.get(`${launch.repo}/pulls?state=all&head=${head}`);
      for (const pr of Array.isArray(listed) ? listed as (PullRequest | null)[] : []) {
        const url = pr?.html_url;
        if (fromLaunch(pr) && typeof url === 'string' && PULL_REQUEST.test(url)) found.push({ url, pr: pr! });
      }
      // Only an empty answer waits: the reply's own check, right after the one that found the PR, must find it again.
      if (found.length) this.#listed.delete(session);
      else this.#listed.set(session, this.#now());
    }
    return found;
  }

  /**
   * GitHub reads under one shared deadline. `get` returns a path's JSON, or undefined if it failed;
   * `unreadable` is set once GitHub refuses one for a token problem, not a rate limit. `event` and
   * `session` only label the log lines.
   */
  #github(event: string, session: string): GitHubReads {
    const signal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
    const reads: GitHubReads = { signal, unreadable: false, get: async (path) => {
      try {
        // Without a token, only public repos' PRs can be read.
        const response = await this.#fetch(`https://api.github.com/repos/${path}`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'factory-hopper',
            ...(this.#githubToken ? { Authorization: `Bearer ${this.#githubToken}` } : {}) },
          // Workers' fetch throws on `redirect: 'error'`; a redirect stays unverified as a non-2xx.
          signal, redirect: 'manual',
        });
        if (!response.ok) {
          log({ event, session, outcome: `pr-metadata-${response.status}` });
          // A missing, expired or unapproved token, or a repo it doesn't cover; a rate limit
          // (primary or secondary, as GitHub marks them) is transient, not a token problem.
          const limited = response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0'
            || response.headers.has('retry-after') || /rate limit/i.test(await response.text()));
          if ([401, 403, 404].includes(response.status) && !limited) reads.unreadable = true;
          return undefined;
        }
        const body: unknown = await response.json();
        signal.throwIfAborted();
        return body;
      } catch {
        // Unverifiable ownership stays unverified.
        log({ event, session, outcome: 'pr-metadata-failed' });
        return undefined;
      }
    } };
    return reads;
  }

  /**
   * Each identifier's state type, `unknown` if Linear doesn't know it, in one request per 250.
   * Reads only. Undefined if Linear failed.
   * ponytail: an issue moved to another team answers to its new identifier only, so its old
   * one is unknown; look each unknown up with `issue(id:)` if that ever matters.
   */
  async states(identifiers: string[]): Promise<IssueStates | undefined> {
    const states: IssueStates = Object.fromEntries(identifiers.map((id) => [id, 'unknown']));
    for (let i = 0; i < identifiers.length; i += STATES_PAGE) {
      const numbers = new Map<string, number[]>();
      for (const id of identifiers.slice(i, i + STATES_PAGE)) {
        const [key, number] = id.split('-') as [string, string];
        numbers.set(key, [...numbers.get(key) ?? [], Number(number)]);
      }
      const filter = { or: [...numbers].map(([key, list]) => ({ team: { key: { eq: key } }, number: { in: list } })) };
      const data = await this.#read<{ issues?: { nodes?: { identifier?: string; state?: { type?: string } }[] } }>(STATES, { filter });
      if (!data?.issues?.nodes) return undefined;
      for (const { identifier, state } of data.issues.nodes) {
        if (identifier && identifier in states && state?.type) states[identifier] = state.type;
      }
    }
    return states;
  }

  /** The workspace's users, deactivated ones included. Undefined if Linear failed. */
  async users(): Promise<LinearUser[] | undefined> {
    return (await this.#read<{ users?: { nodes?: LinearUser[] } }>(USERS, {}))?.users?.nodes;
  }

  /** Read-only view of claimed jobs, queued jobs and open PRs from Hopper's launches for the owner page. */
  async overview(): Promise<Overview> {
    const now = this.#now();
    const { settings } = this.#savedSettings();
    const claimed: OverviewClaimedJob[] = this.#sql.exec(
      `SELECT id, issue_id, kind, machine, pull_request FROM jobs
       WHERE state = 'claimed' AND lease_until > ?
         AND id NOT IN (SELECT session_id FROM ended)
         AND id NOT IN (SELECT session_id FROM superseded)
       ORDER BY rowid ASC`, now).toArray().map((row) => ({
      sessionId: String(row.id),
      issueId: String(row.issue_id),
      kind: String(row.kind) as JobKind,
      machine: String(row.machine),
      ...(row.pull_request ? { pullRequest: String(row.pull_request) } : {}),
    }));

    // Match #settle without mutating: keep only each issue's newest waiting job, dropping expired follow-ups.
    const waitingRows = this.#sql.exec(
      `SELECT id, issue_id, kind, machine, pull_request, updated_at FROM jobs
       WHERE (state = 'queued' OR (state = 'claimed' AND lease_until <= ?))
         AND id NOT IN (SELECT session_id FROM ended)
         AND id NOT IN (SELECT session_id FROM superseded)
       ORDER BY rowid ASC`, now).toArray();
    const newestByIssue = new Map<string, Record<string, unknown>>();
    for (const row of waitingRows) {
      const kind = String(row.kind) as JobKind;
      if ((kind === 'closeout' || kind === 'review' || kind === 'fix') && Number(row.updated_at) <= now - HISTORY_MS) continue;
      newestByIssue.set(String(row.issue_id), row);
    }
    const runnable: OverviewQueuedJob[] = [];
    const held: OverviewQueuedJob[] = [];
    for (const row of waitingRows) {
      if (newestByIssue.get(String(row.issue_id)) !== row) continue;
      const kind = String(row.kind) as JobKind;
      const reason = heldReason(settings, kind);
      const job: OverviewQueuedJob = {
        sessionId: String(row.id),
        issueId: String(row.issue_id),
        kind,
        ...(row.machine ? { machine: String(row.machine) } : {}),
        ...(row.pull_request ? { pullRequest: String(row.pull_request) } : {}),
        ...(reason ? { held: reason } : {}),
      };
      (reason ? held : runnable).push(job);
    }
    const queued = [...runnable, ...held];

    const openPullRequests: OverviewPullRequest[] = this.#sql.exec(
      `SELECT id, issue_id, machine, pull_request FROM jobs
       WHERE ${OPENED}
         AND id NOT IN (SELECT session_id FROM superseded)
         AND id NOT IN (SELECT launch_id FROM closeouts)
       ORDER BY rowid ASC`).toArray().map((row) => {
      const sessionId = String(row.id);
      const entry = this.#heads.get(sessionId);
      const head = entry?.head;
      return {
        sessionId,
        issueId: String(row.issue_id),
        machine: String(row.machine),
        url: String(row.pull_request),
        ...(head && entry?.readAt !== undefined ? {
          reading: {
            ageMs: Math.max(0, now - entry.readAt),
            draft: head.draft,
            verifier: head.verifier,
            reviewed: head.reviewed,
            ...(entry.reviewState !== undefined ? { reviewState: entry.reviewState } : {}),
            ...(head.autopilot ? { autopilot: head.autopilot } : {}),
            needsYou: entry.needsYou === true,
          },
        } : {}),
      };
    });

    const checked = new Map(this.#sql.exec('SELECT repo, checked_at, error, error_at, prs FROM autopilot').toArray().map((row) => [String(row.repo), row]));
    const autopilot: OverviewAutopilotRepo[] = this.#autopilotRepos().map((repo) => {
      const row = checked.get(repo);
      return {
        repo,
        ...(row ? { checkedAgoMs: Math.max(0, now - Number(row.checked_at)) } : {}),
        ...(row?.error ? { error: String(row.error), errorAgoMs: Math.max(0, now - Number(row.error_at)) } : {}),
        pullRequests: row ? JSON.parse(String(row.prs)) : [],
      };
    });

    const issueIds = [...new Set([...claimed, ...queued, ...openPullRequests].map((item) => item.issueId))];
    if (!issueIds.length) return { issues: {}, claimed, queued, openPullRequests, autopilot };
    const issues: Record<string, IssueSummary> = {};
    for (let i = 0; i < issueIds.length; i += STATES_PAGE) {
      const batch = issueIds.slice(i, i + STATES_PAGE);
      const data = await this.#read<{ issues?: { nodes?: { id?: string; identifier?: string; title?: string; url?: string }[] } }>(
        ISSUE_DETAILS, { filter: { id: { in: batch } } });
      if (!data?.issues?.nodes) return { claimed, queued, openPullRequests, autopilot };
      for (const node of data.issues.nodes) {
        if (node.id && node.identifier && node.url) {
          issues[node.id] = { id: node.id, identifier: node.identifier, title: node.title ?? '', url: node.url };
        }
      }
    }
    return { issues, claimed, queued, openPullRequests, autopilot };
  }

  /**
   * Links the first verified launch pull request on the session as "Pull request", then, while the
   * session is still live and the PR still verified, posts `Opened <url>.`, ending the session.
   */
  async linkPullRequest(machine: string, id: string, claimId: string): Promise<Opened | JobRefusal> {
    const live = async () => {
      const found = await this.watch(machine, id, claimId);
      if (typeof found === 'string') return found;
      if (ENDED_STATUSES.includes(found.sessionStatus)) return 'ended';
      return LIVE_STATUSES.includes(found.sessionStatus) ? found : 'linear';
    };
    const found = await live();
    if (typeof found === 'string') return found;
    const url = found.pullRequests[0];
    if (!url) return 'no-pr';
    const data = await this.#read<{ agentSessionUpdate?: { success?: boolean } }>(LINK, { session: id, url });
    if (data?.agentSessionUpdate?.success !== true) return 'linear';
    // A stop or final reply can land while the link is being added.
    const latest = await live();
    if (typeof latest === 'string') return latest;
    if (!latest.pullRequests.includes(url)) return 'no-pr';
    // No await from here on, so a stop can't land between the check and the write.
    if (!this.#held(machine, id, claimId)) return 'not-claimed';
    if (this.#sql.exec('SELECT 1 FROM ended WHERE session_id = ?', id).toArray().length) return 'ended';
    // Kept, so the watch goes on until the PR merges or closes.
    this.#sql.exec('UPDATE jobs SET pull_request = ? WHERE id = ?', url, id);
    this.#end(id, `Opened ${url}.`, this.#now());
    this.#wake();
    return { url };
  }

  /**
   * Sends pending activities, each session's in order, one request at a time. A failure
   * stays in the outbox and is retried with backoff; only a success removes it.
   */
  deliver(): Promise<void> {
    return (this.#draining ??= this.#drain());
  }

  async #drain(): Promise<void> {
    await null; // Lets deliver() store this drain before an empty outbox clears it.
    this.#expire(this.#now());
    for (;;) {
      const [row] = this.#sql.exec(
        `SELECT id, session_id, type, body, attempts FROM outbox o WHERE next_at <= ? AND ${HEAD} ORDER BY id LIMIT 1`,
        this.#now()).toArray();
      if (!row) {
        // Cleared with no await after the query, so a later deliver() starts a new drain.
        this.#draining = undefined;
        this.#wake();
        return;
      }
      const id = Number(row.id);
      const sessionId = String(row.session_id);
      const type = String(row.type) as RowType;
      if (await this.#send(id, sessionId, type, String(row.body))) {
        this.#sql.exec('DELETE FROM outbox WHERE id = ?', id);
      } else {
        const attempts = Number(row.attempts) + 1;
        log({ event: 'activity', session: sessionId, type, outcome: 'retry', attempt: String(attempts) });
        // A row cancelled while in flight is already gone, so this updates nothing.
        this.#sql.exec('UPDATE outbox SET attempts = ?, next_at = ? WHERE id = ?',
          attempts, this.#now() + Math.min(RETRY_MAX_MS, 5_000 * 2 ** attempts), id);
      }
    }
  }

  /** Asks to be woken at the earliest time a pending activity can be sent or an Autopilot check is due. */
  #wake() {
    const [row] = this.#sql.exec(`SELECT MIN(next_at) AS at FROM outbox o WHERE ${HEAD}`).toArray();
    const repos = this.#autopilotRepos();
    const times = [...(row?.at != null ? [Number(row.at)] : []), ...(repos.length ? [this.#autopilotDue(repos)] : [])];
    if (times.length) this.#schedule(Math.min(...times));
  }

  #enqueue(sessionId: string, type: RowType, body: string, now: number, queued = false, wait = 0) {
    this.#sql.exec('INSERT INTO outbox (session_id, type, body, created_at, next_at, queued) VALUES (?, ?, ?, ?, ?, ?)',
      sessionId, type, body, now, now + wait, queued ? 1 : 0);
  }

  /** Marks a session ended and posts its final activity, cancelling its thoughts not yet sent. */
  #end(sessionId: string, body: string, now: number, type: 'response' | 'error' = 'response') {
    this.#sql.exec('INSERT INTO ended (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING', sessionId, now);
    this.#sql.exec("DELETE FROM outbox WHERE session_id = ? AND type = 'thought'", sessionId);
    this.#enqueue(sessionId, type, body, now);
  }

  /**
   * Drops expired history, including activities Linear has refused for the whole window, and
   * ends follow-ups no machine claimed in that window. True if it ended any.
   */
  #expire(now: number): boolean {
    // Remove stopped claims before pruning the markers that prevent requeueing.
    this.#sql.exec(`DELETE FROM jobs WHERE state = 'claimed' AND lease_until <= ?
      AND id IN (SELECT session_id FROM ended)`, now);
    // A launch stays while a follow-up of it is in the window, so its task can still name the launch.
    this.#sql.exec(`DELETE FROM jobs WHERE state IN ('launched', 'failed') AND updated_at <= ?
      AND id NOT IN (SELECT closes FROM jobs WHERE closes IS NOT NULL AND updated_at > ?)`, now - HISTORY_MS, now - HISTORY_MS);
    const unclaimed = this.#sql.exec("DELETE FROM jobs WHERE kind IN ('closeout', 'review', 'fix') AND state = 'queued' AND updated_at <= ? RETURNING id, kind",
      now - HISTORY_MS).toArray();
    for (const { id, kind } of unclaimed) this.#end(String(id), MESSAGES.expired(String(kind)), now);
    this.#sql.exec('DELETE FROM seen WHERE at <= ?', now - HISTORY_MS);
    this.#sql.exec('DELETE FROM seen_activities WHERE at <= ?', now - HISTORY_MS);
    this.#sql.exec('DELETE FROM ended WHERE at <= ?', now - HISTORY_MS);
    this.#sql.exec('DELETE FROM unreadable WHERE at <= ?', now - HISTORY_MS);
    this.#sql.exec('DELETE FROM notifications WHERE at <= ?', now - HISTORY_MS);
    this.#sql.exec('DELETE FROM delegated WHERE at <= ?', now - HISTORY_MS);
    // Kept while its launch row is, so a launch never queues a second closeout.
    this.#sql.exec('DELETE FROM closeouts WHERE at <= ? AND launch_id NOT IN (SELECT id FROM jobs)', now - HISTORY_MS);
    // Kept while its issue has a job, whose PR may still be at that commit.
    this.#sql.exec('DELETE FROM reviews WHERE at <= ? AND issue_id NOT IN (SELECT issue_id FROM jobs)', now - HISTORY_MS);
    // Kept while a write-back of the session is still pending, however old.
    this.#sql.exec('DELETE FROM superseded WHERE at <= ? AND session_id NOT IN (SELECT session_id FROM outbox)',
      now - HISTORY_MS);
    // ponytail: an activity Linear keeps refusing is dropped after the history window.
    for (const { session_id, type } of this.#sql.exec(
      'DELETE FROM outbox WHERE created_at <= ? RETURNING session_id, type', now - HISTORY_MS).toArray()) {
      log({ event: 'activity', session: String(session_id), type: String(type), outcome: 'expired' });
    }
    return unclaimed.length > 0;
  }

  /**
   * Drops expired history, puts expired leases back on their machine's queue, and keeps only the
   * newest waiting job per issue, ending each replaced session. True if it ended any.
   */
  #settle(now: number): boolean {
    let replaced = this.#expire(now);
    const waiting = this.#sql.exec(
      "SELECT id, issue_id, kind FROM jobs WHERE state = 'queued' OR (state = 'claimed' AND lease_until <= ?) ORDER BY rowid DESC",
      now).toArray();
    const issues = new Set<unknown>();
    for (const { id, issue_id, kind } of waiting) {
      if (issues.has(issue_id)) {
        this.#sql.exec('DELETE FROM jobs WHERE id = ?', String(id));
        this.#end(String(id), kind === 'review' || kind === 'fix' ? MESSAGES.newer : MESSAGES.replaced, now);
        replaced = true;
      } else {
        issues.add(issue_id);
        this.#sql.exec("UPDATE jobs SET state = 'queued', lease_until = NULL WHERE id = ? AND state = 'claimed'", String(id));
      }
    }
    return replaced;
  }

  /** Sends one outbox row. True on success; a failure, including the token's, is never thrown. */
  async #send(id: number, sessionId: string, type: RowType, body: string): Promise<boolean> {
    try {
      const token = await this.#auth.getAccessToken();
      // Cancelled while the token refreshed: nothing left to send.
      if (!this.#sql.exec('SELECT 1 FROM outbox WHERE id = ?', id).toArray().length) return true;
      if (type === 'launch') return await this.#launch(token, id, body, sessionId);
      if (type === 'release') return await this.#release(token, id, body, sessionId);
      if (type === 'closeout' || type === 'review' || type === 'fix') return await this.#followUp(token, type, body, sessionId);
      if (type === 'delegation') return await this.#delegation(token, id, body);
      const data = await this.#linear<{ agentActivityCreate?: { success?: boolean } }>(token, ACTIVITY,
        { input: { agentSessionId: sessionId, content: { type, body } } });
      return data.agentActivityCreate?.success === true;
    } catch {
      // The message could quote a body or token, so it isn't logged.
      return false;
    }
  }

  /**
   * A launch's field changes: the started status named for the job's stage (`🗺️` for a
   * Refinement job, `🛠️` for any other), or the team's first started status when none is,
   * unless the issue is already started, completed or canceled; the `Orca` label, replacing any other
   * label in its group; and the session creator, or whoever delegated a session Cloud Inbox
   * opened, as assignee. Dropped once the issue is
   * handed to someone else or delegated again.
   */
  async #launch(token: string, row: number, issueId: string, sessionId: string): Promise<boolean> {
    const { issue, agentSession, issueLabels } = await this.#linear<LaunchData>(token, LAUNCH, { issue: issueId, session: sessionId });
    if (!issue?.state?.type) return false;
    const app = await this.#auth.installation();
    if (!app || issue.delegate?.id !== app.appUserId) return true;
    const input: Record<string, unknown> = {};
    const [job] = this.#sql.exec('SELECT creator, kind FROM jobs WHERE id = ?', sessionId).toArray();
    if (['triage', 'backlog', 'unstarted'].includes(issue.state.type)) {
      const states = (issue.team?.states?.nodes ?? []).toSorted((a, b) => a.position - b.position);
      // The Runner's `STAGES` emoji, without the variation selector, so a name typed with or without it matches.
      const stage = job?.kind === 'refinement' ? '\u{1F5FA}' : '\u{1F6E0}';
      const started = states.find((s) => s.name.startsWith(stage)) ?? states[0];
      if (started) input.stateId = started.id;
    }
    const label = issueLabels?.nodes?.find((l) => !l.team || l.team.id === issue.team?.id);
    if (label) {
      input.addedLabelIds = [label.id];
      const group = label.parent?.id;
      const siblings = (issue.labels?.nodes ?? []).filter((l) => group && l.parent?.id === group && l.id !== label.id);
      if (siblings.length) input.removedLabelIds = siblings.map((l) => l.id);
    }
    const creator = (job?.creator as string | null) ?? agentSession?.creator?.id;
    if (creator) input.assigneeId = creator;
    return this.#updateIssue(token, row, issueId, sessionId, input);
  }

  /** Clears the delegate, but only while it's still this app: a newer delegation keeps its own. */
  async #release(token: string, row: number, issueId: string, sessionId: string): Promise<boolean> {
    const { issue } = await this.#linear<{ issue?: { delegate?: Id } }>(token, DELEGATE, { issue: issueId });
    if (!issue) return false;
    const app = await this.#auth.installation();
    if (!app || issue.delegate?.id !== app.appUserId) return true;
    return this.#updateIssue(token, row, issueId, sessionId, { delegateId: null });
  }

  /**
   * Creates a follow-up's session on the issue, then queues the job pinned to the launch's
   * machine, with the session id as its id. Dropped once a newer delegation supersedes the
   * launch, so it never replaces a waiting delegation.
   */
  async #followUp(token: string, kind: FollowUpKind, body: string, outboxSessionId: string): Promise<boolean> {
    const followUp = JSON.parse(body) as FollowUp;
    if (this.#superseded(followUp.launch)) return true;
    const data = await this.#linear<{ agentSessionCreateOnIssue?: { success?: boolean; agentSession?: Id } }>(
      token, CREATE_SESSION, { issue: followUp.issue });
    const session = data.agentSessionCreateOnIssue?.agentSession?.id;
    if (data.agentSessionCreateOnIssue?.success !== true || !session) return false;
    this.#queueFollowUp(session, kind, followUp, this.#now(), outboxSessionId);
    return true;
  }

  /**
   * Opens the session for a delegation Linear sent no `created` for, then queues its job. Dropped
   * if the issue is no longer delegated to the app. A `created` that arrived meanwhile removed
   * this row: Linear's echo of this session adopted it, or another session covers the delegation
   * and this one ends as replaced.
   */
  async #delegation(token: string, row: number, body: string): Promise<boolean> {
    const { issue: issueId, creator } = JSON.parse(body) as Delegation;
    const waiting = () => this.#sql.exec('SELECT 1 FROM outbox WHERE id = ?', row).toArray().length > 0;
    const { issue } = await this.#linear<{ issue?: { delegate?: Id } }>(token, DELEGATE, { issue: issueId });
    if (!issue) return false;
    const app = await this.#auth.installation();
    const done = (outcome: string, session?: string) => {
      log({ event: 'delegation', issue: issueId, ...(session && { session }), outcome });
      return true;
    };
    if (!app || issue.delegate?.id !== app.appUserId) return done('not-delegated');
    if (!waiting() || await this.#hasSession(token, issueId, app.appUserId)) return done('covered');
    const kind = await this.#kindOf(issueId);
    const data = await this.#linear<{ agentSessionCreateOnIssue?: { success?: boolean; agentSession?: Id } }>(
      token, CREATE_SESSION, { issue: issueId });
    const session = data.agentSessionCreateOnIssue?.agentSession?.id;
    if (data.agentSessionCreateOnIssue?.success !== true || !session) return false;
    // No await from here on. Marked seen, so a later `created` webhook for it is a duplicate.
    const now = this.#now();
    if (!this.#sql.exec('INSERT INTO seen (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING session_id',
      session, now).toArray().length) return done('adopted', session);
    if (!waiting()) {
      this.#end(session, MESSAGES.replaced, now);
      return done('replaced', session);
    }
    this.#supersede(session, issueId, now);
    this.#queueDelegation(session, issueId, creator, app.appName, now, kind);
    return done('queued', session);
  }

  /**
   * True when the issue's newest session is no older than its last delegation to the app, as
   * Linear's issue history tells it: the notification is that delegation's own, late or sent
   * twice, not a new one. Linear groups nearby changes into one history entry, so the entry's
   * last update stands for the delegation. A history that can't be read, names no delegation, or
   * last shows the delegate cleared (an undelegation merged with the new delegation) is false:
   * better a second run than a delegation that starts nothing.
   */
  async #hasSession(token: string, issueId: string, appUserId: string): Promise<boolean> {
    type History = { issue?: { history?: { nodes?: { updatedAt?: string; fromDelegate?: Id; toDelegate?: Id }[] } } };
    const { issue } = await this.#linear<History>(token, DELEGATED_AT, { issue: issueId }).catch((): History => ({}));
    const last = issue?.history?.nodes?.find((node) => [node.fromDelegate?.id, node.toDelegate?.id].includes(appUserId));
    const delegatedAt = Date.parse((last?.toDelegate?.id === appUserId && last.updatedAt) || '');
    if (Number.isNaN(delegatedAt)) {
      log({ event: 'delegation', issue: issueId, outcome: 'no-history' });
      return false;
    }
    return this.#sessionSince(issueId, delegatedAt - DELEGATION_WAIT_MS);
  }

  /**
   * Queues the follow-up job for its new session, unless the session was already handled
   * (adopted from Linear's webhook) or a newer delegation superseded the launch meanwhile.
   */
  #queueFollowUp(session: string, kind: FollowUpKind, followUp: FollowUp, now: number, outboxSessionId?: string) {
    const { launch, issue, machine, pr, fixHead, fixReason } = followUp;
    // Marked seen, so a later `created` webhook for it is a duplicate.
    if (!this.#sql.exec('INSERT INTO seen (session_id, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING session_id',
      session, now).toArray().length) return;
    if (this.#superseded(launch)) return this.#end(session, MESSAGES.replaced, now);
    const reviewKey = followUpReviewKey(kind, followUp, outboxSessionId);
    this.#sql.exec(`INSERT INTO jobs (id, issue_id, state, updated_at, machine, kind, closes, pull_request, review_key, fix_head, fix_reason)
      VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      session, issue, now, machine, kind, launch, pr, reviewKey, fixHead ?? null, fixReason ?? null);
  }

  #superseded(sessionId: string): boolean {
    return this.#sql.exec('SELECT 1 FROM superseded WHERE session_id = ?', sessionId).toArray().length > 0;
  }

  /**
   * Applies a write-back's field changes unless its row was cancelled or a newer delegation
   * of the issue arrived, checked with no await before the edit is sent.
   */
  async #updateIssue(token: string, row: number, issueId: string, sessionId: string, input: Record<string, unknown>): Promise<boolean> {
    const stale = !this.#sql.exec('SELECT 1 FROM outbox WHERE id = ?', row).toArray().length
      || this.#sql.exec('SELECT 1 FROM superseded WHERE session_id = ?', sessionId).toArray().length;
    if (stale) return true;
    const data = await this.#linear<{ issueUpdate?: { success?: boolean } }>(token, ISSUE_UPDATE, { issue: issueId, input });
    return data.issueUpdate?.success === true;
  }

  /** A read or write the Runner waits on. Undefined if Linear or the token failed. */
  async #read<T>(query: string, variables: Record<string, unknown>): Promise<T | undefined> {
    try {
      return await this.#linear<T>(await this.#auth.getAccessToken(), query, variables);
    } catch {
      return undefined; // Never logged: the message could quote task content or a token.
    }
  }

  /** One GraphQL request, bounded by the timeout. Throws unless Linear returns data without errors. */
  async #linear<T>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.#fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    const result = res.ok ? ((await res.json()) as { data?: T; errors?: unknown }) : undefined;
    if (!result?.data || result.errors) throw new Error('Linear request failed');
    return result.data;
  }
}
