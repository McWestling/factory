import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../hopper/runner/runner.ts';
import { BUNDLED } from '../hopper/upkeep.ts';
import { agyVerdict, claudeVerdict, cliArgs, codexVerdict, setup, viewerUrl, type SetupDeps } from './setup.ts';
import { readRule } from './read-roots.ts';

const HEAD = 'b'.repeat(40);
const SUPPORT = ['grilling', 'domain-modeling', 'research', 'prototype', 'tdd', 'codebase-design', 'code-review'];
const CURRENT_USER_JSON = JSON.stringify({ user: { id: 'user-id', name: 'Person Example', timezone: 'America/New_York', status: 'active' } });
const CURRENT_USER_YAML = 'user:\n id: user-id\n name: Person Example\n timezone: America/New_York\n status: active';

/** Claude's stream-json for one run: init, then the given tool calls and their results, then a result event. */
function claudeRun({ skills = ['do-a', 'do-b', ...SUPPORT.map((name) => `mattpocock-skills:${name}`)],
  status = 'connected', calls = [{ name: 'mcp__claude_ai_Linear__GetCurrentUser', result: CURRENT_USER_JSON }] as { name: string; result: string; isError?: boolean }[] } = {}) {
  const events: object[] = [{ type: 'system', subtype: 'init', skills, mcp_servers: [{ name: 'claude.ai Linear', status }] }];
  calls.forEach((call, index) => {
    events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${index}`, name: call.name, input: {} }] } });
    events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${index}`, is_error: call.isError ?? false, content: [{ type: 'text', text: call.result }] }] } });
  });
  events.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }, { type: 'result', subtype: 'success', is_error: false, result: 'done' });
  return events.map((event) => JSON.stringify(event)).join('\n');
}

/** Codex exec --json for one run. */
function codexRun({ items = [{ type: 'mcp_tool_call', server: 'linear', tool: 'GetCurrentUser', status: 'completed', error: null,
  result: { content: [{ type: 'text', text: CURRENT_USER_YAML }], structured_content: { user: { id: 'user-id', name: 'Person Example', timezone: 'America/New_York', status: 'active' } } } }] as object[] } = {}) {
  return [{ type: 'thread.started' }, { type: 'turn.started' }, ...items.map((item) => ({ type: 'item.completed', item })),
    { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed' }].map((event) => JSON.stringify(event)).join('\n');
}

/** One `agy` MCP tool step as stream-json reports it: an ACTIVE update, then DONE with its output or ERROR with its error. */
const agyStep = (index: number, { server = 'linear', tool = 'GetCurrentUser', output = CURRENT_USER_YAML as string | undefined, error = undefined as object | undefined } = {}) => {
  const parameters = { Arguments: {}, ServerName: server, ToolName: tool };
  const step = (state: string, info: object) => ({ event: 'step_update', step_update: { step_index: index, state, step_type: 'tool', tool_name: 'call_mcp_tool',
    tool_info: { name: 'call_mcp_tool', parameters, ...info } } });
  return [step('ACTIVE', {}), error ? step('ERROR', { error }) : step('DONE', { output })];
};
/** `agy -p --output-format stream-json` for one run, in the shapes captured with agy 1.5.20 and personal values replaced. */
function agyRun({ steps = agyStep(2) as object[], result = {} as object } = {}) {
  return [
    { event: 'init', init: { cwd: '/work', tools: ['call_mcp_tool'], permission_mode: 'request-review' } },
    { event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } },
    ...steps,
    { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'done' } },
    { event: 'result', result: { conversation_id: '<UUID>', status: 'SUCCESS', response: 'done\n', duration_seconds: 6, num_turns: 2, ...result } },
  ].map((event) => JSON.stringify(event)).join('\n');
}
const AGY_DENIED = { type: 'TOOL_ERROR', message: 'permission check failed for mcp "linear/GetCurrentUser": user denied permission for mcp(linear/GetCurrentUser)' };
const AGY_SIGNED_OUT = JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out', finished_reason: 'error' } });

/** The probe files a read prompt lists, one per line after the instruction. */
const probesIn = (prompt: string) => prompt.split('\n').slice(1);
/** A fresh Claude reading each probe from disk, or denied permission to. */
const claudeReads = (paths: string[], denied = false) => [
  ...paths.flatMap((path, index) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: `r${index}`, name: 'Read', input: { file_path: path } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `r${index}`, is_error: denied,
      content: denied ? `Claude requested permissions to read from ${path}, but you haven't granted it yet.` : `1\t${readFileSync(path, 'utf8')}` }] } },
  ]),
  { type: 'result', subtype: 'success', is_error: false, result: 'done',
    permission_denials: denied ? paths.map((path, index) => ({ tool_name: 'Read', tool_use_id: `r${index}`, tool_input: { file_path: path } })) : [] },
].map((event) => JSON.stringify(event)).join('\n');
/** A fresh Codex printing each probe with cat. */
/** A fresh agy reading each probe with read_file and repeating what it read, or denied every read. */
const agyReads = (paths: string[], denied = false) => agyRun({
  steps: paths.flatMap((path, index) => ['ACTIVE', denied ? 'ERROR' : 'DONE'].map((state) => ({ event: 'step_update', step_update: { step_index: index + 1, state,
    step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: path, StartLine: 1, EndLine: 1 } } } }))),
  result: denied ? { response: '', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] }
    : { response: paths.map((path) => readFileSync(path, 'utf8')).join('') },
});
const codexReads = (paths: string[]) => codexRun({ items: [{ type: 'command_execution', command: `cat ${paths.join(' ')}`,
  aggregated_output: paths.map((path) => readFileSync(path, 'utf8')).join(''), exit_code: 0, status: 'completed' }] });

/** A disposable Mac: a fixture fork checkout and a temp home, with every CLI faked. */
/** Writes an installed Runner app bundle whose runner supports safe draining. */
const installApp = (home: string) => {
  mkdirSync(join(home, 'Applications/Factory Hopper.app/Contents/Resources/runner'), { recursive: true });
  writeFileSync(join(home, 'Applications/Factory Hopper.app/Contents/Resources/runner/runner.ts'), 'const DRAIN_PROTOCOL = 1;\n');
};
const PLIST = 'Library/LaunchAgents/com.mcwestling.factory-hopper.runner.plist';
const PENDING = '.local/state/factory/runner-install-pending';

