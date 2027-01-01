// Operator tooling only: Linear access/refresh tokens never leave the Worker.
import { spawn, spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseSettings } from '../settings.ts';
import { readConfig, sha256, type Config } from './auth.ts';

type State = Partial<Record<'accountId' | 'name' | 'machine' | 'orgId' | 'adminSecret' | 'bearerSecret' |
  'clientId' | 'clientSecret' | 'webhookSecret' | 'origin' | 'registrationUrl' | 'githubOwner', string>> & {
  config?: Config; uploading?: boolean; uploaded?: boolean; githubAsked?: boolean;
};
export type SetupIO = {
  ask(key: string, label: string, secret?: boolean): Promise<string>;
  command(args: string[], input?: string): Promise<string>;
  say(message: string): void;
  open(url: string): Promise<void>;
};
const random = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
const DEFAULT_FILE = fileURLToPath(new URL('../.cloud-inbox.local.json', import.meta.url));

async function load(file: string): Promise<State> {
  try {
    await chmod(file, 0o600);
    return JSON.parse(await readFile(file, 'utf8')) as State;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Cannot read setup checkpoint. Restore its backup; do not replace a working installation.');
  }
}
async function save(file: string, state: State) {
  await writeFile(`${file}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
  await chmod(`${file}.tmp`, 0o600);
  await rename(`${file}.tmp`, file);
}
/** The Worker secrets that hold `config`, as `readConfig` reads them. */
const secrets = (config?: Partial<Config>) => ({ LINEAR_ORG_ID: config?.orgId, ADMIN_SECRET: config?.adminSecret,
  LINEAR_CLIENT_ID: config?.app?.clientId, LINEAR_CLIENT_SECRET: config?.app?.clientSecret,
  LINEAR_WEBHOOK_SECRET: config?.app?.webhookSecret, MACHINES: JSON.stringify(config?.machines),
  VIEWERS: JSON.stringify(config?.viewers ?? {}) });
function validate(state: State): Config {
  const result = readConfig(secrets(state.config));
  if (typeof result === 'string') throw new Error(result);
  if (!state.machine || !Object.hasOwn(result.machines, state.machine)) throw new Error('Saved machine key is missing. Restore the checkpoint.');
  return result;
}
async function wranglerConfig(file: string, state: State) {
  if (!state.name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(state.name) ||
    !state.accountId || !/^[a-zA-Z0-9-]+$/.test(state.accountId)) throw new Error('Invalid Worker name or account ID.');
  const template = await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const toml = template.replace(/^name = .*$/m, `name = ${JSON.stringify(state.name)}\naccount_id = ${JSON.stringify(state.accountId)}`)
    .replace(/^main = .*$/m, `main = ${JSON.stringify(fileURLToPath(new URL('./worker.ts', import.meta.url)))}`);
  await writeFile(`${file}.toml`, toml, { mode: 0o600 });
  return ['--config', `${file}.toml`];
}

/**
 * Opens GitHub's token page prefilled for the PR check, then stores the pasted token only as
 * a Worker secret, never in the checkpoint. An empty owner or token skips it.
 */
async function askGithubToken(file: string, state: State, io: SetupIO, run: SetupIO['command']) {
  const owner = state.githubOwner
    ?? (await io.ask('githubOwner', 'GitHub user or org that owns the private repos Hopper works in (Enter to skip)')).trim();
  if (owner) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error('Use a GitHub user or org name. Rerun setup.');
    state.githubOwner = owner;
    await save(file, state);
    // GitHub can't preselect repository access, so the operator chooses it.
    const url = new URL('https://github.com/settings/personal-access-tokens/new');
    url.search = new URLSearchParams({ name: 'Hopper PR check',
      description: 'Lets Cloud Inbox read pull requests in private repos for Hopper.',
      target_name: owner, expires_in: 'none', pull_requests: 'read', actions: 'read', statuses: 'read' }).toString();
    io.say('Create the GitHub token on this prefilled page: under Repository access, choose All repositories, check that Pull requests, Actions and Commit statuses are still Read-only, then generate it.');
    io.say(url.href);
    await io.open(url.href).catch(() => io.say('Could not open a browser; open the link above.'));
    const token = (await io.ask('githubToken', 'GitHub token', true)).trim();
    if (token) await run(['secret', 'put', 'GITHUB_TOKEN'], token);
  }
  state.githubAsked = true;
  await save(file, state);
}

export async function setup(file: string, io: SetupIO): Promise<void> {
  const state = await load(file);
  const fill = async (key: keyof State, label: string, secret = false) => {
    if (state[key]) return;
    const answer = (await io.ask(key, label, secret)).trim();
    if (!answer) throw new Error(`${key} is required. Rerun setup to resume.`);
    if (['name', 'machine'].includes(key) && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(answer)) throw new Error('Use lowercase letters, digits and hyphens, at most 63 characters. Rerun setup.');
    if (key === 'accountId' && !/^[a-zA-Z0-9-]+$/.test(answer)) throw new Error('Invalid account ID. Rerun setup.');
    Object.assign(state, { [key]: answer });
    await save(file, state);
  };
  await fill('accountId', 'Cloudflare account ID (from your account dashboard)');
  await fill('name', 'Worker name (use the existing name on upgrades; e.g. factory-cloud-inbox)');
  const flags = await wranglerConfig(file, state);
  const run = (args: string[], input?: string) => io.command([...args, ...flags], input);
  if (!state.origin) {
    // Check before deploying: a lost checkpoint must never rotate existing remote secrets.
    const remote = JSON.parse(await run(['secret', 'list'])) as unknown[];
    if (remote.length) {
      throw new Error('This Worker already has secrets. Restore the original checkpoint before setup.');
    }
    const deployed = await run(['deploy', '--keep-vars']);
    const origin = deployed.match(/https:\/\/[a-z0-9.-]+\.workers\.dev\b/)?.[0];
    if (!origin) throw new Error('No workers.dev URL returned. Enable workers.dev for this supported setup path, then rerun.');
    state.origin = origin;
    await save(file, state);
  }
  if (!state.config) {
    await fill('machine', 'Stable machine key (e.g. example-machine; never rename an existing key)');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(state.machine!)) throw new Error('Invalid machine key. Use lowercase letters, digits and hyphens, at most 63 characters.');
    await fill('orgId', 'Linear workspace organization UUID (from your admin or Linear MCP)');
    state.adminSecret ??= random();
    state.bearerSecret ??= random();
    if (!state.registrationUrl) {
      const url = new URL('https://linear.app/settings/api/applications/new');
      url.search = new URLSearchParams({ distribution: 'private', 'developer.name': 'Factory operator',
        'oauth.client_name': 'Hopper', 'oauth.client_uri': `${state.origin}/hopper`,
        'oauth.redirect_uris': `${state.origin}/hopper/callback`,
        'oauth.grant_types': 'authorization_code', 'webhook.enabled': 'true',
        'webhook.url': `${state.origin}/hopper/webhook`, 'webhook.resourceTypes': 'AgentSessionEvent' }).toString();
      // Linear reads a repeated parameter as a list; closeout jobs need Attachment events, and
      // a second delegation of an issue arrives only as an Inbox notification.
      url.searchParams.append('webhook.resourceTypes', 'Attachment');
      url.searchParams.append('webhook.resourceTypes', 'AppUserNotification');
      state.registrationUrl = url.href;
    }
    await save(file, state);
    io.say('One-time Linear approval: create the private app on this prefilled page; keep webhook delivery enabled.');
    io.say(state.registrationUrl);
    await io.open(state.registrationUrl);
    await fill('clientId', 'App client ID');
    await fill('clientSecret', 'App client secret', true);
    await fill('webhookSecret', 'App webhook signing secret', true);
    state.config = { orgId: state.orgId!, adminSecret: state.adminSecret!,
      app: { clientId: state.clientId!, clientSecret: state.clientSecret!, webhookSecret: state.webhookSecret! },
      machines: { [state.machine!]: state.bearerSecret! } };
    await save(file, state);
  }
  const config = validate(state);
  if (!state.uploaded) {
    const remote = JSON.parse(await run(['secret', 'list'])) as unknown[];
    if (remote.length && !state.uploading) {
      throw new Error('Remote secrets appeared during setup. Restore the original checkpoint before continuing.');
    }
    state.uploading = true;
    await save(file, state);
    await run(['secret', 'bulk'], JSON.stringify(secrets(config)));
    state.uploaded = true;
    await save(file, state);
  }
  if (!state.githubAsked) await askGithubToken(file, state, io, run);
  io.say(`Setup URL: ${state.origin}/hopper/install`);
  io.say('Run npm run inbox -- connect to authorize, then npm run inbox -- status to check access.');
  io.say('Owner authentication is saved in the private checkpoint. Back it up securely.');
}

/** Deliberate correction/rotation of app credentials, preserving all machine authorities. */
export async function credentials(file: string, io: SetupIO): Promise<void> {
  const state = await load(file);
  const config = validate(state);
  const clientId = (await io.ask('clientId', 'Original app client ID (correct a typo; do not replace a working app)')).trim();
  const clientSecret = (await io.ask('clientSecret', 'App client secret', true)).trim();
  const webhookSecret = (await io.ask('webhookSecret', 'App webhook signing secret', true)).trim();
  state.config = { ...config, app: { clientId, clientSecret, webhookSecret } };
  validate(state);
  state.uploaded = false;
  state.uploading = true;
  await save(file, state);
  await setup(file, io);
}

/** Sets or replaces the GitHub token, for example when it expires. */
export async function githubToken(file: string, io: SetupIO): Promise<void> {
  const state = await load(file);
  validate(state);
  if (!state.uploaded) throw new Error('Run setup first.');
  const flags = await wranglerConfig(file, state);
  await askGithubToken(file, state, io, (args, input) => io.command([...args, ...flags], input));
}

/**
 * Stores the GitHub App Autopilot writes as: its id, and its private key read from the file
 * GitHub downloaded. The key goes only into a Worker secret, as PKCS#8, which the Worker can
 * import; it is never printed, passed in argv or saved in the checkpoint. Rerun to rotate it.
 */
export async function githubApp(file: string, io: SetupIO): Promise<void> {
  const state = await load(file);
  validate(state);
  if (!state.uploaded) throw new Error('Run setup first.');
  const flags = await wranglerConfig(file, state);
  const appId = (await io.ask('githubAppId', 'GitHub App ID (the number on the App\'s settings page)')).trim();
  if (!/^\d+$/.test(appId)) throw new Error('A GitHub App ID is a number. Rerun github-app.');
  // A pasted key spans lines, which one hidden prompt can't read; a dragged-in path may be quoted.
  const path = (await io.ask('githubAppKeyFile', 'Path to the private key file GitHub downloaded (.pem)', true)).trim().replace(/^(['"])(.*)\1$/, '$2');
  let key: string;
  try {
    const parsed = createPrivateKey(await readFile(path, 'utf8'));
    if (parsed.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
    key = parsed.export({ type: 'pkcs8', format: 'pem' }) as string;
  } catch (caught) {
    // Node's own error could quote the file.
    throw new Error(`${(caught as NodeJS.ErrnoException).code === 'ENOENT' ? 'No file at that path; type it in full, with no ~ or backslashes'
      : 'That file is not a GitHub App private key'}. Rerun github-app.`);
  }
  await io.command(['secret', 'bulk', ...flags], JSON.stringify({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: key }));
  io.say('Stored. Delete the downloaded key file, then list the repos under Autopilot repos on the owner page.');
}

/**
 * Stores the WorkOS API key, Client ID and owner ids as Worker secrets in one upload, so Cloud
 * Inbox never sees one without the others, plus a session secret the first time. None goes in the
 * checkpoint. On a rerun, Enter keeps a saved value, and keeping the session secret keeps sessions.
 */
export async function workos(file: string, io: SetupIO): Promise<void> {
  const state = await load(file);
  validate(state);
  if (!state.uploaded) throw new Error('Run setup first.');
  const flags = await wranglerConfig(file, state);
  const saved = new Set((JSON.parse(await io.command(['secret', 'list', ...flags])) as { name: string }[]).map(({ name }) => name));
  const ask = async (secret: string, key: string, label: string, hidden: boolean) =>
    (await io.ask(key, `${label}${saved.has(secret) ? '; Enter keeps the saved value' : ''}`, hidden)).trim();
  const apiKey = await ask('WORKOS_API_KEY', 'workosApiKey', 'WorkOS API key (sk_…)', true);
  const clientId = await ask('WORKOS_CLIENT_ID', 'workosClientId', 'WorkOS Client ID (client_…)', true);
  const ownerIds = [...new Set((await ask('WORKOS_OWNER_IDS', 'workosOwnerIds', 'WorkOS user id of every owner (user_…), separated by spaces', false))
    .split(/[\s,]+/).filter(Boolean))];
  const kept = (value: string, secret: string) => !value && saved.has(secret);
  if (!kept(apiKey, 'WORKOS_API_KEY') && !apiKey.startsWith('sk_')) throw new Error('That is not a WorkOS API key; it starts with sk_. Rerun workos.');
  if (!kept(clientId, 'WORKOS_CLIENT_ID') && !clientId.startsWith('client_')) throw new Error('That is not a WorkOS Client ID; it starts with client_. Rerun workos.');
  if (!kept(ownerIds.join(), 'WORKOS_OWNER_IDS') && !(ownerIds.length && ownerIds.every((id) => /^user_[A-Za-z0-9]+$/.test(id)))) {
    throw new Error('List at least one WorkOS user id; each starts with user_. Rerun workos.');
  }
  const changed = {
    ...(apiKey && { WORKOS_API_KEY: apiKey }), ...(clientId && { WORKOS_CLIENT_ID: clientId }),
    ...(ownerIds.length && { WORKOS_OWNER_IDS: JSON.stringify(ownerIds) }),
    ...(!saved.has('SESSION_SECRET') && { SESSION_SECRET: random() }),
  };
  if (!Object.keys(changed).length) return io.say('Nothing changed.');
  await io.command(['secret', 'bulk', ...flags], JSON.stringify(changed));
  io.say(`Stored. Sign in at ${state.origin}/hopper/ once WorkOS lists ${state.origin}/hopper/auth/callback as a redirect URI.`);
}

/** Replaces the session secret, which ends every owner session. The owner password stays the same. */
export async function signOutAll(file: string, io: SetupIO): Promise<void> {
  const state = await load(file);
  validate(state);
  if (!state.uploaded) throw new Error('Run setup first.');
  await io.command(['secret', 'put', 'SESSION_SECRET', ...await wranglerConfig(file, state)], random());
  io.say('Signed everyone out of the owner page. Owners can sign in again.');
}

/**
 * Issues a viewer secret, which reads the pool and nothing else, and prints it once.
 * Cloud Inbox and the checkpoint keep only its hash. Reusing a name replaces that viewer.
 */
export async function viewer(file: string, name: string, io: SetupIO): Promise<void> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    throw new Error('Name the viewer with lowercase letters, digits and hyphens, at most 63 characters.');
  }
  const state = await load(file);
  const config = validate(state);
  if (!state.uploaded || !state.origin) throw new Error('Run setup first.');
  const secret = random();
  state.config = { ...config, viewers: { ...config.viewers, [name]: await sha256(secret) } };
  state.uploaded = false;
  state.uploading = true;
  await save(file, state);
  await setup(file, io);
  io.say(`Viewer ${name}: ${secret}`);
  io.say('This is the only time it is shown. It reads GET /hopper/pool and nothing else.');
}

/**
 * `settings import [file]` uploads the pool settings from a Runner config (only its five pool keys)
 * with the owner password; `settings show` prints what Cloud Inbox holds.
 */
export async function poolSettings(file: string, args: string[], say: (message: string) => void, request: typeof fetch = fetch): Promise<void> {
  const [action, source = join(homedir(), '.config/factory-hopper/config.json')] = args;
  if (action !== 'import' && action !== 'show') throw new Error('Use settings import [file] or settings show.');
  let body: string | undefined;
  if (action === 'import') {
    let raw: unknown;
    try { raw = JSON.parse(await readFile(source, 'utf8')); } catch { throw new Error(`Cannot read ${source} as JSON.`); }
    // Checked here too, so a bad file names its key before anything is sent; it keeps only the known keys.
    body = JSON.stringify(parseSettings(raw));
  }
  const state = await load(file);
  const config = validate(state);
  if (!state.uploaded || !state.origin) throw new Error('Run setup first.');
  const response = await request(`${state.origin}/hopper/settings`, {
    method: body ? 'PUT' : 'GET', body, signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Basic ${Buffer.from(`owner:${config.adminSecret}`).toString('base64')}`, 'Content-Type': 'application/json' },
  });
  if (action === 'show' && response.status === 404) throw new Error('No pool settings saved yet. Run settings import.');
  // Cloud Inbox's own refusals name a key, never a value.
  if (!response.ok) throw new Error(`Cloud Inbox refused the settings (${response.status}): ${(await response.text()).slice(0, 200)}`);
  say(body ? 'Uploaded pool settings. Every Runner uses them from its next claim.' : JSON.stringify(await response.json(), null, 2));
}

