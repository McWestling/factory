import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AppAuth, type Config, type Storage } from './auth.ts';
import { DELEGATION_WAIT_MS, JobQueue, LABELS, MAX_UPDATE_CHARS, MESSAGES, type Sql } from './queue.ts';
import { handleRunner, handleSettings, handleWebhook, MAX_WEBHOOK_BYTES, underBasePath, type Inbox } from './routes.ts';
import { handlePage, handleSectionPage } from './page.ts';
import { CONTRACT_VERSION } from '../contract.ts';
import type { PoolSettings } from '../settings.ts';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as Record<string, any>;

const ORG = 'org-example';
const WEBHOOK_SECRET = 'webhook-secret-example';
const BEARER = 'b'.repeat(32);
const OTHER_BEARER = 'o'.repeat(32);
const VIEWER = 'v'.repeat(32);
const config: Config = {
  orgId: ORG,
  adminSecret: 'a'.repeat(32),
  app: { clientId: 'client-example', clientSecret: 'client-secret-example', webhookSecret: WEBHOOK_SECRET },
  machines: { 'example-machine': BEARER, 'other-machine': OTHER_BEARER },
  viewers: { 'example-viewer': createHash('sha256').update(VIEWER).digest('hex') },
};
const LEASE_MS = 10 * 60_000;
const SETTINGS: PoolSettings = {
  allowedCreatorIds: ['user-example'],
  models: { Opus: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } },
  levels: { light: ['Opus'], standard: ['Opus'], deep: ['Opus'] },
  skill: 'do-implement',
};
const OWNER = `Basic ${btoa(`owner:${config.adminSecret}`)}`;

/** Hopper installed as `app-user-example`, with node:sqlite standing in for the Durable Object's SQL. */
function setup(prepare?: (db: DatabaseSync, now: number) => void, githubToken?: string, settings: PoolSettings | null = SETTINGS) {
  const db = new DatabaseSync(':memory:');
  prepare?.(db, 1_800_000_000_000);
  // Runs eagerly, like Cloudflare's exec().
  const sql: Sql = {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  };
  const data = new Map<string, unknown>();
  const storage: Storage = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async put(key: string, value: unknown) { data.set(key, structuredClone(value)); },
    async delete(key: string) { return data.delete(key); },
  };
  const clock = { now: 1_800_000_000_000 };
  data.set('token', {
    accessToken: 'access-example', refreshToken: 'refresh-example', expiresAt: clock.now + 365 * 86_400_000,
    appUserId: 'app-user-example', appName: 'Hopper', orgId: ORG, clientId: 'client-example', scopes: ['read', 'write', 'app:assignable'],
  });
  // Fakes Linear. `posts` records each activity Linear accepted, in order. `failNext`
  // fails that many activity requests; `refreshFails` fails token refreshes; `hold()`
  // holds the next request, activity or token refresh, until released.
  const posts: { auth: string; sessionId: string; type: string; body: string }[] = [];
  // Every other request goes to `answer`, which reads and edits `world`, and is kept in `requests`.
  const world = fakeWorld();
  const requests: { query: string; variables: Record<string, any> }[] = [];
  const linear = { github: (_url: string, _init?: RequestInit): Response | Promise<Response> => Response.json({
    base: { repo: { full_name: 'owner/repo' } }, head: { ref: 'launch-branch', repo: { full_name: 'owner/repo' } },
  }),
  // Answers the label read of a `created` webhook or opened session, apart from `failNext`, `hold()` and `attempts`.
  labels: (query: string, variables: Record<string, any>): Response | Promise<Response> => Response.json({ data: answer(world, query, variables) }),
  failNext: 0, refreshFails: false, attempts: 0, hold, world, requests, answer: (q: string, v: Record<string, any>) => answer(world, q, v) };
  let held: { reached: () => void; released: Promise<void> } | undefined;
  function hold() {
    let release!: () => void;
    let reached!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    held = { reached, released };
    return { waiting, release };
  }
  const fetchFn: typeof fetch = async (input, init) => {
    if (String(input) === 'https://api.linear.app/graphql') {
      const { query, variables } = JSON.parse(String(init?.body));
      if (query === LABELS) return linear.labels(query, variables);
    }
    const pause = held;
    held = undefined;
    if (pause) {
      pause.reached();
      await pause.released;
    }
    if (String(input) === 'https://api.linear.app/oauth/token') {
      if (linear.refreshFails) return new Response(null, { status: 500 });
      return Response.json({ access_token: 'access-refreshed', refresh_token: 'refresh-2', expires_in: 86400, scope: 'read write app:assignable' });
    }
    if (String(input).startsWith('https://api.github.com/')) {
      assert.equal(new Headers(init?.headers).get('Authorization'), githubToken ? `Bearer ${githubToken}` : null);
      // As in Workers, whose fetch throws on `redirect: 'error'`.
      if (init?.redirect === 'error') throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      return linear.github(String(input), init);
    }
    assert.equal(String(input), 'https://api.linear.app/graphql');
    linear.attempts++;
    if (linear.failNext > 0) {
      linear.failNext--;
      return new Response(null, { status: 503 });
    }
    const { query, variables } = JSON.parse(String(init?.body));
    if (!query.includes('agentActivityCreate')) {
      linear.requests.push({ query, variables });
      return Response.json({ data: linear.answer(query, variables) });
    }
    const { input: activity } = variables;
    posts.push({
      auth: new Headers(init?.headers).get('Authorization')!,
      sessionId: activity.agentSessionId, type: activity.content.type, body: activity.content.body,
    });
    return Response.json({ data: { agentActivityCreate: { success: true } } });
  };
  const auth = new AppAuth(storage, config.app, ORG, fetchFn, () => clock.now);
  // The Durable Object's alarm; tests fire it with `flush()`.
  const alarms: number[] = [];
  const build = () => new JobQueue(sql, auth, (at) => alarms.push(at), fetchFn, () => clock.now, githubToken);
  let queue = build();
  // Saved synchronously: the queue's SQL runs eagerly.
  if (settings) void queue.saveSettings(settings);
  /** Replaces the queue with a new one over the same storage, as after a restart. */
  const rebuild = () => { queue = build(); };
  const flush = () => queue.deliver();
  const rows = () => ({
    jobs: db.prepare('SELECT id, issue_id, state FROM jobs ORDER BY rowid').all().map((row) => ({ ...row })),
    seen: db.prepare('SELECT session_id FROM seen').all().map((row) => ({ ...row })),
    outbox: db.prepare('SELECT session_id, type FROM outbox ORDER BY id').all().map((row) => ({ ...row })),
    ended: db.prepare('SELECT session_id FROM ended ORDER BY session_id').all().map((row) => ({ ...row })),
  });

  /** Delivers a webhook without firing the alarm. */
  const send = (payload: Record<string, any>, sign: (body: string) => string = signed) => {
    // Fixtures carry webhookTimestamp 0, meaning "now".
    const body = JSON.stringify({ ...payload, webhookTimestamp: payload.webhookTimestamp || clock.now });
    const request = new Request('https://cloud-inbox.example/webhook', {
      method: 'POST', body, headers: { 'Linear-Signature': sign(body) },
    });
    return handleWebhook(request, config, queue, clock.now);
  };
  /** Delivers a webhook, then fires the alarm. */
  const deliver = async (payload: Record<string, any>, sign?: (body: string) => string) => {
    const res = await send(payload, sign);
    await flush();
    return res;
  };
  const createdPayload = (sessionId: string, issueId = 'issue-1') => {
    const payload = fixture('created');
    payload.agentSession.id = sessionId;
    payload.agentSession.issueId = payload.agentSession.issue.id = issueId;
    // Linear makes a session as it sends the event.
    payload.agentSession.createdAt = new Date(clock.now).toISOString();
    return payload;
  };
  const stoppedPayload = (sessionId: string) => {
    const payload = fixture('stopped');
    payload.agentSession.id = sessionId;
    return payload;
  };
  const created = (sessionId: string, issueId = 'issue-1') => deliver(createdPayload(sessionId, issueId));
  // A claim carries the Runner's snapshot; tests that don't look at it send an empty one.
  const runner = (method: string, path: string, bearer = BEARER, body: unknown = method === 'POST' && path.startsWith('/jobs/claim') ? {} : undefined) =>
    handleRunner(new Request(`https://cloud-inbox.example${path}`, {
      method, headers: { Authorization: `Bearer ${bearer}` }, body: body === undefined ? undefined : JSON.stringify(body),
    }), config, queue);
  /** Claims a job, returning everything the runner receives. */
  const claimed = async (bearer = BEARER) => {
    const res = await runner('POST', '/jobs/claim?kinds=delegation', bearer);
    await flush();
    return res.status === 204 ? undefined : await res.json() as { issueId: string; sessionId: string; claimId: string; settings: PoolSettings };
  };
  /** Claims a job, returning just its payload. */
  const claim = async () => {
    const { claimId: _, settings: __, ...job } = await claimed() ?? {};
    return 'sessionId' in job ? job : undefined;
  };
  /** Reports the outcome of a claim. */
  const report = (sessionId: string, outcome: string, claimId: string | undefined) =>
    runner('POST', `/jobs/${sessionId}/${outcome}?claimId=${claimId}`);
  /** Calls the owner's settings route. */
  const settingsRoute = (method: string, body?: unknown, authorization = OWNER) =>
    handleSettings(new Request('https://cloud-inbox.example/settings', {
      method, headers: authorization ? { Authorization: authorization } : {},
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }), config, queue);
  return {
    clock, posts, linear, alarms, rows, send, deliver, flush, rebuild, created, createdPayload, stoppedPayload,
    runner, claim, claimed, report, settingsRoute, data, sql, storage, inbox: () => queue,
  };
}

const signedWith = (secret: string) => (body: string) => createHmac('sha256', secret).update(body).digest('hex');
const signed = signedWith(WEBHOOK_SECRET);

/** The slice of a Linear workspace the Runner API reads and edits. */
function fakeWorld() {
  const issue = (identifier: string) => ({
    identifier, description: `Task for ${identifier}`, branchName: `abc-${identifier.split('-')[1]}`,
    stateId: 'state-todo', delegateId: 'app-user-example' as string | null, assigneeId: 'someone-else' as string | null,
    labelIds: ['label-claude', 'label-factory'], attachments: [] as string[], title: identifier,
    project: null as { description: string | null } | null,
    // When the issue was last delegated to the app, as its history tells it. Null: the history says nothing.
    delegatedAt: null as number | null,
  });
  return {
    issues: { 'issue-1': issue('ABC-1'), 'issue-2': issue('ABC-2') } as Record<string, ReturnType<typeof issue>>,
    sessions: {} as Record<string, { creatorId: string | null; status: string; links: string[] }>,
    states: [
      { id: 'state-todo', name: 'Todo', type: 'unstarted', position: 1 },
      { id: 'state-review', name: '🔍 In Review', type: 'started', position: 3 },
      { id: 'state-progress', name: 'In Progress', type: 'started', position: 2 },
      { id: 'state-done', name: 'Done', type: 'completed', position: 4 },
      { id: 'state-canceled', name: 'Canceled', type: 'canceled', position: 5 },
    ],
    labels: [
      { id: 'label-orca', name: 'Orca', team: null, parent: { id: 'group-dispatch' } },
      { id: 'label-orca-other-team', name: 'Orca', team: { id: 'team-other' }, parent: null },
      { id: 'label-claude', name: 'Claude', team: null, parent: { id: 'group-dispatch' } },
      { id: 'label-factory', name: 'Factory', team: null, parent: null },
      { id: 'label-wayfinder', name: 'wayfinder:research', team: null, parent: null },
    ],
    users: [
      { id: 'user-example', name: 'Example Person', email: 'person@example.com', active: true, app: false },
      { id: 'user-other', name: 'Other Person', email: 'other@example.com', active: true, app: false },
      { id: 'user-gone', name: 'Gone Person', email: 'gone@example.com', active: false, app: false },
      { id: 'user-app', name: 'Some App', email: 'app@example.com', active: true, app: true },
      { id: 'user-app-allowed', name: 'Allowed App', email: 'allowed-app@example.com', active: true, app: true },
    ],
  };
}
type World = ReturnType<typeof fakeWorld>;

function answer(world: World, query: string, variables: Record<string, any>) {
  if (query.includes('users(')) return { users: { nodes: world.users } };
  if (query.includes('issues(')) {
    if (variables.filter.id?.in) {
      const wanted = new Set<string>(variables.filter.id.in);
      const nodes = Object.entries(world.issues).filter(([id]) => wanted.has(id))
        .map(([id, { identifier, title }]) => ({ id, identifier, title, url: `https://linear.app/example/issue/${identifier}` }));
      return { issues: { nodes } };
    }
    // Linear's filter: an `or` of a team key with that team's issue numbers.
    const wanted = new Set<string>(variables.filter.or.flatMap(({ team, number }: any) =>
      number.in.map((n: number) => `${team.key.eq}-${n}`)));
    const nodes = Object.values(world.issues).filter((issue) => wanted.has(issue.identifier))
      .map(({ identifier, stateId }) => ({ identifier, state: { type: world.states.find((s) => s.id === stateId)!.type } }));
    assert.ok(nodes.length <= 250, 'more than one page');
    return { issues: { nodes } };
  }
  if (query.includes('agentSessionCreateOnIssue')) {
    const id = `session-created-${Object.keys(world.sessions).filter((s) => s.startsWith('session-created-')).length + 1}`;
    world.sessions[id] = { creatorId: null, status: 'pending', links: [] };
    return { agentSessionCreateOnIssue: { success: true, agentSession: { id } } };
  }
  const issue = world.issues[variables.issue]!;
  if (query.includes('labels') && !query.includes('delegate')) {
    return { issue: { labels: { nodes: issue.labelIds.map((id) => ({ name: world.labels.find((l) => l.id === id)!.name })) } } };
  }
  const session = (world.sessions[variables.session] ??= { creatorId: 'user-creator', status: 'active', links: [] });
  const state = () => world.states.find((s) => s.id === issue.stateId)!;
  if (query.includes('issueUpdate')) {
    const { stateId, assigneeId, delegateId, addedLabelIds = [], removedLabelIds = [], ...other } = variables.input;
    assert.deepEqual(other, {}, 'an unexpected field was set');
    if (stateId !== undefined) issue.stateId = stateId;
    if (assigneeId !== undefined) issue.assigneeId = assigneeId;
    if (delegateId !== undefined) issue.delegateId = delegateId;
    issue.labelIds = [...issue.labelIds.filter((id) => !removedLabelIds.includes(id)), ...addedLabelIds];
    return { issueUpdate: { success: true } };
  }
  if (query.includes('agentSessionUpdate')) {
    session.links.push(variables.url);
    return { agentSessionUpdate: { success: true } };
  }
  const creator = session.creatorId && { id: session.creatorId };
  if (query.includes('issueLabels')) {
    return {
      issue: {
        delegate: issue.delegateId && { id: issue.delegateId },
        state: { type: state().type },
        team: { id: 'team-1', states: { nodes: world.states.filter((s) => s.type === 'started') } },
        labels: { nodes: issue.labelIds.map((id) => world.labels.find((l) => l.id === id)!) },
      },
      agentSession: { creator },
      issueLabels: { nodes: world.labels.filter((l) => l.name === 'Orca') },
    };
  }
  if (query.includes('branchName')) {
    const { identifier, title, description, project, branchName, delegateId } = issue;
    return {
      issue: { identifier, title, description, project, branchName, state: { type: state().type }, delegate: delegateId && { id: delegateId },
        labels: { nodes: issue.labelIds.map((id) => ({ name: world.labels.find((l) => l.id === id)!.name })) },
        attachments: { nodes: issue.attachments.map((url) => ({ url })) } },
      agentSession: { creator },
    };
  }
  if (query.includes('attachments')) {
    return { issue: { state: query.includes('state { type }') ? { type: state().type } : undefined, attachments: { nodes: issue.attachments.map((url) => ({ url })) } }, agentSession: { status: session.status } };
  }
  if (query.includes('history')) {
    const nodes = issue.delegatedAt === null ? []
      : [{ updatedAt: new Date(issue.delegatedAt).toISOString(), toDelegate: { id: 'app-user-example' } }];
    // Newest first, under a later change of something else.
    return { issue: { history: { nodes: [{ updatedAt: '2099-01-01T00:00:00.000Z', toDelegate: null }, ...nodes] } } };
  }
  assert.match(query, /delegate/);
  return { issue: { delegate: issue.delegateId && { id: issue.delegateId } } };
}

test('every answer to a Runner carries Cloud Inbox\'s contract version, refusals included', async () => {
  const { runner } = await setup();
  for (const response of [await runner('POST', '/jobs/claim'), await runner('GET', '/pool', 'wrong-secret'), await runner('GET', '/nowhere')]) {
    assert.equal(response.headers.get('Factory-Contract-Version'), String(CONTRACT_VERSION));
  }
});

test('a created webhook queues the job and posts the queued thought', async () => {
  const { created, posts, rows } = setup();
  assert.equal((await created('session-1')).status, 200);
  assert.deepEqual(rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(posts, [{
    auth: 'Bearer access-example', sessionId: 'session-1', type: 'thought',
    body: 'Queued for Hopper. It starts when a machine picks it up, which can take a while if every machine is busy or asleep.',
  }]);
});

type Tamper = (payload: Record<string, any>, now: number) => [Record<string, any>, ((body: string) => string)?];
for (const [label, tamper, status] of [
  ['a bad signature', (p) => [p, () => '0'.repeat(64)], 401],
  ['a missing signature', (p) => [p, () => ''], 401],
  ['a stale timestamp', (p, now) => [{ ...p, webhookTimestamp: now - 60_001 }], 401],
  ['a future timestamp', (p, now) => [{ ...p, webhookTimestamp: now + 60_001 }], 401],
  ['an unknown client', (p) => [{ ...p, oauthClientId: 'client-unknown' }], 401],
  ['a signature from another secret', (p) => [p, signedWith('secret-unknown')], 401],
  ['another secret and no client', ({ oauthClientId: _, ...p }) => [p, signedWith('secret-unknown')], 401],
  ['a wrong org', (p) => [{ ...p, organizationId: 'org-other' }], 403],
  ['a wrong app user', (p) => [{ ...p, appUserId: 'app-user-other' }], 403],
] as [string, Tamper, number][]) {
  test(`a webhook with ${label} gets ${status} and writes nothing`, async () => {
    const { clock, deliver, posts, rows } = setup();
    const [payload, sign] = tamper(fixture('created'), clock.now);
    assert.equal((await deliver(payload, sign)).status, status);
    assert.deepEqual(rows(), { jobs: [], seen: [], outbox: [], ended: [] });
    assert.equal(posts.length, 0);
  });
}

const LAUNCH = { repo: 'owner/repo', branch: 'user/abc-123-example-branch' };
/** The captured merged-PR `Attachment` update, for `issue-1` unless changed. */
const mergedPayload = (edit?: (payload: Record<string, any>) => void) => {
  const payload = fixture('attachment');
  payload.data.issueId = 'issue-1';
  edit?.(payload);
  return payload;
};
/** session-1 (issue-1) launched on example-machine with `launch` as its evidence. */
async function launchedJob(launch: object | null = LAUNCH) {
  const h = setup();
  await h.created('session-1');
  const claim = await h.claimed();
  assert.equal((await h.runner('POST', `/jobs/session-1/launched?claimId=${claim!.claimId}`, BEARER, launch ?? undefined)).status, 204);
  await h.flush();
  h.posts.length = 0;
  h.linear.requests.length = 0;
  return h;
}
const closeouts = (h: Harness) => h.sql.exec("SELECT id, issue_id, state, machine FROM jobs WHERE kind = 'closeout'").toArray()
  .map((row) => ({ ...row }));
const sessionsCreated = (h: Harness) => h.linear.requests.filter((r) => r.query.includes('agentSessionCreateOnIssue')).length;
const webhookLog = (t: TestContext) => {
  const logged = t.mock.method(console, 'log', () => {});
  return () => logged.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))).filter((line) => line.event === 'webhook');
};

test('a merged PR from a launch opens a new session on the issue and queues one closeout job for its machine', async (t) => {
  const h = await launchedJob();
  const lines = webhookLog(t);
  assert.equal((await h.deliver(mergedPayload())).status, 200);
  assert.deepEqual(lines(), [{ event: 'webhook', type: 'Attachment', action: 'update', issue: 'issue-1', outcome: 'queued' }]);
  const create = h.linear.requests.find((r) => r.query.includes('agentSessionCreateOnIssue'));
  assert.deepEqual(create?.variables, { issue: 'issue-1' });
  assert.deepEqual(closeouts(h), [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued', machine: 'example-machine' }]);
  assert.deepEqual({ ...h.sql.exec("SELECT closes, pull_request FROM jobs WHERE kind = 'closeout'").toArray()[0] },
    { closes: 'session-1', pull_request: 'https://github.com/owner/repo/pull/1' });
  assert.deepEqual(h.rows().outbox, []);
  // The launch's own job and thread are untouched.
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'launched'], ['session-created-1', 'queued']]);
  assert.equal(h.posts.length, 0);
});

