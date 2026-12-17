import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { VIEWPORTS } from './capture.ts';
import { DEFAULT_CROP_PADDING, DEFAULT_START_TIMEOUT, loadConfig, parseConfig } from './config.ts';

const valid = () => ({
  baseURL: 'http://localhost:3000',
  seed: 'npm run seed',
  start: { command: 'npm run start', url: 'http://localhost:3000/health' },
  signIn: async () => {},
  articles: 'docs/help',
  imageRoot: 'public',
});

test('a minimal valid config keeps every required key and fills built-in defaults', () => {
  const input = valid();
  const config = parseConfig(input);
  assert.equal(config.baseURL, 'http://localhost:3000');
  assert.equal(config.seed, 'npm run seed');
  assert.deepEqual(config.start, {
    command: 'npm run start',
    url: 'http://localhost:3000/health',
    timeout: DEFAULT_START_TIMEOUT,
  });
  assert.equal(config.signIn, input.signIn);
  assert.equal(config.articles, 'docs/help');
  assert.equal(config.imageRoot, 'public');
  assert.equal(config.defaultPerson, undefined);
  assert.deepEqual(config.viewports, VIEWPORTS);
  assert.equal(config.cropPadding, DEFAULT_CROP_PADDING);
});

test('optional keys override defaults and allow partial viewports or zero crop padding', () => {
  const config = parseConfig({
    ...valid(),
    start: { command: 'npm run start', url: 'http://localhost:3000', timeout: 15_000, env: { PORT: '3000' } },
    defaultPerson: 'Elena Vasquez',
    viewports: { desktop: { width: 1440, height: 900 } },
    cropPadding: 0,
  });
  assert.equal(config.start.timeout, 15_000);
  assert.deepEqual(config.start.env, { PORT: '3000' });
  assert.equal(config.defaultPerson, 'Elena Vasquez');
  assert.deepEqual(config.viewports, { desktop: { width: 1440, height: 900 }, mobile: VIEWPORTS.mobile });
  assert.equal(config.cropPadding, 0);
});

for (const key of ['baseURL', 'seed', 'start', 'signIn', 'articles', 'imageRoot'] as const) {
  test(`a missing required key throws an error naming ${key}`, () => {
    const input = valid() as Record<string, unknown>;
    delete input[key];
    assert.throws(() => parseConfig(input), new RegExp(`\\b${key}\\b`));
  });
}

for (const [label, patch, pattern] of [
  ['non-object config', null, /object/],
  ['bad baseURL', { ...valid(), baseURL: 'not-a-url' }, /\bbaseURL\b/],
  ['blank seed', { ...valid(), seed: '   ' }, /\bseed\b/],
  ['non-object start', { ...valid(), start: 'npm run start' }, /\bstart\b/],
  ['missing start.command', { ...valid(), start: { url: 'http://localhost:3000' } }, /\bstart\.command\b/],
  ['missing start.url', { ...valid(), start: { command: 'npm run start' } }, /\bstart\.url\b/],
  ['bad start.url', { ...valid(), start: { command: 'npm run start', url: 'ftp://localhost:3000' } }, /\bstart\.url\b/],
  ['non-positive start.timeout', { ...valid(), start: { command: 'npm run start', url: 'http://localhost:3000', timeout: 0 } }, /\bstart\.timeout\b/],
  ['non-string start.env value', { ...valid(), start: { command: 'npm run start', url: 'http://localhost:3000', env: { PORT: 3000 } } }, /\bstart\.env\b/],
  ['unknown start key', { ...valid(), start: { command: 'npm run start', url: 'http://localhost:3000', port: 3000 } }, /\bstart\.port\b/],
  ['non-function signIn', { ...valid(), signIn: 'header' }, /\bsignIn\b/],
  ['blank articles', { ...valid(), articles: '' }, /\barticles\b/],
  ['blank imageRoot', { ...valid(), imageRoot: '' }, /\bimageRoot\b/],
  ['blank defaultPerson', { ...valid(), defaultPerson: '' }, /\bdefaultPerson\b/],
  ['negative cropPadding', { ...valid(), cropPadding: -4 }, /\bcropPadding\b/],
  ['non-object viewports', { ...valid(), viewports: [] }, /\bviewports\b/],
  ['unknown viewport name', { ...valid(), viewports: { tablet: { width: 800, height: 600 } } }, /\bviewports\.tablet\b/],
  ['bad viewport width', { ...valid(), viewports: { desktop: { width: 0, height: 800 } } }, /\bviewports\.desktop\b/],
  ['unknown top-level key', { ...valid(), cropPading: 12 }, /\bcropPading\b/],
] as const) {
  test(`a wrong or unknown key is refused: ${label}`, () => {
    assert.throws(() => parseConfig(patch), pattern);
  });
}

