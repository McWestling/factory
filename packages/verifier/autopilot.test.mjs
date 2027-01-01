import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from './autopilot.mjs';

const pass = { verifier: ['completed', 'success'], review: 'success', run: 'completed' };

// A fake GitHub. `pr` is what reads return; `checks` sets the head's results.
function fixture(overrides = {}, checks = {}) {
  const pr = { number: 1, node_id: 'PR', draft: true, title: 'Fix',
    labels: [], head: { sha: 'head', ref: 'fix', repo: { full_name: 'example/repo' } },
    base: { ref: 'main' }, mergeable: true, ...overrides };
  const { verifier, review, run } = { ...pass, ...checks };
  const writes = [];
  const request = async (path, body, method) => {
    if (body || method) {
      writes.push({ path, body, method });
      if (body?.query?.includes('markPullRequestReadyForReview')) pr.draft = false;
      if (body?.labels) pr.labels = body.labels.map(name => ({ name }));
      return method === 'PUT' ? { merged: true, sha: 'merged' } : {};
    }
    if (path === '/repos/example/repo') return { default_branch: 'main' };
    if (path.includes('/pulls/')) return { ...pr };
    if (path.includes('/events?')) return [{ event: 'ready_for_review', actor: { login: 'github-actions[bot]' } }];
    if (path.includes('/check-runs')) return { check_runs: verifier ?
      [{ name: 'verifier', status: verifier[0], conclusion: verifier[1] }] : [] };
    if (path.includes('/actions/runs?head_sha=head')) return { workflow_runs: [
      { name: 'deploy', status: 'in_progress' }, { name: 'factory-verifier', status: run }] };
    if (path.endsWith('/status')) return { statuses: review ? [{ context: 'review', state: review }] : [] };
    throw Error(path);
  };
  return { pr, writes, request, event: { pull_request: pr }, eventName: 'pull_request_target',
    repo: 'example/repo', number: 1, sleep: async () => {} };
}
const autopilot = f => f.writes.find(w => w.body?.context === 'autopilot')?.body;
const mutation = (f, name) => f.writes.some(w => w.body?.query?.includes(name));
const unlabeled = f => f.writes.some(w => w.method === 'DELETE' && w.path.endsWith('/labels/ready-to-merge'));
const readyLabeled = { draft: false, labels: [{ name: 'ready-to-merge' }] };

test('draft with green verifier, review success and no conflict is marked ready', async () => {
  const f = fixture();
  await run(f);
  assert.ok(mutation(f, 'markPullRequestReadyForReview'));
  assert.ok(f.writes.some(w => w.body?.labels?.includes('ready-to-merge')));
  assert.deepEqual(autopilot(f), { state: 'success', context: 'autopilot', description: 'ready to merge' });
});

for (const [name, overrides, checks, state, description] of [
  ['verifier running', {}, { verifier: ['in_progress', null] }, 'pending', 'waiting on: verifier'],
  ['no review yet', {}, { review: null }, 'pending', 'waiting on: review'],
  ['review pending', {}, { review: 'pending' }, 'pending', 'waiting on: review'],
  ['unknown mergeability', { mergeable: null }, {}, 'pending', 'waiting on: mergeability'],
  ['verifier failed', {}, { verifier: ['completed', 'failure'] }, 'failure', 'needs fix: verifier'],
  ['review failed', {}, { review: 'failure' }, 'failure', 'needs fix: review'],
  ['review errored', {}, { review: 'error' }, 'failure', 'needs fix: review'],
  ['conflict', { mergeable: false }, {}, 'failure', 'needs fix: conflicts with main'],
  ['opt out', { labels: [{ name: 'no-autopilot' }] }, {}, 'success', 'skipped: no-autopilot'],
]) test('draft stays a draft: ' + name, async () => {
  const f = fixture(overrides, checks);
  await run(f);
  assert.equal(autopilot(f).state, state);
  assert.equal(autopilot(f).description, description);
  assert.ok(!mutation(f, 'markPullRequestReadyForReview'));
});

test('a review check run never stands in for the review status', async () => {
  const f = fixture({}, { review: null }); const original = f.request;
  f.request = async (path, body, method) => path.includes('/check-runs') ? { check_runs: [
    { name: 'verifier', status: 'completed', conclusion: 'success' },
    { name: 'review', status: 'completed', conclusion: 'success' }] } : original(path, body, method);
  await run(f);
  assert.equal(autopilot(f).description, 'waiting on: review');
});

