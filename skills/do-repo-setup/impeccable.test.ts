import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { APPS, impeccable, type ImpeccableDeps, type Pin } from './impeccable.ts';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const ENGINE = Buffer.from('#!/bin/sh\necho engine\n');

/** A release bundle laid out like Impeccable's universal.zip, with a skill copy per app and the engine's digest. */
function release(skill: string, engine = '0.1.51', { body = `# ${skill}`, engineBytes = ENGINE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'impeccable-release-'));
  for (const { from } of Object.values(APPS)) {
    mkdirSync(join(dir, from, 'scripts'), { recursive: true });
    const version = from.startsWith('.agents') ? `metadata:\n  version: ${skill}` : `version: ${skill}`;
    writeFileSync(join(dir, from, 'SKILL.md'), `---\nname: impeccable\n${version}\n---\n${body}\n`);
    writeFileSync(join(dir, from, 'scripts/VERSION'), `${engine}\n`);
    writeFileSync(join(dir, from, 'scripts/impeccable'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(dir, from, 'scripts/engine-checksums.txt'), ['# digests', ...['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
      .map((tag) => `${engine} impeccable-${tag} ${sha(engineBytes)}`)].join('\n'));
  }
  // Hooks and other agents' folders ship in the bundle too; Factory must never install them.
  mkdirSync(join(dir, '.claude/agents'), { recursive: true });
  writeFileSync(join(dir, '.claude/settings.json'), '{"hooks":{}}');
  writeFileSync(join(dir, '.claude/agents/impeccable-documenter.md'), 'agent');
  mkdirSync(join(dir, '.github/skills/impeccable'), { recursive: true });
  writeFileSync(join(dir, '.github/skills/impeccable/SKILL.md'), 'copilot');
  const zip = join(dir, 'universal.zip');
  execFileSync('zip', ['-qr', zip, '.'], { cwd: dir });
  const bytes = readFileSync(zip);
  rmSync(dir, { recursive: true, force: true });
  return { pin: { skill, engine, bundle: sha(bytes) } as Pin, bytes, engineBytes };
}

/** A disposable home with downloads served from the given release, recording each URL and adoption question. */
function machine(rel = release('4.13.16')) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'impeccable-home-')));
  const m = {
    home, rel, downloads: [] as string[], questions: [] as string[], adopt: false, offline: false,
    deps: undefined as unknown as ImpeccableDeps,
  };
  m.deps = {
    home, stateDir: join(home, '.local/state/factory'), engineHome: join(home, '.impeccable'), platform: 'darwin', arch: 'arm64', rerun: 'npm run setup',
    get pin() { return m.rel.pin; },
    async download(url) {
      m.downloads.push(url);
      if (m.offline) throw new Error('getaddrinfo ENOTFOUND github.com');
      if (url.endsWith(`/skill-v${m.rel.pin.skill}/universal.zip`)) return m.rel.bytes;
      if (url.endsWith(`/engine-v${m.rel.pin.engine}/impeccable-darwin-arm64`)) return m.rel.engineBytes;
      throw new Error('404');
    },
    async adopt(app, path) { m.questions.push(`${app} ${path}`); return m.adopt; },
  };
  return { m, run: (apps: string[], check = false) => impeccable(m.deps, apps, { check }) };
}

const skill = (home: string, app: string) => readFileSync(join(home, APPS[app]!.to, 'SKILL.md'), 'utf8');

test('a fresh install puts one copy of the pinned skill in each selected app, with the verified engine and no hooks', async () => {
  const { m, run } = machine();
  const results = await run(['claude', 'codex', 'antigravity']);
  assert.ok(results.every((result) => result.ok), results.map((result) => result.line).join('\n'));
  assert.match(results[0]!.line, /^impeccable \(claude\): installed skill 4\.13\.16 with engine 0\.1\.51 at ~\/\.claude\/skills\/impeccable/);
  assert.match(skill(m.home, 'claude'), /version: 4\.13\.16/);
  assert.match(skill(m.home, 'codex'), /version: 4\.13\.16/);
  assert.match(skill(m.home, 'antigravity'), /version: 4\.13\.16/);
  assert.ok(existsSync(join(m.home, '.gemini/config/skills/impeccable/scripts/impeccable')));
  assert.deepEqual(readFileSync(join(m.home, '.impeccable/bin/0.1.51/impeccable')), ENGINE);
  assert.equal(readFileSync(join(m.home, '.impeccable/bin/0.1.51/impeccable.verified'), 'utf8'), `${sha(ENGINE)} ${ENGINE.length}\n`);
  // Only skill folders, Factory's state and the engine cache: no hooks, settings, subagents or other agents' copies.
  assert.deepEqual(readdirSync(join(m.home, '.claude')), ['skills']);
  assert.deepEqual(readdirSync(join(m.home, '.claude/skills')), ['impeccable']);
  assert.deepEqual(readdirSync(join(m.home, '.agents/skills')), ['impeccable']);
  assert.deepEqual(readdirSync(join(m.home, '.gemini')), ['config']);
  assert.deepEqual(readdirSync(m.home).sort(), ['.agents', '.claude', '.gemini', '.impeccable', '.local']);
});

