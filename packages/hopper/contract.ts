// What the Runner and Cloud Inbox agree on. Both import it, so a change here reaches both sides.

import type { Claim, LaunchEvidence } from './job.ts';
import type { PoolSettings } from './settings.ts';

/**
 * Bump it when anything below changes on the wire. Cloud Inbox sends it as `Factory-Contract-Version`.
 * A Runner reads this line from its checkout to decide whether an update would help, so keep its form.
 */
export const CONTRACT_VERSION = 10;

/**
 * Why Cloud Inbox refused a Runner request, sent as JSON `{error: <name>}` with this status.
 * `no-settings` comes from `POST /jobs/claim`; the rest come from job routes and `POST /issues/states`.
 */
export const REFUSAL_STATUS = {
  'no-settings': 409,
  'not-claimed': 409,
  ended: 409,
  'no-pr': 409,
  linear: 502,
} as const;
export type Refusal = keyof typeof REFUSAL_STATUS;
export type RefusalBody = { error: Refusal };

/** `POST /jobs/claim`'s job: the claim and the pool settings to run it with. With no settings saved, it refuses with `no-settings`. */
export type ClaimedJob = Claim & { settings: PoolSettings };

/** Linear agent session statuses: an ended session gets no more activities. */
export const ENDED_STATUSES: readonly string[] = ['complete', 'error', 'stopped'];
export const LIVE_STATUSES: readonly string[] = ['pending', 'active', 'awaitingInput', 'stale'];

/**
 * `delegation` jobs come from Linear's `created` event, or from its delegation notification when
 * no `created` comes with it; one on an issue with a `wayfinder:` label is a `refinement` job.
 * Cloud Inbox queues a `closeout` job itself when a launch's PR merges, and a `review` job when
 * a launch's draft PR is ready for one. A `fix` job resumes work after an Autopilot failure.
 */
export type JobKind = 'delegation' | 'closeout' | 'refinement' | 'review' | 'fix';
export const JOB_KINDS: readonly JobKind[] = ['delegation', 'closeout', 'refinement', 'review', 'fix'];

/** A GitHub pull request URL, the only kind a watch reports or a link adds. */
export const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+(?:[/?#]|$)/;

export type Outcome = 'launched' | 'failed';
/** Why a job failed, when Cloud Inbox acts on it: `agent-working` lets a review or fix be queued again once the worktree is idle. */
export type FailureReason = 'agent-working';
export type FailureBody = { reason: FailureReason };
export type UpdateType = 'thought' | 'response' | 'error';

/** What the Runner checks before launch. */
export type Task = {
  /** Autopilot description for a fix. */
  fixReason?: string;
  /** Follow-ups identify the original launch. */
  kind?: 'closeout' | 'review' | 'fix';
  launch?: LaunchEvidence;
  /** True when Cloud Inbox can release this review or fix on `agent-working` so it queues again once idle. */
  retryable?: true;
  /**
   * `canceled`: the issue was canceled. `unreadable`: no attached PR is the launch's, merged, and
   * GitHub refused one for a token problem. `unverified`: no attached PR is the launch's, merged.
   * For a review or fix, `unreadable` and `unverified` mean its PR couldn't be read or isn't the launch's,
   * `new-head` means a fix waited while the PR changed,
   * and `not-draft` that the PR was merged, closed or marked ready for review.
   */
  skip?: 'canceled' | 'unreadable' | 'unverified' | 'not-draft' | 'new-head';
  delegated: boolean;
  creatorId: string | null;
  identifier: string;
  /** Read by the Fable check's judge. Optional: an older Cloud Inbox sends neither. */
  title?: string;
  description: string;
  /** The issue's project (map) description; absent when the issue has no project. */
  projectDescription?: string;
  branchName: string;
  statusType: string;
  /** Label names; a `wayfinder:` one makes the job a Refinement job. */
  labels: string[];
};

/** What a watch says about the head commit of a launch's open PR. */
export type Head = {
  sha: string;
  draft: boolean;
  /** The `verifier` check. `none` until it starts, and in a repo without Factory Verifier. */
  verifier: 'success' | 'pending' | 'failure' | 'none';
  /** The commit has a `review` commit status, whatever its state. */
  reviewed: boolean;
  /** The head commit’s Autopilot status, when present. */
  autopilot?: { state: string; description: string | null };
};

/**
 * `GET /jobs/<id>/watch`: a launch's completion state, as its session, its issue's state, and the
 * launch's own PRs. Once its PR is linked the session is over, but the answer says `opened` until
 * the PR merges or closes, and the Runner keeps watching. `head` is as of the last read of the PR,
 * absent until one succeeds. `idle=true` in the query says no agent is working in the launch's worktree;
 * `waiting` names a review or fix that would queue on `head` once the worktree is idle.
 */
export type Watch = { sessionStatus: string; issueState?: string; pullRequests: string[]; opened?: true; head?: Head; waiting?: 'review' | 'fix' };

/**
 * `POST /jobs/<id>/pull-request`: links the launch's first verified PR to the session and posts
 * `Opened <url>.`, which ends it. It answers `Opened`, or a `RefusalBody` refusal (`ended`,
 * `no-pr`, `not-claimed` or `linear`).
 */
export type Opened = { url: string };

/** Each asked issue identifier's Linear state type, or `unknown` for one Linear doesn't know. */
export type IssueStates = Record<string, string>;

/** A launched job the Runner watches, as Cloud Inbox lists it for recovery. `opened` once its PR is linked. */
export type Watching = Claim & { at: number; launch?: LaunchEvidence; opened?: true };
