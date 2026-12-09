import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSettings, SettingsError, SETTING_KEYS, type PoolSettings } from './settings.ts';

const valid: PoolSettings = {
  allowedCreatorIds: ['user-allowed'],
  models: {
    'Claude Opus 5.5': { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    'GPT-6 Luna': { agent: 'codex', model: 'gpt-6-luna' },
  },
  levels: { light: 'GPT-6 Luna', standard: 'Claude Opus 5.5', deep: 'Claude Opus 5.5' },
  skill: 'do-implement',
  refineRepo: 'owner/repo',
  fableCheck: { model: 'Claude Opus 5.5' },
};

test('valid settings come back with only the known keys, and the skill defaults to do-implement', () => {
  assert.deepEqual(parseSettings({ ...valid, inboxUrl: 'https://inbox.example' }), valid);
  assert.equal(parseSettings({ ...valid, skill: undefined }).skill, 'do-implement');
});

test('the Closeouts and Refinement switches are kept as saved, and missing means on', () => {
  assert.deepEqual(parseSettings({ ...valid, closeouts: false, refinement: true }), { ...valid, closeouts: false, refinement: true });
  const parsed = parseSettings(valid);
  assert.ok(!('closeouts' in parsed) && !('refinement' in parsed));
});

test('the example is valid once its placeholders are filled, with one model at two efforts, and has every key', () => {
  const text = readFileSync(new URL('./settings.example.json', import.meta.url), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), [...SETTING_KEYS].sort());
  const { models, levels } = parseSettings(JSON.parse(text.replace(/<[^>]*>/g, 'x')));
  const [deep, standard] = [models[levels.deep]!, models[levels.standard]!];
  assert.notEqual(levels.deep, levels.standard);
  assert.deepEqual([deep.agent, deep.model], [standard.agent, standard.model]);
  assert.notEqual(deep.effort, standard.effort);
});

const bad: [string, unknown, string][] = [
  ['no allowlist', { ...valid, allowedCreatorIds: undefined }, 'allowedCreatorIds'],
  ['an empty allowlist', { ...valid, allowedCreatorIds: [] }, 'allowedCreatorIds'],
  ['no models', { ...valid, models: undefined }, 'models'],
  ['a flag-like model', { ...valid, models: { X: { agent: 'claude', model: '--danger' } } }, 'models'],
  ['no levels', { ...valid, levels: undefined }, 'levels'],
  ['empty levels', { ...valid, levels: {} }, 'levels.light'],
  ['a level naming an unknown model', { ...valid, levels: { ...valid.levels, standard: 'unknown-model' } }, 'levels.standard'],
  ['a level naming an inherited property', { ...valid, levels: { ...valid.levels, light: 'toString' } }, 'levels.light'],
  ['a bad skill', { ...valid, skill: 'Do Implement' }, 'skill'],
  ['a bad refineRepo', { ...valid, refineRepo: 'not a repo' }, 'refineRepo'],
  ['a non-boolean closeouts', { ...valid, closeouts: 'off' }, 'closeouts'],
  ['a non-boolean refinement', { ...valid, refinement: 0 }, 'refinement'],
  ['a fableCheck that is not an object', { ...valid, fableCheck: 'Claude Opus 5.5' }, 'fableCheck'],
  ['a fableCheck without a model', { ...valid, fableCheck: {} }, 'fableCheck.model'],
  ['a fableCheck naming an unknown model', { ...valid, fableCheck: { model: 'unknown-model' } }, 'fableCheck.model'],
  ['a judge naming an unknown model', { ...valid, fableCheck: { model: 'Claude Opus 5.5', judge: 'unknown-model' } }, 'fableCheck.judge'],
  ['a judge whose agent is not claude', { ...valid, fableCheck: { model: 'Claude Opus 5.5', judge: 'GPT-6 Luna' } }, 'fableCheck.judge'],
  ['a judge that is not text', { ...valid, fableCheck: { model: 'Claude Opus 5.5', judge: 3 } }, 'fableCheck.judge'],
];
for (const [label, value, key] of bad) {
  test(`settings with ${label} are refused, naming \`${key}\` and no value`, () => {
    assert.throws(() => parseSettings(value), (error: Error) =>
      error.message.startsWith(`setting \`${key}\` must be`) && !/danger|unknown-model|Do Implement|not a repo/.test(error.message));
  });
}

test('fableCheck is optional, takes a claude judge, and keeps unknown keys inside it, for checks added later', () => {
  assert.equal(parseSettings({ ...valid, fableCheck: undefined }).fableCheck, undefined);
  const fableCheck = { model: 'Claude Opus 5.5', judge: 'Claude Opus 5.5', later: 1 };
  assert.deepEqual(parseSettings({ ...valid, fableCheck }).fableCheck, fableCheck);
});

test('settings that are not an object are refused', () => {
  for (const value of [null, [], 'text']) assert.throws(() => parseSettings(value), /settings must be a JSON object/);
});

test('a refusal carries the key it names', () => {
  for (const [, value, key] of bad) {
    assert.throws(() => parseSettings(value), (error: SettingsError) => error instanceof SettingsError && error.key === key);
  }
});

test('a model with a blank name is refused', () => {
  assert.throws(() => parseSettings({ ...valid, models: { ...valid.models, ' ': { agent: 'claude', model: 'x' } } }),
    (error: SettingsError) => error.key === 'models');
});
