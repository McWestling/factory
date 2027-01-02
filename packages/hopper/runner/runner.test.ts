import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AppAuth } from '../cloud-inbox/auth.ts';
import { JobQueue } from '../cloud-inbox/queue.ts';
import { handleRunner } from '../cloud-inbox/routes.ts';
import { acknowledgeDrain, checkWatches, execFileWith, finishedWorktrees, removeFinishedWorktrees, readWatches, startStatusHeartbeat, handleJob, launchArgs, loadConfig, logStart, NOT_ALLOWED, poll, resumeWatches, serveReports, watchJobs, type Deps, type RunnerConfig } from './runner.ts';
import { CONTRACT_VERSION, JOB_KINDS, type Task } from '../contract.ts';
import type { PoolSettings } from '../settings.ts';

const example = new URL('../config.example.json', import.meta.url);
const config: RunnerConfig = {
  inboxUrl: 'https://inbox.example/hopper',
  bearerSecret: 'bearer-example',
  machine: 'Example Mac',
};
/** The pool settings Cloud Inbox hands out with each claim. */
const pool: PoolSettings = {
  allowedCreatorIds: ['user-allowed'],
  models: {
    'Claude Opus 5.5': { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    'GPT-6 Luna': { agent: 'codex', model: 'gpt-6-luna' },
  },
  levels: { light: ['GPT-6 Luna', 'Claude Opus 5.5'], standard: ['Claude Opus 5.5', 'GPT-6 Luna'], deep: ['Claude Opus 5.5', 'GPT-6 Luna'] },
  skill: 'do-implement',
  refineRepo: 'owner/repo',
};
/** `pool` with automated review on, by a model no level uses. */
const reviewPool: PoolSettings = { ...pool, models: { ...pool.models, 'GPT-6 Astra': { agent: 'codex', model: 'gpt-6-astra' } },
  reviews: true, reviewer: 'GPT-6 Astra' };
const description = (model = 'Claude Opus 5.5', repo = 'owner/repo') =>
  `[repo=${repo}] [level=standard] [model=${model}]`;
const goodTask: Task = {
  delegated: true,
  creatorId: 'user-allowed',
  identifier: 'ABC-123',
  description: description(),
  branchName: 'someone/abc-123-do-the-thing',
  statusType: 'unstarted',
  labels: [],
};
const ok = JSON.stringify({ ok: true, result: {} });
const registeredRepo = { id: 'repo-1', kind: 'git', path: '/repos/repo', gitRemoteIdentity: { canonicalKey: 'github.com/owner/repo' } };
const repoList = (repos: unknown[] = [registeredRepo]) => JSON.stringify({ ok: true, result: { repos } });
const orcaError = (code: string) => Object.assign(new Error('exit 1'), { stdout: JSON.stringify({ ok: false, error: { code } }) });

const PR7 = 'https://github.com/owner/repo/pull/7';

/**
 * The real queue and Runner API, with Linear and GitHub faked from `task`, holding session-1 on
 * issue-1: a delegation, or a closeout or review of an earlier launch when `task.kind` says so. Linear answers
 * every read with one issue and session; `status` is what a watch reads. `settings` are the saved pool settings.
 * `onLink` runs as Linear adds a PR link, to change `status` mid-request.
 */
async function realInbox(task: Partial<Task> | null, settings: PoolSettings | null = pool) {
  const db = new DatabaseSync(':memory:');
  const clock = { now: 1_800_000_000_000 };
  const issueEdits: Record<string, unknown>[] = [];
  const thoughts: string[] = [];
  const responses: string[] = [];
  const links: string[] = [];
  const hooks: { onLink?: () => void; unreadable?: boolean } = { unreadable: task?.kind === 'closeout' && task.skip === 'unreadable' };
  let created = 0;
  const status = { sessionStatus: 'active', issueState: task?.skip === 'canceled' ? 'canceled' : task?.statusType,
    pullRequests: [] as string[], head: goodTask.branchName };
  /** The launch's PR on GitHub: an open draft, green and not yet reviewed. */
  const pr = { state: 'open', draft: true, sha: 'a'.repeat(40), conclusion: 'success', fixReason: task?.fixReason, statuses: [] as string[] };
  const linear: typeof fetch = async (input, init) => {
    if (String(input).startsWith('https://api.github.com/')) {
      // As in Workers, whose fetch throws on `redirect: 'error'`.
      if (init?.redirect === 'error') throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      if (hooks.unreadable) return new Response(null, { status: 401 });
      if (String(input).includes('/actions/')) return Response.json({ workflow_runs: [{ status: 'completed', conclusion: pr.conclusion }] });
      if (String(input).includes('/status?')) return Response.json({ statuses: pr.fixReason ? [{ context: 'autopilot', state: 'failure', description: pr.fixReason }] : pr.statuses.map((context) => ({ context })) });
      return Response.json({ merged: task?.kind === 'closeout' && task.skip !== 'unverified', state: pr.state, draft: pr.draft,
        base: { repo: { full_name: 'owner/repo' } }, head: { ref: status.head, sha: pr.sha, repo: { full_name: 'owner/repo' } } });
    }
    const { query, variables } = JSON.parse(String(init?.body));
    if (query.includes('agentActivityCreate')) {
      if (variables.input.content.type === 'thought') thoughts.push(variables.input.content.body);
      if (variables.input.content.type === 'response') {
        responses.push(variables.input.content.body);
        status.sessionStatus = 'complete';
      }
      return Response.json({ data: { agentActivityCreate: { success: true } } });
    }
    if (query.includes('agentSessionUpdate')) {
      links.push(variables.url);
      hooks.onLink?.();
      return Response.json({ data: { agentSessionUpdate: { success: true } } });
    }
    if (query.includes('issueUpdate')) {
      issueEdits.push(variables.input);
      return Response.json({ data: { issueUpdate: { success: true } } });
    }
    if (query.includes('agentSessionCreateOnIssue')) {
      const id = task?.kind ? (created++ ? `session-${created}` : 'session-1') : `follow-up-${++created}`;
      return Response.json({ data: { agentSessionCreateOnIssue: { success: true, agentSession: { id } } } });
    }
    if (!task) return Response.json({ data: { issue: null, agentSession: null } });
    return Response.json({ data: {
      issue: {
        identifier: task.identifier, title: task.title, description: task.description, branchName: task.branchName,
        project: task.projectDescription === undefined ? null : { description: task.projectDescription },
        state: { type: status.issueState }, delegate: { id: task.delegated ? 'app-user' : 'someone-else' },
        team: { id: 'team-1', states: { nodes: [] } },
        labels: { nodes: (task.labels ?? []).map((name) => ({ id: `label-${name}`, name })) },
        attachments: { nodes: status.pullRequests.map((url) => ({ url })) },
      },
      agentSession: { creator: { id: task.creatorId }, status: status.sessionStatus },
      issueLabels: { nodes: [] },
    } });
  };
  const auth = { installation: async () => ({ appUserId: 'app-user', appName: 'Example' }), getAccessToken: async () => 'token' };
  const queue = new JobQueue({ exec: (query, ...bindings) => {
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows };
  } }, auth as unknown as AppAuth, () => {}, linear, () => clock.now);
  if (settings) await queue.saveSettings(settings);
  const inboxConfig = { orgId: 'org', adminSecret: 'admin',
    app: { clientId: 'client', clientSecret: 'secret', webhookSecret: 'webhook' },
    machines: { 'example-machine': config.bearerSecret, 'other-machine': 'bearer-other' } };
  const ops: string[] = [];
  let loseLaunched = 0;
  let loseThought = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    url.pathname = url.pathname.replace('/hopper', '');
    ops.push(url.pathname.split('/').pop()!);
    if (url.pathname.endsWith('/updates') && loseThought-- > 0) throw new TypeError('fetch failed');
    // Lost before it reaches Cloud Inbox.
    if (url.pathname.endsWith('/launched') && loseLaunched-- > 0) throw new TypeError('fetch failed');
    return handleRunner(new Request(url, init), inboxConfig, queue);
  };
  const state = () => db.prepare('SELECT state FROM jobs').all().map((row) => row.state);
  /** Delegates issue-`n` in a new session-`n`. */
  const delegate = (n: number) => queue.webhook({ action: 'created', appUserId: 'app-user', sessionId: `session-${n}`,
    issueId: `issue-${n}`, stop: false });
  if (task?.kind === 'closeout') {
    await queue.webhook({ action: 'created', appUserId: 'app-user', sessionId: 'launch-1', issueId: 'issue-1', stop: false });
    const launch = await queue.claim('example-machine', {}, ['delegation']);
    assert.ok(launch && launch !== 'no-settings');
    const evidence = { repo: 'owner/repo', branch: goodTask.branchName };
    await queue.finish('example-machine', launch.sessionId, launch.claimId, 'launched', evidence);
    await queue.update('example-machine', launch.sessionId, launch.claimId, 'response', 'Done.');
    await queue.webhook({ action: 'merged', issueId: 'issue-1', url: PR7, ...evidence });
    await queue.deliver();
    status.sessionStatus = 'active';
    status.pullRequests = [PR7];
    thoughts.length = 0;
    responses.length = 0;
    issueEdits.length = 0;
  } else if (task?.kind === 'review' || task?.kind === 'fix') {
    await queue.saveSettings({ ...reviewPool, fixes: true });
    await queue.webhook({ action: 'created', appUserId: 'app-user', sessionId: 'launch-1', issueId: 'issue-1', stop: false });
    const launch = await queue.claim('example-machine', {}, ['delegation']);
    assert.ok(launch && launch !== 'no-settings');
    await queue.finish('example-machine', launch.sessionId, launch.claimId, 'launched', { repo: 'owner/repo', branch: goodTask.branchName });
    status.pullRequests = [PR7];
    await queue.linkPullRequest('example-machine', launch.sessionId, launch.claimId);
    await queue.deliver();
    await queue.watch('example-machine', launch.sessionId, launch.claimId, true);
    await queue.deliver();
    status.sessionStatus = 'active';
    thoughts.length = 0;
    responses.length = 0;
    issueEdits.length = 0;
    if (task.skip === 'canceled') status.issueState = 'canceled';
    if (task.skip === 'new-head') pr.sha = 'b'.repeat(40);
    if (task.skip === 'not-draft') pr.draft = false;
    if (task.skip === 'unreadable') hooks.unreadable = true;
    if (task.skip === 'unverified') status.head = 'someone/else';
  } else await delegate(1);
  return { db, queue, clock, pr, status, issueEdits, thoughts, responses, links, hooks, ops, fetch, state, delegate,
    prs: (urls: string[]) => { status.pullRequests = urls; }, lose: (n: number) => { loseLaunched = n; },
    loseThought: () => { loseThought = 1; } };
}
type Inbox = Awaited<ReturnType<typeof realInbox>>;

/**
 * The Runner's deps on the real Cloud Inbox of `realInbox`, or on `shared` for a restarted Runner,
 * and a fake Orca, recording every call.
 */
async function fakes(task: Partial<Task> | null = goodTask, orca: (string | Error)[] = [ok, ok], shared?: Inbox) {
  const inbox = shared ?? await realInbox(task);
  const requests: string[] = [];
  const updates: [string, string][] = [];
  /** Every claim's kinds and the status snapshot it carried. */
  const claims: { kinds: string | null; snapshot: { paused: boolean; current: { identifier: string } | null; recent: { outcome: string }[] } }[] = [];
  const argv: string[][] = [];
  const stateDir = mkdtempSync(join(tmpdir(), 'runner-watch-'));
  const deps: Deps = {
    async fetch(input, init) {
      const url = new URL(String(input));
      const path = url.pathname.replace('/hopper', '');
      requests.push(`${init?.method} ${path}`);
      if (path === '/jobs/claim') claims.push({ kinds: url.searchParams.get('kinds'), snapshot: JSON.parse(String(init?.body)) });
      if (path.endsWith('/updates')) {
        const { type, body } = JSON.parse(String(init?.body));
        updates.push([type, body]);
      }
      return inbox.fetch(input, init);
    },
    async exec(file, args) {
      assert.equal(file, 'orca');
      // No usage reading unless a test gives one: the picker then goes by preference order. Kept out of `argv`.
      if (args[0] === 'account') return { stdout: ok };
      argv.push(args);
      if (args[0] === 'repo' && args[1] === 'list') return { stdout: repoList() };
      if (args[0] === 'repo' && args[1] === 'show') return { stdout: repoInfo };
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listed([]) };
      const next = orca.shift() ?? ok;
      if (next instanceof Error) throw next;
      return { stdout: next };
    },
    log() {},
    launches: join(mkdtempSync(join(tmpdir(), 'runner-state-')), 'launches.json'),
    watches: join(stateDir, 'watching.json'),
    status: join(stateDir, 'status.json'),
    paused: join(stateDir, 'paused'),
  };
  /** Claims the next job as this Runner, with the saved pool settings, for a test that hands it to handleJob. */
  const claim = async () => {
    const claimed = await inbox.queue.claim('example-machine', {}, JOB_KINDS);
    assert.ok(claimed && claimed !== 'no-settings');
    return { ...claimed, settings: (await inbox.queue.settings())! };
  };
  return { deps, requests, updates, claims, argv, inbox, claim };
}

/** Forces a task Cloud Inbox never sends, read through the recording fetch like any other. */
function forceTask(f: Awaited<ReturnType<typeof fakes>>, task: unknown) {
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/task')
    ? Response.json(task) : fetch(input, init);
}

test('a launched job keeps its claim for completion watching after a restart', async () => {
  const f = await fakes();
  const claim = await f.claim();
  await handleJob(config, f.deps, claim);
  const saved = JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'];
  assert.equal(saved.claimId, claim.claimId);
  assert.equal(saved.issueId, claim.issueId);
  assert.equal(saved.ready, true);
  assert.deepEqual(saved.launch, { repo: 'owner/repo', branch: goodTask.branchName });
});

const suffixed = `${goodTask.branchName}-2`;
/** Orca's create reply when the asked branch was taken, as on a relaunch: the worktree is on a suffixed one. */
const createdOn = (branch: string) => JSON.stringify({ ok: true, result: { worktree: { path: '/worktrees/abc-123-2', branch } } });

test('a launch Orca put on a suffixed branch records and reports that branch, not the one asked for', async () => {
  const f = await fakes(goodTask, [ok, createdOn(`refs/heads/${suffixed}`)]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  const launch = { repo: 'owner/repo', branch: suffixed };
  assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].launch, launch);
  assert.deepEqual((await f.inbox.queue.watching('example-machine'))[0]!.launch, launch);
  assert.deepEqual(f.updates, [['thought', `🛠️ Started Claude Opus 5.5 in Orca on \`${suffixed}\`. Pinned.`]]);
});

for (const branch of ['refs/heads/bad..name', 'refs/tags/v1', suffixed, 7]) {
  test(`a create reply whose branch isn't a plain local branch (${branch}) keeps the one asked for`, async () => {
    const f = await fakes(goodTask, [ok, createdOn(branch as string)]);
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
    assert.equal(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].launch.branch, goodTask.branchName);
  });
}

async function watching() {
  const f = await fakes();
  await handleJob(config, f.deps, await f.claim());
  f.requests.length = 0;
  f.updates.length = 0;
  f.inbox.status.issueState = 'started';
  return { ...f, status: f.inbox.status };
}

/** A watched launch whose PR is linked, with its agent's state, kept past the final response. */
async function opened(settings = pool) {
  const f = await watching();
  await f.inbox.queue.saveSettings(settings);
  f.status.pullRequests = [PR7];
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  f.requests.length = 0;
  const agents = { state: 'done' };
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  const clock = agentsAre(f, () => [{ state: agents.state }]);
  /** One watch pass, far enough after the last that Cloud Inbox reads GitHub again. */
  const pass = async () => { f.inbox.clock.now += 30 * MINUTE; await watchJobs(config, f.deps); await f.inbox.queue.deliver(); };
  return { ...f, agents, clock, logs, pass };
}

test('a launch stays watched after its PR opens, with no more replies, until GitHub says the PR is closed', async () => {
  const f = await opened();
  f.clock.now += 48 * 60 * MINUTE;
  for (const issueState of ['started', 'completed', 'canceled']) {
    f.status.issueState = issueState;
    await f.pass();
    assert.ok(readWatches(f.deps)['session-1']);
  }
  f.inbox.pr.state = 'closed';
  await f.pass();
  assert.deepEqual(readWatches(f.deps), {});
  assert.deepEqual(f.inbox.responses, [`Opened ${PR7}.`]);
});

test('a Runner that lost its watches picks an opened PR back up from Cloud Inbox', async () => {
  const f = await opened();
  writeFileSync(f.deps.watches, '{}');
  await resumeWatches(config, f.deps);
  assert.equal(readWatches(f.deps)['session-1']?.opened, true);
  await f.pass();
  assert.ok(readWatches(f.deps)['session-1']);
});

test('the menu bar lists only launches still waiting for a PR', async () => {
  const f = await watching();
  await watchJobs(config, f.deps);
  const waiting = () => JSON.parse(readFileSync(f.deps.status, 'utf8')).watching.length;
  assert.equal(waiting(), 1);
  f.status.pullRequests = [PR7];
  await watchJobs(config, f.deps);
  assert.ok(readWatches(f.deps)['session-1']);
  assert.equal(waiting(), 0);
});

test('a review Job waits until the Runner sees no agent working in the launch\'s worktree', async () => {
  const f = await opened(reviewPool);
  f.agents.state = 'working';
  await f.pass();
  assert.deepEqual(f.inbox.state(), ['launched']);
  f.agents.state = 'done';
  await f.pass();
  await f.pass();
  assert.deepEqual(f.inbox.state(), ['launched', 'queued']);
});

test('a worktree Orca can\'t show counts as busy, so no review Job is queued', async () => {
  const f = await opened(reviewPool);
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => {
    if (args[1] === 'ps') throw new Error('exit 1');
    return exec(file, args, timeout);
  };
  await f.pass();
  assert.deepEqual(f.inbox.state(), ['launched']);
});

test('an opened PR is logged only when its head commit\'s state changes', async () => {
  const f = await opened();
  const states = () => f.logs.filter((fields) => fields.outcome === 'pr-open').map(({ draft, verifier, reviewed }) => [draft, verifier, reviewed]);
  await f.pass();
  await f.pass();
  assert.deepEqual(states(), [['yes', 'success', 'no']]);
  f.inbox.pr.statuses = ['review'];
  await f.pass();
  assert.deepEqual(states(), [['yes', 'success', 'no'], ['yes', 'success', 'yes']]);
  f.inbox.pr.fixReason = 'needs fix: verifier';
  await f.pass();
  assert.equal(f.logs.filter((fields) => fields.outcome === 'pr-open').at(-1)?.autopilot, 'failure');
});

test('an older Cloud Inbox that calls the session complete ends the watch as before', async () => {
  const f = await opened();
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/watch')
    ? Response.json({ sessionStatus: 'complete', pullRequests: [PR7] }) : fetch(input, init);
  await f.pass();
  assert.deepEqual(readWatches(f.deps), {});
});

test('a PR is linked before the final response, and a restart does not repeat it', async () => {
  const f = await watching();
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  const restarted = { ...f.deps };
  await watchJobs(config, restarted);
  await watchJobs(config, { ...restarted });
  assert.deepEqual(f.requests, ['GET /jobs/session-1/watch', 'POST /jobs/session-1/pull-request', 'GET /jobs/session-1/watch']);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, ['Opened https://github.com/owner/repo/pull/7.']);
});

test('the no-PR timeout starts at launch and replies once at 24 hours', async () => {
  const f = await watching();
  const at = JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].at;
  f.deps.now = () => at + 24 * 60 * 60_000 - 1;
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, []);
  f.deps.now = () => at + 24 * 60 * 60_000;
  await watchJobs(config, f.deps);
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, [['response', 'No PR after 24 h; check the Orca worktree.']]);
});

for (const sessionStatus of ['complete', 'error', 'stopped']) {
  test(`a ${sessionStatus} session is dropped without linking or replying`, async () => {
    const f = await watching();
    f.status.sessionStatus = sessionStatus;
    f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
    await watchJobs(config, f.deps);
    assert.deepEqual(f.requests, ['GET /jobs/session-1/watch']);
    assert.deepEqual(f.updates, []);
    assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8')), {});
  });
}

test('a session ending while its PR is linked gets no final response', async () => {
  const f = await watching();
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  f.inbox.hooks.onLink = () => { f.status.sessionStatus = 'complete'; };
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, []);
  assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8')), {});
});

test('a failed link is retried after restart before posting a final response', async () => {
  const f = await watching();
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => String(input).includes('/pull-request')
    ? new Response(null, { status: 502 }) : fetch(input, init);
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, []);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
  await watchJobs(config, { ...f.deps, fetch });
  await f.inbox.queue.deliver();
  assert.equal(f.inbox.responses.length, 1);
});

test('a PR removed between checking and linking keeps the session watched', async () => {
  const f = await watching();
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/pull-request')) f.status.pullRequests = [];
    return fetch(input, init);
  };
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, []);
  assert.ok(logs.some((fields) => fields.outcome === 'pr-unconfirmed'));
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
});

test('a not-claimed watch or pull-request refusal drops the watch without a second watch call', async () => {
  const f = await watching();
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  // Superseding the issue makes Cloud Inbox answer GET /watch with 409 {error: 'not-claimed'}.
  await f.inbox.queue.webhook({ action: 'created', appUserId: 'app-user', sessionId: 'session-2', issueId: 'issue-1', stop: false });
  await watchJobs(config, f.deps);
  assert.deepEqual(f.requests, ['GET /jobs/session-1/watch']);
  assert.deepEqual(logs, [{ event: 'watch', session: 'session-1', outcome: 'watch-conflict' }]);
  assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8')), {});
  // Cloud Inbox answered, so the menu bar doesn't show it as unreachable.
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).inbox.status, 'ok');

  // A claim superseded between watch and pull-request drops the watch directly too.
  const g = await watching();
  const gLogs: Record<string, string | number>[] = [];
  g.deps.log = (fields) => { gLogs.push(fields); };
  g.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  const gFetch = g.inbox.fetch;
  g.inbox.fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/pull-request')) {
      await g.inbox.queue.webhook({ action: 'created', appUserId: 'app-user', sessionId: 'session-2', issueId: 'issue-1', stop: false });
    }
    return gFetch(input, init);
  };
  await watchJobs(config, g.deps);
  assert.deepEqual(g.requests, ['GET /jobs/session-1/watch', 'POST /jobs/session-1/pull-request']);
  assert.deepEqual(gLogs, [{ event: 'watch', session: 'session-1', outcome: 'watch-conflict' }]);
  assert.deepEqual(JSON.parse(readFileSync(g.deps.watches, 'utf8')), {});
});

test('an ended refusal on a watch update drops the watch without a second watch call', async () => {
  const f = await watching();
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  f.status.issueState = 'canceled';
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/updates')) {
      await f.inbox.queue.webhook({ action: 'prompted', appUserId: 'app-user', sessionId: 'session-1', stop: true });
    }
    return fetch(input, init);
  };
  await watchJobs(config, f.deps);
  assert.deepEqual(f.requests, ['GET /jobs/session-1/watch', 'POST /jobs/session-1/updates']);
  assert.deepEqual(logs, [{ event: 'watch', session: 'session-1', outcome: 'watch-conflict' }]);
  assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8')), {});
});

test('a linear refusal keeps the watch for retry', async () => {
  const f = await watching();
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/watch')
    ? Response.json({ error: 'linear' }, { status: 502 }) : fetch(input, init);
  await watchJobs(config, f.deps);
  assert.deepEqual(logs, [{ event: 'watch', session: 'session-1', outcome: 'watch-retry' }]);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
});

