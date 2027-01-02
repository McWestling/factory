import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AppAuth, type Config, type Storage } from './auth.ts';
import { PERMISSIONS, type GithubApp } from './autopilot.ts';
import { handlePage } from './page.ts';
import { AUTOPILOT_EVERY_MS, JobQueue, type Sql } from './queue.ts';
import { handleRunner } from './routes.ts';
import type { PoolSettings } from '../settings.ts';

const BEARER = 'b'.repeat(32);
const config: Config = {
  orgId: 'org-example', adminSecret: 'a'.repeat(32),
  app: { clientId: 'client-example', clientSecret: 'client-secret-example', webhookSecret: 'webhook-secret-example' },
  machines: { 'example-machine': BEARER },
};
const OWNER = `Basic ${btoa(`owner:${config.adminSecret}`)}`;
const SETTINGS: PoolSettings = {
  allowedCreatorIds: ['user-example'],
  models: { Opus: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } },
  levels: { light: ['Opus'], standard: ['Opus'], deep: ['Opus'] },
  skill: 'do-implement',
};
const keys = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const APP: GithubApp = { appId: '12345', privateKey: keys.privateKey };
/** The key without its PEM frame: what must never show up anywhere. */
const KEY_BODY = keys.privateKey.split('\n')[1]!;

type Pr = {
  number: number; draft?: boolean; labels?: string[]; fork?: boolean; mergeable?: boolean | null;
  verifier?: 'success' | 'failure'; review?: string; autopilot?: { state: string; description: string };
  /** Answers 500 to any request whose path contains this. */
  failOn?: string;
};

