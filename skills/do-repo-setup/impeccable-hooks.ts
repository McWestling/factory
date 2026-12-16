// Gates Impeccable's hooks on one approval per clone, shared by every agent app and linked worktree.
// Usage: node impeccable-hooks.ts <approve|revoke|status> [repo dir]   or   node impeccable-hooks.ts refresh
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { APPS, local } from './impeccable.ts';

export type HookDeps = { home: string; stateDir: string; node: string; codexHome: string; rerun: string };
type Result = { ok: boolean; line: string };
type Consent = { clones: Record<string, { approvedAt: string }> };

const GUARD_SOURCE = join(import.meta.dirname, 'impeccable-guard.ts');
/** Antigravity's named hook, under Impeccable's own name so its status reads it as wired. */
const NAME = 'impeccable';
const object = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const paths = (deps: HookDeps) => ({ guard: join(deps.stateDir, 'impeccable/hook-guard.ts'), consent: join(deps.stateDir, 'impeccable-consent.json') });
const shown = (deps: HookDeps, path: string) => path.startsWith(`${deps.home}/`) ? `~/${path.slice(deps.home.length + 1)}` : path;

function consent(deps: HookDeps): Consent {
  const path = paths(deps).consent;
  if (!existsSync(path)) return { clones: {} };
  const read = JSON.parse(readFileSync(path, 'utf8'));
  if (!object(read?.clones)) throw new Error(`Factory's Impeccable approvals at ${path} are unreadable`);
  return read;
}

function saveConsent(deps: HookDeps, value: Consent) {
  mkdirSync(deps.stateDir, { recursive: true });
  writeFileSync(paths(deps).consent, `${JSON.stringify(value, null, 2)}\n`);
}

/** The canonical Git common directory of the clone holding `dir`, shared by all its linked worktrees. */
function clone(dir: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const [top, common] = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { env, encoding: 'utf8', stdio: 'pipe' }).split('\n');
  return { top: realpathSync(top!), common: realpathSync(common!) };
}

/** Each app's user-level hook manifest, and Impeccable's hook entries for it, running `command`. */
function app(deps: HookDeps, name: string) {
  const launcher = join(deps.home, APPS[name]!.to, 'scripts/impeccable');
  const command = `[ ! -x ${quote(deps.node)} ] || [ ! -f ${quote(paths(deps).guard)} ] || ${quote(deps.node)} ${quote(paths(deps).guard)} ${quote(launcher)} hook`;
  const hook = (timeout: number, statusMessage?: string) => ({ type: 'command', command, timeout, ...(statusMessage && { statusMessage }) });
  // Factory runs on macOS only. Codex expects a Windows command too, so it gets one that names the launcher and runs nothing.
  const codex = (timeout: number, statusMessage: string) => ({ ...hook(timeout, statusMessage), commandWindows: `cmd /c rem "${launcher.replaceAll('/', '\\')}.cmd" hook` });
  if (name === 'claude') return { manifest: join(deps.home, '.claude/settings.json'), hooks: {
    SessionStart: [{ hooks: [hook(5, 'Preparing build session')] }],
    PostToolUse: [{ matcher: 'Edit|Write', hooks: [hook(5, 'Checking UI changes')] }],
    Stop: [{ hooks: [hook(30, 'Design deep pass')] }],
  } };
  if (name === 'codex') return { manifest: join(deps.codexHome, 'hooks.json'), hooks: {
    PostToolUse: [{ matcher: 'Edit|Write|apply_patch', hooks: [codex(5, 'Checking UI changes')] }],
    Stop: [{ hooks: [codex(30, 'Design deep pass')] }],
  } };
  // Antigravity runs named hooks from the folder holding hooks.json.
  return { manifest: join(deps.home, '.gemini/config/hooks.json'), named: {
    PostToolUse: [{ matcher: 'write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content', hooks: [hook(5)] }],
    Stop: [hook(30)],
  } };
}