for (const [label, body] of [
  ['an unknown refusal name', JSON.stringify({ error: 'something-else' })],
  ['an unreadable 409 body', 'Claim is not current'],
] as const) {
  test(`${label} throws on claim and keeps watches for retry on every watch operation`, async () => {
    // On claim, poll throws and marks the inbox error.
    const claimF = await fakes();
    claimF.deps.fetch = async () => new Response(body, { status: 409, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(() => poll(config, claimF.deps), /cloud-inbox-409/);
    assert.equal(JSON.parse(readFileSync(claimF.deps.status, 'utf8')).lastError.outcome, 'cloud-inbox-409');

    // On watch, pull-request, updates and unready launched, the watch is kept and logged as watch-retry.
    for (const [op, prepare] of [
      ['/watch', () => {}],
      ['/pull-request', (f: Awaited<ReturnType<typeof watching>>) => { f.status.pullRequests = ['https://github.com/owner/repo/pull/7']; }],
      ['/updates', (f: Awaited<ReturnType<typeof watching>>) => { f.status.issueState = 'canceled'; }],
      ['/launched', (f: Awaited<ReturnType<typeof watching>>) => {
        const watches = JSON.parse(readFileSync(f.deps.watches, 'utf8'));
        watches['session-1'].ready = false;
        writeFileSync(f.deps.watches, JSON.stringify(watches));
      }],
    ] as const) {
      const f = await watching();
      prepare(f);
      const logs: Record<string, string | number>[] = [];
      f.deps.log = (fields) => { logs.push(fields); };
      const fetch = f.inbox.fetch;
      f.inbox.fetch = async (input, init) => new URL(String(input)).pathname.endsWith(op)
        ? new Response(body, { status: 409 }) : fetch(input, init);
      await watchJobs(config, f.deps);
      assert.deepEqual(logs, [{ event: 'watch', session: 'session-1', outcome: 'watch-retry' }], `${label} on ${op}`);
      const saved = JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'];
      assert.ok(saved, `${label} on ${op}`);
      if (op === '/launched') {
        assert.equal(saved.ready, false);
        assert.deepEqual(f.requests, ['POST /jobs/session-1/launched']);
      }
    }
  });
}

test('a known refusal name on the wrong route (not-claimed on claim) still throws', async () => {
  const f = await fakes();
  f.deps.fetch = async () => Response.json({ error: 'not-claimed' }, { status: 409 });
  await assert.rejects(() => poll(config, f.deps), /cloud-inbox-409/);
});

test('unknown status and malformed PR URLs never produce a final response', async () => {
  const f = await watching();
  f.status.sessionStatus = 'unexpected';
  await watchJobs(config, f.deps);
  f.status.sessionStatus = 'active';
  // Cloud Inbox drops it, so only a forced watch can send it.
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => new URL(String(input)).pathname.endsWith('/watch')
    ? Response.json({ ...f.status, pullRequests: ['https://github.com.evil.example/owner/repo/pull/7'] }) : fetch(input, init);
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, []);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
});

test('a failed watch-state write keeps the launch reclaimable instead of forgetting it', async () => {
  const f = await fakes();
  mkdirSync(f.deps.watches);
  await handleJob(config, f.deps, await f.claim());
  assert.ok(!f.requests.includes('POST /jobs/session-1/launched'));
  assert.equal(JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'].launched, true);
});

test('a launch runs orca open, then the exact worktree create argv', async () => {
  const f = await fakes();
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.deepEqual(f.argv, [
    ['open', '--json'],
    ['repo', 'list', '--json'],
    ['repo', 'show', '--repo', 'path:/repos/repo', '--json'],
    ['worktree', 'list', '--repo', 'path:/repos/repo', '--limit', '10000', '--json'],
    ['worktree', 'create', '--name', 'abc-123-do-the-thing', '--repo', 'path:/repos/repo',
      '--branch', 'someone/abc-123-do-the-thing', '--agent', 'claude', '--model', 'claude-opus-5-5',
      '--effort', 'high', '--prompt=/do-implement ABC-123\nDelegated run: nobody is watching this session.', '--setup', 'run', '--linear-issue', 'ABC-123', '--json'],
  ]);
});

test('Codex uses a dollar prefix for do-implement', () => {
  const args = launchArgs(pool, '/repos/repo', 'GPT-6 Luna', goodTask);
  assert.ok(args.includes('--prompt=$do-implement ABC-123\nDelegated run: nobody is watching this session.'));
});

test('Luna launches at high effort minimum and preserves higher effort', () => {
  for (const effort of [undefined, 'low', 'medium', 'high', 'xhigh', 'max']) {
    const settings = { ...pool.models['GPT-6 Luna']!, effort };
    const args = launchArgs({ ...pool, models: { ...pool.models, 'GPT-6 Luna': settings } }, '/repos/repo', 'GPT-6 Luna', goodTask);
    assert.equal(args[args.indexOf('--effort') + 1], effort === 'xhigh' || effort === 'max' ? effort : 'high');
  }
});

test('a skill other than do-implement skips setup and Luna still gets high effort', () => {
  const args = launchArgs({ ...pool, skill: 'do-refine' }, '/repos/repo', 'GPT-6 Luna', goodTask);
  assert.deepEqual(args, ['worktree', 'create', '--name', 'abc-123-do-the-thing', '--repo', 'path:/repos/repo',
    '--branch', 'someone/abc-123-do-the-thing', '--agent', 'codex', '--model', 'gpt-6-luna', '--effort', 'high', '--prompt=$do-refine ABC-123\nDelegated run: nobody is watching this session.',
    '--setup', 'skip', '--linear-issue', 'ABC-123', '--json']);
});

test('launchArgs reads the stage for the skill, prompt and setup flag', () => {
  const refine = launchArgs(pool, '/repos/repo', 'GPT-6 Luna', goodTask, 'refine');
  assert.ok(refine.includes(`--prompt=$do-refine ABC-123\n${attended}`));
  assert.equal(refine[refine.indexOf('--setup') + 1], 'skip');
  const implement = launchArgs(pool, '/repos/repo', 'GPT-6 Luna', goodTask, 'implement');
  assert.ok(implement.includes('--prompt=$do-implement ABC-123\nDelegated run: nobody is watching this session.'));
  assert.equal(implement[implement.indexOf('--setup') + 1], 'run');
});

// Cloud Inbox's `launched` write-back makes the field changes (status unless already
// started/completed/canceled, Orca label, assignee); see "launched keeps the status of
// an issue" in cloud-inbox/routes.test.ts. The Runner's requests don't vary with status.
for (const statusType of ['unstarted', 'started', 'completed']) {
  test(`success on a ${statusType} issue posts the started thought, then reports launched, and nothing else`, async () => {
    const f = await fakes({ ...goodTask, statusType });
    await poll(config, f.deps);
    assert.deepEqual(f.requests, [
      'POST /jobs/claim',
      'GET /jobs/session-1/task',
      'POST /jobs/session-1/updates',
      'POST /jobs/session-1/launched',
    ]);
    assert.deepEqual(f.updates, [['thought', '🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']]);
  });
}

const refusals: [string, Partial<Task>, string][] = [
  ['a null creator', { creatorId: null }, NOT_ALLOWED],
  ['a creator not on the allowlist', { creatorId: 'user-other' }, NOT_ALLOWED],
  ['no level tag', { description: '`[repo=owner/repo]`' },
    'Refused `level`: expected a [level=…] tag with light, standard or deep. Fix it and delegate again to retry.'],
  ['a malformed repo tag', { description: description('Claude Opus 5.5', 'not a repo') },
    'Refused `repo`: expected a [repo=owner/name] tag matching ^[\\w.-]+/[\\w.-]+$. Fix it and delegate again to retry.'],
  ['a flag-like branch name', { branchName: '--upload-pack=evil' },
    "The issue's Linear branch name isn't a plain git branch name. Fix it and delegate again to retry."],
  ['a branch segment that starts with a dash', { branchName: 'someone/-x' },
    "The issue's Linear branch name isn't a plain git branch name. Fix it and delegate again to retry."],
  ['an unusual issue id', { identifier: '-x' }, "The issue id isn't a plain Linear id like ABC-123. Fix it and delegate again to retry."],
];
for (const [label, change, message] of refusals) {
  test(`${label} posts one error, reports failed, and never launches`, async () => {
    const f = await fakes({ ...goodTask, ...change });
    assert.notEqual(await handleJob(config, f.deps, await f.claim()), 'launched');
    assert.deepEqual(f.updates, [['error', message]]);
    assert.deepEqual(f.requests.slice(-2), ['POST /jobs/session-1/updates', 'POST /jobs/session-1/failed']);
    assert.deepEqual(f.argv, []);
  });
}

test('an issue no longer delegated is dropped silently', async () => {
  const f = await fakes({ ...goodTask, delegated: false });
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'undelegated');
  assert.deepEqual(f.updates, []);
  assert.deepEqual(f.requests, ['GET /jobs/session-1/task', 'POST /jobs/session-1/failed']);
});

test('Orca still unavailable after one retry gets the Orca-down error', async () => {
  const f = await fakes(goodTask, [ok, orcaError('runtime_unavailable'), orcaError('runtime_unavailable')]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'orca-unavailable');
  assert.equal(f.argv.length, 6);
  assert.deepEqual(f.updates, [['error', "Orca isn't running on Example Mac. Open Orca and delegate again to retry."]]);
  assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
});

test('Orca becoming available on the retry launches', async () => {
  const f = await fakes(goodTask, [orcaError('runtime_unavailable'), orcaError('runtime_unavailable'), ok]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.equal(f.argv.length, 6);
});

const orcaFailures: [string | Error, string][] = [
  [orcaError('repo_not_found'), "Orca doesn't know owner/repo's checkout on Example Mac. Check its registration in Orca. Fix it and delegate again to retry."],
  [Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }), "The Runner can't find the `orca` command on Example Mac. Put Orca's CLI on its PATH. Fix it and delegate again to retry."],
  [orcaError('worktree_conflict'), "Orca couldn't start the agent (`worktree_conflict`). Check Orca on Example Mac. Fix it and delegate again to retry."],
  [JSON.stringify({ ok: false, error: { code: 'Not A Code; rm -rf' } }), "Orca couldn't start the agent (`orca_failed`). Check Orca on Example Mac. Fix it and delegate again to retry."],
];
for (const [failure, message] of orcaFailures) {
  test(`an Orca failure is reported, not retried: ${message.slice(0, 40)}`, async () => {
    const f = await fakes(goodTask, [ok, failure]);
    assert.notEqual(await handleJob(config, f.deps, await f.claim()), 'launched');
    assert.equal(f.argv.length, 5);
    assert.deepEqual(f.updates, [['error', message]]);
    assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
  });
}

test('an unreadable task is refused', async () => {
  const f = await fakes();
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => String(input).includes('/task') ? new Response('', { status: 502 }) : fetch(input, init);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'task-unreadable');
  assert.deepEqual(f.requests.slice(-2), ['POST /jobs/session-1/updates', 'POST /jobs/session-1/failed']);
});

test('a null task is refused as unreadable and never launches', async () => {
  const f = await fakes();
  forceTask(f, null);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'task-unreadable');
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0]![0], 'error');
  assert.deepEqual(f.requests.slice(-2), ['POST /jobs/session-1/updates', 'POST /jobs/session-1/failed']);
  assert.deepEqual(f.argv, []);
});

const refineTask: Partial<Task> = { ...goodTask, description: 'Decide which way to go.', labels: ['Factory', 'wayfinder:grilling'] };
const refinePool: PoolSettings = { ...pool, levels: { ...pool.levels, deep: ['GPT-6 Luna', 'Claude Opus 5.5'] } };
/** A refine job's fakes, with the deep level on Luna in the saved pool settings. */
async function refineFakes(task = refineTask) {
  const f = await fakes(task);
  await f.inbox.queue.saveSettings(refinePool);
  return f;
}
const attended = 'Attended run: a person will join this session in Orca. Ask every question with your question tool (AskUserQuestion) and wait for the answer.';
const refining = '🗺️ Refining in Orca on Example Mac; continue there.';

const created = (path: string) => JSON.stringify({ ok: true, result: { worktree: { path } } });
const renamed = (path: string, name: string) => ['worktree', 'set', '--worktree', `path:${path}`, '--display-name', name, '--json'];

for (const [stage, task, settings, name] of [
  ['an implement', goodTask, pool, '🛠️ abc-123-do-the-thing'],
  ['a refine', refineTask, refinePool, '🗺️ abc-123-do-the-thing'],
] as const) {
  test(`${stage} launch names its new workspace with the stage emoji, keeping --name plain`, async () => {
    const f = await fakes(task, [ok, created('/worktrees/abc-123')]);
    assert.equal(await handleJob(config, f.deps, { ...await f.claim(), settings }), 'launched');
    const create = f.argv.find((args) => args[1] === 'create')!;
    assert.equal(create[create.indexOf('--name') + 1], 'abc-123-do-the-thing');
    assert.deepEqual(f.argv.at(-1), renamed('/worktrees/abc-123', name));
  });
}

test('a failed rename is logged but leaves the outcome, lastError and messages alone', async () => {
  const outcomes: unknown[] = [];
  const f = await fakes(goodTask, [ok, created('/worktrees/abc-123'), orcaError('worktree_not_found')]);
  f.deps.log = (fields) => outcomes.push(fields.outcome);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.deepEqual(f.argv.filter((args) => args[1] === 'set').length, 1);
  assert.ok(outcomes.includes('rename-failed'));
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);
  assert.deepEqual(f.updates, [['thought', '🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']]);
});

test('a rename gets a short timeout, so a hung Orca holds the job for 30 seconds at most', async () => {
  const f = await fakes(goodTask, [ok, created('/worktrees/abc-123')]);
  const timeouts: number[] = [];
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => { if (args[1] === 'set') timeouts.push(timeout); return exec(file, args, timeout); };
  await handleJob(config, f.deps, await f.claim());
  assert.deepEqual(timeouts, [30_000]);
});

test('a create reply without the worktree renames it by the launch\'s worktree id instead', async () => {
  const reply = JSON.stringify({ ok: true, result: { lineage: null, launch: { worktreeId: 'repo-1::/worktrees/abc-123' } } });
  const f = await fakes(goodTask, [ok, reply]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.deepEqual(f.argv.at(-1), ['worktree', 'set', '--worktree', 'id:repo-1::/worktrees/abc-123',
    '--display-name', '🛠️ abc-123-do-the-thing', '--json']);
});

test('a create reply naming no worktree runs no rename and logs it as failed', async () => {
  const outcomes: unknown[] = [];
  const f = await fakes(goodTask, [ok, ok]);
  f.deps.log = (fields) => outcomes.push(fields.outcome);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.ok(!f.argv.some((args) => args[1] === 'set'));
  assert.ok(outcomes.includes('rename-failed'));
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);
});

test('a wayfinder issue without tags launches do-refine in refineRepo with the deep model, attended, without setup', async () => {
  const f = await refineFakes();
  assert.equal(await handleJob(config, f.deps, { ...await f.claim(), settings: refinePool }), 'launched');
  assert.deepEqual(f.argv.at(-1), ['worktree', 'create', '--name', 'abc-123-do-the-thing', '--repo', 'path:/repos/repo',
    '--branch', 'someone/abc-123-do-the-thing', '--agent', 'codex', '--model', 'gpt-6-luna', '--effort', 'high',
    `--prompt=$do-refine ABC-123\n${attended}`, '--setup', 'skip', '--linear-issue', 'ABC-123', '--json']);
});

test('each recent outcome records its stage, so the menu bar can mark refine, implement and closeout rows', async () => {
  const stageOf = (f: { deps: { status: string } }) => JSON.parse(readFileSync(f.deps.status, 'utf8')).recent.map((entry: { stage?: string }) => entry.stage);
  const refine = await refineFakes();
  await handleJob(config, refine.deps, { ...await refine.claim(), settings: refinePool });
  assert.deepEqual(stageOf(refine), ['refine']);
  const implement = await fakes();
  await handleJob(config, implement.deps, await implement.claim());
  assert.deepEqual(stageOf(implement), ['implement']);
  const closeout = await closeoutFakes();
  await handleJob(config, closeout.deps, await closeout.claim());
  assert.deepEqual(stageOf(closeout), ['closeout']);
  const review = await reviewFakes();
  await handleJob(config, review.deps, await review.claim());
  assert.deepEqual(stageOf(review), ['review']);
});

test('a refine launch still honours a model pin', async () => {
  const f = await fakes({ ...refineTask, description: '[model=Claude Opus 5.5]' });
  await handleJob(config, f.deps, { ...await f.claim(), settings: refinePool });
  const args = f.argv.at(-1)!;
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.ok(args.includes(`--prompt=/do-refine ABC-123\n${attended}`));
});

for (const [label, settings] of [
  ['Refinement off', { refinement: false }],
  ['no refineRepo', { refineRepo: undefined }],
] as [string, Partial<PoolSettings>][]) {
  test(`a claimed wayfinder task with ${label} in its claim settings is refused and launches nothing`, async () => {
    const f = await refineFakes();
    assert.equal(await handleJob(config, f.deps, { ...await f.claim(), settings: { ...refinePool, ...settings } }), 'refused-refinement');
    assert.deepEqual(f.updates, [['error', 'Refinement is off in the pool settings; delegate again to retry.']]);
    assert.deepEqual(f.requests.slice(-2), ['POST /jobs/session-1/updates', 'POST /jobs/session-1/failed']);
    assert.deepEqual(f.argv, []);
  });
}

const fablePool: PoolSettings = { ...refinePool, models: { ...pool.models, 'Claude Fable 5.2': { agent: 'claude', model: 'claude-fable-5-2' } },
  fableCheck: { model: 'Claude Fable 5.2' } };
const usage = (claude: Record<string, unknown> = {}) => JSON.stringify({ ok: true, result: { rateLimits: { claude: {
  session: { usedPercent: 10 }, weekly: { usedPercent: 20 }, fableWeekly: { usedPercent: 89.9 },
  updatedAt: Date.now(), status: 'ok', error: null, ...claude } } } });
/** A refine job with `fableCheck` saved, Orca answering `account list` with `reading`, and every log line kept. */
async function fableFakes(reading: string | Error, task = refineTask, settings: PoolSettings = fablePool) {
  const f = await fakes(task);
  await f.inbox.queue.saveSettings(settings);
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => logs.push(fields);
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => {
    if (args[0] !== 'account') return exec(file, args, timeout);
    f.argv.push(args);
    if (reading instanceof Error) throw reading;
    return { stdout: reading };
  };
  const run = async () => handleJob(config, f.deps, { ...await f.claim(), settings });
  const model = () => { const args = f.argv.at(-1)!; return args[args.indexOf('--model') + 1]; };
  const read = () => f.argv.some((args) => args[0] === 'account');
  const launched = () => logs.find((fields) => fields.outcome === 'launched')!;
  return { ...f, logs, run, model, read, launched };
}

test('without fableCheck, a refine launch picks from levels.deep', async () => {
  const f = await fableFakes(usage(), refineTask, refinePool);
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.equal(f.launched().fableCheck, undefined);
});

test('with fableCheck and every window under 90%, a refine launch uses the Fable model', async () => {
  const f = await fableFakes(usage());
  assert.equal(await f.run(), 'launched');
  assert.deepEqual(f.argv.find((args) => args[0] === 'account'), ['account', 'list', '--json']);
  assert.equal(f.model(), 'claude-fable-5-2');
  assert.equal(f.updates[0]![1], '🗺️ Started Claude Fable 5.2 in Orca on `someone/abc-123-do-the-thing`.');
  assert.equal(f.launched().fableCheck, 'ok');
});

for (const window of ['session', 'weekly', 'fableWeekly']) {
  test(`a refine launch with ${window} at 90% or more falls back to levels.deep and says why`, async () => {
    const f = await fableFakes(usage({ [window]: { usedPercent: window === 'fableWeekly' ? 97 : 90 } }));
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), 'gpt-6-luna');
    const percent = window === 'fableWeekly' ? 97 : 90;
    assert.equal(f.updates[0]![1],
      `🗺️ Started GPT-6 Luna in Orca on \`someone/abc-123-do-the-thing\`. Fable out of usage (${window} ${percent}%). First choice for deep.`);
    assert.equal(f.launched().fableCheck, 'out-of-usage');
    assert.equal(f.launched().fableCheckReason, `${window} ${percent}%`);
  });
}

for (const [label, reading] of [
  ['a failed command', orcaError('runtime_unavailable')],
  ['a status other than ok', usage({ status: 'error' })],
  ['no window', usage({ session: null, weekly: null, fableWeekly: null })],
  ['only non-numeric percents', usage({ session: { usedPercent: '95' }, weekly: { usedPercent: '95' }, fableWeekly: { usedPercent: '95' } })],
  ['an updatedAt over an hour old', usage({ updatedAt: Date.now() - 61 * 60_000 })],
  ['no claude reading', JSON.stringify({ ok: true, result: { rateLimits: {} } })],
  ['output that is not JSON', 'not json'],
] as const) {
  test(`${label} counts as usage left: the refine launch uses the Fable model and says usage was unreadable`, async () => {
    const f = await fableFakes(reading);
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), 'claude-fable-5-2');
    assert.match(f.updates[0]![1], /\. Fable usage unreadable\.$/);
    assert.equal(f.launched().fableCheckReason, 'unreadable');
  });
}

test('a refine launch with a matched model pin uses the pin and reads no usage', async () => {
  const f = await fableFakes(usage({ fableWeekly: { usedPercent: 99 } }), { ...refineTask, description: '[model=GPT-6 Luna]' });
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.equal(f.read(), false);
});

test('without fableCheck.judge, a deep implementation issue picks from levels.deep', async () => {
  const f = await fableFakes(usage(), { ...goodTask, description: '[repo=owner/repo] [level=deep]' });
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
});

const judgePool: PoolSettings = { ...fablePool,
  models: { ...fablePool.models, 'Claude Haiku': { agent: 'claude', model: 'claude-haiku-5-5' } },
  fableCheck: { model: 'Claude Fable 5.2', judge: 'Claude Haiku' } };
const deepTask: Partial<Task> = { ...goodTask, title: 'Rework the queue', description: '[repo=owner/repo] [level=deep]', projectDescription: 'The map.' };
const criteria = (() => { const path = join(mkdtempSync(join(tmpdir(), 'fable-check-')), 'fable-check.md'); writeFileSync(path, 'Criteria.'); return path; })();
/** A deep job with a judge saved: Orca reads `reading` for usage, and the judge answers `answer`, recorded with its input. */
async function judgeFakes(answer: string | Error, { reading = usage(), task = deepTask, settings = judgePool } = {}) {
  const f = await fableFakes(reading, task, settings);
  f.deps.criteria = criteria;
  const judged: { args: string[]; input?: string; cwd?: string; timeout: number }[] = [];
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout, options) => {
    if (file !== 'claude') return exec(file, args, timeout, options);
    judged.push({ args, timeout, ...options });
    if (answer instanceof Error) throw answer;
    return { stdout: answer };
  };
  return { ...f, judged };
}

test('a deep issue the judge says yes to launches the Fable model, with the verdict in the thought and log', async () => {
  const f = await judgeFakes('Yes\nIt leaves the queue design open.\n');
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-fable-5-2');
  assert.deepEqual(f.judged.map(({ args, input, timeout }) => ({ args, input, timeout })), [{
    args: ['-p', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'],
    input: 'Criteria.\n\n# Issue title\n\nRework the queue\n\n# Issue description\n\n[repo=owner/repo] [level=deep]\n\n# Project description\n\nThe map.\n',
    timeout: 60_000,
  }]);
  assert.equal(f.judged[0]!.cwd, tmpdir());
  assert.equal(f.updates[0]![1], '🛠️ Started Claude Fable 5.2 in Orca on `someone/abc-123-do-the-thing`. Fable check: yes — It leaves the queue design open.');
  assert.equal(f.launched().fableCheck, 'yes');
  assert.equal(f.launched().fableCheckReason, 'It leaves the queue design open');
});

test('a deep issue the judge says no to launches levels.deep, with the reason', async () => {
  const f = await judgeFakes('no — a contained change with a clear brief.');
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.equal(f.updates[0]![1], '🛠️ Started GPT-6 Luna in Orca on `someone/abc-123-do-the-thing`. Fable check: no — a contained change with a clear brief. First choice for deep.');
  assert.equal(f.launched().fableCheck, 'no');
  assert.equal(f.launched().fableCheckReason, 'a contained change with a clear brief');
});

test('a task from an older Cloud Inbox, without title or project, still reaches the judge', async () => {
  const f = await judgeFakes('yes\nHard.');
  forceTask(f, { ...goodTask, description: '[repo=owner/repo] [level=deep]' });
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-fable-5-2');
  assert.match(f.judged[0]!.input!, /# Issue title\n\n\n\n# Issue description\n\n\[repo=owner\/repo\] \[level=deep\]\n\n# Project description\n\n\n$/);
});

for (const [label, answer, reason, setup] of [
  ['a timeout', Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), 'timeout', undefined],
  ['a nonzero exit', Object.assign(new Error('exit 1'), { code: 1 }), 'exit', undefined],
  ['a missing claude command', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }), 'exit', undefined],
  ['an answer not starting with yes or no', 'Maybe\nHard to say.', 'unreadable answer', undefined],
  ['an empty answer', '', 'unreadable answer', undefined],
  ['a missing criteria file', 'yes\nHard.', 'no criteria', (f: Deps) => { f.criteria = join(tmpdir(), 'no-such-dir', 'fable-check.md'); }],
] as const) {
  test(`${label} fails the check: the deep issue launches levels.deep and the thought says why`, async () => {
    const f = await judgeFakes(answer);
    setup?.(f.deps);
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), 'gpt-6-luna');
    assert.match(f.updates[0]![1], new RegExp(`\\. Fable check failed \\(${reason}\\)\\. First choice for deep\\.$`));
    assert.equal(f.launched().fableCheck, 'error');
    assert.equal(f.launched().fableCheckReason, reason);
  });
}

