// Pool settings: what every Runner in the pool needs to take a job, kept by Cloud Inbox and sent with each claim.
// Pure, so both Cloud Inbox and the Runner can import it.

import { LEVELS, type Level } from './parse-issue.ts';

export type ModelSettings = { agent: string; model: string; effort?: string };
export type PoolSettings = {
  allowedCreatorIds: readonly string[];
  /** Model name selected by a level or [model=] pin → how Orca starts it. */
  models: Readonly<Record<string, ModelSettings>>;
  /** Each level's model names in order of preference. The Runner's picker chooses one per launch from Orca's usage. */
  levels: Readonly<Record<Level, readonly string[]>>;
  skill: string;
  /** The planning repo (`owner/name`) every Refinement job runs in. Refinement jobs wait while it's unset. */
  refineRepo?: string;
  /**
   * Refinement jobs use `model` (the Fable entry) instead of `levels.deep` while Fable has usage left. With `judge`, a `claude`
   * entry, deep implementation issues use it too when that judge says yes. Other keys pass through.
   */
  fableCheck?: Readonly<{ model: string; judge?: string } & Record<string, unknown>>;
  /** Off: Cloud Inbox hands out no closeout jobs, which wait in the queue. Missing means on. */
  closeouts?: boolean;
  /** Off: Cloud Inbox hands out no Refinement jobs, which wait in the queue. Missing means on. */
  refinement?: boolean;
  /** On: Cloud Inbox queues a review job when a launch's draft PR passes its checks. Missing means off. */
  reviews?: boolean;
  /** On: resume idle drafts after verifier failures or merge conflicts. Missing means off. */
  fixes?: boolean;
  /** The model name a review job's reviewer runs on, unless the Fable check said yes for the PR's launch. Required while `reviews` is on. */
  reviewer?: string;
  /** The repos (`owner/name`) whose open PRs Cloud Inbox runs Autopilot on. Missing or empty means off. */
  autopilotRepos?: readonly string[];
};
export const SETTING_KEYS = ['allowedCreatorIds', 'models', 'levels', 'skill', 'refineRepo', 'fableCheck', 'closeouts', 'refinement', 'reviews', 'fixes', 'reviewer', 'autopilotRepos'] as const;

// Flag-like or shell-like values never reach argv, even though there's no shell.
const ARG = /^[\w.:]+[\w.:-]*$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A refused setting. `key` is the setting it names, like `levels.deep`; absent when the whole document is wrong. */
export class SettingsError extends Error {
  readonly key?: string;
  constructor(message: string, key?: string) {
    super(message);
    this.key = key;
  }
}