/** Whether a command runs Impeccable's launcher, by its skills path or as `impeccable hook`. */
const launches = (command: string) => command.includes('skills/impeccable/scripts/impeccable') || /(?:^|[\s/'"])impeccable['"]?\s+hook\b/.test(command);
/** Whether a command is Impeccable's launcher alone, safe to replace: one plain path to it, then `hook`, and nothing else. An unquoted path allows only path characters, and only spaces or tabs separate words, so no newline, assignment or glob slips in. */
const upstream = (command: string) => /^[ \t]*(?:"(?:[^"$`\\]*\/)?impeccable"|'(?:[^']*\/)?impeccable'|(?:[\w.~\/-]*\/)?impeccable)[ \t]+hook[ \t]*$/.test(command);

/** Whether a manifest part runs Impeccable's launcher, counting only enabled entries and skipping Factory's own. */
function unguarded(value: unknown, guard: string): boolean {
  if (typeof value === 'string') return launches(value) && !value.includes(guard);
  if (Array.isArray(value)) return value.some((item) => unguarded(item, guard));
  if (!object(value) || value.enabled === false) return false;
  return Object.values(value).some((item) => unguarded(item, guard));
}

/** Whether a manifest part holds a hook command that is neither Factory's nor, when `launcher`, Impeccable's own. */
function foreign(value: unknown, guard: string, launcher: boolean): boolean {
  if (Array.isArray(value)) return value.some((item) => foreign(item, guard, launcher));
  return object(value) && Object.entries(value).some(([key, item]) => key === 'command'
    ? typeof item === 'string' && !item.includes(guard) && !(launcher && upstream(item))
    : foreign(item, guard, launcher));
}

/** A Claude or Codex hooks table with Factory's earlier entries taken out. */
function withoutFactory(hooks: Record<string, any>, guard: string) {
  const ours = (hook: any) => object(hook) && typeof hook.command === 'string' && hook.command.includes(guard);
  return Object.fromEntries(Object.entries(hooks).flatMap(([event, groups]) => {
    if (!Array.isArray(groups)) return [[event, groups]];
    const kept = groups.flatMap((group) => {
      if (!object(group) || !Array.isArray(group.hooks) || !group.hooks.some(ours)) return [group];
      const rest = group.hooks.filter((hook: any) => !ours(hook));
      return rest.length ? [{ ...group, hooks: rest }] : [];
    });
    return kept.length ? [[event, kept]] : [];
  }));
}

/** Registers Factory's guarded hooks in one app's manifest, keeping everything else in it. */
function register(deps: HookDeps, name: string): Result {
  const { manifest, hooks, named } = app(deps, name);
  const line = (text: string) => `impeccable hooks (${name}): ${text}`;
  const where = shown(deps, manifest);
  try {
    const before = existsSync(manifest) ? readFileSync(manifest, 'utf8') : null;
    let file: any = {};
    try { if (before !== null) file = JSON.parse(before); } catch { file = null; }
    if (!object(file) || (hooks && file.hooks !== undefined && !object(file.hooks))) {
      return { ok: false, line: line(`failed. ${where} isn't a JSON object Factory can read, so Factory left it untouched. Fix it, then rerun ${deps.rerun}.`) };
    }
    const guard = paths(deps).guard;
    if (unguarded(hooks ? file.hooks : file, guard)) {
      return { ok: false, line: line(`conflict. ${where} already runs Impeccable without Factory's clone check, so Factory left it untouched. Remove those Impeccable entries by hand, then rerun ${deps.rerun}.`) };
    }
    // A switched-off entry of Impeccable's own gets replaced; any other command in the entry is the person's.
    if (named && object(file[NAME]) && foreign(file[NAME], guard, file[NAME].enabled === false)) {
      return { ok: false, line: line(`conflict. ${where} has an "${NAME}" entry with commands Factory didn't write, so Factory left it untouched. Move those commands to another entry, then rerun ${deps.rerun}.`) };
    }
    if (hooks) {
      const kept = withoutFactory(file.hooks ?? {}, guard);
      for (const [event, groups] of Object.entries(hooks)) kept[event] = [...(kept[event] ?? []), ...groups];
      file = { ...file, hooks: kept };
    } else file = { ...file, [NAME]: named };
    const after = `${JSON.stringify(file, null, 2)}\n`;
    if (before !== null && isDeepStrictEqual(JSON.parse(before), file)) return { ok: true, line: line(`current in ${where}.`) };
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(manifest, after);
    return { ok: true, line: line(`registered in ${where}.${name === 'codex' ? ' Approve it in Codex with /hooks.' : ''} Restart the app to load it.`) };
  } catch (error) {
    return { ok: false, line: line(`failed. ${(error as Error).message}.`) };
  }
}

