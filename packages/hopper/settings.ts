// Pool settings: what every Runner in the pool needs to take a job, kept by Cloud Inbox and sent with each claim.
// Pure, so both Cloud Inbox and the Runner can import it.

import { LEVELS, type Level } from './parse-issue.ts';

export type ModelSettings = { agent: string; model: string; effort?: string };
export type PoolSettings = {
  allowedCreatorIds: readonly string[];
  /** Model name selected by a level or [model=] pin → how Orca starts it. */
  models: Readonly<Record<string, ModelSettings>>;
  levels: Readonly<Record<Level, string>>;
  skill: string;
  /** The planning repo (`owner/name`) every refine launch runs in. */
  refineRepo?: string;
  /** Refine launches use `model` (the Fable entry) instead of `levels.deep` while Fable has usage left. Other keys pass through. */
  fableCheck?: Readonly<{ model: string } & Record<string, unknown>>;
};
export const SETTING_KEYS = ['allowedCreatorIds', 'models', 'levels', 'skill', 'refineRepo', 'fableCheck'] as const;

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
  const { allowedCreatorIds, models, levels, skill = 'do-implement', refineRepo, fableCheck } = raw;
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
  if (!isObject(levels)) fail('levels', 'a map of light, standard and deep to configured model names');
  for (const level of LEVELS) {
    const name = (levels as Record<string, unknown>)[level];
    if (!Object.hasOwn(levels as object, level) || typeof name !== 'string' || !Object.hasOwn(models as object, name)) {
      fail(`levels.${level}`, 'a configured model name');
    }
  }
  if (typeof skill !== 'string' || !/^[a-z0-9-]+$/.test(skill)) fail('skill', 'a name matching ^[a-z0-9-]+$');
  if (refineRepo !== undefined && (typeof refineRepo !== 'string' || !REPO.test(refineRepo))) fail('refineRepo', 'an owner/name repo');
  if (fableCheck !== undefined) {
    if (!isObject(fableCheck)) fail('fableCheck', 'an object with `model` set to a configured model name');
    const { model } = fableCheck as Record<string, unknown>;
    if (typeof model !== 'string' || !Object.hasOwn(models as object, model)) fail('fableCheck.model', 'a configured model name');
  }
  return {
    allowedCreatorIds: allowedCreatorIds as string[],
    models: models as Record<string, ModelSettings>,
    levels: Object.fromEntries(LEVELS.map((level) => [level, (levels as Record<string, string>)[level]])) as Record<Level, string>,
    skill: skill as string,
    ...(refineRepo === undefined ? {} : { refineRepo: refineRepo as string }),
    ...(fableCheck === undefined ? {} : { fableCheck: fableCheck as { model: string } }),
  };
}