test('with Fable out of usage, a deep issue launches levels.deep and the judge never runs', async () => {
  const f = await judgeFakes('yes\nHard.', { reading: usage({ fableWeekly: { usedPercent: 97 } }) });
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.deepEqual(f.judged, []);
  assert.match(f.updates[0]![1], /\. Fable out of usage \(fableWeekly 97%\)\. First choice for deep\.$/);
  assert.equal(f.launched().fableCheck, 'out-of-usage');
});

test('with usage unreadable, the judge still decides and the thought says both', async () => {
  const f = await judgeFakes('yes\nHard.', { reading: 'not json' });
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-fable-5-2');
  assert.match(f.updates[0]![1], /\. Fable usage unreadable\. Fable check: yes — Hard\.$/);
  assert.equal(f.launched().fableCheck, 'yes');
});

for (const [label, task, settings] of [
  ['a deep issue with a matched model pin', { ...deepTask, description: '[repo=owner/repo] [level=deep] [model=GPT-6 Luna]' }, judgePool],
  ['a light issue', { ...deepTask, description: '[repo=owner/repo] [level=light]' }, judgePool],
  ['a standard issue', { ...deepTask, description: '[repo=owner/repo] [level=standard]' }, judgePool],
  ['a refine launch', refineTask, judgePool],
  ['a deep issue without fableCheck.judge', deepTask, fablePool],
] as const) {
  test(`${label} never runs the judge`, async () => {
    const f = await judgeFakes('yes\nHard.', { task, settings });
    assert.equal(await f.run(), 'launched');
    assert.deepEqual(f.judged, []);
  });
}

test('issue text with shell metacharacters reaches the judge unchanged, as input and never as an argument', async () => {
  const hostile = '`touch /tmp/pwned` $(rm -rf ~) ; echo hi | cat && \'"\\ $HOME\n--model evil';
  const f = await judgeFakes('no\nClear.', { task: { ...deepTask, title: hostile, description: `[repo=owner/repo] [level=deep] ${hostile}` } });
  assert.equal(await f.run(), 'launched');
  assert.ok(f.judged[0]!.input!.includes(`# Issue title\n\n${hostile}\n`));
  assert.ok(f.judged[0]!.args.every((arg) => !arg.includes('pwned') && arg !== 'evil'));
});

test('the real exec passes input through stdin without a shell, so nothing in it runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'judge-exec-'));
  const marker = join(dir, 'ran');
  const input = `$(touch ${marker}) \`touch ${marker}\` ; touch ${marker}`;
  const { stdout } = await execFileWith('cat', [], 5_000, { input, cwd: dir });
  assert.equal(stdout, input);
  assert.equal(fs.existsSync(marker), false);
});

test('a relaunch of an unfinished deep launch reuses its saved model and asks the judge once', async () => {
  const f = await judgeFakes('yes\nHard.');
  const saved = { at: Date.now(), repo: '/repos/repo', branch: goodTask.branchName, model: 'Claude Fable 5.2', stage: 'implement', launched: false,
    thoughtPosted: false, githubRepo: 'owner/repo', note: 'Fable check: yes — Hard.' };
  writeFileSync(f.deps.launches, JSON.stringify({ 'session-1': saved }));
  assert.equal(await f.run(), 'launched');
  assert.deepEqual(f.judged, []);
  assert.equal(f.model(), 'claude-fable-5-2');
  assert.match(f.updates[0]![1], /\. Fable check: yes — Hard\.$/);
});

test('each stage saves its decided stage on the launch record, without stage booleans', async () => {
  for (const [expected, setup] of [
    ['implement', () => fakes()],
    ['refine', () => refineFakes()],
    ['closeout', () => closeoutFakes()],
    ['review', () => reviewFakes()],
  ] as const) {
    const f = await setup();
    f.inbox.loseThought();
    await handleJob(config, f.deps, { ...await f.claim(), settings: { refine: refinePool, review: reviewPool, implement: pool, closeout: pool }[expected] });
    const saved = JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'];
    assert.equal(saved.stage, expected);
    assert.equal('refine' in saved, false);
    assert.equal('closeout' in saved, false);
  }
});

test('a launch whose thought was lost keeps its Fable note for the retry', async () => {
  const f = await fableFakes(usage({ session: { usedPercent: 95 } }));
  f.inbox.loseThought();
  await f.run();
  const saved = JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'];
  assert.equal(saved.thoughtPosted, false);
  assert.equal(saved.note, 'Fable out of usage (session 95%). First choice for deep.');
});


const HOUR = 3_600_000;
/** A usage window `usedPercent` used that resets `inHours` from now. */
const win = (usedPercent: number, inHours = 100) => ({ usedPercent, resetsAt: Date.now() + inHours * HOUR });
/** Orca's reading with every window open, shaped like the real `rateLimits`; `over` replaces fields per provider. */
const limits = (over: { claude?: Record<string, unknown>; codex?: Record<string, unknown> } = {}) => JSON.stringify({ ok: true, result: { rateLimits: {
  claude: { provider: 'claude', session: win(10, 3), weekly: win(20), fableWeekly: win(20), monthly: null, updatedAt: Date.now(), error: null, status: 'ok', ...over.claude },
  codex: { provider: 'codex', session: win(10, 3), weekly: win(20), monthly: null, updatedAt: Date.now(), error: null, status: 'ok', ...over.codex },
  gemini: { provider: 'gemini', session: null, weekly: null, updatedAt: 0, error: null, status: 'unavailable' },
  antigravityAccounts: [],
} } });
/** An unpinned implementation job at `level` with Orca reading `reading`: the launched model's name, the thought's last sentence and the `pick` log lines. */
async function pickFakes(level: string, reading: string | Error, settings: PoolSettings = pool) {
  const f = await fableFakes(reading, { ...goodTask, description: `[repo=owner/repo] [level=${level}]` }, settings);
  const why = () => f.updates[0]![1].replace(/^.*?`\. /, '');
  const picks = () => f.logs.filter((fields) => fields.outcome === 'pick');
  return { ...f, why, picks };
}

for (const [level, id] of [['light', 'gpt-6-luna'], ['standard', 'claude-opus-5-5'], ['deep', 'claude-opus-5-5']] as const) {
  test(`with every window open, a ${level} issue launches the first name in its list and says so`, async () => {
    const f = await pickFakes(level, limits());
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), id);
    assert.equal(f.why(), `First choice for ${level}.`);
  });
}

for (const [level, cap, why, next] of [
  ['light', 70, 'GPT-6 Luna is running out (Codex weekly 70% used, cap 70%).', 'claude-opus-5-5'],
  ['standard', 80, 'Claude Opus 5.5 is running out (Claude weekly 80% used, cap 80%).', 'gpt-6-luna'],
  ['deep', 90, 'Claude Opus 5.5 is running out (Claude weekly 90% used, cap 90%).', 'gpt-6-luna'],
] as const) {
  const provider = level === 'light' ? 'codex' : 'claude';
  test(`a ${level} first choice with its weekly window at ${cap}% is skipped for the next name, and the thought says why`, async () => {
    const f = await pickFakes(level, limits({ [provider]: { weekly: win(cap) } }));
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), next);
    assert.equal(f.why(), why);
  });
  test(`a ${level} first choice with its weekly window just under ${cap}% still launches`, async () => {
    const f = await pickFakes(level, limits({ [provider]: { weekly: win(cap - 0.5) } }));
    assert.equal(await f.run(), 'launched');
    assert.notEqual(f.model(), next);
    assert.equal(f.why(), `First choice for ${level}.`);
  });
}

for (const level of ['light', 'standard', 'deep']) {
  test(`a session window at 90% blocks that provider's models at ${level}`, async () => {
    const provider = level === 'light' ? 'codex' : 'claude';
    const f = await pickFakes(level, limits({ [provider]: { session: win(90, 3) } }));
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), level === 'light' ? 'claude-opus-5-5' : 'gpt-6-luna');
    assert.match(f.why(), / is running out \((Codex|Claude) session 90% used, cap 90%\)\.$/);
  });
}

test('fableWeekly blocks a Fable model and not an Opus model', async () => {
  const reading = limits({ claude: { fableWeekly: win(95) } });
  const fableFirst = { ...fablePool, fableCheck: undefined, levels: { ...pool.levels, standard: ['Claude Fable 5.2', 'GPT-6 Luna'] } };
  const fable = await pickFakes('standard', reading, fableFirst);
  assert.equal(await fable.run(), 'launched');
  assert.equal(fable.model(), 'gpt-6-luna');
  assert.equal(fable.why(), 'Claude Fable 5.2 is running out (Fable weekly 95% used, cap 80%).');
  const opus = await pickFakes('standard', reading);
  assert.equal(await opus.run(), 'launched');
  assert.equal(opus.model(), 'claude-opus-5-5');
  assert.match(String(opus.picks()[0]!.candidates), /^Claude Opus 5\.5: open \(session 10%, weekly 20%\);/);
});

test('a later name whose weekly window resets within 24 hours under 75% used wins over an open first choice', async () => {
  const f = await pickFakes('standard', limits({ codex: { weekly: win(40, 9) } }));
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.equal(f.why(), 'Codex weekly resets in 9 h with 40% used.');
});

for (const [label, codex] of [
  ['its weekly window at 75%', { weekly: win(75, 9) }],
  ['its weekly window resetting in 25 hours', { weekly: win(40, 25) }],
  ['only its session window near reset', { session: win(40, 1) }],
  ['its session window at the cap', { weekly: win(40, 9), session: win(90, 3) }],
] as const) {
  test(`a later name with ${label} does not win by use it or lose it`, async () => {
    const f = await pickFakes('standard', limits({ codex }));
    assert.equal(await f.run(), 'launched');
    assert.equal(f.model(), 'claude-opus-5-5');
    assert.equal(f.why(), 'First choice for standard.');
  });
}

test('a window whose resetsAt has passed counts as 0% used', async () => {
  const f = await pickFakes('standard', limits({ claude: { weekly: win(99, -1), session: win(99, -1) } }));
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-opus-5-5');
  assert.match(String(f.picks()[0]!.candidates), /^Claude Opus 5\.5: open \(session 0%, weekly 0%\);/);
});

test('with every name blocked, the first launches and the thought says every model was running out', async () => {
  const f = await pickFakes('standard', limits({ claude: { weekly: win(85) }, codex: { session: win(95, 3) } }));
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-opus-5-5');
  assert.equal(f.why(), 'Every standard model is running out; launched the first.');
});

// Codex would be blocked at light, and would win at standard by use it or lose it, if its reading counted.
const spent = { session: win(99, 3), weekly: win(99) };
const resetting = { weekly: win(40, 9) };
for (const [label, reading] of [
  ['a failed command', () => orcaError('runtime_unavailable')],
  ['output that is not JSON', () => 'not json'],
  ['a status other than ok', (codex: object) => limits({ codex: { ...codex, status: 'error' } })],
  ['an updatedAt over 60 minutes old', (codex: object) => limits({ codex: { ...codex, updatedAt: Date.now() - 61 * 60_000 } })],
  ['no usable window', () => limits({ codex: { session: null, weekly: null } })],
  ['no entry', () => JSON.stringify({ ok: true, result: { rateLimits: { claude: JSON.parse(limits()).result.rateLimits.claude, antigravityAccounts: [] } } })],
] as const) {
  test(`a provider with ${label} has no reading: not blocked, never use it or lose it, logged as no-reading`, async () => {
    const light = await pickFakes('light', reading(spent));
    assert.equal(await light.run(), 'launched');
    assert.equal(light.model(), 'gpt-6-luna');
    assert.equal(light.why(), 'First choice for light.');
    assert.match(String(light.picks()[0]!.candidates), /^GPT-6 Luna: no-reading;/);
    const standard = await pickFakes('standard', reading(resetting));
    assert.equal(await standard.run(), 'launched');
    assert.equal(standard.model(), 'claude-opus-5-5');
    assert.match(String(standard.picks()[0]!.candidates), /; GPT-6 Luna: no-reading$/);
  });
}

test('a provider with one window missing is still judged by the window it has', async () => {
  const weeklyOnly = await pickFakes('light', limits({ codex: { session: null, weekly: win(95) } }));
  assert.equal(await weeklyOnly.run(), 'launched');
  assert.equal(weeklyOnly.model(), 'claude-opus-5-5');
  assert.equal(weeklyOnly.why(), 'GPT-6 Luna is running out (Codex weekly 95% used, cap 70%).');
  const sessionOnly = await pickFakes('standard', limits({ codex: { session: win(10, 3), weekly: null } }));
  assert.equal(await sessionOnly.run(), 'launched');
  assert.equal(sessionOnly.model(), 'claude-opus-5-5');
  assert.match(String(sessionOnly.picks()[0]!.candidates), /; GPT-6 Luna: open \(session 10%\)$/);
});

test('another <name>Weekly window covers the models whose id contains its name', async () => {
  const reading = limits({ claude: { opusWeekly: win(95) } });
  const opus = await pickFakes('standard', reading);
  assert.equal(await opus.run(), 'launched');
  assert.equal(opus.model(), 'gpt-6-luna');
  assert.equal(opus.why(), 'Claude Opus 5.5 is running out (Opus weekly 95% used, cap 80%).');
  const fable = await pickFakes('standard', reading, { ...fablePool, fableCheck: undefined, levels: { ...pool.levels, standard: ['Claude Fable 5.2', 'GPT-6 Luna'] } });
  assert.equal(await fable.run(), 'launched');
  assert.equal(fable.model(), 'claude-fable-5-2');
});

test('a model whose agent Orca reads no usage for keeps its place in the list', async () => {
  const neon = { ...pool, models: { ...pool.models, 'Gemini 4 Neon': { agent: 'antigravity', model: 'gemini-4-neon-high' } },
    levels: { ...pool.levels, standard: ['Gemini 4 Neon', 'Claude Opus 5.5'] } };
  const f = await pickFakes('standard', limits(), neon);
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gemini-4-neon-high');
  assert.equal(f.picks()[0]!.candidates, 'Gemini 4 Neon: no-reading; Claude Opus 5.5: open (session 10%, weekly 20%)');
});

test('a matched pin launches its model, says Pinned and never reads usage', async () => {
  const f = await fableFakes(limits({ codex: spent }), { ...goodTask, description: description('GPT-6 Luna') }, pool);
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.equal(f.read(), false);
  assert.match(f.updates[0]![1], /\. Pinned\.$/);
  assert.deepEqual(f.logs.filter((fields) => fields.outcome === 'pick'),
    [{ event: 'job', session: 'session-1', outcome: 'pick', level: 'standard', choice: 'GPT-6 Luna', reason: 'Pinned.' }]);
});

test('an unknown pin posts its thought, then goes through the picker', async () => {
  const f = await fableFakes(limits({ claude: { weekly: win(85) } }), { ...goodTask, description: description('unknown') }, pool);
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.deepEqual(f.updates.map(([, body]) => body), [
    "Couldn't match model pin `unknown`; using level `standard` with GPT-6 Luna.",
    '🛠️ Started GPT-6 Luna in Orca on `someone/abc-123-do-the-thing`. Claude Opus 5.5 is running out (Claude weekly 85% used, cap 80%).',
  ]);
});

test('a closeout launch picks from the standard list', async () => {
  const f = await closeoutFakes();
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => args[0] === 'account'
    ? { stdout: limits({ claude: { weekly: win(85) } }) } : exec(file, args, timeout);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-launched');
  assert.deepEqual(agentLaunches(f.argv), [['agent', 'launch', '--agent', 'codex', '--worktree', 'path:/worktrees/abc-123', '--model', 'gpt-6-luna',
    '--effort', 'high', '--prompt', '$do-closeout ABC-123\nDelegated run: nobody is watching this session.', '--json']]);
  assert.equal(f.updates[0]![1],
    '🧹 Started GPT-6 Luna in Orca on `someone/abc-123-do-the-thing` for closeout. Claude Opus 5.5 is running out (Claude weekly 85% used, cap 80%).');
});

test('a refine launch with Fable blocked picks from the deep list, not always its first name', async () => {
  const f = await fableFakes(limits({ claude: { fableWeekly: win(97) }, codex: { session: win(95, 3) } }));
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-opus-5-5');
  assert.equal(f.updates[0]![1], '🗺️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. '
    + 'Fable out of usage (fableWeekly 97%). GPT-6 Luna is running out (Codex session 95% used, cap 90%).');
  assert.equal(f.launched().fableCheck, 'out-of-usage');
});

test('each launch writes one pick line with every candidate\'s readings and verdict, the reading\'s age, the choice and the reason', async () => {
  const f = await pickFakes('standard', limits({ claude: { weekly: win(84), updatedAt: Date.now() - 12 * 60_000 }, codex: { weekly: win(40, 9) } }));
  assert.equal(await f.run(), 'launched');
  assert.deepEqual(f.picks(), [{ event: 'job', session: 'session-1', outcome: 'pick', level: 'standard',
    candidates: 'Claude Opus 5.5: blocked (session 10%, weekly 84%); GPT-6 Luna: use-or-lose (session 10%, weekly 40%)',
    age: 'claude 12 min; codex 0 min', choice: 'GPT-6 Luna', reason: 'Codex weekly resets in 9 h with 40% used.' }]);
  assert.equal(f.argv.filter((args) => args[0] === 'account').length, 1);
});

test('a deep issue the judge approves reads usage once and logs the Fable entry as its pick', async () => {
  const f = await judgeFakes('yes\nHard.', { reading: limits() });
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'claude-fable-5-2');
  assert.equal(f.argv.filter((args) => args[0] === 'account').length, 1);
  const picks = f.logs.filter((fields) => fields.outcome === 'pick');
  assert.equal(picks.length, 1);
  assert.equal(picks[0]!.candidates, 'Claude Fable 5.2: open (session 10%, weekly 20%, fableWeekly 20%)');
  assert.equal(picks[0]!.choice, 'Claude Fable 5.2');
});

test('a relaunch of an unfinished launch reuses its saved model and note, and the picker never runs again', async () => {
  const f = await pickFakes('standard', limits());
  const saved = { at: Date.now(), repo: '/repos/repo', branch: goodTask.branchName, model: 'GPT-6 Luna', stage: 'implement', launched: false,
    thoughtPosted: false, githubRepo: 'owner/repo', note: 'Codex weekly resets in 9 h with 40% used.' };
  writeFileSync(f.deps.launches, JSON.stringify({ 'session-1': saved }));
  assert.equal(await f.run(), 'launched');
  assert.equal(f.model(), 'gpt-6-luna');
  assert.equal(f.read(), false);
  assert.deepEqual(f.picks(), []);
  assert.equal(f.why(), 'Codex weekly resets in 9 h with 40% used.');
});

test('a refine launch posts its response after reporting launched, and is never watched', async () => {
  const f = await refineFakes();
  await poll(config, f.deps);
  assert.deepEqual(f.requests, ['POST /jobs/claim', 'GET /jobs/session-1/task', 'POST /jobs/session-1/updates',
    'POST /jobs/session-1/launched', 'POST /jobs/session-1/updates']);
  assert.deepEqual(f.updates, [['thought', '🗺️ Started GPT-6 Luna in Orca on `someone/abc-123-do-the-thing`. First choice for deep.'], ['response', refining]]);
  assert.deepEqual(readWatches(f.deps), {});
  assert.equal(readFileSync(f.deps.launches, 'utf8'), '{}');
});

test('a refine launch reports launched to the real queue without evidence, so no merge closes it out', async () => {
  const f = await refineFakes();
  const { inbox } = f;
  await poll(config, f.deps);
  assert.deepEqual(inbox.state(), ['launched']);
  assert.equal(await inbox.queue.webhook({ action: 'merged', issueId: 'issue-1', url: 'https://github.com/owner/repo/pull/7',
    repo: 'owner/repo', branch: goodTask.branchName! }), 'no-match');
});

for (const afterDelivery of [false, true]) {
  test(`a refine launch whose report was lost ${afterDelivery ? 'after' : 'before'} delivery responds once and is never watched`, async () => {
    const f = await refineFakes();
    const { inbox } = f;
    let lost = false;
    f.deps.fetch = async (input, init) => {
      if (!lost && String(input).includes('/launched')) {
        lost = true;
        if (afterDelivery) await inbox.fetch(input, init);
        throw new TypeError('lost launch report');
      }
      return inbox.fetch(input, init);
    };
    await poll(config, f.deps);
    inbox.clock.now += 10 * 60_000;
    await poll(config, f.deps);
    await checkWatches(config, f.deps);
    await inbox.queue.deliver();
    await checkWatches(config, f.deps);
    assert.deepEqual(inbox.responses, [refining]);
    assert.deepEqual(inbox.state(), ['launched']);
    assert.equal(f.argv.filter((args) => args[0] === 'worktree').length, 1);
    assert.deepEqual(readWatches(f.deps), {});
    assert.equal(readFileSync(f.deps.launches, 'utf8'), '{}');
  });
}

for (const accepted of [false, true]) {
  test(`a refine response lost ${accepted ? 'after Cloud Inbox accepts it' : 'before Cloud Inbox accepts it'} is posted once after a restart`, async () => {
    const first = await refineFakes();
    const { inbox } = first;
    let lost = false;
    first.deps.fetch = async (input, init) => {
      if (!lost && String(input).includes('/updates') && JSON.parse(String(init?.body)).type === 'response') {
        lost = true;
        if (accepted) await inbox.fetch(input, init);
        throw new TypeError('lost response');
      }
      return inbox.fetch(input, init);
    };
    await poll(config, first.deps);
    assert.ok(lost);
    assert.deepEqual(inbox.state(), ['launched']);
    await inbox.queue.deliver();

    // A new process with the same launches, watches and status files.
    const second = await fakes();
    const restarted: Deps = { ...first.deps, exec: second.deps.exec, fetch: inbox.fetch };
    await checkWatches(config, restarted);
    await inbox.queue.deliver();
    inbox.clock.now += 10 * 60_000;
    assert.equal(await poll(config, restarted), false);
    await checkWatches(config, restarted);
    await inbox.queue.deliver();

    assert.deepEqual(inbox.responses, [refining]);
    assert.equal([...first.argv, ...second.argv].filter((args) => args[0] === 'worktree').length, 1);
    assert.deepEqual(readWatches(restarted), {});
  });
}

test('a final response accepted before a lost acknowledgement is not queued twice', async () => {
  const f = await fakes();
  const { inbox } = f;
  await poll(config, f.deps);
  inbox.prs(['https://github.com/owner/repo/pull/7']);
  f.deps.fetch = async (input, init) => {
    const response = await inbox.fetch(input, init);
    if (String(input).includes('/pull-request')) throw new TypeError('lost acknowledgement');
    return response;
  };
  await watchJobs(config, f.deps);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
  await watchJobs(config, { ...f.deps, fetch: inbox.fetch });
  await inbox.queue.deliver();
  await watchJobs(config, { ...f.deps, fetch: inbox.fetch });
  assert.deepEqual(inbox.responses, ['Opened https://github.com/owner/repo/pull/7.']);
  assert.equal(inbox.links[0], 'https://github.com/owner/repo/pull/7');
  assert.equal(readWatches(f.deps)['session-1']?.opened, true);
});