/** The apps with a Factory-managed Impeccable copy. */
function configured(deps: HookDeps) {
  const path = join(deps.stateDir, 'impeccable.json');
  const copies = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).copies ?? {} : {};
  return Object.keys(APPS).filter((name) => object(copies[join(deps.home, APPS[name]!.to)]));
}

/** Refreshes the guard and its entries in every configured app, once any clone is approved. Mac setup runs it. */
export function refresh(deps: HookDeps): Result[] {
  try {
    if (!Object.keys(consent(deps).clones).length) return [];
    mkdirSync(dirname(paths(deps).guard), { recursive: true });
    copyFileSync(GUARD_SOURCE, paths(deps).guard);
    return configured(deps).map((name) => register(deps, name));
  } catch (error) {
    return [{ ok: false, line: `impeccable hooks: failed. ${(error as Error).message}.` }];
  }
}

/** Approves the clone holding `dir` for every app and its linked worktrees, then registers the guard everywhere. */
export function approve(deps: HookDeps, dir: string): Result[] {
  try {
    const { common } = clone(dir);
    const value = consent(deps);
    value.clones[common] ??= { approvedAt: new Date().toISOString() };
    saveConsent(deps, value);
    return [{ ok: true, line: `impeccable hooks: approved the clone at ${shown(deps, common)} for every agent app.` }, ...refresh(deps)];
  } catch (error) {
    return [{ ok: false, line: `impeccable hooks: failed. ${(error as Error).message}.` }];
  }
}

/** Withdraws the approval for the clone holding `dir`, for every app at once. The guard stays and runs nothing there. */
export function revoke(deps: HookDeps, dir: string): Result[] {
  try {
    const { common } = clone(dir);
    const value = consent(deps);
    delete value.clones[common];
    saveConsent(deps, value);
    return [{ ok: true, line: `impeccable hooks: revoked the clone at ${shown(deps, common)} for every agent app.` }];
  } catch (error) {
    return [{ ok: false, line: `impeccable hooks: failed. ${(error as Error).message}.` }];
  }
}

/** Whether the clone holding `dir` is approved, and each configured app's registration as a check would find it. */
export function status(deps: HookDeps, dir: string): Result[] {
  try {
    const { common } = clone(dir);
    const approved = common in consent(deps).clones;
    return [{ ok: true, line: `impeccable hooks: the clone at ${shown(deps, common)} is ${approved ? 'approved' : 'not approved'}.` }];
  } catch (error) {
    return [{ ok: false, line: `impeccable hooks: failed. ${(error as Error).message}.` }];
  }
}

/** This machine's paths, with the Node running setup baked into each hook. */
export function hookDeps(rerun: string): HookDeps {
  const codex = process.env.CODEX_HOME;
  return { home: homedir(), stateDir: local(rerun, async () => false).stateDir, node: process.execPath, codexHome: codex && isAbsolute(codex) ? codex : join(homedir(), '.codex'), rerun };
}

if (process.argv[1] === import.meta.filename) {
  const [verb, dir = process.cwd()] = process.argv.slice(2);
  const run = { approve, revoke, status, refresh: (deps: HookDeps) => refresh(deps) }[verb ?? ''];
  if (!run) {
    console.error('Usage: node impeccable-hooks.ts <approve|revoke|status> [repo dir]   or   node impeccable-hooks.ts refresh');
    process.exit(2);
  }
  const results = run(hookDeps('do-repo-setup'), dir);
  for (const result of results) console.log(result.line);
  process.exitCode = results.every((result) => result.ok) ? 0 : 1;
}
