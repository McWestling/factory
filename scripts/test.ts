// The full check: every test in the repo. Run `npm test` from the root before every push; CI runs the same.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

const root = `${import.meta.dirname}/..`;
const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
if (!existsSync(`${root}/packages/hopper/node_modules/.bin/tsc`)) {
  console.error('Missing dependencies: run scripts/setup first.');
  process.exit(1);
}
// The Verifier tests need Python 3.11+, and macOS's own python3 is older: take the first new enough one.
const recent = (bin: string) => spawnSync(bin, ['-c', 'import sys; sys.exit(sys.version_info < (3, 11))']).status === 0;
const candidates = [process.env.PYTHON ?? 'python3', 'python3.15', 'python3.14', 'python3.13', 'python3.12', 'python3.11', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'];
const python = candidates.find(recent);
if (!python) {
  console.error(`No Python 3.11 or newer found (tried ${candidates.join(', ')}). Install one, or point PYTHON at it.`);
  process.exit(1);
}
process.env.PYTHON = python; // the conventions test reads it too

const mac = platform() === 'darwin';
const suites: [string, string[], string?][] = [
  ['hopper, setup, verifier screenshots', ['npm', 'test', '--prefix', 'packages/hopper']],
  ['verifier (python)', [python, 'packages/verifier/factory-verifier.test.py']],
  ['verifier (node)', ['node', '--test', 'packages/verifier/autopilot.test.mjs']],
  ['do-repo-setup adopt', [python, 'skills/do-repo-setup/adopt.test.py']],
  ['do-repo-setup vendor', [python, 'skills/do-repo-setup/vendor.test.py']],
  ['do-repo-setup check-skills', ['node', '--test', 'skills/do-repo-setup/check-skills.test.ts']],
  ['do-repo-setup impeccable', ['node', '--test', 'skills/do-repo-setup/impeccable.test.ts', 'skills/do-repo-setup/impeccable-hooks.test.ts']],
  ['do-repo-setup dev-port', ['sh', 'skills/do-repo-setup/dev-port.test.sh']],
  ['do-factory-fridays', ['node', '--test', 'skills/do-factory-fridays/transcripts.test.ts', 'skills/do-factory-fridays/actions.test.ts']],
  ['conventions', ['node', '--test', 'scripts/conventions.test.ts', 'scripts/test.test.ts']],
  ['launchd install', ['sh', 'packages/hopper/runner/launchd/install.test.sh'], mac ? undefined : 'needs macOS'],
  ['menu bar status', ['sh', 'packages/hopper/menubar/check.sh'], mac && has('swiftc') ? undefined : 'needs macOS and swiftc'],
  ['shellcheck', ['sh', '-c', 'git ls-files -z "*.sh" scripts/setup skills/do-repo-setup/dev-port | xargs -0 shellcheck'], has('shellcheck') ? undefined : 'needs shellcheck'],
  ['actionlint', ['actionlint', '.github/workflows/factory-verifier.yml', '.github/workflows/autopilot.yml', '.github/workflows/autopilot-pr.yml', 'packages/verifier/factory-verifier.yml', 'packages/verifier/autopilot.yml', 'packages/verifier/autopilot-pr.yml'], has('actionlint') ? undefined : 'needs actionlint'],
];

// A passing suite prints only its name; a failing one prints everything it wrote. Hosted CI logs keep it all.
const quiet = !process.env.GITHUB_ACTIONS;
// A file keeps stdout and stderr in order and has no size limit. It is unlinked while open, so an interrupted run leaves nothing.
function openLog() {
  const dir = mkdtempSync(join(tmpdir(), 'factory-test-'));
  const log = join(dir, 'suite.log');
  const fds = { write: openSync(log, 'w'), read: openSync(log, 'r') };
  rmSync(dir, { recursive: true });
  return fds;
}
const failed: string[] = [];
for (const [name, [cmd, ...args], skip] of suites) {
  if (skip) { console.log(`== ${name}: skipped, ${skip}`); continue; }
  console.log(`== ${name}`);
  const log = quiet ? openLog() : undefined;
  const out = log?.write ?? 'inherit';
  const passed = spawnSync(cmd, args, { cwd: root, stdio: ['inherit', out, out] }).status === 0;
  if (!passed) failed.push(name);
  if (!log) continue;
  if (!passed) {
    spawnSync('cat', { stdio: [log.read, 'inherit', 'inherit'] });
    console.log();
  }
  closeSync(log.write);
  closeSync(log.read);
}
console.log(failed.length ? `Failed: ${failed.join(', ')}` : 'All checks passed.');
process.exitCode = failed.length ? 1 : 0; // process.exit() would cut off output still being written to a pipe