function machine({ agents = ['claude'], installed = ['claude', 'codex'], verify = true } = {}) {
  // Real, so it matches the resolved paths setup shows and grants.
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'setup-')));
  const root = join(home, 'factory');
  for (const name of ['do-a', 'do-b']) {
    mkdirSync(join(root, 'skills', name), { recursive: true });
    writeFileSync(join(root, 'skills', name, 'SKILL.md'), `# ${name}`);
  }
  const lock = join(home, '.agents/.skill-lock.json');
  mkdirSync(join(home, '.agents'), { recursive: true });
  writeFileSync(lock, JSON.stringify({ skills: { 'someone-elses': { source: 'other/repo', skillFolderHash: 'keep' } } }));
  mkdirSync(join(root, 'packages/hopper/node_modules/wrangler'), { recursive: true });
  writeFileSync(join(root, 'packages/hopper/config.example.json'), readFileSync(join(import.meta.dirname, '../hopper/config.example.json')));
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(join(home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { linear: { serverUrl: 'https://mcp.linear.app/mcp' } } }));
  const m = {
    home, root, lock, installed,
    /** The Runner side of the Mac: Orca, the launchd agent, and what the started Runner writes to status.json. */
    orca: true, loaded: false, pidless: false, menuLoaded: false, menuFails: false, inboxOk: true, installFails: '' as '' | 'compile' | 'render' | 'bootstrap' | 'menu',
    /** Whether Cloud Inbox's status check reports it connected to Linear. */
    connected: false,
    /** What each interactive Cloud Inbox CLI action does; returns whether it exited 0. */
    inbox: {
      login: () => true,
      setup: () => { writeCheckpoint(root, { ...readCheckpoint(root), ...DEPLOYED, config: INBOX_CONFIG, uploaded: true }); return true; },
      connect: () => { m.connected = true; return true; },
    } as Record<string, () => boolean>,
    questions: [] as { question: string; secret: boolean }[],
    git: { origin: 'git@github.com:Someone/factory.git', status: '', head: HEAD, tip: HEAD, common: join(root, '.git') },
    /** Whether a fresh agent's Read of a probe file is denied. */
    readDenied: false,
    gh: true,
    /** Supporting-skill state per agent: 'plugin', 'cli' or 'none'. */
    support: { claude: 'none', codex: 'none' } as Record<string, string>,
    claude: claudeRun(),
    codex: codexRun(),
    codexSkills: ['do-a', 'do-b', ...SUPPORT.map((name) => `mattpocock-skills:${name}`)],
    agy: agyRun(),
    /** What `agy -p /skills` lists: today every Factory skill and none of the supporting set. */
    agySkills: ['do-a', 'do-b', 'find-skills'],
    calls: [] as string[],
    /** What setup stored in the Keychain for the menu bar app. */
    keychain: null as null | { url: string; secret: string },
    installs: 0,
    /** What the Impeccable step reports for each agent, and whether it finds a matching copy to offer for adoption. */
    impeccable: { ok: true, offer: false, plugin: false },
    output: [] as string[],
    answers: [] as string[],
    deps: undefined as unknown as SetupDeps,
  };
  const fail = (stderr: string, stdout = '') => Object.assign(new Error('exit 1'), { stderr, stdout });
  const display: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };
  const bins: Record<string, string> = { claude: 'claude', codex: 'codex', agy: 'agy', agent: 'agent' };
  m.deps = {
    home, root, stateDir: join(home, '.local/state/factory'), node: '/usr/bin/node', uid: 501,
    platform: 'darwin', nodeVersion: '26.7.0', agents, verify, readRoots: false,
    sleep: async () => {},
    print: (line) => m.output.push(line),
    ask: null,
    async keychain(url, secret) { m.keychain = { url, secret }; },
    async impeccable(agents, adopt) {
      m.calls.push(`impeccable ${agents.join(' ')}`);
      const results = [];
      for (const agent of agents) {
        const done = m.impeccable.offer ? (await adopt(agent, `~/${agent}/impeccable`) ? 'adopted' : 'left') : m.impeccable.ok ? 'installed' : 'failed';
        results.push({ ok: m.impeccable.ok, line: `impeccable (${agent}): ${done}.` });
      }
      return results;
    },
    async interact(_file, args) {
      m.calls.push(`interact ${args.at(-1)}`);
      return m.inbox[args.at(-1)!]?.() ?? false;
    },
    async rpc(file, args, messages) {
      m.calls.push(`${file} ${args.join(' ')} ${messages.map((message) => (message as { method: string }).method).join(',')}`);
      return [{}, { data: [{ skills: m.codexSkills.map((name) => ({ name, enabled: true })) }] }];
    },
    async exec(file, args) {
      const call = `${file} ${args.join(' ')}`;
      m.calls.push(call);
      if (bins[file] && args[0] === '--version') {
        if (!m.installed.includes(bins[file]!)) throw fail(`${file}: command not found`);
        return { stdout: '1.0.0' };
      }
      if (file === 'swiftc' || call === 'git --version') return { stdout: 'ok' };
      if (call === 'orca --version') { if (!m.orca) throw fail('orca: command not found'); return { stdout: '1.4.0' }; }
      if (file === 'sh' && args.length === 1 && args[0] === join(root, 'packages/hopper/runner/launchd/install.sh')) {
        // The installer's steps in order, failing where installFails says: build_app (whose folders exist before
        // swiftc runs), render_runner, then bootstrapping the Runner and the menu bar app.
        m.installs++;
        mkdirSync(join(home, 'Applications/Factory Hopper.app/Contents/MacOS'), { recursive: true });
        if (m.installFails === 'compile') throw fail('swiftc failed');
        installApp(home);
        if (m.installFails === 'render') throw fail('orca is not on PATH');
        mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
        writeFileSync(join(home, PLIST), '');
        if (m.installFails === 'bootstrap') throw fail('Bootstrap failed: 5: Input/output error');
        m.loaded = true;
        if (m.installFails === 'menu') throw fail('Bootstrap failed: 37: Operation already in progress');
        m.menuLoaded = true;
        return { stdout: '' };
      }
      if (call === `sh ${join(root, 'packages/hopper/runner/launchd/install.sh')} --app-only`) {
        mkdirSync(join(home, 'Applications/Factory Hopper.app/Contents/MacOS'), { recursive: true });
        installApp(home);
        m.menuLoaded = true;
        return { stdout: '' };
      }
      if (call === `sh ${join(root, 'packages/hopper/runner/launchd/install.sh')} --enable-app-login`) {
        if (m.menuFails) throw fail('Bootstrap failed: 5: Input/output error');
        m.menuLoaded = true;
        return { stdout: '' };
      }
      if (call === `sh ${join(root, 'packages/hopper/runner/launchd/install.sh')} --reload-app`) {
        if (m.menuFails) throw fail('Bootstrap failed: 5: Input/output error');
        m.menuLoaded = true;
        return { stdout: '' };
      }
      if (file === 'launchctl' && args[0] === 'print' && args[1]!.endsWith('.menubar')) {
        if (!m.menuLoaded) throw fail('Could not find service');
        return { stdout: '' };
      }
      if (file === 'launchctl' && args[0] === 'print') {
        if (!m.loaded) throw fail('Could not find service');
        // Loaded between KeepAlive restarts: no pid and no fresh status.
        if (m.pidless) return { stdout: '\tstate = not running\n' };
        // A running Runner rewrites its status every few seconds.
        const now = new Date().toISOString();
        mkdirSync(m.deps.stateDir, { recursive: true });
        writeFileSync(join(m.deps.stateDir, 'status.json'), JSON.stringify({ version: 1, pid: 4242, updatedAt: now,
          inbox: m.inboxOk ? { status: 'ok', lastOkAt: now } : { status: 'unreachable', lastOkAt: null } }));
        return { stdout: '\tpid = 4242\n' };
      }
      if (file === '/usr/bin/node' && args.at(-1) === 'status') return { stdout: m.connected ? 'Connected: workspace and app identity verified against Linear.\n' : 'Disconnected. Run connect.\n' };
      if (file === 'gh') { if (!m.gh) throw fail('You are not logged into any GitHub hosts.'); return { stdout: '' }; }
      if (file === 'git') {
        const [, , command, ...rest] = args;
        if (command === 'remote') return { stdout: m.git.origin };
        if (command === '--no-optional-locks') return { stdout: m.git.status };
        if (command === 'rev-parse' && rest[0] === 'HEAD') return { stdout: m.git.head };
        if (command === 'rev-parse' && rest.includes('--git-common-dir')) return { stdout: `${m.git.common}\n` };
        if (command === 'rev-parse') return { stdout: `tree-${rest[0]!.split('/').pop()}` };
        if (command === 'ls-remote') return { stdout: `ref: refs/heads/main\tHEAD\n${m.git.tip}\tHEAD\n` };
      }
      if (file === 'npx' && args.includes('ls')) {
        return { stdout: JSON.stringify(Object.entries(m.support).filter(([, form]) => form === 'cli')
          .flatMap(([agent]) => SUPPORT.map((name) => ({ name, source: 'mattpocock/skills', agents: [display[agent]] })))) };
      }
      if (file === 'npx' && args.includes('add')) {
        const repo = args[args.indexOf('add') + 1]!;
        if (repo === 'mattpocock/skills') return { stdout: '' };
        const value = JSON.parse(readFileSync(lock, 'utf8'));
        for (const name of ['do-a', 'do-b']) value.skills[name] = { source: repo, skillFolderHash: `tree-${name}` };
        writeFileSync(lock, JSON.stringify(value));
        return { stdout: '' };
      }
      if (call === 'claude plugin list --json') {
        return { stdout: JSON.stringify([
          ...m.support.claude === 'plugin' ? [{ id: 'mattpocock-skills@claude-plugins-official', enabled: true }] : [],
          ...m.impeccable.plugin ? [{ id: 'impeccable@impeccable', enabled: true }] : [],
        ]) };
      }
      if (call === 'codex plugin list --json') {
        return { stdout: JSON.stringify({ installed: m.support.codex === 'plugin' ? [{ pluginId: 'mattpocock-skills@mattpocock', enabled: true }] : [] }) };
      }
      if (call === 'codex mcp list --json') return { stdout: JSON.stringify([{ name: 'linear', enabled: true, transport: { url: 'https://mcp.linear.app/mcp' } }]) };
      if (file === 'claude' && args[0] === '-p' && args[1]!.startsWith('Use the Read tool')) return { stdout: claudeReads(probesIn(args[1]!), m.readDenied) };
      if (file === 'codex' && args[0] === 'exec' && args.at(-1)!.startsWith('Print each')) return { stdout: codexReads(probesIn(args.at(-1)!)) };
      if (file === 'agy' && args[0] === '-p' && args[1]!.startsWith('Use the read_file tool')) return { stdout: agyReads(probesIn(args[1]!), m.readDenied) };
      if (file === 'claude' && args[0] === '-p') return { stdout: m.claude };
      if (file === 'codex' && args[0] === 'exec') return { stdout: m.codex };
      if (call === 'agy -p /skills') return { stdout: m.agySkills.map((name) => `${name}\tWhat ${name} does.\n`).join('') };
      if (file === 'agy' && args[0] === '-p') return { stdout: m.agy };
      if (file === 'claude' || file === 'codex') return { stdout: '' };
      throw fail(`unexpected call: ${call}`);
    },
  };
  return { ...m, m, run: () => setup(m.deps) };
}

const BEARER = 'bearer-secret-value';
const DEPLOYED = { accountId: 'acct', name: 'factory-cloud-inbox', machine: 'mac', origin: 'https://factory-cloud-inbox.someone.workers.dev' };
const INBOX_CONFIG = { orgId: 'org-id', adminSecret: 'admin-secret-value',
  machines: { mac: { clientId: 'client-id', clientSecret: 'client-secret-value', webhookSecret: 'webhook-secret-value', bearerSecret: BEARER } } };
const checkpoint = (root: string) => join(root, 'packages/hopper/.cloud-inbox.local.json');
const readCheckpoint = (root: string) => existsSync(checkpoint(root)) ? JSON.parse(readFileSync(checkpoint(root), 'utf8')) : {};
const writeCheckpoint = (root: string, state: object) => writeFileSync(checkpoint(root), JSON.stringify(state), { mode: 0o600 });
const runnerConfig = (home: string) => join(home, '.config/factory-hopper/config.json');

/** Answers the terminal's questions in order, recording each one; runs out with an empty answer. */
function answer(mac: ReturnType<typeof machine>, answers: string[]) {
  mac.m.deps.ask = async (question, secret = false) => { mac.m.questions.push({ question, secret }); return answers.shift() ?? ''; };
}

/** The questions asked, apart from choosing read roots. */
const runnerQuestions = (mac: ReturnType<typeof machine>) => mac.m.questions.filter(({ question }) => !/to grant these/.test(question));
const changes = (calls: string[]) => calls.filter((call) => / (add|install|update|upgrade|remove|uninstall) /.test(` ${call} `) && !call.startsWith('git '));

test('a fresh install from a fork installs Factory and supporting skills for the chosen agent only, then verifies it', async () => {
  const mac = machine();
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(changes(mac.m.calls), [
    "npx --yes skills add Someone/factory -g -y --skill * -a claude-code",
    'claude plugin install mattpocock-skills@claude-plugins-official',
  ]);
  const lock = JSON.parse(readFileSync(mac.lock, 'utf8')).skills;
  assert.equal(lock['someone-elses'].skillFolderHash, 'keep');
  assert.ok(mac.m.calls.some((call) => call.startsWith('claude -p ') && call.includes('--allowedTools mcp__*__GetCurrentUser')), 'starts a fresh Claude process restricted to GetCurrentUser');
  assert.ok(!mac.m.calls.some((call) => call.startsWith('codex exec')), "doesn't touch the unselected agent");
  assert.ok(!mac.m.output.join('\n').includes('Person Example'), 'never prints the identity payload');
  assert.match(mac.m.output.at(-1)!, /^claude: verified\. Linear GetCurrentUser answered/);
});