test('an upgraded Runner retains a legacy watch without evidence and never posts a contextual PR', async () => {
  const f = await fakes();
  const { inbox } = f;
  const old = await inbox.queue.claim('example-machine', {}, ['delegation']);
  assert.ok(old && old !== 'no-settings');
  await inbox.queue.finish('example-machine', old.sessionId, old.claimId, 'launched');
  inbox.prs(['https://github.com/owner/repo/pull/7']);
  await resumeWatches(config, f.deps);
  await watchJobs(config, f.deps);
  await inbox.queue.deliver();
  await resumeWatches(config, f.deps);
  await watchJobs(config, f.deps);
  await inbox.queue.deliver();
  assert.deepEqual(inbox.responses, []);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
  assert.deepEqual(f.argv, []);
});

for (const afterDelivery of [false, true]) {
  test(`completion watching resumes after a launch report lost ${afterDelivery ? 'after' : 'before'} delivery`, async () => {
    const f = await fakes();
    const { inbox } = f;
    let lost = false;
    f.deps.fetch = async (input, init) => {
      if (!lost && String(input).includes('/launched')) {
        lost = true;
        if (afterDelivery) await inbox.fetch(input, init);
        throw new TypeError('lost launch report');
      }
      return inbox.fetch(input, init);
    };
    await poll(config, f.deps);
    assert.equal(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].ready, false);
    const restarted = { ...f.deps, fetch: inbox.fetch };
    await watchJobs(config, restarted);
    assert.deepEqual(inbox.state(), ['launched']);
    assert.equal(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].ready, true);
    inbox.prs(['https://github.com/owner/repo/pull/7']);
    await watchJobs(config, restarted);
    await inbox.queue.deliver();
    assert.deepEqual(inbox.responses, ['Opened https://github.com/owner/repo/pull/7.']);
    assert.equal(f.argv.filter((args) => args[1] === 'create').length, 1);
  });
}

for (const restart of [false, true]) {
  test(`a lost launch report is recovered on reclaim${restart ? ' after a Runner restart' : ''}, launching once`, async () => {
    let f = await fakes();
    const { inbox } = f;
    inbox.lose(1);
    assert.equal(await poll(config, f.deps), true);
    assert.deepEqual(inbox.state(), ['claimed']);
    const argv = f.argv;
    if (restart) {
      // A new process: nothing carries over but the launches file.
      const launches = f.deps.launches;
      f = await fakes(goodTask, [ok, ok], inbox);
      f.deps = { ...f.deps, launches };
    }
    inbox.clock.now += 10 * 60_000;
    assert.equal(await poll(config, f.deps), true);
    await inbox.queue.deliver();
    const runs = restart ? [...argv, ...f.argv] : argv;
    assert.equal(runs.filter((args) => args[0] === 'worktree' && args[1] === 'create').length, 1);
    assert.deepEqual(inbox.state(), ['launched']);
    assert.ok(!inbox.ops.includes('failed'));
    assert.ok(inbox.issueEdits.length > 0 && inbox.issueEdits.every((edit) => !('delegateId' in edit)));
    assert.equal(JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'].launched, true);
    assert.deepEqual(inbox.thoughts, ['🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']);
  });
}

test("another machine can't relaunch a job whose launch report was lost; the original machine recovers it", async () => {
  const a = await fakes();
  const { inbox } = a;
  inbox.lose(1);
  assert.equal(await poll(config, a.deps), true);
  assert.deepEqual(inbox.state(), ['claimed']);

  // A's lease runs out while it's away. B has no access to A's launches.json.
  inbox.clock.now += 10 * 60_000;
  const b = await fakes(goodTask, [ok, ok], inbox);
  const other = { ...config, bearerSecret: 'bearer-other', machine: 'Other Mac' };
  assert.equal(await poll(other, b.deps), false);
  assert.deepEqual(b.argv, []);
  assert.deepEqual(inbox.state(), ['queued']);

  // A comes back: the watch loop runs first, as at startup, then A reclaims and recovers.
  await checkWatches(config, a.deps);
  assert.equal(await poll(config, a.deps), true);
  await inbox.queue.deliver();
  assert.deepEqual(inbox.state(), ['launched']);
  assert.equal(a.argv.filter((args) => args[0] === 'worktree' && args[1] === 'create').length, 1);
  assert.equal(JSON.parse(readFileSync(a.deps.launches, 'utf8'))['session-1'].launched, true);
  assert.equal(JSON.parse(readFileSync(a.deps.watches, 'utf8'))['session-1'].ready, true);
  assert.deepEqual(inbox.thoughts, ['🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']);
  assert.equal(await poll(other, b.deps), false);
  assert.deepEqual(b.argv, []);
});

// The fields below mirror the read-only Orca CLI JSON, with no live launches.
const repoInfo = JSON.stringify({ ok: true, result: { repo: { id: 'repo-1', path: '/repos/repo' } } });
const listed = (rows: unknown[]) => JSON.stringify({ ok: true, result: { worktrees: rows, truncated: false } });
const matchingWorktree = { repoId: 'repo-1', hostId: 'local', branch: `refs/heads/${goodTask.branchName}` };

for (const [label, listing, recovers, repoOutput = repoInfo] of [
  ['exact repo and branch', listed([matchingWorktree]), true],
  ['no worktree', listed([]), false],
  ['a different repo', listed([{ ...matchingWorktree, repoId: 'other' }]), false],
  ['a different branch', listed([{ ...matchingWorktree, branch: 'refs/heads/other' }]), false],
  ['a remote worktree', listed([{ ...matchingWorktree, hostId: 'remote' }]), false],
  ['malformed output', 'null', false],
  ['a different checkout path', listed([matchingWorktree]), false, JSON.stringify({ ok: true, result: { repo: { id: 'repo-1', path: '/repos/other' } } })],
  ['malformed repo output', listed([matchingWorktree]), false, 'null'],
  ['a malformed row', listed([null, { branch: 'refs/heads/other' }]), false],
] as const) {
  test(`a create whose outcome write was skipped recovers only with ${label}`, async (t) => {
    const f = await fakes();
    const { inbox } = f;
    inbox.loseThought();
    let created = false;
    const rename = fs.renameSync;
    // Simulate death after create: only the pre-create file survives the first poll.
    const mocked = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
      if (!created) rename(...args);
    });
    syncBuiltinESMExports();
    f.deps.exec = async (_file, args) => {
      f.argv.push(args);
      if (args[0] === 'repo' && args[1] === 'list') return { stdout: repoList() };
      if (args[0] === 'worktree' && args[1] === 'create') created = true;
      return { stdout: ok };
    };
    try {
      await poll(config, f.deps);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1']?.launched, false);
    const restarted = await fakes(goodTask, [ok, ok], inbox);
    restarted.deps = { ...restarted.deps, launches: f.deps.launches };
    restarted.deps.exec = async (_file, args) => {
      restarted.argv.push(args);
      if (args[0] === 'repo' && args[1] === 'list') return { stdout: repoList() };
      if (args[0] === 'repo') return { stdout: repoOutput };
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listing };
      if (args[0] === 'worktree' && args[1] === 'create') throw orcaError('worktree_conflict');
      return { stdout: ok };
    };
    inbox.clock.now += 10 * 60_000;
    await poll(config, restarted.deps);
    await inbox.queue.deliver();
    const creates = [...f.argv, ...restarted.argv].filter((args) => args[0] === 'worktree' && args[1] === 'create');
    assert.equal(creates.length, recovers ? 1 : 2);
    assert.deepEqual(inbox.state(), [recovers ? 'launched' : 'failed']);
    assert.equal(inbox.ops.includes('failed'), !recovers);
    assert.equal(inbox.issueEdits.some((edit) => 'delegateId' in edit), !recovers);
    if (recovers) {
      assert.deepEqual(restarted.argv, [
        ['open', '--json'],
        ['repo', 'list', '--json'],
        ['repo', 'show', '--repo', 'path:/repos/repo', '--json'],
        ['worktree', 'list', '--repo', 'path:/repos/repo', '--limit', '10000', '--json'],
      ]);
    }
  });
}

test('recovery posts a lost thought once and remembers it across another reclaim', async () => {
  const f = await fakes();
  const { inbox } = f;
  inbox.lose(1);
  inbox.loseThought();
  await poll(config, f.deps);
  assert.equal(inbox.thoughts.length, 0);
  for (let i = 0; i < 2; i++) {
    const restarted = await fakes(goodTask, [ok, ok], inbox);
    restarted.deps = { ...restarted.deps, launches: f.deps.launches };
    inbox.clock.now += 10 * 60_000;
    await poll(config, restarted.deps);
    await inbox.queue.deliver();
    assert.deepEqual(restarted.argv, []);
  }
  assert.deepEqual(inbox.thoughts, ['🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']);
  assert.deepEqual(inbox.state(), ['launched']);
});

for (const contents of [
  '{broken', 'null', '{"session-1":42}', '{"session-1":{"at":42}}',
  JSON.stringify({ 'session-1': { at: 42, repo: '/repos/repo', branch: goodTask.branchName, model: 'GPT-6 Luna', launched: true, thoughtPosted: false, refine: true } }),
  JSON.stringify({ 'session-1': { at: 42, repo: '/repos/repo', branch: goodTask.branchName, model: 'GPT-6 Luna', launched: true, thoughtPosted: false, stage: 'unheard-of' } }),
]) {
  test(`a corrupt launch file logs once per read without throwing: ${contents}`, async () => {
    const f = await fakes(null);
    const logs: Record<string, string | number>[] = [];
    f.deps.log = (fields) => { logs.push(fields); };
    writeFileSync(f.deps.launches, contents);
    await assert.doesNotReject(() => poll(config, f.deps));
    assert.deepEqual(logs.filter((fields) => fields.outcome === 'launches-unreadable'), [
      { event: 'launches', outcome: 'launches-unreadable' },
    ]);
  });
}

test('an unreadable launch file logs without throwing', async () => {
  const f = await fakes(null);
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  mkdirSync(f.deps.launches);
  await assert.doesNotReject(() => poll(config, f.deps));
  assert.deepEqual(logs.filter((fields) => fields.outcome === 'launches-unreadable'), [
    { event: 'launches', outcome: 'launches-unreadable' },
  ]);
});

test('a failed intent write refuses before a worktree can be created', async () => {
  const f = await fakes();
  f.deps.launches = join(f.deps.launches, 'missing', 'launches.json');
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launch-record-failed');
  assert.deepEqual(f.argv, [
    ['open', '--json'],
    ['repo', 'list', '--json'],
    ['repo', 'show', '--repo', 'path:/repos/repo', '--json'],
    ['worktree', 'list', '--repo', 'path:/repos/repo', '--limit', '10000', '--json'],
  ]);
  assert.deepEqual(f.requests.slice(-2), ['POST /jobs/session-1/updates', 'POST /jobs/session-1/failed']);
});

test('an empty queue claims nothing more', async () => {
  const f = await fakes();
  await f.claim(); // Leaves the queue empty.
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(f.argv, []);
});

test("each poll runs its job with the claim's pool settings, so a change reaches the next launch without a restart", async () => {
  const f = await fakes({ ...goodTask, description: '[repo=owner/repo] [level=standard]' });
  await f.inbox.queue.saveSettings({ ...pool, levels: { ...pool.levels, standard: ['GPT-6 Luna'] }, skill: 'do-other' });
  assert.equal(await poll(config, f.deps), true);
  const create = f.argv.find((args) => args[1] === 'create')!;
  assert.equal(create[create.indexOf('--model') + 1], 'gpt-6-luna');
  assert.ok(create.includes(`--prompt=$do-other ABC-123\nDelegated run: nobody is watching this session.`));
});

for (const level of ['light', 'standard', 'deep']) {
  test(`a ${level} launch uses the first name in its level's list`, async () => {
    const f = await fakes({ ...goodTask, description: `[repo=owner/repo] [level=${level}]` });
    const first = { light: ['Claude Opus 5.5', 'GPT-6 Luna'], standard: ['GPT-6 Luna', 'Claude Opus 5.5'], deep: ['GPT-6 Luna', 'Claude Opus 5.5'] };
    await f.inbox.queue.saveSettings({ ...pool, levels: first });
    assert.equal(await poll(config, f.deps), true);
    const create = f.argv.find((args) => args[1] === 'create')!;
    assert.equal(create[create.indexOf('--model') + 1], level === 'light' ? 'claude-opus-5-5' : 'gpt-6-luna');
  });
}

test("a creator missing from the claim's allowlist is refused", async () => {
  const f = await fakes();
  await f.inbox.queue.saveSettings({ ...pool, allowedCreatorIds: ['someone-else'] });
  assert.equal(await poll(config, f.deps), true);
  assert.deepEqual(f.updates, [['error', NOT_ALLOWED]]);
  assert.ok(!f.argv.some((args) => args[1] === 'create'));
});

test('with no pool settings saved, a poll takes nothing and logs it once per change, and the job keeps waiting', async () => {
  const inbox = await realInbox(goodTask, null);
  const f = await fakes(goodTask, [ok, ok], inbox);
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { if (fields.event === 'claim') logs.push(fields); };
  f.deps.now = () => 1_800_000_000_000;
  assert.equal(await poll(config, f.deps), false);
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(logs, [{ event: 'claim', outcome: 'no-settings' }]);
  assert.deepEqual(inbox.state(), ['queued']);
  const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.equal(status.inbox.status, 'ok');
  assert.deepEqual(status.lastError, { identifier: null, outcome: 'no-settings', time: '2027-01-15T08:00:00.000Z' });
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => {
    if (!String(input).includes('/jobs/claim')) return fetch(input, init);
    f.deps.fetch = fetch;
    throw new Error('offline');
  };
  await assert.rejects(() => poll(config, f.deps));
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(logs, [{ event: 'claim', outcome: 'no-settings' }, { event: 'claim', outcome: 'no-settings' }], 'back from unreachable, no-settings shows again');
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError.outcome, 'no-settings');
  await inbox.queue.saveSettings(pool);
  assert.equal(await poll(config, f.deps), true);
  assert.deepEqual(inbox.state(), ['launched']);
});

test('a claim whose pool settings would be unsafe in argv is refused before anything launches', async () => {
  const f = await fakes();
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).includes('/jobs/claim')) return response;
    const claim = await response.json();
    return Response.json({ ...claim, settings: { ...claim.settings, models: { ...claim.settings.models, 'GPT-6 Luna': { agent: 'codex', model: '--danger' } } } });
  };
  await assert.rejects(() => poll(config, f.deps), /cloud-inbox-settings/);
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError.outcome, 'cloud-inbox-settings');
  assert.deepEqual(f.argv, []);
});

const valid = { ...config };
function writeConfig(dir: string, value: unknown, mode = 0o600) {
  const path = join(dir, '.config', 'factory-hopper', 'config.json');
  mkdirSync(join(dir, '.config', 'factory-hopper'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
  chmodSync(path, mode);
  return path;
}

test('a config of inboxUrl, bearerSecret and machine loads, and the example has just those keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  assert.deepEqual(loadConfig(writeConfig(dir, valid)), config);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(example, 'utf8'))).sort(), ['bearerSecret', 'inboxUrl', 'machine']);
});

test('pool settings left in config.json are ignored, and the start log names them without their values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  const loaded = loadConfig(writeConfig(dir, { ...valid, ...pool, levels: 'not even a map' }));
  assert.deepEqual({ inboxUrl: loaded.inboxUrl, bearerSecret: loaded.bearerSecret, machine: loaded.machine }, config);
  const logs: Record<string, string | number>[] = [];
  logStart(loaded, (fields) => logs.push(fields));
  assert.deepEqual(logs, [
    { event: 'config', outcome: 'moved-keys', keys: 'allowedCreatorIds,models,levels,skill,refineRepo' },
    { event: 'start', outcome: 'ok' },
  ]);
  logs.length = 0;
  logStart(loadConfig(writeConfig(dir, valid)), (fields) => logs.push(fields));
  assert.deepEqual(logs, [{ event: 'start', outcome: 'ok' }]);
});

const badConfigs: [string, unknown][] = [
  ['an http inbox', { ...valid, inboxUrl: 'http://inbox.example' }],
  ['an inbox URL with a query', { ...valid, inboxUrl: 'https://inbox.example/hopper?x=1' }],
  ['no secret', { ...valid, bearerSecret: '' }],
  ['no machine', { ...valid, machine: undefined }],
  ['a null leanSettings', { ...valid, leanSettings: null }],
  ['an array leanSettings', { ...valid, leanSettings: [] }],
  ['a string leanSettings', { ...valid, leanSettings: '{}' }],
  ['a numeric leanSettings', { ...valid, leanSettings: 42 }],
  ['a boolean leanSettings', { ...valid, leanSettings: true }],
];
for (const [label, value] of badConfigs) {
  test(`config with ${label} is refused`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-'));
    assert.throws(() => loadConfig(writeConfig(dir, value)));
  });
}

test('config loads an optional leanSettings object unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  const leanSettings = {
    deniedMcpServers: [{ serverName: 'claude.ai PostHog' }, { serverName: 'claude-in-chrome' }],
    custom: { nested: true },
  };
  assert.deepEqual(loadConfig(writeConfig(dir, { ...valid, leanSettings })), { ...config, leanSettings });
});

const runner = new URL('./runner.ts', import.meta.url).pathname;
const exits: [string, (home: string) => void][] = [
  ['missing', () => {}],
  ['too permissive', (home) => writeConfig(home, valid, 0o644)],
  ['without a machine', (home) => writeConfig(home, { ...valid, machine: '' })],
];
for (const [label, prepare] of exits) {
  test(`the Runner exits non-zero when the config is ${label}`, () => {
    const home = mkdtempSync(join(tmpdir(), 'runner-home-'));
    prepare(home);
    const result = spawnSync(process.execPath, [runner], { env: { ...process.env, HOME: home }, timeout: 10_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr.toString(), /^factory-runner: /);
  });
}

test('an idle poll publishes the private menu bar status contract', async () => {
  const f = await fakes();
  f.deps.now = () => 1_800_000_000_000;
  await f.claim(); // Leaves the queue empty.
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(JSON.parse(readFileSync(f.deps.status, 'utf8')), {
    version: 1, updatedAt: '2027-01-15T08:00:00.000Z', pid: process.pid,
    inbox: { status: 'ok', lastOkAt: '2027-01-15T08:00:00.000Z' },
    paused: false, current: null, watching: [], notice: null, reports: null, lastError: null, recent: [],
  });
  assert.equal(fs.statSync(f.deps.status).mode & 0o777, 0o600);
});

/** Makes Cloud Inbox answer as if it were on contract `version`. */
function inboxOn(f: Awaited<ReturnType<typeof fakes>>, version: number) {
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => {
    const response = await fetch(input, init);
    response.headers.set('Factory-Contract-Version', String(version));
    return response;
  };
}
const notice = (f: Awaited<ReturnType<typeof fakes>>) => JSON.parse(readFileSync(f.deps.status, 'utf8')).notice;
/** A Factory checkout on contract `version`, and a git that answers for it and records each call. */
function checkout(f: Awaited<ReturnType<typeof fakes>>, version: number, git: { branch?: string; dirty?: string; pull?: Error; pulling?: () => void | Promise<void> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'runner-checkout-'));
  mkdirSync(join(root, 'packages', 'hopper'), { recursive: true });
  writeFileSync(join(root, 'packages', 'hopper', 'contract.ts'), `export const CONTRACT_VERSION = ${version};\n`);
  const calls: string[] = [];
  const started: string[] = [];
  const setup = { failed: () => {} };
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => {
    if (file !== 'git') return exec(file, args, timeout);
    assert.deepEqual(args.slice(0, 2), ['-C', root]);
    calls.push(args.slice(2).join(' '));
    if (args.includes('symbolic-ref')) return { stdout: `${git.branch ?? 'main'}\n` };
    if (args.includes('status')) return { stdout: git.dirty ?? '' };
    if (args.includes('pull')) { await git.pulling?.(); if (git.pull) throw git.pull; }
    return { stdout: '' };
  };
  f.deps.update = { checkout: root, start: (script, failed) => { started.push(script); setup.failed = failed; } };
  return { root, calls, started, setup };
}

test('a Runner on the same contract version as Cloud Inbox shows no notice and updates nothing', async () => {
  const f = await fakes(null);
  const c = checkout(f, CONTRACT_VERSION);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.equal(notice(f), null);
  assert.deepEqual([c.calls, c.started], [[], []]);
});

test('a Runner ahead of Cloud Inbox keeps claiming and says Cloud Inbox needs a deploy', async () => {
  const f = await fakes();
  const c = checkout(f, CONTRACT_VERSION);
  inboxOn(f, CONTRACT_VERSION - 1);
  assert.equal(await poll(config, f.deps), true);
  assert.equal(notice(f), `Cloud Inbox needs a deploy: it's on contract v${CONTRACT_VERSION - 1}, this Runner is on v${CONTRACT_VERSION}.`);
  assert.deepEqual([c.calls, c.started], [[], []]);
});

test('a Runner behind Cloud Inbox, idle on a clean main, pulls main and starts setup\'s Runner refresh once', async () => {
  const f = await fakes(null);
  f.deps.now = () => 1_800_000_000_000;
  const c = checkout(f, CONTRACT_VERSION + 1);
  inboxOn(f, CONTRACT_VERSION + 1);
  await poll(config, f.deps); // Learns Cloud Inbox's version.
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.deepEqual(c.calls, ['symbolic-ref --short HEAD', '--no-optional-locks status --porcelain', 'pull --ff-only origin main']);
  assert.deepEqual(c.started, [join(c.root, 'packages', 'setup', 'setup.ts')]);
  assert.equal(notice(f), 'Updating this Runner to match Cloud Inbox.');
});

test('a behind Runner whose checkout is dirty or off main stays as it is and says why', async () => {
  for (const [git, why] of [
    [{ dirty: ' M README.md\n' }, 'Update waiting: the Factory checkout has uncommitted changes.'],
    [{ branch: 'my-branch' }, 'Update waiting: the Factory checkout isn\'t on main.'],
    [{ pull: new Error('diverged') }, 'Update waiting: couldn\'t pull main into the Factory checkout.'],
  ] as const) {
    const f = await fakes(null);
    const c = checkout(f, CONTRACT_VERSION + 1, git);
    inboxOn(f, CONTRACT_VERSION + 1);
    await poll(config, f.deps);
    await poll(config, f.deps);
    assert.deepEqual(c.started, []);
    assert.equal(c.calls.includes('pull --ff-only origin main'), 'pull' in git);
    assert.equal(notice(f), why);
  }
});

test('a setup run that fails while the Runner is still up replaces the updating notice', async () => {
  const f = await fakes(null);
  const c = checkout(f, CONTRACT_VERSION + 1);
  inboxOn(f, CONTRACT_VERSION + 1);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.equal(notice(f), 'Updating this Runner to match Cloud Inbox.');
  c.setup.failed();
  assert.equal(notice(f), 'Update failed: see update.log in the Runner\'s logs folder.');
});

test('a drain asked for during the pull is acknowledged only after it, and no second setup starts', async () => {
  const f = await fakes(null);
  f.deps.drain = join(dirname(f.deps.status), 'drain.json');
  const c = checkout(f, CONTRACT_VERSION + 1, { pulling: () => {
    writeFileSync(f.deps.drain!, JSON.stringify({ nonce: 'by-hand', until: Date.now() + 60_000 }));
    acknowledgeDrain(f.deps);
    assert.equal(fs.existsSync(`${f.deps.drain}.ack`), false, 'not acknowledged mid-pull');
  } });
  inboxOn(f, CONTRACT_VERSION + 1);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.ok(c.calls.includes('pull --ff-only origin main'));
  assert.deepEqual(c.started, []);
  assert.equal(fs.existsSync(`${f.deps.drain}.ack`), true);
  assert.equal(notice(f), 'Update waiting: setup is already running.');
});

test('an answer with an empty or malformed contract version is ignored', async () => {
  for (const version of ['', '-1', '1.5', 'two']) {
    const f = await fakes(null);
    const fetch = f.inbox.fetch;
    f.inbox.fetch = async (input, init) => {
      const response = await fetch(input, init);
      response.headers.set('Factory-Contract-Version', version);
      return response;
    };
    await poll(config, f.deps);
    await poll(config, f.deps);
    assert.equal(notice(f), null);
  }
});