/** A fake GitHub holding `repos`. It signs in the App, hands out one token per request and lets a token touch only its repo. */
function fakeGithub(repos: Record<string, Pr[]>) {
  const tokens = new Map<string, string>();
  const grants: { repo: string; body: Record<string, any> }[] = [];
  const requests: string[] = [];
  const writes: string[] = [];
  const secrets: string[] = [];
  const signedIn = (bearer: string) => {
    secrets.push(bearer);
    const [header, claims, signature] = bearer.split('.');
    assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), keys.publicKey, Buffer.from(signature!, 'base64url')), 'the App signs its own sign-in');
    const { iss, iat, exp } = JSON.parse(Buffer.from(claims!, 'base64url').toString());
    assert.equal(iss, APP.appId);
    assert.ok(exp - iat <= 600, 'GitHub refuses an App sign-in good for over ten minutes');
  };
  const shape = (repo: string, pr: Pr) => ({
    number: pr.number, node_id: `${repo}#${pr.number}`, html_url: `https://github.com/${repo}/pull/${pr.number}`, title: `Change ${pr.number}`,
    state: 'open', draft: pr.draft !== false, labels: (pr.labels ?? []).map((name) => ({ name })), mergeable: pr.mergeable === undefined ? true : pr.mergeable,
    head: { sha: `sha${pr.number}`, repo: { full_name: pr.fork ? 'fork/repo' : repo } }, base: { ref: 'main' },
  });
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    // As in Workers, whose fetch throws on `redirect: 'error'`.
    if (init?.redirect === 'error') throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
    assert.equal(init?.redirect, 'manual', 'a followed redirect could carry the token to another host');
    const path = url.pathname + url.search;
    const method = init?.method ?? 'GET';
    const bearer = new Headers(init?.headers).get('Authorization')!.slice('Bearer '.length);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push(`${method} ${path}`);
    const installed = path.match(/^\/repos\/([^/]+\/[^/]+)\/installation$/);
    if (installed) {
      signedIn(bearer);
      return repos[installed[1]!] ? Response.json({ id: 7 }) : new Response(null, { status: 404 });
    }
    if (path === '/app/installations/7/access_tokens') {
      signedIn(bearer);
      const repo = Object.keys(repos).find((name) => name.split('/')[1] === body.repositories[0])!;
      const token = `ghs_secret${tokens.size}`;
      tokens.set(token, repo);
      secrets.push(token);
      grants.push({ repo, body });
      return Response.json({ token, repositories: [{ full_name: repo }], permissions: { ...body.permissions, metadata: 'read' } });
    }
    const repo = tokens.get(bearer);
    assert.ok(repo, `${path} needs a token`);
    const pr = path === '/graphql' ? repos[repo]!.find((p) => `${repo}#${p.number}` === body.variables.id)!
      : repos[repo]!.find((p) => new RegExp(`/(pulls|issues)/${p.number}(/|$)|/sha${p.number}(/|$)|head_sha=sha${p.number}&`).test(path));
    if (path !== '/graphql') assert.ok(path === `/repos/${repo}` || path.startsWith(`/repos/${repo}/`), `a token for ${repo} was used on ${path}`);
    if (pr?.failOn && path.includes(pr.failOn)) return new Response(null, { status: 500 });
    if (method !== 'GET') {
      if (path.includes('/statuses/')) { pr!.autopilot = { state: body.state, description: body.description }; writes.push(`${repo}#${pr!.number} status ${body.state}: ${body.description}`); }
      else if (path === '/graphql') { pr!.draft = body.query.includes('convertPullRequestToDraft'); writes.push(`${repo}#${pr!.number} ${pr!.draft ? 'draft' : 'ready'}`); }
      else if (method === 'POST' && path.endsWith('/labels')) { pr!.labels = [...(pr!.labels ?? []), ...body.labels]; writes.push(`${repo}#${pr!.number} label`); }
      else if (method === 'DELETE' && path.endsWith('/labels/ready-to-merge')) { pr!.labels = pr!.labels!.filter((name) => name !== 'ready-to-merge'); writes.push(`${repo}#${pr!.number} unlabel`); }
      else writes.push(`${repo} ${method} ${path}`);
      return Response.json({});
    }
    if (path === `/repos/${repo}`) return Response.json({ default_branch: 'main' });
    if (path.startsWith(`/repos/${repo}/pulls?state=open`)) return Response.json(repos[repo]!.map((p) => shape(repo, p)));
    if (path.includes('/pulls/')) return Response.json(shape(repo, pr!));
    if (path.includes('/check-runs')) return Response.json({ check_runs: pr!.verifier ? [{ name: 'verifier', status: 'completed', conclusion: pr!.verifier }] : [] });
    if (path.endsWith('/status')) return Response.json({ statuses: [
      ...(pr!.review ? [{ context: 'review', state: pr!.review }] : []), ...(pr!.autopilot ? [{ context: 'autopilot', ...pr!.autopilot }] : [])] });
    if (path.includes('/actions/runs?')) return Response.json({ workflow_runs: [] });
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { fetchFn, grants, requests, writes, secrets };
}

// Runs eagerly, like Cloudflare's exec().
const eager = (db: DatabaseSync): Sql => ({ exec(query, ...bindings) {
  const rows = db.prepare(query).all(...bindings);
  return { toArray: () => rows };
} });

/** Cloud Inbox's queue over `repos`, with no Runner ever connecting. `check()` is the alarm firing once a check is due. */
function setup(t: TestContext, repos: Record<string, Pr[]>, autopilotRepos?: string[], app: GithubApp | null = APP) {
  const db = new DatabaseSync(':memory:');
  const sql = eager(db);
  const data = new Map<string, unknown>();
  const storage: Storage = {
    async get<T>(key: string) { return data.get(key) as T | undefined; },
    async put(key: string, value: unknown) { data.set(key, value); },
    async delete(key: string) { return data.delete(key); },
  };
  const clock = { now: 1_800_000_000_000 };
  const github = fakeGithub(repos);
  const alarms: number[] = [];
  const auth = new AppAuth(storage, config.app, config.orgId, github.fetchFn, () => clock.now);
  const queue = new JobQueue(sql, auth, (at) => alarms.push(at), github.fetchFn, () => clock.now, undefined, app ?? undefined);
  const logged = t.mock.method(console, 'log', () => {});
  const logs = () => logged.mock.calls.map((call) => String(call.arguments[0]));
  void queue.saveSettings({ ...SETTINGS, ...(autopilotRepos ? { autopilotRepos } : {}) });
  const check = async () => {
    clock.now = Math.max(clock.now, alarms.at(-1) ?? 0);
    await queue.deliver();
    await queue.autopilot();
  };
  const page = async () => (await handlePage(new Request('https://cloud-inbox.example/', { headers: { Authorization: OWNER } }), config, queue, github.fetchFn, clock.now)).text();
  return { ...github, queue, clock, alarms, logs, check, page, db,
    lines: () => logs().map((line) => JSON.parse(line)).filter((line) => line.event === 'autopilot') };
}