test('setup installs Impeccable for each chosen agent, and a failure there fails setup without skipping later steps', async () => {
  const mac = machine({ agents: ['claude', 'codex'] });
  mac.m.impeccable.ok = false;
  assert.equal(await mac.run(), 1);
  assert.ok(mac.m.calls.includes('impeccable claude codex'));
  assert.ok(mac.m.output.includes('impeccable (codex): failed.'));
  assert.match(mac.m.output.at(-1)!, /^codex: verified/, 'the live checks still run');
});

test('an agent with an Impeccable plugin gets a conflict line and no second copy', async () => {
  const mac = machine({ agents: ['claude', 'codex'] });
  mac.m.impeccable.plugin = true;
  assert.equal(await mac.run(), 1);
  assert.ok(mac.m.calls.includes('impeccable codex'), 'Codex still gets its copy');
  assert.ok(mac.m.output.some((line) => line.startsWith('impeccable (claude): conflict. The impeccable@impeccable plugin already provides Impeccable')));
});

test('setup adopts a matching Impeccable copy only when the person at the terminal agrees', async () => {
  let mac = machine();
  mac.m.impeccable.offer = true;
  await mac.run();
  assert.ok(mac.m.output.includes('impeccable (claude): left.'), 'nobody at the terminal means no');
  mac = machine();
  mac.m.impeccable.offer = true;
  answer(mac, ['y']);
  await mac.run();
  assert.equal(mac.m.questions[0]!.question, "impeccable (claude): ~/claude/impeccable already matches Factory's pinned copy. Let Factory manage and update it? [y/N] ");
  assert.ok(mac.m.output.includes('impeccable (claude): adopted.'));
});

test('a repeat install keeps each agent on its existing form', async () => {
  const mac = machine({ agents: ['claude', 'codex'] });
  mac.m.support = { claude: 'plugin', codex: 'cli' };
  mac.m.codexSkills = ['do-a', 'do-b', ...SUPPORT];
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.equal(await mac.run(), 0, 'and again');
  const once = [
    'npx --yes skills add Someone/factory -g -y --skill * -a claude-code codex',
    'claude plugin update mattpocock-skills@claude-plugins-official',
    'npx --yes skills add mattpocock/skills --skill * -g -a codex -y',
  ];
  assert.deepEqual(changes(mac.m.calls), [...once, ...once]);
});

test('missing prerequisites refuse before anything changes', async () => {
  const mac = machine({ agents: ['claude', 'codex'], installed: ['claude'] });
  mac.m.gh = false;
  mac.m.deps.nodeVersion = '22.19.0';
  assert.equal(await mac.run(), 1);
  assert.deepEqual(changes(mac.m.calls), []);
  const output = mac.m.output.join('\n');
  assert.match(output, /Node 22\.19\.0 is too old/);
  assert.match(output, /gh auth login/);
  assert.match(output, /codex: the codex command is missing/);
  assert.ok(!mac.m.calls.some((call) => call.startsWith('git -C')), 'reads no checkout state');
});

test('an existing Runner needs its build tools checked too', async () => {
  const mac = machine();
  installApp(mac.home);
  mkdirSync(join(mac.home, 'Library/LaunchAgents'), { recursive: true });
  writeFileSync(join(mac.home, PLIST), '');
  mac.m.deps.nodeVersion = '24.1.0';
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.join('\n'), /Runner needs Node 26/);
  assert.deepEqual(changes(mac.m.calls), []);
});

test('setup refuses off macOS without touching anything', async () => {
  const mac = machine();
  mac.m.deps.platform = 'linux';
  assert.equal(await mac.run(), 1);
  assert.deepEqual(mac.m.calls, []);
  assert.match(mac.m.output[0]!, /macOS only/);
});

test('no agent named and none found is a prerequisite failure', async () => {
  const mac = machine({ agents: [], installed: [] });
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output[0]!, /No agent CLI found/);
});

test('an unsupported agent CLI alone counts as none found', async () => {
  const mac = machine({ agents: [], installed: ['agent'] });
  assert.equal(await mac.run(), 1);
  assert.equal(mac.m.output[0], 'prerequisites: No agent CLI found. Install Claude Code (claude), Codex (codex) or Antigravity (agy), then rerun.');
  assert.ok(!mac.m.calls.some((call) => call.startsWith('agent ')), 'never probes agent');
});

test('with no agents named, setup picks every agent CLI it finds', async () => {
  const mac = machine({ agents: [], installed: ['codex'] });
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.equal(changes(mac.m.calls)[0], 'npx --yes skills add Someone/factory -g -y --skill * -a codex');
  assert.ok(mac.m.calls.some((call) => call.startsWith('codex exec') && call.includes('mcp_servers.linear.enabled_tools=["GetCurrentUser"]')), 'restricts Codex verify to GetCurrentUser');
});

for (const [origin, repo] of [
  ['https://github.com/Someone/factory.git', 'Someone/factory'],
  ['https://github.com/Someone/factory', 'Someone/factory'],
  ['ssh://git@github.com/someone/my.factory.git', 'someone/my.factory'],
]) {
  test(`origin ${origin} installs from ${repo}`, async () => {
    const mac = machine();
    mac.m.git.origin = origin;
    assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
    assert.match(changes(mac.m.calls)[0]!, new RegExp(` add ${repo.replace('.', '\\.')} `));
  });
}

for (const [label, change, message] of [
  ['a non-GitHub origin', (mac: ReturnType<typeof machine>) => { mac.m.git.origin = 'https://gitlab.com/someone/factory.git'; }, /isn't a GitHub repo/],
  ['a dirty checkout', (mac: ReturnType<typeof machine>) => { mac.m.git.status = '?? notes.txt'; }, /uncommitted or untracked/],
  ['a checkout behind origin', (mac: ReturnType<typeof machine>) => { mac.m.git.tip = 'c'.repeat(40); }, /isn't origin's main/],
] as const) {
  test(`${label} refuses before anything changes`, async () => {
    const mac = machine();
    change(mac);
    assert.equal(await mac.run(), 1);
    assert.match(mac.m.output.join('\n'), message);
    assert.deepEqual(changes(mac.m.calls), []);
  });
}

test('an agent with both the plugin and bare supporting skills is reported, not changed', async () => {
  const mac = machine();
  mac.m.support.claude = 'plugin';
  const plugin = join(mac.home, '.claude/plugins/cache/claude-plugins-official/mattpocock-skills/1.0/.claude-plugin');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ skills: SUPPORT.map((name) => `./skills/${name}`) }));
  mac.m.deps.exec = ((exec) => async (file: string, args: string[], timeout: number) => {
    if (file === 'npx' && args.includes('ls')) {
      return { stdout: JSON.stringify(SUPPORT.map((name) => ({ name, source: 'mattpocock/skills', agents: ['Claude Code', 'Codex'] }))) };
    }
    return exec(file, args, timeout);
  })(mac.m.deps.exec);
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.join('\n'), /npx --yes skills remove 'grilling' 'domain-modeling' 'research' 'prototype' 'tdd' 'codebase-design' 'code-review' -g -a claude-code -y/);
  assert.match(mac.m.output.join('\n'), /No CLI-only skills would be lost/);
  assert.deepEqual(changes(mac.m.calls), ['npx --yes skills add Someone/factory -g -y --skill * -a claude-code']);
});

test('Codex conflict names CLI-only skills and leaves unrelated skills alone', async () => {
  const mac = machine({ agents: ['codex'] });
  mac.m.support.codex = 'plugin';
  const plugin = join(mac.home, '.codex/plugins/cache/mattpocock/mattpocock-skills/1.0/.claude-plugin');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ skills: ['./skills/tdd', './skills/pr'] }));
  mac.m.deps.exec = ((exec) => async (file: string, args: string[], timeout: number) => {
    if (file === 'npx' && args.includes('ls')) return { stdout: JSON.stringify([
      ...['tdd', 'pr', 'old-skill'].map((name) => ({ name, source: 'mattpocock/skills', agents: ['Codex'] })),
      { name: 'keep-me', source: 'other/repo', agents: ['Codex'] },
    ]) };
    return exec(file, args, timeout);
  })(mac.m.deps.exec);
  assert.equal(await mac.run(), 1);
  const line = mac.m.output.find((line) => line.startsWith('supporting skills (codex)'))!;
  assert.match(line, /npx --yes skills remove 'tdd' 'pr' 'old-skill' -g -y/);
  assert.match(line, /The plugin doesn't provide: old-skill/);
  assert.doesNotMatch(line, /keep-me/);
  assert.deepEqual(changes(mac.m.calls), ['npx --yes skills add Someone/factory -g -y --skill * -a codex']);
});

test("a CLI install that would expose bare skills to Codex's plugin is deferred", async () => {
  const mac = machine();
  mac.m.support = { claude: 'cli', codex: 'plugin' };
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.join('\n'), /supporting skills \(claude\): not installed\. The skills CLI would also expose bare copies to Codex/);
  assert.deepEqual(changes(mac.m.calls), ['npx --yes skills add Someone/factory -g -y --skill * -a claude-code']);
});

const factory = ['do-a', 'do-b'];

