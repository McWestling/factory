import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approve, refresh, revoke, status, type HookDeps } from './impeccable-hooks.ts';
import { APPS } from './impeccable.ts';

const sha = (data: string) => createHash('sha256').update(data).digest('hex');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8' });

/** A launcher that writes its argument and the event it read beside itself, then prints feedback. */
const LAUNCHER = '#!/bin/sh\ncat > "$(dirname "$0")/ran"\necho "$1" >> "$(dirname "$0")/ran"\necho "design feedback"\nexit 2\n';

/** A disposable home with Factory-managed Impeccable copies for the given apps. */
function machine(apps: string[]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'impeccable-hooks-')));
  const deps: HookDeps = { home, stateDir: join(home, '.local/state/factory'), node: process.execPath, codexHome: join(home, '.codex'), rerun: 'npm run setup' };
  const configure = (app: string, launcher = LAUNCHER) => {
    const to = join(home, APPS[app]!.to);
    mkdirSync(join(to, 'scripts'), { recursive: true });
    writeFileSync(join(to, 'scripts/impeccable'), launcher, { mode: 0o755 });
    const path = join(deps.stateDir, 'impeccable.json');
    const records = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { copies: {} };
    records.copies[to] = { skill: '4.13.16', engine: '0.1.51', files: { 'scripts/impeccable': sha(LAUNCHER) } };
    mkdirSync(deps.stateDir, { recursive: true });
    writeFileSync(path, JSON.stringify(records));
  };
  apps.forEach((app) => configure(app));
  return { home, deps, configure };
}

/** A git repo with Impeccable's shared config, as Factory repos commit it. */
function repo(home: string, name = 'app', config: string | null = '{"hook":{"enabled":true}}') {
  const dir = join(home, name);
  mkdirSync(join(dir, '.impeccable'), { recursive: true });
  git(home, 'init', '-q', dir);
  if (config !== null) writeFileSync(join(dir, '.impeccable/config.json'), config);
  writeFileSync(join(dir, 'page.css'), 'a {}');
  return dir;
}

const manifest = (home: string, path: string) => JSON.parse(readFileSync(join(home, path), 'utf8'));
const MANIFESTS: Record<string, string> = { claude: '.claude/settings.json', codex: '.codex/hooks.json', antigravity: '.gemini/config/hooks.json' };

/** Every hook command an app's manifest registers for an event. */
function commands(home: string, app: string, event: string): string[] {
  const file = manifest(home, MANIFESTS[app]!);
  if (app === 'antigravity') return Object.values(file).flatMap((named: any) => (named[event] ?? []).flatMap((entry: any) => entry.hooks ?? [entry]).map((hook: any) => hook.command));
  return (file.hooks?.[event] ?? []).flatMap((group: any) => group.hooks.map((hook: any) => hook.command));
}

/** Runs an app's registered PostToolUse command the way the app does, from `cwd`, with `event` on stdin. */
function fire(home: string, app: string, event: object, cwd = home) {
  const [command] = commands(home, app, 'PostToolUse');
  assert.ok(command, `${app} has a PostToolUse hook`);
  const ran = join(home, APPS[app]!.to, 'scripts/ran');
  const result = spawnSync('sh', ['-c', command], { cwd, input: JSON.stringify(event), encoding: 'utf8' });
  const invoked = existsSync(ran) ? readFileSync(ran, 'utf8') : null;
  if (invoked) execFileSync('rm', [ran]);
  return { status: result.status, stdout: result.stdout, invoked };
}

