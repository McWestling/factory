// What the Runner and Cloud Inbox agree on. Both import it, so a change here reaches both sides.

import type { Claim, LaunchEvidence } from './job.ts';
import type { PoolSettings } from './settings.ts';

/**
 * Bump it when anything below changes on the wire. Cloud Inbox sends it as `Factory-Contract-Version`.
 * A Runner reads this line from its checkout to decide whether an update would help, so keep its form.
 */
export const CONTRACT_VERSION = 7;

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
 * Cloud Inbox queues a `closeout` job itself when a launch's PR merges.
 */
export type JobKind = 'delegation' | 'closeout' | 'refinement';
export const JOB_KINDS: readonly JobKind[] = ['delegation', 'closeout', 'refinement'];

/** A GitHub pull request URL, the only kind a watch reports or a link adds. */
export const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+(?:[/?#]|$)/;

export type Outcome = 'launched' | 'failed';
export type UpdateType = 'thought' | 'response' | 'error';

/** What the Runner checks before launch. */
export type Task = {
  /** Set only for a closeout job, with the launch it closes out and, when it has nothing to close, why. */
  kind?: 'closeout';
  launch?: LaunchEvidence;
  /**
   * `canceled`: the issue was canceled. `unreadable`: no attached PR is the launch's, merged, and
   * GitHub refused one for a token problem. `unverified`: no attached PR is the launch's, merged.
   */
  skip?: 'canceled' | 'unreadable' | 'unverified';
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

/** A launch's completion state: its session, its issue's state, and the launch's own PRs. */
export type Watch = { sessionStatus: string; issueState?: string; pullRequests: string[] };

/**
 * `POST /jobs/<id>/pull-request`: links the launch's first verified PR to the session and posts
 * `Opened <url>.`, which ends it. It answers `Opened`, or a `RefusalBody` refusal (`ended`,
 * `no-pr`, `not-claimed` or `linear`).
 */
export type Opened = { url: string };

/** Each asked issue identifier's Linear state type, or `unknown` for one Linear doesn't know. */
export type IssueStates = Record<string, string>;

/** A launched job the Runner watches, as Cloud Inbox lists it for recovery. */
export type Watching = Claim & { at: number; launch?: LaunchEvidence };