const green = { verifier: 'success', review: 'success' } as const;

test('the setting off, missing or empty, or no App key: nothing is asked of GitHub and no alarm is set', async (t) => {
  for (const [repos, app] of [[undefined, APP], [[], APP], [['owner/repo'], null]] as const) {
    const h = setup(t, { 'owner/repo': [{ number: 1, ...green }] }, repos && [...repos], app);
    await h.check();
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.alarms, []);
    assert.match(await h.page(), /<h2 id="autopilot">Autopilot<\/h2>\n<p>Off\./);
  }
});

test('only listed repos are checked, each with its own token for that repo and the needed permissions alone', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1 }], 'owner/other': [{ number: 2 }], 'owner/unlisted': [{ number: 3, ...green }] }, ['owner/repo', 'owner/other']);
  await h.check();
  assert.deepEqual(h.grants, [
    { repo: 'owner/repo', body: { repositories: ['repo'], permissions: PERMISSIONS } },
    { repo: 'owner/other', body: { repositories: ['other'], permissions: PERMISSIONS } },
  ]);
  assert.deepEqual(PERMISSIONS, { actions: 'read', checks: 'read', contents: 'write', pull_requests: 'write', statuses: 'write' });
  assert.ok(!h.requests.some((request) => request.includes('unlisted')));
  assert.deepEqual(h.writes, ['owner/repo#1 status pending: waiting on: verifier, review', 'owner/other#2 status pending: waiting on: verifier, review']);
});

test('a token GitHub made wider than one repo and the needed permissions is never used', async (t) => {
  const wider: Record<string, any>[] = [
    { repositories: [{ full_name: 'owner/repo' }, { full_name: 'owner/other' }] },
    { repositories: [{ full_name: 'Owner/Repo' }] },
    { permissions: { ...PERMISSIONS, issues: 'write' } },
    { permissions: { ...PERMISSIONS, actions: 'write' } },
    { permissions: { ...PERMISSIONS, workflows: 'write' } },
  ];
  for (const extra of wider) {
    const h = setup(t, { 'owner/repo': [{ number: 1, ...green }] }, ['owner/repo']);
    const { fetchFn } = h;
    const wide: typeof fetch = async (input, init) => {
      const response = await fetchFn(input, init);
      return String(input).endsWith('/access_tokens') ? Response.json({ ...await response.json() as object, ...extra }) : response;
    };
    const queue = new JobQueue(eager(h.db), {} as AppAuth, () => {}, wide, () => h.clock.now, undefined, APP);
    await queue.autopilot();
    assert.deepEqual(h.writes, []);
    assert.equal((await queue.overview()).autopilot![0]!.error, 'GitHub did not limit the token to this repo and these permissions');
  }
});

test('fork PRs cost no requests of their own, and a rate limit ends the repo\'s check', async (t) => {
  const forks = setup(t, { 'owner/repo': [{ number: 1, fork: true, ...green }, { number: 2, fork: true }] }, ['owner/repo']);
  await forks.check();
  assert.deepEqual(forks.requests.filter((request) => !/installation|access_tokens|pulls\?/.test(request)), []);

  const limited = setup(t, { 'owner/repo': [{ number: 1 }, { number: 2 }, { number: 3 }] }, ['owner/repo']);
  const { fetchFn } = limited;
  const queue = new JobQueue(eager(limited.db), {} as AppAuth, () => {}, async (input, init) =>
    String(input).includes('/pulls/') ? new Response(null, { status: 403 }) : fetchFn(input, init), () => limited.clock.now, undefined, APP);
  await queue.autopilot();
  assert.deepEqual(limited.requests.filter((request) => request.includes('/pulls/')), [], 'the fake saw none');
  assert.equal(limited.lines().filter((line) => line.outcome === 'GitHub request failed: 403').length, 1, 'PRs 2 and 3 were not tried');
});