test('a behind Runner tries again only after ten minutes', async () => {
  const f = await fakes(null);
  let now = 1_800_000_000_000;
  f.deps.now = () => now;
  const c = checkout(f, CONTRACT_VERSION + 1, { dirty: '?? scratch\n' });
  inboxOn(f, CONTRACT_VERSION + 1);
  await poll(config, f.deps);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.equal(c.calls.length, 2);
  now += 10 * 60_000;
  await poll(config, f.deps);
  assert.equal(c.calls.length, 4);
});

test('a behind Runner with a claimed Job launches it first and says the update is waiting', async () => {
  const f = await fakes();
  const c = checkout(f, CONTRACT_VERSION + 1);
  inboxOn(f, CONTRACT_VERSION + 1);
  const exec = f.deps.exec;
  let during: unknown;
  f.deps.exec = async (...args) => {
    if (args[0] === 'orca' && args[1][0] === 'worktree') during ??= [notice(f), [...c.started]];
    return exec(...args);
  };
  assert.equal(await poll(config, f.deps), true);
  assert.deepEqual(during, ['Update waiting: a Job is in progress.', []]);
  assert.deepEqual(c.started, []);
});

test('a behind Runner whose main is no newer than itself waits instead of reinstalling the same version', async () => {
  const f = await fakes(null);
  const c = checkout(f, CONTRACT_VERSION);
  inboxOn(f, CONTRACT_VERSION + 1);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.deepEqual(c.started, []);
  assert.equal(notice(f), `Update waiting: Cloud Inbox is on contract v${CONTRACT_VERSION + 1}, but main is still on v${CONTRACT_VERSION}.`);
});

test('a behind Runner that doesn\'t know its checkout asks for setup', async () => {
  const f = await fakes(null);
  inboxOn(f, CONTRACT_VERSION + 1);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.equal(notice(f), 'Update needed: run npm run setup from the Factory checkout.');
});

test('status shows the current launch, then its outcome and open watch without private task data', async () => {
  const f = await fakes();
  f.deps.now = () => 1_800_000_000_000;
  const exec = f.deps.exec;
  f.deps.exec = async (...args) => {
    const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
    assert.deepEqual(status.current, { identifier: 'ABC-123', sessionId: 'session-1' });
    return exec(...args);
  };
  await poll(config, f.deps);
  const text = readFileSync(f.deps.status, 'utf8');
  const status = JSON.parse(text);
  assert.equal(status.current, null);
  assert.deepEqual(status.watching, [{ identifier: 'ABC-123', since: '2027-01-15T08:00:00.000Z' }]);
  assert.deepEqual(status.recent, [{ identifier: 'ABC-123', outcome: 'launched', stage: 'implement', time: '2027-01-15T08:00:00.000Z' }]);
  assert.equal(status.lastError, null);
  for (const secret of [config.bearerSecret, config.inboxUrl, goodTask.description, goodTask.branchName,
    JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].claimId]) {
    assert.ok(!text.includes(secret));
  }
});

test('a failed job keeps the last error until a later job succeeds, and status keeps only the ten latest outcomes', async () => {
  const f = await fakes(goodTask, [ok, orcaError('worktree_conflict')]);
  for (let n = 2; n <= 12; n++) await f.inbox.delegate(n);
  f.deps.now = () => 1_800_000_000_000;
  await poll(config, f.deps);
  const failure = { identifier: 'ABC-123', outcome: 'orca-worktree_conflict', stage: 'implement', time: '2027-01-15T08:00:00.000Z' };
  assert.deepEqual(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, failure);
  for (let i = 0; i < 11; i++) await poll(config, f.deps);
  const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.equal(status.current, null);
  assert.equal(status.recent.length, 10);
  assert.ok(status.recent.every((entry: { outcome: string }) => entry.outcome === 'launched'));
  assert.equal(status.lastError, null);
});

test('pause prevents claims while recovery and PR watching continue, and removal resumes pickup', async () => {
  const f = await watching();
  writeFileSync(f.deps.paused, '');
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  await f.inbox.delegate(2);
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(f.requests, ['POST /jobs/claim']);
  assert.equal(f.claims[0]!.kinds, '');
  await resumeWatches(config, f.deps);
  await watchJobs(config, f.deps);
  const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.equal(status.paused, true);
  assert.equal(status.inbox.status, 'ok');
  assert.deepEqual(status.watching, []);
  await f.inbox.queue.deliver();
  assert.equal(f.inbox.responses.length, 1);
  fs.unlinkSync(f.deps.paused);
  assert.equal(await poll(config, f.deps), true);
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).paused, false);
});

test('a paused poll sends one claim asking for no kinds: it gets no job, and the Mac stays online in the pool', async () => {
  const f = await fakes();
  writeFileSync(f.deps.paused, '');
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(f.requests, ['POST /jobs/claim']);
  assert.equal(f.claims[0]!.kinds, '');
  assert.equal(f.claims[0]!.snapshot.paused, true);
  const { machines } = await (await f.inbox.fetch(`${config.inboxUrl}/pool`, { headers: { Authorization: `Bearer ${config.bearerSecret}` } })).json();
  assert.deepEqual([machines[0].online, machines[0].snapshot.paused], [true, true]);
  assert.deepEqual(f.inbox.state(), ['queued']);
});

test('a job an older Cloud Inbox hands a paused Runner anyway is logged and never launched', async () => {
  const f = await fakes();
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { if (fields.event === 'claim') logs.push(fields); };
  // Contract v5 and earlier read an empty kinds list as delegations.
  const fetch = f.inbox.fetch;
  f.inbox.fetch = async (input, init) => fetch(String(input).replace(/kinds=$/, 'kinds=delegation'), init);
  writeFileSync(f.deps.paused, '');
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(f.requests, ['POST /jobs/claim']);
  assert.deepEqual(logs, [{ event: 'claim', outcome: 'unasked-job' }]);
  assert.ok(!f.argv.some((args) => args[1] === 'create'));
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).current, null);
});

test('a paused poll keeps the no-settings error, and resuming does not log it again', async () => {
  const inbox = await realInbox(goodTask, null);
  const f = await fakes(goodTask, [ok, ok], inbox);
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { if (fields.event === 'claim') logs.push(fields); };
  assert.equal(await poll(config, f.deps), false);
  writeFileSync(f.deps.paused, '');
  assert.equal(await poll(config, f.deps), false);
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError?.outcome, 'no-settings');
  fs.unlinkSync(f.deps.paused);
  assert.equal(await poll(config, f.deps), false);
  assert.deepEqual(logs, [{ event: 'claim', outcome: 'no-settings' }]);
});

test('each poll sends exactly one claim, and the next poll carries the last job\'s outcome', async () => {
  const f = await fakes();
  assert.equal(await poll(config, f.deps), true);
  assert.equal(await poll(config, f.deps), false);
  assert.equal(f.requests.filter((request) => request === 'POST /jobs/claim').length, 2);
  assert.ok(!f.requests.some((request) => request.includes('/pool')));
  assert.deepEqual(f.claims.map(({ snapshot }) => snapshot.recent.map((entry) => entry.outcome)), [[], ['launched']]);
});

test('a status write failure logs once without stopping polls and later writes recover', async () => {
  const f = await fakes();
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (entry) => logs.push(entry);
  await f.inbox.delegate(2);
  await f.inbox.delegate(3);
  mkdirSync(f.deps.status);
  await poll(config, f.deps);
  await poll(config, f.deps);
  assert.equal(logs.filter((entry) => entry.outcome === 'status-write-failed').length, 1);
  fs.rmdirSync(f.deps.status);
  await poll(config, f.deps);
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).recent.length, 3);
});

test('claim failures preserve last contact time without copying error text into status', async () => {
  const f = await fakes();
  f.deps.now = () => 1_800_000_000_000;
  await f.claim(); // Leaves the queue empty.
  await poll(config, f.deps);
  f.deps.now = () => 1_800_000_001_000;
  f.deps.fetch = async () => { throw new Error(config.inboxUrl + config.bearerSecret); };
  await assert.rejects(() => poll(config, f.deps));
  const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.deepEqual(status.inbox, { status: 'unreachable', lastOkAt: '2027-01-15T08:00:00.000Z' });
  assert.deepEqual(status.lastError, { identifier: null, outcome: 'unreachable', time: '2027-01-15T08:00:01.000Z' });
});

test('a successful claim clears an inbox lastError once Cloud Inbox comes back', async () => {
  const f = await fakes();
  await f.claim(); // Leaves the queue empty.
  const healthyFetch = f.deps.fetch;
  f.deps.now = () => 1_800_000_000_000;
  f.deps.fetch = async () => new Response(null, { status: 502 });
  await assert.rejects(() => poll(config, f.deps));
  assert.deepEqual(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, {
    identifier: null, outcome: 'cloud-inbox-502', time: '2027-01-15T08:00:00.000Z',
  });
  f.deps.now = () => 1_800_000_001_000;
  f.deps.fetch = healthyFetch;
  assert.equal(await poll(config, f.deps), false);
  const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.deepEqual(status.inbox, { status: 'ok', lastOkAt: '2027-01-15T08:00:01.000Z' });
  assert.equal(status.lastError, null);
});

test('a successful empty claim leaves a job lastError intact', async () => {
  const f = await fakes(goodTask, [ok, orcaError('worktree_conflict')]);
  f.deps.now = () => 1_800_000_000_000;
  assert.equal(await poll(config, f.deps), true);
  const failure = { identifier: 'ABC-123', outcome: 'orca-worktree_conflict', stage: 'implement', time: '2027-01-15T08:00:00.000Z' };
  assert.deepEqual(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, failure);
  f.deps.now = () => 1_800_000_001_000;
  assert.equal(await poll(config, f.deps), false);
  const status = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.deepEqual(status.inbox, { status: 'ok', lastOkAt: '2027-01-15T08:00:01.000Z' });
  assert.deepEqual(status.lastError, failure);
});

test('a stale status temporary file cannot weaken permissions or leak through a symlink', async () => {
  const f = await fakes();
  const other = join(dirname(f.deps.status), 'other');
  writeFileSync(other, 'untouched');
  fs.symlinkSync(other, `${f.deps.status}.tmp`);
  await poll(config, f.deps);
  assert.equal(readFileSync(other, 'utf8'), 'untouched');
  assert.equal(fs.statSync(f.deps.status).mode & 0o777, 0o600);
});

test('heartbeat keeps a pending launch fresh and stops refreshing when cleared', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
  const f = await fakes();
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const launching = new Promise<void>((resolve) => { started = resolve; });
  const exec = f.deps.exec;
  f.deps.exec = async (...args) => {
    if (args[1][0] !== 'open') {
      started();
      await pending;
    }
    return exec(...args);
  };
  const heartbeat = startStatusHeartbeat(f.deps);
  t.after(() => clearInterval(heartbeat));
  const job = handleJob(config, f.deps, await f.claim());
  await launching;
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(10_000);
    const snapshot = JSON.parse(readFileSync(f.deps.status, 'utf8'));
    assert.ok(Date.now() - Date.parse(snapshot.updatedAt) < 30_000);
    assert.deepEqual(snapshot.current, { identifier: 'ABC-123', sessionId: 'session-1' });
  }
  release();
  await job;
  clearInterval(heartbeat);
  t.mock.timers.tick(31_000);
  assert.ok(Date.now() - Date.parse(JSON.parse(readFileSync(f.deps.status, 'utf8')).updatedAt) > 30_000);
});

for (const [pin, model, id] of [
  ['luna', 'GPT-6 Luna', 'gpt-6-luna'],
  ['unknown', 'Claude Opus 5.5', 'claude-opus-5-5'],
  ['gpt6', 'Claude Opus 5.5', 'claude-opus-5-5'],
]) {
  test(`pin ${pin} launches ${model} and reports the actual model`, async () => {
    const f = await fakes({ ...goodTask, description: description(pin) });
    if (pin !== 'luna') {
      const exec = f.deps.exec;
      f.deps.exec = async (...args) => {
        assert.deepEqual(f.updates[0], ['thought',
          `Couldn't match model pin \`${pin}\`; using level \`standard\` with ${model}.`]);
        return exec(...args);
      };
    }
    const models = { ...pool.models, 'GPT-6 Astra': { agent: 'codex', model: 'gpt-6-astra' } };
    assert.equal(await handleJob(config, f.deps, { ...await f.claim(), settings: { ...pool, models } }), 'launched');
    const create = f.argv.find((args) => args[1] === 'create')!;
    assert.equal(create[create.indexOf('--model') + 1], id);
    assert.equal(f.updates.at(-1)?.[1], `🛠️ Started ${model} in Orca on \`someone/abc-123-do-the-thing\`. ${pin === 'luna' ? 'Pinned.' : 'First choice for standard.'}`);
    assert.equal(f.updates.length, pin === 'luna' ? 1 : 2);
  });
}

for (const pin of ['', ' [model=]']) {
  test(`missing or empty pin ${JSON.stringify(pin)} uses the level without a fallback thought`, async () => {
    const f = await fakes({ ...goodTask, description: `[repo=owner/repo] [level=light]${pin}` });
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
    assert.ok(f.argv.find((args) => args[1] === 'create')!.includes('gpt-6-luna'));
    assert.equal(f.updates.length, 1);
  });
}

test('a registered repo resolves without a config entry, using its current path and GitHub casing', async () => {
  const f = await fakes();
  const exec = f.deps.exec;
  f.deps.exec = (file, args, timeout) => args[0] === 'repo' && args[1] === 'list'
    ? Promise.resolve({ stdout: repoList([{ ...registeredRepo, path: '/new checkout/repo',
      gitRemoteIdentity: { canonicalKey: 'github.com/Owner/Repo' } }]) }) : exec(file, args, timeout);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.ok(f.argv.some(args => args.includes('path:/new checkout/repo')));
});

for (const [label, output] of [
  ['missing repo', repoList([])],
  ['duplicate repo', repoList([registeredRepo, { ...registeredRepo, path: '/other/repo' }])],
  ['relative path', repoList([{ ...registeredRepo, path: 'repo' }])],
  ['malformed JSON', 'not json'],
  ['failed envelope', JSON.stringify({ ok: false })],
  ['malformed list', JSON.stringify({ ok: true, result: { repos: {} } })],
  ['malformed row', repoList([null])],
  ['folder', repoList([{ ...registeredRepo, kind: 'folder' }])],
  ['missing identity', repoList([{ kind: 'git', path: '/repos/repo' }])],
  ['wrong host', repoList([{ ...registeredRepo, gitRemoteIdentity: { canonicalKey: 'gitlab.com/owner/repo' } }])],
] as const) {
  test(`repo discovery refuses ${label} before saving intent or creating a worktree`, async () => {
    const f = await fakes();
    const exec = f.deps.exec;
    f.deps.exec = (file, args, timeout) => args[0] === 'repo' && args[1] === 'list'
      ? Promise.resolve({ stdout: output }) : exec(file, args, timeout);
    assert.notEqual(await handleJob(config, f.deps, await f.claim()), 'launched');
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0]?.[0], 'error');
    assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
    assert.ok(!f.argv.some(args => args[1] === 'create'));
    assert.ok(!fs.existsSync(f.deps.launches));
  });
}

test('legacy repos config is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  assert.deepEqual(loadConfig(writeConfig(dir, { ...config, repos: { 'owner/other': '/old/path' } })), config);
});


test('repo discovery failure reports an error without exposing CLI output', async () => {
  const f = await fakes();
  const exec = f.deps.exec;
  f.deps.exec = (file, args, timeout) => args[0] === 'repo' && args[1] === 'list'
    ? Promise.reject(new Error('private CLI details')) : exec(file, args, timeout);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'orca-repos-unreadable');
  assert.deepEqual(f.updates, [['error', "Couldn't read registered repos from Orca on Example Mac. Check `orca repo list --json`. Fix it and delegate again to retry."]]);
  assert.ok(!f.argv.some(args => args[1] === 'create'));
});

test('new registrations are read on the next job without reloading config', async () => {
  const f = await fakes();
  const exec = f.deps.exec;
  let repos: unknown[] = [];
  f.deps.exec = (file, args, timeout) => args[0] === 'repo' && args[1] === 'list'
    ? Promise.resolve({ stdout: repoList(repos) }) : exec(file, args, timeout);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'refused-repo');
  await f.inbox.delegate(2);
  repos = [registeredRepo];
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
});

const requestDrain = (deps: Deps, nonce: string, until = Date.now() + 60_000) =>
  writeFileSync(deps.drain!, JSON.stringify({ nonce, until }));
const ack = (deps: Deps) => { try { return JSON.parse(readFileSync(`${deps.drain}.ack`, 'utf8')); } catch { return null; } };

test('a drain is not acknowledged while a claim is in flight behind a fresh idle heartbeat', async () => {
  const f = await fakes(null);
  f.deps.drain = join(dirname(f.deps.status), 'drain.json');
  let release!: () => void;
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/jobs/claim')) await new Promise<void>((resolve) => { release = resolve; });
    return fetch(input, init);
  };
  const polling = poll(config, f.deps);
  requestDrain(f.deps, 'n1');
  const timer = startStatusHeartbeat(f.deps);
  clearInterval(timer);
  const idle = JSON.parse(readFileSync(f.deps.status, 'utf8'));
  assert.equal(idle.current, null);
  acknowledgeDrain(f.deps);
  assert.equal(ack(f.deps), null, 'an idle-looking status is not quiescence');
  release();
  await polling;
  acknowledgeDrain(f.deps);
  assert.deepEqual(ack(f.deps), { nonce: 'n1', pid: process.pid });
  f.deps.fetch = fetch;
  f.requests.length = 0;
  assert.equal(await poll(config, f.deps), false);
  await checkWatches(config, f.deps);
  assert.deepEqual(f.requests, ['POST /jobs/claim'], 'nothing new starts while drained');
  assert.equal(f.claims.at(-1)!.kinds, '', 'the claim asks for no kinds');
});

test('saved watches are acknowledged, since they resume after a restart', async () => {
  const f = await fakes();
  f.deps.drain = join(dirname(f.deps.status), 'drain.json');
  await handleJob(config, f.deps, await f.claim());
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'], 'the launch is watched');
  requestDrain(f.deps, 'watching');
  acknowledgeDrain(f.deps);
  assert.deepEqual(ack(f.deps), { nonce: 'watching', pid: process.pid });
});

test('unreadable watches, a stale request or a corrupt request are never acknowledged', async () => {
  const f = await fakes();
  f.deps.drain = join(dirname(f.deps.status), 'drain.json');
  for (const contents of ['{"s":', '[]', '{"s":{}}']) {
    writeFileSync(f.deps.watches, contents);
    requestDrain(f.deps, 'unreadable');
    acknowledgeDrain(f.deps);
    assert.equal(ack(f.deps), null, contents);
  }
  writeFileSync(f.deps.watches, '{}');
  requestDrain(f.deps, 'old', Date.now() - 1);
  acknowledgeDrain(f.deps);
  assert.equal(ack(f.deps), null);
  writeFileSync(f.deps.drain, '{"nonce":');
  acknowledgeDrain(f.deps);
  assert.equal(ack(f.deps), null);
  assert.equal(await poll(config, f.deps), true, 'an expired or corrupt request holds nothing off');
});

test('a PR losing ownership after linking stays watched without a success response', async () => {
  const f = await watching();
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  f.inbox.hooks.onLink = () => { f.status.pullRequests = []; };
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, []);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
});

test('restart recovery accepts only the matching PR after contextual attachments', async () => {
  const f = await fakes();
  const { inbox } = f;
  await poll(config, f.deps);
  // Lose all local watches; Cloud Inbox must recover launch evidence itself.
  writeFileSync(f.deps.watches, '{}');
  inbox.prs(['https://github.com/other/repo/pull/9', 'https://github.com/owner/repo/pull/7']);
  await resumeWatches(config, { ...f.deps });
  assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].launch,
    { repo: 'owner/repo', branch: goodTask.branchName });
  await watchJobs(config, { ...f.deps });
  await inbox.queue.deliver();
  assert.deepEqual(inbox.responses, ['Opened https://github.com/owner/repo/pull/7.']);
});

test("a matching PR completes its watch through Cloud Inbox's Workers fetch", async () => {
  const f = await fakes();
  const { inbox } = f;
  await poll(config, f.deps);
  inbox.prs(['https://github.com/owner/repo/pull/7']);
  await watchJobs(config, f.deps);
  await inbox.queue.deliver();
  assert.deepEqual(inbox.links, ['https://github.com/owner/repo/pull/7']);
  assert.deepEqual(inbox.responses, ['Opened https://github.com/owner/repo/pull/7.']);
  assert.equal(readWatches(f.deps)['session-1']?.opened, true);
});

test('a watch left open logs its session and why', async () => {
  const f = await watching();
  const lines: Record<string, string | number>[] = [];
  f.deps.log = (fields) => lines.push(fields);
  await watchJobs(config, f.deps);
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  f.inbox.hooks.onLink = () => { f.status.pullRequests = []; };
  await watchJobs(config, f.deps);
  assert.deepEqual(lines, [
    { event: 'watch', session: 'session-1', outcome: 'no-pr-yet' },
    { event: 'watch', session: 'session-1', outcome: 'pr-unconfirmed' },
  ]);
});

for (const [issueState, body] of [
  ['canceled', 'Issue canceled; stopped watching.'],
  ['completed', 'Issue completed; stopped watching. No PR from this launch was recognized.'],
]) {
  test(`a ${issueState} issue without a PR ends its watch once`, async () => {
    const f = await watching();
    f.status.issueState = issueState!;
    await watchJobs(config, f.deps);
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, [['response', body]]);
    assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8')), {});
  });
}

test('a verified PR wins over a completed issue', async () => {
  const f = await watching();
  f.status.issueState = 'completed';
  f.status.pullRequests = ['https://github.com/owner/repo/pull/7'];
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, ['Opened https://github.com/owner/repo/pull/7.']);
  assert.equal(readWatches(f.deps)['session-1']?.opened, true);
});

test('a started issue without a PR keeps its watch before 24 hours', async () => {
  const f = await watching();
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, []);
  assert.ok(JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1']);
});

const STOPPED = 'The agent stopped without a PR; see its comment if it left one, or check the Orca worktree. Undelegate to release; delegate again after that to retry.';
const psOutput = (worktrees: unknown[]) => JSON.stringify({ ok: true, result: { worktrees } });
const row = (repoId: string, agents: unknown[], hostId = 'local', branch = goodTask.branchName) =>
  ({ repoId, hostId, branch: `refs/heads/${branch}`, agents });
const otherRepo = { id: 'repo-2', kind: 'git', path: '/repos/other', gitRemoteIdentity: { canonicalKey: 'github.com/other/repo' } };
/** Answers `orca worktree ps` with `agents` on the watch's worktree, counting the calls. */
function agentsAre(f: Awaited<ReturnType<typeof watching>>, agents: () => unknown[] | string | Error, repos: unknown[] = [registeredRepo, otherRepo]) {
  const clock = { now: Date.now(), ps: 0, repos: 0 };
  f.deps.now = () => clock.now;
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => {
    if (args[0] === 'repo' && args[1] === 'list') { clock.repos++; return { stdout: repoList(repos) }; }
    if (args[0] !== 'worktree' || args[1] !== 'ps') return exec(file, args, timeout);
    clock.ps++;
    const value = agents();
    if (value instanceof Error) throw value;
    return { stdout: typeof value === 'string' ? value : psOutput([
      row('repo-1', [], 'local', 'other/branch'),
      row('repo-1', value),
    ]) };
  };
  return clock;
}
const MINUTE = 60_000;

for (const [label, agents] of [['done', [{ state: 'done' }, { state: 'done' }]], ['gone', []]] as const) {
  test(`an agent ${label} without a PR gets the stop reply once at 10 minutes`, async () => {
    const f = await watching();
    const clock = agentsAre(f, () => [...agents]);
    await watchJobs(config, f.deps);
    clock.now += 10 * MINUTE - 1;
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, []);
    clock.now += 1;
    await watchJobs(config, f.deps);
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, [['response', STOPPED]]);
    assert.deepEqual(JSON.parse(readFileSync(f.deps.watches, 'utf8')), {});
  });
}

test('a working agent gets no reply, and working again resets the 10-minute clock', async () => {
  const f = await watching();
  let state = 'working';
  const clock = agentsAre(f, () => [{ state: 'done' }, { state }]);
  await watchJobs(config, f.deps);
  clock.now += 20 * MINUTE;
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, []);
  state = 'done';
  await watchJobs(config, f.deps);
  clock.now += 9 * MINUTE;
  state = 'blocked';
  await watchJobs(config, f.deps);
  state = 'done';
  await watchJobs(config, f.deps);
  clock.now += 9 * MINUTE;
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, []);
  clock.now += MINUTE;
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, [['response', STOPPED]]);
});

