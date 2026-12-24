import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { upload, type Exec } from './upload.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ENV = { FACTORY_EVIDENCE_BUCKET: 'evidence', FACTORY_EVIDENCE_URL: 'https://evidence.example.com/' };

function pngs(...names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'upload-'));
  return names.map((name) => { const file = join(dir, name); writeFileSync(file, 'png'); return file; });
}

/** Answers git like a clean checkout of mcwestling/factory at SHA, and records every other command. */
function fakeExec(options: { status?: string; failPut?: boolean; root?: string } = {}) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'upload-root-'));
  const cwds: (string | undefined)[] = [];
  const calls: string[][] = [];
  const exec: Exec = (cmd, args, cwd) => {
    const line = [cmd, ...args].join(' ');
    if (line === 'git remote get-url origin') return { status: 0, stdout: 'git@github.com:mcwestling/factory.git\n', stderr: '' };
    if (line === 'git rev-parse HEAD') return { status: 0, stdout: `${SHA}\n`, stderr: '' };
    if (line === 'git status --porcelain') return { status: 0, stdout: options.status ?? '', stderr: '' };
    if (line === 'git rev-parse --show-toplevel') return { status: 0, stdout: `${root}\n`, stderr: '' };
    calls.push([cmd, ...args]);
    cwds.push(cwd);
    return options.failPut ? { status: 1, stdout: '', stderr: 'Not logged in' } : { status: 0, stdout: '', stderr: '' };
  };
  return { exec, calls, cwds };
}

test('uploads each file under <repo>/<issue>/pr-<n>/<sha>/ with Wrangler and returns the dated Evidence Markdown', () => {
  const [absences, menu] = pngs('absences.png', 'menu.png');
  const { exec, calls } = fakeExec();
  const markdown = upload(['--issue', 'ABC-12', '--pr', '34', '--page', '/absences', '--as', 'alice', absences, menu], { env: ENV, exec, today: '2026-12-09' });

  const key = `mcwestling/factory/ABC-12/pr-34/${SHA}`;
  assert.deepEqual(calls, [
    ['npx', '--yes', 'wrangler', 'r2', 'object', 'put', `evidence/${key}/absences.png`, '--file', absences, '--content-type', 'image/png', '--remote'],
    ['npx', '--yes', 'wrangler', 'r2', 'object', 'put', `evidence/${key}/menu.png`, '--file', menu, '--content-type', 'image/png', '--remote'],
  ]);
  assert.equal(markdown, [
    '2026-12-09 — Evidence: screenshots at 0123456',
    '',
    '**absences.png** · `/absences` as alice',
    `![absences.png](https://evidence.example.com/${key}/absences.png)`,
    '',
    '**menu.png**',
    `![menu.png](https://evidence.example.com/${key}/menu.png)`,
    '',
  ].join('\n'));
});

test('with a variable unset, uploads nothing and says screenshots are off and which variable is missing', () => {
  const [file] = pngs('a.png');
  const { exec, calls } = fakeExec();
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2', file], { env: { FACTORY_EVIDENCE_BUCKET: 'evidence' }, exec }),
    { message: 'Screenshots are off: FACTORY_EVIDENCE_URL is not set.' });
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2', file], { env: { FACTORY_EVIDENCE_URL: 'https://x' }, exec }),
    { message: 'Screenshots are off: FACTORY_EVIDENCE_BUCKET is not set.' });
  assert.deepEqual(calls, []);
});

test('with a dirty tree, uploads nothing and says the path names a commit', () => {
  const [file] = pngs('a.png');
  const { exec, calls } = fakeExec({ status: ' M src/app.ts\n' });
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2', file], { env: ENV, exec }), /uncommitted changes/);
  assert.deepEqual(calls, []);
});

test('a failed upload throws with Wrangler\'s error and returns no Markdown', () => {
  const [a, b] = pngs('a.png', 'b.png');
  const { exec, calls } = fakeExec({ failPut: true });
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2', a, b], { env: ENV, exec }), /a\.png: upload failed[\s\S]*Not logged in/);
  assert.equal(calls.length, 1);
});