test('a jobs table from before job kinds keeps its jobs as delegations', async () => {
  const h = setup((db, now) => {
    db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, state TEXT NOT NULL, lease_until INTEGER,
      updated_at INTEGER NOT NULL, claim_id TEXT, machine TEXT, launch_repo TEXT, launch_branch TEXT)`);
    db.prepare("INSERT INTO jobs (id, issue_id, state, updated_at) VALUES ('session-old', 'issue-1', 'queued', ?)").run(now);
  });
  assert.deepEqual(await h.claim(), { issueId: 'issue-1', sessionId: 'session-old' });
});

test('the repo matches case-insensitively; the branch must match exactly', async () => {
  const h = await launchedJob({ repo: 'Owner/Repo', branch: LAUNCH.branch });
  await h.deliver(mergedPayload());
  assert.equal(closeouts(h).length, 1);
});

test('a replayed merge, or a later closed → open → merged flip, queues nothing more', async (t) => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  const lines = webhookLog(t);
  await h.deliver(mergedPayload());
  for (const [from, to] of [['merged', 'closed'], ['closed', 'open'], ['open', 'merged']]) {
    await h.deliver(mergedPayload((p) => { p.updatedFrom.metadata.status = from; p.data.metadata.status = to; }));
  }
  assert.deepEqual(lines().map((line) => line.outcome), ['duplicate', 'ignored', 'ignored', 'duplicate']);
  assert.equal(sessionsCreated(h), 1);
  assert.equal(closeouts(h).length, 1);
});

for (const [label, edit] of [
  ['a create', (p) => { p.action = 'create'; }],
  ['a remove', (p) => { p.action = 'remove'; }],
  ['an update that was already merged', (p) => { p.updatedFrom.metadata.status = 'merged'; }],
  ['an update to open', (p) => { p.data.metadata.status = 'open'; }],
  ['an update without updatedFrom', (p) => { delete p.updatedFrom; }],
  ['a merge without an issue', (p) => { delete p.data.issueId; }],
  ['a merge without a branch', (p) => { delete p.data.metadata.branch; }],
  ['a merge without a repo', (p) => { delete p.data.metadata.repoName; }],
  ['a merge without a URL', (p) => { delete p.data.metadata.url; }],
] as [string, (p: Record<string, any>) => void][]) {
  test(`${label} Attachment event is answered 200, logged as ignored and queues nothing`, async (t) => {
    const h = await launchedJob();
    const lines = webhookLog(t);
    assert.equal((await h.deliver(mergedPayload(edit))).status, 200);
    assert.deepEqual(lines().map((line) => line.outcome), ['ignored']);
    assert.equal(sessionsCreated(h), 0);
    assert.deepEqual(closeouts(h), []);
  });
}

for (const [label, prepare] of [
  ['another repo', async (h: Harness) => { await h.deliver(mergedPayload((p) => { p.data.metadata.repoName = 'other'; })); }],
  ['another branch', async (h: Harness) => { await h.deliver(mergedPayload((p) => { p.data.metadata.branch = 'user/other'; })); }],
  ['another issue', async (h: Harness) => { await h.deliver(mergedPayload((p) => { p.data.issueId = 'issue-2'; })); }],
  ['a superseded launch', async (h: Harness) => { await h.created('session-2'); await h.deliver(mergedPayload()); }],
] as [string, (h: Harness) => Promise<void>][]) {
  test(`a merge from ${label} queues nothing and logs no-match`, async (t) => {
    const h = await launchedJob();
    const lines = webhookLog(t);
    await prepare(h);
    assert.equal(lines().at(-1)?.outcome, 'no-match');
    assert.equal(sessionsCreated(h), 0);
    assert.deepEqual(closeouts(h), []);
  });
}

test('a refine launch, with no repo or branch evidence, never matches a merge', async (t) => {
  const h = await launchedJob(null);
  const lines = webhookLog(t);
  await h.deliver(mergedPayload());
  assert.deepEqual(lines().map((line) => line.outcome), ['no-match']);
  assert.deepEqual(closeouts(h), []);
});

test('only a claim asking for closeout jobs gets one, and only on the launching machine', async () => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  await h.created('session-3', 'issue-2');
  const claim = async (query: string, bearer = BEARER) => {
    const res = await h.runner('POST', `/jobs/claim${query}`, bearer);
    return res.status === 204 ? undefined : (await res.json() as { sessionId: string }).sessionId;
  };
  assert.equal(await claim('?kinds=closeout', OTHER_BEARER), undefined);
  assert.equal(await claim('?kinds=unknown'), undefined, 'unknown kinds claim nothing');
  assert.equal(await claim(''), undefined);
  assert.equal(await claim('?kinds=delegation'), 'session-3');
  assert.equal(await claim('?kinds=closeout'), 'session-created-1');
  assert.equal(await claim('?kinds=closeout,delegation'), undefined);
});

test('a failed session create is retried from the outbox and creates no job until it succeeds', async () => {
  const h = await launchedJob();
  await h.send(mergedPayload());
  assert.deepEqual(h.rows().outbox, [{ session_id: 'closeout:session-1', type: 'closeout' }]);
  h.linear.failNext = 1;
  await h.flush();
  assert.deepEqual(closeouts(h), []);
  assert.equal(h.alarms.at(-1), h.clock.now + 10_000);
  h.rebuild();
  h.clock.now += 10_000;
  await h.flush();
  assert.equal(closeouts(h).length, 1);
  assert.deepEqual(h.rows().outbox, []);
});

test('a delegation arriving before the session is created drops the closeout', async () => {
  const h = await launchedJob();
  await h.send(mergedPayload());
  await h.send(h.createdPayload('session-2'));
  await h.flush();
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'launched'], ['session-2', 'queued']]);
});

test('a delegation arriving while the session is created ends the new session and keeps the delegation', async () => {
  const h = await launchedJob();
  await h.send(mergedPayload());
  const { waiting, release } = h.linear.hold();
  const delivering = h.flush();
  await waiting;
  await h.send(h.createdPayload('session-2'));
  release();
  await delivering;
  await h.flush();
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'launched'], ['session-2', 'queued']]);
  assert.deepEqual(sent(h.posts).filter(([session]) => session === 'session-created-1'),
    [['session-created-1', 'response', MESSAGES.replaced]]);
});

/** Linear's `created` webhook for a session Cloud Inbox made: no human creator. */
const ownCreated = (h: Harness, sessionId: string, creatorId: string | null = null) => {
  const payload = h.createdPayload(sessionId);
  payload.agentSession.creatorId = creatorId;
  return payload;
};
/** The launch's Runner still watches it: nothing superseded it. */
const stillWatched = async (h: Harness) =>
  assert.deepEqual((await (await h.runner('GET', '/jobs/watching')).json() as { sessionId: string }[]).map((w) => w.sessionId), ['session-1']);

test("Linear's created webhook for the closeout's own session queues no delegation", async (t) => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  const lines = webhookLog(t);
  await h.deliver(ownCreated(h, 'session-created-1'));
  await h.deliver(ownCreated(h, 'session-created-1', 'app-user-example'));
  assert.deepEqual(lines().map((line) => line.outcome), ['own-session', 'own-session']);
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'launched'], ['session-created-1', 'queued']]);
  assert.equal(h.posts.length, 0);
  await stillWatched(h);
});

test("Linear's created webhook arriving before the session create returns adopts the session as the closeout", async (t) => {
  const h = await launchedJob();
  await h.send(mergedPayload());
  const { waiting, release } = h.linear.hold();
  const delivering = h.flush();
  await waiting;
  const lines = webhookLog(t);
  await h.send(ownCreated(h, 'session-created-1'));
  assert.deepEqual(lines().map((line) => line.outcome), ['own-session']);
  assert.deepEqual(closeouts(h), [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued', machine: 'example-machine' }]);
  release();
  await delivering;
  await h.flush();
  assert.equal(sessionsCreated(h), 1);
  assert.equal(closeouts(h).length, 1);
  assert.deepEqual(h.rows().outbox, []);
  assert.equal(h.posts.length, 0);
  await stillWatched(h);
});

test('a delegation after an adopted session, before the create returns, ends that session once', async () => {
  const h = await launchedJob();
  await h.send(mergedPayload());
  const { waiting, release } = h.linear.hold();
  const delivering = h.flush();
  await waiting;
  await h.send(ownCreated(h, 'session-created-1'));
  await h.send(h.createdPayload('session-2'));
  release();
  await delivering;
  await h.flush();
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'launched'], ['session-2', 'queued']]);
  assert.deepEqual(sent(h.posts).filter(([session]) => session === 'session-created-1'),
    [['session-created-1', 'response', MESSAGES.replaced]]);
});

test("a session create whose response is lost is adopted from Linear's webhook, not created again", async () => {
  const h = await launchedJob();
  await h.send(mergedPayload());
  const answer = h.linear.answer;
  h.linear.answer = (query, variables) => {
    const data = answer(query, variables);
    if (query.includes('agentSessionCreateOnIssue')) throw new Error('response lost');
    return data;
  };
  await h.flush();
  h.linear.answer = answer;
  assert.deepEqual(closeouts(h), []);
  await h.deliver(ownCreated(h, 'session-created-1'));
  assert.equal(closeouts(h).length, 1);
  assert.deepEqual(h.rows().outbox, []);
  h.clock.now += 60_000;
  await h.flush();
  assert.equal(sessionsCreated(h), 1);
  await stillWatched(h);
});

test("a replayed created webhook for an earlier closeout's session leaves a later closeout's pending create alone", async () => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  await h.deliver(ownCreated(h, 'session-created-1'));
  // The issue is delegated again, launched, and its PR merges while Linear is failing.
  await h.created('session-2');
  const claim = await h.claimed();
  await h.runner('POST', `/jobs/session-2/launched?claimId=${claim!.claimId}`, BEARER, LAUNCH);
  await h.flush();
  await h.send(mergedPayload());
  h.linear.failNext = 1;
  await h.flush();
  assert.deepEqual(h.rows().outbox, [{ session_id: 'closeout:session-2', type: 'closeout' }]);
  await h.deliver(ownCreated(h, 'session-created-1'));
  h.clock.now += 60_000;
  await h.flush();
  assert.deepEqual(h.sql.exec("SELECT id, closes FROM jobs WHERE kind = 'closeout'").toArray().map((row) => ({ ...row })),
    [{ id: 'session-created-2', closes: 'session-2' }]);
});

test('a person delegating the issue after its merge is a delegation, and replaces the waiting closeout', async (t) => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  const lines = webhookLog(t);
  await h.created('session-2');
  assert.deepEqual(lines().map((line) => line.outcome), ['queued']);
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'launched'], ['session-2', 'queued']]);
});

test('finishing a closeout job writes nothing back to the issue', async () => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  for (const outcome of ['launched', 'failed']) {
    const res = await h.runner('POST', '/jobs/claim?kinds=closeout');
    const { sessionId, claimId } = await res.json() as { sessionId: string; claimId: string };
    assert.equal((await h.runner('POST', `/jobs/${sessionId}/${outcome}?claimId=${claimId}`)).status, 204);
    assert.deepEqual(h.rows().outbox, [], outcome);
    h.sql.exec("UPDATE jobs SET state = 'queued', claim_id = NULL WHERE kind = 'closeout'");
  }
});

test('a closeout no machine claims is ended after 30 days and never counts toward the queue depth', async () => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  assert.equal((await (await h.runner('GET', '/pool')).json() as { queueDepth: number }).queueDepth, 0);
  h.clock.now += 30 * 86_400_000;
  await h.flush();
  assert.deepEqual(closeouts(h), []);
  assert.deepEqual(sent(h.posts), [['session-created-1', 'response', 'No machine picked up this closeout within 30 days, so it was dropped.']]);
});

test('a duplicate created webhook is deduped', async () => {
  const { created, posts, rows } = setup();
  await created('session-1');
  assert.equal((await created('session-1')).status, 200);
  assert.equal(rows().jobs.length, 1);
  assert.equal(posts.length, 1);
});

test('a second delegation of the same issue replaces the queued job', async () => {
  const { created, posts, rows, claim } = setup();
  await created('session-1');
  await created('session-2');
  await created('session-3', 'issue-2');
  assert.deepEqual(rows().jobs.map((j) => j.id), ['session-2', 'session-3']);
  assert.deepEqual(posts.slice(1, 3).map(({ sessionId, type, body }) => ({ sessionId, type, body })), [
    { sessionId: 'session-1', type: 'response', body: 'Replaced by a newer delegation.' },
    { sessionId: 'session-2', type: 'thought', body: MESSAGES.queued('Hopper') },
  ]);
  assert.deepEqual(await claim(), { issueId: 'issue-1', sessionId: 'session-2' });
});

test('a stop signal posts the stopped response and drops a job not yet claimed', async () => {
  const { created, deliver, posts, rows } = setup();
  await created('session-1');
  assert.equal((await deliver(fixture('stopped'))).status, 200);
  assert.deepEqual(posts.at(-1)!.type, 'response');
  assert.equal(posts.at(-1)!.body, 'Stopped watching. The agent in Orca keeps running; stop it there if needed.');
  assert.deepEqual(rows().jobs, []);
});

test('any other prompt gets the replies thought and leaves the queue alone', async () => {
  const { created, deliver, posts, rows } = setup();
  await created('session-1');
  assert.equal((await deliver(fixture('prompted'))).status, 200);
  assert.deepEqual(posts.at(-1), {
    auth: 'Bearer access-example', sessionId: 'session-1', type: 'thought',
    body: "Hopper doesn't read replies; steer the agent in Orca.",
  });
  assert.equal(rows().jobs.length, 1);
});

test('the runner API rejects a wrong or missing bearer secret with 401', async () => {
  const { runner, created, rows } = setup();
  await created('session-1');
  for (const [method, path] of [['POST', '/jobs/claim'], ['POST', '/jobs/session-1/launched']]) {
    assert.equal((await runner(method!, path!, 'x'.repeat(32))).status, 401);
    assert.equal((await runner(method!, path!, '')).status, 401);
  }
  assert.equal(rows().jobs[0]!.state, 'queued');
});

test('claim hands out the oldest job once, then nothing', async () => {
  const { created, claim } = setup();
  await created('session-1', 'issue-1');
  await created('session-2', 'issue-2');
  assert.deepEqual(await claim(), { issueId: 'issue-1', sessionId: 'session-1' });
  assert.deepEqual(await claim(), { issueId: 'issue-2', sessionId: 'session-2' });
  assert.equal(await claim(), undefined);
});

test('the owner saves pool settings and reads them back', async () => {
  const { settingsRoute } = setup(undefined, undefined, null);
  assert.equal((await settingsRoute('GET')).status, 404);
  const saved = { ...SETTINGS, models: { ...SETTINGS.models, Luna: { agent: 'codex', model: 'gpt-6-luna' } }, refineRepo: 'owner/planning' };
  assert.equal((await settingsRoute('PUT', saved)).status, 204);
  const res = await settingsRoute('GET');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), saved);
});

test('invalid pool settings get 400 naming the key, never its value, and keep the saved ones', async () => {
  const { settingsRoute } = setup();
  for (const [body, key] of [
    [{ ...SETTINGS, levels: { ...SETTINGS.levels, deep: ['Opus', 'secret-model-name'] } }, '`levels.deep`'],
    [{ ...SETTINGS, levels: { ...SETTINGS.levels, light: [] } }, '`levels.light`'],
    [{ ...SETTINGS, levels: { ...SETTINGS.levels, deep: ['Opus', 'Opus'] } }, '`levels.deep`'],
    [{ ...SETTINGS, levels: { ...SETTINGS.levels, standard: 'Opus' } }, '`levels.standard` must be a nonempty list of configured model names, each named once, in order of preference, like "standard": ["<model name>", …]'],
    [{ ...SETTINGS, allowedCreatorIds: [] }, '`allowedCreatorIds`'],
    [{ ...SETTINGS, refineRepo: 'not a repo' }, '`refineRepo`'],
  ] as const) {
    const res = await settingsRoute('PUT', body);
    assert.equal(res.status, 400);
    const message = await res.text();
    assert.ok(message.includes(key), message);
    assert.ok(!message.includes('secret-model-name') && !message.includes('not a repo'), message);
  }
  assert.equal((await settingsRoute('PUT', '{not json')).status, 400);
  assert.equal((await settingsRoute('PUT', 'x'.repeat(64 * 1024 + 1))).status, 413);
  assert.deepEqual(await (await settingsRoute('GET')).json(), SETTINGS);
});

test('the settings routes refuse anyone without the owner password', async () => {
  const { settingsRoute } = setup();
  for (const authorization of ['', `Basic ${btoa('owner:wrong')}`, `Bearer ${BEARER}`]) {
    for (const method of ['GET', 'PUT']) {
      const res = await settingsRoute(method, method === 'PUT' ? { ...SETTINGS, skill: 'do-other' } : undefined, authorization);
      assert.equal(res.status, 401);
    }
  }
  assert.deepEqual(await (await settingsRoute('GET')).json(), SETTINGS);
});

const WORKOS_ON = { apiKey: 'sk_example', clientId: 'client_example', owners: ['user_example'], sessionSecret: 's'.repeat(32) };
const WORKOS: Config = { ...config, workos: WORKOS_ON };
const WORKOS_ENV = { WORKOS_API_KEY: WORKOS_ON.apiKey, WORKOS_CLIENT_ID: WORKOS_ON.clientId,
  WORKOS_OWNER_IDS: JSON.stringify(WORKOS_ON.owners), SESSION_SECRET: WORKOS_ON.sessionSecret };
const ORIGIN = 'https://cloud-inbox.example';
const cookiesOf = (res: Response) => Object.fromEntries(res.headers.getSetCookie().map((c) => [c.split('=')[0]!, c]));
const cookieValue = (setCookie: string) => setCookie.slice(setCookie.indexOf('=') + 1).split(';')[0]!;

/** Drives the page and sign-in routes, with WorkOS faked: it signs in `user_example` for `code-example`. */
function signInHarness(cfg: Config = WORKOS) {
  const h = setup();
  const workos: { url: string; body: Record<string, unknown> }[] = [];
  const fakeWorkos = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    workos.push({ url: String(input), body });
    return body.code === 'code-example'
      ? Response.json({ user: { id: 'user_example', email: 'owner@example.com' }, access_token: 'a', refresh_token: 'r' })
      : Response.json({ error: 'invalid_grant' }, { status: 400 });
  }) as typeof fetch;
  const page = (path: string, { method = 'GET', cookie = '', authorization = '', now = h.clock.now } = {}) =>
    handlePage(new Request(`${ORIGIN}${path}`, { method, headers: { ...(cookie && { Cookie: cookie }), ...(authorization && { Authorization: authorization }) } }),
      cfg, h.inbox(), fakeWorkos, now);
  const settings = (cookie: string, now = h.clock.now) =>
    handleSettings(new Request(`${ORIGIN}/settings`, { headers: { Cookie: cookie } }), cfg, h.inbox(), now);
  /** Signs in and returns the session cookie as a Cookie header. */
  const signIn = async () => {
    const start = await page('/auth/signin');
    const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
    const stateCookie = cookiesOf(start)['__Secure-inbox_state']!;
    const res = await page(`/auth/callback?code=code-example&state=${state}`, { cookie: `__Secure-inbox_state=${cookieValue(stateCookie)}` });
    const session = cookiesOf(res)['__Secure-owner_session'];
    return { res, session, cookie: session ? `__Secure-owner_session=${cookieValue(session)}` : '' };
  };
  return { ...h, workos, page, settings, signIn };
}

test('sign-in redirects to AuthKit with a signed state, and the callback sets a signed owner session', async () => {
  const { page, workos, signIn, settings } = signInHarness();
  const start = await page('/auth/signin');
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get('Location')!);
  assert.equal(location.origin + location.pathname, 'https://api.workos.com/user_management/authorize');
  assert.deepEqual({ ...Object.fromEntries(location.searchParams), state: undefined }, {
    client_id: 'client_example', redirect_uri: `${ORIGIN}/hopper/auth/callback`, response_type: 'code', provider: 'authkit', state: undefined });
  assert.match(cookiesOf(start)['__Secure-inbox_state']!, /HttpOnly; Secure; SameSite=Lax; Path=\/hopper\/auth\/; Max-Age=600/);

  const { res, session, cookie } = await signIn();
  assert.equal(res.status, 200);
  assert.match(await res.text(), /url=\/hopper\//);
  assert.deepEqual(workos.at(-1), { url: 'https://api.workos.com/user_management/authenticate',
    body: { client_id: 'client_example', client_secret: 'sk_example', grant_type: 'authorization_code', code: 'code-example' } });
  assert.match(session!, /HttpOnly; Secure; SameSite=Strict; Path=\/hopper\/; Max-Age=86400/);
  assert.ok(!session!.includes('owner@example.com') && !session!.includes('sk_example'));

  const read = await settings(cookie);
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), SETTINGS);
  const home = await page('/', { cookie });
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /do-implement/);
  assert.match(html, /<form method="post" action="\/hopper\/auth\/signout">/);
});

test('a bad or missing state, a failed exchange, and a tampered or expired session are all refused', async () => {
  const { page, signIn, settings, clock, workos } = signInHarness();
  const start = await page('/auth/signin');
  const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
  const stateCookie = `__Secure-inbox_state=${cookieValue(cookiesOf(start)['__Secure-inbox_state']!)}`;
  const otherStart = await page('/auth/signin');
  const otherState = new URL(otherStart.headers.get('Location')!).searchParams.get('state')!;
  for (const [query, cookie] of [
    [`code=code-example`, stateCookie],
    [`code=code-example&state=${state}`, ''],
    [`code=code-example&state=${state}x`, stateCookie],
    [`code=code-example&state=${otherState}`, stateCookie],
    [`state=${state}&error=access_denied`, stateCookie],
  ] as const) {
    const res = await page(`/auth/callback?${query}`, { cookie });
    assert.equal(res.status, 400, query);
    assert.equal(cookiesOf(res)['__Secure-owner_session'], undefined);
  }
  assert.equal(workos.length, 0);
  const expired = await page(`/auth/callback?code=code-example&state=${state}`, { cookie: stateCookie, now: clock.now + 11 * 60_000 });
  assert.equal(expired.status, 400);
  const failed = await page(`/auth/callback?code=code-wrong&state=${state}`, { cookie: stateCookie });
  assert.equal(failed.status, 400);
  assert.equal(cookiesOf(failed)['__Secure-owner_session'], undefined);
  assert.match(await failed.text(), /WorkOS/);

  const { cookie } = await signIn();
  const [name, value] = cookie.split('=') as [string, string];
  const [payload, mac] = value.split('.') as [string, string];
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), exp: clock.now + 365 * 86_400_000 })).toString('base64url');
  for (const bad of [`${name}=${forged}.${mac}`, `${name}=${payload}.${mac.slice(0, -2)}AA`, `${name}=${state}`]) {
    assert.equal((await settings(bad)).status, 401, bad);
  }
  assert.equal((await settings(cookie, clock.now + 86_400_000)).status, 401);
  assert.doesNotMatch(await (await page('/', { cookie, now: clock.now + 86_400_000 })).text(), /do-implement/);
  assert.equal((await settings(cookie, clock.now + 86_399_000)).status, 200);
});

test('a session cookie counts only while WorkOS is on, and a machine or viewer secret never passes as owner', async () => {
  const { cookie } = await signInHarness().signIn();
  const off = signInHarness(config);
  assert.equal((await off.settings(cookie)).status, 401);
  assert.equal((await off.page('/auth/signin')).status, 404);
  const on = signInHarness();
  for (const authorization of [`Bearer ${BEARER}`, `Bearer ${VIEWER}`, `Basic ${btoa(`owner:${BEARER}`)}`]) {
    const res = await handleSettings(new Request(`${ORIGIN}/settings`, { headers: { Authorization: authorization } }), WORKOS, on.inbox());
    assert.equal(res.status, 401);
    assert.doesNotMatch(await (await on.page('/', { authorization })).text(), /do-implement/);
  }
});

test('a WorkOS user who is not a listed owner gets no session, and is told the id to list', async () => {
  const { signIn } = signInHarness({ ...config, workos: { ...WORKOS_ON, owners: ['user_other'] } });
  const { res, session } = await signIn();
  assert.equal(res.status, 403);
  assert.equal(session, undefined);
  assert.match(await res.text(), /user_example/);
});

test('removing an owner id, or changing the session secret, ends a session already open; the owner password does not', async () => {
  const { cookie } = await signInHarness().signIn();
  for (const [workos, status] of [
    [WORKOS_ON, 200],
    [{ ...WORKOS_ON, owners: ['user_other'] }, 401],
    [{ ...WORKOS_ON, sessionSecret: 't'.repeat(32) }, 401],
  ] as const) {
    const h = signInHarness({ ...config, adminSecret: 'n'.repeat(32), workos: { ...workos, owners: [...workos.owners] } });
    assert.equal((await h.settings(cookie)).status, status);
    assert.equal(/do-implement/.test(await (await h.page('/', { cookie })).text()), status === 200);
  }
});

test('WorkOS on with no owner list or no session secret lets nobody in, and says what to run', async () => {
  const { cookie } = await signInHarness().signIn();
  for (const missing of [{ owners: [] }, { sessionSecret: undefined }]) {
    const h = signInHarness({ ...config, workos: { ...WORKOS_ON, ...missing } });
    assert.equal((await h.settings(cookie)).status, 401);
    const home = await (await h.page('/', { cookie })).text();
    assert.match(home, /npm run inbox -- workos/);
    assert.doesNotMatch(home, /do-implement|auth\/signin/);
    for (const path of ['/auth/signin', '/auth/callback?code=code-example&state=x']) {
      const res = await h.page(path);
      assert.equal(res.status, 403, path);
      assert.deepEqual(res.headers.getSetCookie(), []);
    }
    assert.equal(h.workos.length, 0);
  }
});

test('sign-out clears the session and returns to the page', async () => {
  const { page, signIn } = signInHarness();
  const { cookie } = await signIn();
  const res = await page('/auth/signout', { method: 'POST', cookie });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/hopper/');
  assert.match(cookiesOf(res)['__Secure-owner_session']!, /^__Secure-owner_session=; .*Path=\/hopper\/; Max-Age=0/);
  assert.equal((await page('/auth/signout')).status, 405);
});

test('the page offers sign-in when WorkOS is on, and asks for the owner password when it is off', async () => {
  const on = await signInHarness().page('/');
  assert.equal(on.status, 200);
  const html = await on.text();
  assert.match(html, /<a href="\/hopper\/auth\/signin">/);
  assert.doesNotMatch(html, /do-implement/);
  const off = signInHarness(config);
  const anonymous = await off.page('/');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('WWW-Authenticate'), 'Basic realm="cloud-inbox"');
  assert.doesNotMatch(await anonymous.text(), /do-implement|signin/);
  const owner = await off.page('/', { authorization: OWNER });
  assert.equal(owner.status, 200);
  const ownerHtml = await owner.text();
  assert.match(ownerHtml, /do-implement/);
  assert.doesNotMatch(ownerHtml, /signout/);
});

test('while WorkOS is on, the page and its forms refuse the owner password, and nothing asks a browser for it', async () => {
  const { page } = signInHarness();
  assert.doesNotMatch(await (await page('/', { authorization: OWNER })).text(), /do-implement/);
  const { section, saved, modelsForm } = sectionHarness();
  const form = await modelsForm({ name1: 'Luna', agent1: 'codex', model1: 'gpt-6-luna' });
  assert.doesNotMatch(await (await section('models', { cfg: WORKOS })).text(), /claude-opus/);
  await section('models', { method: 'POST', form, cfg: WORKOS });
  assert.deepEqual(await saved(), SETTINGS);
  const h = setup();
  const anonymous = await handleSettings(new Request(`${ORIGIN}/settings`), WORKOS, h.inbox());
  assert.deepEqual([anonymous.status, anonymous.headers.get('WWW-Authenticate')], [401, null]);
  const { request } = await worker(h, WORKOS_ENV);
  const install = await request('GET', '/install', { auth: '' });
  assert.deepEqual([install.status, install.headers.get('WWW-Authenticate')], [401, null]);
});

test('the page shows the saved settings with values escaped, and says when none are saved', async () => {
  const h = signInHarness(config);
  await h.inbox().saveSettings({ ...SETTINGS, allowedCreatorIds: ['<script>alert("x")</script>&'] });
  const res = await h.page('/', { authorization: OWNER });
  assert.equal(res.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.match(res.headers.get('Content-Security-Policy')!, /default-src 'none'/);
  const html = await res.text();
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /<code>&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;&amp;<\/code>: not in the workspace/);
  const none = await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config,
    { settings: async () => null, users: async () => { throw new Error('not asked without settings'); }, overview: async () => ({ issues: {}, claimed: [], queued: [], openPullRequests: [] }) });
  assert.match(await none.text(), /No pool settings saved yet/);
});

test('a claim carries the pool settings', async () => {
  const { created, claimed } = setup();
  await created('session-1');
  assert.deepEqual((await claimed())?.settings, SETTINGS);
});

test('with no pool settings saved, a claim hands out nothing and the job keeps waiting', async () => {
  const { created, runner, rows, settingsRoute, claim } = setup(undefined, undefined, null);
  await created('session-1');
  const res = await runner('POST', '/jobs/claim?kinds=delegation');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'no-settings' });
  assert.equal(rows().jobs[0]!.state, 'queued');
  await settingsRoute('PUT', SETTINGS);
  assert.deepEqual(await claim(), { issueId: 'issue-1', sessionId: 'session-1' });
});

test('an expired lease goes back on the queue', async () => {
  const { clock, created, claim, claimed, report } = setup();
  await created('session-1');
  await claim();
  clock.now += LEASE_MS - 1;
  assert.equal(await claim(), undefined);
  clock.now += 1;
  const again = await claimed();
  assert.equal(again?.sessionId, 'session-1');
  assert.equal((await report('session-1', 'launched', again?.claimId)).status, 204);
});

test('an expired lease is replaced by a newer delegation of its issue', async () => {
  const { clock, created, claim, posts } = setup();
  await created('session-1');
  await claim();
  await created('session-2');
  clock.now += LEASE_MS;
  assert.deepEqual(await claim(), { issueId: 'issue-1', sessionId: 'session-2' });
  assert.deepEqual(posts.at(-1), {
    auth: 'Bearer access-example', sessionId: 'session-1', type: 'response', body: 'Replaced by a newer delegation.',
  });
  assert.equal(await claim(), undefined);
});

test('launched and failed record the outcome of a claimed job only', async () => {
  const { created, claimed, report, rows } = setup();
  await created('session-1', 'issue-1');
  await created('session-2', 'issue-2');
  assert.equal((await report('session-1', 'launched', 'unclaimed')).status, 409);
  const first = await claimed();
  const second = await claimed();
  assert.notEqual(first?.claimId, second?.claimId);
  assert.equal((await report('session-1', 'launched', first?.claimId)).status, 204);
  assert.equal((await report('session-2', 'failed', second?.claimId)).status, 204);
  assert.equal((await report('session-1', 'failed', first?.claimId)).status, 409);
  assert.deepEqual(rows().jobs.map((j) => j.state), ['launched', 'failed']);
});

test('history and dedupe records are kept for 30 days', async () => {
  const { clock, created, claim, claimed, report, rows } = setup();
  await created('session-1');
  await report('session-1', 'launched', (await claimed())?.claimId);
  clock.now += 30 * 86_400_000 - 1;
  await claim();
  assert.equal(rows().jobs.length, 1);
  clock.now += 1;
  await claim();
  assert.deepEqual(rows(), { jobs: [], seen: [], outbox: [], ended: [] });
});

test('every claim stores its snapshot and marks the machine seen, whether or not it gets a job', async () => {
  const { runner, clock, created } = setup();
  await created('session-1');
  const idle = { paused: false, current: null, recent: [] };
  const paused = { paused: true, current: null, recent: [{ identifier: 'ABC-1', outcome: 'launched', time: 'earlier' }] };
  assert.equal((await runner('POST', '/jobs/claim?kinds=closeout', BEARER, { ...idle, paused: true })).status, 204);
  assert.equal((await runner('POST', '/jobs/claim?kinds=delegation', BEARER, idle)).status, 200);
  const first = new Date(clock.now).toISOString();
  clock.now += 60_000;
  // A paused Runner asks for no kinds: it's marked seen and handed nothing.
  assert.equal((await runner('POST', '/jobs/claim', OTHER_BEARER, paused)).status, 204);
  const second = new Date(clock.now).toISOString();
  clock.now += 4 * 60_000 - 1;
  const online = async () =>
    (await (await runner('GET', '/pool')).json() as { machines: { online: boolean }[] }).machines.map((m) => m.online);
  assert.deepEqual(await online(), [true, true]);
  clock.now += 1;
  const res = await runner('GET', '/pool');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await res.json(), {
    queueDepth: 0,
    machines: [
      { name: 'example-machine', online: false, lastSeenAt: first, snapshot: idle },
      { name: 'other-machine', online: true, lastSeenAt: second, snapshot: paused },
    ],
  });
});

test('a claim without settings still marks the machine seen', async () => {
  const { runner } = setup(undefined, undefined, null);
  assert.equal((await runner('POST', '/jobs/claim?kinds=delegation', BEARER, { paused: false })).status, 409);
  const { machines } = await (await runner('GET', '/pool')).json() as { machines: { online: boolean; snapshot: unknown }[] };
  assert.deepEqual([machines[0]!.online, machines[0]!.snapshot], [true, { paused: false }]);
});

test('the separate snapshot report is gone', async () => {
  const { runner } = setup();
  assert.equal((await runner('PUT', '/pool/snapshot', BEARER, { paused: false })).status, 404);
});

test('a claim with a refused snapshot is refused and leaves the previous snapshot in place', async () => {
  const { runner, inbox, created, rows } = setup();
  await created('session-1');
  const previous = { paused: false, current: null };
  assert.equal((await runner('POST', '/jobs/claim', BEARER, previous)).status, 204);
  const put = (body: BodyInit | undefined, headers?: Record<string, string>) =>
    handleRunner(new Request('https://cloud-inbox.example/jobs/claim?kinds=delegation', {
      method: 'POST', headers: { Authorization: `Bearer ${BEARER}`, ...headers }, body, duplex: 'half',
    } as RequestInit), config, inbox());
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) { pulled += chunk.length; controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  for (const [body, status, headers] of [
    [undefined, 400],
    ['{"paused": tru', 400],
    ['null', 400],
    ['[]', 400],
    ['"text"', 400],
    [`{"pad":"${'x'.repeat(64 * 1024)}"}`, 413],
    ['{}', 413, { 'Content-Length': String(64 * 1024 + 1) }],
    [endless, 413],
  ] as [BodyInit | undefined, number, Record<string, string>?][]) {
    assert.equal((await put(body, headers)).status, status, String(body).slice(0, 20));
  }
  assert.equal(cancelled, true);
  assert.ok(pulled <= 64 * 1024 + chunk.length, `read ${pulled} bytes`);
  const { machines } = await (await runner('GET', '/pool')).json() as { machines: { snapshot: unknown }[] };
  assert.deepEqual(machines[0]!.snapshot, previous);
  assert.deepEqual(rows().jobs.map((j) => j.state), ['queued']);
});

test('a configured machine that never claimed is listed offline, and the queue depth counts waiting jobs', async () => {
  const { runner, created, claim, clock } = setup();
  await created('session-1', 'issue-1');
  await created('session-2', 'issue-2');
  await claim();
  assert.deepEqual(await (await runner('GET', '/pool')).json(), {
    queueDepth: 1,
    machines: [
      { name: 'example-machine', online: true, lastSeenAt: new Date(clock.now).toISOString(), snapshot: {} },
      { name: 'other-machine', online: false, lastSeenAt: null, snapshot: null },
    ],
  });
});

test('a viewer reads the pool and nothing else; no credential reads nothing', async () => {
  const { runner, created, claimed, rows } = setup();
  await created('session-1');
  const pool = await runner('GET', '/pool', VIEWER);
  assert.equal(pool.status, 200);
  assert.equal((await pool.json() as { queueDepth: number }).queueDepth, 1);
  assert.equal((await runner('POST', '/jobs/claim', VIEWER)).status, 403);
  assert.equal((await runner('GET', '/jobs/watching', VIEWER)).status, 403);
  const job = await claimed();
  for (const [method, op] of [['GET', 'task'], ['POST', 'launched'], ['POST', 'failed']]) {
    assert.equal((await runner(method!, `/jobs/session-1/${op}?claimId=${job!.claimId}`, VIEWER)).status, 403, op);
  }
  assert.deepEqual(rows().jobs.map((j) => j.state), ['claimed']);
  // Only the secret is accepted, never its stored hash.
  assert.equal((await runner('GET', '/pool', config.viewers!['example-viewer'])).status, 401);
  assert.equal((await runner('GET', '/pool', '')).status, 401);
  assert.equal((await handleRunner(new Request('https://cloud-inbox.example/pool'), config, setup().inbox())).status, 401);
});

test('even an authenticated machine cannot retrieve a Linear token', async () => {
  const { runner } = setup();
  const res = await runner('GET', '/token');
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /access-example|refresh-example/);
});

test('unknown runner routes are 404 once authenticated', async () => {
  const { runner } = setup();
  assert.equal((await runner('GET', '/jobs/claim')).status, 404);
  assert.equal((await runner('POST', '/jobs/session-1/other')).status, 404);
});

const QUEUED = MESSAGES.queued('Hopper');
const sent = (posts: { sessionId: string; type: string; body: string }[]) =>
  posts.map(({ sessionId, type, body }) => [sessionId, type, body]);

test('a verified webhook is answered once its writes are stored, without waiting on Linear', async () => {
  const { send, flush, linear, rows, alarms, clock, createdPayload, posts } = setup();
  assert.equal((await send(createdPayload('session-1'))).status, 200);
  assert.deepEqual(rows().outbox, [{ session_id: 'session-1', type: 'thought' }]);
  assert.deepEqual(alarms, [clock.now]);
  const { waiting, release } = linear.hold();
  const delivering = flush();
  await waiting;
  // Linear is holding the first post; the next webhook is answered regardless.
  assert.equal((await send(createdPayload('session-2', 'issue-2'))).status, 200);
  assert.deepEqual(rows().jobs.map((j) => j.id), ['session-1', 'session-2']);
  assert.equal(posts.length, 0);
  release();
  await delivering;
  assert.deepEqual(sent(posts), [['session-1', 'thought', QUEUED], ['session-2', 'thought', QUEUED]]);
  assert.deepEqual(rows().outbox, []);
});

test('a failed activity stays pending across a restart and is retried without queueing the job again', async () => {
  const { created, deliver, flush, rebuild, linear, posts, rows, clock, alarms, createdPayload } = setup();
  linear.failNext = 1;
  await created('session-1');
  assert.equal(posts.length, 0);
  assert.equal(alarms.at(-1), clock.now + 10_000);
  // Linear's redelivery is deduped, and the pending thought isn't due yet.
  assert.equal((await deliver(createdPayload('session-1'))).status, 200);
  assert.equal(linear.attempts, 1);
  rebuild();
  clock.now += 10_000;
  await flush();
  assert.deepEqual(sent(posts), [['session-1', 'thought', QUEUED]]);
  assert.deepEqual(rows(), {
    jobs: [{ id: 'session-1', issue_id: 'issue-1', state: 'queued' }], seen: [{ session_id: 'session-1' }], outbox: [],
    ended: [],
  });
});

test('an activity whose token refresh fails is retried once the refresh works', async () => {
  const { created, flush, linear, posts, rows, clock, data } = setup();
  const token = data.get('token') as { expiresAt: number };
  token.expiresAt = clock.now + 1000;
  linear.refreshFails = true;
  await created('session-1');
  assert.equal(posts.length, 0);
  assert.equal(linear.attempts, 0);
  assert.equal(rows().outbox.length, 1);
  linear.refreshFails = false;
  clock.now += 10_000;
  await flush();
  assert.deepEqual(posts.map((p) => [p.auth, p.sessionId]), [['Bearer access-refreshed', 'session-1']]);
  assert.deepEqual(rows().outbox, []);
});

test('a session replaced while an earlier post is in flight never gets its queued thought', async () => {
  const { created, send, flush, linear, posts, rows, createdPayload } = setup();
  await created('session-a');
  const { waiting, release } = linear.hold();
  await send(createdPayload('session-b'));
  const delivering = flush();
  await waiting; // Linear holds the response replacing A, so B's thought is still pending.
  await send(createdPayload('session-c'));
  release();
  await delivering;
  assert.deepEqual(sent(posts), [
    ['session-a', 'thought', QUEUED],
    ['session-a', 'response', MESSAGES.replaced],
    ['session-b', 'response', MESSAGES.replaced],
    ['session-c', 'thought', QUEUED],
  ]);
  assert.deepEqual(rows().jobs, [{ id: 'session-c', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(rows().outbox, []);
});

test('a session stopped while an earlier post is in flight never gets its queued thought', async () => {
  const { created, send, flush, linear, posts, rows, createdPayload, stoppedPayload } = setup();
  await created('session-a');
  const { waiting, release } = linear.hold();
  await send(createdPayload('session-b'));
  const delivering = flush();
  await waiting;
  await send(stoppedPayload('session-b'));
  release();
  await delivering;
  assert.deepEqual(sent(posts), [
    ['session-a', 'thought', QUEUED],
    ['session-a', 'response', MESSAGES.replaced],
    ['session-b', 'response', MESSAGES.stopped],
  ]);
  assert.deepEqual(rows().jobs, []);
  assert.deepEqual(rows().outbox, []);
});

test("a session's later activity waits for its failed earlier one; other sessions don't", async () => {
  const { created, send, flush, linear, posts, clock, createdPayload } = setup();
  linear.failNext = 1;
  await created('session-1');
  await send(fixture('prompted'));
  await send(createdPayload('session-2', 'issue-2'));
  await flush();
  assert.deepEqual(sent(posts), [['session-2', 'thought', QUEUED]]);
  clock.now += 10_000;
  await flush();
  assert.deepEqual(sent(posts).slice(1), [['session-1', 'thought', QUEUED], ['session-1', 'thought', MESSAGES.replies]]);
});

test('a created webhook arriving after its stop never queues the session', async () => {
  const { deliver, created, claim, posts, rows, stoppedPayload } = setup();
  await deliver(stoppedPayload('session-a'));
  assert.equal((await created('session-a')).status, 200);
  assert.deepEqual(sent(posts), [['session-a', 'response', MESSAGES.stopped]]);
  assert.deepEqual(rows().jobs, []);
  assert.equal(await claim(), undefined);
});

test('a reply arriving after its session was replaced gets no thought', async () => {
  const { created, deliver, claim, posts, rows } = setup();
  await created('session-1');
  await created('session-2');
  assert.equal((await deliver(fixture('prompted'))).status, 200);
  assert.deepEqual(sent(posts), [
    ['session-1', 'thought', QUEUED],
    ['session-1', 'response', MESSAGES.replaced],
    ['session-2', 'thought', QUEUED],
  ]);
  assert.deepEqual(rows().ended, [{ session_id: 'session-1' }]);
  assert.deepEqual(await claim(), { issueId: 'issue-1', sessionId: 'session-2' });
  assert.equal(await claim(), undefined);
});

test('a session stopped after its claim is not requeued when the lease expires', async () => {
  const { clock, created, deliver, claim, claimed, report, rows } = setup();
  await created('session-1');
  const first = await claimed();
  await deliver(fixture('stopped'));
  clock.now += LEASE_MS;
  assert.equal(await claim(), undefined);
  assert.deepEqual(rows().jobs, []);
  assert.equal((await report('session-1', 'launched', first?.claimId)).status, 409);
});

for (const alarmFirst of [false, true]) {
  test(`a stopped claim stays stopped after 31 days offline (alarm first: ${alarmFirst})`, async () => {
    const { clock, created, deliver, claim, rows, flush } = setup();
    await created('session-1');
    assert.deepEqual(await claim(), { issueId: 'issue-1', sessionId: 'session-1' });
    await deliver(fixture('stopped'));
    clock.now += 31 * 86_400_000;
    if (alarmFirst) await flush();
    assert.equal(await claim(), undefined);
    assert.deepEqual(rows().jobs, []);
    assert.deepEqual(rows().ended, []);
  });
}

test('the ended marker expires with the rest of the history', async () => {
  const { clock, deliver, claim, rows } = setup();
  await deliver(fixture('stopped'));
  clock.now += 30 * 86_400_000;
  await claim();
  assert.deepEqual(rows().ended, []);
});

test('a failed queued thought is not retried once the runner claims and fails the job', async () => {
  const { created, claimed, report, flush, linear, posts, rows, clock } = setup();
  linear.failNext = 1;
  await created('session-1');
  const first = await claimed();
  posts.push({ auth: 'runner', sessionId: 'session-1', type: 'error', body: 'Launch failed.' });
  assert.equal((await report('session-1', 'failed', first?.claimId)).status, 204);
  clock.now += 10_000;
  await flush();
  assert.deepEqual(sent(posts), [['session-1', 'error', 'Launch failed.']]);
  assert.deepEqual(rows().outbox, []);
  // The failed thought, then the failure's delegate read and clear.
  assert.equal(linear.attempts, 3);
});

test('a claim during the token refresh cancels the queued thought before it is sent', async () => {
  const { send, runner, flush, linear, posts, rows, clock, data, createdPayload } = setup();
  await send(createdPayload('session-1'));
  // Expires after the webhook's label read, so the queued thought's send refreshes it.
  (data.get('token') as { expiresAt: number }).expiresAt = clock.now + 1000;
  const { waiting, release } = linear.hold();
  const delivering = flush();
  await waiting; // Linear holds the token refresh.
  assert.equal((await runner('POST', '/jobs/claim?kinds=delegation')).status, 200);
  release();
  await delivering;
  assert.equal(linear.attempts, 0);
  assert.deepEqual(posts, []);
  assert.deepEqual(rows().outbox, []);
});

test('a queued thought in flight at claim is not retried when it fails', async () => {
  const { send, deliver, runner, flush, linear, posts, rows, clock, createdPayload } = setup();
  await send(createdPayload('session-1'));
  await send(fixture('prompted'));
  const { waiting, release } = linear.hold();
  linear.failNext = 1;
  const delivering = flush();
  await waiting; // Linear holds the queued thought.
  assert.equal((await runner('POST', '/jobs/claim?kinds=delegation')).status, 200);
  release();
  await delivering;
  clock.now += 10_000;
  await flush();
  await deliver(fixture('stopped'));
  // The reply and the final response still go out; the queued thought never does.
  assert.deepEqual(sent(posts), [['session-1', 'thought', MESSAGES.replies], ['session-1', 'response', MESSAGES.stopped]]);
  assert.deepEqual(rows().outbox, []);
  assert.equal(linear.attempts, 3);
});

test('only paths under the base path reach Cloud Inbox, with the prefix removed', async () => {
  const stripped = underBasePath(new Request('https://cloud-inbox.example/hopper/webhook?x=1', { method: 'POST', body: 'raw' }));
  assert.equal(stripped?.url, 'https://cloud-inbox.example/webhook?x=1');
  assert.equal(stripped?.method, 'POST');
  assert.equal(await stripped?.text(), 'raw');
  for (const path of ['/webhook', '/hopper', '/hopperx/webhook', '/delegator/webhook', '/']) {
    assert.equal(underBasePath(new Request(`https://cloud-inbox.example${path}`)), null, path);
  }
});