test('a repeat run reports each copy current, works offline from the verified cache, and leaves unselected apps alone', async () => {
  const { m, run } = machine();
  await run(['claude']);
  m.offline = true;
  const results = await run(['claude']);
  assert.deepEqual(results, [{ ok: true, line: 'impeccable (claude): current. skill 4.13.16 with engine 0.1.51 at ~/.claude/skills/impeccable.' }]);
  assert.equal(m.downloads.length, 2, 'only the first run downloads the bundle and the engine');
  assert.ok(!existsSync(join(m.home, '.agents')));
  assert.ok(!existsSync(join(m.home, '.gemini')));
});

test('a managed copy upgrades to a new pinned pair, and the engine follows', async () => {
  const { m, run } = machine();
  await run(['codex']);
  m.rel = release('4.14.0', '0.2.0', { engineBytes: Buffer.from('engine 0.2.0') });
  const results = await run(['codex']);
  assert.deepEqual(results.map((result) => result.line), ['impeccable (codex): updated ~/.agents/skills/impeccable from skill 4.13.16 to skill 4.14.0 with engine 0.2.0.']);
  assert.match(skill(m.home, 'codex'), /version: 4\.14\.0/);
  assert.equal(readFileSync(join(m.home, '.impeccable/bin/0.2.0/impeccable'), 'utf8'), 'engine 0.2.0');
  assert.deepEqual(readdirSync(join(m.home, '.agents/skills')), ['impeccable'], 'no staging folders are left behind');
});