test('Claude verification accepts only one real GetCurrentUser result from a connected Linear server', () => {
  assert.equal(claudeVerdict(claudeRun(), factory), null);
  assert.equal(claudeVerdict(claudeRun({ calls: [{ name: 'mcp__claude_ai_Linear__GetCurrentUser', result: CURRENT_USER_YAML }] }), factory), null, 'YAML answer shape counts');
  assert.equal(claudeVerdict(claudeRun({ skills: ['do-a', 'do-b', ...SUPPORT] }), factory), null, 'bare supporting skills count');
  assert.equal(claudeVerdict(claudeRun({ calls: [{ name: 'mcp__claude_ai_Linear__GetCurrentUser', result: 'Unauthorized', isError: true },
    { name: 'mcp__claude_ai_Linear__GetCurrentUser', result: CURRENT_USER_JSON }] }), factory), null, 'a repeated GetCurrentUser is fine once one answers');
  for (const [label, stdout, message] of [
    ['fabricated success', claudeRun({ calls: [] }), /done without calling Linear GetCurrentUser/],
    ['a failed call', claudeRun({ calls: [{ name: 'mcp__claude_ai_Linear__GetCurrentUser', result: 'Unauthorized', isError: true }] }), /GetCurrentUser call failed/],
    ['a result with no Linear user', claudeRun({ calls: [{ name: 'mcp__claude_ai_Linear__GetCurrentUser', result: '{"ok":true}' }] }), /GetCurrentUser call failed/],
    ['a YAML result with id outside user block', claudeRun({ calls: [{ name: 'mcp__claude_ai_Linear__GetCurrentUser', result: 'user:\n name: only\nother:\n id: user-id' }] }), /GetCurrentUser call failed/],
    ['a stray tool', claudeRun({ calls: [{ name: 'mcp__claude_ai_Linear__UpdateIssue', result: CURRENT_USER_JSON }] }), /other than Linear GetCurrentUser \(mcp__claude_ai_Linear__UpdateIssue\)/],
    ['an unauthenticated server', claudeRun({ status: 'needs-auth' }), /is needs-auth\. Run claude, type \/mcp, and authenticate claude\.ai Linear/],
    ['a missing Factory skill', claudeRun({ skills: ['do-a', ...SUPPORT] }), /can't discover: do-b/],
    ['a partial supporting set', claudeRun({ skills: ['do-a', 'do-b', ...SUPPORT.slice(1)] }), /can't discover: grilling/],
    ['a signed-out Claude', [JSON.stringify({ type: 'system', subtype: 'init', skills: [], mcp_servers: [] }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' })].join('\n'), /^claude failed: Not logged in · Please run \/login$/],
    ['malformed output', 'not json', /malformed output/],
    ['a run cut short', claudeRun().split('\n').slice(0, -1).join('\n'), /without a complete run/],
  ] as const) {
    assert.match(String(claudeVerdict(stdout, factory)), message, label);
  }
  assert.match(String(claudeVerdict(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }), factory)), /without a complete run/, 'a success exit alone');
});

test('Codex verification accepts only one completed GetCurrentUser on its Linear server', () => {
  assert.equal(codexVerdict(codexRun(), 'linear'), null);
  const yamlOnly = { type: 'mcp_tool_call', server: 'linear', tool: 'GetCurrentUser', status: 'completed', error: null, result: { content: [{ type: 'text', text: CURRENT_USER_YAML }] } };
  assert.equal(codexVerdict(codexRun({ items: [yamlOnly] }), 'linear'), null, 'YAML text content alone counts');
  const quotedYaml = { type: 'mcp_tool_call', server: 'linear', tool: 'GetCurrentUser', status: 'completed', error: null, result: { content: [{ type: 'text', text: 'user:\n id: "user-id" # active' }] } };
  assert.equal(codexVerdict(codexRun({ items: [quotedYaml] }), 'linear'), null, 'quoted YAML scalar with trailing comment counts');
  const structuredOnly = { type: 'mcp_tool_call', server: 'linear', tool: 'GetCurrentUser', status: 'completed', error: null, result: { content: [], structured_content: { user: { id: 'user-id' } } } };
  assert.equal(codexVerdict(codexRun({ items: [structuredOnly] }), 'linear'), null, 'structured_content alone counts');
  assert.equal(codexVerdict(codexRun({ items: [yamlOnly, yamlOnly] }), 'linear'), null, 'a repeated GetCurrentUser is fine');
  const codexYaml = (text: string) => codexRun({ items: [{ type: 'mcp_tool_call', server: 'linear', tool: 'GetCurrentUser', status: 'completed', error: null, result: { content: [{ type: 'text', text }] } }] });
  for (const [label, stdout, message] of [
    ['fabricated success', codexRun({ items: [] }), /done without calling Linear GetCurrentUser/],
    ['a failed call', codexRun({ items: [{ type: 'mcp_tool_call', server: 'linear', tool: 'GetCurrentUser', status: 'failed', error: { message: 'auth' }, result: null }] }), /codex mcp login linear/],
    ['YAML blank spaces id', codexYaml('user:\n id:   '), /GetCurrentUser call failed/],
    ['YAML quoted whitespace id', codexYaml('user:\n id: "  "'), /GetCurrentUser call failed/],
    ['YAML single-quoted whitespace id', codexYaml("user:\n id: '  '"), /GetCurrentUser call failed/],
    ['YAML comment-only id', codexYaml('user:\n id: # missing'), /GetCurrentUser call failed/],
    ['YAML empty mapping id', codexYaml('user:\n id: {}'), /GetCurrentUser call failed/],
    ['YAML empty sequence id', codexYaml('user:\n id: []'), /GetCurrentUser call failed/],
    ['YAML null id with comment', codexYaml('user:\n id: null # missing'), /GetCurrentUser call failed/],
    ['a shell command', codexRun({ items: [{ type: 'command_execution', command: 'curl' }] }), /other than Linear GetCurrentUser \(command_execution\)/],
    ['another server', codexRun({ items: [{ type: 'mcp_tool_call', server: 'other', tool: 'GetCurrentUser', status: 'completed', result: { content: [{ type: 'text', text: CURRENT_USER_YAML }] } }] }), /other than Linear GetCurrentUser/],
    ['malformed output', '{"type":', /malformed output/],
    ['a turn cut short', codexRun().split('\n').slice(0, -1).join('\n'), /without a complete turn/],
  ] as const) {
    assert.match(String(codexVerdict(stdout, 'linear')), message, label);
  }
});

test('Antigravity verification accepts only a GetCurrentUser on its Linear server that answered, in a run with nothing denied', () => {
  assert.equal(agyVerdict(agyRun(), 'linear'), null);
  assert.equal(agyVerdict(agyRun({ steps: agyStep(2, { output: CURRENT_USER_JSON }) }), 'linear'), null, 'JSON output shape also counts');
  assert.equal(agyVerdict(agyRun({ steps: [...agyStep(2, { error: { type: 'TOOL_ERROR', message: 'timeout' } }), ...agyStep(3)] }), 'linear'), null,
    'a repeated GetCurrentUser is fine once one answers');
  for (const [label, stdout, message] of [
    ['a denied call, though agy reports success', agyRun({ steps: agyStep(2, { error: AGY_DENIED }), result: { response: '', denied_actions: [{ action: 'mcp', display_name: 'McpTool' }] } }),
      /^agy denied the Linear GetCurrentUser call\. .*permissions\.deny/],
    ['a failed call', agyRun({ steps: agyStep(2, { error: { type: 'TOOL_ERROR', message: 'unauthorized' } }) }), /^agy's Linear GetCurrentUser call failed \(unauthorized\)\. .*mcp_config\.json/],
    ['a result with no Linear user', agyRun({ steps: agyStep(2, { output: '{"ok":true}' }) }), /^agy's Linear GetCurrentUser call failed/],
    ['a YAML result with empty user id', agyRun({ steps: agyStep(2, { output: 'user:\n id: ""\n name: Person' }) }), /^agy's Linear GetCurrentUser call failed/],
    ['a YAML result with id only in a nested block', agyRun({ steps: agyStep(2, { output: 'user:\n name: Person\n organization:\n  id: org-id' }) }), /^agy's Linear GetCurrentUser call failed/],
    ['a stray tool', agyRun({ steps: agyStep(2, { tool: 'UpdateIssue' }) }), /^agy called a tool other than Linear GetCurrentUser \(linear\/UpdateIssue\)\.$/],
    ['another server', agyRun({ steps: agyStep(2, { server: 'other' }) }), /^agy called a tool other than Linear GetCurrentUser \(other\/GetCurrentUser\)\.$/],
    ['a built-in tool', agyRun({ steps: [{ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command' } } }] }),
      /other than Linear GetCurrentUser \(run_command\)/],
    ['fabricated success', agyRun({ steps: [] }), /^agy reported done without calling Linear GetCurrentUser\.$/],
    ['a signed-out agy', AGY_SIGNED_OUT, /^agy is signed out\. Run agy and sign in/],
    ['another ERROR result', agyRun({ result: { status: 'ERROR', error: 'model not found' } }), /^agy failed: model not found$/],
    ['malformed output', '{"event":', /^malformed output from agy\.$/],
    ['a run cut short', agyRun().split('\n').slice(0, -1).join('\n'), /^agy ended without a complete run\.$/],
  ] as const) {
    assert.match(String(agyVerdict(stdout, 'linear')), message, label);
  }
});

const AGY_ORCA = 'orca (antigravity): for unattended runs, set Antigravity\'s permission choice in Orca\'s Settings to Auto or Full access. Setup can\'t read that setting, so check it yourself.';

test('Antigravity gets the Factory skills, a report of the supporting skills it can\'t see, the Orca line, and a restricted GetCurrentUser run', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['agy'] });
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(changes(mac.m.calls), ['npx --yes skills add Someone/factory -g -y --skill * -a antigravity-cli']);
  assert.ok(mac.m.output.includes(`supporting skills (antigravity): agy can't see ${SUPPORT.join(', ')}. Setup installs nothing for them yet.`));
  assert.ok(mac.m.output.includes(AGY_ORCA));
  const run = mac.m.calls.find((call) => call.startsWith('agy -p Call'))!;
  assert.match(run, /--output-format stream-json --print-timeout 3m --settings /);
  assert.deepEqual(JSON.parse(run.slice(run.indexOf('--settings ') + 11)),
    { agentMode: '', toolPermission: 'request-review', permissions: { allow: ['mcp(linear/GetCurrentUser)'], deny: ['command(*)', 'write_file(*)'] } });
  assert.ok(!mac.m.calls.some((call) => /^codex (exec|mcp|app-server)/.test(call)), 'never treats Antigravity as Codex');
  assert.equal(mac.m.output.at(-1), 'antigravity: verified. Linear GetCurrentUser answered and every Factory skill is discoverable.');
});

test('Antigravity\'s supporting skills are reported missing only when agy can\'t see them, and the Orca line is for Antigravity only', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['agy'] });
  mac.m.agySkills = ['do-a', 'do-b', ...SUPPORT.map((name) => `mattpocock-skills:${name}`)];
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(mac.m.output.includes('supporting skills (antigravity): agy sees all 7.'));
  const claude = machine();
  assert.equal(await claude.run(), 0);
  assert.ok(!claude.m.output.includes(AGY_ORCA));
});

test('a missing agy command is reported like any other agent', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['claude'] });
  assert.equal(await mac.run(), 1);
  assert.ok(mac.m.output.includes('prerequisites: antigravity: the agy command is missing. Install it, sign in, then rerun.'));
  assert.deepEqual(changes(mac.m.calls), []);
});

test('with no agents named, setup finds agy too', async () => {
  const mac = machine({ agents: [], installed: ['agy'] });
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.equal(changes(mac.m.calls)[0], 'npx --yes skills add Someone/factory -g -y --skill * -a antigravity-cli');
});

for (const [label, change, message] of [
  ['a Factory skill agy can\'t see', (mac: ReturnType<typeof machine>) => { mac.m.agySkills = ['do-a']; }, 'antigravity: agy can\'t discover: do-b. Rerun setup to reinstall them.'],
  ['no Linear MCP server', (mac: ReturnType<typeof machine>) => { writeFileSync(join(mac.home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { github: { serverUrl: 'https://example.com/mcp' } } })); },
    'antigravity: agy has no Linear MCP server. Add one for https://mcp.linear.app/mcp to ~/.gemini/config/mcp_config.json, then sign in to it from agy.'],
  ['no MCP config', (mac: ReturnType<typeof machine>) => { rmSync(join(mac.home, '.gemini'), { recursive: true }); },
    'antigravity: agy has no Linear MCP server. Add one for https://mcp.linear.app/mcp to ~/.gemini/config/mcp_config.json, then sign in to it from agy.'],
  ['a disabled Linear MCP server', (mac: ReturnType<typeof machine>) => { writeFileSync(join(mac.home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { 'Linear MCP': { serverUrl: 'https://mcp.linear.app/mcp', disabled: true } } })); },
    'antigravity: agy\'s Linear MCP server Linear MCP is disabled. Remove "disabled": true from it in ~/.gemini/config/mcp_config.json.'],
] as const) {
  test(`${label} fails Antigravity verification before any model call`, async () => {
    const mac = machine({ agents: ['antigravity'], installed: ['agy'] });
    change(mac);
    assert.equal(await mac.run(), 1);
    assert.equal(mac.m.output.at(-1), message);
    assert.ok(!mac.m.calls.some((call) => call.startsWith('agy -p Call')), 'starts no model run');
  });
}