const webhookRequest = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request('https://cloud-inbox.example/webhook', { method: 'POST', body, headers, duplex: 'half' } as RequestInit);
const refuseQueue = new Proxy({}, { get() { throw new Error('the queue must not see this request'); } }) as Inbox;

for (const [label, headers] of [
  ['no signature', {}],
  ['a signature that is too short', { 'Linear-Signature': 'a'.repeat(63) }],
  ['a signature that is too long', { 'Linear-Signature': 'a'.repeat(65) }],
  ['a signature that is not hex', { 'Linear-Signature': 'g'.repeat(64) }],
] as [string, Record<string, string>][]) {
  test(`a webhook with ${label} is refused without reading its body`, async () => {
    const request = webhookRequest('{}', headers);
    assert.equal((await handleWebhook(request, config, refuseQueue)).status, 401);
    assert.equal(request.bodyUsed, false);
  });
}

const WELL_FORMED = { 'Linear-Signature': '0'.repeat(64) };

test('a webhook declaring too large a body is refused without reading it', async () => {
  const request = webhookRequest('{}', { ...WELL_FORMED, 'Content-Length': String(MAX_WEBHOOK_BYTES + 1) });
  assert.equal((await handleWebhook(request, config, refuseQueue)).status, 413);
  assert.equal(request.bodyUsed, false);
});

for (const [label, headers] of [
  ['no Content-Length', WELL_FORMED],
  ['a false Content-Length', { ...WELL_FORMED, 'Content-Length': '2' }],
] as [string, Record<string, string>][]) {
  test(`an endless webhook body with ${label} is cut off at the limit`, async () => {
    const chunk = new Uint8Array(64 * 1024);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += chunk.length; controller.enqueue(chunk); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    assert.equal((await handleWebhook(webhookRequest(body, headers), config, refuseQueue)).status, 413);
    assert.equal(cancelled, true);
    assert.ok(pulled <= MAX_WEBHOOK_BYTES + chunk.length, `read ${pulled} bytes`);
  });
}

test('a chunked webhook is accepted at exactly the limit and refused one byte over', async () => {
  const { clock, createdPayload, inbox, rows } = setup();
  const json = JSON.stringify({ ...createdPayload('session-1'), webhookTimestamp: clock.now });
  const sendSized = (size: number) => {
    const bytes = new TextEncoder().encode(json.padEnd(size));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 1000));
        controller.enqueue(bytes.slice(1000));
        controller.close();
      },
    });
    return handleWebhook(webhookRequest(body, { 'Linear-Signature': signed(json.padEnd(size)) }), config, inbox(), clock.now);
  };
  assert.equal((await sendSized(MAX_WEBHOOK_BYTES + 1)).status, 413);
  assert.deepEqual(rows().jobs, []);
  assert.equal((await sendSized(MAX_WEBHOOK_BYTES)).status, 200);
  assert.equal(rows().jobs.length, 1);
});

test('a webhook with a well-formed signature and an empty body is a bad request', async () => {
  assert.equal((await handleWebhook(webhookRequest(null, WELL_FORMED), config, refuseQueue)).status, 400);
});

test('a correctly signed JSON body that is not an object is a bad request', async () => {
  assert.equal((await handleWebhook(webhookRequest('null', { 'Linear-Signature': signed('null') }), config, refuseQueue)).status, 400);
});

test('an expired claim cannot change the outcome of the claim that replaced it', async () => {
  const { clock, created, claimed, report, rows } = setup();
  await created('session-1');
  const a = await claimed();
  clock.now += LEASE_MS;
  const b = await claimed();
  assert.equal(b?.sessionId, 'session-1');
  assert.notEqual(a?.claimId, b?.claimId);
  assert.equal((await report('session-1', 'launched', a?.claimId)).status, 409);
  assert.equal(rows().jobs[0]!.state, 'claimed');
  assert.equal((await report('session-1', 'failed', b?.claimId)).status, 204);
  assert.equal((await report('session-1', 'launched', a?.claimId)).status, 409);
  assert.equal(rows().jobs[0]!.state, 'failed');
});

test('a claim past its lease is refused even before anyone reclaims the job', async () => {
  const { clock, created, claimed, report, rows } = setup();
  await created('session-1');
  const a = await claimed();
  clock.now += LEASE_MS;
  assert.equal((await report('session-1', 'launched', a?.claimId)).status, 409);
  assert.equal(rows().jobs[0]!.state, 'claimed');
  assert.equal((await claimed())?.sessionId, 'session-1');
});

test('an outcome without a claim id is a bad request', async () => {
  const { created, claim, runner, rows } = setup();
  await created('session-1');
  await claim();
  assert.equal((await runner('POST', '/jobs/session-1/launched')).status, 400);
  assert.equal((await runner('POST', '/jobs/session-1/failed?claimId=')).status, 400);
  assert.equal(rows().jobs[0]!.state, 'claimed');
});

const prompt = (activityId: string | undefined, sessionId = 'session-1') => {
  const payload = fixture('prompted');
  payload.agentSession.id = sessionId;
  payload.agentActivity.id = activityId;
  return payload;
};

test('a redelivered prompt gets one thought; a distinct prompt in the session gets its own', async () => {
  const { send, deliver, flush, posts, rows } = setup();
  // The first copy is still pending when its redelivery lands.
  assert.equal((await send(prompt('activity-a'))).status, 200);
  assert.equal((await send(prompt('activity-a'))).status, 200);
  await flush();
  // And once it's delivered.
  assert.equal((await deliver(prompt('activity-a'))).status, 200);
  assert.equal((await deliver(prompt('activity-b'))).status, 200);
  assert.deepEqual(sent(posts), [['session-1', 'thought', MESSAGES.replies], ['session-1', 'thought', MESSAGES.replies]]);
  assert.deepEqual(rows().outbox, []);
});

test('a prompt without an activity id is a bad request', async () => {
  const { deliver, posts, rows } = setup();
  assert.equal((await deliver(prompt(undefined))).status, 400);
  assert.equal(posts.length, 0);
  assert.deepEqual(rows().outbox, []);
});

test('prompt dedupe records expire with the rest of the history', async () => {
  const { clock, deliver, flush, posts } = setup();
  await deliver(prompt('activity-a'));
  clock.now += 30 * 86_400_000;
  await flush();
  await deliver(prompt('activity-a'));
  assert.equal(posts.length, 2);
});

test('a duplicate stop writes no second final response', async () => {
  const { deliver, send, flush, stoppedPayload, posts, rows } = setup();
  // The first response is still pending when its redelivery lands.
  await send(stoppedPayload('session-1'));
  assert.equal((await send(stoppedPayload('session-1'))).status, 200);
  await flush();
  // And once it's delivered, including a second stop with its own activity id.
  assert.equal((await deliver(stoppedPayload('session-1'))).status, 200);
  const another = stoppedPayload('session-1');
  another.agentActivity.id = 'activity-other';
  assert.equal((await deliver(another)).status, 200);
  assert.deepEqual(sent(posts), [['session-1', 'response', MESSAGES.stopped]]);
  assert.deepEqual(rows().outbox, []);
});