test('a PR from a relaunch on a suffixed branch is Opened, though the first launch\'s agent is long stopped', async () => {
  const f = await fakes(goodTask, [ok, createdOn(`refs/heads/${suffixed}`)]);
  await handleJob(config, f.deps, await f.claim());
  const status = f.inbox.status;
  status.issueState = 'started';
  // The stopped first launch still holds the asked branch; the PR's head is the suffixed one.
  const clock = agentsAre({ ...f, status }, () => []);
  status.head = suffixed;
  status.pullRequests = [PR7];
  await watchJobs(config, f.deps);
  clock.now += 10 * MINUTE;
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, [`Opened ${PR7}.`]);
});

for (const [label, output] of [
  ['no matching worktree', JSON.stringify({ ok: true, result: { worktrees: [{ branch: 'refs/heads/other/branch', agents: [] }] } })],
  ['a failing orca', new Error('exit 1')],
  ['an orca error', JSON.stringify({ ok: false, error: { code: 'runtime_unavailable' } })],
  ['unparseable output', 'not json'],
] as const) {
  test(`${label} leaves a stopped watch to the 24 h reply`, async () => {
    const f = await watching();
    const at = JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].at;
    const clock = agentsAre(f, () => output);
    // Seen 10 minutes before the 24 h mark, so a wrong match would post the stop reply first.
    clock.now = at + 24 * 60 * 60_000 - 10 * MINUTE - 1;
    await watchJobs(config, f.deps);
    clock.now += 10 * MINUTE;
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, []);
    clock.now += 1;
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, [['response', 'No PR after 24 h; check the Orca worktree.']]);
  });
}

test('a watch without launch evidence never asks Orca and gets only the 24 h reply', async () => {
  const f = await watching();
  const saved = JSON.parse(readFileSync(f.deps.watches, 'utf8'));
  delete saved['session-1'].launch;
  writeFileSync(f.deps.watches, JSON.stringify(saved));
  const clock = agentsAre(f, () => []);
  clock.now = saved['session-1'].at + 24 * 60 * 60_000 - 1;
  await watchJobs(config, f.deps);
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, []);
  assert.equal(clock.ps, 0);
  clock.now += 1;
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, [['response', 'No PR after 24 h; check the Orca worktree.']]);
});

for (const [label, set, body] of [
  ['a linked PR', (s: { pullRequests: string[] }) => { s.pullRequests = ['https://github.com/owner/repo/pull/7']; }, 'Opened https://github.com/owner/repo/pull/7.'],
  ['a canceled issue', (s: { issueState: string }) => { s.issueState = 'canceled'; }, 'Issue canceled; stopped watching.'],
  ['a completed issue', (s: { issueState: string }) => { s.issueState = 'completed'; }, 'Issue completed; stopped watching. No PR from this launch was recognized.'],
] as const) {
  test(`${label} wins over the stop reply`, async () => {
    const f = await watching();
    const clock = agentsAre(f, () => []);
    await watchJobs(config, f.deps);
    clock.now += 10 * MINUTE;
    set(f.status as never);
    await watchJobs(config, f.deps);
    await f.inbox.queue.deliver();
    assert.deepEqual(f.inbox.responses, [body]);
  });
}

test('Orca is asked about agents once per pass, however many watches', async () => {
  const f = await watching();
  await f.inbox.delegate(2);
  await handleJob(config, f.deps, await f.claim());
  f.updates.length = 0;
  const clock = agentsAre(f, () => []);
  await watchJobs(config, f.deps);
  assert.deepEqual([clock.ps, clock.repos], [1, 1]);
  clock.now += 10 * MINUTE;
  await watchJobs(config, f.deps);
  assert.deepEqual([clock.ps, clock.repos], [2, 2]);
  assert.deepEqual(f.updates, [['response', STOPPED], ['response', STOPPED]]);
});

for (const [watched, other] of [['done', 'working'], ['working', 'done']]) {
  for (const reversed of [false, true]) {
    test(`a ${watched} agent is judged by its own repo when another repo's ${other} agent shares the branch${reversed ? ', listed first' : ''}`, async () => {
      const f = await watching();
      const rows = [row('repo-1', [{ state: watched }]), row('repo-2', [{ state: other }]),
        row('repo-1', [{ state: other }], 'ssh-elsewhere')];
      const clock = agentsAre(f, () => psOutput(reversed ? [...rows].reverse() : rows));
      await watchJobs(config, f.deps);
      clock.now += 10 * MINUTE;
      await watchJobs(config, f.deps);
      assert.deepEqual(f.updates, watched === 'done' ? [['response', STOPPED]] : []);
    });
  }
}

for (const [label, repos, rows] of [
  ['two registered checkouts of the watched repo', [registeredRepo, { ...otherRepo, gitRemoteIdentity: registeredRepo.gitRemoteIdentity }], [row('repo-1', [])]],
  ['no registered checkout of the watched repo', [otherRepo], [row('repo-1', [])]],
  ['two local rows for the watched repo and branch', [registeredRepo], [row('repo-1', []), row('repo-1', [{ state: 'working' }])]],
  ['only another host has the branch', [registeredRepo], [row('repo-1', [], 'ssh-elsewhere')]],
  ['only another repo has the branch', [registeredRepo, otherRepo], [row('repo-2', [])]],
] as const) {
  test(`${label} leaves the watch to the 24 h reply`, async () => {
    const f = await watching();
    const at = JSON.parse(readFileSync(f.deps.watches, 'utf8'))['session-1'].at;
    const clock = agentsAre(f, () => psOutput([...rows]), [...repos]);
    // Seen 10 minutes before the 24 h mark, so a wrong match would post the stop reply first.
    clock.now = at + 24 * 60 * 60_000 - 10 * MINUTE - 1;
    await watchJobs(config, f.deps);
    clock.now += 10 * MINUTE;
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, []);
    clock.now += 1;
    await watchJobs(config, f.deps);
    assert.deepEqual(f.updates, [['response', 'No PR after 24 h; check the Orca worktree.']]);
  });
}

const closeoutTask: Partial<Task> = { ...goodTask, delegated: false, creatorId: null, statusType: 'completed',
  kind: 'closeout', launch: { repo: 'owner/repo', branch: goodTask.branchName } };
const closeoutWorktree = { ...matchingWorktree, path: '/worktrees/abc-123' };
const closing = '🧹 Closing out in Orca on Example Mac; its completion comment lists anything still open.';
const byHand = "Run do-closeout by hand if it's still needed.";
const lostLaunch = () => Object.assign(new Error('exit 1'), { stdout: JSON.stringify({ ok: false,
  error: { code: 'agent_session_operation_unknown', data: { retrySafe: true, operationId: '1800000000000-0123456789abcdef0123456789abcdef' } } }) });

/** Fakes for a closeout: Orca knows the launch's checkout and lists `worktrees`; `launches` answer each agent launch. */
async function closeoutFakes(task: Partial<Task> = closeoutTask, launches: (string | Error)[] = [ok], worktrees: unknown[] = [closeoutWorktree]) {
  const f = await fakes(task);
  f.deps.exec = async (_file, args) => {
    f.argv.push(args);
    if (args[0] === 'repo' && args[1] === 'list') return { stdout: repoList() };
    if (args[0] === 'repo' && args[1] === 'show') return { stdout: repoInfo };
    if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listed(worktrees) };
    if (args[0] === 'agent') {
      const next = launches.shift() ?? ok;
      if (next instanceof Error) throw next;
      return { stdout: next };
    }
    return { stdout: ok };
  };
  return f;
}
const agentLaunches = (argv: string[][]) => argv.filter((args) => args[0] === 'agent');
const closeoutArgv = (agent: string, model: string, effort: string, prefix: string) => ['agent', 'launch', '--agent', agent,
  '--worktree', 'path:/worktrees/abc-123', '--model', model, '--effort', effort,
  '--prompt', `${prefix}do-closeout ABC-123\nDelegated run: nobody is watching this session.`, '--json'];

test('the Runner claims every kind it can run, and leaves the switches to Cloud Inbox', async () => {
  const f = await fakes();
  const urls: string[] = [];
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => { urls.push(String(input)); return fetch(input, init); };
  await poll(config, f.deps);
  const claimUrl = new URL(urls.find((url) => url.includes('/jobs/claim'))!);
  assert.equal(claimUrl.searchParams.get('kinds'), 'delegation,closeout,refinement,review,fix');
});

test('a closeout with its worktree launches do-closeout there with the standard model, responds and is never watched', async () => {
  const f = await closeoutFakes();
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-launched');
  assert.deepEqual(agentLaunches(f.argv), [closeoutArgv('claude', 'claude-opus-5-5', 'high', '/')]);
  assert.deepEqual(f.updates, [['thought', '🧹 Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing` for closeout. First choice for standard.'], ['response', closing]]);
  assert.deepEqual(f.requests, ['GET /jobs/session-1/task', 'POST /jobs/session-1/updates',
    'POST /jobs/session-1/launched', 'POST /jobs/session-1/updates']);
  assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'create'));
  assert.deepEqual(f.argv.at(-1), renamed('/worktrees/abc-123', '🧹 abc-123-do-the-thing'));
  assert.deepEqual(readWatches(f.deps), {});
  assert.equal(readFileSync(f.deps.launches, 'utf8'), '{}');
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);
});

test('a Codex closeout gets a dollar prefix and the standard model settings', async () => {
  const f = await closeoutFakes();
  await handleJob(config, f.deps, { ...await f.claim(), settings: { ...pool, levels: { ...pool.levels, standard: ['GPT-6 Luna', 'Claude Opus 5.5'] } } });
  assert.deepEqual(agentLaunches(f.argv), [closeoutArgv('codex', 'gpt-6-luna', 'high', '$')]);
});

for (const [label, task, worktrees, outcome, response, error] of [
  ['a canceled issue', { ...closeoutTask, skip: 'canceled' }, [closeoutWorktree], 'closeout-canceled', 'Issue canceled; no closeout launched.', false],
  ['an unverified PR', { ...closeoutTask, skip: 'unverified' }, [closeoutWorktree], 'closeout-unverified',
    `Couldn't verify the merged PR came from this launch; nothing launched. ${byHand}`, true],
  ['an unreadable PR', { ...closeoutTask, skip: 'unreadable' }, [closeoutWorktree], 'closeout-unreadable',
    `Couldn't read the merged PR from GitHub; check Cloud Inbox's GitHub token. Nothing launched. ${byHand}`, true],
  ['an unknown skip', { ...closeoutTask, skip: 'something-new' } as unknown as Partial<Task>, [closeoutWorktree], 'closeout-unverified',
    `Couldn't verify the merged PR came from this launch; nothing launched. ${byHand}`, true],
  ['a gone worktree', closeoutTask, [{ ...closeoutWorktree, hostId: 'remote' }], 'closeout-no-worktree',
    `The worktree for someone/abc-123-do-the-thing is gone on Example Mac; nothing launched. ${byHand}`, true],
  ['only the primary checkout at the branch', closeoutTask, [{ ...closeoutWorktree, isMainWorktree: true }], 'closeout-no-worktree',
    `The worktree for someone/abc-123-do-the-thing is gone on Example Mac; nothing launched. ${byHand}`, true],
  ['only an archived worktree at the branch', closeoutTask, [{ ...closeoutWorktree, isArchived: true }], 'closeout-no-worktree',
    `The worktree for someone/abc-123-do-the-thing is gone on Example Mac; nothing launched. ${byHand}`, true],
  ['two worktrees at the branch', closeoutTask, [closeoutWorktree, { ...closeoutWorktree, path: '/worktrees/other' }], 'closeout-no-worktree',
    `The worktree for someone/abc-123-do-the-thing is gone on Example Mac; nothing launched. ${byHand}`, true],
] as const) {
  test(`a closeout with ${label} launches nothing, responds and finishes failed`, async () => {
    const f = await closeoutFakes(task, [ok], [...worktrees]);
    // Cloud Inbox never sends a skip it doesn't know.
    if (label === 'an unknown skip') forceTask(f, { ...task, labels: [] });
    assert.equal(await handleJob(config, f.deps, await f.claim()), outcome);
    assert.deepEqual(agentLaunches(f.argv), []);
    assert.deepEqual(f.updates, [['response', response]]);
    assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
    assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError?.outcome, error ? outcome : undefined);
  });
}

test('a lost closeout launch reply is retried once with its operation id, never as a fresh launch', async () => {
  const f = await closeoutFakes(closeoutTask, [lostLaunch(), ok]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-launched');
  const first = closeoutArgv('claude', 'claude-opus-5-5', 'high', '/');
  assert.deepEqual(agentLaunches(f.argv), [first, [...first, '--retry-launch', '1800000000000-0123456789abcdef0123456789abcdef']]);
});

test('a closeout launch failure ends with the by-hand advice and is not requeued', async () => {
  const f = await closeoutFakes(closeoutTask, [orcaError('worktree_not_found')]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-orca-worktree_not_found');
  assert.equal(agentLaunches(f.argv).length, 1);
  assert.deepEqual(f.updates, [['error', `Orca couldn't start the agent (\`worktree_not_found\`). Check Orca on Example Mac. ${byHand}`]]);
  assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError?.outcome, 'closeout-orca-worktree_not_found');
});

test('a closeout whose replayed reply is lost too says it may have started', async () => {
  const f = await closeoutFakes(closeoutTask, [lostLaunch(), lostLaunch()]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-orca-agent_session_operation_unknown');
  assert.equal(agentLaunches(f.argv).length, 2);
  assert.deepEqual(f.updates, [['error', 'Orca lost the launch reply, so the closeout may have started. '
    + 'Check the worktree for someone/abc-123-do-the-thing on Example Mac before you run do-closeout by hand.']]);
});

test('Orca down for a closeout keeps the single retry and the by-hand advice', async () => {
  const f = await closeoutFakes(closeoutTask, [orcaError('runtime_unavailable'), orcaError('runtime_unavailable')]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-orca-unavailable');
  assert.equal(agentLaunches(f.argv).length, 2);
  assert.deepEqual(f.updates, [['error', `Orca isn't running on Example Mac. Open Orca. ${byHand}`]]);
});

test('a closeout whose launched report was lost is reported on reclaim without relaunching', async () => {
  const f = await closeoutFakes();
  const fetch = f.deps.fetch;
  let lost = false;
  f.deps.fetch = async (input, init) => {
    if (!lost && String(input).includes('/launched')) { lost = true; throw new TypeError('lost'); }
    return fetch(input, init);
  };
  await handleJob(config, f.deps, await f.claim());
  assert.deepEqual(f.updates, [['thought', '🧹 Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing` for closeout. First choice for standard.']]);
  f.inbox.clock.now += 10 * 60_000;
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-launched');
  assert.equal(agentLaunches(f.argv).length, 1);
  assert.deepEqual(f.updates.at(-1), ['response', closing]);
  assert.equal(f.updates.length, 2);
  assert.equal(readFileSync(f.deps.launches, 'utf8'), '{}');
});

test('a closeout whose response was lost after launched is answered by watch recovery, not watched', async () => {
  const f = await closeoutFakes();
  const fetch = f.deps.fetch;
  let lost = false;
  f.deps.fetch = async (input, init) => {
    if (!lost && String(input).includes('/updates') && JSON.parse(String(init?.body)).type === 'response') { lost = true; throw new TypeError('lost'); }
    return fetch(input, init);
  };
  await handleJob(config, f.deps, await f.claim());
  await checkWatches(config, f.deps);
  assert.deepEqual(f.updates.map(([type]) => type), ['thought', 'response']);
  assert.deepEqual(f.updates.at(-1), ['response', closing]);
  assert.deepEqual(readWatches(f.deps), {});
});

const reviewTask: Partial<Task> = { ...goodTask, delegated: false, creatorId: null, statusType: 'started',
  kind: 'review', launch: { repo: 'owner/repo', branch: goodTask.branchName } };
const reviewing = '🔍 Reviewing in Orca on Example Mac; its report goes on the PR and this issue.';
const reviewByHand = "Run do-review by hand if it's still needed.";
/** Fakes for a review: as a closeout's, with `agents` in the PR's worktree. */
async function reviewFakes(task: Partial<Task> = reviewTask, launches?: (string | Error)[], worktrees?: unknown[], agents: unknown[] | null = [{ state: 'done' }]) {
  const f = await closeoutFakes(task, launches, worktrees);
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => args[1] === 'ps' ? { stdout: psOutput(agents ? [row('repo-1', agents)] : []) } : exec(file, args, timeout);
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  return { ...f, logs };
}
const reviewPrompt = (reviewer: string, prefix = '/') =>
  `${prefix}do-review ABC-123\nDelegated run: nobody is watching this session.\nReviewer: ${reviewer}`;
const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test('a review launches do-review in the PR\'s worktree with a reviewer line, responds and is never watched', async () => {
  const f = await reviewFakes();
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'review-launched');
  assert.deepEqual(agentLaunches(f.argv), [['agent', 'launch', '--agent', 'claude', '--worktree', 'path:/worktrees/abc-123',
    '--model', 'claude-opus-5-5', '--effort', 'high', '--prompt', reviewPrompt('codex gpt-6-astra (pool reviewer)'), '--json']]);
  assert.deepEqual(f.updates, [
    ['thought', '🔍 Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing` for review. First choice for standard. Reviewer: GPT-6 Astra (pool reviewer).'],
    ['response', reviewing]]);
  assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'create'));
  assert.deepEqual(f.argv.at(-1), renamed('/worktrees/abc-123', '🔍 abc-123-do-the-thing'));
  assert.deepEqual(readWatches(f.deps), {});
  assert.equal(readFileSync(f.deps.launches, 'utf8'), '{}');
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);
  const { reviewer, reviewerReason } = f.logs.find((fields) => fields.outcome === 'review-launched')!;
  assert.deepEqual({ reviewer, reviewerReason }, { reviewer: 'GPT-6 Astra', reviewerReason: 'pool reviewer' });
});

const reviewGone = 'The worktree for someone/abc-123-do-the-thing is gone on Example Mac; nothing launched. ' + reviewByHand;
for (const [label, skip, worktrees, agents, outcome, response, error] of [
  ['a canceled issue', 'canceled', undefined, undefined, 'review-canceled', 'Issue canceled; no review launched.', false],
  ['a PR marked ready', 'not-draft', undefined, undefined, 'review-not-draft', 'The PR is no longer an open draft; no review launched.', false],
  ['an unverified PR', 'unverified', undefined, undefined, 'review-unverified',
    `Couldn't verify the draft PR came from this launch; nothing launched. ${reviewByHand}`, true],
  ['an unreadable PR', 'unreadable', undefined, undefined, 'review-unreadable',
    `Couldn't read the draft PR from GitHub; check Cloud Inbox's GitHub token. Nothing launched. ${reviewByHand}`, true],
  ['a gone worktree', undefined, [], undefined, 'review-no-worktree', reviewGone, true],
  ['an agent working in the worktree', undefined, undefined, [{ state: 'done' }, { state: 'working' }], 'review-agent-working',
    'An agent is working in the worktree for someone/abc-123-do-the-thing on Example Mac; nothing launched. Hopper will try again once it finishes.', false],
  ['agents Orca can\'t show', undefined, undefined, null, 'review-orca-agents-unreadable',
    `Couldn't check running agents in Orca on Example Mac. Check \`orca worktree ps --json\`. ${reviewByHand}`, true],
] as [string, Task['skip'], unknown[] | undefined, unknown[] | null | undefined, string, string, boolean][]) {
  test(`a review with ${label} launches nothing, responds and finishes failed`, async () => {
    const f = await reviewFakes({ ...reviewTask, skip }, [ok], worktrees, agents);
    assert.equal(await handleJob(config, f.deps, await f.claim()), outcome);
    assert.deepEqual(agentLaunches(f.argv), []);
    assert.deepEqual(f.updates, [['response', response]]);
    assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
    assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError?.outcome, error ? outcome : undefined);
  });
}

test('a lost review launch reply is replayed once, and a second loss says the review may have started', async () => {
  const f = await reviewFakes(reviewTask, [lostLaunch(), lostLaunch()]);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'review-orca-agent_session_operation_unknown');
  assert.equal(agentLaunches(f.argv).length, 2);
  assert.deepEqual(f.updates, [['error', 'Orca lost the launch reply, so the review may have started. '
    + 'Check the worktree for someone/abc-123-do-the-thing on Example Mac before you run do-review by hand.']]);
});

/**
 * From delegation to review on one Mac: an implement launch of `task` with the judge answering `answer`, its PR linked
 * and checked, then the review Job it queues. `settings` are the pool's, changed to `later` before the review.
 */
async function builtThenReviewed(task: Partial<Task>, answer: string | Error, { reading = usage(), later = {} as Partial<PoolSettings>, fixReason = '' } = {}) {
  const settings: PoolSettings = { ...judgePool, models: { ...judgePool.models, ...reviewPool.models,
    'Claude Fable 5.2': { agent: 'claude', model: 'claude-fable-5-2', effort: 'medium' } }, fixes: !!fixReason, reviews: true, reviewer: 'GPT-6 Astra' };
  const f = await judgeFakes(answer, { reading, task, settings });
  f.inbox.pr.fixReason = fixReason;
  assert.equal(await f.run(), 'launched');
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout, options) => {
    if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listed([closeoutWorktree]) };
    if (args[0] === 'worktree' && args[1] === 'ps') return { stdout: psOutput([row('repo-1', [{ state: 'done' }])]) };
    return exec(file, args, timeout, options);
  };
  f.inbox.status.issueState = 'started';
  f.inbox.prs([PR7]);
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  f.inbox.status.sessionStatus = 'active';
  f.updates.length = 0;
  await f.inbox.queue.saveSettings({ ...settings, ...later });
  const review = async () => {
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'review-launched');
    const args = agentLaunches(f.argv).at(-1)!;
    return { model: argAfter(args, '--model'), prompt: argAfter(args, '--prompt'), thought: f.updates[0]![1] };
  };
  return { ...f, review };
}
const reviewThought = (model: string, reviewer: string) =>
  `🔍 Started ${model} in Orca on \`someone/abc-123-do-the-thing\` for review. Built the PR. Reviewer: ${reviewer}.`;

test('a PR whose launch the Fable check said yes to is reviewed by the Fable model, with its builder fixing', async () => {
  const f = await builtThenReviewed(deepTask, 'yes\nHard.');
  assert.deepEqual(await f.review(), { model: 'claude-fable-5-2', prompt: reviewPrompt('claude claude-fable-5-2 medium (Fable check: yes)'),
    thought: reviewThought('Claude Fable 5.2', 'Claude Fable 5.2 (Fable check: yes)') });
});

for (const [label, task, answer, reading, builder] of [
  ['the Fable check said no to', deepTask, 'no\nClear.', usage(), 'GPT-6 Luna'],
  ['the Fable check failed on', deepTask, 'maybe', usage(), 'GPT-6 Luna'],
  ['found Fable out of usage', deepTask, 'yes\nHard.', usage({ fableWeekly: { usedPercent: 97 } }), 'GPT-6 Luna'],
  ['was pinned to the Fable model', { ...deepTask, description: '[repo=owner/repo] [level=deep] [model=Claude Fable 5.2]' }, 'yes\nHard.', usage(), 'Claude Fable 5.2'],
  ['was for a light issue', { ...deepTask, description: '[repo=owner/repo] [level=light]' }, 'yes\nHard.', usage(), 'GPT-6 Luna'],
] as [string, Partial<Task>, string, string, string][]) {
  test(`a PR whose launch ${label} is reviewed by the pool's reviewer, with its builder fixing`, async () => {
    const f = await builtThenReviewed(task, answer, { reading });
    const { prompt, thought } = await f.review();
    assert.equal(prompt, reviewPrompt('codex gpt-6-astra (pool reviewer)', builder === 'GPT-6 Luna' ? '$' : '/'));
    assert.equal(thought, reviewThought(builder, 'GPT-6 Astra (pool reviewer)'));
  });
}

test('a review with no launch record for its branch runs at standard with the pool\'s reviewer', async () => {
  const f = await builtThenReviewed(deepTask, 'yes\nHard.');
  writeFileSync(f.deps.launches, '{}');
  const { model, prompt } = await f.review();
  assert.equal(model, 'claude-opus-5-5');
  assert.equal(prompt, reviewPrompt('codex gpt-6-astra (pool reviewer)'));
});