for (const [name, checks, state, description] of [
  ['new commit', { verifier: null, review: null }, 'pending', 'waiting on: verifier, review'],
  ['verifier re-run', { verifier: ['queued', null] }, 'pending', 'waiting on: verifier'],
  ['verifier failed', { verifier: ['completed', 'failure'] }, 'failure', 'needs fix: verifier'],
  ['review not success', { review: 'failure' }, 'failure', 'needs fix: review'],
]) test('ready PR returns to draft: ' + name, async () => {
  const f = fixture(readyLabeled, checks);
  await run(f);
  assert.ok(mutation(f, 'convertPullRequestToDraft'));
  assert.ok(unlabeled(f));
  assert.equal(autopilot(f).state, state);
  assert.equal(autopilot(f).description, description);
});

test('ready PR returns to draft: conflict', async () => {
  const f = fixture({ ...readyLabeled, mergeable: false });
  await run(f);
  assert.ok(mutation(f, 'convertPullRequestToDraft'));
  assert.ok(unlabeled(f));
  assert.equal(autopilot(f).description, 'needs fix: conflicts with main');
});

for (const [name, overrides, checks] of [
  ['still passing', readyLabeled, {}],
  ['mergeability unknown', { ...readyLabeled, mergeable: null }, {}],
  ['marked ready by a person', { draft: false }, { verifier: ['completed', 'failure'] }],
  ['marked ready by a person, conflicting', { draft: false, mergeable: false }, {}],
]) test('ready PR left alone: ' + name, async () => {
  const f = fixture(overrides, checks);
  await run(f);
  assert.deepEqual(f.writes, []);
});

test('push to main re-drafts a labeled ready PR once GitHub reports a conflict', async () => {
  const f = fixture({ ...readyLabeled, mergeable: null });
  f.eventName = 'push'; f.event = { ref: 'refs/heads/main', after: 'main2' };
  let reads = 0; const original = f.request;
  f.request = async (path, body, method) => {
    if (path.endsWith('/pulls/1') && ++reads === 3) f.pr.mergeable = false;
    return original(path, body, method);
  };
  await run(f);
  assert.ok(mutation(f, 'convertPullRequestToDraft'));
  assert.ok(unlabeled(f));
  assert.deepEqual(autopilot(f), { state: 'failure', context: 'autopilot', description: 'needs fix: conflicts with main' });
});

test('push to main leaves a clean ready PR that is only behind, and re-runs nothing', async () => {
  const f = fixture(readyLabeled);
  f.eventName = 'push'; f.event = { ref: 'refs/heads/main', after: 'main2' };
  await run(f);
  assert.deepEqual(f.writes, []);
});

for (const overrides of [
  { head: { sha: 'head', repo: { full_name: 'fork/repo' } } },
  { base: { ref: 'release' } },
  { state: 'closed' },
]) test('nonqualifying PR untouched ' + JSON.stringify(overrides), async () => {
  const f = fixture(overrides); await run(f); assert.deepEqual(f.writes, []);
});

test('stale head events do nothing', async () => {
  const f = fixture(readyLabeled, { verifier: ['completed', 'failure'] });
  f.eventName = 'check_run'; f.event = { check_run: { head_sha: 'old' } };
  await run(f); assert.deepEqual(f.writes, []);
});

test('a push that lands mid-run stops the mutation', async () => {
  const f = fixture(); let reads = 0; const original = f.request;
  f.request = async (path, body, method) => path.endsWith('/pulls/1') && ++reads === 2 ?
    { ...f.pr, head: { ...f.pr.head, sha: 'newer' } } : original(path, body, method);
  await run(f); assert.deepEqual(f.writes, []);
});

const rerunStarted = { action: 'in_progress', workflow_run: { name: 'factory-verifier', status: 'in_progress', head_sha: 'head' } };

test('a factory-verifier re-run on the head re-drafts a labeled ready PR', async () => {
  const f = fixture(readyLabeled, { run: 'in_progress' });
  f.eventName = 'workflow_run'; f.event = rerunStarted;
  await run(f);
  assert.ok(mutation(f, 'convertPullRequestToDraft'));
  assert.ok(unlabeled(f));
  assert.equal(autopilot(f).description, 'waiting on: verifier');
});