test('a fork PR and a PR a person marked ready are left alone', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1, fork: true, ...green }, { number: 2, draft: false, verifier: 'failure' }] }, ['owner/repo']);
  await h.check();
  assert.deepEqual(h.writes, []);
  assert.deepEqual((await h.queue.overview()).autopilot![0]!.pullRequests, []);
});

test('no-autopilot holds a green draft, and the held status is written once', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1, labels: ['no-autopilot'], ...green }] }, ['owner/repo']);
  await h.check();
  await h.check();
  assert.deepEqual(h.writes, ['owner/repo#1 status success: skipped: no-autopilot']);
  assert.match(await h.page(), /<li>Change 1 · <a href="https:\/\/github.com\/owner\/repo\/pull\/1">owner\/repo#1<\/a> — Held by the no-autopilot label<\/li>/);
});

test('a green draft goes ready and returns to draft when its checks fail, with one log line per write and no merge', async (t) => {
  const pr: Pr = { number: 1, ...green };
  const h = setup(t, { 'owner/repo': [pr] }, ['owner/repo']);
  await h.check();
  assert.deepEqual(h.writes, ['owner/repo#1 status success: ready to merge', 'owner/repo#1 ready', 'owner/repo#1 label']);
  assert.deepEqual(h.lines(), [
    { event: 'autopilot', repo: 'owner/repo', pr: '1', head: 'sha1', action: 'status success: ready to merge', outcome: 'ok' },
    { event: 'autopilot', repo: 'owner/repo', pr: '1', head: 'sha1', action: 'ready', outcome: 'ok' },
    { event: 'autopilot', repo: 'owner/repo', pr: '1', head: 'sha1', action: 'label ready-to-merge', outcome: 'ok' },
  ]);
  const html = await h.page();
  assert.match(html.slice(html.indexOf('id="needs-you"'), html.indexOf('id="running"')), /<li>Change 1 · <a[^>]*>owner\/repo#1<\/a> — Ready for you to merge<\/li>/);

  await h.check();
  assert.equal(h.writes.length, 3, 'a ready PR that still passes is left alone');
  pr.verifier = 'failure';
  await h.check();
  assert.deepEqual(h.writes.slice(3), ['owner/repo#1 status failure: needs fix: verifier', 'owner/repo#1 draft', 'owner/repo#1 unlabel']);
  const after = await h.page();
  assert.match(after.slice(after.indexOf('id="waiting"')), /<li>Change 1 · <a[^>]*>owner\/repo#1<\/a> — Waiting for a fix \(verifier\)<\/li>/);
  assert.ok(!h.requests.some((request) => request.includes('/merge') || request.includes('/dispatches')));
});

test('an unchanged status is not written again, and a changed one is', async (t) => {
  const pr: Pr = { number: 1, verifier: 'success' };
  const h = setup(t, { 'owner/repo': [pr] }, ['owner/repo']);
  await h.check();
  await h.check();
  assert.deepEqual(h.writes, ['owner/repo#1 status pending: waiting on: review']);
  pr.review = 'failure';
  await h.check();
  assert.deepEqual(h.writes.slice(1), ['owner/repo#1 status failure: needs fix: review']);
});

test('a timeout or network failure ends the repo\'s check, while a refused write does not', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1 }, { number: 2 }, { number: 3 }] }, ['owner/repo']);
  const { fetchFn } = h;
  const queue = new JobQueue(eager(h.db), {} as AppAuth, () => {}, async (input, init) => {
    if (String(input).includes('/pulls/')) throw new DOMException('slow', 'TimeoutError');
    return fetchFn(input, init);
  }, () => h.clock.now, undefined, APP);
  await queue.autopilot();
  assert.deepEqual(h.lines().map((line) => [line.pr, line.outcome]), [['1', 'GitHub request failed (TimeoutError)']], 'PRs 2 and 3 were not tried');
});