test('a review whose builder left the pool settings runs at standard', async () => {
  const { 'GPT-6 Luna': _gone, ...models } = { ...judgePool.models, ...reviewPool.models };
  const only = ['Claude Opus 5.5'];
  const f = await builtThenReviewed(deepTask, 'no\nClear.', { later: { models, levels: { light: only, standard: only, deep: only } } });
  assert.equal((await f.review()).model, 'claude-opus-5-5');
});

/** Fakes for a delegation with existing worktree state: `worktrees` answer `worktree list`, `ps` answers `worktree ps`, `launches` answer `agent launch` or `worktree create`. */
async function retryFakes({
  task = goodTask,
  worktrees = [closeoutWorktree],
  ps = psOutput([row('repo-1', [{ state: 'done' }])]),
  launches = [ok],
  shared,
}: {
  task?: Partial<Task>;
  worktrees?: unknown[];
  ps?: string | Error;
  launches?: (string | Error)[];
  shared?: Inbox;
} = {}) {
  const f = await fakes(task, [ok, ok], shared);
  f.deps.exec = async (_file, args) => {
    f.argv.push(args);
    if (args[0] === 'repo' && args[1] === 'list') return { stdout: repoList() };
    if (args[0] === 'repo' && args[1] === 'show') return { stdout: repoInfo };
    if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listed(worktrees) };
    if (args[0] === 'worktree' && args[1] === 'ps') {
      if (ps instanceof Error) throw ps;
      return { stdout: ps };
    }
    if (args[0] === 'agent' || (args[0] === 'worktree' && args[1] === 'create')) {
      const next = launches.shift() ?? ok;
      if (next instanceof Error) throw next;
      return { stdout: next };
    }
    return { stdout: ok };
  };
  return f;
}

test('a delegation whose branch has one existing worktree launches with orca agent launch and is watched for a PR', async () => {
  const f = await retryFakes();
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.deepEqual(agentLaunches(f.argv), [[
    'agent', 'launch', '--agent', 'claude', '--worktree', 'path:/worktrees/abc-123',
    '--model', 'claude-opus-5-5', '--effort', 'high',
    '--prompt', '/do-implement ABC-123\nDelegated run: nobody is watching this session.', '--json',
  ]]);
  assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'create'));
  assert.deepEqual(f.argv.at(-1), renamed('/worktrees/abc-123', '🛠️ abc-123-do-the-thing'));
  assert.deepEqual(f.updates, [['thought', '🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']]);
  assert.deepEqual(readWatches(f.deps)['session-1']?.launch, { repo: 'owner/repo', branch: goodTask.branchName });

  f.inbox.prs([PR7]);
  await watchJobs(config, f.deps);
  await f.inbox.queue.deliver();
  assert.deepEqual(f.inbox.responses, [`Opened ${PR7}.`]);
  assert.equal(readWatches(f.deps)['session-1']?.opened, true);
});

for (const state of ['working', 'blocked']) {
  test(`a delegation whose existing worktree has an agent ${state} is refused without launching`, async () => {
    const f = await retryFakes({ ps: psOutput([row('repo-1', [{ state: 'done' }, { state }])]) });
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'agent-working');
    assert.deepEqual(agentLaunches(f.argv), []);
    assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'create'));
    assert.deepEqual(f.updates, [['error',
      'An agent is still working in the worktree for someone/abc-123-do-the-thing on Example Mac. Stop it in Orca, then delegate again to retry.']]);
    assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
    assert.ok(!fs.existsSync(f.deps.launches));
  });
}

test('a relaunch with Codex and no agents left uses the same model, effort, prefix and configured skill as a fresh launch', async () => {
  const f = await retryFakes({
    task: { ...goodTask, description: description('GPT-6 Luna') },
    ps: psOutput([row('repo-1', [])]),
  });
  const claim = { ...await f.claim(), settings: { ...pool, skill: 'do-something' } };
  assert.equal(await handleJob(config, f.deps, claim), 'launched');
  assert.deepEqual(agentLaunches(f.argv), [[
    'agent', 'launch', '--agent', 'codex', '--worktree', 'path:/worktrees/abc-123',
    '--model', 'gpt-6-luna', '--effort', 'high',
    '--prompt', '$do-something ABC-123\nDelegated run: nobody is watching this session.', '--json',
  ]]);
  assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'create'));
});

for (const [label, worktrees] of [
  ['no worktree', []],
  ['two worktrees on the branch', [closeoutWorktree, { ...closeoutWorktree, path: '/worktrees/other' }]],
  ['only an archived worktree', [{ ...closeoutWorktree, isArchived: true }]],
  ['only the primary checkout', [{ ...closeoutWorktree, isMainWorktree: true }]],
  ['only a remote worktree', [{ ...closeoutWorktree, hostId: 'remote' }]],
] as const) {
  test(`a delegation with ${label} falls back to orca worktree create without reading worktree ps`, async () => {
    const f = await retryFakes({ worktrees: [...worktrees] });
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
    assert.deepEqual(agentLaunches(f.argv), []);
    assert.equal(f.argv.filter((args) => args[0] === 'worktree' && args[1] === 'create').length, 1);
    assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'ps'));
  });
}

for (const [label, ps] of [
  ['failing orca', new Error('exit 1')],
  ['an orca error', JSON.stringify({ ok: false, error: { code: 'runtime_unavailable' } })],
  ['unparseable output', 'not json'],
  ['no matching ps row', psOutput([])],
] as const) {
  test(`a delegation whose existing worktree has unreadable agent state (${label}) is refused without launching`, async () => {
    const f = await retryFakes({ ps });
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'orca-agents-unreadable');
    assert.deepEqual(agentLaunches(f.argv), []);
    assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'create'));
    assert.deepEqual(f.updates, [['error',
      "Couldn't check running agents in Orca on Example Mac. Check `orca worktree ps --json`. Fix it and delegate again to retry."]]);
    assert.equal(f.requests.at(-1), 'POST /jobs/session-1/failed');
    assert.ok(!fs.existsSync(f.deps.launches));
  });
}

test('a lost relaunch reply is retried once with its operation id, and a second loss warns before delegating again', async () => {
  const recovered = await retryFakes({ launches: [lostLaunch(), ok] });
  assert.equal(await handleJob(config, recovered.deps, await recovered.claim()), 'launched');
  const first = agentLaunches(recovered.argv)[0]!;
  assert.deepEqual(agentLaunches(recovered.argv), [
    first,
    [...first, '--retry-launch', '1800000000000-0123456789abcdef0123456789abcdef'],
  ]);

  const lost = await retryFakes({ launches: [lostLaunch(), lostLaunch()] });
  assert.equal(await handleJob(config, lost.deps, await lost.claim()), 'orca-agent_session_operation_unknown');
  assert.equal(agentLaunches(lost.argv).length, 2);
  assert.deepEqual(lost.updates, [['error', 'Orca lost the launch reply, so the agent may have started. '
    + 'Check the worktree for someone/abc-123-do-the-thing on Example Mac before you delegate again.']]);
});

test('a relaunch whose outcome write was skipped does not falsely recover from the pre-existing worktree', async (t) => {
  const f = await retryFakes();
  f.inbox.loseThought();
  let launched = false;
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (!launched) rename(...args);
  });
  syncBuiltinESMExports();
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout) => {
    if (args[0] === 'agent') launched = true;
    return exec(file, args, timeout);
  };
  try {
    await poll(config, f.deps);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  const intent = JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'];
  assert.equal(intent?.launched, false);
  assert.equal(intent?.reused, true);

  // On reclaim, the pre-existing worktree still has a working agent, so the Runner refuses rather than double-launching or faking recovery.
  const restarted = await retryFakes({ ps: psOutput([row('repo-1', [{ state: 'working' }])]), shared: f.inbox });
  restarted.deps = { ...restarted.deps, launches: f.deps.launches };
  f.inbox.clock.now += 10 * 60_000;
  assert.equal(await handleJob(config, restarted.deps, await restarted.claim()), 'agent-working');
  assert.deepEqual(agentLaunches(restarted.argv), []);
});

test('a relaunched run that stops without a PR gets the stop reply after 10 minutes', async () => {
  const f = await retryFakes();
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  f.updates.length = 0;
  f.inbox.status.issueState = 'started';
  const clock = { now: Date.now() };
  f.deps.now = () => clock.now;
  await watchJobs(config, f.deps);
  clock.now += 10 * MINUTE;
  await watchJobs(config, f.deps);
  assert.deepEqual(f.updates, [['response', STOPPED]]);
  assert.deepEqual(readWatches(f.deps), {});
});

test('a refine launch still uses orca worktree create even when a worktree exists on the branch', async () => {
  const f = await retryFakes({
    task: { ...goodTask, description: 'Just prose, no tags.', labels: ['wayfinder:grilling'] },
  });
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.deepEqual(agentLaunches(f.argv), []);
  assert.equal(f.argv.filter((args) => args[0] === 'worktree' && args[1] === 'create').length, 1);
  assert.ok(!f.argv.some((args) => args[0] === 'worktree' && args[1] === 'ps'));
});

/** Starts the reports server on a free port and returns its base URL, closing it after the test. */
async function reports(t: { after: (fn: () => void) => void }, root: string) {
  const logs: Record<string, string | number>[] = [];
  const server = serveReports(root, 0, (fields) => logs.push(fields));
  t.after(() => server.close());
  await once(server, 'listening');
  const { address, port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, address, logs };
}

test('the reports server lists report folders and serves their pages', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'reports-'));
  mkdirSync(join(root, '2026-11-21-a-dive'));
  writeFileSync(join(root, '2026-11-21-a-dive', 'index.html'), '<p>latest</p>');
  writeFileSync(join(root, '2026-11-21-a-dive', 'v1.html'), '<p>older</p>');
  mkdirSync(join(root, '2026-11-20-<b>'));
  const { base, address } = await reports(t, root);
  assert.equal(address, '127.0.0.1');

  const listing = await fetch(`${base}/`);
  assert.equal(listing.status, 200);
  const html = await listing.text();
  assert.match(html, /<a href="2026-11-21-a-dive\/">2026-11-21-a-dive\/<\/a>/);
  assert.match(html, /<a href="2026-11-20-%3Cb%3E\/">2026-11-20-&#60;b&#62;\/<\/a>/);

  const page = await fetch(`${base}/2026-11-21-a-dive/`);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await page.text(), '<p>latest</p>');
  assert.equal(await (await fetch(`${base}/2026-11-21-a-dive/v1.html`)).text(), '<p>older</p>');

  const bare = await fetch(`${base}/2026-11-21-a-dive`, { redirect: 'manual' });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), '2026-11-21-a-dive/');
  assert.equal((await fetch(`${base}/missing.html`)).status, 404);
  // Sent raw: fetch would normalise the path before sending it.
  const req = http.get({ host: '127.0.0.1', port: Number(new URL(base).port), path: '/.//2026-11-21-a-dive' });
  const [sneaky] = await once(req, 'response') as [http.IncomingMessage];
  sneaky.resume();
  assert.equal(sneaky.headers.location, '2026-11-21-a-dive/');
});

test('the reports server never returns a file outside the reports folder', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  const root = join(outside, 'Reports');
  mkdirSync(root);
  fs.symlinkSync(outside, join(root, 'out'));
  fs.symlinkSync(join(outside, 'secret.txt'), join(root, 'secret.txt'));
  const { base } = await reports(t, root);
  const port = Number(new URL(base).port);
  // Raw requests, since fetch would normalise the path before sending it.
  const raw = (path: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject).end();
  });
  for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt', '/out/secret.txt', '/secret.txt', '/out/', '/%00']) {
    const { status, body } = await raw(path);
    assert.ok(status === 403 || status === 404 || status === 400, `${path} → ${status}`);
    assert.doesNotMatch(body, /secret/, path);
  }
});

test('the reports server is read-only', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'reports-'));
  writeFileSync(join(root, 'index.html'), 'home');
  const { base } = await reports(t, root);
  const head = await fetch(base, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const res = await fetch(base, { method, body: method === 'DELETE' ? undefined : 'x' });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  }
  assert.equal(readFileSync(join(root, 'index.html'), 'utf8'), 'home');
});

test('the reports server answers 404 until the reports folder exists, then serves it', async (t) => {
  const root = join(mkdtempSync(join(tmpdir(), 'reports-')), 'Reports');
  const { base } = await reports(t, root);
  assert.equal((await fetch(`${base}/`)).status, 404);
  mkdirSync(root);
  writeFileSync(join(root, 'index.html'), 'now');
  assert.equal(await (await fetch(`${base}/`)).text(), 'now');
});

test('a taken reports port is logged and the Runner keeps polling', async (t) => {
  const blocker = http.createServer().listen(0, '127.0.0.1');
  t.after(() => blocker.close());
  await once(blocker, 'listening');
  const logs: Record<string, string | number>[] = [];
  const server = serveReports(tmpdir(), (blocker.address() as AddressInfo).port, (fields) => logs.push(fields));
  t.after(() => server.close());
  await once(server, 'error');
  assert.deepEqual(logs, [{ event: 'reports', outcome: 'port-in-use' }]);
  const f = await fakes();
  await f.inbox.delegate(2);
  assert.equal(await poll(config, f.deps), true);
  assert.equal(await poll(config, f.deps), true);
});

test('the reports server refuses a request for another host name, so a rebound domain reads nothing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'reports-'));
  writeFileSync(join(root, 'index.html'), 'private');
  const { base } = await reports(t, root);
  const port = Number(new URL(base).port);
  const get = (host: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/', headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: res.statusCode!, body }));
    }).on('error', reject);
  });
  for (const host of ['evil.example:8765', 'evil.example', 'ts.net.evil.example']) {
    const { status, body } = await get(host);
    assert.equal(status, 403, host);
    assert.doesNotMatch(body, /private/, host);
  }
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'mac.tailnet-example.ts.net', 'Mac.Tailnet-Example.TS.NET:443']) {
    assert.equal((await get(host)).body, 'private', host);
  }
});

test('the reports server writes serving to status.json once listening and clears it when closed', async (t) => {
  const f = await fakes();
  const root = mkdtempSync(join(tmpdir(), 'reports-'));
  const server = serveReports(root, 0, f.deps.log, f.deps);
  t.after(() => server.close());
  await once(server, 'listening');
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).reports, 'serving');
  const closed = once(server, 'close');
  server.close();
  await closed;
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).reports, null);
});

test('a taken reports port writes port-in-use to status.json', async (t) => {
  const blocker = http.createServer().listen(0, '127.0.0.1');
  t.after(() => blocker.close());
  await once(blocker, 'listening');
  const f = await fakes();
  const server = serveReports(tmpdir(), (blocker.address() as AddressInfo).port, f.deps.log, f.deps);
  t.after(() => server.close());
  await once(server, 'error');
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).reports, 'port-in-use');
  // A subsequent status write (from polling) keeps the reports state.
  await poll(config, f.deps);
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).reports, 'port-in-use');
});

/** An Orca `worktree ps` row on this Mac, at `branch`, with every agent done and nothing else running. */
const worktreeRow = (branch: string, extra: Record<string, unknown> = {}) => ({
  hostId: 'local', repo: 'repo', path: `/worktrees/${branch.split('/').pop()}`, branch: `refs/heads/${branch}`,
  displayName: branch.split('/').pop(), isMainWorktree: false, isArchived: false, agents: [{ state: 'done' }], ...extra,
});

/**
 * Deps for the finished-worktrees command: Orca lists `rows`, Cloud Inbox's real route answers `states`
 * (anything else is unknown), `dirty` paths have changes, and `rm` maps a path to the Orca error its removal gets.
 */
function worktreeFakes(rows: unknown[], states: Record<string, string>, options: { dirty?: string[]; rm?: Record<string, string>; inbox?: 'down' } = {}) {
  const argv: string[][] = [];
  const logs: Record<string, string | number>[] = [];
  const inboxConfig = { orgId: 'org', adminSecret: 'admin',
    app: { clientId: 'client', clientSecret: 'secret', webhookSecret: 'webhook' }, machines: { 'example-machine': config.bearerSecret } };
  const inbox = { states: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, states[id] ?? 'unknown'])) };
  const deps: Deps = {
    async fetch(input, init) {
      if (options.inbox === 'down') throw new TypeError('fetch failed');
      const url = new URL(String(input));
      url.pathname = url.pathname.replace('/hopper', '');
      return handleRunner(new Request(url, init), inboxConfig, inbox as never);
    },
    async exec(file, args) {
      argv.push([file, ...args]);
      if (file === 'git') return { stdout: options.dirty?.includes(args[1]!) ? '?? notes.txt\n' : '' };
      if (args[1] === 'ps') return { stdout: JSON.stringify({ ok: true, result: { worktrees: rows } }) };
      if (args[1] === 'rm') {
        const code = options.rm?.[args[3]!.replace(/^path:/, '')];
        if (code) throw orcaError(code);
        return { stdout: ok };
      }
      throw new Error(`unexpected ${file} ${args.join(' ')}`);
    },
    log: (fields) => logs.push(fields),
    launches: '/nonexistent/launches.json', watches: '/nonexistent/watching.json',
    status: '/nonexistent/status.json', paused: '/nonexistent/paused',
  };
  return { deps, argv, logs, removed: () => argv.filter((args) => args[2] === 'rm') };
}

test('list mode returns worktrees of completed and canceled issues, and leaves out started, unknown and unnamed ones', async () => {
  const rows = [
    worktreeRow('someone/abc-1-done-thing'), worktreeRow('abc-2'), worktreeRow('someone/abc-3-in-flight'),
    worktreeRow('someone/abc-4-never-heard-of'), worktreeRow('someone/tidy-up'), worktreeRow('main', { isMainWorktree: true }),
  ];
  const f = worktreeFakes(rows, { 'ABC-1': 'completed', 'ABC-2': 'canceled', 'ABC-3': 'started' });
  assert.deepEqual(await finishedWorktrees(config, f.deps), [
    { name: 'abc-1-done-thing', repo: 'repo', branch: 'someone/abc-1-done-thing', path: '/worktrees/abc-1-done-thing', identifier: 'ABC-1' },
    { name: 'abc-2', repo: 'repo', branch: 'abc-2', path: '/worktrees/abc-2', identifier: 'ABC-2' },
  ]);
  assert.deepEqual(f.removed(), []);
});

test('a worktree with an agent not done, or with uncommitted or untracked files, is left out', async () => {
  const rows = [
    worktreeRow('abc-1-working', { agents: [{ state: 'done' }, { state: 'working' }] }),
    worktreeRow('abc-2-edited'), worktreeRow('abc-3-new-file'), worktreeRow('abc-4-clean', { agents: [] }),
  ];
  const f = worktreeFakes(rows, { 'ABC-1': 'completed', 'ABC-2': 'completed', 'ABC-3': 'canceled', 'ABC-4': 'completed' },
    { dirty: ['/worktrees/abc-2-edited', '/worktrees/abc-3-new-file'] });
  assert.deepEqual((await finishedWorktrees(config, f.deps)).map((worktree) => worktree.identifier), ['ABC-4']);
  assert.ok(f.argv.some((args) => args.join(' ') === 'git -C /worktrees/abc-4-clean status --porcelain --untracked-files=normal'));
});

test('remove mode removes each candidate with the archive hook and safe branch deletion, never forced, and logs the counts', async () => {
  const f = worktreeFakes([worktreeRow('abc-1'), worktreeRow('abc-2'), worktreeRow('abc-3')],
    { 'ABC-1': 'completed', 'ABC-2': 'canceled' });
  const results = await removeFinishedWorktrees(config, f.deps);
  assert.deepEqual(results.map(({ identifier, outcome }) => [identifier, outcome]), [['ABC-1', 'removed'], ['ABC-2', 'removed']]);
  assert.deepEqual(f.removed(), [
    ['orca', 'worktree', 'rm', '--worktree', 'path:/worktrees/abc-1', '--run-hooks', '--delete-branch', '--json'],
    ['orca', 'worktree', 'rm', '--worktree', 'path:/worktrees/abc-2', '--run-hooks', '--delete-branch', '--json'],
  ]);
  assert.deepEqual(f.logs.map(({ time, ...fields }) => fields), [
    { event: 'worktrees', outcome: 'worktrees-cleared', removed: 2, kept: 0, failed: 0 },
  ]);
});

test('a failed removal is reported with its reason and the rest are still removed', async () => {
  const f = worktreeFakes([worktreeRow('abc-1'), worktreeRow('abc-2'), worktreeRow('abc-3')],
    { 'ABC-1': 'completed', 'ABC-2': 'completed', 'ABC-3': 'completed' }, { rm: { '/worktrees/abc-2': 'worktree_archive_hook_failed' } });
  const results = await removeFinishedWorktrees(config, f.deps);
  assert.deepEqual(results.map(({ identifier, outcome, reason }) => [identifier, outcome, reason]), [
    ['ABC-1', 'removed', undefined], ['ABC-2', 'failed', 'worktree_archive_hook_failed'], ['ABC-3', 'removed', undefined],
  ]);
  assert.equal(f.removed().length, 3);
  assert.deepEqual(f.logs.map(({ removed, kept, failed }) => [removed, kept, failed]), [[2, 0, 1]]);
});

test('remove mode checks each candidate again right before removing it, and keeps one that no longer qualifies', async () => {
  const rows = [worktreeRow('abc-1'), worktreeRow('abc-2')];
  const f = worktreeFakes(rows, { 'ABC-1': 'completed', 'ABC-2': 'completed' });
  const exec = f.deps.exec;
  // An agent starts in abc-2 while abc-1 is being removed.
  f.deps.exec = async (file, args, timeout) => {
    if (args[1] === 'rm') (rows[1] as { agents: unknown[] }).agents = [{ state: 'working' }];
    return exec(file, args, timeout);
  };
  const results = await removeFinishedWorktrees(config, f.deps);
  assert.deepEqual(results.map(({ identifier, outcome, reason }) => [identifier, outcome, reason]), [
    ['ABC-1', 'removed', undefined], ['ABC-2', 'kept', 'no-longer-finished'],
  ]);
  assert.deepEqual(f.removed().map((args) => args[4]), ['path:/worktrees/abc-1']);
});

test('nothing is removed, and the reason is given, when Cloud Inbox or Orca is unreachable', async () => {
  const down = worktreeFakes([worktreeRow('abc-1')], { 'ABC-1': 'completed' }, { inbox: 'down' });
  await assert.rejects(removeFinishedWorktrees(config, down.deps), { message: 'cloud-inbox-unreachable' });
  assert.deepEqual(down.removed(), []);
  const orcaDown = worktreeFakes([], {});
  orcaDown.deps.exec = async () => { throw Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }); };
  await assert.rejects(removeFinishedWorktrees(config, orcaDown.deps), { message: 'orca-unreachable' });
});

test('list mode never removes anything', async () => {
  const f = worktreeFakes([worktreeRow('abc-1'), worktreeRow('abc-2')], { 'ABC-1': 'completed', 'ABC-2': 'canceled' });
  assert.equal((await finishedWorktrees(config, f.deps)).length, 2);
  assert.deepEqual(f.argv.filter(([file, ...args]) => file === 'orca' && args[1] !== 'ps'), []);
  assert.deepEqual(f.logs, []);
});

test('a fix resumes implementation in the launch workspace on its builder or standard', async () => {
  const fixReason = 'needs fix: conflicts with main';
  for (const [f, model] of [
    [await builtThenReviewed(deepTask, 'yes\nHard.', { fixReason }), 'claude-fable-5-2'],
    [await reviewFakes({ ...reviewTask, kind: 'fix', fixReason }), 'claude-opus-5-5'],
  ] as const) {
    assert.equal(await handleJob(config, f.deps, await f.claim()), 'fix-launched');
    const args = agentLaunches(f.argv).at(-1)!;
    assert.equal(argAfter(args, '--worktree'), 'path:/worktrees/abc-123');
    assert.equal(argAfter(args, '--model'), model);
    assert.equal(argAfter(args, '--prompt'), '/do-implement ABC-123\nDelegated run: nobody is watching this session.\nAutopilot: needs fix: conflicts with main. Merge the default branch first.');
    assert.match(f.updates[0]![1], /^🛠️/);
  }
});