test('loadConfig imports .factory/screenshots.ts from the repo root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shot-cfg-'));
  mkdirSync(join(root, '.factory'));
  writeFileSync(join(root, '.factory/screenshots.ts'), `
    export default {
      baseURL: 'http://localhost:4100',
      seed: 'echo seed',
      start: { command: 'echo start', url: 'http://localhost:4100/ok' },
      async signIn(_context: unknown, _person: string) {},
      articles: 'docs/help',
      imageRoot: 'public',
    };
  `);
  const config = await loadConfig(root);
  assert.equal(config.baseURL, 'http://localhost:4100');
  assert.equal(config.cropPadding, DEFAULT_CROP_PADDING);
});

test('loadConfig rejects a missing file, missing default export, or missing key', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'shot-cfg-empty-'));
  await assert.rejects(loadConfig(empty), /\.factory\/screenshots\.ts/);

  const noDefault = mkdtempSync(join(tmpdir(), 'shot-cfg-nodefault-'));
  mkdirSync(join(noDefault, '.factory'));
  writeFileSync(join(noDefault, '.factory/screenshots.ts'), 'export const x = 1;\n');
  await assert.rejects(loadConfig(noDefault), /default export/);

  const missingKey = mkdtempSync(join(tmpdir(), 'shot-cfg-bad-'));
  mkdirSync(join(missingKey, '.factory'));
  writeFileSync(join(missingKey, '.factory/screenshots.ts'), `
    export default {
      baseURL: 'http://localhost:4100',
      start: { command: 'echo start', url: 'http://localhost:4100/ok' },
      signIn: async () => {},
      articles: 'docs/help',
      imageRoot: 'public',
    };
  `);
  await assert.rejects(loadConfig(missingKey), /\bseed\b/);
});

test('the starter config setup writes loads as a project config and names every key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'starter-'));
  mkdirSync(join(root, '.factory'));
  writeFileSync(join(root, '.factory/screenshots.ts'), readFileSync(join(import.meta.dirname, 'starter/screenshots.ts')));
  const config = await loadConfig(root);
  const raw = (await import(pathToFileURL(join(root, '.factory/screenshots.ts')).href)).default;
  assert.deepEqual(Object.keys(raw).sort(), Object.keys({ ...config, defaultPerson: '' }).sort());
  assert.deepEqual(Object.keys(raw.start).sort(), ['command', 'env', 'timeout', 'url']);
  await assert.rejects(async () => config.signIn({} as never, 'alice'), /fill in signIn/);
  const seed = spawnSync(config.seed, { cwd: root, shell: true, encoding: 'utf8' });
  assert.notEqual(seed.status, 0, 'an untouched starter must not run a real seed');
  assert.match(seed.stderr, /Fill in seed/);
});

test('the copied commands and the starter config load in a CommonJS project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'commonjs-'));
  writeFileSync(join(root, 'package.json'), '{"type": "commonjs"}');
  const copy = join(root, 'scripts/factory-verifier-screenshots');
  mkdirSync(copy, { recursive: true });
  for (const name of ['config.ts', 'capture.ts', 'package.json']) cpSync(join(import.meta.dirname, name), join(copy, name));
  mkdirSync(join(root, '.factory'));
  cpSync(join(import.meta.dirname, 'starter/screenshots.ts'), join(root, '.factory/screenshots.ts'));
  cpSync(join(import.meta.dirname, 'package.json'), join(root, '.factory/package.json'));
  const copied = await import(pathToFileURL(join(copy, 'config.ts')).href);
  assert.equal((await copied.loadConfig(root)).baseURL, 'http://localhost:3000');
});
