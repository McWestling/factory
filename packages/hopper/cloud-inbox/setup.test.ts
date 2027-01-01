import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { handleSettings } from './routes.ts';
import { setup, credentials, githubApp, githubToken, poolSettings, signOutAll, viewer, workos, type SetupIO } from './setup.ts';

test('setup resumes an interrupted registration and reruns without changing credentials or redeploying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  const commands: string[][] = [];
  let interrupted = true;
  const answers: Record<string, string> = {
    accountId: 'account-example', name: 'factory-cloud-inbox', machine: 'example-machine',
    orgId: 'org-example', clientId: 'client-example', clientSecret: 'private-client', webhookSecret: 'private-webhook', githubOwner: '',
  };
  const io: SetupIO = {
    async ask(key) {
      if (key === 'clientSecret' && interrupted) throw new Error('interrupted');
      return answers[key]!;
    },
    async command(args) {
      commands.push(args);
      if (args.includes('list')) return '[]';
      if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
      return '';
    },
    say() {}, async open() {},
  };
  try {
    await assert.rejects(setup(file, io), /interrupted/);
    const before = JSON.parse(await readFile(file, 'utf8'));
    interrupted = false;
    await setup(file, io);
    const installed = await readFile(file, 'utf8');
    assert.equal(JSON.parse(installed).adminSecret, before.adminSecret);
    assert.equal(JSON.parse(installed).bearerSecret, before.bearerSecret);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const deploys = commands.filter((args) => args.includes('deploy')).length;
    await setup(file, { ...io, async ask() { throw new Error('rerun must not prompt'); } });
    assert.equal(await readFile(file, 'utf8'), installed);
    assert.equal(commands.filter((args) => args.includes('deploy')).length, deploys);
    const manifest = new URL(JSON.parse(installed).registrationUrl);
    assert.equal(manifest.searchParams.get('distribution'), 'private');
    assert.deepEqual(manifest.searchParams.getAll('webhook.resourceTypes'), ['AgentSessionEvent', 'Attachment', 'AppUserNotification']);
    assert.equal(manifest.searchParams.get('webhook.enabled'), 'true');
    assert.equal(manifest.searchParams.get('oauth.client_name'), 'Hopper');
    assert.equal(manifest.searchParams.get('oauth.redirect_uris'), 'https://factory-cloud-inbox.example.workers.dev/hopper/callback');
    const toml = await readFile(`${file}.toml`, 'utf8');
    assert.match(toml, /^\[observability\]\nenabled = true\nredact_query_string = true$/m);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('setup refuses remote secrets without the original checkpoint before deploying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const commands: string[][] = [];
  try {
    await assert.rejects(setup(join(dir, 'setup.local.json'), {
      async ask(key) { return key === 'accountId' ? 'account-example' : 'factory-cloud-inbox'; },
      async command(args) { commands.push(args); return '[{"name":"MACHINES"}]'; },
      say() {}, async open() {},
    }), /already has secrets/);
    assert.equal(commands.some((args) => args.includes('deploy')), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an interrupted secret upload retries the identical complete configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  let uploaded: string | undefined;
  let fail = true;
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook', githubOwner: '' };
  const io: SetupIO = {
    async ask(key) { return answers[key]!; }, say() {}, async open() {},
    async command(args, input) {
      if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
      if (args.includes('list')) return uploaded ? '[{"name":"MACHINES"}]' : '[]';
      if (args.includes('bulk')) {
        if (uploaded) assert.equal(input, uploaded);
        uploaded = input;
        if (fail) throw new Error('network interrupted');
      }
      return '';
    },
  };
  try {
    await assert.rejects(setup(file, io), /network interrupted/);
    fail = false;
    await setup(file, io);
    const secrets = JSON.parse(uploaded!);
    assert.equal(secrets.LINEAR_CLIENT_SECRET, 'secret');
    assert.deepEqual(Object.keys(JSON.parse(secrets.MACHINES)), ['example-machine']);
    assert.equal(JSON.parse(secrets.MACHINES)['example-machine'].length, 64);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('guided credential correction preserves owner, machine authority and identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'wrong-secret', webhookSecret: 'webhook', githubOwner: '' };
  let upload = '';
  const io: SetupIO = {
    async ask(key) { return answers[key]!; }, say() {}, async open() {},
    async command(args, input) {
      if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
      if (args.includes('bulk')) upload = input!;
      return args.includes('list') ? '[]' : '';
    },
  };
  try {
    await setup(file, io);
    const before = JSON.parse(await readFile(file, 'utf8'));
    answers.clientSecret = 'corrected-secret';
    await credentials(file, io);
    const after = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(after.machine, before.machine);
    assert.equal(after.name, before.name);
    assert.equal(after.config.adminSecret, before.config.adminSecret);
    assert.equal(after.config.machines['example-machine'], before.config.machines['example-machine']);
    assert.equal(JSON.parse(upload).LINEAR_CLIENT_SECRET, 'corrected-secret');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const owner of ['', 'example-org']) {
  test(`setup ${owner ? 'opens a prefilled GitHub token page and stores the token as a Worker secret' : 'skips the GitHub token on an empty owner'}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
    const file = join(dir, 'setup.local.json');
    const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
      machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook',
      githubOwner: owner, githubToken: 'github-token-example' };
    const asked: string[] = [];
    const hidden: string[] = [];
    const opened: string[] = [];
    const puts: [string[], string | undefined][] = [];
    const io: SetupIO = {
      async ask(key, _label, secret) { asked.push(key); if (secret) hidden.push(key); return answers[key]!; },
      say() {}, async open(url) { opened.push(url); },
      async command(args, input) {
        if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
        if (args.includes('bulk')) assert.equal(JSON.parse(input!).GITHUB_TOKEN, undefined);
        if (args.includes('put')) puts.push([args.slice(0, 3), input]);
        return args.includes('list') ? '[]' : '';
      },
    };
    try {
      await setup(file, io);
      const github = opened.filter((url) => url.startsWith('https://github.com/'));
      if (!owner) {
        assert.deepEqual([github, puts, asked.includes('githubToken')], [[], [], false]);
      } else {
        assert.equal(github.length, 1);
        const page = new URL(github[0]!);
        assert.equal(page.origin + page.pathname, 'https://github.com/settings/personal-access-tokens/new');
        assert.deepEqual(Object.fromEntries(page.searchParams), { name: 'Hopper PR check',
          description: 'Lets Cloud Inbox read pull requests in private repos for Hopper.',
          target_name: 'example-org', expires_in: 'none', pull_requests: 'read', actions: 'read', statuses: 'read' });
        assert.ok(hidden.includes('githubToken'));
        assert.deepEqual(puts, [[['secret', 'put', 'GITHUB_TOKEN'], 'github-token-example']]);
      }
      assert.doesNotMatch(await readFile(file, 'utf8'), /github-token-example/);
      await setup(file, { ...io, async ask() { throw new Error('rerun must not prompt'); } });
      // Replacing the token reuses the saved owner.
      asked.length = 0;
      answers.githubOwner = 'example-org';
      answers.githubToken = 'github-token-rotated';
      await githubToken(file, io);
      assert.deepEqual(asked, owner ? ['githubToken'] : ['githubOwner', 'githubToken']);
      assert.deepEqual(puts.at(-1), [['secret', 'put', 'GITHUB_TOKEN'], 'github-token-rotated']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test('setup refuses a GitHub owner that is not a GitHub name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook',
    githubOwner: 'evil.example/x?y' };
  try {
    await assert.rejects(setup(join(dir, 'setup.local.json'), {
      async ask(key) { return answers[key]!; }, say() {}, async open() {},
      async command(args) { return args.includes('deploy') ? 'https://factory-cloud-inbox.example.workers.dev' : args.includes('list') ? '[]' : ''; },
    }), /GitHub user or org name/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a viewer secret is printed once, uploaded only as its hash, and leaves other credentials alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook', githubOwner: '' };
  let upload = '';
  const said: string[] = [];
  const io: SetupIO = {
    async ask(key) { return answers[key]!; }, say(message) { said.push(message); }, async open() {},
    async command(args, input) {
      if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
      if (args.includes('bulk')) upload = input!;
      return args.includes('list') ? '[]' : '';
    },
  };
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  try {
    await setup(file, io);
    const before = JSON.parse(await readFile(file, 'utf8'));
    said.length = 0;
    await viewer(file, 'example-viewer', { ...io, async ask() { throw new Error('viewer must not prompt'); } });
    const printed = said.map((line) => line.match(/[0-9a-f]{64}/)?.[0]).filter(Boolean);
    assert.equal(printed.length, 1);
    const secret = printed[0]!;
    const checkpoint = await readFile(file, 'utf8');
    assert.ok(!checkpoint.includes(secret));
    const uploaded = JSON.parse(upload);
    assert.deepEqual(JSON.parse(uploaded.VIEWERS), { 'example-viewer': hash(secret) });
    assert.equal(uploaded.MACHINES, JSON.stringify(before.config.machines));
    assert.equal(uploaded.ADMIN_SECRET, before.config.adminSecret);

    await viewer(file, 'other-viewer', io);
    assert.deepEqual(Object.keys(JSON.parse(JSON.parse(upload).VIEWERS)), ['example-viewer', 'other-viewer']);
    await assert.rejects(viewer(file, 'Bad/Name', io), /lowercase/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('workos stores the API key, Client ID, owner ids and a random session secret together, never saved; a rerun keeps what Enter skips', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook', githubOwner: '',
    workosApiKey: ' sk_test_example ', workosClientId: 'client_example', workosOwnerIds: ' user_01ABC, user_02DEF user_01ABC' };
  let remote = '[]';
  const hidden: string[] = [];
  const uploads: string[] = [];
  const said: string[] = [];
  const io: SetupIO = {
    async ask(key, _label, secret) { if (secret) hidden.push(key); return answers[key]!; }, say(message) { said.push(message); }, async open() {},
    async command(args, input) {
      if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
      if (args.includes('bulk') || args.includes('put')) uploads.push(args.includes('put') ? JSON.stringify({ [args[2]!]: input }) : input!);
      return args.includes('list') ? remote : '';
    },
  };
  try {
    await assert.rejects(workos(file, io));
    assert.equal(uploads.length, 0);
    await setup(file, io);
    uploads.length = 0;
    hidden.length = 0;
    await workos(file, io);
    assert.deepEqual(hidden, ['workosApiKey', 'workosClientId']);
    const { SESSION_SECRET: first, ...rest } = JSON.parse(uploads[0]!);
    assert.deepEqual(rest, { WORKOS_API_KEY: 'sk_test_example', WORKOS_CLIENT_ID: 'client_example', WORKOS_OWNER_IDS: '["user_01ABC","user_02DEF"]' });
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.ok(!said.join('\n').includes(first));
    const checkpoint = await readFile(file, 'utf8');
    assert.doesNotMatch(checkpoint, /sk_test_example|client_example/);
    assert.ok(!checkpoint.includes(first));
    for (const [key, value] of [['workosApiKey', ''], ['workosClientId', ''], ['workosOwnerIds', ' '], ['workosApiKey', 'client_example'],
      ['workosClientId', 'sk_test_example'], ['workosOwnerIds', 'owner@example.com'], ['workosOwnerIds', 'user_01ABC sk_test_example']]) {
      await assert.rejects(workos(file, { ...io, async ask(k) { return k === key ? value! : answers[k]!; } }),
        (error: Error) => /WorkOS/.test(error.message) && !/sk_test_example/.test(error.message));
    }
    assert.equal(uploads.length, 1);

    // An install from before owner ids has only the first two: Enter keeps them, and the rest is added.
    remote = '[{"name":"WORKOS_API_KEY"},{"name":"WORKOS_CLIENT_ID"}]';
    await workos(file, { ...io, async ask(k) { return k === 'workosOwnerIds' ? 'user_01ABC' : ''; } });
    assert.deepEqual(Object.keys(JSON.parse(uploads.at(-1)!)).sort(), ['SESSION_SECRET', 'WORKOS_OWNER_IDS']);
    // Changing the list alone signs nobody else out.
    remote = '[{"name":"WORKOS_API_KEY"},{"name":"WORKOS_CLIENT_ID"},{"name":"WORKOS_OWNER_IDS"},{"name":"SESSION_SECRET"}]';
    await workos(file, { ...io, async ask(k) { return k === 'workosOwnerIds' ? 'user_02DEF' : ''; } });
    assert.deepEqual(JSON.parse(uploads.at(-1)!), { WORKOS_OWNER_IDS: '["user_02DEF"]' });

    const count = uploads.length;
    await workos(file, { ...io, async ask() { return ''; } });
    assert.equal(uploads.length, count, 'Enter for everything uploads nothing');

    // Signing everyone out replaces only the session secret, and asks for nothing.
    await signOutAll(file, { ...io, async ask() { throw new Error('sign-out-all must not prompt'); } });
    const { SESSION_SECRET: second, ...others } = JSON.parse(uploads.at(-1)!);
    assert.deepEqual(others, {});
    assert.match(second, /^[0-9a-f]{64}$/);
    assert.notEqual(second, first);
    assert.ok(!said.join('\n').includes(second) && !(await readFile(file, 'utf8')).includes(second));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('settings import uploads only the five pool settings from a Runner config, and show prints them back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook', githubOwner: '' };
  const io: SetupIO = {
    async ask(key) { return answers[key]!; }, say() {}, async open() {},
    async command(args) { return args.includes('deploy') ? 'https://factory-cloud-inbox.example.workers.dev' : args.includes('list') ? '[]' : ''; },
  };
  const pool = { allowedCreatorIds: ['user-example'], models: { One: { agent: 'claude', model: 'one' } },
    levels: { light: ['One'], standard: ['One'], deep: ['One'] }, skill: 'do-implement', refineRepo: 'owner/repo' };
  try {
    await setup(file, io);
    const { config } = JSON.parse(await readFile(file, 'utf8'));
    let saved: unknown = null;
    const sent: string[] = [];
    const request = (async (url: string, init: RequestInit) => {
      sent.push(`${init.method} ${url} ${init.body ?? ''}`);
      return handleSettings(new Request(url, init), config, { async settings() { return saved as never; }, async saveSettings(value) { saved = value; return true; } });
    }) as typeof fetch;
    const said: string[] = [];
    const say = (message: string) => { said.push(message); };

    await assert.rejects(poolSettings(file, ['show'], say, request), /No pool settings saved yet\. Run settings import/);
    const runner = join(dir, 'config.json');
    await writeFile(runner, JSON.stringify({ inboxUrl: 'https://inbox.example/hopper', bearerSecret: 'bearer-private', machine: 'Factory mac', ...pool }));
    await poolSettings(file, ['import', runner], say, request);
    assert.deepEqual(saved, pool);
    assert.ok(sent.every((line) => line.includes('https://factory-cloud-inbox.example.workers.dev/hopper/settings') && !line.includes('bearer-private')));
    said.length = 0;
    await poolSettings(file, ['show'], say, request);
    assert.deepEqual(JSON.parse(said.join('\n')), pool);

    await writeFile(runner, JSON.stringify({ ...pool, levels: { ...pool.levels, deep: ['unknown-model'] } }));
    await assert.rejects(poolSettings(file, ['import', runner], say, request), /setting `levels\.deep` must be/);
    assert.deepEqual(saved, pool, 'a bad file uploads nothing');
    for (const text of ['null', '[]']) {
      await writeFile(runner, text);
      await assert.rejects(poolSettings(file, ['import', runner], say, request), /settings must be a JSON object/);
    }
    await assert.rejects(poolSettings(file, ['import', join(dir, 'missing.json')], say, request), /Cannot read .*missing\.json/);
    await assert.rejects(poolSettings(file, ['forget'], say, request), /settings import \[file\] or settings show/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('github-app stores the App id and the key from GitHub\'s file as one upload, never printed or saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
  const file = join(dir, 'setup.local.json');
  // GitHub downloads PKCS#1, which a Worker can't import.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const keyBody = privateKey.split('\n')[1]!;
  await writeFile(join(dir, 'app.pem'), privateKey);
  await writeFile(join(dir, 'not-a-key.pem'), `not a key ${keyBody}`);
  const answers: Record<string, string> = { accountId: 'account-example', name: 'factory-cloud-inbox',
    machine: 'example-machine', orgId: 'org-example', clientId: 'client-example', clientSecret: 'secret', webhookSecret: 'webhook', githubOwner: '',
    githubAppId: ' 12345 ', githubAppKeyFile: `'${join(dir, 'app.pem')}' ` };
  const hidden: string[] = [];
  const uploads: { args: string[]; input: string }[] = [];
  const said: string[] = [];
  const io: SetupIO = {
    async ask(key, _label, secret) { if (secret) hidden.push(key); return answers[key]!; }, say(message) { said.push(message); }, async open() {},
    async command(args, input) {
      if (args.includes('deploy')) return 'https://factory-cloud-inbox.example.workers.dev';
      if (args.includes('bulk')) uploads.push({ args, input: input! });
      return args.includes('list') ? '[]' : '';
    },
  };
  try {
    await assert.rejects(githubApp(file, io));
    await setup(file, io);
    uploads.length = hidden.length = 0;
    await githubApp(file, io);
    assert.deepEqual(hidden, ['githubAppKeyFile']);
    assert.equal(uploads.length, 1);
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, ...rest } = JSON.parse(uploads[0]!.input);
    assert.deepEqual([GITHUB_APP_ID, rest], ['12345', {}]);
    assert.match(GITHUB_APP_PRIVATE_KEY, /^-----BEGIN PRIVATE KEY-----/);
    assert.ok(createPrivateKey(GITHUB_APP_PRIVATE_KEY).equals(createPrivateKey(privateKey)));
    const stored = GITHUB_APP_PRIVATE_KEY.split('\n')[1]!;
    for (const text of [said.join('\n'), await readFile(file, 'utf8'), uploads[0]!.args.join(' ')]) {
      assert.ok(!text.includes(stored) && !text.includes(keyBody));
    }
    for (const [key, value] of [['githubAppId', 'my-app'], ['githubAppKeyFile', join(dir, 'missing.pem')], ['githubAppKeyFile', join(dir, 'not-a-key.pem')]]) {
      await assert.rejects(githubApp(file, { ...io, async ask(k) { return k === key ? value! : answers[k]!; } }),
        (error: Error) => /Rerun github-app/.test(error.message) && !error.message.includes(keyBody));
    }
    await assert.rejects(githubApp(file, { ...io, async ask(k) { return k === 'githubAppKeyFile' ? join(dir, 'missing.pem') : answers[k]!; } }), /^Error: No file at that path/);
    assert.equal(uploads.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