test('approving a clone registers the guard in Claude, keeps other settings, and runs the launcher there with the event and its feedback', () => {
  const { home, deps } = machine(['claude']);
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
  const dir = repo(home);
  const results = approve(deps, dir);
  assert.ok(results.every((result) => result.ok), results.map((result) => result.line).join('\n'));
  const settings = manifest(home, '.claude/settings.json');
  assert.equal(settings.model, 'opus');
  assert.deepEqual(commands(home, 'claude', 'Stop')[0], 'say done');
  assert.equal(commands(home, 'claude', 'SessionStart').length, 1);
  assert.equal(settings.hooks.PostToolUse[0].matcher, 'Edit|Write');

  const event = { hook_event_name: 'PostToolUse', cwd: dir, tool_name: 'Write', tool_input: { file_path: join(dir, 'page.css') } };
  const fired = fire(home, 'claude', event);
  assert.equal(fired.status, 2, 'the launcher\'s exit code reaches the app');
  assert.equal(fired.stdout, 'design feedback\n');
  assert.equal(fired.invoked, `${JSON.stringify(event)}hook\n`);
});

test('Codex and Antigravity get guarded entries in their own shapes, and each fires for its own event format', () => {
  const { home, deps } = machine(['codex', 'antigravity']);
  const dir = repo(home);
  approve(deps, dir);
  assert.equal(manifest(home, '.codex/hooks.json').hooks.PostToolUse[0].matcher, 'Edit|Write|apply_patch');
  assert.equal(commands(home, 'codex', 'Stop').length, 1);
  assert.equal(commands(home, 'antigravity', 'Stop').length, 1);
  assert.ok(!existsSync(join(home, '.claude')), 'an app with no Factory copy gets nothing');

  const patch = { hook_event_name: 'PostToolUse', cwd: dir, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: page.css\n@@\n-a {}\n+b {}\n*** End Patch\n' } };
  assert.equal(fire(home, 'codex', patch).invoked, `${JSON.stringify(patch)}hook\n`);
  // Antigravity runs hooks from ~/.gemini/config and names the workspace in the event.
  const edit = { conversationId: 'c1', workspacePaths: [`file://${dir}`], toolCall: { name: 'write_to_file', args: { TargetFile: join(dir, 'page.css') } } };
  assert.equal(fire(home, 'antigravity', edit, join(home, '.gemini/config')).invoked, `${JSON.stringify(edit)}hook\n`);
});

test('the guard runs nothing outside an approved clone with a valid config, or when hooks are disabled', () => {
  const { home, deps } = machine(['claude']);
  const dir = repo(home);
  approve(deps, dir);
  const event = (cwd: string, file = join(cwd, 'page.css')) => ({ hook_event_name: 'PostToolUse', cwd, tool_name: 'Edit', tool_input: { file_path: file } });
  const silent = (label: string, cwd: string, file?: string) => {
    const fired = fire(home, 'claude', event(cwd, file));
    assert.deepEqual([fired.invoked, fired.status, fired.stdout], [null, 0, ''], label);
  };
  silent('an unrelated repo', repo(home, 'unrelated'));
  silent('a separate clone of the same project', (git(home, 'clone', '-q', dir, join(home, 'copy')), join(home, 'copy')));
  silent('no repo at all', home, join(home, 'notes.css'));
  silent('a file in another repo', dir, join(home, 'unrelated/page.css'));
  silent('a missing config', repo(home, 'bare', null));
  symlinkSync(join(home, 'unrelated/page.css'), join(dir, 'linked.css'));
  silent('a link in the clone to a file in another repo', dir, join(dir, 'linked.css'));
  symlinkSync(join(home, 'gone.css'), join(dir, 'dangling.css'));
  silent('a dangling link', dir, join(dir, 'dangling.css'));

  const quiet = (label: string, payload: unknown) => {
    const fired = fire(home, 'claude', payload as object, dir);
    assert.deepEqual([fired.invoked, fired.status], [null, 0], label);
  };
  quiet('an empty event, even from inside the clone', {});
  quiet('an event that is not an object', []);
  quiet('a workspace root in another repo', { hook_event_name: 'Stop', cwd: dir, workspace_roots: [join(home, 'unrelated')] });
  quiet('an edit event with its tool fields missing', { hook_event_name: 'PostToolUse', cwd: dir });
  quiet('an edit that names no files', { hook_event_name: 'PostToolUse', cwd: dir, tool_name: 'apply_patch', tool_input: { command: 'garbled' } });
  assert.ok(fire(home, 'claude', { hook_event_name: 'Stop', cwd: dir }).invoked, 'a Stop event in the clone runs');

  const config = join(dir, '.impeccable/config.json');
  const local = join(dir, '.impeccable/config.local.json');
  for (const [label, path, text] of [
    ['an invalid config', config, '{"hook":'],
    ['a config that is not an object', config, '[]'],
    ['hooks disabled for everyone', config, '{"hook":{"enabled":false}}'],
    ['hooks disabled locally', local, '{"hook":{"enabled":false}}'],
    ['an invalid local config', local, 'nope'],
  ] as const) {
    const saved = existsSync(path) ? readFileSync(path, 'utf8') : null;
    writeFileSync(path, text);
    silent(label, dir);
    if (saved === null) execFileSync('rm', [path]); else writeFileSync(path, saved);
  }
  assert.ok(fire(home, 'claude', event(dir)).invoked, 'restored, it runs again');

  writeFileSync(join(home, APPS.claude!.to, 'scripts/impeccable'), `${LAUNCHER}# changed\n`);
  silent('a launcher that is not Factory\'s verified copy', dir);
});

test('linked worktrees share the approval, and revoking it silences every app at once', () => {
  const { home, deps } = machine(['claude', 'codex', 'antigravity']);
  const dir = repo(home);
  git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'start');
  const linked = join(home, 'linked');
  git(dir, 'worktree', 'add', '-q', linked);
  mkdirSync(join(linked, '.impeccable'), { recursive: true });
  writeFileSync(join(linked, '.impeccable/config.json'), '{}');
  assert.match(status(deps, dir)[0]!.line, /is not approved\.$/);
  approve(deps, linked);
  assert.match(status(deps, dir)[0]!.line, /^impeccable hooks: the clone at .* is approved\.$/);
  const event = { hook_event_name: 'PostToolUse', cwd: dir, tool_input: { file_path: join(dir, 'page.css') } };
  assert.ok(fire(home, 'claude', event).invoked, 'approved from a linked worktree, the main one runs');
  assert.ok(fire(home, 'codex', { ...event, cwd: linked, tool_input: { file_path: join(linked, 'x.css') } }).invoked);

  const results = revoke(deps, dir);
  assert.match(status(deps, linked)[0]!.line, /is not approved\.$/);
  assert.match(results[0]!.line, /^impeccable hooks: revoked the clone/);
  for (const app of ['claude', 'codex']) assert.equal(fire(home, app, event).invoked, null, app);
  assert.equal(fire(home, 'antigravity', { workspacePaths: [dir], toolCall: { args: { TargetFile: join(dir, 'page.css') } } }, join(home, '.gemini/config')).invoked, null);
});