test('a stop without an activity id still stops the session, once', async () => {
  const { created, deliver, stoppedPayload, posts, rows } = setup();
  await created('session-1');
  const stop = stoppedPayload('session-1');
  delete stop.agentActivity.id;
  assert.equal((await deliver(stop)).status, 200);
  assert.equal((await deliver(stop)).status, 200);
  assert.deepEqual(sent(posts), [['session-1', 'thought', QUEUED], ['session-1', 'response', MESSAGES.stopped]]);
  assert.deepEqual(rows().jobs, []);
});

test('the alarm alone expires an activity failing for 30 days, logs it, and frees what waited on it', async (t) => {
  const { created, send, flush, linear, posts, rows, clock } = setup();
  linear.failNext = 1;
  await created('session-1');
  assert.equal(linear.attempts, 1);
  // Written later, so still inside the window: it goes out once the head expires.
  clock.now += 24 * 3_600_000;
  await send(prompt('activity-a'));
  clock.now += 30 * 86_400_000 - 24 * 3_600_000;
  const logged = t.mock.method(console, 'log', () => {});
  await flush();
  const lines = logged.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  assert.deepEqual(lines, [{ event: 'activity', session: 'session-1', type: 'thought', outcome: 'expired' }]);
  assert.deepEqual(sent(posts), [['session-1', 'thought', MESSAGES.replies]]);
  assert.equal(linear.attempts, 2);
  assert.deepEqual(rows().outbox, []);
  assert.deepEqual(rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: 'queued' }]);
});

// The Runner API's named operations on a claimed job.

type Harness = ReturnType<typeof setup>;
const OPERATIONS: [method: string, op: string, body?: unknown][] = [
  ['GET', 'task'], ['GET', 'watch'], ['POST', 'updates', { type: 'thought', body: 'Working.' }],
  ['POST', 'pull-request'], ['POST', 'launched'], ['POST', 'failed'],
];
/** Calls an operation on a job with a claim id. */
const call = (h: Harness, method: string, op: string, claimId: string | undefined, body?: unknown, session = 'session-1', bearer = BEARER) =>
  h.runner(method, `/jobs/${session}/${op}?claimId=${claimId}`, bearer, body);
const update = (h: Harness, claimId: string | undefined, type: string, body: string, session = 'session-1') =>
  call(h, 'POST', 'updates', claimId, { type, body }, session);
/** A harness with session-1 (issue-1) claimed, its queued thought already sent. */
async function claimedJob(githubToken?: string) {
  const h = setup(undefined, githubToken);
  await h.created('session-1');
  const claim = await h.claimed();
  h.posts.length = 0;
  h.linear.requests.length = 0;
  return { ...h, claimId: claim!.claimId };
}

test('watch recovery returns only this machine\'s launched, unended, unsuperseded claims', async () => {
  const h = await claimedJob();
  assert.equal((await h.runner('GET', '/jobs/watching', '')).status, 401);
  assert.deepEqual(await (await h.runner('GET', '/jobs/watching')).json(), []);
  await call(h, 'POST', 'launched', h.claimId);
  const jobs = await (await h.runner('GET', '/jobs/watching')).json() as Record<string, unknown>[];
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.claimId, h.claimId);
  assert.equal(jobs[0]!.sessionId, 'session-1');
  assert.equal(typeof jobs[0]!.at, 'number');
  assert.deepEqual(await (await h.runner('GET', '/jobs/watching', OTHER_BEARER)).json(), []);
  await h.send(h.createdPayload('session-2', 'issue-1'));
  assert.deepEqual(await (await h.runner('GET', '/jobs/watching')).json(), []);
  const next = await h.claimed();
  await call(h, 'POST', 'launched', next!.claimId, undefined, 'session-2');
  await update(h, next!.claimId, 'response', 'Opened.', 'session-2');
  assert.deepEqual(await (await h.runner('GET', '/jobs/watching')).json(), []);
});

for (const [method, op, body] of OPERATIONS) {
  test(`${method} ${op} needs the bearer secret, a claim id and a current claim by this machine`, async () => {
    const h = await claimedJob();
    assert.equal((await call(h, method, op, h.claimId, body, 'session-1', 'x'.repeat(32))).status, 401);
    assert.equal((await h.runner(method, `/jobs/session-1/${op}`, BEARER, body)).status, 400);
    for (const res of [
      await call(h, method, op, 'not-the-claim', body),
      // Another machine's bearer secret can't use this machine's claim, even with its id.
      await call(h, method, op, h.claimId, body, 'session-1', OTHER_BEARER),
    ]) {
      assert.equal(res.status, 409);
      assert.deepEqual(await res.json(), { error: 'not-claimed' });
    }
    // An unclaimed job, and a claim past its lease, are refused too.
    await h.created('session-2', 'issue-2');
    const unclaimed = await call(h, method, op, h.claimId, body, 'session-2');
    assert.equal(unclaimed.status, 409);
    assert.deepEqual(await unclaimed.json(), { error: 'not-claimed' });
    h.clock.now += LEASE_MS;
    const expired = await call(h, method, op, h.claimId, body);
    assert.equal(expired.status, 409);
    assert.deepEqual(await expired.json(), { error: 'not-claimed' });
    await h.flush();
    assert.deepEqual(sent(h.posts), [['session-2', 'thought', QUEUED]]); // From session-2's own delegation.
    assert.deepEqual(h.linear.requests, []);
  });
}

test('task returns what the Runner checks, read from the job and never from the request', async () => {
  const h = await claimedJob();
  const res = await h.runner('GET', `/jobs/session-1/task?claimId=${h.claimId}&issueId=issue-2&sessionId=session-2`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    delegated: true, creatorId: 'user-creator', identifier: 'ABC-1', title: 'ABC-1', description: 'Task for ABC-1',
    branchName: 'abc-1', statusType: 'unstarted', labels: ['Claude', 'Factory'],
  });
  assert.deepEqual(h.linear.requests.map((r) => r.variables), [{ issue: 'issue-1', session: 'session-1' }]);

  h.linear.world.issues['issue-1']!.delegateId = 'someone-else';
  h.linear.world.sessions['session-1']!.creatorId = null;
  const task = await (await call(h, 'GET', 'task', h.claimId)).json();
  assert.equal(task.delegated, false);
  assert.equal(task.creatorId, null);
  assert.equal(task.projectDescription, undefined);
});

test("task carries the issue's project description, empty when the project has none", async () => {
  const h = await claimedJob();
  h.linear.world.issues['issue-1']!.project = { description: 'The map.' };
  assert.equal((await (await call(h, 'GET', 'task', h.claimId)).json()).projectDescription, 'The map.');
  h.linear.world.issues['issue-1']!.project = { description: null };
  assert.equal((await (await call(h, 'GET', 'task', h.claimId)).json()).projectDescription, '');
});

/** A world holding a completed, a canceled and a started issue as `ABC-1`…`ABC-3`. */
function withStates() {
  const h = setup();
  const { issues } = h.linear.world;
  issues['issue-1']!.stateId = 'state-done';
  issues['issue-2']!.stateId = 'state-canceled';
  issues['issue-3'] = { ...issues['issue-1']!, identifier: 'ABC-3', stateId: 'state-progress' };
  /** Posts `body`, as JSON unless it's already a string. */
  const states = (body: unknown, bearer = BEARER) => handleRunner(new Request('https://cloud-inbox.example/issues/states', {
    method: 'POST', headers: { Authorization: `Bearer ${bearer}` }, body: typeof body === 'string' ? body : JSON.stringify(body),
  }), config, h.inbox());
  return { ...h, states };
}

test("a machine gets each issue's state type, and an issue Linear doesn't know is unknown", async () => {
  const { states, linear, rows } = withStates();
  const res = await states({ identifiers: ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-404', 'XYZ-1'] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { 'ABC-1': 'completed', 'ABC-2': 'canceled', 'ABC-3': 'started', 'ABC-404': 'unknown', 'XYZ-1': 'unknown' });
  assert.equal(linear.requests.length, 1);
  assert.doesNotMatch(linear.requests[0]!.query, /mutation/);
  assert.deepEqual(rows(), { jobs: [], seen: [], outbox: [], ended: [] });
});

test('a few hundred identifiers take a few Linear requests, not one per issue', async () => {
  const { states, linear } = withStates();
  const identifiers = Array.from({ length: 600 }, (_, i) => `ABC-${i + 1}`);
  const res = await states({ identifiers });
  assert.equal(res.status, 200);
  const answered = await res.json() as Record<string, string>;
  assert.equal(Object.keys(answered).length, 600);
  assert.equal(answered['ABC-3'], 'started');
  assert.equal(answered['ABC-600'], 'unknown');
  assert.equal(linear.requests.length, 3);
});

test('issue states log the machine and counts only', async (t) => {
  const { states } = withStates();
  const logged = t.mock.method(console, 'log', () => {});
  await states({ identifiers: ['ABC-1', 'ABC-404'] });
  assert.deepEqual(logged.mock.calls.map((call) => JSON.parse(call.arguments[0])),
    [{ event: 'states', machine: 'example-machine', outcome: 'ok', asked: '2', unknown: '1' }]);
});

test('issue states refuse a viewer with 403 and a missing token with 401', async () => {
  const { states, linear } = withStates();
  assert.equal((await states({ identifiers: ['ABC-1'] }, VIEWER)).status, 403);
  assert.equal((await states({ identifiers: ['ABC-1'] }, '')).status, 401);
  assert.equal(linear.requests.length, 0);
});

for (const [label, body, status] of [
  ['an oversized body', { identifiers: ['ABC-1'], padding: 'x'.repeat(64 * 1024) }, 413],
  ['too many identifiers', { identifiers: Array.from({ length: 1001 }, (_, i) => `ABC-${i + 1}`) }, 400],
  ['a malformed identifier', { identifiers: ['ABC-1', 'abc-2'] }, 400],
  ['an identifier that is not a string', { identifiers: [12] }, 400],
  ['no identifiers', { identifiers: [] }, 400],
  ['no list', { identifier: 'ABC-1' }, 400],
  ['a body that is not JSON', 'ABC-1', 400],
] as const) {
  test(`issue states refuse ${label} without asking Linear`, async () => {
    const { states, linear } = withStates();
    assert.equal((await states(body)).status, status);
    assert.equal(linear.requests.length, 0);
  });
}

test('issue states take only POST /issues/states', async () => {
  const { runner } = withStates();
  assert.equal((await runner('GET', '/issues/states')).status, 404);
  assert.equal((await runner('POST', '/issues/other', BEARER, { identifiers: ['ABC-1'] })).status, 404);
});

test('issue states answer 502 when Linear fails', async () => {
  const { states, linear } = withStates();
  linear.failNext = 1;
  const res = await states({ identifiers: ['ABC-1'] });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'linear' });
});

test('task, watch and pull-request answer 502 when Linear fails', async () => {
  const h = await claimedJob();
  h.linear.failNext = 3;
  for (const [method, op] of [['GET', 'task'], ['GET', 'watch'], ['POST', 'pull-request']] as const) {
    const res = await call(h, method, op, h.claimId);
    assert.equal(res.status, 502, `${method} ${op}`);
    assert.deepEqual(await res.json(), { error: 'linear' }, `${method} ${op}`);
  }
});

/** GitHub's view of the launch's PR, merged unless changed. */
const launchPr = (edit?: (pr: Record<string, any>) => void) => {
  const pr = { merged: true, base: { repo: { full_name: 'owner/repo' } }, head: { ref: LAUNCH.branch, repo: { full_name: 'owner/repo' } } };
  edit?.(pr);
  return pr;
};
/** session-1's launch PR merged, and its closeout job claimed; `task()` reads the closeout's task. */
async function claimedCloseout(attachment = 'https://github.com/owner/repo/pull/1') {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  h.linear.world.issues['issue-1']!.attachments = ['https://example.com/doc', attachment];
  h.linear.github = () => Response.json(launchPr());
  const { sessionId, claimId } = await (await h.runner('POST', '/jobs/claim?kinds=closeout')).json() as Record<string, string>;
  const task = async () => {
    const res = await call(h, 'GET', 'task', claimId, undefined, sessionId);
    assert.equal(res.status, 200);
    const { kind, launch, skip } = await res.json() as Record<string, unknown>;
    return { kind, launch, skip };
  };
  return { ...h, task };
}

test("a closeout task with the launch's merged PR attached returns the launch's repo and branch, with no skip", async () => {
  const h = await claimedCloseout();
  assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: undefined });
});

test("a closeout claimed more than 30 days after its launch still gets the launch's repo and branch", async () => {
  const h = await launchedJob();
  h.clock.now += 29 * 86_400_000;
  await h.deliver(mergedPayload());
  h.clock.now += 2 * 86_400_000;
  h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/1'];
  h.linear.github = () => Response.json(launchPr());
  const { sessionId, claimId } = await (await h.runner('POST', '/jobs/claim?kinds=closeout')).json() as Record<string, string>;
  const { kind, launch, skip } = await (await call(h, 'GET', 'task', claimId, undefined, sessionId)).json() as Record<string, unknown>;
  assert.deepEqual({ kind, launch, skip }, { kind: 'closeout', launch: LAUNCH, skip: undefined });
  // Once the closeout is gone too, so is its launch.
  assert.equal((await call(h, 'POST', 'launched', claimId, undefined, sessionId)).status, 204);
  h.clock.now += 30 * 86_400_000;
  await h.flush();
  assert.deepEqual(h.rows().jobs, []);
});

test('a closeout task for a canceled issue skips as canceled without asking GitHub', async () => {
  const h = await claimedCloseout();
  h.linear.world.issues['issue-1']!.stateId = 'state-canceled';
  h.linear.github = () => assert.fail('GitHub must not be read');
  assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: 'canceled' });
});

for (const [label, attachment, edit] of [
  ['from another repo', 'https://github.com/other/repo/pull/1', undefined],
  ['from a fork', undefined, (pr) => { pr.head.repo.full_name = 'someone/repo'; }],
  ['into another base repo', undefined, (pr) => { pr.base.repo.full_name = 'other/repo'; }],
  ['from another branch', undefined, (pr) => { pr.head.ref = 'other-branch'; }],
  ['not merged', undefined, (pr) => { pr.merged = false; }],
] as [string, string | undefined, ((pr: Record<string, any>) => void) | undefined][]) {
  test(`a closeout task whose only PR is ${label} skips as unverified`, async () => {
    const h = await claimedCloseout(attachment);
    if (edit) h.linear.github = () => Response.json(launchPr(edit));
    assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: 'unverified' });
  });
}

for (const status of [401, 403, 404]) {
  test(`a closeout task whose only PR GitHub refuses with ${status} skips as unreadable`, async () => {
    const h = await claimedCloseout();
    h.linear.github = () => new Response(null, { status });
    assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: 'unreadable' });
  });
}

for (const [label, github] of [
  ['a rate limit', () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })],
  ['a 5xx', () => new Response(null, { status: 502 })],
  ['a timeout', () => { throw new DOMException('Timed out', 'TimeoutError'); }],
] as [string, () => Response][]) {
  test(`a closeout task whose PR read hits ${label} skips as unverified`, async () => {
    const h = await claimedCloseout();
    h.linear.github = github;
    assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: 'unverified' });
  });
}

test('a closeout task with the merged launch PR and another PR GitHub refuses has no skip', async () => {
  const h = await claimedCloseout();
  h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/1', 'https://github.com/owner/repo/pull/2'];
  h.linear.github = (url) => url.endsWith('/2') ? new Response(null, { status: 404 }) : Response.json(launchPr());
  assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: undefined });
});

test('a status update posts only its type and body, on the job session', async () => {
  const h = await claimedJob();
  const res = await call(h, 'POST', 'updates', h.claimId,
    { type: 'thought', body: 'Started.', agentSessionId: 'session-2', sessionId: 'session-2', content: { type: 'action' } });
  assert.equal(res.status, 202);
  await h.flush();
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', 'Started.']]);
});

for (const [label, body, status] of [
  ['another activity type', { type: 'action', body: 'x' }, 400],
  ['an empty body', { type: 'thought', body: '  ' }, 400],
  ['a body over the limit', { type: 'thought', body: 'x'.repeat(MAX_UPDATE_CHARS + 1) }, 400],
  ['a non-string body', { type: 'thought', body: { text: 'x' } }, 400],
  ['a request over 16 KiB', { type: 'thought', body: 'x'.repeat(17 * 1024) }, 413],
] as const) {
  test(`a status update with ${label} gets ${status} and posts nothing`, async () => {
    const h = await claimedJob();
    assert.equal((await call(h, 'POST', 'updates', h.claimId, body)).status, status);
    await h.flush();
    assert.deepEqual(h.posts, []);
  });
}

test('a status update at the limit is accepted', async () => {
  const h = await claimedJob();
  assert.equal((await update(h, h.claimId, 'thought', 'x'.repeat(MAX_UPDATE_CHARS))).status, 202);
});

test('status updates retry through the outbox and keep per-session order', async () => {
  const h = await claimedJob();
  h.linear.failNext = 1;
  await update(h, h.claimId, 'thought', 'First.');
  await update(h, h.claimId, 'thought', 'Second.');
  await h.flush();
  assert.deepEqual(h.posts, []); // Second waits behind First.
  h.rebuild(); // And both survive a restart.
  h.clock.now += 10_000;
  await h.flush();
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', 'First.'], ['session-1', 'thought', 'Second.']]);
});

test("a queued thought still pending at claim never lands after the Runner's update", async () => {
  const h = setup();
  h.linear.failNext = 1;
  await h.created('session-1');
  const { claimId } = (await h.claimed())!;
  await update(h, claimId, 'thought', 'Started.');
  h.clock.now += 10_000;
  await h.flush();
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', 'Started.']]);
});

test("a queued thought in flight at claim lands before the Runner's update", async () => {
  const h = setup();
  await h.send(h.createdPayload('session-1'));
  const { waiting, release } = h.linear.hold();
  const delivering = h.flush();
  await waiting; // Linear holds the queued thought.
  const { claimId } = await (await h.runner('POST', '/jobs/claim?kinds=delegation')).json();
  await update(h, claimId, 'thought', 'Started.');
  release();
  await delivering;
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', QUEUED], ['session-1', 'thought', 'Started.']]);
});

for (const type of ['response', 'error']) {
  test(`a ${type} ends the session, so later updates are refused`, async () => {
    const h = await claimedJob();
    assert.equal((await update(h, h.claimId, type, 'Done.')).status, 202);
    const late = await update(h, h.claimId, 'thought', 'Late.');
    assert.equal(late.status, 409);
    assert.deepEqual(await late.json(), { error: 'ended' });
    await h.flush();
    assert.deepEqual(sent(h.posts), [['session-1', type, 'Done.']]);
  });
}

test('a stopped session refuses status updates', async () => {
  const h = await claimedJob();
  await h.deliver(h.stoppedPayload('session-1'));
  const res = await update(h, h.claimId, 'thought', 'Started.');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'ended' });
});

test('a launched job still takes updates and watch calls from the claim that launched it', async () => {
  const h = await claimedJob();
  assert.equal((await call(h, 'POST', 'launched', h.claimId)).status, 204);
  h.clock.now += 2 * LEASE_MS;
  assert.equal((await call(h, 'GET', 'watch', h.claimId)).status, 200);
  assert.equal((await update(h, h.claimId, 'response', 'Opened.')).status, 202);
  assert.equal((await update(h, 'another-claim', 'response', 'Opened.')).status, 409);
});

test('a failed job takes no more operations', async () => {
  const h = await claimedJob();
  assert.equal((await call(h, 'POST', 'failed', h.claimId)).status, 204);
  assert.equal((await update(h, h.claimId, 'error', 'Late.')).status, 409);
  assert.equal((await call(h, 'GET', 'task', h.claimId)).status, 409);
});

test('launched sets the first started status, the Orca label and the creator as assignee, and nothing else, when no status is named for the stage', async () => {
  const h = await claimedJob();
  const before = structuredClone(h.linear.world.issues['issue-1']!);
  await update(h, h.claimId, 'thought', 'Started.');
  await call(h, 'POST', 'launched', h.claimId);
  await h.flush();
  assert.deepEqual(h.linear.world.issues['issue-1'], {
    ...before, stateId: 'state-progress', assigneeId: 'user-creator', labelIds: ['label-factory', 'label-orca'],
  });
  assert.deepEqual(h.linear.world.issues['issue-2'], fakeWorld().issues['issue-2']);
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', 'Started.']]);
  // The thought went before the write-back.
  assert.equal(h.linear.requests.filter((r) => r.query.includes('issueUpdate')).length, 1);
});

/**
 * Adds the stage statuses after `In Progress`, so only a match by name picks them, and a later
 * status with the same emoji, which loses on position. `🛠` has no variation selector, as Linear may store it.
 */
const stageStatuses = (h: Harness) => h.linear.world.states.push(
  { id: 'state-refining', name: '🗺️ Refining', type: 'started', position: 2.1 },
  { id: 'state-implementing', name: '\u{1F6E0} Implementing', type: 'started', position: 2.2 },
  { id: 'state-implementing-later', name: '🛠️ Building', type: 'started', position: 2.3 },
);

test('launched sets 🛠️ Implementing for a delegation', async () => {
  const h = await claimedJob();
  stageStatuses(h);
  await call(h, 'POST', 'launched', h.claimId);
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.stateId, 'state-implementing');
});

test('launched sets 🗺️ Refining for a refinement job', async () => {
  const h = setup(undefined, undefined, { ...SETTINGS, refineRepo: 'owner/planning' });
  stageStatuses(h);
  h.linear.world.issues['issue-1']!.labelIds.push('label-wayfinder');
  await h.created('session-1');
  const { claimId } = await (await h.runner('POST', '/jobs/claim?kinds=refinement')).json() as { claimId: string };
  await call(h, 'POST', 'launched', claimId);
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.stateId, 'state-refining');
});

for (const [label, stateId] of [['already started', 'state-review'], ['done', 'state-done']]) {
  test(`launched keeps the status of an issue ${label}`, async () => {
    const h = await claimedJob();
    h.linear.world.issues['issue-1']!.stateId = stateId!;
    await call(h, 'POST', 'launched', h.claimId);
    await h.flush();
    assert.equal(h.linear.world.issues['issue-1']!.stateId, stateId);
    assert.equal(h.linear.world.issues['issue-1']!.assigneeId, 'user-creator');
  });
}

test("launched's write-back retries until Linear accepts it", async () => {
  const h = await claimedJob();
  h.linear.failNext = 1;
  await call(h, 'POST', 'launched', h.claimId);
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.stateId, 'state-todo');
  h.clock.now += 10_000;
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.stateId, 'state-progress');
  assert.deepEqual(h.rows().outbox, []);
});

test('failed clears the delegate and nothing else', async () => {
  const h = await claimedJob();
  const before = structuredClone(h.linear.world.issues['issue-1']!);
  await update(h, h.claimId, 'error', 'Repo not allowed. Fix it and delegate again to retry.');
  await call(h, 'POST', 'failed', h.claimId);
  await h.flush();
  assert.deepEqual(h.linear.world.issues['issue-1'], { ...before, delegateId: null });
  assert.deepEqual(sent(h.posts), [['session-1', 'error', 'Repo not allowed. Fix it and delegate again to retry.']]);
});

test("failed leaves a delegate that isn't this app", async () => {
  const h = await claimedJob();
  h.linear.world.issues['issue-1']!.delegateId = 'another-app';
  await call(h, 'POST', 'failed', h.claimId);
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.delegateId, 'another-app');
  assert.equal(h.linear.requests.filter((r) => r.query.includes('issueUpdate')).length, 0);
  assert.deepEqual(h.rows().outbox, []);
});

test("a failed job's delayed release leaves a newer delegation to this app alone", async () => {
  const h = await claimedJob();
  h.linear.failNext = 1;
  await call(h, 'POST', 'failed', h.claimId);
  await h.flush();
  // Delegated again while the release waits to retry; another issue's session is unaffected.
  await h.created('session-2');
  await h.created('session-3', 'issue-2');
  h.clock.now += 10_000;
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.delegateId, 'app-user-example');
  assert.equal(h.linear.requests.filter((r) => r.query.includes('issueUpdate')).length, 0);
  assert.deepEqual(sent(h.posts), [['session-2', 'thought', QUEUED], ['session-3', 'thought', QUEUED]]);
  assert.deepEqual(h.rows().outbox, []);
});

for (const [label, change] of [
  ['handed to another app', (h: Harness) => { h.linear.world.issues['issue-1']!.delegateId = 'another-app'; }],
  ['delegated again to this app', (h: Harness) => h.created('session-2')],
] as const) {
  test(`a delayed launch write-back changes nothing once the issue is ${label}`, async () => {
    const h = await claimedJob();
    h.linear.failNext = 1;
    await call(h, 'POST', 'launched', h.claimId);
    await h.flush();
    await change(h);
    const before = structuredClone(h.linear.world.issues['issue-1']!);
    h.clock.now += 10_000;
    await h.flush();
    assert.deepEqual(h.linear.world.issues['issue-1'], before);
    assert.equal(h.linear.requests.filter((r) => r.query.includes('issueUpdate')).length, 0);
    assert.deepEqual(h.rows().outbox, []);
  });
}