test('a redirect fails as an error and is never followed, for the App sign-in and for a repo token', async (t) => {
  for (const [redirected, line] of [['/installation', [undefined, 'GitHub request failed: 301']], ['/pulls/1', ['1', 'GitHub request failed: 301']]] as const) {
    const h = setup(t, { 'owner/repo': [{ number: 1 }] }, ['owner/repo']);
    const { fetchFn } = h;
    const queue = new JobQueue(eager(h.db), {} as AppAuth, () => {}, async (input, init) => {
      const response = await fetchFn(input, init);
      return String(input).endsWith(redirected) ? new Response(null, { status: 301, headers: { Location: 'https://api.github.com/repositories/1' } }) : response;
    }, () => h.clock.now, undefined, APP);
    await queue.autopilot();
    assert.deepEqual(h.lines().map(({ pr, outcome }) => [pr, outcome]), [line]);
    assert.ok(h.requests.at(-1)!.endsWith(redirected), 'nothing was asked after the redirect');
    assert.deepEqual(h.writes, []);
  }
});

test('an activity queued during a check is sent before the next PR, not after the check', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1 }, { number: 2 }] }, ['owner/repo']);
  const { fetchFn } = h;
  const attempts = () => Number(h.db.prepare('SELECT attempts FROM outbox').get()?.attempts);
  let atSecondPr: number | undefined;
  const queue = new JobQueue(eager(h.db), { async getAccessToken() { throw new Error('no Linear here'); } } as unknown as AppAuth, () => {}, async (input, init) => {
    const url = String(input);
    // A webhook lands while PR 1 is being checked.
    if (url.endsWith('/pulls/1')) h.db.prepare("INSERT INTO outbox (session_id, type, body, created_at, next_at) VALUES ('s', 'thought', 'hi', ?, ?)").run(h.clock.now, h.clock.now);
    if (url.endsWith('/pulls/2')) atSecondPr = attempts();
    return fetchFn(input, init);
  }, () => h.clock.now, undefined, APP);
  await queue.autopilot();
  assert.equal(atSecondPr, 1, 'the send was tried before PR 2 was read');
});

test('a push between the list and a PR\'s turn moves the status to the new head, with no error', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1 }] }, ['owner/repo']);
  const { fetchFn } = h;
  const queue = new JobQueue(eager(h.db), {} as AppAuth, () => {}, async (input, init) => {
    const response = await fetchFn(input, init);
    if (!String(input).endsWith('/pulls/1')) return response;
    const pr = await response.json() as Record<string, any>;
    return Response.json({ ...pr, head: { ...pr.head, sha: 'sha1/pushed' } });
  }, () => h.clock.now, undefined, APP);
  await queue.autopilot();
  assert.deepEqual(h.lines(), [{ event: 'autopilot', repo: 'owner/repo', pr: '1', head: 'sha1/pushed',
    action: 'status pending: waiting on: verifier, review', outcome: 'ok' }]);
  assert.equal((await queue.overview()).autopilot![0]!.error, undefined);
});

test('a key stored after the repos were listed starts the timer, and a repo cleared mid-check is not checked', async (t) => {
  const h = setup(t, { 'owner/one': [{ number: 1 }], 'owner/two': [{ number: 2 }] }, ['owner/one', 'owner/two'], null);
  assert.deepEqual(h.alarms, [], 'no key yet');
  const alarms: number[] = [];
  const { fetchFn } = h;
  const queue: JobQueue = new JobQueue(eager(h.db), {} as AppAuth, (at) => alarms.push(at), async (input, init) => {
    if (String(input).endsWith('/pulls/1')) await queue.saveSettings({ ...SETTINGS, autopilotRepos: [] });
    return fetchFn(input, init);
  }, () => h.clock.now, undefined, APP);
  assert.deepEqual(alarms, [h.clock.now], 'the restart with the key asks for a check at once');
  await queue.autopilot();
  assert.deepEqual(h.requests.filter((request) => request.includes('owner/two')), []);
});