test('a signed-out agy fails verification with its own line', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['agy'] });
  mac.m.agy = AGY_SIGNED_OUT;
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.at(-1)!, /^antigravity: agy is signed out\./);
});

test('a failed verification fails setup, and a missing Codex skill is named', async () => {
  const mac = machine({ agents: ['codex'] });
  mac.m.codexSkills = ['do-a', ...SUPPORT.map((name) => `mattpocock-skills:${name}`)];
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.at(-1)!, /^codex: codex can't discover: do-b/);
  assert.ok(!mac.m.calls.some((call) => call.startsWith('codex exec')), 'skips the Linear call once skills are missing');
});

test('a timed-out agent fails verification', async () => {
  const mac = machine();
  mac.m.deps.exec = ((exec) => async (file: string, args: string[], timeout: number) => {
    if (file === 'claude' && args[0] === '-p') throw Object.assign(new Error('timeout'), { killed: true, stdout: '' });
    return exec(file, args, timeout);
  })(mac.m.deps.exec);
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.at(-1)!, /^claude: couldn't run the check \(claude timed out\)/);
});

test('at a terminal, setup waits for the fix and verifies again', async () => {
  const mac = machine();
  mac.m.claude = claudeRun({ status: 'needs-auth' });
  mac.m.deps.ask = async (question) => { if (/check again/.test(question)) mac.m.claude = claudeRun(); return ''; };
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.match(mac.m.output.join('\n'), /needs-auth[\s\S]*claude: verified/);
  assert.equal(mac.m.calls.filter((call) => call.startsWith('claude -p Call')).length, 2);
});

const runnerLine = (output: string[]) => output.find((line) => line.startsWith('runner: '));
const noRunnerChanges = (mac: ReturnType<typeof machine>) => {
  assert.ok(!existsSync(checkpoint(mac.root)), 'no Cloud Inbox checkpoint');
  assert.ok(!existsSync(runnerConfig(mac.home)), 'no Runner config');
  assert.ok(!mac.m.calls.some((call) => call.startsWith('interact ') || call.startsWith('sh ')), 'no Inbox or install command');
};

test('declining the Runner changes nothing for it, and setup still completes', async () => {
  const mac = machine();
  answer(mac, ['n']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.match(mac.m.questions[0]!.question, /Install the Hopper Runner/);
  assert.match(runnerLine(mac.m.output)!, /^runner: not installed/);
  noRunnerChanges(mac);
});

const VIEWER = 'v'.repeat(64);

test('declining the Runner can install the menu bar app alone, with the viewer secret read hidden and kept in the Keychain', async () => {
  const mac = machine();
  answer(mac, ['n', 'y', `${DEPLOYED.origin}/hopper`, VIEWER]);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.match(mac.m.questions[1]!.question, /menu bar app alone/);
  assert.deepEqual(mac.m.questions.filter(({ secret }) => secret).map(({ question }) => /viewer secret/i.test(question)), [true]);
  assert.deepEqual(mac.m.keychain, { url: `${DEPLOYED.origin}/hopper`, secret: VIEWER });
  assert.ok(mac.m.calls.includes(`sh ${join(mac.root, 'packages/hopper/runner/launchd/install.sh')} --app-only`), 'installs the app alone');
  assert.ok(!existsSync(runnerConfig(mac.home)), 'no Runner config');
  assert.ok(!existsSync(join(mac.home, PLIST)), 'no Runner agent');
  assert.ok(!mac.m.calls.some((call) => /^(pkill|open) /.test(call)), 'never uses pkill or open');
  assert.match(runnerLine(mac.m.output)!, /^runner: not installed\. The menu bar app is installed alone/);
  assert.ok(!mac.m.output.join('\n').includes(VIEWER), 'prints no secret');
});

test('a viewer-only app updates on a later run without the Runner\'s Node 26', async () => {
  const mac = machine();
  mac.m.deps.nodeVersion = '22.20.0';
  answer(mac, ['n', 'y', `${DEPLOYED.origin}/hopper`, VIEWER]);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  mac.m.output.length = 0;
  mac.m.questions.length = 0;
  answer(mac, []);
  const exec = mac.m.deps.exec;
  mac.m.deps.exec = async (file, args, timeout) => file === 'sh' && args[1] === '--build-app' ? stagedBuild(mac, file, args) : exec(file, args, timeout);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(!mac.m.output.some((line) => line.startsWith('prerequisites:')), 'no Node 26 refusal');
  assert.ok(mac.m.calls.some((call) => call.endsWith('install.sh --build-app ' + join(mac.home, 'Applications/Factory Hopper.app.staged'))), 'takes the update path');
  assert.equal(runnerLine(mac.m.output), 'runner: refreshed the app; no Runner agent is installed.');
  assert.ok(!mac.m.questions.some(({ question }) => /Runner|Cloud Inbox/.test(question)), 'asks no install question again');
  assert.ok(!existsSync(runnerConfig(mac.home)), 'no Runner config');
  assert.ok(!existsSync(join(mac.home, PLIST)), 'no Runner agent');
});

test('--runner-only, the Runner\'s own update, refreshes the app from a clean default branch and touches no agent or skill', async () => {
  assert.deepEqual(cliArgs(['--runner-only']), { agents: [], verify: false, readRoots: false, runnerOnly: true });
  const mac = machine({ installed: [] });
  installApp(mac.home);
  mac.m.gh = false; // The Runner's launchd PATH has neither gh nor the agent CLIs.
  mac.m.deps.runnerOnly = true;
  const exec = mac.m.deps.exec;
  mac.m.deps.exec = async (file, args, timeout) => file === 'sh' && args[1] === '--build-app' ? stagedBuild(mac, file, args) : exec(file, args, timeout);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(mac.m.calls.some((call) => call.endsWith('install.sh --build-app ' + join(mac.home, 'Applications/Factory Hopper.app.staged'))), 'takes the update path');
  assert.ok(mac.m.calls.includes(`sh ${join(mac.root, 'packages/hopper/runner/launchd/install.sh')} --reload-app`), 'relaunches the menu bar app through launchd');
  assert.ok(!mac.m.calls.some((call) => /^(pkill|open) /.test(call)), 'never uses pkill or open');
  assert.ok(!mac.m.calls.some((call) => /^(npx|gh|claude|codex|agy) /.test(call)), mac.m.calls.join('\n'));

  const bare = machine({ installed: [] });
  bare.m.deps.runnerOnly = true;
  assert.equal(await bare.run(), 0, bare.m.output.join('\n'));
  assert.ok(!bare.m.calls.some((call) => call.endsWith('--reload-app')) && !bare.m.output.some((line) => line.startsWith('menu bar:')), 'no app, so nothing to relaunch');

  mac.m.git.status = ' M README.md';
  mac.m.calls.length = 0;
  assert.equal(await mac.run(), 1);
  assert.match(mac.m.output.at(-1)!, /^source: refused\. the checkout has uncommitted or untracked changes/);
  assert.ok(!mac.m.calls.some((call) => call.includes('install.sh')));
});

test('a viewer-only app still needs swiftc to rebuild', async () => {
  const mac = machine();
  installApp(mac.home);
  mac.m.deps.nodeVersion = '22.20.0';
  mac.m.deps.exec = ((exec) => async (file: string, args: string[], timeout: number) => {
    if (file === 'swiftc') throw Object.assign(new Error('swiftc: command not found'), { code: 127 });
    return exec(file, args, timeout);
  })(mac.m.deps.exec);
  assert.equal(await mac.run(), 1);
  const output = mac.m.output.join('\n');
  assert.match(output, /needs swiftc to rebuild/);
  assert.doesNotMatch(output, /Node 26/);
  assert.deepEqual(changes(mac.m.calls), []);
});

for (const url of ['factory-cloud-inbox.someone.workers.dev', 'https://example.test/#/hopper']) {
  test(`a viewer answer of ${url} stores nothing and installs nothing`, async () => {
    const mac = machine();
    answer(mac, ['n', 'y', url, VIEWER]);
    assert.equal(await mac.run(), 1);
    assert.equal(mac.m.keychain, null);
    assert.ok(!mac.m.calls.some((call) => call.includes('--app-only')), 'installs no app');
    assert.ok(!existsSync(join(mac.home, 'Applications/Factory Hopper.app')), 'no app bundle');
    assert.match(runnerLine(mac.m.output)!, /ending in \/hopper/);
    noRunnerChanges(mac);
  });
}

test('a viewer URL must be https with exactly the /hopper path, and nothing that moves or decorates it', () => {
  assert.equal(viewerUrl('https://Inbox.Example.test/hopper'), 'https://inbox.example.test/hopper');
  assert.equal(viewerUrl('https://inbox.example.test:8443/hopper'), 'https://inbox.example.test:8443/hopper');
  assert.equal(viewerUrl('https://example.test/hopper/../hopper'), 'https://example.test/hopper', 'saves the normalized path');
  for (const url of [
    'https://example.test/#/hopper', 'https://example.test/hopper#x', 'https://example.test/hopper#',
    'https://example.test/hopper?x=1', 'https://example.test/hopper?', 'https://user:pass@example.test/hopper',
    'https://user@example.test/hopper', 'http://example.test/hopper', 'https://example.test/hopper/',
    'https://example.test/other/hopper', 'https://example.test/%64elegator',
    'https://example.test/hop"per', 'https://example.test\\hopper', 'https://exa mple.test/hopper', 'not a url', '',
  ]) assert.equal(viewerUrl(url), null, url);
});

test('with nobody at the terminal, a missing Runner is left alone', async () => {
  const mac = machine();
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.match(runnerLine(mac.m.output)!, /^runner: not installed\. Run npm run setup at a terminal/);
  noRunnerChanges(mac);
});

/** The answers after choosing a Cloud Inbox: none, since pool settings live in Cloud Inbox. */
const RUNNER_ANSWERS: string[] = [];
const secretsIn = (text: string) => ['admin-secret-value', 'client-secret-value', 'webhook-secret-value', BEARER].filter((secret) => text.includes(secret));

test('a new Cloud Inbox is set up through its own CLI, then the Runner is installed, configured and shown connected', async () => {
  const mac = machine();
  answer(mac, ['y', 'n', '', ...RUNNER_ANSWERS]);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(mac.m.calls.filter((call) => call.startsWith('interact ')), ['interact login', 'interact setup', 'interact connect']);
  assert.ok(mac.m.questions.some(({ question }) => /Approve Factory in Linear/.test(question)), 'waits for the Linear approval');
  const path = runnerConfig(mac.home);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const config = loadConfig(path);
  assert.equal(config.inboxUrl, `${DEPLOYED.origin}/hopper`);
  assert.equal(config.bearerSecret, BEARER);
  assert.equal(config.machine, 'Factory mac');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, 'utf8'))).sort(), ['bearerSecret', 'inboxUrl', 'machine']);
  assert.equal(config.moved, undefined);
  assert.ok(!mac.m.questions.some(({ question }) => /Linear user id|Model id/.test(question)), 'asks for no pool settings');
  assert.ok(mac.m.output.some((line) => /saved its config.*Pool settings .*live in Cloud Inbox.*settings import.*settings show/.test(line)));
  assert.deepEqual(secretsIn(readFileSync(path, 'utf8')), [BEARER], 'holds the machine secret only, never app or owner credentials');
  assert.match(runnerLine(mac.m.output.filter((line) => !line.includes('saved its config')))!, /^runner: installed and connected \(pid 4242\); Cloud Inbox answered at /);
  assert.deepEqual(secretsIn(mac.m.output.join('\n')), [], 'prints no secret');
});