// A newer delegation whose job is then deleted, before its claim or after a stopped claim expires.
const forgotten: [label: string, wait: number, drop: (h: Harness) => Promise<unknown>][] = [
  ['stopped before its claim', 10_000, (h) => h.deliver(h.stoppedPayload('session-2'))],
  ['stopped after its claim and expired', LEASE_MS, async (h) => {
    assert.equal((await h.claimed())?.sessionId, 'session-2');
    await h.deliver(h.stoppedPayload('session-2'));
  }],
];
for (const outcome of ['launched', 'failed']) {
  for (const [label, wait, drop] of forgotten) {
    test(`a delayed ${outcome} write-back stays superseded after the newer job is ${label}, across a restart`, async () => {
      const h = await claimedJob();
      h.linear.failNext = 1;
      await call(h, 'POST', outcome, h.claimId);
      await h.flush();
      await h.created('session-2');
      await drop(h);
      const before = structuredClone(h.linear.world.issues['issue-1']!);
      h.rebuild();
      h.clock.now += wait;
      await h.flush();
      assert.ok(!h.rows().jobs.some((j) => j.id === 'session-2'));
      assert.deepEqual(h.linear.world.issues['issue-1'], before);
      assert.equal(h.linear.requests.filter((r) => r.query.includes('issueUpdate')).length, 0);
      assert.deepEqual(h.rows().outbox, []);
    });
  }
}

for (const outcome of ['launched', 'failed']) {
  test(`a delayed ${outcome} write-back is superseded by a newer delegation whose stop arrived first`, async () => {
    const h = await claimedJob();
    h.linear.failNext = 1;
    await call(h, 'POST', outcome, h.claimId);
    await h.flush();
    await h.deliver(h.stoppedPayload('session-2'));
    assert.equal((await h.created('session-2')).status, 200);
    assert.ok(!h.rows().jobs.some((j) => j.id === 'session-2')); // The stopped session isn't queued.
    const before = structuredClone(h.linear.world.issues['issue-1']!);
    h.rebuild();
    h.clock.now += 10_000;
    await h.flush();
    assert.deepEqual(h.linear.world.issues['issue-1'], before);
    assert.equal(h.linear.requests.filter((r) => r.query.includes('issueUpdate')).length, 0);
    assert.deepEqual(h.rows().outbox, []);
  });
}

for (const [label, settle] of [
  ['stopped', (h: Harness) => h.deliver(h.stoppedPayload('session-1'))],
  ['still claimed', (h: Harness) => h.claimed()],
] as const) {
  test(`a replayed created webhook of an older session (${label}) supersedes nothing`, async () => {
    const h = setup();
    await h.created('session-1');
    await settle(h);
    await h.created('session-2');
    const { claimId, sessionId } = (await h.claimed())!;
    assert.equal(sessionId, 'session-2');
    h.linear.failNext = 1;
    await call(h, 'POST', 'launched', claimId, undefined, 'session-2');
    await h.flush();
    assert.equal((await h.created('session-1')).status, 200);
    h.clock.now += 10_000;
    await h.flush();
    assert.equal(h.linear.world.issues['issue-1']!.stateId, 'state-progress');
    assert.deepEqual(h.rows().outbox, []);
  });
}

test('a row cancelled in flight neither deletes nor blocks newer activity', async () => {
  const h = setup();
  await h.send(h.createdPayload('session-1'));
  (h.data.get('token') as { expiresAt: number }).expiresAt = h.clock.now + 1000;
  const { waiting, release } = h.linear.hold();
  const delivering = h.flush();
  await waiting; // Linear holds the token refresh for the queued thought.
  const { claimId } = await (await h.runner('POST', '/jobs/claim?kinds=delegation')).json() as { claimId: string };
  assert.equal((await update(h, claimId, 'thought', 'Working.')).status, 202);
  await h.send(h.createdPayload('session-2', 'issue-2'));
  release();
  await delivering;
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', 'Working.'], ['session-2', 'thought', QUEUED]]);
  assert.deepEqual(h.rows().outbox, []);
});

test('watch returns the session status and only verified GitHub pull request links', async () => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
  h.linear.world.issues['issue-1']!.attachments = [
    'https://example.com/doc', 'https://github.com/owner/repo/issues/3', 'https://github.com/owner/repo/pull/7',
    'https://github.com/owner/repo/pull/8/files', 'https://github.com.evil.example/owner/repo/pull/9',
  ];
  h.linear.world.sessions['session-1'] = { creatorId: 'user-creator', status: 'active', links: [] };
  const res = await h.runner('GET', `/jobs/session-1/watch?claimId=${h.claimId}&issueId=issue-2`);
  assert.deepEqual(await res.json(), {
    sessionStatus: 'active',
    issueState: 'unstarted',
    pullRequests: ['https://github.com/owner/repo/pull/7', 'https://github.com/owner/repo/pull/8/files'],
  });
  assert.deepEqual(h.linear.requests.map((r) => r.variables), [{ issue: 'issue-1', session: 'session-1' }]);
});

test("pull-request links the first verified pull request on the job session and posts Opened, and 409 without one", async () => {
  const h = await claimedJob();
  const none = await call(h, 'POST', 'pull-request', h.claimId);
  assert.equal(none.status, 409);
  assert.deepEqual(await none.json(), { error: 'no-pr' });
  await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
  h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7', 'https://github.com/owner/repo/pull/8'];
  const res = await call(h, 'POST', 'pull-request', h.claimId, { url: 'https://evil.example', session: 'session-2' });
  assert.deepEqual(await res.json(), { url: 'https://github.com/owner/repo/pull/7' });
  assert.deepEqual(h.linear.world.sessions['session-1']!.links, ['https://github.com/owner/repo/pull/7']);
  assert.deepEqual(h.linear.requests.filter((r) => 'url' in r.variables).map((r) => r.variables),
    [{ session: 'session-1', url: 'https://github.com/owner/repo/pull/7' }]);
  await h.flush();
  assert.deepEqual(sent(h.posts).at(-1), ['session-1', 'response', 'Opened https://github.com/owner/repo/pull/7.']);
  const again = await call(h, 'POST', 'pull-request', h.claimId);
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: 'ended' });
});

test("a launch's PR that Linear never attached is found on GitHub by its head branch, and gets Opened", async () => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId, { repo: 'Owner/repo', branch: 'launch/branch' });
  const pr = (number: number, ref: string, head = 'owner/repo') => ({ html_url: `https://github.com/owner/repo/pull/${number}`,
    base: { repo: { full_name: 'owner/repo' } }, head: { ref, repo: { full_name: head } } });
  const asked: string[] = [];
  h.linear.github = (url) => { asked.push(url); return Response.json([pr(5, 'other-branch'), pr(6, 'launch/branch', 'owner/fork'), pr(7, 'launch/branch')]); };
  const watched = await call(h, 'GET', 'watch', h.claimId);
  assert.deepEqual((await watched.json() as { pullRequests: string[] }).pullRequests, ['https://github.com/owner/repo/pull/7']);
  assert.deepEqual(asked, ['https://api.github.com/repos/Owner/repo/pulls?state=all&head=Owner%3Alaunch%2Fbranch']);
  assert.deepEqual(await (await call(h, 'POST', 'pull-request', h.claimId)).json(), { url: 'https://github.com/owner/repo/pull/7' });
  await h.flush();
  assert.deepEqual(sent(h.posts).at(-1), ['session-1', 'response', 'Opened https://github.com/owner/repo/pull/7.']);
});

test('a launch with no PR attached or on GitHub has none, and an attached one is never looked up twice', async () => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
  const good = h.linear.github;
  let asked = 0;
  h.linear.github = (url, init) => { asked++; return url.includes('/pulls?') ? Response.json([]) : good(url, init); };
  assert.deepEqual((await (await call(h, 'GET', 'watch', h.claimId)).json() as { pullRequests: string[] }).pullRequests, []);
  assert.equal(asked, 1);
  h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
  assert.deepEqual((await (await call(h, 'GET', 'watch', h.claimId)).json() as { pullRequests: string[] }).pullRequests, ['https://github.com/owner/repo/pull/7']);
  assert.equal(asked, 2);
});

for (const githubToken of [undefined, 'github-token-example']) {
  test(`GitHub is asked for an unattached PR ${githubToken ? 'every check with a token' : 'only every five minutes without a token, to stay inside its limit'}`, async () => {
    const h = await claimedJob(githubToken);
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    let asked = 0;
    h.linear.github = () => { asked++; return Response.json([]); };
    for (let check = 0; check < 3; check++) await call(h, 'GET', 'watch', h.claimId);
    assert.equal(asked, githubToken ? 3 : 1);
    h.clock.now += 5 * 60_000;
    await call(h, 'GET', 'watch', h.claimId);
    assert.equal(asked, githubToken ? 4 : 2);
  });
}

test('a closeout task with no PR attached skips as unverified without asking GitHub', async () => {
  const h = await claimedCloseout();
  h.linear.world.issues['issue-1']!.attachments = [];
  let asked = 0;
  h.linear.github = () => { asked++; return Response.json([]); };
  assert.deepEqual(await h.task(), { kind: 'closeout', launch: LAUNCH, skip: 'unverified' });
  assert.equal(asked, 0);
});

test('legacy launch evidence cannot turn an attached contextual PR into success', async () => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId);
  h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
  const watched = await call(h, 'GET', 'watch', h.claimId);
  assert.deepEqual((await watched.json() as { pullRequests: string[] }).pullRequests, []);
  assert.equal((await call(h, 'POST', 'pull-request', h.claimId)).status, 409);
  assert.deepEqual(h.linear.world.sessions['session-1']!.links, []);
});

test('Runner operations never log task content, activity bodies or tokens', async (t) => {
  const logged = t.mock.method(console, 'log', () => {});
  const h = await claimedJob();
  await call(h, 'GET', 'task', h.claimId);
  await update(h, h.claimId, 'thought', 'secret-body');
  h.linear.failNext = 1;
  await h.flush();
  const output = logged.mock.calls.map((c) => String(c.arguments[0])).join('\n');
  assert.doesNotMatch(output, /Task for|secret-body|access-example|bbbbbbbb/);
  assert.match(output, /"event":"task"/);
});

test('ownership survives restart and ignores contextual attachments before a matching pre-existing PR', async () => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId, { repo: 'Owner/Repo', branch: 'launch-branch' });
  h.rebuild();
  h.linear.world.issues['issue-1']!.attachments = [
    'https://github.com/other/repo/pull/1', 'https://github.com/owner/repo/pull/2', 'https://github.com/owner/repo/pull/7',
  ];
  h.linear.github = (url) => Response.json({ base: { repo: { full_name: 'owner/repo' } },
    head: { ref: url.endsWith('/2') ? 'context-branch' : 'launch-branch', repo: { full_name: 'owner/repo' } } });
  const recovery = await (await h.runner('GET', '/jobs/watching')).json() as { launch: unknown }[];
  assert.deepEqual(recovery[0]!.launch, { repo: 'Owner/Repo', branch: 'launch-branch' });
  assert.deepEqual(await (await call(h, 'POST', 'pull-request', h.claimId)).json(), { url: 'https://github.com/owner/repo/pull/7' });
});

for (const githubToken of [undefined, 'github-token-example']) {
  test(`the PR check sends the GitHub token only when one is set (${githubToken ? 'set' : 'unset'})`, async () => {
    const h = await claimedJob(githubToken);
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
    const good = h.linear.github;
    const sentAuth: (string | null)[] = [];
    h.linear.github = (url, init) => { sentAuth.push(new Headers(init?.headers).get('Authorization')); return good(url, init); };
    const res = await call(h, 'GET', 'watch', h.claimId);
    assert.deepEqual((await res.json() as { pullRequests: string[] }).pullRequests, ['https://github.com/owner/repo/pull/7']);
    assert.deepEqual(sentAuth, [githubToken ? `Bearer ${githubToken}` : null]);
  });
}

for (const status of [401, 403, 404]) {
  test(`a GitHub ${status} posts "can't read the PR" once instead of waiting silently`, async (t) => {
    const logged = t.mock.method(console, 'log', () => {});
    const h = await claimedJob('github-token-example');
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    await h.flush();
    h.posts.length = 0;
    h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
    h.linear.github = () => new Response(null, { status });
    for (let i = 0; i < 2; i++) {
      const res = await call(h, 'GET', 'watch', h.claimId);
      assert.deepEqual((await res.json() as { pullRequests: string[] }).pullRequests, []);
    }
    await h.flush();
    assert.deepEqual(sent(h.posts), [['session-1', 'thought', MESSAGES.unreadable]]);
    assert.doesNotMatch(logged.mock.calls.map((c) => c.arguments.join(' ')).join('\n'), /github-token-example/);
  });
}

for (const [limit, headers, body] of [['primary', { 'x-ratelimit-remaining': '0' }, ''], ['secondary', { 'retry-after': '60' }, ''],
  ['secondary, message only', {}, '{"message":"You have exceeded a secondary rate limit."}']] as const) {
  test(`a GitHub ${limit} rate limit posts no token warning; a later access failure posts one`, async () => {
    const h = await claimedJob('github-token-example');
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    await h.flush();
    h.posts.length = 0;
    h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
    h.linear.github = () => new Response(body, { status: 403, headers });
    assert.deepEqual((await (await call(h, 'GET', 'watch', h.claimId)).json() as { pullRequests: string[] }).pullRequests, []);
    await h.flush();
    assert.deepEqual(sent(h.posts), []);
    h.linear.github = () => new Response(null, { status: 403 });
    for (let i = 0; i < 2; i++) await call(h, 'GET', 'watch', h.claimId);
    await h.flush();
    assert.deepEqual(sent(h.posts), [['session-1', 'thought', MESSAGES.unreadable]]);
  });
}

for (const failure of ['missing', 'failed', 'network', 'wrong-repo', 'wrong-branch', 'fork']) {
  test(`unverifiable ownership (${failure}) is retryable and rechecked before completion`, async () => {
    const h = await claimedJob();
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
    const good = h.linear.github;
    // Verify once, then change the authoritative evidence before linking/completing.
    assert.equal((await call(h, 'GET', 'watch', h.claimId)).status, 200);
    h.linear.github = () => {
      if (failure === 'network') throw new TypeError('unreachable');
      return failure === 'failed' ? new Response(null, { status: 503 }) : Response.json(
      failure === 'missing' ? {} : { base: { repo: { full_name: failure === 'wrong-repo' ? 'other/repo' : 'owner/repo' } },
        head: { ref: failure === 'wrong-branch' ? 'context' : 'launch-branch', repo: { full_name: failure === 'fork' ? 'other/repo' : 'owner/repo' } } });
    };
    assert.equal((await call(h, 'POST', 'pull-request', h.claimId)).status, 409);
    assert.equal((await update(h, h.claimId, 'response', 'Opened https://github.com/owner/repo/pull/7.')).status, 409);
    assert.equal((await (await h.runner('GET', '/jobs/watching')).json() as unknown[]).length, 1);
    h.linear.github = good;
    assert.equal((await call(h, 'POST', 'pull-request', h.claimId)).status, 200);
  });
}

for (const interrupt of ['stop', 'replace']) {
  test(`a ${interrupt} during GitHub verification cannot link or complete the old claim`, async () => {
    const h = await claimedJob();
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
    const good = h.linear.github;
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    h.linear.github = async (url) => { reached(); await blocked; return good(url); };
    const linking = call(h, 'POST', 'pull-request', h.claimId);
    await waiting;
    if (interrupt === 'stop') await h.send(h.stoppedPayload('session-1'));
    else await h.created('session-2');
    release();
    const res = await linking;
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: interrupt === 'stop' ? 'ended' : 'not-claimed' });
    assert.deepEqual(h.linear.world.sessions['session-1']!.links, []);
  });
}

test('terminal sessions reject PR success responses even with matching ownership', async () => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
  h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
  h.linear.world.sessions['session-1'] = { creatorId: 'user-creator', status: 'complete', links: [] };
  const res = await call(h, 'POST', 'pull-request', h.claimId);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'ended' });
  assert.deepEqual(h.linear.world.sessions['session-1']!.links, []);
  const opened = await update(h, h.claimId, 'response', 'Opened https://github.com/owner/repo/pull/7.');
  assert.equal(opened.status, 409);
  assert.deepEqual(await opened.json(), { error: 'no-pr' });
});

for (const launch of [{ repo: 'owner/repo' }, { repo: 'https://example.com/repo', branch: 'launch' }, { repo: 'owner/repo', branch: '../context' }]) {
  test(`malformed launch evidence is refused: ${JSON.stringify(launch)}`, async () => {
    const h = await claimedJob();
    assert.equal((await call(h, 'POST', 'launched', h.claimId, launch)).status, 400);
    assert.equal((await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' })).status, 204);
  });
}


/** The real Worker over a harness's storage. Only the Cloudflare runtime base class is replaced. */
async function worker(h: Harness, extra: Record<string, string> = {}) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers') return {
        url: `data:text/javascript,${encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')}`,
        shortCircuit: true,
      };
      return nextResolve(specifier, context);
    },
  });
  let module;
  try {
    module = await import(new URL('./worker.ts', import.meta.url).href);
  } finally { hooks.deregister(); }
  const names = new Set<string>();
  const env = { LINEAR_ORG_ID: config.orgId, ADMIN_SECRET: config.adminSecret, LINEAR_CLIENT_ID: config.app.clientId,
    LINEAR_CLIENT_SECRET: config.app.clientSecret, LINEAR_WEBHOOK_SECRET: config.app.webhookSecret,
    MACHINES: JSON.stringify(config.machines), VIEWERS: JSON.stringify(config.viewers), ...extra,
    MACHINE: { idFromName: (name: string) => { names.add(name); return name; }, get: () => inbox } };
  const inbox = new module.Machine({ storage: { ...h.storage, sql: h.sql, setAlarm: async () => {} } }, env);
  const owner = `Basic ${btoa(`owner:${config.adminSecret}`)}`;
  const request = (method: string, path: string, { body, auth = `Bearer ${BEARER}`, headers = {} }: { body?: unknown; auth?: string; headers?: Record<string, string> } = {}) =>
    module.default.fetch(new Request(`https://cloud-inbox.example/hopper${path}`, { method, redirect: 'manual',
      headers: { Authorization: auth, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env) as Promise<Response>;
  return { request, owner, names };
}

test('Worker launch acknowledgement forwards evidence through the Durable Object into durable recovery', async () => {
  const h = setup();
  await h.created('session-1');
  const { request } = await worker(h);
  const claim = await (await request('POST', '/jobs/claim?kinds=delegation', { body: {} })).json();
  const launch = { repo: 'owner/repo', branch: 'launch-branch' };
  assert.equal((await request('POST', `/jobs/session-1/launched?claimId=${claim.claimId}`, { body: launch })).status, 204);
  const recovered = await (await request('GET', '/jobs/watching')).json();
  assert.deepEqual(recovered[0].launch, launch);
});

test('the Worker saves and serves pool settings through the Durable Object to the owner only', async () => {
  const { request, owner } = await worker(setup(undefined, undefined, null));
  assert.equal((await request('POST', '/jobs/claim?kinds=delegation', { body: {} })).status, 409);
  assert.equal((await request('PUT', '/settings', { body: SETTINGS })).status, 401);
  assert.equal((await request('PUT', '/settings', { body: SETTINGS, auth: owner })).status, 204);
  assert.deepEqual(await (await request('GET', '/settings', { auth: owner })).json(), SETTINGS);
  assert.equal((await request('POST', '/jobs/claim?kinds=delegation', { body: {} })).status, 204);
});

test('the Worker serves the queue overview on the owner page through the Durable Object to the owner only', async (t) => {
  const h = setup();
  await h.created('session-1', 'issue-1');
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: {
      issues: { nodes: [{ id: 'issue-1', identifier: 'ABC-1', title: 'First task', url: 'https://linear.app/example/issue/ABC-1' }] },
      users: { nodes: h.linear.world.users },
    },
  }));
  const { request, owner } = await worker(h);
  const anon = await request('GET', '/', { auth: '' });
  assert.equal(anon.status, 401);
  assert.doesNotMatch(await anon.text(), /ABC-1|Up next/);
  const page = await request('GET', '/', { auth: owner });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Needs you[\s\S]*Running[\s\S]*Up next[\s\S]*ABC-1[\s\S]*Waiting[\s\S]*Pool settings/);
});

test('every owner route that changes something refuses a foreign Origin, and still answers a setup command, which sends none', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const logged = t.mock.method(console, 'log', () => {});
  const h = setup();
  const { request, owner } = await worker(h, WORKOS_ENV);
  const before = structuredClone(h.data);
  for (const [method, path, body] of [
    ['PUT', '/settings', { ...SETTINGS, skill: 'do-other' }], ['POST', '/settings/repo', undefined],
    ['POST', '/disconnect', undefined], ['POST', '/auth/signout', undefined], ['GET', '/install', undefined],
  ] as const) {
    for (const origin of ['https://evil.example', 'http://cloud-inbox.example', 'null']) {
      const res = await request(method, path, { body, auth: owner, headers: { Origin: origin } });
      assert.equal(res.status, 403, `${method} ${path} from ${origin}`);
      assert.deepEqual(res.headers.getSetCookie(), []);
    }
  }
  assert.deepEqual(h.data, before);
  assert.deepEqual(await (await request('GET', '/settings', { auth: owner })).json(), SETTINGS);
  assert.ok(logged.mock.calls.every((call) => !String(call.arguments[0]).includes('evil.example')));

  assert.equal((await request('PUT', '/settings', { body: { ...SETTINGS, skill: 'do-other' }, auth: owner })).status, 204);
  assert.equal((await request('GET', '/install', { auth: owner })).status, 302);
  // Linear is down here, so a disconnect that got past the check can't confirm the revocation.
  assert.equal((await request('POST', '/disconnect', { auth: owner })).status, 502);
  assert.equal((await request('POST', '/auth/signout', { auth: '', headers: { Origin: ORIGIN } })).status, 303);
});

test('sign-in and both callbacks refuse a foreign Origin before any side effect, and still answer a redirect, which sends none', async (t) => {
  let calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    return url.startsWith('https://api.workos.com/') ? Response.json({ user: { id: WORKOS_ON.owners[0] } }) : new Response(null, { status: 503 });
  });
  t.mock.method(console, 'log', () => {});
  const h = setup();
  const { request, owner } = await worker(h, WORKOS_ENV);
  const stateOf = (res: Response) => new URL(res.headers.get('Location')!).searchParams.get('state')!;
  const linear = `/callback?code=code-example&state=${stateOf(await request('GET', '/install', { auth: owner }))}`;
  const start = await request('GET', '/auth/signin');
  const workos = `/auth/callback?code=code-example&state=${stateOf(start)}`;
  const Cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
  const before = structuredClone(h.data);
  calls = [];
  for (const path of ['/auth/signin', workos, linear]) {
    for (const origin of ['https://evil.example', 'null']) {
      const res = await request('GET', path, { headers: { Origin: origin, Cookie } });
      assert.equal(res.status, 403, `${path} from ${origin}`);
      assert.deepEqual(res.headers.getSetCookie(), []);
    }
  }
  assert.deepEqual(h.data, before);
  assert.equal(calls.length, 0);

  const signedIn = await request('GET', workos, { headers: { Cookie } });
  assert.equal(signedIn.status, 200);
  assert.ok(signedIn.headers.getSetCookie().some((c) => c.startsWith('__Secure-owner_session=')));
  // Linear is down here, so a callback that got past the check fails at the token exchange.
  calls = [];
  assert.equal((await request('GET', linear)).status, 400);
  assert.ok(calls.some((url) => url.startsWith('https://api.linear.app/')));
});

test('no secret appears in a log line, page, refusal or Runner answer', async (t) => {
  const seen: string[] = [];
  t.mock.method(console, 'log', (line: string) => { seen.push(line); });
  const read = async (res: Response) => { seen.push(await res.text(), JSON.stringify([...res.headers])); };
  for (const workos of [WORKOS_ON, { ...WORKOS_ON, owners: ['user_other'] }]) {
    const { page, signIn } = signInHarness({ ...config, workos });
    const { res, cookie } = await signIn();
    await read(res);
    for (const path of ['/', '/auth/signin', '/auth/callback?code=x&state=x']) await read(await page(path, { cookie, authorization: OWNER }));
  }
  const { request, owner } = await worker(setup(), WORKOS_ENV);
  await read(await request('POST', '/disconnect', { auth: owner, headers: { Origin: 'https://evil.example' } }));
  await read(await request('GET', '/settings', { auth: owner }));
  await read(await request('POST', '/jobs/claim?kinds=delegation', { body: {} }));
  await read(await request('GET', '/pool'));
  const { request: broken } = await worker(setup(), { ...WORKOS_ENV, WORKOS_OWNER_IDS: WORKOS_ON.sessionSecret });
  await read(await broken('GET', '/'));
  assert.ok(seen.some((line) => line.includes('not-owner')) && seen.some((line) => line.includes('WORKOS_OWNER_IDS')));
  for (const secret of [config.adminSecret, config.app.clientSecret, WEBHOOK_SECRET, BEARER, WORKOS_ON.apiKey, WORKOS_ON.sessionSecret]) {
    assert.ok(!seen.join('\n').includes(secret));
  }
});

test('the Worker keeps claim snapshots in the Durable Object and serves the pool to a viewer', async () => {
  const { request } = await worker(setup());
  assert.equal((await request('POST', '/jobs/claim', { body: { paused: true } })).status, 204);
  const pool = await (await request('GET', '/pool', { auth: `Bearer ${VIEWER}` })).json();
  assert.deepEqual(pool.machines.map((m: { name: string; snapshot: unknown }) => [m.name, m.snapshot]),
    [['example-machine', { paused: true }], ['other-machine', null]]);
  assert.equal((await request('POST', '/jobs/claim', { auth: `Bearer ${VIEWER}` })).status, 403);
  assert.equal((await request('GET', '/pool', { auth: '' })).status, 401);
});

