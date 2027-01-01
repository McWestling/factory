import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AppAuth, type Config, type Storage } from './auth.ts';
import { handlePage } from './page.ts';
import { JobQueue, LABELS, type Sql } from './queue.ts';
import { handleRunner, handleWebhook } from './routes.ts';
import type { PoolSettings } from '../settings.ts';

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as Record<string, any>;

const ORIGIN = 'https://cloud-inbox.example';
const ORG = 'org-example';
const WEBHOOK_SECRET = 'webhook-secret-example';
const BEARER = 'b'.repeat(32);
const OTHER_BEARER = 'o'.repeat(32);
const config: Config = {
  orgId: ORG,
  adminSecret: 'a'.repeat(32),
  app: { clientId: 'client-example', clientSecret: 'client-secret-example', webhookSecret: WEBHOOK_SECRET },
  machines: { 'example-machine': BEARER, 'other-machine': OTHER_BEARER },
};
const WORKOS: Config = {
  ...config,
  workos: { apiKey: 'sk_example', clientId: 'client_example', owners: ['user_example'], sessionSecret: 's'.repeat(32) },
};
const OWNER = `Basic ${btoa(`owner:${config.adminSecret}`)}`;
const SETTINGS: PoolSettings = {
  allowedCreatorIds: ['user-example'],
  models: { Opus: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' } },
  levels: { light: ['Opus'], standard: ['Opus'], deep: ['Opus'] },
  skill: 'do-implement',
};

type FakePr = {
  url: string;
  repo: string;
  branch: string;
  sha: string;
  draft: boolean;
  state: string;
  merged: boolean;
  body?: string | null;
  run?: { status: string; conclusion: string | null };
  autopilot?: { state: string; description: string | null };
  reviewState?: string;
};

type FakeIssue = {
  identifier: string;
  title: string;
  url: string;
  labelIds: string[];
  attachments: string[];
};

const signed = (body: string) => createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');

function harness(settings: PoolSettings | null = SETTINGS, githubToken: string | undefined = 'github-example') {
  const db = new DatabaseSync(':memory:');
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

  const makeIssue = (n: number): FakeIssue => ({
    identifier: `ABC-${n}`,
    title: `Task ${n}`,
    url: `https://linear.app/example/issue/ABC-${n}`,
    labelIds: [],
    attachments: [],
  });
  const world = {
    issues: Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`issue-${n}`, makeIssue(n)])) as Record<string, FakeIssue>,
    labels: { 'label-wayfinder': 'wayfinder:research' } as Record<string, string>,
    sessions: {} as Record<string, { status: string; links: string[] }>,
    prs: new Map<string, FakePr>(),
    linearDown: false,
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.github.com/repos/')) {
      const rest = url.slice('https://api.github.com/repos/'.length);
      for (const pr of world.prs.values()) {
        const number = pr.url.split('/').pop()!;
        if (rest === `${pr.repo}/pulls/${number}`) {
          return Response.json({
            html_url: pr.url, draft: pr.draft, state: pr.state, merged: pr.merged, body: pr.body ?? null,
            base: { repo: { full_name: pr.repo } }, head: { ref: pr.branch, sha: pr.sha, repo: { full_name: pr.repo } },
          });
        }
        if (rest === `${pr.repo}/actions/workflows/factory-verifier.yml/runs?head_sha=${pr.sha}&event=pull_request&per_page=1`) {
          return Response.json({ workflow_runs: pr.run ? [pr.run] : [] });
        }
        if (rest === `${pr.repo}/commits/${pr.sha}/status?per_page=100`) {
          const statuses = [
            ...(pr.reviewState !== undefined ? [{ context: 'review', state: pr.reviewState }] : []),
            ...(pr.autopilot ? [{ context: 'autopilot', ...pr.autopilot }] : []),
          ];
          return Response.json({ statuses });
        }
      }
      return new Response(null, { status: 404 });
    }
    const { query, variables } = JSON.parse(String(init?.body));
    if (query === LABELS) {
      const issue = world.issues[variables.issue]!;
      return Response.json({ data: { issue: { labels: { nodes: issue.labelIds.map((id) => ({ name: world.labels[id] })) } } } });
    }
    if (world.linearDown) return new Response(null, { status: 503 });
    if (query.includes('agentActivityCreate')) return Response.json({ data: { agentActivityCreate: { success: true } } });
    if (query.includes('users(')) {
      return Response.json({ data: { users: { nodes: [{ id: 'user-example', name: 'Example Person', email: 'person@example.com', active: true, app: false }] } } });
    }
    if (query.includes('issues(') && variables.filter?.id?.in) {
      const wanted = new Set<string>(variables.filter.id.in);
      const nodes = Object.entries(world.issues).filter(([id]) => wanted.has(id))
        .map(([id, { identifier, title, url: issueUrl }]) => ({ id, identifier, title, url: issueUrl }));
      return Response.json({ data: { issues: { nodes } } });
    }
    if (query.includes('agentSessionCreateOnIssue')) {
      const id = `session-created-${Object.keys(world.sessions).length + 1}`;
      world.sessions[id] = { status: 'pending', links: [] };
      return Response.json({ data: { agentSessionCreateOnIssue: { success: true, agentSession: { id } } } });
    }
    const issue = world.issues[variables.issue]!;
    const session = (world.sessions[variables.session] ??= { status: 'active', links: [] });
    if (query.includes('agentSessionUpdate')) {
      session.links.push(variables.url);
      return Response.json({ data: { agentSessionUpdate: { success: true } } });
    }
    if (query.includes('issueLabels')) {
      return Response.json({
        data: {
          issue: { delegate: { id: 'app-user-example' }, state: { type: 'unstarted' }, team: { id: 'team-1', states: { nodes: [] } }, labels: { nodes: [] } },
          agentSession: { creator: { id: 'user-example' } },
          issueLabels: { nodes: [] },
        },
      });
    }
    if (query.includes('issueUpdate')) return Response.json({ data: { issueUpdate: { success: true } } });
    if (query.includes('attachments')) {
      return Response.json({ data: { issue: { state: { type: 'started' }, attachments: { nodes: issue.attachments.map((u) => ({ url: u })) } }, agentSession: { status: session.status } } });
    }
    throw new Error(`unexpected query: ${query}`);
  };

  const auth = new AppAuth(storage, config.app, ORG, fetchFn, () => clock.now);
  let queue = new JobQueue(sql, auth, () => {}, fetchFn, () => clock.now, githubToken);
  if (settings) void queue.saveSettings(settings);
  const restart = () => { queue = new JobQueue(sql, auth, () => {}, fetchFn, () => clock.now, githubToken); };

  const send = (payload: Record<string, any>) => {
    const body = JSON.stringify({ ...payload, webhookTimestamp: clock.now });
    return handleWebhook(new Request(`${ORIGIN}/webhook`, {
      method: 'POST', body, headers: { 'Linear-Signature': signed(body) },
    }), config, queue, clock.now);
  };
  const created = async (sessionId: string, issueId: string) => {
    const payload = fixture('created');
    payload.agentSession.id = sessionId;
    payload.agentSession.issueId = payload.agentSession.issue.id = issueId;
    payload.agentSession.createdAt = new Date(clock.now).toISOString();
    assert.equal((await send(payload)).status, 200);
    await queue.deliver();
  };
  const runner = (method: string, path: string, bearer = BEARER, body?: unknown) =>
    handleRunner(new Request(`${ORIGIN}${path}`, {
      method, headers: { Authorization: `Bearer ${bearer}` },
      body: body === undefined ? (method === 'POST' && path.startsWith('/jobs/claim') ? '{}' : undefined) : JSON.stringify(body),
    }), config, queue);
  const claim = async (kinds = 'delegation', bearer = BEARER) => {
    const res = await runner('POST', `/jobs/claim?kinds=${kinds}`, bearer);
    await queue.deliver();
    return res.status === 204 ? undefined : await res.json() as { issueId: string; sessionId: string; claimId: string };
  };
  const openPr = async (sessionId: string, issueId: string, pr: FakePr, watch = true, bearer = BEARER) => {
    await created(sessionId, issueId);
    const claimed = await claim('delegation', bearer);
    assert.equal(claimed?.sessionId, sessionId);
    assert.equal((await runner('POST', `/jobs/${sessionId}/launched?claimId=${claimed.claimId}`, bearer, { repo: pr.repo, branch: pr.branch })).status, 204);
    world.prs.set(pr.url, pr);
    world.issues[issueId]!.attachments.push(pr.url);
    assert.equal((await runner('POST', `/jobs/${sessionId}/pull-request?claimId=${claimed.claimId}`, bearer)).status, 200);
    await queue.deliver();
    if (watch) {
      clock.now += 2 * 60_000;
      assert.equal((await runner('GET', `/jobs/${sessionId}/watch?claimId=${claimed.claimId}&idle=true`, bearer)).status, 200);
      await queue.deliver();
    }
    return claimed.claimId;
  };
  const page = (cfg: Config = config, headers: Record<string, string> = { Authorization: OWNER }) =>
    handlePage(new Request(`${ORIGIN}/`, { headers }), cfg, queue, undefined, clock.now);

  return { clock, world, get queue() { return queue; }, restart, created, runner, claim, openPr, page };
}