test('an existing Cloud Inbox needs only its URL and this machine\'s secret, read hidden', async () => {
  const mac = machine();
  answer(mac, ['y', 'e', `${DEPLOYED.origin}/hopper`, BEARER, 'Factory laptop', ...RUNNER_ANSWERS]);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(!mac.m.calls.some((call) => call.startsWith('interact ')), 'runs no Inbox setup');
  assert.ok(!existsSync(checkpoint(mac.root)), 'writes no Inbox checkpoint');
  assert.deepEqual(mac.m.questions.filter(({ secret }) => secret).map(({ question }) => /bearer secret/.test(question)), [true]);
  assert.equal(loadConfig(runnerConfig(mac.home)).machine, 'Factory laptop');
  assert.deepEqual(secretsIn(mac.m.output.join('\n')), []);
});

test('an interrupted Inbox setup reports what finished, then a rerun resumes it without touching its secrets', async () => {
  const mac = machine();
  writeCheckpoint(mac.root, { ...DEPLOYED, adminSecret: 'admin-secret-value', bearerSecret: BEARER });
  const before = readFileSync(checkpoint(mac.root), 'utf8');
  const resume = mac.m.inbox.setup!;
  mac.m.inbox.setup = () => false;
  answer(mac, ['y']);
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output)!, /Cloud Inbox setup didn't finish\. Done so far: Worker deployed\. Rerun npm run setup/);
  assert.equal(readFileSync(checkpoint(mac.root), 'utf8'), before, 'setup never writes the checkpoint itself');
  assert.ok(!existsSync(runnerConfig(mac.home)) && !mac.m.calls.some((call) => call.startsWith('sh ')));

  mac.m.inbox.setup = resume;
  mac.m.output.length = 0;
  answer(mac, ['y', '', ...RUNNER_ANSWERS]);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(!mac.m.questions.some(({ question }) => /use one you already run/.test(question)), 'a checkpoint is the Inbox to use');
  assert.equal(readCheckpoint(mac.root).adminSecret, 'admin-secret-value');
});

test('a connected Inbox from a finished checkpoint is reused without another setup or approval', async () => {
  const mac = machine();
  writeCheckpoint(mac.root, { ...DEPLOYED, config: INBOX_CONFIG, uploaded: true });
  mac.m.connected = true;
  rmSync(join(mac.root, 'packages/hopper/node_modules'), { recursive: true });
  answer(mac, ['y', ...RUNNER_ANSWERS]);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(!mac.m.calls.some((call) => call.startsWith('interact ')));
  assert.equal(loadConfig(runnerConfig(mac.home)).bearerSecret, BEARER);
});

test('a valid existing config is kept as it is and installed without Inbox questions', async () => {
  const mac = machine();
  mkdirSync(join(mac.home, '.config/factory-hopper'), { recursive: true });
  const text = JSON.stringify({ inboxUrl: `${DEPLOYED.origin}/hopper`, bearerSecret: BEARER, machine: 'Factory mac' });
  writeFileSync(runnerConfig(mac.home), text, { mode: 0o600 });
  answer(mac, ['y']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.equal(runnerQuestions(mac).length, 1);
  assert.equal(readFileSync(runnerConfig(mac.home), 'utf8'), text);
  assert.match(runnerLine(mac.m.output)!, /installed and connected/);
  assert.ok(!mac.m.calls.some((call) => /^(pkill|open) /.test(call)), 'never uses pkill or open');
});

test('an invalid existing config is refused, never overwritten', async () => {
  const mac = machine();
  mkdirSync(join(mac.home, '.config/factory-hopper'), { recursive: true });
  writeFileSync(runnerConfig(mac.home), '{"inboxUrl":"http://insecure"}', { mode: 0o600 });
  chmodSync(runnerConfig(mac.home), 0o644);
  answer(mac, ['y']);
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output)!, /existing config isn't valid \(.*must have mode 600.*\)\. .*never overwrites it/);
  assert.equal(readFileSync(runnerConfig(mac.home), 'utf8'), '{"inboxUrl":"http://insecure"}');
  assert.ok(!mac.m.calls.some((call) => call.startsWith('sh ')));
});

test('answers that make an invalid config save nothing and install nothing', async () => {
  const mac = machine();
  answer(mac, ['y', 'e', 'http://not-https.example/hopper', BEARER, 'Factory laptop', ...RUNNER_ANSWERS]);
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output)!, /don't make a valid config \(config `inboxUrl` must be an https URL/);
  assert.ok(!existsSync(runnerConfig(mac.home)) && !existsSync(`${runnerConfig(mac.home)}.tmp`));
  assert.ok(!mac.m.calls.some((call) => call.startsWith('sh ')));
  assert.deepEqual(secretsIn(mac.m.output.join('\n')), []);
});

test('a new Inbox without Wrangler installed asks for it instead of installing it', async () => {
  const mac = machine();
  rmSync(join(mac.root, 'packages/hopper/node_modules'), { recursive: true });
  answer(mac, ['y', 'n']);
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output)!, /needs Wrangler\. Run: npm --prefix packages\/hopper ci --ignore-scripts/);
  noRunnerChanges(mac);
});

test('missing Runner tools refuse before any Inbox or config step', async () => {
  const mac = machine();
  mac.m.orca = false;
  answer(mac, ['y']);
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output)!, /needs the orca command/);
  noRunnerChanges(mac);
});

