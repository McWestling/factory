// Runs a copy of scripts/test.ts against stub tools, so no real suite runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// More than a pipe or spawnSync buffers by default, on both streams, with the verdict last.
const noisy = `#!/bin/sh
[ "$1" = -c ] && case "$2" in "import sys"*|"command -v"*) exit 0;; esac
echo "first line of $*"
/usr/bin/awk 'BEGIN { for (i = 0; i < 40000; i++) print "noise noise noise noise noise noise" }'
echo "error from $*" >&2
echo "last line of $*"
case "$*" in *"$FAIL_ON"*) [ -n "$THEN" ] && eval "$THEN"; exit 1;; esac
`;

function run(failOn: string, env: NodeJS.ProcessEnv = {}, stdout: 'pipe' | 'ignore' = 'pipe') {
  const root = mkdtempSync(join(tmpdir(), 'factory-test-runner-'));
  try {
    const bin = join(root, 'bin');
    for (const dir of ['bin', 'tmp', 'scripts', 'packages/hopper/node_modules/.bin']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'packages/hopper/node_modules/.bin/tsc'), '');
    copyFileSync(join(import.meta.dirname, 'test.ts'), join(root, 'scripts/test.ts'));
    for (const tool of ['npm', 'node', 'python', 'sh', 'actionlint']) writeFileSync(join(bin, tool), noisy, { mode: 0o755 });
    const result = spawnSync(process.execPath, [join(root, 'scripts/test.ts')], {
      env: { PATH: `${bin}:/usr/bin:/bin`, PYTHON: join(bin, 'python'), TMPDIR: join(root, 'tmp'), FAIL_ON: failOn, ...env },
      encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', stdout, 'pipe'],
    });
    return { ...result, out: result.stdout + result.stderr, leftovers: readdirSync(join(root, 'tmp')) };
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

test('a failing log too big for one string still prints', () => {
  // dd seeks, so the log is 600 MB long but takes up almost no disk.
  const { status, stderr } = run('adopt.test.py', { THEN: 'dd if=/dev/zero bs=1048576 count=1 seek=600 2>/dev/null' }, 'ignore');
  assert.equal(stderr, '');
  assert.equal(status, 1);
});

test('an interrupted run leaves no log behind', () => {
  const { signal, leftovers } = run('adopt.test.py', { THEN: 'kill -INT $PPID' });
  assert.equal(signal, 'SIGINT');
  assert.deepEqual(leftovers, []);
});

test('hosted CI logs keep the output of passing suites', () => {
  const { status, out } = run('nothing fails', { GITHUB_ACTIONS: 'true' });
  assert.equal(status, 0);
  assert.match(out, /^last line of .*adopt\.test\.py$/m);
});
