import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { upload, type Exec } from './upload.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ENV = { FACTORY_EVIDENCE_BUCKET: 'evidence', FACTORY_EVIDENCE_URL: 'https://evidence.example.com/' };

function pngs(...names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'upload-'));
  return names.map((name) => { const file = join(dir, name); writeFileSync(file, 'png'); return file; });
}

/** Answers git like a clean checkout of mcwestling/factory at SHA, and records every other command. */
function fakeExec(options: { status?: string; failPut?: boolean } = {}) {
  const calls: string[][] = [];
  const exec: Exec = (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line === 'git remote get-url origin') return { status: 0, stdout: 'git@github.com:mcwestling/factory.git\n', stderr: '' };
    if (line === 'git rev-parse HEAD') return { status: 0, stdout: `${SHA}\n`, stderr: '' };
    if (line === 'git status --porcelain') return { status: 0, stdout: options.status ?? '', stderr: '' };
    calls.push([cmd, ...args]);
    return options.failPut ? { status: 1, stdout: '', stderr: 'Not logged in' } : { status: 0, stdout: '', stderr: '' };
  };
  return { exec, calls };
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
