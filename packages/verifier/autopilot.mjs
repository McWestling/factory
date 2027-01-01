// No static imports and no bare `process`: Cloud Inbox's Worker imports these same rules.
// `changesOnly` skips a status write that would repeat the head's current one.
export async function run({ request, repo, eventName, event, number, merge, changesOnly,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const base = '/repos/' + repo;
  const repository = await request(base);
  const recheck = ['push', 'workflow_dispatch'].includes(eventName);
  const sha = event.check_run?.head_sha ?? event.workflow_run?.head_sha ?? event.sha;
  const path = base + '/pulls/' + number;
  let pr = await request(path);
  // GitHub works out mergeability after a push to main in the background.
  for (let i = 0; recheck && pr.mergeable === null && i < 10; i++) {
    await sleep(3000);
    pr = await request(path);
  }
  if (pr.state === 'closed' || pr.head.repo?.full_name !== repo ||
      pr.base.ref !== repository.default_branch) return;
  if (!recheck && sha && pr.head.sha !== sha) return;
  const labels = pr.labels.map(l => l.name);
  // A ready PR is Autopilot's only if Autopilot marked it ready.
  if (!pr.draft && !labels.includes('ready-to-merge')) return;
  let statuses;
  const readStatuses = async () => statuses ??= (await request(base + '/commits/' + pr.head.sha + '/status')).statuses;
  const status = async (state, description) => {
    description = description.slice(0, 140);
    const current = changesOnly && (await readStatuses()).find(s => s.context === 'autopilot');
    if (current && current.state === state && current.description === description) return;
    return request(base + '/statuses/' + pr.head.sha, { state, context: 'autopilot', description });
  };
  if (labels.includes('no-autopilot')) {
    await status('success', 'skipped: no-autopilot');
    return;
  }
  const runs = (await request(base + '/commits/' + pr.head.sha + '/check-runs?per_page=100')).check_runs;
  await readStatuses();
  const review = statuses.find(s => s.context === 'review')?.state;
  // `review` is always the commit status, never a check run of the same name.
  const checks = new Map([['review', { green: review === 'success', failed: ['failure', 'error'].includes(review) }]]);
  for (const r of runs) if (!checks.has(r.name)) checks.set(r.name, {
    green: r.status === 'completed' && ['success', 'neutral', 'skipped'].includes(r.conclusion),
    failed: r.status === 'completed' && !['success', 'neutral', 'skipped'].includes(r.conclusion) });
  for (const s of statuses) if (!checks.has(s.context)) checks.set(s.context, {
    green: s.state === 'success', failed: ['failure', 'error'].includes(s.state) });
  // While a factory-verifier run on this head is active, its old result no longer
  // counts. Read the live run state: workflow_run events can arrive out of order.
  const { workflow_runs } = await request(base + '/actions/runs?head_sha=' + pr.head.sha + '&per_page=100');
  if (workflow_runs.some(r => r.name === 'factory-verifier' && r.status !== 'completed')) {
    checks.set('verifier', { green: false, failed: false });
  }
  const names = ['verifier', 'review'];
  const failed = names.filter(n => checks.get(n)?.failed);
  const pending = names.filter(n => !checks.get(n)?.green && !checks.get(n)?.failed);
  const problems = pr.mergeable === false ? [...failed, 'conflicts with main'] : failed;
  // A ready PR goes back to draft once its head stops passing. Unknown
  // mergeability alone isn't a reason; being behind main isn't either.
  const redraft = !pr.draft && (problems.length > 0 || pending.length > 0);
  const canMerge = merge === 'true' && pr.mergeable === true && !pending.length && !failed.length;
  if (!pr.draft && !redraft && !canMerge) return;
  if (!pr.draft && canMerge) {
    // The label can survive a manual draft/ready cycle.
    let actor;
    for (let page = 1; ; page++) {
      const events = await request(base + '/issues/' + number + '/events?per_page=100&page=' + page);
      for (const e of events) if (e.event === 'ready_for_review') actor = e.actor?.login;
      if (events.length < 100) break;
    }
    if (actor !== 'github-actions[bot]') return;
  }
  const [state, description] = problems.length ? ['failure', 'needs fix: ' + problems.join(', ')] :
    pending.length ? ['pending', 'waiting on: ' + pending.join(', ')] :
    pr.mergeable !== true ? ['pending', 'waiting on: mergeability'] : ['success', 'ready to merge'];
  if (pr.draft && state === 'pending') {
    await status(state, description);
    return;
  }
  // Re-read before mutations: a newer push or a label change gets its own run.
  const now = await request(path);
  if (now.head.sha !== pr.head.sha || now.draft !== pr.draft ||
      String(now.labels.map(l => l.name).sort()) !== String([...labels].sort())) return;
  if (pr.draft || redraft) await status(state, description);
  if (redraft) {
    await request('/graphql', { query: 'mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{id}}}', variables: { id: pr.node_id } });
    await request(base + '/issues/' + number + '/labels/ready-to-merge', null, 'DELETE');
  } else if (pr.draft && state === 'success') {
    await request('/graphql', { query: 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id}}}', variables: { id: pr.node_id } });
    await request(base + '/issues/' + number + '/labels', { labels: ['ready-to-merge'] });
  }
  if (!canMerge) return;
  const ready = pr.draft ? await request(path) : now;
  const body = ready.body ?? '';
  if (ready.draft || ready.state === 'closed' || ready.head.sha !== pr.head.sha ||
      ready.base.ref !== repository.default_branch || ready.mergeable !== true ||
      !ready.labels.some(l => l.name === 'ready-to-merge') ||
      ready.labels.some(l => l.name === 'no-autopilot') ||
      body.includes('**Needs you:**') || body.match(/^✅ \*\*Low risk:\*\*/gm)?.length !== 1) return;
  let result;
  try {
    result = await request(path + '/merge', { sha: pr.head.sha, merge_method: 'squash' }, 'PUT');
  } catch (error) {
    if ([405, 409].includes(error.status)) return;
    throw error;
  }
  if (!result.merged) return;
  const failures = [];
  const ref = repository.default_branch;
  async function dispatch(workflow, payload, failure) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await request(base + '/actions/workflows/' + workflow + '/dispatches', payload);
        return;
      } catch (error) {
        if (attempt === 3) failures.push(failure + ': ' + error.message);
        else await sleep(3000);
      }
    }
  }
  await dispatch('factory-verifier.yml', { ref, inputs: { after: result.sha } }, ref + ' was not verified');
  await dispatch('autopilot.yml', { ref }, 'conflicts were not rechecked');
  if (failures.length) throw Error('Merged ' + result.sha + ' but ' + failures.join(', '));
}

/** A GitHub API caller for `run`: JSON in and out, and a thrown error carrying the HTTP status. */
export const github = (api, token, fetchFn = fetch) => async (path, body, method) => {
  const response = await fetchFn(api + path, { method: method || (body ? 'POST' : 'GET'),
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json', 'User-Agent': 'factory-autopilot' },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw Object.assign(Error('GitHub request failed: ' + response.status), { status: response.status });
  if (response.status === 204) return {};
  const result = await response.json();
  if (result.errors) throw Error('GitHub GraphQL request failed');
  return result;
};

const cli = globalThis.process;
if (cli?.argv[1] && import.meta.url === cli.getBuiltinModule('node:url').pathToFileURL(cli.argv[1]).href) {
  try {
    const { env } = cli;
    await run({ request: github(env.GITHUB_API_URL || 'https://api.github.com', env.GITHUB_TOKEN),
      number: env.AUTOPILOT_PR, repo: env.GITHUB_REPOSITORY,
      merge: env.AUTOPILOT_MERGE, eventName: env.GITHUB_EVENT_NAME,
      event: JSON.parse(cli.getBuiltinModule('node:fs').readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) });
  } catch (error) { console.error(error.message); cli.exitCode = 1; }
}