for (const [label, change, message] of [
  ['a Runner that never reaches Cloud Inbox', (mac: ReturnType<typeof machine>) => { mac.m.inboxOk = false; }, /installed, but it didn't reach Cloud Inbox within 60 s/],
  ['a Runner that never starts', (mac: ReturnType<typeof machine>) => {
    mac.m.deps.exec = ((exec) => async (file: string, args: string[], timeout: number) => {
      if (file === 'launchctl') throw new Error('Could not find service');
      return exec(file, args, timeout);
    })(mac.m.deps.exec);
  }, /installed, but it didn't start within 60 s/],
  ['a failed install', (mac: ReturnType<typeof machine>) => { mac.m.installFails = 'compile'; }, /^runner: install failed \(swiftc failed\)/],
] as const) {
  test(`${label} fails setup instead of reporting a working Runner`, async () => {
    const mac = machine();
    change(mac);
    answer(mac, ['y', 'e', `${DEPLOYED.origin}/hopper`, BEARER, 'Factory laptop', ...RUNNER_ANSWERS]);
    assert.equal(await mac.run(), 1);
    assert.match(mac.m.output.find((line) => /^runner: (installed|install failed)/.test(line))!, message);
    assert.ok(!mac.m.output.some((line) => /connected \(pid/.test(line)));
  });
}

const EXISTING_INBOX = ['y', 'e', `${DEPLOYED.origin}/hopper`, BEARER, 'Factory laptop', ...RUNNER_ANSWERS];

for (const [step, error] of [
  ['compile', 'swiftc failed'],
  ['render', 'orca is not on PATH'],
  ['bootstrap', 'Bootstrap failed: 5: Input/output error'],
] as const) {
  test(`a first install that failed at ${step} is finished on rerun, with a fresh Cloud Inbox check`, async () => {
    const mac = machine();
    mac.m.installFails = step;
    answer(mac, [...EXISTING_INBOX]);
    assert.equal(await mac.run(), 1);
    assert.ok(mac.m.output.some((line) => line.startsWith(`runner: install failed (${error})`)), mac.m.output.join('\n'));
    assert.ok(existsSync(join(mac.home, PENDING)), 'remembers the install is unfinished');

    mac.m.installFails = '';
    mac.m.output.length = 0;
    answer(mac, []);
    assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
    assert.deepEqual(runnerQuestions(mac).slice(EXISTING_INBOX.length), [], 'asks nothing more');
    assert.equal(mac.m.installs, 2, 'reruns the installer');
    assert.ok(!mac.m.calls.some((call) => call.includes('--build-app')), 'installs instead of updating');
    assert.ok(existsSync(join(mac.home, PLIST)), 'installs the Runner agent');
    assert.match(runnerLine(mac.m.output.filter((line) => !line.includes('finishing')))!, /^runner: installed and connected \(pid 4242\); Cloud Inbox answered at /);
    assert.ok(!existsSync(join(mac.home, PENDING)));
  });
}

/** Install-touching calls after the first `from`: the plain installer, menu registration, or launchd starts and stops. */
const touched = (mac: ReturnType<typeof machine>, from: number) =>
  mac.m.calls.slice(from).filter((call) => /install\.sh|launchctl (bootout|bootstrap|kickstart|kill)/.test(call));

test('a pending install whose menu bar registration failed finishes it without reinstalling or restarting the Runner', async () => {
  const mac = machine();
  mac.m.installFails = 'menu';
  answer(mac, [...EXISTING_INBOX]);
  assert.equal(await mac.run(), 1);
  assert.ok(mac.m.loaded && !mac.m.menuLoaded && existsSync(join(mac.home, PENDING)), 'the Runner runs, but the install never proved itself');
  const calls = mac.m.calls.length;

  mac.m.inboxOk = false;
  answer(mac, []);
  assert.equal(await mac.run(), 1);
  assert.ok(mac.m.output.some((line) => /^runner: installed, but it didn't reach Cloud Inbox/.test(line)));
  assert.ok(existsSync(join(mac.home, PENDING)), 'stays pending until Cloud Inbox answers');
  assert.deepEqual(touched(mac, calls), [], 'registers no menu before the Runner proves itself');

  mac.m.inboxOk = true;
  mac.m.menuFails = true;
  mac.m.output.length = 0;
  answer(mac, []);
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output.filter((line) => !line.includes('finishing')))!, /^runner: connected, but the menu bar app didn't register .*Bootstrap failed: 5/);
  assert.ok(existsSync(join(mac.home, PENDING)), 'stays pending until the menu bar app registers');

  mac.m.menuFails = false;
  mac.m.output.length = 0;
  answer(mac, []);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.match(runnerLine(mac.m.output.filter((line) => !line.includes('finishing')))!, /^runner: installed and connected \(pid 4242\)/);
  const install = join(mac.root, 'packages/hopper/runner/launchd/install.sh');
  assert.deepEqual(touched(mac, calls), [`sh ${install} --enable-app-login`, `sh ${install} --enable-app-login`], 'only registers the menu bar app');
  assert.equal(mac.m.installs, 1);
  assert.ok(mac.m.menuLoaded && !existsSync(join(mac.home, PENDING)));
});

/** A first install that failed at compile, so the next run resumes it; returns the call count after that run. */
async function pendingInstall(mac: ReturnType<typeof machine>) {
  mac.m.installFails = 'compile';
  answer(mac, [...EXISTING_INBOX]);
  assert.equal(await mac.run(), 1);
  mac.m.installFails = '';
  mac.m.output.length = 0;
  answer(mac, []);
  return mac.m.calls.length;
}

test('a pending install with a loaded Runner agent that has no pid waits for it instead of reinstalling', async () => {
  const mac = machine();
  const calls = await pendingInstall(mac);
  mac.m.loaded = true;
  mac.m.pidless = true;
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output.filter((line) => !line.includes('finishing')))!, /loaded and not running after 60 s.*won't reinstall over a loaded Runner/);
  assert.deepEqual(touched(mac, calls), [], 'never runs the installer or stops or starts the Runner');
  assert.equal(mac.m.installs, 1);
  assert.ok(existsSync(join(mac.home, PENDING)));

  // launchd's KeepAlive restarts it, and the next run sees it connected.
  mac.m.pidless = false;
  mac.m.menuLoaded = true;
  mac.m.output.length = 0;
  answer(mac, []);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(touched(mac, calls), []);
  assert.ok(!existsSync(join(mac.home, PENDING)));
});

test('a pending install refuses while a Runner runs outside launchd', async () => {
  const mac = machine();
  const calls = await pendingInstall(mac);
  writeFileSync(join(mac.m.deps.stateDir, 'status.json'), JSON.stringify({ version: 1, pid: process.pid, updatedAt: new Date().toISOString() }));
  assert.equal(await mac.run(), 1);
  assert.match(runnerLine(mac.m.output.filter((line) => !line.includes('finishing')))!, new RegExp(`pid ${process.pid}\\) is running outside launchd`));
  assert.deepEqual(touched(mac, calls), []);
  assert.ok(existsSync(join(mac.home, PENDING)));
});

for (const [label, arrange] of [
  ['an app-only Runner', (mac: ReturnType<typeof machine>) => installApp(mac.home)],
  ['a stopped Runner', (mac: ReturnType<typeof machine>) => {
    installApp(mac.home);
    mkdirSync(join(mac.home, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(join(mac.home, PLIST), '');
  }],
  ['a running Runner', (mac: ReturnType<typeof machine>) => {
    installApp(mac.home);
    mkdirSync(join(mac.home, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(join(mac.home, PLIST), '');
    mac.m.loaded = true;
  }],
  ['an update interrupted mid-swap', (mac: ReturnType<typeof machine>) => {
    installApp(mac.home);
    renameSync(join(mac.home, 'Applications/Factory Hopper.app'), join(mac.home, 'Applications/Factory Hopper.app.previous'));
  }],
] as const) test(`${label} takes the update path with no question and keeps its config`, async () => {
  const mac = machine();
  arrange(mac);
  mkdirSync(join(mac.home, '.config/factory-hopper'), { recursive: true });
  writeFileSync(runnerConfig(mac.home), 'kept', { mode: 0o600 });
  answer(mac, []);
  await mac.run();
  assert.ok(!mac.m.questions.some(({ question }) => /Runner|Cloud Inbox/.test(question)));
  assert.ok(mac.m.calls.some((call) => call.endsWith('install.sh --build-app ' + join(mac.home, 'Applications/Factory Hopper.app.staged'))), 'stages an update');
  assert.equal(mac.m.installs, 0, 'never runs the plain installer');
  assert.equal(readFileSync(runnerConfig(mac.home), 'utf8'), 'kept');
  assert.ok(!mac.m.calls.some((call) => call.startsWith('interact ')));
});

const settings = (home: string) => join(home, '.claude/settings.json');
const readLines = (output: string[]) => output.filter((line) => line.startsWith('read roots ('));
const noProbes = (root: string) => assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('.factory-read-probe-')), [], 'removes every probe');

test('at a terminal, the suggested root and an added one are granted to Claude as read rules, then proven with a fresh read', async () => {
  const mac = machine();
  const extra = join(mac.home, 'Orca Worktrees');
  mkdirSync(extra);
  mkdirSync(join(mac.home, '.claude'));
  const before = { model: 'opus', permissions: { defaultMode: 'auto', allow: ['Bash(git status)'], deny: ['Read(**/.env)'] }, hooks: { Stop: [] } };
  writeFileSync(settings(mac.home), JSON.stringify(before));
  answer(mac, ['n', 'n', extra, '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(mac.m.output.includes(`  1. ${mac.home}`), 'shows the suggestion as an absolute path');
  const after = JSON.parse(readFileSync(settings(mac.home), 'utf8'));
  assert.deepEqual(after, { ...before, permissions: { ...before.permissions, allow: ['Bash(git status)', readRule(mac.home), readRule(extra)] } },
    'adds only read rules: no edit, write or shell rules and no working directories');
  assert.match(readLines(mac.m.output).at(-1)!, /^read roots \(claude\): verified/);
  noProbes(mac.home);
  noProbes(extra);

  mac.m.output.length = 0;
  answer(mac, ['n', 'n', extra, '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(settings(mac.home), 'utf8')), after, 'a repeat run adds nothing');
  assert.match(readLines(mac.m.output)[0]!, /already grants them/);
});

test('a denied fresh read leaves setup incomplete, with the grant kept and every probe removed', async () => {
  const mac = machine();
  mac.m.readDenied = true;
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 1);
  assert.match(readLines(mac.m.output).at(-1)!, /^read roots \(claude\): claude couldn't read .*probe\.txt\. It was denied permission/);
  assert.deepEqual(JSON.parse(readFileSync(settings(mac.home), 'utf8')), { permissions: { allow: [readRule(mac.home)] } });
  noProbes(mac.home);
});

test('Codex is only checked and gets no settings', async () => {
  const mac = machine({ agents: ['codex'] });
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(readLines(mac.m.output), [
    'read roots (codex): verified. A fresh codex read a new file under each root. Codex already reads anywhere, so nothing was added.',
  ]);
  assert.ok(!existsSync(join(mac.home, '.claude')));
  const read = mac.m.calls.find((call) => call.startsWith('codex exec') && call.includes('Print each'))!;
  assert.match(read, /--sandbox read-only/);
});

const AGY_READS = 'read roots (antigravity): verified. A fresh antigravity read a new file under each root. Setup never edits agy\'s settings, so nothing was added.';
/** Every file under ~/.gemini with its text, to show setup changed nothing there. */
const gemini = (home: string) => readdirSync(join(home, '.gemini'), { recursive: true }).map(String).sort()
  .map((path) => [path, statSync(join(home, '.gemini', path)).isFile() ? readFileSync(join(home, '.gemini', path), 'utf8') : '']);

test('Antigravity\'s reads are proven with a restricted agy run, and agy\'s settings are never touched', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['agy'] });
  const before = gemini(mac.home);
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(readLines(mac.m.output), [AGY_READS]);
  const run = mac.m.calls.find((call) => call.startsWith('agy -p Use the read_file tool'))!;
  assert.match(run, /--output-format stream-json --print-timeout 3m --settings /);
  assert.deepEqual(JSON.parse(run.slice(run.indexOf('--settings ') + 11)),
    { permissions: { deny: ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } }, 'denies everything but reading, and leaves the mode alone');
  assert.ok(!mac.m.calls.some((call) => call.startsWith('codex exec')), 'runs no Codex probe');
  assert.deepEqual(gemini(mac.home), before);
  assert.ok(!existsSync(join(mac.home, '.claude')));
  noProbes(mac.home);
});

test('a denied agy read leaves setup incomplete with the rule to add, and writes nothing to agy\'s settings', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['agy'] });
  mac.m.readDenied = true;
  const before = gemini(mac.home);
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 1);
  const line = readLines(mac.m.output).at(-1)!;
  assert.ok(line.startsWith(`read roots (antigravity): agy couldn't read ${mac.home}/.factory-read-probe-`), line);
  assert.ok(line.endsWith(`/probe.txt. It was denied permission. Add read_file(${mac.home}) to permissions.allow in ~/.gemini/antigravity-cli/settings.json, or run agy in auto mode.`), line);
  assert.deepEqual(gemini(mac.home), before);
  noProbes(mac.home);
});

test('beside Claude, Antigravity is probed while only Claude gets read rules', async () => {
  const mac = machine({ agents: ['claude', 'antigravity'], installed: ['claude', 'agy'] });
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(readLines(mac.m.output).slice(-2), ['read roots (claude): verified. A fresh claude read a new file under each root.', AGY_READS]);
  assert.deepEqual(JSON.parse(readFileSync(settings(mac.home), 'utf8')), { permissions: { allow: [readRule(mac.home)] } });
});

test('without --verify, Antigravity gets nothing and no probe', async () => {
  const mac = machine({ agents: ['antigravity'], installed: ['agy'], verify: false });
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(readLines(mac.m.output), ['read roots (antigravity): nothing added. Setup never edits agy\'s settings; run npm run setup -- --verify to check its reads.']);
  assert.ok(!mac.m.calls.some((call) => call.startsWith('agy -p Use')));
});

test('the suggestion can be replaced, missing folders and files are refused, and none grants nothing', async () => {
  const mac = machine();
  const code = join(mac.home, 'Code');
  mkdirSync(join(code, 'repo'), { recursive: true });
  writeFileSync(join(mac.home, 'notes.txt'), '');
  answer(mac, ['n', 'n', '1', '~/missing', '~/notes.txt', '~/Code/repo/..', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  const output = mac.m.output.join('\n');
  assert.match(output, /missing doesn't exist/);
  assert.match(output, /notes\.txt isn't a folder/);
  assert.deepEqual(JSON.parse(readFileSync(settings(mac.home), 'utf8')).permissions.allow, [readRule(code)]);
  noProbes(code);

  rmSync(settings(mac.home));
  answer(mac, ['n', 'n', 'none']);
  assert.equal(await mac.run(), 0);
  assert.ok(!existsSync(settings(mac.home)));
});

test('from a worktree, the suggestion is the folder holding the main checkout', async () => {
  const mac = machine();
  const main = join(mac.home, 'Code/factory');
  mkdirSync(main, { recursive: true });
  mac.m.git.common = join(main, '.git');
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(mac.m.output.includes(`  1. ${join(mac.home, 'Code')}`));
});

test('with nobody at the terminal, read roots are left alone', async () => {
  const mac = machine();
  assert.equal(await mac.run(), 0);
  assert.ok(mac.m.output.includes('read roots: not changed. Run npm run setup at a terminal to choose them.'));
  assert.ok(!existsSync(join(mac.home, '.claude')));
});

/** Fakes a successful `install.sh --build-app <staged>`: a bundle whose sources match the checkout byte for byte. */
function stagedBuild(mac: ReturnType<typeof machine>, file: string, args: string[]) {
  mac.m.calls.push(`${file} ${args.join(' ')}`);
  for (const path of BUNDLED) {
    const source = join(mac.root, 'packages/hopper', path);
    const target = join(args[2]!, 'Contents/Resources', path);
    mkdirSync(join(source, '..'), { recursive: true });
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(source, 'fixture');
    writeFileSync(target, 'fixture');
  }
  const binary = join(args[2]!, 'Contents/MacOS/FactoryHopperMenuBar');
  mkdirSync(join(binary, '..'), { recursive: true });
  writeFileSync(binary, '', { mode: 0o755 });
  return { stdout: '' };
}

for (const outcome of ['success', 'reload failure', 'build failure', 'skipped'] as const) {
  test(`menu bar relaunch: ${outcome}`, async () => {
    const mac = machine();
    if (outcome !== 'skipped') installApp(mac.home);
    if (outcome === 'reload failure') mac.m.menuFails = true;
    const exec = mac.m.deps.exec;
    mac.m.deps.exec = async (file, args, timeout) => {
      if (file === 'sh' && args[1] === '--build-app' && outcome !== 'build failure') return stagedBuild(mac, file, args);
      return exec(file, args, timeout);
    };
    assert.equal(await mac.run(), outcome === 'build failure' ? 1 : 0, mac.m.output.join('\n'));
    assert.ok(!mac.m.calls.some((call) => /^(pkill|open) /.test(call)), 'never uses pkill or open');
    const reload = mac.m.calls.filter((call) => call.endsWith('install.sh --reload-app'));
    assert.deepEqual(reload, outcome === 'build failure' || outcome === 'skipped' ? []
      : [`sh ${join(mac.root, 'packages/hopper/runner/launchd/install.sh')} --reload-app`]);
    assert.equal(mac.m.output.some((line) => line.includes('Open ~/Applications/Factory Hopper.app by hand.')), outcome === 'reload failure');
  });
}

/** A command that starts an agent run, which costs model usage. */
const agentRuns = (calls: string[]) => calls.filter((call) => /^(claude -p|codex exec) /.test(call));

test('without --verify, setup writes the configuration, launches no agent and says the live checks were skipped', async () => {
  const mac = machine({ agents: ['claude', 'codex'], verify: false });
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(agentRuns(mac.m.calls), []);
  assert.ok(!mac.m.calls.some((call) => call.includes('app-server')), 'no Codex skill listing either');
  assert.deepEqual(JSON.parse(readFileSync(settings(mac.home), 'utf8')).permissions.allow, [readRule(mac.home)], 'still grants the reads');
  noProbes(mac.home);
  assert.ok(!mac.m.output.some((line) => /verified/.test(line)), 'never reports a skipped check as passed');
  assert.equal(mac.m.output.at(-1), 'live checks: skipped. Run npm run setup -- --verify to run them.');
});

test('without --verify, the exit code reflects the configuration steps only', async () => {
  const mac = machine({ verify: false });
  mac.m.claude = claudeRun({ status: 'needs-auth' });
  mac.m.readDenied = true;
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  mac.m.gh = false;
  assert.equal(await mac.run(), 1, 'a failed configuration step still fails');
});

test('with --verify, setup runs the probe reads and each agent\'s check', async () => {
  const mac = machine({ agents: ['claude', 'codex'], verify: true });
  answer(mac, ['n', 'n', '']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.deepEqual(agentRuns(mac.m.calls).map((call) => call.split(' ').slice(0, 3).join(' ')), [
    'claude -p Use', 'codex exec --sandbox', 'claude -p Call', 'codex exec --sandbox']);
  assert.deepEqual(mac.m.output.filter((line) => /verified/.test(line)).map((line) => line.split(':')[0]),
    ['read roots (claude)', 'read roots (codex)', 'claude', 'codex']);
  assert.ok(!mac.m.output.some((line) => /skipped/.test(line)));
});

test('--verify is read from either position and never taken for an agent', () => {
  assert.deepEqual(cliArgs(['--verify', 'claude']), { agents: ['claude'], verify: true, readRoots: false, runnerOnly: false });
  assert.deepEqual(cliArgs(['claude', '--verify']), { agents: ['claude'], verify: true, readRoots: false, runnerOnly: false });
  assert.deepEqual(cliArgs(['claude', 'codex']), { agents: ['claude', 'codex'], verify: false, readRoots: false, runnerOnly: false });
  assert.deepEqual(cliArgs([]), { agents: [], verify: false, readRoots: false, runnerOnly: false });
});

test('existing read grants skip the chooser and still get verified', async () => {
  const mac = machine();
  mkdirSync(join(mac.home, '.claude'));
  writeFileSync(settings(mac.home), JSON.stringify({ permissions: { allow: [readRule(mac.home)] } }));
  answer(mac, ['n']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(!mac.m.questions.some(({ question }) => question.startsWith('Press Enter to grant')));
  assert.ok(mac.m.output.some((line) => /already granted.*npm run setup -- --read-roots/.test(line)));
  assert.match(readLines(mac.m.output).at(-1)!, /verified/);
});

test('--read-roots parses in either position and reopens the chooser for existing grants', async () => {
  for (const args of [['--read-roots', 'claude'], ['claude', '--read-roots']]) {
    assert.deepEqual(cliArgs(args), { agents: ['claude'], verify: false, readRoots: true, runnerOnly: false });
  }
  const mac = machine();
  Object.assign(mac.m.deps, cliArgs(['claude', '--read-roots']));
  mkdirSync(join(mac.home, '.claude'));
  writeFileSync(settings(mac.home), JSON.stringify({ permissions: { allow: [readRule(mac.home)] } }));
  answer(mac, ['n', 'n', 'none']);
  assert.equal(await mac.run(), 0, mac.m.output.join('\n'));
  assert.ok(mac.m.questions.some(({ question }) => question.startsWith('Press Enter to grant')));
  assert.ok(mac.m.output.includes('read roots: none chosen, nothing changed.'));
});