test('refresh does nothing before any approval, then keeps one entry per event and adds apps configured later', () => {
  const { home, deps, configure } = machine(['claude']);
  assert.deepEqual(refresh(deps), []);
  assert.ok(!existsSync(join(home, '.claude/settings.json')), 'no approval, no hooks');

  approve(deps, repo(home));
  const first = readFileSync(join(home, '.claude/settings.json'), 'utf8');
  configure('codex');
  assert.deepEqual(refresh(deps).map((result) => result.line), [
    'impeccable hooks (claude): current in ~/.claude/settings.json.',
    'impeccable hooks (codex): registered in ~/.codex/hooks.json. Approve it in Codex with /hooks. Restart the app to load it.',
  ]);
  approve(deps, repo(home, 'second'));
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), first, 'a second clone adds no second entry');
  for (const event of ['SessionStart', 'PostToolUse', 'Stop']) assert.equal(commands(home, 'claude', event).length, 1, event);
  assert.equal(commands(home, 'codex', 'Stop').length, 1);

  // A new Node path replaces Factory's entries rather than adding to them.
  refresh({ ...deps, node: '/opt/node/bin/node' });
  assert.deepEqual(commands(home, 'claude', 'Stop').map((command) => command.includes('/opt/node/bin/node')), [true]);
});

