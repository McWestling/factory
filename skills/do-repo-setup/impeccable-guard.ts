// Runs Impeccable's hook only for events in clones the person approved, with a valid .impeccable/config.json at the worktree's root.
// Every agent app calls it for every event in every repo, so anything uncertain exits 0 and runs nothing.
// Usage (from an app's hook manifest): node impeccable-guard.ts <launcher> hook
// Setup copies it into Factory's state dir; it reads the consent and copy records beside it, and imports nothing outside Node.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const stateDir = dirname(dirname(import.meta.filename));
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const object = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The paths an event touches: its files, then its working directory or workspace roots. */
function paths(event: Record<string, any>) {
  const input = object(event.tool_input) ? event.tool_input : {};
  const args = object(event.toolCall?.args) ? event.toolCall.args : {};
  const files = [input.file_path, input.path, event.file_path, args.file_path, args.Path, args.TargetFile, args.path];
  // Codex's apply_patch names its files inside the patch.
  if (typeof input.command === 'string') files.push(...input.command.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm).map((match) => match[1] ?? match[2]));
  const roots = [event.workspacePaths, event.workspace_roots].find(Array.isArray) ?? [];
  const base = typeof event.cwd === 'string' ? [event.cwd] : roots.length ? roots : [process.cwd()];
  const at = (path: unknown) => {
    if (typeof path !== 'string' || !path) throw new Error('unreadable path');
    return path.startsWith('file://') ? fileURLToPath(path) : path;
  };
  const cwd = at(base[0]);
  return [...base.map(at), ...files.filter((file) => file !== undefined).map((file) => resolve(cwd, at(file)))];
}

/** The worktree and canonical Git common directory holding a path, read with no inherited Git environment. */
function clone(path: string) {
  let dir = path;
  while (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) dir = dirname(dir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const out = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { env, encoding: 'utf8' });
  const [top, common] = out.status === 0 ? out.stdout.split('\n') : [];
  if (!top || !common) throw new Error('not in a worktree');
  return { top: realpathSync(top), common: realpathSync(common) };
}

function allowed(launcher: string, input: string) {
  const found = paths(JSON.parse(input));
  const clones = found.map(clone);
  const { top, common } = clones[0]!;
  if (clones.some((other) => other.top !== top)) return false;
  if (!object(json(join(stateDir, 'impeccable-consent.json')).clones?.[common])) return false;
  const shared = json(join(top, '.impeccable/config.json'));
  if (!object(shared) || shared.hook?.enabled === false) return false;
  const local = join(top, '.impeccable/config.local.json');
  if (existsSync(local) && (!object(json(local)) || json(local).hook?.enabled === false)) return false;
  // Only Factory's verified copy of the launcher runs.
  if (!isAbsolute(launcher)) return false;
  const record = json(join(stateDir, 'impeccable.json')).copies?.[dirname(dirname(launcher))];
  return createHash('sha256').update(readFileSync(launcher)).digest('hex') === record?.files?.['scripts/impeccable'];
}

const [launcher, verb] = process.argv.slice(2);
let input = '';
let run = false;
try {
  input = readFileSync(0, 'utf8');
  run = verb === 'hook' && allowed(launcher!, input);
} catch { /* uncertain: run nothing */ }
if (run) {
  const child = spawnSync(launcher!, [verb!], { input, stdio: ['pipe', 'inherit', 'inherit'] });
  process.exitCode = child.status ?? 1;
}