/** Checks pool settings, throwing a `SettingsError` with the bad key (never a value), and returns only the known keys. */
export function parseSettings(raw: unknown): PoolSettings {
  if (!isObject(raw)) throw new SettingsError('settings must be a JSON object');
  const fail = (key: string, expected: string): never => {
    throw new SettingsError(`setting \`${key}\` must be ${expected}`, key);
  };
  const { allowedCreatorIds, models, levels, skill = 'do-implement', refineRepo, fableCheck, closeouts, refinement, reviews, fixes, reviewer, autopilotRepos } = raw;
  if (!Array.isArray(allowedCreatorIds) || !allowedCreatorIds.length || !allowedCreatorIds.every(isText)) {
    fail('allowedCreatorIds', 'a nonempty list of Linear user ids');
  }
  if (!isObject(models) || !Object.keys(models).length) fail('models', 'a nonempty map of model name to settings');
  for (const [name, settings] of Object.entries(models as object)) {
    const { agent, model, effort } = isObject(settings) ? settings : ({} as Record<string, unknown>);
    if (!isText(name) || typeof agent !== 'string' || !ARG.test(agent) || typeof model !== 'string' || !ARG.test(model)
      || (effort !== undefined && (typeof effort !== 'string' || !ARG.test(effort)))) {
      fail('models', 'a map of model name to {agent, model, effort?} with plain identifiers');
    }
  }
  if (!isObject(levels)) fail('levels', 'a map of light, standard and deep to lists of configured model names');
  for (const level of LEVELS) {
    const names = Object.hasOwn(levels as object, level) ? (levels as Record<string, unknown>)[level] : undefined;
    if (!Array.isArray(names) || !names.length || new Set(names).size < names.length
      || !names.every((name) => typeof name === 'string' && Object.hasOwn(models as object, name))) {
      fail(`levels.${level}`, `a nonempty list of configured model names, each named once, in order of preference, like "${level}": ["<model name>", …]`);
    }
  }
  if (typeof skill !== 'string' || !/^[a-z0-9-]+$/.test(skill)) fail('skill', 'a name matching ^[a-z0-9-]+$');
  if (refineRepo !== undefined && (typeof refineRepo !== 'string' || !REPO.test(refineRepo))) fail('refineRepo', 'an owner/name repo');
  if (fableCheck !== undefined) {
    if (!isObject(fableCheck)) fail('fableCheck', 'an object with `model` set to a configured model name');
    const { model, judge } = fableCheck as Record<string, unknown>;
    if (typeof model !== 'string' || !Object.hasOwn(models as object, model)) fail('fableCheck.model', 'a configured model name');
    if (judge !== undefined && (typeof judge !== 'string' || !Object.hasOwn(models as object, judge)
      || (models as Record<string, ModelSettings>)[judge]!.agent !== 'claude')) {
      fail('fableCheck.judge', 'a configured model name whose agent is `claude`');
    }
  }
  if (closeouts !== undefined && typeof closeouts !== 'boolean') fail('closeouts', 'true or false');
  if (refinement !== undefined && typeof refinement !== 'boolean') fail('refinement', 'true or false');
  if (fixes !== undefined && typeof fixes !== 'boolean') fail('fixes', 'true or false');
  if (reviews !== undefined && typeof reviews !== 'boolean') fail('reviews', 'true or false');
  if ((reviews || reviewer !== undefined) && (typeof reviewer !== 'string' || !Object.hasOwn(models as object, reviewer))) {
    fail('reviewer', 'a configured model name, and set while `reviews` is on');
  }
  // These names go into GitHub API paths that a write key is used on, so dot segments are refused too.
  if (autopilotRepos !== undefined && (!Array.isArray(autopilotRepos) || new Set(autopilotRepos).size < autopilotRepos.length
    || !autopilotRepos.every((repo) => typeof repo === 'string' && REPO.test(repo) && !repo.split('/').some((part) => /^\.+$/.test(part))))) {
    fail('autopilotRepos', 'a list of owner/name repos, each named once');
  }
  return {
    allowedCreatorIds: allowedCreatorIds as string[],
    models: models as Record<string, ModelSettings>,
    levels: Object.fromEntries(LEVELS.map((level) => [level, (levels as Record<string, string[]>)[level]])) as Record<Level, string[]>,
    skill: skill as string,
    ...(refineRepo === undefined ? {} : { refineRepo: refineRepo as string }),
    ...(fableCheck === undefined ? {} : { fableCheck: fableCheck as { model: string } }),
    ...(closeouts === undefined ? {} : { closeouts: closeouts as boolean }),
    ...(refinement === undefined ? {} : { refinement: refinement as boolean }),
    ...(fixes === undefined ? {} : { fixes: fixes as boolean }),
    ...(reviews === undefined ? {} : { reviews: reviews as boolean }),
    ...(reviewer === undefined ? {} : { reviewer: reviewer as string }),
    ...(autopilotRepos === undefined ? {} : { autopilotRepos: autopilotRepos as string[] }),
  };
}

/** Whether a claim may hand out a job of `kind` under these settings. A Refinement job also needs `refineRepo`. */
export function kindAllowed(settings: PoolSettings | null, kind: string): boolean {
  if (kind === 'closeout') return settings?.closeouts !== false;
  if (kind === 'refinement') return settings?.refinement !== false && Boolean(settings?.refineRepo);
  if (kind === 'fix') return settings?.fixes === true;
  if (kind === 'review') return settings?.reviews === true;
  return true;
}