test('a late re-run start event after the re-run finished leaves the PR ready', async () => {
  const f = fixture(readyLabeled);
  f.eventName = 'workflow_run'; f.event = rerunStarted;
  await run(f);
  assert.deepEqual(f.writes, []);
});

test('an unrelated event during a re-run keeps the draft waiting despite the old green verifier', async () => {
  const f = fixture({}, { run: 'queued' });
  f.event.action = 'edited';
  await run(f);
  assert.equal(autopilot(f).description, 'waiting on: verifier');
  assert.ok(!mutation(f, 'markPullRequestReadyForReview'));
});

test('other workflows running leave a labeled ready PR alone', async () => {
  const f = fixture(readyLabeled);
  f.eventName = 'workflow_run';
  f.event = { action: 'in_progress', workflow_run: { name: 'deploy', status: 'in_progress', head_sha: 'head' } };
  await run(f);
  assert.deepEqual(f.writes, []);
});

for (const [name, change, writes] of [
  ['ready-to-merge removed', pr => { pr.labels = []; }, []],
  ['no-autopilot added', pr => { pr.labels = [...pr.labels, { name: 'no-autopilot' }]; },
    [{ state: 'success', context: 'autopilot', description: 'skipped: no-autopilot' }]],
]) test('push path never re-drafts when ' + name + ' while it polls', async () => {
  const f = fixture({ ...readyLabeled, mergeable: null });
  f.eventName = 'push'; f.event = { ref: 'refs/heads/main', after: 'main2' };
  let reads = 0; const original = f.request;
  f.request = async (path, body, method) => {
    if (path.endsWith('/pulls/1') && ++reads === 2) { f.pr.mergeable = false; change(f.pr); }
    return original(path, body, method);
  };
  await run(f);
  assert.deepEqual(f.writes.map(w => w.body), writes);
});

test('a label change just before the write stops the re-draft', async () => {
  const f = fixture({ ...readyLabeled, mergeable: false }); let reads = 0; const original = f.request;
  f.request = async (path, body, method) => path.endsWith('/pulls/1') && ++reads === 2 ?
    { ...f.pr, labels: [] } : original(path, body, method);
  await run(f); assert.deepEqual(f.writes, []);
});

const low = '✅ **Low risk:** Easy to revert.';
test('opt-in marks ready, labels, squash-merges the checked head and dispatches main verification', async () => {
  const f = fixture({ body: low });
  await run({ ...f, merge: 'true' });
  assert.ok(mutation(f, 'markPullRequestReadyForReview'));
  assert.deepEqual(f.writes.slice(-4), [
    { path: '/repos/example/repo/issues/1/labels', body: { labels: ['ready-to-merge'] }, method: undefined },
    { path: '/repos/example/repo/pulls/1/merge', body: { sha: 'head', merge_method: 'squash' }, method: 'PUT' },
    { path: '/repos/example/repo/actions/workflows/factory-verifier.yml/dispatches',
      body: { ref: 'main', inputs: { after: 'merged' } }, method: undefined },
    { path: '/repos/example/repo/actions/workflows/autopilot.yml/dispatches',
      body: { ref: 'main' }, method: undefined },
  ]);
});

for (const [name, body] of [
  ['missing', null], ['needs attention', '⚠️ **Needs you:** deploy'],
  ['repeated', low + '\r\n' + low], ['section', '👉 **Needs you:**\n' + low],
  ['unreadable', ' ✅ **Low risk:** typo'],
]) test(name + ' rating waits for the maintainer without blocking readiness', async () => {
  const f = fixture({ body });
  await run({ ...f, merge: 'true' });
  assert.ok(mutation(f, 'markPullRequestReadyForReview'));
  assert.ok(!f.writes.some(w => w.method === 'PUT'));
});

test('editing a labeled ready PR to low risk merges without marking ready again', async () => {
  const f = fixture({ ...readyLabeled, body: low });
  f.event.action = 'edited';
  await run({ ...f, merge: 'true' });
  assert.equal(f.writes[0].method, 'PUT');
});

