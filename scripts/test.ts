// The full check: every test in the repo. Run `npm test` from the root before every push; CI runs the same.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';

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
  ['conventions', ['node', '--test', 'scripts/conventions.test.ts']],
  ['launchd install', ['sh', 'packages/hopper/runner/launchd/install.test.sh'], mac ? undefined : 'needs macOS'],
  ['menu bar status', ['sh', 'packages/hopper/menubar/check.sh'], mac && has('swiftc') ? undefined : 'needs macOS and swiftc'],
  ['shellcheck', ['sh', '-c', 'git ls-files -z "*.sh" scripts/setup skills/do-repo-setup/dev-port | xargs -0 shellcheck'], has('shellcheck') ? undefined : 'needs shellcheck'],
  ['actionlint', ['actionlint', '.github/workflows/factory-verifier.yml', '.github/workflows/autopilot.yml', '.github/workflows/autopilot-pr.yml', 'packages/verifier/factory-verifier.yml', 'packages/verifier/autopilot.yml', 'packages/verifier/autopilot-pr.yml'], has('actionlint') ? undefined : 'needs actionlint'],
];

const failed: string[] = [];
for (const [name, [cmd, ...args], skip] of suites) {
  if (skip) { console.log(`\n== ${name}: skipped, ${skip}`); continue; }
  console.log(`\n== ${name}`);
  if (spawnSync(cmd, args, { cwd: root, stdio: 'inherit' }).status !== 0) failed.push(name);
}
console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nAll checks passed.');
process.exit(failed.length ? 1 : 0);
