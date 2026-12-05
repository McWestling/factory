// The full check: every test in the repo. Run `npm test` from the root before every push; CI runs the same.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';

const root = `${import.meta.dirname}/..`;
const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const python = process.env.PYTHON ?? 'python3';

if (!existsSync(`${root}/packages/hopper/node_modules/.bin/tsc`)) {
  console.error('Missing dependencies: run scripts/setup first.');
  process.exit(1);
}
const [major, minor] = execFileSync(python, ['-c', 'import sys; print(*sys.version_info[:2])'], { encoding: 'utf8' }).trim().split(' ').map(Number);
if (major < 3 || (major === 3 && minor < 11)) {
  console.error(`${python} is ${major}.${minor}; the Verifier tests need 3.11 or newer. Point PYTHON at one, e.g. PYTHON=/opt/homebrew/bin/python3 npm test.`);
  process.exit(1);
}

const mac = platform() === 'darwin';
const suites: [string, string[], string?][] = [
  ['hopper, setup, screenshots', ['npm', 'test', '--prefix', 'packages/hopper']],
  ['verifier (python)', [python, 'packages/verifier/factory-verifier.test.py']],
  ['verifier (node)', ['node', '--test', 'packages/verifier/autopilot.test.mjs']],
  ['do-repo-setup adopt', [python, 'skills/do-repo-setup/adopt.test.py']],
  ['do-repo-setup check-skills', ['node', '--test', 'skills/do-repo-setup/check-skills.test.ts']],
  ['do-repo-setup dev-port', ['sh', 'skills/do-repo-setup/dev-port.test.sh']],
  ['conventions', ['node', '--test', 'scripts/conventions.test.ts']],
  ['launchd install', ['sh', 'packages/hopper/runner/launchd/install.test.sh'], mac ? undefined : 'needs macOS'],
  ['menu bar status', ['sh', 'packages/hopper/menubar/check.sh'], mac && has('swiftc') ? undefined : 'needs macOS and swiftc'],
  ['shellcheck', ['sh', '-c', 'git ls-files -z "*.sh" scripts/setup skills/do-repo-setup/dev-port | xargs -0 shellcheck'], has('shellcheck') ? undefined : 'needs shellcheck'],
  ['actionlint', ['actionlint', '.github/workflows/test.yml', 'packages/verifier/factory-verifier.yml', 'packages/verifier/autopilot.yml'], has('actionlint') ? undefined : 'needs actionlint'],
];

const failed: string[] = [];
for (const [name, [cmd, ...args], skip] of suites) {
  if (skip) { console.log(`\n== ${name}: skipped, ${skip}`); continue; }
  console.log(`\n== ${name}`);
  if (spawnSync(cmd, args, { cwd: root, stdio: 'inherit' }).status !== 0) failed.push(name);
}
console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nAll checks passed.');
process.exit(failed.length ? 1 : 0);