test('a later manual ready event overrides the label and earlier bot event', async () => {
  const f = fixture({ ...readyLabeled, body: low });
  const original = f.request;
  f.request = async (path, ...args) => {
    if (path.endsWith('&page=1')) return Array(100).fill({ event: 'ready_for_review', actor: { login: 'github-actions[bot]' } });
    if (path.endsWith('&page=2')) return [{ event: 'ready_for_review', actor: { login: 'maintainer' } }];
    return original(path, ...args);
  };
  await run({ ...f, merge: 'true' });
  assert.deepEqual(f.writes, []);
});

test('only literal true and an eligible Autopilot PR can merge', async () => {
  for (const [merge, overrides] of [
    [undefined, {}], ['TRUE', {}], ['true', { draft: false, labels: [] }],
    ['true', { labels: [...readyLabeled.labels, { name: 'no-autopilot' }] }],
    ['true', { mergeable: null }], ['true', { body: '⚠️ **Needs you:** check' }],
  ]) {
    const f = fixture({ ...readyLabeled, body: low, ...overrides });
    await run({ ...f, merge });
    assert.ok(!f.writes.some(w => w.method === 'PUT' || w.body?.query));
  }
});

test('a merge refusal leaves the PR ready without dispatching verification', async () => {
  const f = fixture({ body: low });
  const original = f.request;
  f.request = async (...args) => {
    if (args[2] === 'PUT') throw Object.assign(Error('refused'), { status: 405 });
    return original(...args);
  };
  await run({ ...f, merge: 'true' });
  assert.equal(f.pr.draft, false);
  assert.deepEqual(f.pr.labels, readyLabeled.labels);
  assert.ok(!f.writes.some(w => w.path.endsWith('/dispatches')));
});

test('failed verification dispatch retries independently and identifies the unverified commit', async () => {
  const f = fixture({ body: low });
  let attempts = 0;
  const original = f.request;
  f.request = async (path, ...args) => {
    if (path.endsWith('factory-verifier.yml/dispatches')) {
      attempts++;
      throw Error('422');
    }
    return original(path, ...args);
  };
  await assert.rejects(run({ ...f, merge: 'true' }), /merged.*main was not verified.*422/);
  assert.equal(attempts, 3);
  assert.equal(f.writes.filter(w => w.method === 'PUT').length, 1);
  assert.ok(f.writes.some(w => w.path.endsWith('autopilot.yml/dispatches')));
});

test('explicit Autopilot dispatch rechecks conflicts', async () => {
  const f = fixture({ ...readyLabeled, mergeable: null });
  f.eventName = 'workflow_dispatch'; f.event = {};
  f.sleep = async () => { f.pr.mergeable = false; };
  await run(f);
  assert.ok(mutation(f, 'convertPullRequestToDraft'));
  assert.ok(unlabeled(f));
});

test('a maintainer edit during labeling stops the merge', async () => {
  const f = fixture({ body: low });
  const original = f.request;
  f.request = async (...args) => {
    const response = await original(...args);
    if (args[1]?.labels) f.pr.body = '⚠️ **Needs you:** deploy';
    return response;
  };
  await run({ ...f, merge: 'true' });
  assert.equal(f.pr.draft, false);
  assert.ok(!f.writes.some(w => w.method === 'PUT'));
});

// Cloud Inbox runs the same rules on a timer, so an unchanged status must not be rewritten.
for (const [name, overrides, state, description] of [
  ['waiting', {}, 'pending', 'waiting on: review'],
  ['opted out', { labels: [{ name: 'no-autopilot' }] }, 'success', 'skipped: no-autopilot'],
]) test('changesOnly leaves an unchanged status alone: ' + name, async () => {
  const f = fixture(overrides, { review: null }); const original = f.request;
  let current = [{ context: 'autopilot', state, description }];
  f.request = async (path, body, method) => !body && path.endsWith('/status') ? { statuses: current } : original(path, body, method);
  await run({ ...f, changesOnly: true });
  assert.deepEqual(f.writes, []);
  current = [{ context: 'autopilot', state, description: 'something older' }];
  await run({ ...f, changesOnly: true });
  assert.equal(autopilot(f).description, description);
  await run(f);
  assert.equal(f.writes.filter(w => w.body?.context === 'autopilot').length, 2, 'the Actions version still writes every time');
});

test('the rules load where Node built-ins and process are missing, as in a Worker', async () => {
  const source = (await import('node:fs')).readFileSync(new URL('./autopilot.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^import /m);
  assert.doesNotMatch(source, /(?<!globalThis\.|`)\bprocess\b/);
});