/** Pulls one group's `<section>` markup from the rendered owner page. */
function groupHtml(html: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<section[^>]*>\\s*<h2[^>]*>${escaped}</h2>([\\s\\S]*?)</section>`));
  assert.ok(match, `missing section "${heading}"`);
  return match[1]!;
}

test('the signed-in owner page shows four empty groups above Pool settings, and signed-out requests see none of it', async () => {
  const h = harness();
  const res = await h.page();
  assert.equal(res.status, 200);
  const html = await res.text();

  const headings = ['Needs you', 'Running', 'Up next', 'Waiting', 'Pool settings'];
  const positions = headings.map((heading) => html.indexOf(`>${heading}</h2>`));
  assert.ok(positions.every((pos) => pos > -1), `expected headings ${headings.join(', ')}`);
  for (let i = 1; i < positions.length; i++) {
    assert.ok(positions[i - 1]! < positions[i]!, `${headings[i - 1]} should come before ${headings[i]}`);
  }
  for (const heading of ['Needs you', 'Running', 'Up next', 'Waiting']) {
    assert.match(groupHtml(html, heading), /Nothing /);
  }

  const basicOut = await h.page(config, {});
  assert.equal(basicOut.status, 401);
  assert.doesNotMatch(await basicOut.text(), /Needs you|Running|Up next|Waiting/);

  const workosOut = await h.page(WORKOS, {});
  assert.equal(workosOut.status, 200);
  assert.doesNotMatch(await workosOut.text(), /Needs you|Running|Up next|Waiting/);
});

test('places a ready PR, a claimed Job, two queued Jobs in start order, and a PR waiting on checks in the right groups', async () => {
  const h = harness();
  // Issue 1: ready PR (draft: false) -> Needs you.
  await h.openPr('session-ready', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/10', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: false, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'success' }, reviewState: 'success',
    autopilot: { state: 'success', description: 'ready to merge' },
  });
  // Issue 2: draft PR waiting on checks -> Waiting.
  await h.openPr('session-checks', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/11', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false,
    run: { status: 'in_progress', conclusion: null },
  });
  // Issue 3: claimed delegation job on other-machine -> Running.
  await h.created('session-running', 'issue-3');
  assert.ok(await h.claim('delegation', OTHER_BEARER));
  // Issues 4 & 5: two queued delegation jobs in FIFO order -> Up next.
  await h.created('session-q1', 'issue-4');
  await h.created('session-q2', 'issue-5');

  const html = await (await h.page()).text();

  const needsYou = groupHtml(html, 'Needs you');
  assert.match(needsYou, /href="https:\/\/linear\.app\/example\/issue\/ABC-1">ABC-1<\/a>/);
  assert.match(needsYou, /href="https:\/\/github\.com\/owner\/repo\/pull\/10">owner\/repo#10<\/a>/);
  assert.match(needsYou, /Ready for you to merge/);

  const running = groupHtml(html, 'Running');
  assert.match(running, /href="https:\/\/linear\.app\/example\/issue\/ABC-3">ABC-3<\/a>/);
  assert.match(running, /Delegation/);
  assert.match(running, /other-machine/);
  assert.match(running, /Delegation · Running on other-machine/);

  const upNext = groupHtml(html, 'Up next');
  assert.match(upNext, /href="https:\/\/linear\.app\/example\/issue\/ABC-4">ABC-4<\/a>/);
  assert.match(upNext, /href="https:\/\/linear\.app\/example\/issue\/ABC-5">ABC-5<\/a>/);
  assert.ok(upNext.indexOf('ABC-4') < upNext.indexOf('ABC-5'), 'queued jobs appear in start order');
  assert.match(upNext, /Waiting for a machine to claim/);

  const waiting = groupHtml(html, 'Waiting');
  assert.match(waiting, /href="https:\/\/linear\.app\/example\/issue\/ABC-2">ABC-2<\/a>/);
  assert.match(waiting, /href="https:\/\/github\.com\/owner\/repo\/pull\/11">owner\/repo#11<\/a>/);
  assert.match(waiting, /Waiting for checks/);

  // Signed-out requests see none of the populated items.
  for (const res of [await h.page(config, {}), await h.page(WORKOS, {})]) {
    const body = await res.text();
    assert.doesNotMatch(body, /ABC-1|ABC-2|ABC-3|ABC-4|ABC-5|owner\/repo#10|owner\/repo#11|other-machine/);
  }
});

test('draft PRs with a Needs you line go to Needs you, while prose mentions and other draft PRs stay in Waiting with what they wait on', async () => {
  const h = harness({ ...SETTINGS, reviews: false, fixes: false });
  // Issue 1: draft PR with a `👉 **Needs you:**` line -> Needs you.
  await h.openPr('session-1', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/21', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: true, state: 'open', merged: false, body: '✅ **Ready**\n\n👉 **Needs you:**\n1. Pick an option.',
    run: { status: 'in_progress', conclusion: null },
  });
  // Issue 2: draft PR with a `⚠️ **Needs you:**` Merge Danger line -> Needs you.
  await h.openPr('session-2', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/22', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false, body: '## Merge Danger\n\n⚠️ **Needs you:** deploys a new Worker.',
    run: { status: 'completed', conclusion: 'success' },
  });
  // Issue 3: draft PR mentioning `**Needs you:**` inline in prose, green verifier, not reviewed -> Waiting for review.
  await h.openPr('session-3', 'issue-3', {
    url: 'https://github.com/owner/repo/pull/23', repo: 'owner/repo', branch: 'abc-3', sha: '3'.repeat(40),
    draft: true, state: 'open', merged: false, body: 'Shows PRs that carry a `**Needs you:**` line.',
    run: { status: 'completed', conclusion: 'success' },
  });
  // Issue 4: draft PR with Autopilot conflict failure -> Waiting for a fix (conflicts with main).
  await h.openPr('session-4', 'issue-4', {
    url: 'https://github.com/owner/repo/pull/24', repo: 'owner/repo', branch: 'abc-4', sha: '4'.repeat(40),
    draft: true, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'success' },
    autopilot: { state: 'failure', description: 'needs fix: conflicts with main' },
  });
  // Issue 5: draft PR with failed verifier (no autopilot) -> Waiting for a fix (checks failed).
  await h.openPr('session-5', 'issue-5', {
    url: 'https://github.com/owner/repo/pull/25', repo: 'owner/repo', branch: 'abc-5', sha: '5'.repeat(40),
    draft: true, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'failure' },
  });
  // Issue 6: draft PR with failed review status -> Waiting for a fix (review failed).
  await h.openPr('session-6', 'issue-6', {
    url: 'https://github.com/owner/repo/pull/26', repo: 'owner/repo', branch: 'abc-6', sha: '6'.repeat(40),
    draft: true, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'success' }, reviewState: 'failure',
  });

  const html = await (await h.page()).text();
  const needsYou = groupHtml(html, 'Needs you');
  assert.match(needsYou, /ABC-1.*owner\/repo#21.*Needs your decision on the PR/);
  assert.match(needsYou, /ABC-2.*owner\/repo#22.*Needs your decision on the PR/);
  assert.doesNotMatch(needsYou, /ABC-3|ABC-4|ABC-5|ABC-6/);

  const waiting = groupHtml(html, 'Waiting');
  assert.doesNotMatch(waiting, /ABC-1|ABC-2/);
  assert.match(waiting, /ABC-3.*owner\/repo#23.*Waiting for review/);
  assert.match(waiting, /ABC-4.*owner\/repo#24.*Waiting for a fix \(conflicts with main\)/);
  assert.match(waiting, /ABC-5.*owner\/repo#25.*Waiting for a fix \(checks failed\)/);
  assert.match(waiting, /ABC-6.*owner\/repo#26.*Waiting for a fix \(review failed\)/);
});

test('a PR with no reading says so, and an old reading shows its age while a fresh one does not', async () => {
  const h = harness();
  // Issue 1: linked PR, never watched yet -> no reading.
  await h.openPr('session-unread', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/31', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: true, state: 'open', merged: false,
  }, false);
  // Issue 2: watched draft PR -> fresh reading at first, then ages to minutes / hours / days.
  await h.openPr('session-read', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/32', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false, run: { status: 'in_progress', conclusion: null },
  });

  // Fresh (2 minutes old): no reading age shown.
  h.clock.now += 2 * 60_000;
  let waiting = groupHtml(await (await h.page()).text(), 'Waiting');
  assert.match(waiting, /ABC-1.*owner\/repo#31.*No PR reading yet/);
  assert.match(waiting, /ABC-2.*owner\/repo#32.*Waiting for checks<\/li>/);
  assert.doesNotMatch(waiting, /reading \d+/);

  // 12 minutes old -> shows 12m.
  h.clock.now += 10 * 60_000;
  waiting = groupHtml(await (await h.page()).text(), 'Waiting');
  assert.match(waiting, /ABC-2.*Waiting for checks \(reading 12m old\)/);

  // 2 hours old -> shows 2h.
  h.clock.now += 2 * 60 * 60_000;
  waiting = groupHtml(await (await h.page()).text(), 'Waiting');
  assert.match(waiting, /ABC-2.*Waiting for checks \(reading 2h old\)/);

  // 2 days old -> shows 2d.
  h.clock.now += 48 * 60 * 60_000;
  waiting = groupHtml(await (await h.page()).text(), 'Waiting');
  assert.match(waiting, /ABC-2.*Waiting for checks \(reading 2d old\)/);
});

test('a Job held by a setting that is off says so and sorts after runnable queued Jobs', async () => {
  const h = harness({ ...SETTINGS, closeouts: false, refinement: false, reviews: true, reviewer: 'Opus', fixes: false });
  // Issue 1: refinement job (held: Refinement is off), queued FIRST.
  h.world.issues['issue-1']!.labelIds.push('label-wayfinder');
  await h.created('session-refine', 'issue-1');
  // Issue 2: open PR queues a review job while reviews is on, then reviews is turned off.
  await h.openPr('session-launch', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/41', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false, run: { status: 'completed', conclusion: 'success' },
  });
  await h.queue.saveSettings({ ...SETTINGS, closeouts: false, refinement: false, reviews: false, fixes: false });
  // Issue 3: runnable delegation job, queued LAST — should appear BEFORE held jobs in Up next.
  await h.created('session-runnable', 'issue-3');

  const html = await (await h.page()).text();
  const upNext = groupHtml(html, 'Up next');
  assert.match(upNext, /ABC-3.*Delegation · Waiting for a machine to claim/);
  assert.match(upNext, /ABC-1.*Refinement · Held: Refinement is off/);
  assert.match(upNext, /ABC-2.*owner\/repo#41.*Review · Held: Reviews is off/);
  assert.ok(upNext.indexOf('ABC-3') < upNext.indexOf('ABC-1'), 'runnable job appears before held jobs');
  assert.ok(upNext.indexOf('ABC-1') < upNext.indexOf('ABC-2'), 'held jobs keep FIFO order');
  // Issue 2 is in Up next via its queued review job, so it does not also appear in Waiting.
  assert.doesNotMatch(groupHtml(html, 'Waiting'), /ABC-2|owner\/repo#41/);

  // Turning refinement on without refineRepo explains that no planning repo is set.
  await h.queue.saveSettings({ ...SETTINGS, refinement: true, reviews: false, fixes: false });
  const upNextNoRepo = groupHtml(await (await h.page()).text(), 'Up next');
  assert.match(upNextNoRepo, /ABC-1.*Refinement · Held: no planning repo is set/);

  // With no pool settings saved at all, every queued job says so.
  const noSettings = harness(null);
  await noSettings.created('session-1', 'issue-1');
  const upNextNoSettings = groupHtml(await (await noSettings.page()).text(), 'Up next');
  assert.match(upNextNoSettings, /ABC-1.*Held: no pool settings saved yet/);

  // Closeout and fix jobs held when their switches are turned off.
  const followUps = harness({ ...SETTINGS, closeouts: false, fixes: true });
  await followUps.openPr('session-c', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/42', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: false, state: 'open', merged: false, run: { status: 'completed', conclusion: 'success' },
  });
  await followUps.queue.webhook({ action: 'merged', issueId: 'issue-1', url: 'https://github.com/owner/repo/pull/42', repo: 'owner/repo', branch: 'abc-1' });
  await followUps.queue.deliver();
  await followUps.openPr('session-f', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/43', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false, run: { status: 'completed', conclusion: 'failure' },
    autopilot: { state: 'failure', description: 'needs fix: verifier' },
  });
  await followUps.queue.saveSettings({ ...SETTINGS, closeouts: false, fixes: false });
  const heldFollowUps = groupHtml(await (await followUps.page()).text(), 'Up next');
  assert.match(heldFollowUps, /ABC-1.*owner\/repo#42.*Closeout · Held: Closeouts is off/);
  assert.match(heldFollowUps, /ABC-2.*owner\/repo#43.*Fix · Held: Fixes is off/);
});

test('each issue or PR appears once in the first group that fits, including follow-ups, Needs you overrides, and merged closeouts', async () => {
  const h = harness({ ...SETTINGS, reviews: true, reviewer: 'Opus', fixes: true });
  // Issue 1: open draft PR -> review job queued, then claimed -> appears ONLY in Running.
  await h.openPr('session-l1', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/51', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: true, state: 'open', merged: false, run: { status: 'completed', conclusion: 'success' },
  });
  assert.ok(await h.claim('review'));

  // Issue 2: draft PR with `**Needs you:**` AND a fix job queued -> appears ONLY in Needs you.
  await h.openPr('session-l2', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/52', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false, body: '👉 **Needs you:**\n- decide',
    run: { status: 'completed', conclusion: 'failure' },
    autopilot: { state: 'failure', description: 'needs fix: verifier' },
  });

  // Issue 3: ready PR that just merged via Linear Attachment webhook before watch saw it closed -> closeout in Up next, NOT Needs you.
  await h.openPr('session-l3', 'issue-3', {
    url: 'https://github.com/owner/repo/pull/53', repo: 'owner/repo', branch: 'abc-3', sha: '3'.repeat(40),
    draft: false, state: 'open', merged: false, run: { status: 'completed', conclusion: 'success' },
  });
  await h.queue.webhook({ action: 'merged', issueId: 'issue-3', url: 'https://github.com/owner/repo/pull/53', repo: 'owner/repo', branch: 'abc-3' });
  await h.queue.deliver();

  const html = await (await h.page()).text();
  assert.match(groupHtml(html, 'Needs you'), /ABC-2.*owner\/repo#52/);
  assert.doesNotMatch(groupHtml(html, 'Needs you'), /ABC-1|ABC-3/);

  assert.match(groupHtml(html, 'Running'), /ABC-1.*owner\/repo#51.*Review · Running on example-machine/);
  assert.doesNotMatch(groupHtml(html, 'Running'), /ABC-2|ABC-3/);

  assert.match(groupHtml(html, 'Up next'), /ABC-3.*owner\/repo#53.*Closeout · Waiting for example-machine to claim/);
  assert.doesNotMatch(groupHtml(html, 'Up next'), /ABC-1|ABC-2/);

  assert.match(groupHtml(html, 'Waiting'), /Nothing waiting right now\./);
});

test('expired lease shows back in Up next without mutating state, and Linear outage or unsafe text degrades safely', async () => {
  const h = harness();
  h.world.issues['issue-1'] = {
    identifier: 'ABC-1',
    title: '<script>alert(1)</script> & "quoted"',
    url: 'javascript:alert(1)',
    labelIds: [],
    attachments: [],
  };
  await h.created('session-1', 'issue-1');
  assert.ok(await h.claim('delegation', OTHER_BEARER));
  // Advance past the 10-minute lease without claiming again.
  h.clock.now += 11 * 60_000;

  const html = await (await h.page()).text();
  assert.doesNotMatch(html, /<script|javascript:/);
  assert.match(groupHtml(html, 'Running'), /Nothing running right now\./);
  assert.match(groupHtml(html, 'Up next'), /ABC-1: &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;quoted&quot; — Delegation · Waiting for other-machine to claim/);

  // When Linear is unavailable, rows still render with bare issue ids and a notice.
  h.world.linearDown = true;
  const degraded = await (await h.page()).text();
  assert.match(degraded, /Couldn't load issue details from Linear\./);
  assert.match(groupHtml(degraded, 'Up next'), /<code>issue-1<\/code>/);
});

test('non-draft PRs with blocking results and drafts with ready-to-merge status do not claim ready to merge', async () => {
  const h = harness({ ...SETTINGS, reviews: false, fixes: false });
  // Issue 1: non-draft PR where Autopilot posted conflict failure before redrafting -> Waiting, not Needs you.
  await h.openPr('session-1', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/61', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: false, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'success' }, reviewState: 'success',
    autopilot: { state: 'failure', description: 'needs fix: conflicts with main' },
  });
  // Issue 2: manually promoted non-draft PR with failed verifier and no Autopilot status -> Waiting, not Needs you.
  await h.openPr('session-2', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/62', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: false, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'failure' },
  });
  // Issue 3: draft PR where Autopilot already posted ready to merge before promotion completes -> Waiting, not Needs you.
  await h.openPr('session-3', 'issue-3', {
    url: 'https://github.com/owner/repo/pull/63', repo: 'owner/repo', branch: 'abc-3', sha: '3'.repeat(40),
    draft: true, state: 'open', merged: false,
    run: { status: 'completed', conclusion: 'success' }, reviewState: 'success',
    autopilot: { state: 'success', description: 'ready to merge' },
  });
  // Issue 4: non-draft PR with explicit Needs you AND a blocking verifier failure -> stays in Needs you without merge instruction.
  await h.openPr('session-4', 'issue-4', {
    url: 'https://github.com/owner/repo/pull/64', repo: 'owner/repo', branch: 'abc-4', sha: '4'.repeat(40),
    draft: false, state: 'open', merged: false, body: '👉 **Needs you:**\n- confirm migration',
    run: { status: 'completed', conclusion: 'failure' },
  });

  const html = await (await h.page()).text();
  const needsYou = groupHtml(html, 'Needs you');
  assert.match(needsYou, /ABC-4.*owner\/repo#64.*Needs your decision on the PR/);
  assert.doesNotMatch(needsYou, /Ready for you to merge/);
  assert.doesNotMatch(needsYou, /ABC-1|ABC-2|ABC-3/);

  const waiting = groupHtml(html, 'Waiting');
  assert.match(waiting, /ABC-1.*owner\/repo#61.*Waiting for a fix \(conflicts with main\)/);
  assert.match(waiting, /ABC-2.*owner\/repo#62.*Waiting for a fix \(checks failed\)/);
  assert.match(waiting, /ABC-3.*owner\/repo#63.*Waiting for checks/);
  assert.doesNotMatch(waiting, /ABC-4/);
});

test('winning job rows keep stale or missing open-PR reading notices without duplicating rows or marking merged closeouts unread', async () => {
  const h = harness({ ...SETTINGS, closeouts: false, reviews: true, reviewer: 'Opus', fixes: true });
  // Issue 1: open PR queues a review job, then reviews is turned off so it stays held in Up next.
  await h.openPr('session-1', 'issue-1', {
    url: 'https://github.com/owner/repo/pull/71', repo: 'owner/repo', branch: 'abc-1', sha: '1'.repeat(40),
    draft: true, state: 'open', merged: false, run: { status: 'completed', conclusion: 'success' },
  });
  // Issue 2: open PR queues a fix job and is claimed into Running.
  await h.openPr('session-2', 'issue-2', {
    url: 'https://github.com/owner/repo/pull/72', repo: 'owner/repo', branch: 'abc-2', sha: '2'.repeat(40),
    draft: true, state: 'open', merged: false, run: { status: 'completed', conclusion: 'failure' },
    autopilot: { state: 'failure', description: 'needs fix: verifier' },
  });
  assert.ok(await h.claim('fix'));
  // Issue 3: merged PR queues a held closeout job (not an open PR).
  await h.openPr('session-3', 'issue-3', {
    url: 'https://github.com/owner/repo/pull/73', repo: 'owner/repo', branch: 'abc-3', sha: '3'.repeat(40),
    draft: false, state: 'open', merged: false, run: { status: 'completed', conclusion: 'success' },
  });
  await h.queue.webhook({ action: 'merged', issueId: 'issue-3', url: 'https://github.com/owner/repo/pull/73', repo: 'owner/repo', branch: 'abc-3' });
  await h.queue.deliver();
  await h.queue.saveSettings({ ...SETTINGS, closeouts: false, reviews: false, fixes: true });

  // Advance 2 hours so the open PR readings become stale while the fix stays claimed or wait — renew within 5m lease vs 2h:
  // First check 2h age on the held review (fix lease expires after 10m and returns to Up next with 2h age too).
  h.clock.now += 2 * 60 * 60_000;
  const staleHtml = await (await h.page()).text();
  const staleUpNext = groupHtml(staleHtml, 'Up next');
  assert.match(staleUpNext, /ABC-1.*owner\/repo#71.*Review · Held: Reviews is off \(reading 2h old\)/);
  assert.match(staleUpNext, /ABC-2.*owner\/repo#72.*Fix · Waiting for example-machine to claim \(reading 2h old\)/);
  assert.match(staleUpNext, /ABC-3.*owner\/repo#73.*Closeout · Held: Closeouts is off<\/li>/);
  assert.doesNotMatch(groupHtml(staleHtml, 'Waiting'), /ABC-1|ABC-2|ABC-3/);

  // Reclaim the fix so it is in Running, then verify stale age appears on Running too.
  assert.ok(await h.claim('fix'));
  const runningStaleHtml = await (await h.page()).text();
  assert.match(groupHtml(runningStaleHtml, 'Running'), /ABC-2.*owner\/repo#72.*Fix · Running on example-machine \(reading 2h old\)/);
  assert.doesNotMatch(groupHtml(runningStaleHtml, 'Waiting'), /ABC-1|ABC-2|ABC-3/);

  // Simulate a Durable Object restart that clears in-memory #heads readings.
  h.restart();
  const restartedHtml = await (await h.page()).text();
  assert.match(groupHtml(restartedHtml, 'Running'), /ABC-2.*owner\/repo#72.*Fix · Running on example-machine \(no PR reading yet\)/);
  const restartedUpNext = groupHtml(restartedHtml, 'Up next');
  assert.match(restartedUpNext, /ABC-1.*owner\/repo#71.*Review · Held: Reviews is off \(no PR reading yet\)/);
  assert.match(restartedUpNext, /ABC-3.*owner\/repo#73.*Closeout · Held: Closeouts is off<\/li>/);
  assert.doesNotMatch(groupHtml(restartedHtml, 'Waiting'), /ABC-1|ABC-2|ABC-3/);
  // Each PR URL appears only once on the page.
  for (const num of [71, 72, 73]) {
    assert.equal(restartedHtml.match(new RegExp(`owner/repo#${num}`, 'g'))?.length, 1);
  }
});