async function main() {
  process.umask(0o077);
  const action = process.argv[2] ?? 'setup';
  const file = DEFAULT_FILE;
  const command: SetupIO['command'] = (args, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)), ...args],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    let output = '';
    let diagnostic = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { diagnostic += data; });
    child.on('error', () => reject(new Error('Cannot start Wrangler. Run npm ci --ignore-scripts.')));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('close', (code) => code === 0 ? resolve(output) : args[0] === 'secret' && args[1] === 'list' && /(?:code: 10007|Worker [^\n]+ not found\.)/.test(output + diagnostic) ? resolve('[]') : reject(new Error(`Wrangler ${args[0]} failed. Check login, account ID and Workers/Durable Object permissions. No secrets were logged.`)));
  });
  const open = async (url: string) => {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
      child.on('error', () => reject(new Error('Could not open browser. Open the setup URL manually.')));
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Could not open browser.')));
    });
  };
  if (action === 'login') {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)), 'login'], { stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Cloudflare login failed.')));
    });
    return;
  }
  if (action === 'setup' || action === 'credentials' || action === 'github-token' || action === 'github-app' || action === 'workos' || action === 'sign-out-all' || action === 'viewer') {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    try {
      const run = action === 'viewer' ? (f: string, io: SetupIO) => viewer(f, process.argv[3] ?? '', io)
        : { setup, credentials, 'github-token': githubToken, 'github-app': githubApp, workos, 'sign-out-all': signOutAll }[action];
      await run(file, { command, open, say: console.log, async ask(_key, label, secret) {
        if (!secret) return rl.question(`${label}: `);
        // Disable terminal echo while reading credentials; never put them in argv or logs.
        console.log(`${label} (input hidden):`);
        if (process.stdin.isTTY && spawnSync('stty', ['-echo'], { stdio: 'inherit' }).status !== 0) {
          throw new Error('Could not hide input. No credential was read.');
        }
        try { return await rl.question(''); }
        finally {
          if (process.stdin.isTTY) spawnSync('stty', ['echo'], { stdio: 'inherit' });
          console.log();
        }
      } });
    } finally { rl.close(); }
    return;
  }
  if (action === 'settings') return poolSettings(file, process.argv.slice(3), console.log);
  if (!['update', 'connect', 'reconnect', 'status', 'disconnect'].includes(action)) throw new Error('Use login, setup, credentials, github-token, github-app, workos, sign-out-all, viewer <name>, update, connect, reconnect, status, disconnect, settings import [file] or settings show.');
  const state = await load(file);
  const config = validate(state);
  if (!state.uploaded || !state.origin) throw new Error('Run setup first.');
  if (action === 'update') {
    await command(['deploy', '--keep-vars', ...await wranglerConfig(file, state)]);
    console.log('Updated code; configuration, tokens and jobs preserved.');
    return;
  }
  const route = action === 'connect' || action === 'reconnect' ? 'install' : action;
  const response = await fetch(`${state.origin}/hopper/${route}`, {
    method: action === 'disconnect' ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Basic ${Buffer.from(`owner:${config.adminSecret}`).toString('base64')}` },
  });
  if (route === 'install') {
    const location = response.headers.get('location');
    if (response.status !== 302 || !location || new URL(location).origin !== 'https://linear.app') {
      throw new Error('Could not begin connection. Check owner credentials, configuration, or finish a pending disconnect.');
    }
    await open(location);
    console.log('Approve in Linear, then run status. Tokens remain inside Cloud Inbox.');
  } else {
    if (!response.ok) throw new Error('Cloud Inbox could not verify the operation. Check owner credentials and Linear app access; retry disconnect or reconnect as appropriate.');
    console.log(action === 'status' ? (await response.json() as { connected: boolean }).connected
      ? 'Connected: workspace and app identity verified against Linear.' : 'Disconnected. Run connect.'
      : 'Disconnected: access and refresh revocation verified; jobs preserved.');
  }
}
if (import.meta.main) main().catch((error: unknown) => {
  // Unexpected provider/JSON errors may contain secrets; only report our own fixed diagnostics.
  console.error(error instanceof Error && !['SyntaxError', 'TypeError'].includes(error.name) ? error.message : 'Setup failed. Check account access and saved configuration, then rerun.');
  process.exitCode = 1;
});