test('an app that already runs Impeccable unguarded, or whose manifest is unreadable, is flagged and left untouched', () => {
  const { home, deps } = machine(['claude', 'codex', 'antigravity']);
  const unguarded = `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"'${home}/.claude/skills/impeccable/scripts/impeccable' hook"}]}]}}`;
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude/settings.json'), unguarded);
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex/hooks.json'), '{"hooks":');
  // Impeccable's own switched-off entry isn't a conflict, and Factory's takes its place.
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ impeccable: { enabled: false, Stop: [{ type: 'command', command: '"../skills/impeccable/scripts/impeccable" hook' }] } }));

  const results = approve(deps, repo(home));
  assert.deepEqual(results.map((result) => result.ok), [true, false, false, true]);
  assert.match(results[1]!.line, /^impeccable hooks \(claude\): conflict\. ~\/\.claude\/settings\.json already runs Impeccable without Factory's clone check, so Factory left it untouched\. Remove/);
  assert.match(results[2]!.line, /^impeccable hooks \(codex\): failed\. ~\/\.codex\/hooks\.json isn't a JSON object/);
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), unguarded);
  assert.equal(readFileSync(join(home, '.codex/hooks.json'), 'utf8'), '{"hooks":');
  assert.equal(manifest(home, '.gemini/config/hooks.json').impeccable.enabled, undefined);
  assert.equal(commands(home, 'antigravity', 'Stop').length, 1);

  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ impeccable: { Stop: [{ type: 'command', command: '"../skills/impeccable/scripts/impeccable" hook' }] } }));
  assert.match(refresh(deps)[2]!.line, /^impeccable hooks \(antigravity\): conflict\./, 'an enabled one is');

  // A person's own command added to Factory's entry survives a refresh.
  const added = manifest(home, '.gemini/config/hooks.json');
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ impeccable: { ...added.impeccable ?? {}, Stop: [{ type: 'command', command: 'say done' }] } }));
  const before = readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8');
  assert.match(refresh(deps)[2]!.line, /^impeccable hooks \(antigravity\): conflict\. .* has an "impeccable" entry with commands Factory didn't write/);
  assert.equal(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8'), before);
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ impeccable: { enabled: false, Stop: [{ type: 'command', command: 'say done' }] } }));
  const disabled = readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8');
  assert.match(refresh(deps)[2]!.line, /^impeccable hooks \(antigravity\): conflict\./, 'switched off, it is still the person\'s');
  assert.equal(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8'), disabled);
  writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ impeccable: { enabled: false, Stop: [{ type: 'command', command: '"../skills/impeccable/scripts/impeccable" hook && say done' }] } }));
  const combined = readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8');
  assert.match(refresh(deps)[2]!.line, /^impeccable hooks \(antigravity\): conflict\./, 'the launcher plus the person\'s own action is still theirs');
  assert.equal(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8'), combined);
  for (const command of ['impeccable\nhook', 'TOOL=/opt/impeccable hook']) {
    writeFileSync(join(home, '.gemini/config/hooks.json'), JSON.stringify({ impeccable: { enabled: false, Stop: [{ type: 'command', command }] } }));
    const theirs = readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8');
    assert.match(refresh(deps)[2]!.line, /^impeccable hooks \(antigravity\): conflict\./, `${JSON.stringify(command)} runs the person's own command`);
    assert.equal(readFileSync(join(home, '.gemini/config/hooks.json'), 'utf8'), theirs);
  }

  // Impeccable on the PATH counts as unguarded too.
  const bare = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"impeccable hook"}]}]}}';
  writeFileSync(join(home, '.claude/settings.json'), bare);
  assert.match(refresh(deps)[0]!.line, /^impeccable hooks \(claude\): conflict\./);
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), bare);
});