test('a waiting fix skips a newer draft head without launching an agent', async () => {
  const f = await reviewFakes({ ...reviewTask, kind: 'fix', fixReason: 'needs fix: verifier', skip: 'new-head' });
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'fix-new-head');
  assert.deepEqual(agentLaunches(f.argv), []);
  assert.deepEqual(f.updates, [['response', 'The PR has a newer commit. No fix launched.']]);
});

for (const [kind, settings, fixReason] of [
  ['review', reviewPool, undefined],
  ['fix', { ...reviewPool, reviews: false, fixes: true }, 'needs fix: verifier'],
] as const) {
  test(`a ${kind} refused for a working agent is queued again once idle, then launches once`, async () => {
    const f = await opened(settings);
    f.inbox.pr.fixReason = fixReason;
    let worktrees: unknown[] = [closeoutWorktree];
    const exec = f.deps.exec;
    f.deps.exec = async (file, args, timeout, options) => {
      if (args[0] === 'repo' && args[1] === 'show') return { stdout: repoInfo };
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listed(worktrees) };
      if (args[0] === 'agent' || args[0] === 'open' || (args[0] === 'worktree' && args[1] === 'set')) {
        f.argv.push(args);
        return { stdout: ok };
      }
      return exec(file, args, timeout, options);
    };

    // Idle watch queues the first job, then an agent starts before launch.
    await f.pass();
    f.agents.state = 'working';
    assert.equal(await handleJob(config, f.deps, await f.claim()), `${kind}-agent-working`);
    assert.deepEqual(agentLaunches(f.argv), []);

    // While busy, nothing new is queued.
    await f.pass();
    assert.equal(await poll(config, f.deps), false);

    // Once idle, the same commit is queued again and launches once.
    f.agents.state = 'done';
    await f.pass();
    assert.equal(await handleJob(config, f.deps, await f.claim()), `${kind}-launched`);
    assert.equal(agentLaunches(f.argv).length, 1);

    // A launched job is not queued again for the same commit.
    await f.pass();
    assert.equal(await poll(config, f.deps), false);
    assert.equal(agentLaunches(f.argv).length, 1);

    // On a new commit, another refusal such as a missing worktree is not retried.
    f.inbox.pr.sha = 'b'.repeat(40);
    await f.pass();
    worktrees = [];
    assert.equal(await handleJob(config, f.deps, await f.claim()), `${kind}-no-worktree`);
    worktrees = [closeoutWorktree];
    await f.pass();
    assert.equal(await poll(config, f.deps), false);
    assert.equal(agentLaunches(f.argv).length, 1);
  });
}

test('a review waiting on a busy worktree is logged once per wait across repeated polls', async () => {
  const f = await opened(reviewPool);
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout, options) => {
    if (args[0] === 'repo' && args[1] === 'show') return { stdout: repoInfo };
    if (args[0] === 'worktree' && args[1] === 'list') return { stdout: listed([closeoutWorktree]) };
    if (args[0] === 'agent' || args[0] === 'open' || (args[0] === 'worktree' && args[1] === 'set')) return { stdout: ok };
    return exec(file, args, timeout, options);
  };
  const waits = () => f.logs.filter((fields) => fields.outcome === 'review-waiting');

  // First busy wait: cached polls and re-reads log only once.
  f.agents.state = 'working';
  await f.pass();
  await watchJobs(config, f.deps);
  await f.pass();
  assert.deepEqual(waits(), [{ event: 'watch', session: 'session-1', outcome: 'review-waiting', head: f.inbox.pr.sha, reason: 'worktree-busy' }]);

  // Idle queues the review; an agent-working refusal starts a new wait, logged once.
  f.agents.state = 'done';
  await f.pass();
  f.agents.state = 'working';
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'review-agent-working');
  await watchJobs(config, f.deps);
  await f.pass();
  assert.equal(waits().length, 2);

  // Once the review launches, the review agent itself being busy does not log another wait.
  f.agents.state = 'done';
  await f.pass();
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'review-launched');
  f.agents.state = 'working';
  await f.pass();
  assert.equal(waits().length, 2);
});

test('a review waiting when Orca cannot show the worktree logs once with worktree-unknown', async () => {
  const f = await opened(reviewPool);
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout, options) => {
    if (args[1] === 'ps') throw new Error('exit 1');
    return exec(file, args, timeout, options);
  };
  await f.pass();
  await f.pass();
  assert.deepEqual(f.logs.filter((fields) => fields.outcome === 'review-waiting'), [
    { event: 'watch', session: 'session-1', outcome: 'review-waiting', head: f.inbox.pr.sha, reason: 'worktree-unknown' },
  ]);
});

test('a migrated v9 review without a stored key keeps manual guidance and lastError on a working-agent refusal', async () => {
  const f = await reviewFakes(reviewTask, [ok], undefined, [{ state: 'done' }, { state: 'working' }]);
  f.inbox.db.prepare("UPDATE jobs SET review_key = NULL WHERE kind = 'review'").run();
  let failedBody: string | undefined;
  const fetch = f.deps.fetch;
  f.deps.fetch = async (input, init) => {
    if (String(input).includes('/failed')) failedBody = typeof init?.body === 'string' ? init.body : undefined;
    return fetch(input, init);
  };
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'review-agent-working');
  assert.deepEqual(agentLaunches(f.argv), []);
  assert.deepEqual(f.updates, [['response', `An agent is working in the worktree for someone/abc-123-do-the-thing on Example Mac; nothing launched. ${reviewByHand}`]]);
  assert.equal(failedBody, undefined);
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError?.outcome, 'review-agent-working');
});

const sampleLeanSettings = {
  deniedMcpServers: [
    { serverName: 'claude.ai PostHog' },
    { serverName: 'claude.ai Fastmail' },
    { serverName: 'claude.ai Claude Docs' },
    { serverName: 'claude-in-chrome' },
  ],
};

const leanConfig: RunnerConfig = { ...config, leanSettings: sampleLeanSettings };
/** Orca's reply to a create: the new worktree's path and branch. */
const createdAt = (path: string, branch = goodTask.branchName) =>
  JSON.stringify({ ok: true, result: { worktree: { path, branch: `refs/heads/${branch}` } } });
const worktreeCreates = (argv: string[][]) => argv.filter((args) => args[0] === 'worktree' && args[1] === 'create');

/** A real git repo with one linked worktree at `branch`, returning paths to both and `<git-common-dir>/info/exclude`. */
function gitWorktreeFixture(branch = goodTask.branchName) {
  const root = mkdtempSync(join(tmpdir(), 'runner-lean-'));
  const repo = join(root, 'repo');
  const worktree = join(root, 'wt-1');
  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout;
  };
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', 'README.md');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', branch, worktree);
  const exclude = join(repo, '.git', 'info', 'exclude');
  const addWorktree = (name: string, nextBranch: string) => {
    const path = join(root, name);
    git(repo, 'worktree', 'add', '-q', '-b', nextBranch, path);
    return path;
  };
  return { root, repo, worktree, exclude, addWorktree, git };
}

/** Wires a fake Runner whose Orca points at `worktree` and whose `git` calls run for real, capturing file state at launch time. */
async function leanFakes(
  kind: 'review' | 'fix' | 'closeout' | 'reused-implement' | 'refine' | 'fresh-implement',
  worktreePath: string,
  excludePath?: string,
  launches?: (string | Error)[],
) {
  const wt = { ...matchingWorktree, path: worktreePath };
  const f = kind === 'review' ? await reviewFakes(reviewTask, [ok], [wt])
    : kind === 'fix' ? await reviewFakes({ ...reviewTask, kind: 'fix', fixReason: 'needs fix: verifier' }, [ok], [wt])
    : kind === 'closeout' ? await closeoutFakes(closeoutTask, [ok], [wt])
    : kind === 'reused-implement' ? await retryFakes({ worktrees: [wt] })
    : kind === 'refine' ? await retryFakes({ task: refineTask, worktrees: [wt] })
    : await retryFakes({ worktrees: [], launches: launches ?? [createdAt(worktreePath), ok] });
  const logs: Record<string, string | number>[] = [];
  f.deps.log = (fields) => { logs.push(fields); };
  const seenAtLaunch: { settings: string | null; exclude: string | null }[] = [];
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout, options) => {
    if (file === 'git') return execFileWith(file, args, timeout, options);
    if (args[0] === 'agent' && args[1] === 'launch') {
      const filePath = join(worktreePath, '.claude', 'settings.local.json');
      seenAtLaunch.push({
        settings: fs.existsSync(filePath) ? readFileSync(filePath, 'utf8') : null,
        exclude: excludePath && fs.existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : null,
      });
    }
    return exec(file, args, timeout, options);
  };
  return { ...f, logs, seenAtLaunch };
}

for (const [kind, expectedOutcome] of [
  ['review', 'review-launched'],
  ['fix', 'fix-launched'],
  ['closeout', 'closeout-launched'],
  ['reused-implement', 'launched'],
] as const) {
  test(`with leanSettings set, a ${kind} launch writes .claude/settings.local.json before orca agent launch and excludes it once`, async () => {
    const fixture = gitWorktreeFixture();
    const f = await leanFakes(kind, fixture.worktree, fixture.exclude);
    const leanConfig: RunnerConfig = { ...config, leanSettings: sampleLeanSettings };
    assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), expectedOutcome);
    assert.equal(f.seenAtLaunch.length, 1);
    assert.deepEqual(JSON.parse(f.seenAtLaunch[0]!.settings!), sampleLeanSettings);
    const excludeAtLaunch = f.seenAtLaunch[0]!.exclude!.split(/\r?\n/).filter((line) => line === '.claude/settings.local.json');
    assert.deepEqual(excludeAtLaunch, ['.claude/settings.local.json']);
    assert.equal(fixture.git(fixture.worktree, 'status', '--porcelain'), '');

    // A second worktree in the same repo writes its own file without duplicating the exclude line.
    const secondWorktree = fixture.addWorktree('wt-2', 'someone/abc-456-second');
    const second = await leanFakes('closeout', secondWorktree, fixture.exclude);
    assert.equal(await handleJob(leanConfig, second.deps, await second.claim()), 'closeout-launched');
    assert.deepEqual(JSON.parse(readFileSync(join(secondWorktree, '.claude', 'settings.local.json'), 'utf8')), sampleLeanSettings);
    const afterSecond = readFileSync(fixture.exclude, 'utf8').split(/\r?\n/).filter((line) => line === '.claude/settings.local.json');
    assert.deepEqual(afterSecond, ['.claude/settings.local.json']);
    assert.equal(fixture.git(secondWorktree, 'status', '--porcelain'), '');
  });
}

test('exclude update adds a separating newline when info/exclude lacks a trailing newline, and creates info/exclude when absent', async () => {
  const withoutNewline = gitWorktreeFixture();
  writeFileSync(withoutNewline.exclude, '# existing comment');
  const f1 = await leanFakes('review', withoutNewline.worktree, withoutNewline.exclude);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, f1.deps, await f1.claim()), 'review-launched');
  assert.equal(readFileSync(withoutNewline.exclude, 'utf8'), '# existing comment\n.claude/settings.local.json\n');
  assert.equal(withoutNewline.git(withoutNewline.worktree, 'status', '--porcelain'), '');

  const missingExclude = gitWorktreeFixture();
  fs.rmSync(missingExclude.exclude, { force: true });
  const f2 = await leanFakes('closeout', missingExclude.worktree, missingExclude.exclude);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, f2.deps, await f2.claim()), 'closeout-launched');
  assert.equal(readFileSync(missingExclude.exclude, 'utf8'), '.claude/settings.local.json\n');
  assert.equal(missingExclude.git(missingExclude.worktree, 'status', '--porcelain'), '');
});

test('an existing .claude/settings.local.json is left untouched', async () => {
  const fixture = gitWorktreeFixture();
  const settingsPath = join(fixture.worktree, '.claude', 'settings.local.json');
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, '{"keep":true}\n');
  const beforeExclude = readFileSync(fixture.exclude, 'utf8');
  const f = await leanFakes('review', fixture.worktree, fixture.exclude);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, f.deps, await f.claim()), 'review-launched');
  assert.equal(readFileSync(settingsPath, 'utf8'), '{"keep":true}\n');
  assert.equal(readFileSync(fixture.exclude, 'utf8'), beforeExclude);
  assert.ok(!f.logs.some((entry) => String(entry.outcome).startsWith('lean-settings-')));
});

test('with no leanSettings set, no file is written and the launch argv is unchanged', async () => {
  const fixture = gitWorktreeFixture();
  const beforeExclude = readFileSync(fixture.exclude, 'utf8');
  const f = await leanFakes('closeout', fixture.worktree, fixture.exclude);
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'closeout-launched');
  assert.equal(fs.existsSync(join(fixture.worktree, '.claude', 'settings.local.json')), false);
  assert.equal(readFileSync(fixture.exclude, 'utf8'), beforeExclude);
  assert.deepEqual(agentLaunches(f.argv), [['agent', 'launch', '--agent', 'claude',
    '--worktree', `path:${fixture.worktree}`, '--model', 'claude-opus-5-5', '--effort', 'high',
    '--prompt', '/do-closeout ABC-123\nDelegated run: nobody is watching this session.', '--json']]);
});

test('a refine launch keeps the single create call and writes nothing even with leanSettings set', async () => {
  const fixture = gitWorktreeFixture();
  const beforeExclude = readFileSync(fixture.exclude, 'utf8');
  const f = await leanFakes('refine', fixture.worktree, fixture.exclude);
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'launched');
  assert.equal(fs.existsSync(join(fixture.worktree, '.claude', 'settings.local.json')), false);
  assert.equal(readFileSync(fixture.exclude, 'utf8'), beforeExclude);
  assert.deepEqual(agentLaunches(f.argv), []);
  assert.deepEqual(worktreeCreates(f.argv), [['worktree', 'create', '--name', 'abc-123-do-the-thing', '--repo', 'path:/repos/repo',
    '--branch', goodTask.branchName, '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high',
    `--prompt=/do-refine ABC-123\n${attended}`, '--setup', 'skip', '--linear-issue', 'ABC-123', '--json']]);
});

const bareCreate = ['worktree', 'create', '--name', 'abc-123-do-the-thing', '--repo', 'path:/repos/repo',
  '--branch', goodTask.branchName, '--setup', 'run', '--linear-issue', 'ABC-123', '--json'];
const implementLaunch = (worktree: string) => ['agent', 'launch', '--agent', 'claude', '--worktree', `path:${worktree}`,
  '--model', 'claude-opus-5-5', '--effort', 'high',
  '--prompt', '/do-implement ABC-123\nDelegated run: nobody is watching this session.', '--json'];

test('with leanSettings set, a fresh implement launch creates the worktree without an agent, writes the file, then launches the agent', async () => {
  const fixture = gitWorktreeFixture();
  const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude);
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'launched');
  const calls = f.argv.filter((args) => args[0] === 'agent' || (args[0] === 'worktree' && args[1] === 'create'));
  assert.deepEqual(calls, [bareCreate, implementLaunch(fixture.worktree)]);
  assert.deepEqual(JSON.parse(f.seenAtLaunch[0]!.settings!), sampleLeanSettings);
  assert.equal(fixture.git(fixture.worktree, 'status', '--porcelain'), '');
  // The record, the thought, the watch and the rename are the single call's.
  assert.deepEqual(f.argv.at(-1), renamed(fixture.worktree, '🛠️ abc-123-do-the-thing'));
  assert.deepEqual(f.updates, [['thought', '🛠️ Started Claude Opus 5.5 in Orca on `someone/abc-123-do-the-thing`. Pinned.']]);
  assert.deepEqual(readWatches(f.deps)['session-1']?.launch, { repo: 'owner/repo', branch: goodTask.branchName });
  assert.equal(JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'].launched, true);
});

test('a split launch records the branch from the create reply', async () => {
  const fixture = gitWorktreeFixture();
  const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude, [createdAt(fixture.worktree, suffixed), ok]);
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'launched');
  assert.deepEqual(readWatches(f.deps)['session-1']?.launch, { repo: 'owner/repo', branch: suffixed });
});

test('with no leanSettings set, a fresh implement launch is the single create call', async () => {
  const f = await retryFakes({ worktrees: [] });
  assert.equal(await handleJob(config, f.deps, await f.claim()), 'launched');
  assert.deepEqual(agentLaunches(f.argv), []);
  assert.deepEqual(worktreeCreates(f.argv), [['worktree', 'create', '--name', 'abc-123-do-the-thing', '--repo', 'path:/repos/repo',
    '--branch', goodTask.branchName, '--agent', 'claude', '--model', 'claude-opus-5-5', '--effort', 'high',
    '--prompt=/do-implement ABC-123\nDelegated run: nobody is watching this session.', '--setup', 'run', '--linear-issue', 'ABC-123', '--json']]);
});

test('a failed agent launch after a successful create is refused with a retry message, and delegating again launches into the worktree', async () => {
  const fixture = gitWorktreeFixture();
  const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude, [createdAt(fixture.worktree), orcaError('agent_failed')]);
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'orca-agent_failed');
  assert.deepEqual(f.updates, [['error',
    "Orca couldn't start the agent (`agent_failed`). Check Orca on Example Mac. Fix it and delegate again to retry."]]);
  // A reclaim of this launch must not take the worktree as proof the agent started.
  assert.equal(JSON.parse(readFileSync(f.deps.launches, 'utf8'))['session-1'].reused, true);

  await f.inbox.delegate(2);
  const again = await retryFakes({ worktrees: [{ ...matchingWorktree, path: fixture.worktree }], shared: f.inbox });
  assert.equal(await handleJob(leanConfig, again.deps, await again.claim()), 'launched');
  assert.deepEqual(worktreeCreates(again.argv), []);
  assert.deepEqual(agentLaunches(again.argv), [implementLaunch(fixture.worktree)]);
});

test('a lost split-launch reply is replayed once by its id, never as a fresh launch', async () => {
  const fixture = gitWorktreeFixture();
  const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude, [createdAt(fixture.worktree), lostLaunch(), ok]);
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'launched');
  const first = implementLaunch(fixture.worktree);
  assert.deepEqual(agentLaunches(f.argv), [first, [...first, '--retry-launch', '1800000000000-0123456789abcdef0123456789abcdef']]);
  assert.equal(worktreeCreates(f.argv).length, 1);
});

test('a failed bare create launches no agent', async () => {
  const fixture = gitWorktreeFixture();
  const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude, [orcaError('worktree_conflict')]);
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'orca-worktree_conflict');
  assert.deepEqual(agentLaunches(f.argv), []);
});

test('the split launch gives its agent launch only the time the create left of the single call\'s allowance', async () => {
  const fixture = gitWorktreeFixture();
  const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude);
  let now = 1_800_000_000_000;
  f.deps.now = () => now;
  const timeouts: number[] = [];
  const exec = f.deps.exec;
  f.deps.exec = async (file, args, timeout, options) => {
    if (args[0] === 'agent' || args[1] === 'create') timeouts.push(timeout);
    if (args[1] === 'create') now += 30_000;
    return exec(file, args, timeout, options);
  };
  assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'launched');
  assert.deepEqual(timeouts, [120_000, 90_000]);
});

for (const [label, arrange] of [
  ['its Orca settings', (): unknown => ({ ...registeredRepo, hookSettings: { setupAgentStartupPolicy: 'wait-for-setup' } })],
  ['its orca.yaml', (): unknown => {
    const path = mkdtempSync(join(tmpdir(), 'runner-checkout-'));
    writeFileSync(join(path, 'orca.yaml'), 'scripts:\n  setup: ./scripts/setup\nsetupAgentStartupPolicy: wait-for-setup\n');
    return { ...registeredRepo, path };
  }],
] as const) {
  test(`a repo that holds the agent for setup in ${label} keeps the single create call, which is the only launch Orca holds`, async () => {
    const fixture = gitWorktreeFixture();
    const repo = arrange() as typeof registeredRepo;
    const f = await leanFakes('fresh-implement', fixture.worktree, fixture.exclude);
    const exec = f.deps.exec;
    f.deps.exec = async (file, args, timeout, options) => {
      if (args[0] === 'repo' && args[1] === 'list') { f.argv.push(args); return { stdout: repoList([repo]) }; }
      if (args[0] === 'repo' && args[1] === 'show') { f.argv.push(args); return { stdout: JSON.stringify({ ok: true, result: { repo: { id: 'repo-1', path: repo.path } } }) }; }
      return exec(file, args, timeout, options);
    };
    assert.equal(await handleJob(leanConfig, f.deps, await f.claim()), 'launched');
    assert.deepEqual(agentLaunches(f.argv), []);
    assert.ok(worktreeCreates(f.argv)[0]!.includes('--agent'));
    assert.equal(fs.existsSync(join(fixture.worktree, '.claude', 'settings.local.json')), false);
    assert.ok(f.logs.some((entry) => entry.outcome === 'lean-settings-skipped-setup-wait'));
  });
}

test('a write failure is logged and the launch still happens', async () => {
  const fixture = gitWorktreeFixture();
  // Blocking `.claude` with a regular file forces the settings write to fail.
  writeFileSync(join(fixture.worktree, '.claude'), 'not a directory');
  const f = await leanFakes('review', fixture.worktree, fixture.exclude);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, f.deps, await f.claim()), 'review-launched');
  assert.equal(agentLaunches(f.argv).length, 1);
  assert.ok(f.logs.some((entry) => entry.event === 'job' && entry.outcome === 'lean-settings-write-failed'));
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);

  // A missing worktree directory logs the write failure without creating the directory and still attempts launch.
  const gone = join(fixture.root, 'gone-worktree');
  const fGone = await leanFakes('closeout', gone);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, fGone.deps, await fGone.claim()), 'closeout-launched');
  assert.equal(fs.existsSync(gone), false);
  assert.equal(agentLaunches(fGone.argv).length, 1);
  assert.ok(fGone.logs.some((entry) => entry.event === 'job' && entry.outcome === 'lean-settings-write-failed'));
  assert.equal(JSON.parse(readFileSync(fGone.deps.status, 'utf8')).lastError, null);
});

test('a symlinked .claude directory is rejected without writing outside the worktree', async () => {
  const fixture = gitWorktreeFixture();
  const outside = mkdtempSync(join(tmpdir(), 'runner-outside-'));
  symlinkSync(outside, join(fixture.worktree, '.claude'));
  const beforeExclude = readFileSync(fixture.exclude, 'utf8');
  const f = await leanFakes('review', fixture.worktree, fixture.exclude);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, f.deps, await f.claim()), 'review-launched');
  assert.equal(agentLaunches(f.argv).length, 1);
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(readFileSync(fixture.exclude, 'utf8'), beforeExclude);
  assert.ok(f.logs.some((entry) => entry.event === 'job' && entry.outcome === 'lean-settings-write-failed'));
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);

  // A dangling symlink is also rejected without creating the target outside the worktree.
  const second = fixture.addWorktree('wt-dangling', 'someone/abc-456-dangling');
  symlinkSync(join(outside, 'missing-dir'), join(second, '.claude'));
  const fDangling = await leanFakes('closeout', second, fixture.exclude);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, fDangling.deps, await fDangling.claim()), 'closeout-launched');
  assert.equal(agentLaunches(fDangling.argv).length, 1);
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(readFileSync(fixture.exclude, 'utf8'), beforeExclude);
  assert.ok(fDangling.logs.some((entry) => entry.event === 'job' && entry.outcome === 'lean-settings-write-failed'));
  assert.equal(JSON.parse(readFileSync(fDangling.deps.status, 'utf8')).lastError, null);
});

test('an exclude update failure is logged and the launch still happens', async () => {
  // A plain directory (not a git worktree) lets the file write succeed while `git rev-parse --git-common-dir` fails.
  const nonGitDir = mkdtempSync(join(tmpdir(), 'runner-nongit-'));
  const f = await leanFakes('fix', nonGitDir);
  assert.equal(await handleJob({ ...config, leanSettings: sampleLeanSettings }, f.deps, await f.claim()), 'fix-launched');
  assert.equal(agentLaunches(f.argv).length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(nonGitDir, '.claude', 'settings.local.json'), 'utf8')), sampleLeanSettings);
  assert.ok(f.logs.some((entry) => entry.event === 'job' && entry.outcome === 'lean-settings-exclude-failed'));
  assert.equal(JSON.parse(readFileSync(f.deps.status, 'utf8')).lastError, null);
});