test('the Worker has one install, callback, status and disconnect, with no machine segment', async (t) => {
  const h = setup();
  h.data.delete('token');
  const { request, owner, names } = await worker(h);
  let revoked = false;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const params = new URLSearchParams(typeof init?.body === 'string' ? '' : String(init?.body ?? ''));
    calls.push(url);
    if (url === 'https://api.linear.app/oauth/revoke') { revoked = true; return new Response(null, { status: 200 }); }
    if (url === 'https://api.linear.app/oauth/token') {
      if (params.get('grant_type') === 'refresh_token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      assert.equal(params.get('redirect_uri'), 'https://cloud-inbox.example/hopper/callback');
      assert.equal(params.get('client_id'), config.app.clientId);
      return Response.json({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 86400, scope: 'read write app:assignable' });
    }
    assert.equal(url, 'https://api.linear.app/graphql');
    if (revoked) return new Response(null, { status: 401 });
    return Response.json({ data: { viewer: { id: 'app-user-example', name: 'Hopper', organization: { id: ORG } } } });
  });

  for (const route of ['install/example-machine', 'callback/example-machine', 'status/example-machine']) {
    assert.equal((await request('GET', `/${route}`, { auth: owner })).status, 404);
  }
  assert.equal((await request('POST', '/disconnect/example-machine', { auth: owner })).status, 404);
  assert.equal((await request('GET', '/install', { auth: '' })).status, 401);
  assert.equal((await request('GET', '/status', { auth: '' })).status, 401);

  const install = await request('GET', '/install', { auth: owner });
  assert.equal(install.status, 302);
  const authorize = new URL(install.headers.get('Location')!);
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://cloud-inbox.example/hopper/callback');
  assert.equal(authorize.searchParams.get('client_id'), config.app.clientId);
  const callback = await request('GET', `/callback?state=${authorize.searchParams.get('state')}&code=code-example`, { auth: '' });
  assert.equal(callback.status, 200);
  assert.equal(await callback.text(), 'Installed Hopper. Cloud Inbox holds the Linear credentials.');

  assert.deepEqual(await (await request('GET', '/status', { auth: owner })).json(), { connected: true });
  assert.equal((await request('POST', '/disconnect', { auth: owner })).status, 200);
  assert.deepEqual(await (await request('GET', '/status', { auth: owner })).json(), { connected: false });
  assert.ok(calls.includes('https://api.linear.app/oauth/revoke'));
  // Every route reached the same, single Durable Object.
  assert.deepEqual([...names], ['Hopper']);
});

test('an install that finds Hopper already installed fails and says so', async () => {
  const h = setup();
  const token = h.data.get('token');
  h.data.delete('token');
  const { request, owner } = await worker(h);
  const state = new URL((await request('GET', '/install', { auth: owner })).headers.get('Location')!).searchParams.get('state');
  h.data.set('token', token);
  const callback = await request('GET', `/callback?state=${state}&code=code-example`, { auth: '' });
  assert.equal(callback.status, 400);
  assert.equal(await callback.text(), 'Install failed: Hopper is already installed. Reinstall with the admin secret.');
});

test('the queued thought names Hopper when the install has no app name', async () => {
  const h = setup();
  delete (h.data.get('token') as { appName?: string }).appName;
  await h.created('session-1');
  assert.equal(h.posts[0]?.body, MESSAGES.queued('Hopper'));
});

test('two machines claim from one queue: each job goes to one claim, and only its machine can use it', async () => {
  const h = setup();
  await h.created('session-1', 'issue-1');
  await h.created('session-2', 'issue-2');
  const first = await h.claimed(BEARER);
  const second = await h.claimed(OTHER_BEARER);
  assert.equal(await h.claimed(BEARER), undefined);
  assert.equal(await h.claimed(OTHER_BEARER), undefined);
  assert.deepEqual([first?.sessionId, second?.sessionId], ['session-1', 'session-2']);

  // Each machine's claim id is refused from the other machine, for every operation.
  for (const [method, op, body] of OPERATIONS) {
    assert.equal((await call(h, method, op, second!.claimId, body, 'session-2', BEARER)).status, 409, `${method} ${op}`);
    assert.equal((await call(h, method, op, first!.claimId, body, 'session-1', OTHER_BEARER)).status, 409, `${method} ${op}`);
  }
  assert.equal((await call(h, 'POST', 'launched', first!.claimId, undefined, 'session-1', BEARER)).status, 204);
  assert.equal((await call(h, 'POST', 'launched', second!.claimId, undefined, 'session-2', OTHER_BEARER)).status, 204);
  const watching = async (bearer: string) =>
    (await (await h.runner('GET', '/jobs/watching', bearer)).json() as { sessionId: string }[]).map((j) => j.sessionId);
  assert.deepEqual(await watching(BEARER), ['session-1']);
  assert.deepEqual(await watching(OTHER_BEARER), ['session-2']);
});

// A job whose lease expired is pinned to the machine that held it. Stopping or delegating
// again must still clear it, whether or not a claim has settled the row back to `queued`.
for (const action of ['stopped', 'delegated again'] as const) {
  for (const settled of [false, true]) {
    test(`an expired claim pinned to an absent machine clears when ${action} (${settled ? 'after' : 'before'} settling)`, async () => {
      const h = setup();
      await h.created('session-1');
      assert.equal((await h.claimed(BEARER))?.sessionId, 'session-1');
      h.clock.now += LEASE_MS;
      if (settled) assert.equal(await h.claimed(OTHER_BEARER), undefined);
      assert.deepEqual(h.rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: settled ? 'queued' : 'claimed' }]);

      if (action === 'stopped') {
        await h.deliver(h.stoppedPayload('session-1'));
        assert.equal(await h.claimed(OTHER_BEARER), undefined);
        assert.equal(await h.claimed(BEARER), undefined);
        assert.deepEqual(h.rows().jobs, []);
        assert.deepEqual(h.posts.at(-1), {
          auth: 'Bearer access-example', sessionId: 'session-1', type: 'response', body: MESSAGES.stopped,
        });
      } else {
        await h.created('session-2');
        const next = await h.claimed(OTHER_BEARER);
        assert.equal(next?.sessionId, 'session-2');
        assert.equal(await h.claimed(BEARER), undefined);
        assert.equal((await h.report('session-2', 'launched', next?.claimId)).status, 409, 'not without its bearer');
        assert.equal((await call(h, 'POST', 'launched', next!.claimId, undefined, 'session-2', OTHER_BEARER)).status, 204);
        assert.deepEqual(h.rows().jobs, [{ id: 'session-2', issue_id: 'issue-1', state: 'launched' }]);
        assert.ok(h.posts.some((post) => post.sessionId === 'session-1' && post.body === MESSAGES.replaced));
      }
    });
  }
}

for (const status of ['complete', 'error', 'stopped']) {
  test(`a ${status} session returns before any GitHub metadata read`, async () => {
    const h = await claimedJob();
    await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
    h.linear.world.issues['issue-1']!.attachments = ['https://github.com/owner/repo/pull/7'];
    h.linear.world.sessions['session-1'] = { creatorId: 'user-creator', status, links: [] };
    let reads = 0;
    h.linear.github = () => { reads++; throw new Error('GitHub unavailable'); };
    assert.deepEqual(await (await call(h, 'GET', 'watch', h.claimId)).json(), { sessionStatus: status, pullRequests: [] });
    assert.equal(reads, 0);
  });
}

test('several slow metadata reads share one deadline and leave the watch retryable', async (t) => {
  const h = await claimedJob();
  await call(h, 'POST', 'launched', h.claimId, { repo: 'owner/repo', branch: 'launch-branch' });
  h.linear.world.issues['issue-1']!.attachments = [7, 8, 9, 10].map((n) => `https://github.com/owner/repo/pull/${n}`);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Node's native AbortSignal.timeout does not use mock timers.
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  let firstStarted!: () => void;
  let secondStarted!: () => void;
  const first = new Promise<void>((resolve) => { firstStarted = resolve; });
  const second = new Promise<void>((resolve) => { secondStarted = resolve; });
  const signals: AbortSignal[] = [];
  h.linear.github = (_url, init) => new Promise<Response>((resolve, reject) => {
    const signal = init!.signal!;
    signals.push(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    setTimeout(() => resolve(new Response(null, { status: 503 })), 4_000);
    if (signals.length === 1) firstStarted();
    else secondStarted();
  });
  const watching = call(h, 'GET', 'watch', h.claimId);
  await first;
  t.mock.timers.tick(4_000);
  await second;
  t.mock.timers.tick(1_000);
  assert.equal(signals[1]!.aborted, true);
  assert.deepEqual(await (await watching).json(), { sessionStatus: 'active', issueState: 'unstarted', pullRequests: [] });
  assert.equal(signals.length, 2);
  assert.equal((await (await h.runner('GET', '/jobs/watching')).json() as unknown[]).length, 1);
  h.linear.github = () => Response.json({ base: { repo: { full_name: 'owner/repo' } },
    head: { ref: 'launch-branch', repo: { full_name: 'owner/repo' } } });
  assert.equal((await call(h, 'POST', 'pull-request', h.claimId)).status, 200);
});

// Delegating an issue again: Linear sends an Inbox notification but no session event.

/** Past the wait Cloud Inbox gives Linear's own `created` event before it opens a session. */
const WAITED_MS = DELEGATION_WAIT_MS;
/** An Inbox notification that `issue-1` was delegated to the app. Built from Linear's published schema, not captured. */
const delegatedPayload = (id = 'notification-1', edit?: (payload: Record<string, any>) => void) => {
  const payload = fixture('delegated');
  payload.notification.id = id;
  edit?.(payload);
  return payload;
};
/** Delivers the notification, waits out the wait, then fires the alarm. */
const delegatedAgain = async (h: Harness, id?: string, edit?: (payload: Record<string, any>) => void) => {
  const res = await h.send(delegatedPayload(id, edit));
  h.clock.now += WAITED_MS;
  await h.flush();
  return res;
};

test('a delegation notification with no created event opens one session and queues one job, with the queued thought', async (t) => {
  const h = setup();
  const lines = webhookLog(t);
  assert.equal((await h.deliver(delegatedPayload())).status, 200);
  assert.deepEqual(lines(), [{
    event: 'webhook', type: 'AppUserNotification', action: 'issueAssignedToYou', issue: 'issue-1',
    notification: 'notification-1', createdAt: '2026-11-20T12:00:00.000Z', outcome: 'waiting',
  }]);
  // Nothing starts until Linear's own `created` event has had its chance.
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows().jobs, []);
  h.clock.now += WAITED_MS;
  await h.flush();
  assert.equal(sessionsCreated(h), 1);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(sent(h.posts), [['session-created-1', 'thought', MESSAGES.queued('Hopper')]]);
  assert.deepEqual(h.rows().outbox, []);
});

test('a first delegation, created event then notification, queues one job and opens no session', async (t) => {
  const h = setup();
  await h.created('session-1');
  const lines = webhookLog(t);
  await delegatedAgain(h);
  assert.deepEqual(lines().map((line) => line.outcome), ['covered']);
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(h.rows().outbox, []);
});

test('a first delegation, notification then created event, queues one job and opens no session', async () => {
  const h = setup();
  await h.deliver(delegatedPayload());
  h.clock.now += 1_000;
  await h.created('session-1');
  h.clock.now += WAITED_MS;
  await h.flush();
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(sent(h.posts), [['session-1', 'thought', MESSAGES.queued('Hopper')]]);
  assert.deepEqual(h.rows().outbox, []);
});

test("Linear's created echo for a session Cloud Inbox opened queues no second job", async (t) => {
  const h = setup();
  await delegatedAgain(h);
  const lines = webhookLog(t);
  await h.deliver(ownCreated(h, 'session-created-1'));
  await h.deliver(ownCreated(h, 'session-created-1', 'app-user-example'));
  assert.deepEqual(lines().map((line) => line.outcome), ['own-session', 'own-session']);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.equal(sent(h.posts).length, 1);
});

test("Linear's created echo arriving before the session create returns adopts the session as the one job", async () => {
  const h = setup();
  await h.send(delegatedPayload());
  h.clock.now += WAITED_MS;
  // Hold the create, the request after the history read.
  const answer = h.linear.answer;
  let create!: ReturnType<typeof h.linear.hold>;
  const reading = new Promise<void>((resolve) => {
    h.linear.answer = (query, variables) => {
      if (query.includes('history')) { create = h.linear.hold(); resolve(); }
      return answer(query, variables);
    };
  });
  const delivering = h.flush();
  await reading;
  await create.waiting;
  h.linear.answer = answer;
  await h.send(ownCreated(h, 'session-created-1'));
  create.release();
  await delivering;
  await h.flush();
  assert.equal(sessionsCreated(h), 1);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(sent(h.posts), [['session-created-1', 'thought', MESSAGES.queued('Hopper')]]);
  assert.deepEqual(h.rows().outbox, []);
  assert.equal((await taskOf(h)).creatorId, 'user-example');
});

/** Claims the waiting job and reads its task. */
const taskOf = async (h: Harness) => {
  const claim = await h.claimed();
  return { ...await (await call(h, 'GET', 'task', claim!.claimId, undefined, claim!.sessionId)).json(), ...claim! };
};

test("a session create whose response is lost is adopted from Linear's echo, not created again", async () => {
  const h = setup();
  const answer = h.linear.answer;
  h.linear.answer = (query, variables) => {
    const data = answer(query, variables);
    if (query.includes('agentSessionCreateOnIssue')) throw new Error('response lost');
    return data;
  };
  await delegatedAgain(h);
  h.linear.answer = answer;
  assert.deepEqual(h.rows().jobs, []);
  await h.deliver(ownCreated(h, 'session-created-1'));
  h.clock.now += 60_000;
  await h.flush();
  assert.equal(sessionsCreated(h), 1);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.deepEqual(h.rows().outbox, []);
});

test('delegating again replaces the earlier job of the issue, as a new created event does', async () => {
  const h = await claimedJob();
  h.clock.now += 60_000;
  await delegatedAgain(h);
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'claimed'], ['session-created-1', 'queued']]);
  assert.deepEqual(await (await h.runner('GET', '/jobs/watching')).json(), []);
  // A waiting job is ended in its thread.
  const waiting = setup();
  await waiting.created('session-1');
  waiting.clock.now += 60_000;
  await delegatedAgain(waiting);
  assert.deepEqual(waiting.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued' }]);
  assert.ok(sent(waiting.posts).some(([session, type, body]) => session === 'session-1' && type === 'response' && body === MESSAGES.replaced));
});

test('whoever delegated stands in for the session creator: in the task and as the launch assignee', async () => {
  const h = setup();
  await delegatedAgain(h);
  const task = await taskOf(h);
  assert.equal(task.creatorId, 'user-example');
  assert.equal(task.delegated, true);
  await call(h, 'POST', 'launched', task.claimId, undefined, task.sessionId);
  await h.flush();
  assert.equal(h.linear.world.issues['issue-1']!.assigneeId, 'user-example');
});

test('a delegation notification naming nobody gives a task with no creator, for the Runner to refuse', async () => {
  const h = setup();
  await delegatedAgain(h, undefined, (payload) => {
    delete payload.notification.actorId;
    delete payload.notification.actor;
  });
  assert.equal((await taskOf(h)).creatorId, null);
});

test('a repeated delegation notification starts nothing more', async (t) => {
  const h = setup();
  await delegatedAgain(h);
  const lines = webhookLog(t);
  h.clock.now += 60_000;
  assert.equal((await delegatedAgain(h)).status, 200);
  assert.deepEqual(lines().map((line) => line.outcome), ['duplicate']);
  assert.equal(sessionsCreated(h), 1);
  assert.equal(h.rows().jobs.length, 1);
});

test('a later delegation notification of the same issue opens another session', async () => {
  const h = setup();
  await delegatedAgain(h);
  h.clock.now += 60_000;
  await delegatedAgain(h, 'notification-2');
  assert.equal(sessionsCreated(h), 2);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-2', issue_id: 'issue-1', state: 'queued' }]);
});

test('an undelegation notification starts nothing and is logged as ignored, with its type and action', async (t) => {
  const h = setup();
  const lines = webhookLog(t);
  assert.equal((await delegatedAgain(h, undefined, (payload) => {
    payload.action = payload.notification.type = 'issueUnassignedFromYou';
  })).status, 200);
  assert.deepEqual(lines(), [{ event: 'webhook', type: 'AppUserNotification', action: 'issueUnassignedFromYou', outcome: 'ignored' }]);
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows(), { jobs: [], seen: [], outbox: [], ended: [] });
});

test('a delegation undone within the wait opens no session', async () => {
  const h = setup();
  await h.send(delegatedPayload());
  h.linear.world.issues['issue-1']!.delegateId = null;
  h.clock.now += WAITED_MS;
  await h.flush();
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows(), { jobs: [], seen: [], outbox: [], ended: [] });
});

test('a delegation notification waits out a Linear failure, then opens one session', async () => {
  const h = setup();
  h.linear.failNext = 1;
  await delegatedAgain(h);
  assert.deepEqual(h.rows().jobs, []);
  h.clock.now += 60_000;
  await h.flush();
  assert.equal(sessionsCreated(h), 1);
  assert.equal(h.rows().jobs.length, 1);
});

test('a delegation notification for another app user gets 403 and starts nothing', async () => {
  const h = setup();
  const res = await delegatedAgain(h, undefined, (payload) => { payload.appUserId = 'another-app'; });
  assert.equal(res.status, 403);
  assert.deepEqual(h.rows(), { jobs: [], seen: [], outbox: [], ended: [] });
});

test('an ignored webhook is logged with its type and action', async (t) => {
  const h = setup();
  const lines = webhookLog(t);
  await h.deliver({ type: 'Issue', action: 'update', organizationId: 'org-example' });
  await h.deliver({ type: 'AppUserNotification', action: 'issueAssignedToYou', organizationId: 'org-example', notification: {} });
  await h.deliver({ type: 7, organizationId: 'org-example' });
  assert.deepEqual(lines(), [
    { event: 'webhook', type: 'Issue', action: 'update', outcome: 'ignored' },
    { event: 'webhook', type: 'AppUserNotification', action: 'issueAssignedToYou', outcome: 'ignored' },
    { event: 'webhook', type: '', action: '', outcome: 'ignored' },
  ]);
});

test("a first delegation's notification arriving late, after its job was claimed, opens no second session", async (t) => {
  const h = setup();
  const made = h.clock.now;
  await h.created('session-1');
  await h.claimed();
  h.clock.now += 60_000;
  const lines = webhookLog(t);
  // Linear made the session and the notification in the same second, whenever each arrived.
  await delegatedAgain(h, undefined, (payload) => {
    payload.notification.createdAt = new Date(made + 500).toISOString();
  });
  assert.deepEqual(lines().map((line) => line.outcome), ['covered']);
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: 'claimed' }]);
});

test('a created event with no creator, on an issue delegated again long ago, is queued like any other', async () => {
  const h = setup();
  await delegatedAgain(h);
  h.clock.now += 60 * 60_000;
  await h.deliver(ownCreated(h, 'session-2'));
  assert.deepEqual(h.rows().jobs, [{ id: 'session-2', issue_id: 'issue-1', state: 'queued' }]);
});

// One delegation, however far apart Linear's session and its notification land.

const delegationLog = (t: TestContext) => {
  const logged = t.mock.method(console, 'log', () => {});
  return () => logged.mock.calls.map((call) => JSON.parse(String(call.arguments[0])).outcome);
};

test("one delegation's notification, made and arriving long after its session was claimed, opens no second session", async (t) => {
  const h = setup();
  // Linear's history: the issue was delegated once, when the session was made.
  h.linear.world.issues['issue-1']!.delegatedAt = h.clock.now;
  await h.created('session-1');
  await h.claimed();
  h.clock.now += 22_000;
  const outcomes = delegationLog(t);
  await delegatedAgain(h, undefined, (payload) => {
    payload.notification.createdAt = new Date(h.clock.now).toISOString();
  });
  assert.deepEqual(outcomes(), ['waiting', 'covered']);
  assert.equal(sessionsCreated(h), 0);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-1', issue_id: 'issue-1', state: 'claimed' }]);
  assert.deepEqual(h.rows().outbox, []);
});

test('a person undelegating and delegating again, after the first session was claimed, still starts a new run', async () => {
  const h = setup();
  await h.created('session-1');
  await h.claimed();
  h.clock.now += 60_000;
  h.linear.world.issues['issue-1']!.delegatedAt = h.clock.now;
  await delegatedAgain(h);
  assert.equal(sessionsCreated(h), 1);
  assert.deepEqual(h.rows().jobs.map((j) => [j.id, j.state]), [['session-1', 'claimed'], ['session-created-1', 'queued']]);
});

test('a second notification of a delegation whose session Cloud Inbox opened opens no other', async (t) => {
  const h = setup();
  h.linear.world.issues['issue-1']!.delegatedAt = h.clock.now;
  await delegatedAgain(h);
  await h.claimed();
  h.clock.now += 60_000;
  const outcomes = delegationLog(t);
  await delegatedAgain(h, 'notification-2');
  assert.deepEqual(outcomes(), ['waiting', 'covered']);
  assert.equal(sessionsCreated(h), 1);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'claimed' }]);
});

test("a delegation whose history Linear won't give opens its session all the same", async (t) => {
  const h = await claimedJob();
  h.clock.now += 60_000;
  const answer = h.linear.answer;
  h.linear.answer = (query, variables) => {
    if (query.includes('history')) throw new Error('refused');
    return answer(query, variables);
  };
  const outcomes = delegationLog(t);
  await delegatedAgain(h);
  assert.deepEqual(outcomes(), ['waiting', 'no-history', 'queued']);
  assert.equal(sessionsCreated(h), 1);
});

test("Linear's created event arriving after Cloud Inbox opened the delegation's session queues no second job", async (t) => {
  const h = setup();
  const made = h.clock.now;
  await delegatedAgain(h);
  await h.claimed();
  h.clock.now += 20_000;
  const lines = webhookLog(t);
  // Linear made its session when the issue was delegated; only its webhook is late.
  const late = h.createdPayload('session-1');
  late.agentSession.createdAt = new Date(made).toISOString();
  await h.deliver(late);
  assert.deepEqual(lines().map((line) => line.outcome), ['covered']);
  assert.deepEqual(h.rows().jobs, [{ id: 'session-created-1', issue_id: 'issue-1', state: 'claimed' }]);
  assert.deepEqual(sent(h.posts).filter(([session]) => session === 'session-1'), [['session-1', 'response', MESSAGES.replaced]]);
});

test('a delegation whose newest history entry only clears the delegate opens its session: Linear merged the undelegation and the new delegation', async (t) => {
  const h = setup();
  const made = h.clock.now;
  await h.created('session-1');
  await h.claimed();
  h.clock.now += 60_000;
  const answer = h.linear.answer;
  const app = { id: 'app-user-example' };
  h.linear.answer = (query, variables) => query.includes('history') ? { issue: { history: { nodes: [
    { updatedAt: new Date(h.clock.now).toISOString(), fromDelegate: app, toDelegate: null },
    { updatedAt: new Date(made).toISOString(), fromDelegate: null, toDelegate: app },
  ] } } } : answer(query, variables);
  const outcomes = delegationLog(t);
  await delegatedAgain(h);
  assert.deepEqual(outcomes(), ['waiting', 'no-history', 'queued']);
  assert.equal(sessionsCreated(h), 1);
});

test('delegation notification webhook logs omit absent or invalid createdAt and never log secrets or bodies', async (t) => {
  const h = setup();
  const lines = webhookLog(t);
  await h.deliver(delegatedPayload('notification-2', (payload) => {
    delete payload.notification.createdAt;
    payload.notification.issue.title = 'secret-title-body';
  }));
  await h.deliver(delegatedPayload('notification-3', (payload) => {
    payload.notification.createdAt = 'not-a-timestamp';
  }));
  assert.deepEqual(lines(), [
    { event: 'webhook', type: 'AppUserNotification', action: 'issueAssignedToYou', issue: 'issue-1',
      notification: 'notification-2', outcome: 'waiting' },
    { event: 'webhook', type: 'AppUserNotification', action: 'issueAssignedToYou', issue: 'issue-1',
      notification: 'notification-3', outcome: 'waiting' },
  ]);
  const raw = JSON.stringify(lines());
  assert.doesNotMatch(raw, /secret-title-body|webhook-secret-example|access-example|not-a-timestamp/);
});

