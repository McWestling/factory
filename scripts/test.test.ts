// Runs a copy of scripts/test.ts against stub tools, so no real suite runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// More than a pipe or spawnSync buffers by default, on both streams, with the verdict last.
const noisy = `#!/bin/sh
[ "$1" = -c ] && case "$2" in "import sys"*|"command -v"*) exit 0;; esac
echo "first line of $*"
/usr/bin/awk 'BEGIN { for (i = 0; i < 40000; i++) print "noise noise noise noise noise noise" }'
echo "error from $*" >&2
echo "last line of $*"
case "$*" in *"$FAIL_ON"*) exit 1;; esac
`;

function run(failOn: string, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factory-test-runner-'));
  try {
    const bin = join(root, 'bin');
    for (const dir of ['bin', 'scripts', 'packages/hopper/node_modules/.bin']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'packages/hopper/node_modules/.bin/tsc'), '');
    copyFileSync(join(import.meta.dirname, 'test.ts'), join(root, 'scripts/test.ts'));
    for (const tool of ['npm', 'node', 'python', 'sh', 'actionlint']) writeFileSync(join(bin, tool), noisy, { mode: 0o755 });
    const result = spawnSync(process.execPath, [join(root, 'scripts/test.ts')], {
      env: { PATH: bin, PYTHON: join(bin, 'python'), TMPDIR: tmpdir(), FAIL_ON: failOn, ...env }, encoding: 'utf8', maxBuffer: 1 << 28,
    });
    return { status: result.status, out: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a passing run prints one line per suite, then the summary', () => {
  const { status, out } = run('nothing fails');
  const lines = out.trimEnd().split('\n');
  assert.equal(status, 0);
  assert.equal(lines.pop(), 'All checks passed.');
  assert.ok(lines.length > 10, out.slice(0, 2000));
  for (const line of lines) assert.match(line, /^== \S/);
  if (process.platform !== 'darwin') assert.ok(lines.includes('== launchd install: skipped, needs macOS'));
});

test('a failing suite prints everything it wrote, in order, and only that suite does', () => {
  const { status, out } = run('adopt.test.py');
  const lines = out.trimEnd().split('\n');
  const start = lines.indexOf('== do-repo-setup adopt');
  assert.equal(status, 1);
  assert.match(lines[start + 1], /^first line of .*adopt\.test\.py$/);
  assert.match(lines[start + 40002], /^error from .*adopt\.test\.py$/);
  assert.match(lines[start + 40003], /^last line of .*adopt\.test\.py$/);
  assert.equal(lines.filter((line) => line.startsWith('first line of')).length, 1);
  assert.equal(lines.at(-1), 'Failed: do-repo-setup adopt');
});

test('hosted CI logs keep the output of passing suites', () => {
  const { status, out } = run('nothing fails', { GITHUB_ACTIONS: 'true' });
  assert.equal(status, 0);
  assert.match(out, /^last line of .*adopt\.test\.py$/m);
});