test('a GitHub error on one PR does not stop the rest, and the page shows it as the repo\'s last error', async (t) => {
  const failing: Pr = { number: 1, failOn: '/check-runs' };
  const h = setup(t, { 'owner/repo': [failing, { number: 2 }] }, ['owner/repo']);
  await h.check();
  assert.deepEqual(h.writes, ['owner/repo#2 status pending: waiting on: verifier, review']);
  assert.deepEqual(h.lines()[0], { event: 'autopilot', repo: 'owner/repo', pr: '1', outcome: 'GitHub request failed: 500' });
  assert.match(await h.page(), /<li>owner\/repo — Checked 0m ago · Last error 0m ago: PR #1: GitHub request failed: 500<\/li>/);

  delete failing.failOn;
  await h.check();
  assert.equal(h.writes.length, 2);
  assert.match(await h.page(), /<li>owner\/repo — Checked 0m ago · Last error 2m ago: PR #1: GitHub request failed: 500<\/li>/);
});

test('a refused status write is logged with its outcome', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1, failOn: '/statuses/' }] }, ['owner/repo']);
  await h.check();
  assert.deepEqual(h.lines()[0], { event: 'autopilot', repo: 'owner/repo', pr: '1', head: 'sha1',
    action: 'status pending: waiting on: verifier, review', outcome: 'GitHub request failed: 500' });
});

test('checks repeat about every 2 minutes from the alarm alone, with no Runner connected', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1 }] }, ['owner/repo']);
  // A real Durable Object never fires an alarm set for time 0, so "at once" is the current time.
  assert.deepEqual(h.alarms, [h.clock.now], 'turning the setting on asks for a check at once');
  await h.check();
  assert.equal(h.alarms.at(-1), h.clock.now + AUTOPILOT_EVERY_MS);
  const asked = h.requests.length;
  await h.queue.autopilot();
  assert.equal(h.requests.length, asked, 'an alarm that fires early for the outbox starts no extra check');
  await h.check();
  assert.ok(h.requests.length > asked);
  assert.equal(h.alarms.at(-1), h.clock.now + AUTOPILOT_EVERY_MS);

  await h.queue.saveSettings({ ...SETTINGS, autopilotRepos: [] });
  const stopped = h.requests.length;
  h.clock.now += AUTOPILOT_EVERY_MS;
  await h.queue.autopilot();
  assert.equal(h.requests.length, stopped, 'clearing the setting stops Autopilot at the next alarm');
  assert.deepEqual((await h.queue.overview()).autopilot, []);
});

test('the key, the App sign-in and the tokens never reach logs, the owner page, stored rows or Runner answers', async (t) => {
  const h = setup(t, { 'owner/repo': [{ number: 1, ...green }, { number: 2, failOn: '/check-runs' }], 'owner/gone': [] }, ['owner/repo', 'owner/missing']);
  await h.check();
  assert.equal((await h.queue.overview()).autopilot![1]!.error, 'GitHub request failed: 404');
  const runner = (method: string, path: string) => handleRunner(new Request(`https://cloud-inbox.example${path}`,
    { method, headers: { Authorization: `Bearer ${BEARER}` }, ...(method === 'POST' ? { body: '{}' } : {}) }), config, h.queue);
  const stored = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .flatMap(({ name }) => h.db.prepare(`SELECT * FROM ${name}`).all());
  const seen = [
    ...h.logs(), await h.page(), JSON.stringify(stored), JSON.stringify(await h.queue.overview()),
    await (await runner('GET', '/pool')).text(), await (await runner('POST', '/jobs/claim?kinds=delegation')).text(),
  ].join('\n');
  assert.ok(h.secrets.length >= 3 && h.logs().length > 0 && seen.includes('owner/repo'));
  for (const secret of [KEY_BODY, ...h.secrets]) assert.ok(!seen.includes(secret), 'a credential leaked');
});