test('session webhook logs include valid createdAt when present, omitting absent or invalid times and never logging secrets or bodies', async (t) => {
  const h = setup();
  const lines = webhookLog(t);
  const created = h.createdPayload('session-1');
  created.agentSession.createdAt = '2026-11-04T12:00:00.000Z';
  created.promptContext = 'secret-prompt-context';
  await h.deliver(created);
  const prompted = fixture('prompted');
  prompted.agentActivity.content.body = 'secret-reply-body';
  await h.deliver(prompted);
  const badTime = h.createdPayload('session-2', 'issue-2');
  badTime.agentSession.createdAt = 'not-a-timestamp';
  await h.deliver(badTime);
  assert.deepEqual(lines(), [
    { event: 'webhook', action: 'created', session: 'session-1', createdAt: '2026-11-04T12:00:00.000Z', outcome: 'queued' },
    { event: 'webhook', action: 'prompted', session: 'session-1', outcome: 'answered' },
    { event: 'webhook', action: 'created', session: 'session-2', outcome: 'queued' },
  ]);
  const raw = JSON.stringify(lines());
  assert.doesNotMatch(raw, /secret-prompt-context|secret-reply-body|webhook-secret-example|access-example|not-a-timestamp/);
});

/** Drives `/settings/<section>` as the owner from Cloud Inbox's own origin, unless told otherwise. */
function sectionHarness() {
  const h = setup();
  const section = (id: string, { method = 'GET', form = {} as Record<string, string> | URLSearchParams, origin = ORIGIN as string | null, authorization = OWNER, cfg = config, cookie = '' } = {}) =>
    handleSectionPage(new Request(`${ORIGIN}/settings/${id}`, {
      method,
      headers: { ...(origin && { Origin: origin }), ...(authorization && { Authorization: authorization }), ...(cookie && { Cookie: cookie }),
        ...(method === 'POST' && { 'Content-Type': 'application/x-www-form-urlencoded' }) },
      body: method === 'POST' ? new URLSearchParams(form).toString() : undefined,
    }), cfg, h.inbox());
  const saved = async () => (await h.inbox().versionedSettings()).settings;
  /** The Models form as SETTINGS shows it, at the current version. */
  const modelsForm = async (extra: Record<string, string> = {}) => ({
    version: String((await h.inbox().versionedSettings()).version),
    name0: 'Opus', agent0: 'claude', model0: 'claude-opus-5-5', effort0: 'high',
    name1: '', agent1: '', model1: '', effort1: '',
    ...extra,
  });
  return { ...h, section, saved, modelsForm };
}

test('saving the Models form with an added row stores it and returns to the summary with the saved banner', async () => {
  const { section, saved, modelsForm } = sectionHarness();
  const res = await section('models', { method: 'POST', form: await modelsForm({ name1: 'Luna', agent1: 'codex', model1: 'gpt-6-luna' }) });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('Location'), '/hopper/?saved');
  assert.deepEqual((await saved())?.models, { ...SETTINGS.models, Luna: { agent: 'codex', model: 'gpt-6-luna' } });
  const summary = await handlePage(new Request(`${ORIGIN}/?saved`, { headers: { Authorization: OWNER } }), config,
    { settings: saved, users: async () => [], overview: async () => ({ issues: {}, claimed: [], queued: [], openPullRequests: [] }) });
  assert.match(await summary.text(), /Saved\. Runners use these settings from their next claim\./);
});

test('two Models rows with one name are refused, highlighting the table', async () => {
  const { section, saved, modelsForm } = sectionHarness();
  const res = await section('models', { method: 'POST', form: await modelsForm({ name1: 'Opus', agent1: 'codex', model1: 'gpt-6-luna' }) });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Not saved\. setting `models` must name each model once\. Nothing changed/);
  assert.match(html, /<caption><mark>Models<\/mark><\/caption>/);
  assert.match(html, /name="model1" value="gpt-6-luna" aria-invalid="true"/);
  assert.deepEqual(await saved(), SETTINGS);
});

test('removing a model a level still lists is refused, naming Levels, with the posted rows kept and nothing highlighted', async () => {
  const { section, saved, modelsForm } = sectionHarness();
  const res = await section('models', { method: 'POST', form: await modelsForm({ remove0: 'on', name1: 'Luna', agent1: 'codex', model1: 'gpt-6-luna' }) });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Not saved\. setting `levels\.light` must be a nonempty list of configured model names, each named once, in order of preference, like &quot;light&quot;: \[&quot;&lt;model name&gt;&quot;, …\]\. Change Levels first\. Nothing changed; your edits are still below\./);
  assert.match(html, /name="name0" value="Opus"/);
  assert.match(html, /name="remove0" aria-label="Remove" checked/);
  assert.match(html, /name="name1" value="Luna"/);
  assert.doesNotMatch(html, /aria-invalid|<mark>/);
  assert.deepEqual(await saved(), SETTINGS);
});

test('an invalid planning repo comes back with the message and the field highlighted; an empty one removes it', async () => {
  const { section, saved, inbox } = sectionHarness();
  const version = async () => String((await inbox().versionedSettings()).version);
  const res = await section('repo', { method: 'POST', form: { version: await version(), skill: 'do-implement', refineRepo: 'not a repo' } });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Not saved\. setting `refineRepo` must be an owner\/name repo\. Nothing changed/);
  assert.match(html, /<mark>Planning repo[^<]*<\/mark><br><input name="refineRepo" value="not a repo" aria-invalid="true">/);
  assert.match(html, /<input name="skill" value="do-implement">/);
  assert.deepEqual(await saved(), SETTINGS);

  assert.equal((await section('repo', { method: 'POST', form: { version: await version(), skill: 'do-other', refineRepo: 'owner/planning' } })).status, 303);
  assert.deepEqual(await saved(), { ...SETTINGS, skill: 'do-other', refineRepo: 'owner/planning' });
  assert.equal((await section('repo', { method: 'POST', form: { version: await version(), skill: 'do-other', refineRepo: ' ' } })).status, 303);
  assert.deepEqual(await saved(), { ...SETTINGS, skill: 'do-other' });
});

test('a save over a newer version is refused as stale, keeping the edits; PUT /settings without a version still replaces', async () => {
  const { section, saved, modelsForm, settingsRoute } = sectionHarness();
  const form = await modelsForm({ name1: 'Luna', agent1: 'codex', model1: 'gpt-6-luna' });
  const changed = { ...SETTINGS, skill: 'do-other' };
  assert.equal((await settingsRoute('PUT', changed)).status, 204);
  const res = await section('models', { method: 'POST', form });
  assert.equal(res.status, 409);
  const html = await res.text();
  assert.match(html, /Settings changed since you opened this form\. <a href="\/hopper\/settings\/models">Reload<\/a> to see them\./);
  assert.match(html, /name="name1" value="Luna"/);
  assert.match(html, new RegExp(`name="version" value="${form.version}"`));
  assert.deepEqual(await saved(), changed);
  // A form opened now carries the new version and saves.
  const reloaded = await (await section('models')).text();
  assert.match(reloaded, new RegExp(`name="version" value="${Number(form.version) + 1}"`));
});

test('a stale form is refused as stale even when it would fail against the newer settings', async () => {
  const { section, saved, modelsForm, settingsRoute } = sectionHarness();
  const form = await modelsForm();
  // Someone else adds Luna and points a level at it; the old form doesn't list Luna.
  const changed = { ...SETTINGS, models: { ...SETTINGS.models, Luna: { agent: 'codex', model: 'gpt-6-luna' } }, levels: { ...SETTINGS.levels, light: ['Luna'] } };
  assert.equal((await settingsRoute('PUT', changed)).status, 204);
  const res = await section('models', { method: 'POST', form });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /Settings changed since you opened this form\./);
  assert.deepEqual(await saved(), changed);
});

test('a post from another origin or none, or without the owner, changes nothing', async () => {
  const { section, saved, modelsForm, signIn } = Object.assign(sectionHarness(), { signIn: signInHarness().signIn });
  const form = await modelsForm({ name1: 'Luna', agent1: 'codex', model1: 'gpt-6-luna' });
  for (const origin of ['https://evil.example', 'null', null]) {
    assert.equal((await section('models', { method: 'POST', form, origin })).status, 403, String(origin));
  }
  const { cookie } = await signIn();
  assert.equal((await section('models', { method: 'POST', form, origin: 'https://evil.example', authorization: '', cookie, cfg: WORKOS })).status, 403);
  for (const authorization of ['', `Basic ${btoa('owner:wrong')}`, `Bearer ${BEARER}`]) {
    const res = await section('models', { method: 'POST', form, authorization });
    assert.equal(res.status, 401);
    assert.doesNotMatch(await res.text(), /claude-opus/);
    assert.equal((await section('models', { authorization })).status, 401);
  }
  assert.deepEqual(await saved(), SETTINGS);
  // The owner session from the same origin does save.
  assert.equal((await section('models', { method: 'POST', form, authorization: '', cookie, cfg: WORKOS })).status, 303);
});