test('a matching copy Factory did not install is adopted only with consent', async () => {
  const { m, run } = machine();
  await run(['claude']);
  rmSync(join(m.home, '.local/state/factory/impeccable.json'));
  let results = await run(['claude']);
  assert.deepEqual(m.questions, ['claude ~/.claude/skills/impeccable']);
  assert.deepEqual(results, [{ ok: true, line: 'impeccable (claude): left ~/.claude/skills/impeccable as is, unmanaged. Rerun npm run setup and accept to let Factory manage it.' }]);
  m.rel = release('4.14.0');
  results = await run(['claude']);
  assert.match(results[0]!.line, /^impeccable \(claude\): conflict\. ~\/\.claude\/skills\/impeccable holds Impeccable 4\.13\.16 that Factory didn't install/);
  assert.match(skill(m.home, 'claude'), /version: 4\.13\.16/, 'a refused copy is never upgraded');

  m.rel = release('4.13.16');
  m.adopt = true;
  results = await run(['claude']);
  assert.match(results[0]!.line, /^impeccable \(claude\): adopted ~\/\.claude\/skills\/impeccable/);
  m.rel = release('4.14.0');
  results = await run(['claude']);
  assert.match(results[0]!.line, /updated .* to skill 4\.14\.0/);
});

test('a modified managed copy or another version is kept as is with recovery steps, and other apps still install', async () => {
  const { m, run } = machine();
  await run(['claude']);
  writeFileSync(join(m.home, '.claude/skills/impeccable/SKILL.md'), 'my edits');
  mkdirSync(join(m.home, '.gemini/config/skills/impeccable'), { recursive: true });
  writeFileSync(join(m.home, '.gemini/config/skills/impeccable/SKILL.md'), '---\nversion: 3.0.0\n---\n');
  const results = await run(['claude', 'codex', 'antigravity']);
  assert.deepEqual(results.map((result) => result.ok), [false, true, false]);
  assert.equal(results[0]!.line, 'impeccable (claude): conflict. ~/.claude/skills/impeccable changed since Factory installed skill 4.13.16, so Factory left it untouched. To hand it to Factory, move it aside with mv ~/.claude/skills/impeccable ~/impeccable-claude-backup, then rerun npm run setup.');
  assert.match(results[2]!.line, /holds Impeccable 3\.0\.0 that Factory didn't install/);
  assert.equal(skill(m.home, 'claude'), 'my edits');
  assert.match(skill(m.home, 'antigravity'), /version: 3\.0\.0/);
  assert.match(skill(m.home, 'codex'), /version: 4\.13\.16/);
});

test('an unverifiable pair fails every selected app and changes nothing', async () => {
  for (const [name, spoil] of [
    ['tampered bundle', (m: ReturnType<typeof machine>['m']) => { m.rel = { ...m.rel, bytes: Buffer.concat([m.rel.bytes, Buffer.from('x')]) }; }],
    ['tampered engine', (m: ReturnType<typeof machine>['m']) => { m.rel = { ...m.rel, engineBytes: Buffer.from('evil') }; }],
    ['offline', (m: ReturnType<typeof machine>['m']) => { m.offline = true; }],
    ['engine drift', (m: ReturnType<typeof machine>['m']) => { m.rel = { ...m.rel, pin: { ...m.rel.pin, engine: '0.1.52' } }; }],
  ] as const) {
    const { m, run } = machine();
    spoil(m);
    const results = await run(['claude', 'codex']);
    assert.deepEqual(results.map((result) => result.ok), [false, false], name);
    assert.match(results[1]!.line, /^impeccable \(codex\): failed\. .*\. Nothing was changed\.$/, name);
    assert.deepEqual(readdirSync(m.home).filter((entry) => entry !== '.local'), [], name);
  }
});

test('a check reports what a run would do without writing anything', async () => {
  const { m, run } = machine();
  await run(['claude']);
  m.rel = release('4.14.0');
  const results = await run(['claude', 'codex'], true);
  assert.deepEqual(results.map((result) => result.line), [
    'impeccable (claude): update. Factory would update ~/.claude/skills/impeccable from skill 4.13.16 to skill 4.14.0 with engine 0.1.51.',
    'impeccable (codex): install. ~/.agents/skills/impeccable has no Impeccable; Factory would install skill 4.14.0 with engine 0.1.51.',
  ]);
  assert.match(skill(m.home, 'claude'), /version: 4\.13\.16/);
  assert.ok(!existsSync(join(m.home, '.agents')));
  assert.deepEqual(m.questions, []);
});

test('an unreadable copy fails only its own app, and an unreadable record fails every app without changes', async () => {
  const { m, run } = machine();
  await run(['claude']);
  chmodSync(join(m.home, '.claude/skills/impeccable/SKILL.md'), 0o000);
  let results = await run(['claude', 'codex']);
  assert.deepEqual(results.map((result) => result.ok), [false, true]);
  assert.match(results[0]!.line, /^impeccable \(claude\): failed\. EACCES/);
  assert.match(skill(m.home, 'codex'), /version: 4\.13\.16/);

  writeFileSync(join(m.home, '.local/state/factory/impeccable.json'), '{}');
  results = await run(['antigravity']);
  assert.match(results[0]!.line, /^impeccable \(antigravity\): failed\. Factory's record .* is unreadable\. Nothing was changed\.$/);
  assert.ok(!existsSync(join(m.home, '.gemini')));
});

test('a swap that fails midway puts the old copy back, and a copy left aside by an interrupted run is restored', async () => {
  const { m, run } = machine();
  await run(['claude']);
  m.rel = release('4.14.0');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).endsWith('.impeccable.factory-stage')) throw new Error('EIO simulated');
    return rename(from, to);
  };
  syncBuiltinESMExports();
  let results;
  try { results = await run(['claude']); } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.match(results[0]!.line, /^impeccable \(claude\): failed\. EIO simulated/);
  assert.match(skill(m.home, 'claude'), /version: 4\.13\.16/);
  assert.deepEqual(readdirSync(join(m.home, '.claude/skills')), ['impeccable']);

  renameSync(join(m.home, '.claude/skills/impeccable'), join(m.home, '.claude/skills/.impeccable.factory-old'));
  results = await run(['claude']);
  assert.match(results[0]!.line, /^impeccable \(claude\): updated ~\/\.claude\/skills\/impeccable from skill 4\.13\.16 to skill 4\.14\.0/);
  assert.deepEqual(readdirSync(join(m.home, '.claude/skills')), ['impeccable']);
});

test('a link to a missing folder is a conflict, not an install', async () => {
  const { m, run } = machine();
  mkdirSync(join(m.home, '.claude/skills'), { recursive: true });
  symlinkSync(join(m.home, 'gone'), join(m.home, '.claude/skills/impeccable'));
  const results = await run(['claude'], true);
  assert.match(results[0]!.line, /^impeccable \(claude\): conflict\. ~\/\.claude\/skills\/impeccable isn't a folder Factory installed/);
});