test('rejects a file that is not a PNG, two files with one name, and a bad issue or PR number', () => {
  const { exec } = fakeExec();
  const [png, txt] = pngs('a.png', 'a.txt');
  const [again] = pngs('a.png');
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2', txt], { env: ENV, exec }), /a\.txt: not a \.png file/);
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2', png, again], { env: ENV, exec }), /two files named a\.png/);
  assert.throws(() => upload(['--issue', 'nope', '--pr', '2', png], { env: ENV, exec }), /--issue/);
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', 'x', png], { env: ENV, exec }), /--pr/);
  assert.throws(() => upload(['--issue', 'ABC-1', '--pr', '2'], { env: ENV, exec }), /usage/);
});

/** Writes an executable `sh` script, creating its folder. */
function script(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test('from a monorepo root, runs the wrangler installed only in apps/web, under the Node running upload.ts', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'upload-repo-')));
  const outside = mkdtempSync(join(tmpdir(), 'upload-bin-'));
  const log = join(outside, 'log.json');
  // Like pnpm's shim: a shell script that runs whichever `node` is first on PATH.
  const record = 'require("fs").writeFileSync(process.env.LOG, JSON.stringify({ node: process.execPath, args: process.argv.slice(1) }))';
  script(join(root, 'apps/web/node_modules/.bin/wrangler'), `exec node -e '${record}' -- "$@"`);
  // The shell's own Node and npx are the wrong ones here.
  script(join(outside, 'node'), 'echo wrong node >&2; exit 1');
  script(join(outside, 'npx'), 'echo EBADDEVENGINES >&2; exit 1');
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/mcwestling/factory.git');
  git('add', '.');
  git('commit', '-qm', 'init');

  const [file] = pngs('a.png');
  const r = spawnSync(process.execPath, [join(import.meta.dirname, 'upload.ts'), '--issue', 'ABC-1', '--pr', '2', file], {
    cwd: root, encoding: 'utf8', env: { ...process.env, ...ENV, LOG: log, PATH: `${outside}${delimiter}${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  const ran = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(realpathSync(ran.node), realpathSync(process.execPath));
  assert.deepEqual(ran.args.slice(0, 3), ['r2', 'object', 'put']);
});

test('prefers the root wrangler, then a workspace package\'s, then the one on PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'upload-root-'));
  const bin = mkdtempSync(join(tmpdir(), 'upload-bin-'));
  const [file] = pngs('a.png');
  const used = () => {
    const { exec, calls, cwds } = fakeExec({ root });
    upload(['--issue', 'ABC-1', '--pr', '2', file], { env: { ...ENV, PATH: `/nowhere${delimiter}${bin}` }, exec });
    assert.equal(calls[0][1], 'r2');
    assert.deepEqual(cwds, [undefined]); // stays in the repo, so Wrangler still reads its config
    return calls[0][0];
  };
  const onPath = script(join(bin, 'wrangler'), '');
  script(join(root, 'node_modules/other/node_modules/.bin/wrangler'), ''); // another package's own copy, not the repo's
  assert.equal(used(), onPath);
  const inPackage = script(join(root, 'packages/api/node_modules/.bin/wrangler'), '');
  assert.equal(used(), inPackage);
  const atRoot = script(join(root, 'node_modules/.bin/wrangler'), '');
  assert.equal(used(), atRoot);
});

test('skips a wrangler that is a folder or not executable', () => {
  const [folder, plain, good] = ['folder', 'plain', 'good'].map((name) => mkdtempSync(join(tmpdir(), `upload-${name}-`)));
  mkdirSync(join(folder, 'wrangler'));
  writeFileSync(join(plain, 'wrangler'), '');
  const wrangler = script(join(good, 'wrangler'), '');
  const [file] = pngs('a.png');
  const { exec, calls } = fakeExec();
  upload(['--issue', 'ABC-1', '--pr', '2', file], { env: { ...ENV, PATH: [folder, plain, good].join(delimiter) }, exec });
  assert.equal(calls[0][0], wrangler);
});

test('with no wrangler installed, falls back to npx from the home folder, never a shared temp folder, and still finds a relative file', () => {
  const [file] = pngs('a.png');
  const { exec, calls, cwds } = fakeExec();
  upload(['--issue', 'ABC-1', '--pr', '2', relative(process.cwd(), file)], { env: ENV, exec });
  assert.deepEqual(calls[0].slice(0, 4), ['npx', '--yes', 'wrangler', 'r2']);
  assert.equal(calls[0][calls[0].indexOf('--file') + 1], file);
  assert.deepEqual(cwds, [homedir()]); // npx would run a wrangler planted in or above a shared /tmp
});