test('values with HTML characters are escaped on every form, and only editable sections have one', async () => {
  const { section, inbox } = sectionHarness();
  const evil = '"><script>x</script>';
  await inbox().saveSettings({ ...SETTINGS, allowedCreatorIds: [evil], skill: evil, refineRepo: evil, autopilotRepos: [evil], models: { [evil]: { agent: evil, model: evil, effort: evil } } } as PoolSettings);
  for (const id of ['fable', 'models', 'who', 'repo', 'autopilot']) {
    const html = await (await section(id)).text();
    assert.doesNotMatch(html, /<script/, id);
    assert.match(html, /value="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/, id);
  }
  // Levels carries the page's one script, and the names stay escaped around it.
  const levels = await (await section('levels', { method: 'POST', form: { version: String((await inbox().versionedSettings()).version), light: evil } })).text();
  assert.equal(levels.match(/<script/g)?.length, 1);
  assert.match(levels, /value="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/);
  const posted = await section('repo', { method: 'POST', form: { version: String((await inbox().versionedSettings()).version), skill: evil, refineRepo: evil } });
  assert.equal(posted.status, 400);
  assert.doesNotMatch(await posted.text(), /<script/);
  for (const id of ['nope', 'models/extra', 'toString']) assert.equal((await section(id)).status, 404, id);
  const summary = await (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  assert.deepEqual([...summary.matchAll(/href="\/hopper\/settings\/(\w+)">Edit/g)].map((m) => m[1]), ['kinds', 'levels', 'fable', 'models', 'who', 'repo', 'autopilot']);
});

test('unchecking Closeouts saves closeouts: false and the summary shows it Off, noting Refinement waits without a planning repo', async () => {
  const { section, saved, inbox } = sectionHarness();
  const summary = async () => (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  assert.match(await summary(), /<dt>Closeouts<\/dt><dd>On<\/dd><dt>Refinement<\/dt><dd>On, but waiting: no planning repo is set<\/dd>/);
  const form = await (await section('kinds')).text();
  assert.match(form, /<input type="checkbox" name="closeouts" checked> Closeouts/);
  assert.match(form, /<input type="checkbox" name="refinement" checked> Refinement/);

  const res = await section('kinds', { method: 'POST', form: { version: String((await inbox().versionedSettings()).version), refinement: 'on' } });
  assert.equal(res.status, 303);
  assert.deepEqual(await saved(), { ...SETTINGS, closeouts: false, refinement: true, reviews: false, fixes: false });
  assert.match(await summary(), /<dt>Closeouts<\/dt><dd>Off<\/dd>/);
  assert.match(await (await section('kinds')).text(), /<input type="checkbox" name="closeouts"> Closeouts/);

  await inbox().saveSettings({ ...SETTINGS, refineRepo: 'owner/planning', refinement: false });
  assert.match(await summary(), /<dt>Refinement<\/dt><dd>Off<\/dd>/);
});

test('Reviews is off until checked, and saving it on needs a configured reviewer', async () => {
  const { section, saved, inbox } = sectionHarness();
  const summary = async () => (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  const post = async (form: Record<string, string>) => section('kinds', { method: 'POST',
    form: { version: String((await inbox().versionedSettings()).version), closeouts: 'on', refinement: 'on', ...form } });
  assert.match(await summary(), /<dt>Reviews<\/dt><dd>Off<\/dd><dt>Reviewer<\/dt><dd>None<\/dd>/);
  assert.match(await (await section('kinds')).text(), /<input type="checkbox" name="reviews"> Reviews/);

  assert.match(await (await section('kinds')).text(), /name="fixes"> Fixes/);
  const refused = await post({ reviews: 'on', reviewer: '' });
  assert.equal(refused.status, 400);
  const html = await refused.text();
  assert.match(html, /<input type="checkbox" name="reviews" checked> Reviews/);
  assert.match(html, /<mark>Reviewer<\/mark><br><select name="reviewer" aria-invalid="true">/);
  assert.equal((await post({ reviews: 'on', reviewer: 'Nobody' })).status, 400);
  assert.deepEqual(await saved(), SETTINGS);

  assert.equal((await post({ reviews: 'on', fixes: 'on', reviewer: 'Opus' })).status, 303);
  assert.deepEqual(await saved(), { ...SETTINGS, closeouts: true, refinement: true, reviews: true, fixes: true, reviewer: 'Opus' });
  assert.match(await summary(), /<dt>Reviews<\/dt><dd>On<\/dd><dt>Reviewer<\/dt><dd>Opus<\/dd>/);
  assert.match(await (await section('kinds')).text(), /name="reviews" checked>[^]*<option value="Opus" selected>/);

  assert.equal((await post({ reviewer: '' })).status, 303);
  assert.deepEqual(await saved(), { ...SETTINGS, closeouts: true, refinement: true, reviews: false, fixes: false });
});

test('the Fable check form lists every model for Fable and only Claude models as judge; Off and No judge remove keys', async () => {
  const { section, saved, inbox } = sectionHarness();
  const models = { ...SETTINGS.models, Fable: { agent: 'claude', model: 'claude-fable-5-2' }, Luna: { agent: 'codex', model: 'gpt-6-luna' } };
  await inbox().saveSettings({ ...SETTINGS, models, fableCheck: { model: 'Fable', judge: 'Opus', later: 1 } });
  const version = async () => String((await inbox().versionedSettings()).version);
  const summary = async () => (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  assert.match(await summary(), /<dt>Fable model<\/dt><dd>Fable<\/dd><dt>Judge<\/dt><dd>Opus<\/dd>/);

  const html = await (await section('fable')).text();
  const options = (name: string) => [...html.match(new RegExp(`<select name="${name}"[^>]*>(.*?)</select>`))![1]!.matchAll(/<option value="([^"]*)"( selected)?>([^<]*)/g)]
    .map(([, value, selected, label]) => `${value}${selected ? '*' : ''}=${label}`);
  assert.deepEqual(options('model'), ['=Off', 'Opus=Opus', 'Fable*=Fable', 'Luna=Luna']);
  assert.deepEqual(options('judge'), ['=No judge', 'Opus*=Opus', 'Fable=Fable']);

  // A Codex judge posted anyway is refused on the Judge select.
  const refused = await section('fable', { method: 'POST', form: { version: await version(), model: 'Fable', judge: 'Luna' } });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /<mark>Judge<\/mark><br><select name="judge" aria-invalid="true">/);

  assert.equal((await section('fable', { method: 'POST', form: { version: await version(), model: 'Fable', judge: '' } })).status, 303);
  assert.deepEqual((await saved())?.fableCheck, { model: 'Fable', later: 1 });
  assert.match(await summary(), /<dt>Judge<\/dt><dd>No judge<\/dd>/);

  assert.equal((await section('fable', { method: 'POST', form: { version: await version(), model: '', judge: 'Opus' } })).status, 303);
  assert.equal('fableCheck' in (await saved())!, false);
  assert.match(await summary(), /<h3>Fable check <a href="\/hopper\/settings\/fable">Edit<\/a><\/h3>\n<p>Off\./);
});

/** SETTINGS with Luna and Fable configured, the deep level listing all three. */
async function levelsHarness() {
  const h = sectionHarness();
  const models = { ...SETTINGS.models, Luna: { agent: 'codex', model: 'gpt-6-luna' }, Fable: { agent: 'claude', model: 'claude-fable-5-2' } };
  await h.inbox().saveSettings({ ...SETTINGS, models, levels: { ...SETTINGS.levels, deep: ['Opus', 'Luna', 'Fable'] } });
  const version = async () => String((await h.inbox().versionedSettings()).version);
  /** A post of each level's names in order, as the form's hidden inputs send them. */
  const post = async (levels: Record<string, string[]>) => h.section('levels', { method: 'POST',
    form: new URLSearchParams([['version', await version()], ...Object.entries(levels).flatMap(([level, names]) => names.map((n) => [level, n]))]) });
  return { ...h, models, post };
}

test('the Levels form lists each level\'s models in order with ↑ ↓ ×, offers the rest under Add model…, and allows only its own script', async () => {
  const { section } = await levelsHarness();
  const res = await section('levels');
  assert.equal(res.status, 200);
  const html = await res.text();
  const list = (level: string) => [...html.match(new RegExp(`<ul data-level="${level}">(.*?)</ul>`, 's'))![1]!.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)]
    .map(([, name, value]) => `${name}=${value}`);
  assert.deepEqual(list('light'), ['light=Opus']);
  assert.deepEqual(list('deep'), ['deep=Opus', 'deep=Luna', 'deep=Fable']);
  assert.match(html, /<li draggable="true">.*<button type="button" data-move="up" aria-label="Move Luna up">↑<\/button><button type="button" data-move="down" aria-label="Move Luna down">↓<\/button><button type="button" data-move="remove" aria-label="Remove Luna">×<\/button><\/li>/);
  // The add select posts nothing; it offers the configured models a level doesn't list yet.
  const offered = (level: string) => [...html.match(new RegExp(`<select data-level="${level}"[^>]*>(.*?)</select>`))![1]!.matchAll(/<option value="([^"]*)"( hidden disabled)?>/g)]
    .filter(([, , hidden]) => !hidden).map(([, value]) => value);
  assert.deepEqual(offered('light'), ['', 'Luna', 'Fable']);
  assert.deepEqual(offered('deep'), ['']);
  // Safari ignores hidden on an option, so a listed model is disabled too.
  assert.match(html, /<select data-level="deep"[^>]*><option value="">Add model…<\/option><option value="Opus" hidden disabled>/);
  assert.doesNotMatch(html, /<select name=/);
  const nonce = html.match(/<script nonce="([0-9a-f]{32})">/)![1];
  assert.match(res.headers.get('Content-Security-Policy')!, new RegExp(`default-src 'none'; script-src 'nonce-${nonce}';`));
  assert.notEqual((await (await section('levels')).text()).match(/<script nonce="(\w+)"/)![1], nonce);
  assert.doesNotMatch((await section('models')).headers.get('Content-Security-Policy')!, /script-src/);
});

test('posting deep names in a new order saves that order and nothing else', async () => {
  const { post, saved, models } = await levelsHarness();
  const res = await post({ light: ['Opus'], standard: ['Opus', 'Luna'], deep: ['Fable', 'Opus', 'Luna'] });
  assert.equal(res.status, 303);
  assert.deepEqual(await saved(), { ...SETTINGS, models, levels: { light: ['Opus'], standard: ['Opus', 'Luna'], deep: ['Fable', 'Opus', 'Luna'] } });
});

test('an empty light list, or a name twice, is refused and highlighted on that level, keeping the posted lists', async () => {
  const { post, saved } = await levelsHarness();
  const before = await saved();
  const empty = await post({ standard: ['Opus'], deep: ['Luna', 'Opus'] });
  assert.equal(empty.status, 400);
  const html = await empty.text();
  assert.match(html, /Not saved\. setting `levels\.light` must be a nonempty list/);
  assert.match(html, /<legend><mark>light<\/mark><\/legend>/);
  assert.equal(html.match(/<mark>/g)?.length, 1);
  assert.match(html, /<ul data-level="deep">.*name="deep" value="Luna".*name="deep" value="Opus".*<\/ul>/s);

  const twice = await post({ light: ['Opus'], standard: ['Opus'], deep: ['Luna', 'Luna'] });
  assert.equal(twice.status, 400);
  assert.match(await twice.text(), /<legend><mark>deep<\/mark><\/legend>/);
  assert.deepEqual(await saved(), before);
});

test('settings saved before versions existed keep their body and read as version 1', async () => {
  const { inbox } = setup((db) => {
    db.exec('CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)');
    db.prepare('INSERT INTO settings (id, body) VALUES (1, ?)').run(JSON.stringify(SETTINGS));
  }, undefined, null);
  assert.deepEqual(await inbox().versionedSettings(), { settings: SETTINGS, version: 1 });
  assert.equal(await inbox().saveSettings(SETTINGS, 0), false);
  assert.equal(await inbox().saveSettings(SETTINGS, 1), true);
  assert.equal((await inbox().versionedSettings()).version, 2);
});

test('Who can delegate shows each allowed id by name and email, or as not in the workspace', async () => {
  const { inbox } = sectionHarness();
  await inbox().saveSettings({ ...SETTINGS, allowedCreatorIds: ['user-example', 'user-gone', 'user-unknown'] });
  const html = await (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  assert.match(html, /<li>Example Person &lt;person@example\.com&gt;<\/li>/);
  assert.match(html, /<li>Gone Person &lt;gone@example\.com&gt;<\/li>/);
  assert.match(html, /<li><code>user-unknown<\/code>: not in the workspace<\/li>/);
  assert.match(html, /href="\/hopper\/settings\/who">Edit/);
});

test('the Who can delegate form has a checkbox per active member and keeps an allowed id that is not one', async () => {
  const { section, saved, inbox } = sectionHarness();
  await inbox().saveSettings({ ...SETTINGS, allowedCreatorIds: ['user-example', 'user-gone'] });
  const html = await (await section('who')).text();
  assert.match(html, /<input type="checkbox" name="allowed" value="user-example" checked> Example Person &lt;person@example\.com&gt;/);
  assert.match(html, /<input type="checkbox" name="allowed" value="user-other"> Other Person &lt;other@example\.com&gt;/);
  assert.match(html, /<input type="checkbox" name="allowed" value="user-gone" checked> Gone Person &lt;gone@example\.com&gt;/);
  const version = String((await inbox().versionedSettings()).version);
  const res = await section('who', { method: 'POST', form: new URLSearchParams([['version', version], ['allowed', 'user-other'], ['allowed', 'user-gone']]) });
  assert.equal(res.status, 303);
  assert.deepEqual((await saved())?.allowedCreatorIds, ['user-other', 'user-gone']);
});

test('Who can delegate leaves out app users unless one is already allowed', async () => {
  const { section, inbox } = sectionHarness();
  await inbox().saveSettings({ ...SETTINGS, allowedCreatorIds: ['user-example', 'user-app-allowed'] });
  const summary = await (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  const form = await (await section('who')).text();
  for (const html of [summary, form]) assert.doesNotMatch(html, /Some App/);
  assert.match(summary, /<li>Allowed App &lt;allowed-app@example\.com&gt;<\/li>/);
  assert.match(form, /<input type="checkbox" name="allowed" value="user-app-allowed" checked> Allowed App/);
});

test('unchecking everyone in Who can delegate is refused with the validator message', async () => {
  const { section, saved, inbox } = sectionHarness();
  const res = await section('who', { method: 'POST', form: { version: String((await inbox().versionedSettings()).version) } });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Not saved\. setting `allowedCreatorIds` must be a nonempty list of Linear user ids\. Nothing changed/);
  // The saved id still shows, unchecked, so it can be checked again.
  assert.match(html, /<input type="checkbox" name="allowed" value="user-example"> Example Person/);
  assert.deepEqual(await saved(), SETTINGS);
});

test("with Linear unreadable, Who can delegate shows ids and a notice, has no form, and a post changes nothing", async () => {
  const { section, saved, inbox, linear } = sectionHarness();
  linear.answer = (query, variables) => { if (query.includes('users(')) throw new Error('down'); return answer(linear.world, query, variables); };
  const summary = await (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  assert.match(summary, /Couldn't load names from Linear\./);
  assert.match(summary, /<li><code>user-example<\/code><\/li>/);
  assert.doesNotMatch(summary, /settings\/who/);
  const form = await section('who');
  assert.equal(form.status, 503);
  const html = await form.text();
  assert.match(html, /Couldn't load names from Linear\./);
  assert.doesNotMatch(html, /<form/);
  const posted = await section('who', { method: 'POST', form: { version: String((await inbox().versionedSettings()).version), allowed: 'user-other' } });
  assert.equal(posted.status, 503);
  assert.deepEqual(await saved(), SETTINGS);
});

test('names and emails from Linear are escaped on the summary and the form', async () => {
  const { section, inbox, linear } = sectionHarness();
  linear.world.users[0] = { id: 'user-example', name: '<script>x</script>', email: '"><b>@example.com', active: true, app: false };
  const summary = await (await handlePage(new Request(`${ORIGIN}/`, { headers: { Authorization: OWNER } }), config, inbox())).text();
  const html = await (await section('who')).text();
  for (const page of [summary, html]) {
    assert.doesNotMatch(page, /<script|<b>/);
    assert.match(page, /&lt;script&gt;x&lt;\/script&gt; &lt;&quot;&gt;&lt;b&gt;@example\.com&gt;/);
  }
});

// The Closeouts and Refinement switches.

const kinds = (h: Harness) => h.sql.exec('SELECT id, kind FROM jobs ORDER BY rowid').toArray().map((row) => ({ ...row }));
const decisionTicket = (h: Harness, issueId = 'issue-1') => { h.linear.world.issues[issueId]!.labelIds.push('label-wayfinder'); };
const claimKinds = async (h: Harness, query = '?kinds=delegation,closeout,refinement') => {
  const res = await h.runner('POST', `/jobs/claim${query}`);
  return res.status === 204 ? undefined : (await res.json() as { sessionId: string }).sessionId;
};

test('a created webhook for an issue with a wayfinder: label queues a refinement job; without one, a delegation', async () => {
  const h = setup();
  decisionTicket(h);
  await h.created('session-1');
  await h.created('session-2', 'issue-2');
  assert.deepEqual(kinds(h), [{ id: 'session-1', kind: 'refinement' }, { id: 'session-2', kind: 'delegation' }]);
  assert.deepEqual(sent(h.posts).map(([session, type]) => [session, type]), [['session-1', 'thought'], ['session-2', 'thought']]);
});

test('a created webhook whose label read fails queues a plain delegation', async () => {
  const h = setup();
  decisionTicket(h);
  h.linear.labels = () => new Response(null, { status: 503 });
  assert.equal((await h.created('session-1')).status, 200);
  assert.deepEqual(kinds(h), [{ id: 'session-1', kind: 'delegation' }]);
});

test('a created webhook whose label read hangs still answers in time, and queues a plain delegation', async (t) => {
  const h = setup();
  decisionTicket(h);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  h.linear.labels = () => { reached(); return new Promise<Response>(() => {}); };
  const answered = h.send(h.createdPayload('session-1'));
  await waiting;
  t.mock.timers.tick(2_000);
  assert.equal((await answered).status, 200);
  assert.deepEqual(kinds(h), [{ id: 'session-1', kind: 'delegation' }]);
});

test('a delegation notification on a decision ticket queues a refinement job', async () => {
  const h = setup();
  decisionTicket(h);
  await delegatedAgain(h);
  assert.deepEqual(kinds(h), [{ id: 'session-created-1', kind: 'refinement' }]);
});

test('with closeouts off, a claim hands out no closeout job, and hands it out once closeouts are back on', async () => {
  const h = await launchedJob();
  await h.deliver(mergedPayload());
  await h.inbox().saveSettings({ ...SETTINGS, closeouts: false });
  assert.equal(await claimKinds(h), undefined);
  assert.deepEqual(closeouts(h).map((job) => job.state), ['queued']);
  await h.inbox().saveSettings({ ...SETTINGS, closeouts: true });
  assert.equal(await claimKinds(h), 'session-created-1');
});

for (const [label, settings] of [
  ['refinement off', { ...SETTINGS, refineRepo: 'owner/planning', refinement: false }],
  ['refineRepo unset', { ...SETTINGS, refinement: true }],
] as [string, PoolSettings][]) {
  test(`with ${label}, a claim hands out no refinement job but still hands out delegations`, async () => {
    const h = setup(undefined, undefined, settings);
    decisionTicket(h);
    await h.created('session-1');
    await h.created('session-2', 'issue-2');
    assert.equal(await claimKinds(h), 'session-2');
    assert.equal(await claimKinds(h), undefined);
    assert.deepEqual(h.rows().jobs.map((job) => job.state), ['queued', 'claimed']);
    await h.inbox().saveSettings({ ...SETTINGS, refineRepo: 'owner/planning' });
    assert.equal(await claimKinds(h), 'session-1');
  });
}

test('a Runner that asks only for delegations gets no refinement job, and the pool counts it as waiting', async () => {
  const h = setup(undefined, undefined, { ...SETTINGS, refineRepo: 'owner/planning' });
  decisionTicket(h);
  await h.created('session-1');
  assert.equal(await claimKinds(h, '?kinds=delegation,closeout'), undefined);
  assert.equal((await h.inbox().pool([])).queueDepth, 1);
  assert.equal(await claimKinds(h), 'session-1');
});

test('a claimed refinement job is unaffected by Refinement turning off', async () => {
  const h = setup(undefined, undefined, { ...SETTINGS, refineRepo: 'owner/planning' });
  decisionTicket(h);
  await h.created('session-1');
  const res = await h.runner('POST', '/jobs/claim?kinds=refinement');
  const { claimId } = await res.json() as { claimId: string };
  await h.inbox().saveSettings({ ...SETTINGS, refineRepo: 'owner/planning', refinement: false });
  assert.equal((await h.runner('POST', `/jobs/session-1/launched?claimId=${claimId}`)).status, 204);
  assert.deepEqual(h.rows().jobs.map((job) => job.state), ['launched']);
});

test('a Refinement job whose label went before launch gets its closeout when its PR merges', async (t) => {
  const h = setup();
  decisionTicket(h);
  await h.inbox().saveSettings({ ...SETTINGS, refineRepo: 'owner/planning' });
  await h.created('session-1');
  const res = await h.runner('POST', '/jobs/claim?kinds=refinement');
  const { claimId } = await res.json() as { claimId: string };
  assert.equal((await h.runner('POST', `/jobs/session-1/launched?claimId=${claimId}`, BEARER, LAUNCH)).status, 204);
  await h.flush();
  const lines = webhookLog(t);
  await h.deliver(mergedPayload());
  assert.deepEqual(lines().map((line) => line.outcome), ['queued']);
});

test('a claim carries the settings it was filtered with', async () => {
  const h = setup();
  decisionTicket(h);
  await h.inbox().saveSettings({ ...SETTINGS, refineRepo: 'owner/planning' });
  await h.created('session-1');
  const job = await h.inbox().claim('example-machine', {}, ['refinement']);
  assert.ok(job && job !== 'no-settings');
  assert.equal(job.settings.refineRepo, 'owner/planning');
});

const REVIEWS: PoolSettings = { ...SETTINGS, reviews: true, reviewer: 'Opus' };
const PR = 'https://github.com/owner/repo/pull/7';
/** The launch's open draft PR on GitHub, green and not yet reviewed until a test changes it. */
const readyPr = () => ({ sha: 'a'.repeat(40), draft: true, state: 'open', merged: false, branch: LAUNCH.branch,
  run: { status: 'completed', conclusion: 'success' } as { status: string; conclusion: string | null } | undefined, autopilot: undefined as { state: string; description: string } | undefined, statuses: ['deploy'] });
/** session-1 launched and its PR linked, on GitHub as `pr`. `watched()` is the Runner's watch, two minutes after the last. */
async function openedJob(settings: PoolSettings = REVIEWS, githubToken: string | undefined = 'github-example') {
  const h = setup(undefined, githubToken, settings);
  const pr = readyPr();
  const reads: string[] = [];
  h.linear.github = (url) => {
    const path = url.replace('https://api.github.com/repos/owner/repo/', '');
    reads.push(path);
    if (path === 'pulls/7') {
      return Response.json({ html_url: PR, draft: pr.draft, state: pr.state, merged: pr.merged,
        base: { repo: { full_name: 'owner/repo' } }, head: { ref: pr.branch, sha: pr.sha, repo: { full_name: 'owner/repo' } } });
    }
    if (path === `actions/workflows/factory-verifier.yml/runs?head_sha=${pr.sha}&event=pull_request&per_page=1`) {
      return Response.json({ workflow_runs: pr.run ? [pr.run] : [] });
    }
    if (path === `commits/${pr.sha}/status?per_page=100`) return Response.json({ statuses: [...pr.statuses.map((context) => ({ context })), ...(pr.autopilot ? [{ context: 'autopilot', ...pr.autopilot }] : [])] });
    return new Response(null, { status: 404 });
  };
  await h.created('session-1');
  const { claimId } = (await h.claimed())!;
  await call(h, 'POST', 'launched', claimId, LAUNCH);
  h.linear.world.issues['issue-1']!.attachments = [PR];
  assert.equal((await call(h, 'POST', 'pull-request', claimId)).status, 200);
  await h.flush();
  h.posts.length = 0;
  h.linear.requests.length = 0;
  reads.length = 0;
  const watched = async (idle = true, after = 2 * 60_000) => {
    h.clock.now += after;
    const res = await h.runner('GET', `/jobs/session-1/watch?claimId=${claimId}${idle ? '&idle=true' : ''}`);
    await h.flush();
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return { ...h, claimId, pr, reads, watched };
}
const reviewJobs = (h: Harness) => h.sql.exec("SELECT id, issue_id, state, machine FROM jobs WHERE kind = 'review'").toArray().map((row) => ({ ...row }));

test('an idle draft PR with a green verifier and no review gets one review job, however many times it is watched', async () => {
  const h = await openedJob();
  const { body } = await h.watched();
  assert.deepEqual(body, { sessionStatus: 'complete', pullRequests: [PR], opened: true,
    head: { sha: h.pr.sha, draft: true, verifier: 'success', reviewed: false } });
  assert.deepEqual(reviewJobs(h), [{ id: 'session-created-1', issue_id: 'issue-1', state: 'queued', machine: 'example-machine' }]);
  for (let i = 0; i < 3; i++) await h.watched();
  h.rebuild();
  await h.watched();
  assert.equal(reviewJobs(h).length, 1);
  assert.equal(sessionsCreated(h), 1);
  assert.deepEqual(h.posts, []);
});

for (const [label, settings, idle, edit] of [
  ['reviews are off', { ...REVIEWS, reviews: false }, true, () => {}],
  ['reviews were never set', SETTINGS, true, () => {}],
  ['the PR is ready for review', REVIEWS, true, (pr) => { pr.draft = false; }],
  ['verifier is pending', REVIEWS, true, (pr) => { pr.run = { status: 'in_progress', conclusion: null }; }],
  ['verifier is red', REVIEWS, true, (pr) => { pr.run = { status: 'completed', conclusion: 'failure' }; }],
  ['verifier has not run', REVIEWS, true, (pr) => { pr.run = undefined; }],
  ['the head already has a review status', REVIEWS, true, (pr) => { pr.statuses.push('review'); }],
  ['an agent is working in the worktree', REVIEWS, false, () => {}],
] as [string, PoolSettings, boolean, (pr: ReturnType<typeof readyPr>) => void][]) {
  test(`no review is queued while ${label}, and the PR stays watched`, async () => {
    const h = await openedJob(settings);
    edit(h.pr);
    assert.equal((await h.watched(idle)).body.opened, true);
    assert.equal((await h.watched(idle, 31 * 60_000)).body.opened, true);
    assert.deepEqual(reviewJobs(h), []);
    assert.equal(sessionsCreated(h), 0);
  });
}

test('a new head commit gets its own review once its verifier passes and the worktree is idle', async () => {
  const h = await openedJob();
  await h.watched();
  const job = await (await h.runner('POST', '/jobs/claim?kinds=review')).json() as { claimId: string; sessionId: string };
  await call(h, 'POST', 'launched', job.claimId, LAUNCH, job.sessionId);
  h.pr.sha = 'b'.repeat(40);
  h.pr.run = { status: 'queued', conclusion: null };
  assert.equal((await h.watched()).body.head.verifier, 'pending');
  h.pr.run = { status: 'completed', conclusion: 'success' };
  await h.watched(false);
  assert.equal(reviewJobs(h).length, 1);
  await h.watched();
  await h.watched();
  assert.deepEqual(reviewJobs(h).map((job) => [job.id, job.state]), [['session-created-1', 'launched'], ['session-created-2', 'queued']]);
});

for (const [label, close] of [
  ['merges', { merged: true, state: 'closed' }], ['closes', { merged: false, state: 'closed' }],
] as const) {
  test(`the watch goes on until the PR ${label}, and ends then`, async () => {
    const h = await openedJob();
    const listed = async () => await (await h.runner('GET', '/jobs/watching')).json() as Record<string, unknown>[];
    h.pr.draft = false;
    // Past the 30 days history is kept.
    for (let day = 0; day < 40; day++) assert.equal((await h.watched(true, 86_400_000)).body.opened, true);
    assert.deepEqual((await listed()).map((job) => [job.sessionId, job.opened]), [['session-1', true]]);
    Object.assign(h.pr, close, { draft: true });
    assert.deepEqual((await h.watched()).body, { sessionStatus: 'complete', pullRequests: [] });
    assert.deepEqual(reviewJobs(h), []);
    assert.deepEqual(await listed(), []);
  });
}

test('GitHub is read at most every two minutes per opened PR, and every answer carries the last head read', async () => {
  const h = await openedJob();
  await h.watched(false);
  assert.equal(h.reads.length, 3);
  assert.equal((await h.watched(false, 45_000)).body.head.sha, h.pr.sha);
  assert.equal(h.reads.length, 3);
  await h.watched(false);
  assert.equal(h.reads.length, 6);
});

test('a PR GitHub fails to show stays watched and queues nothing', async () => {
  const h = await openedJob();
  h.linear.github = () => new Response(null, { status: 403 });
  assert.deepEqual((await h.watched()).body, { sessionStatus: 'complete', pullRequests: [PR], opened: true });
  assert.deepEqual(reviewJobs(h), []);
  assert.deepEqual(h.posts, []);
});

test('a token that can read the PR but not its checks queues no review and still sees the PR close', async () => {
  const h = await openedJob();
  const { github } = h.linear;
  h.linear.github = (url) => url.includes('/pulls/') ? github(url) : new Response(null, { status: 403 });
  assert.equal((await h.watched()).body.head, undefined);
  assert.deepEqual(reviewJobs(h), []);
  h.pr.state = 'closed';
  assert.equal((await h.watched()).body.opened, undefined);
});

test('a delegation after the PR opened ends its watch, and a review waiting on its session is dropped', async () => {
  const h = await openedJob();
  h.linear.failNext = 1;
  await h.watched();
  await h.send(h.createdPayload('session-2'));
  h.clock.now += 60_000;
  await h.flush();
  assert.deepEqual(reviewJobs(h), []);
  const { status, body } = await h.watched();
  assert.deepEqual([status, body], [409, { error: 'not-claimed' }]);
});

test("a review's session that Linear announces before the create returns is adopted as the one review", async () => {
  const h = await openedJob();
  h.clock.now += 2 * 60_000;
  await h.runner('GET', `/jobs/session-1/watch?claimId=${h.claimId}&idle=true`);
  const { waiting, release } = h.linear.hold();
  const delivering = h.flush();
  await waiting;
  await h.send(ownCreated(h, 'session-created-1'));
  release();
  await delivering;
  assert.deepEqual(reviewJobs(h).map((job) => job.id), ['session-created-1']);
  assert.deepEqual(h.rows().jobs.map((job) => job.id), ['session-1', 'session-created-1']);
});

/** A review claimed by the launch's machine; `task()` reads its task. */
async function claimedReview() {
  const h = await openedJob();
  await h.watched();
  assert.equal((await h.runner('POST', '/jobs/claim?kinds=delegation,closeout,refinement')).status, 204);
  assert.equal((await h.runner('POST', '/jobs/claim?kinds=review', OTHER_BEARER)).status, 204);
  const { sessionId, claimId } = await (await h.runner('POST', '/jobs/claim?kinds=review')).json() as Record<string, string>;
  const task = async () => {
    const { kind, launch, skip } = await (await call(h, 'GET', 'task', claimId, undefined, sessionId)).json() as Record<string, unknown>;
    return { kind, launch, skip };
  };
  return { ...h, task, review: { sessionId: sessionId!, claimId: claimId! } };
}

test("only the launch's machine gets the review, with the launch's repo and branch", async () => {
  const h = await claimedReview();
  assert.deepEqual(await h.task(), { kind: 'review', launch: LAUNCH, skip: undefined });
});

for (const [label, skip, edit] of [
  ['was marked ready', 'not-draft', (h) => { h.pr.draft = false; }],
  ['merged', 'not-draft', (h) => { h.pr.merged = true; h.pr.state = 'closed'; }],
  ["is no longer the launch's", 'unverified', (h) => { h.pr.branch = 'other-branch'; }],
  ["can't be read", 'unreadable', (h) => { h.linear.github = () => new Response(null, { status: 404 }); }],
  ['belongs to a canceled issue', 'canceled', (h) => { h.linear.world.issues['issue-1']!.stateId = 'state-canceled'; }],
] as [string, string, (h: Awaited<ReturnType<typeof openedJob>>) => void][]) {
  test(`a review whose PR ${label} while it waited skips as ${skip}`, async () => {
    const h = await claimedReview();
    edit(h);
    assert.deepEqual(await h.task(), { kind: 'review', launch: LAUNCH, skip });
  });
}

test("a review's outcome changes no issue fields, and a merge still closes out its launch", async () => {
  for (const outcome of ['launched', 'failed']) {
    const h = await claimedReview();
    const before = structuredClone(h.linear.world.issues['issue-1']!);
    assert.equal((await call(h, 'POST', outcome, h.review.claimId, outcome === 'launched' ? LAUNCH : undefined, h.review.sessionId)).status, 204);
    await h.flush();
    assert.deepEqual(h.linear.world.issues['issue-1'], before);
    await h.deliver(mergedPayload());
    assert.equal(closeouts(h).length, 1);
  }
});

test('a review nobody claims waits while reviews are off, is not queue depth, and is dropped after 30 days', async () => {
  const h = await openedJob();
  await h.watched();
  await h.inbox().saveSettings({ ...REVIEWS, reviews: false });
  assert.equal((await h.runner('POST', '/jobs/claim?kinds=review')).status, 204);
  assert.equal((await h.inbox().pool([])).queueDepth, 0);
  h.clock.now += 31 * 86_400_000;
  await h.claimed();
  await h.flush();
  assert.deepEqual(reviewJobs(h), []);
  assert.deepEqual(sent(h.posts), [['session-created-1', 'response', 'No machine picked up this review within 30 days, so it was dropped.']]);
});

test('only idle drafts with an actionable Autopilot failure get one pinned fix per head', async () => {
  const h = await openedJob({ ...REVIEWS, reviews: false });
  const status = h.pr.autopilot = { state: 'failure', description: 'needs fix: verifier' };
  assert.deepEqual((await h.watched()).body.head.autopilot, status);
  await h.inbox().saveSettings({ ...REVIEWS, reviews: false, fixes: true });
  await h.watched(false);
  h.pr.draft = false;
  await h.watched();
  h.pr.draft = true;
  status.state = 'pending';
  await h.watched();
  status.state = 'failure';
  status.description = 'needs fix: review';
  await h.watched();
  assert.equal(sessionsCreated(h), 0);
  for (const reason of ['needs fix: verifier', 'needs fix: review, conflicts with main']) {
    status.description = reason;
    await h.watched();
    h.rebuild();
    await h.watched();
    assert.equal((await h.runner('POST', '/jobs/claim?kinds=fix', OTHER_BEARER)).status, 204);
    const { sessionId, claimId } = await (await h.runner('POST', '/jobs/claim?kinds=fix')).json() as Record<string, string>;
    const task = await (await call(h, 'GET', 'task', claimId, undefined, sessionId)).json() as Record<string, unknown>;
    assert.deepEqual([task.kind, task.launch, task.fixReason], ['fix', LAUNCH, reason]);
    await call(h, 'POST', 'launched', claimId, undefined, sessionId);
    await h.watched();
    h.pr.sha = 'b'.repeat(40);
  }
  assert.equal(sessionsCreated(h), 2);
});

for (const [kind, settings, setupPr] of [
  ['review', REVIEWS, () => {}],
  ['fix', { ...REVIEWS, reviews: false, fixes: true }, (pr: ReturnType<typeof readyPr>) => { pr.autopilot = { state: 'failure', description: 'needs fix: verifier' }; }],
] as const) {
  test(`a ${kind} failed for agent-working can be queued again for the same commit, while another failure or launch cannot`, async () => {
    const h = await openedJob(settings);
    setupPr(h.pr);
    await h.watched();
    const first = await (await h.runner('POST', `/jobs/claim?kinds=${kind}`)).json() as Record<string, string>;
    assert.equal((await call(h, 'POST', 'failed', first.claimId, { reason: 'bogus' }, first.sessionId)).status, 400);
    assert.equal((await call(h, 'POST', 'failed', first.claimId, { reason: 'agent-working' }, first.sessionId)).status, 204);

    // Still busy: nothing queued yet.
    await h.watched(false);
    assert.equal(sessionsCreated(h), 1);

    // Idle again on the same commit: queued a second time.
    await h.watched();
    assert.equal(sessionsCreated(h), 2);
    const second = await (await h.runner('POST', `/jobs/claim?kinds=${kind}`)).json() as Record<string, string>;
    assert.equal((await call(h, 'POST', 'launched', second.claimId, undefined, second.sessionId)).status, 204);
    await h.watched();
    assert.equal(sessionsCreated(h), 2);

    // On a new commit, a plain failure (such as a missing worktree) is not retried.
    h.pr.sha = 'b'.repeat(40);
    await h.watched();
    assert.equal(sessionsCreated(h), 3);
    const third = await (await h.runner('POST', `/jobs/claim?kinds=${kind}`)).json() as Record<string, string>;
    assert.equal((await call(h, 'POST', 'failed', third.claimId, undefined, third.sessionId)).status, 204);
    await h.watched();
    assert.equal(sessionsCreated(h), 3);
  });
}

test('watch reports waiting while a review or fix is blocked by a busy worktree, and stops once queued', async () => {
  const h = await openedJob();
  assert.equal((await h.watched(false)).body.waiting, 'review');
  // Still reported on cached watches inside the two-minute window.
  assert.equal((await h.watched(false, 45_000)).body.waiting, 'review');

  // Once idle, it queues and is no longer waiting, even when the review agent itself makes the worktree busy.
  assert.equal((await h.watched(true)).body.waiting, undefined);
  assert.equal((await h.watched(false, 45_000)).body.waiting, undefined);

  // Refused for agent-working releases the commit, so a busy worktree reports waiting again.
  const job = await (await h.runner('POST', '/jobs/claim?kinds=review')).json() as Record<string, string>;
  assert.equal((await call(h, 'POST', 'failed', job.claimId, { reason: 'agent-working' }, job.sessionId)).status, 204);
  assert.equal((await h.watched(false, 45_000)).body.waiting, 'review');

  // With reviews off, nothing is waiting.
  await h.inbox().saveSettings({ ...REVIEWS, reviews: false });
  assert.equal((await h.watched(false, 45_000)).body.waiting, undefined);
});

for (const mode of ['deliver', 'adopt'] as const) {
  test(`a pending v9 review outbox row recovers its review key on ${mode}`, async () => {
    const h = await openedJob(REVIEWS);
    const sha = h.pr.sha;
    h.sql.exec('INSERT INTO reviews (head, issue_id, at) VALUES (?, ?, ?)', sha, 'issue-1', h.clock.now);
    const legacyBody = JSON.stringify({ launch: 'session-1', issue: 'issue-1', machine: 'example-machine', pr: PR });
    h.sql.exec('INSERT INTO outbox (session_id, type, body, created_at, next_at, queued) VALUES (?, ?, ?, ?, ?, 0)',
      `review:${sha}`, 'review', legacyBody, h.clock.now, h.clock.now);
    if (mode === 'deliver') await h.flush();
    else await h.deliver(ownCreated(h, 'session-adopted-1'));

    const claim = await (await h.runner('POST', '/jobs/claim?kinds=review')).json() as Record<string, string>;
    const task = await (await call(h, 'GET', 'task', claim.claimId, undefined, claim.sessionId)).json() as Record<string, unknown>;
    assert.equal(task.retryable, true);

    // Move PR head before failing to prove finish releases the queued SHA, not the current PR head.
    h.pr.sha = 'b'.repeat(40);
    assert.equal((await call(h, 'POST', 'failed', claim.claimId, { reason: 'agent-working' }, claim.sessionId)).status, 204);
    assert.deepEqual(h.sql.exec('SELECT head FROM reviews WHERE issue_id = ?', 'issue-1').toArray(), []);

    h.pr.sha = sha;
    await h.watched();
    assert.equal(reviewJobs(h).length, 2);
  });
}

test('a legacy v9 review job with null review_key omits retryable and does not guess from the current PR head', async () => {
  const h = await openedJob(REVIEWS);
  await h.watched();
  h.sql.exec("UPDATE jobs SET review_key = NULL WHERE kind = 'review'");
  const claim = await (await h.runner('POST', '/jobs/claim?kinds=review')).json() as Record<string, string>;
  const task = await (await call(h, 'GET', 'task', claim.claimId, undefined, claim.sessionId)).json() as Record<string, unknown>;
  assert.equal(task.retryable, undefined);

  assert.equal((await call(h, 'POST', 'failed', claim.claimId, { reason: 'agent-working' }, claim.sessionId)).status, 204);
  assert.deepEqual(h.sql.exec('SELECT head FROM reviews WHERE issue_id = ?', 'issue-1').toArray().map((r) => r.head), [h.pr.sha]);
  await h.watched();
  assert.equal(sessionsCreated(h), 1);
});

test('a late distinct creatorless session after a busy refusal does not supersede the watched launch', async () => {
  const h = await openedJob(REVIEWS);
  await h.watched();
  const first = await (await h.runner('POST', '/jobs/claim?kinds=review')).json() as Record<string, string>;
  assert.equal((await call(h, 'POST', 'failed', first.claimId, { reason: 'agent-working' }, first.sessionId)).status, 204);
  assert.deepEqual(h.sql.exec('SELECT head FROM reviews WHERE issue_id = ?', 'issue-1').toArray(), []);

  // Session A from an earlier retried create arrives late after B failed busy and deleted the reviews row.
  await h.deliver(ownCreated(h, 'session-delayed-a'));
  assert.deepEqual(h.sql.exec("SELECT id FROM jobs WHERE kind = 'delegation'").toArray().map((r) => r.id), ['session-1']);
  assert.deepEqual(h.sql.exec('SELECT session_id FROM superseded').toArray(), []);

  // Once idle, the retry review still queues normally.
  await h.watched();
  assert.equal(sessionsCreated(h), 2);
});
