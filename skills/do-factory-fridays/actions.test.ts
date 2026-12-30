import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ActionsApiError,
  ActionsBudgetError,
  billedMinutesForJob,
  collectActionsSpend,
  detectHttpStatus,
  formatActionsReport,
  parseGhIncludeOutput,
  parseNextLink,
  type ApiClient,
} from './actions.ts';

test('billedMinutesForJob rounds up job durations to whole minutes and skips non-billable jobs', () => {
  assert.equal(
    billedMinutesForJob({ conclusion: 'success', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:00:12Z' }),
    1,
    '12-second job bills 1 minute',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'success', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:01:00Z' }),
    1,
    'exact 60-second job bills 1 minute',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'failure', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:01:01Z' }),
    2,
    '61-second job bills 2 minutes',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'success', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:03:05Z' }),
    4,
    '185-second job bills 4 minutes',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'success', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:00:00Z' }),
    1,
    'sub-second completed job bills 1 minute',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'skipped', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:00:12Z' }),
    0,
    'skipped job bills 0 minutes',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'cancelled', started_at: null, completed_at: null }),
    0,
    'job without timestamps bills 0 minutes',
  );
  assert.equal(
    billedMinutesForJob({ conclusion: 'cancelled', started_at: '2026-12-30T10:01:00Z', completed_at: '2026-12-30T10:00:50Z' }),
    0,
    'negative duration bills 0 minutes',
  );
});

test('collectActionsSpend discovers accounts, filters multi-month billing, skips skipped runs, and tolerates 404 deleted repos', async () => {
  const seenPaths: string[] = [];
  const routes: Record<string, unknown> = {
    '/user': { login: 'octocat' },
    '/user/orgs?per_page=100': [{ login: 'acme' }],
    '/users/octocat/settings/billing/usage?year=2026&month=12': {
      usageItems: [
        // Out of window (before 2026-12-31)
        { date: '2026-12-30', product: 'Actions', repositoryName: 'site', unitType: 'Minutes', quantity: 50, grossAmount: 0.3, netAmount: 0 },
      ],
    },
    '/users/octocat/settings/billing/usage?year=2027&month=1': {
      usageItems: [
        // Storage row should not be counted as Actions minutes.
        { date: '2027-01-01', product: 'Actions', repositoryName: 'site', unitType: 'GigabyteHours', quantity: 10, grossAmount: 0.01, netAmount: 0 },
      ],
    },
    '/organizations/acme/settings/billing/usage?year=2026&month=12': {
      usageItems: [
        { date: '2026-12-31', product: 'Actions', repositoryName: 'app', unitType: 'Minutes', quantity: 10, grossAmount: 0.06, netAmount: 0.06 },
        { date: '2026-12-31', product: 'Actions', repositoryName: 'deleted-scratch', unitType: 'Minutes', quantity: 4, grossAmount: 0.02, netAmount: 0.02 },
      ],
    },
    '/organizations/acme/settings/billing/usage?year=2027&month=1': {
      usageItems: [
        { date: '2027-01-01', product: 'Actions', repositoryName: 'app', unitType: 'Minutes', quantity: 5, grossAmount: 0.03, netAmount: 0.03 },
        // Out of window (after 2027-01-01)
        { date: '2027-01-02', product: 'Actions', repositoryName: 'app', unitType: 'Minutes', quantity: 99, grossAmount: 0.59, netAmount: 0.59 },
      ],
    },
    '/repos/acme/app/actions/runs?created=2026-12-31&per_page=100': [
      {
        workflow_runs: [
          { id: 101, path: '.github/workflows/verifier.yml', name: 'Verifier', event: 'pull_request', conclusion: 'success' },
          { id: 102, path: '.github/workflows/autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'skipped' },
        ],
      },
    ],
    '/repos/acme/app/actions/runs?created=2027-01-01&per_page=100': [
      {
        workflow_runs: [
          { id: 103, path: '.github/workflows/autopilot.yml', name: 'Autopilot', event: 'status', conclusion: 'success' },
        ],
      },
    ],
    '/repos/acme/app/actions/runs/101/jobs?per_page=100&filter=all': [
      {
        jobs: [
          // 12s -> 1 min (short), 2m05s -> 3 min, skipped -> 0 min
          { name: 'plan', conclusion: 'success', started_at: '2026-12-31T10:00:00Z', completed_at: '2026-12-31T10:00:12Z' },
          { name: 'checks', conclusion: 'success', started_at: '2026-12-31T10:00:15Z', completed_at: '2026-12-31T10:02:20Z' },
          { name: 'report', conclusion: 'skipped', started_at: '2026-12-31T10:02:20Z', completed_at: '2026-12-31T10:02:21Z' },
        ],
      },
    ],
    '/repos/acme/app/actions/runs/103/jobs?per_page=100&filter=all': [
      {
        jobs: [
          // two 6s jobs -> 2 billed minutes, both short (< 20s)
          { name: 'find', conclusion: 'success', started_at: '2027-01-01T08:00:00Z', completed_at: '2027-01-01T08:00:06Z' },
          { name: 'evaluate', conclusion: 'success', started_at: '2027-01-01T08:00:08Z', completed_at: '2027-01-01T08:00:14Z' },
        ],
      },
    ],
  };

  const api: ApiClient = async (endpoint) => {
    seenPaths.push(endpoint);
    if (endpoint.startsWith('/repos/acme/deleted-scratch/')) {
      throw new ActionsApiError(404, endpoint, 'Not Found');
    }
    if (!(endpoint in routes)) {
      throw new Error(`Unexpected API call in test: ${endpoint}`);
    }
    return routes[endpoint];
  };

  const res = await collectActionsSpend({ from: '2026-12-31', to: '2027-01-01', hourlyLimit: 100, api });

  assert.deepEqual(res.accounts, ['octocat', 'acme']);
  assert.equal(res.repos.length, 2);
  assert.equal(res.repos[0].repo, 'acme/app');
  assert.equal(res.repos[0].billedMinutes, 15);
  assert.equal(res.repos[0].grossAmount, 0.09);
  assert.equal(res.repos[0].netAmount, 0.09);
  assert.equal(res.repos[0].deleted, false);

  const wfByName = new Map(res.repos[0].workflows.map((w) => [w.workflow, w]));
  assert.equal(wfByName.get('verifier')?.runs, 1);
  assert.equal(wfByName.get('verifier')?.billedMinutes, 4);
  assert.equal(wfByName.get('verifier')?.shortJobs, 1);
  assert.equal(wfByName.get('autopilot')?.runs, 1);
  assert.equal(wfByName.get('autopilot')?.skippedRuns, 1);
  assert.equal(wfByName.get('autopilot')?.billedMinutes, 2);
  assert.equal(wfByName.get('autopilot')?.shortJobs, 2);

  // Skipped run 102 must never trigger a /jobs call.
  assert.ok(!seenPaths.some((p) => p.includes('/runs/102/jobs')), 'skipped runs must not fetch jobs');

  // Deleted repo returned 404, tolerated without failing the run.
  assert.equal(res.repos[1].repo, 'acme/deleted-scratch');
  assert.equal(res.repos[1].billedMinutes, 4);
  assert.equal(res.repos[1].deleted, true);

  const text = formatActionsReport(res);
  assert.match(text, /acme\/app/);
  assert.match(text, /acme\/deleted-scratch.*404/);
});

test('collectActionsSpend uses bill-minus-the-rest for the highest-count workflow when job calls would exceed the hourly limit', async () => {
  const jobCalls: number[] = [];
  const autopilotRuns = [
    { id: 1, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'success' },
    { id: 2, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'success' },
    { id: 3, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'success' },
    { id: 4, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'success' },
    { id: 5, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'success' },
    { id: 6, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'success' },
    { id: 7, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'skipped' },
    { id: 8, path: '.github/workflows/factory-autopilot.yml', name: 'Autopilot', event: 'workflow_run', conclusion: 'skipped' },
  ];
  const verifierRuns = [
    { id: 21, path: '.github/workflows/factory-verifier.yml', name: 'Verifier', event: 'pull_request', conclusion: 'success' },
    { id: 22, path: '.github/workflows/factory-verifier.yml', name: 'Verifier', event: 'push', conclusion: 'success' },
  ];
  const cleanupRuns = [
    { id: 31, path: '.github/workflows/preview-cleanup.yml', name: 'Cleanup', event: 'pull_request', conclusion: 'success' },
  ];

  // Calls before job fetching:
  // 1: /user, 2: /user/orgs, 3: user billing, 4: org billing, 5: runs for 2026-12-30 -> 5 calls used.
  // All non-skipped runs = 6 + 2 + 1 = 9 -> 5 + 9 = 14 > hourlyLimit (10).
  // Skipping highest-count workflow (factory-autopilot, 6 runs) leaves 3 job calls -> 5 + 3 = 8 <= 10!
  const api: ApiClient = async (endpoint) => {
    if (endpoint === '/user') return { login: 'octocat' };
    if (endpoint === '/user/orgs?per_page=100') return [{ login: 'acme' }];
    if (endpoint === '/users/octocat/settings/billing/usage?year=2026&month=12') return { usageItems: [] };
    if (endpoint === '/organizations/acme/settings/billing/usage?year=2026&month=12') {
      return {
        usageItems: [
          { date: '2026-12-30', product: 'Actions', repositoryName: 'piumosso', unitType: 'Minutes', quantity: 100, grossAmount: 0.6, netAmount: 0.6 },
        ],
      };
    }
    if (endpoint === '/repos/acme/piumosso/actions/runs?created=2026-12-30&per_page=100') {
      return [{ workflow_runs: [...autopilotRuns, ...verifierRuns, ...cleanupRuns] }];
    }
    const jobMatch = endpoint.match(/^\/repos\/acme\/piumosso\/actions\/runs\/(\d+)\/jobs\?/);
    if (jobMatch) {
      const id = Number(jobMatch[1]);
      jobCalls.push(id);
      if (id === 21) {
        // 12 min 10s -> 13 min
        return [{ jobs: [{ name: 'checks', conclusion: 'success', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:12:10Z' }] }];
      }
      if (id === 22) {
        // 11 min 30s -> 12 min
        return [{ jobs: [{ name: 'checks', conclusion: 'success', started_at: '2026-12-30T11:00:00Z', completed_at: '2026-12-30T11:11:30Z' }] }];
      }
      if (id === 31) {
        // 3 short jobs -> 3 min
        return [
          {
            jobs: [
              { name: 'a', conclusion: 'success', started_at: '2026-12-30T12:00:00Z', completed_at: '2026-12-30T12:00:05Z' },
              { name: 'b', conclusion: 'success', started_at: '2026-12-30T12:00:06Z', completed_at: '2026-12-30T12:00:12Z' },
              { name: 'c', conclusion: 'success', started_at: '2026-12-30T12:00:13Z', completed_at: '2026-12-30T12:00:20Z' },
            ],
          },
        ];
      }
      throw new Error(`Should not have fetched jobs for run ${id}`);
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const res = await collectActionsSpend({ from: '2026-12-30', to: '2026-12-30', hourlyLimit: 10, api });

  assert.deepEqual(jobCalls.sort((a, b) => a - b), [21, 22, 31], 'only non-highest-count workflows fetch jobs');
  const repo = res.repos[0];
  const byWf = new Map(repo.workflows.map((w) => [w.workflow, w]));

  assert.equal(byWf.get('factory-verifier')?.billedMinutes, 25);
  assert.equal(byWf.get('factory-verifier')?.estimatedFromBill, false);

  assert.equal(byWf.get('preview-cleanup')?.billedMinutes, 3);
  assert.equal(byWf.get('preview-cleanup')?.estimatedFromBill, false);

  // Bill (100) - (25 + 3) = 72
  assert.equal(byWf.get('factory-autopilot')?.billedMinutes, 72);
  assert.equal(byWf.get('factory-autopilot')?.estimatedFromBill, true);
  assert.equal(byWf.get('factory-autopilot')?.runs, 6);
  assert.equal(byWf.get('factory-autopilot')?.skippedRuns, 2);

  const report = formatActionsReport(res);
  assert.match(report, /factory-autopilot.*72.*bill minus rest/);
});

test('collectActionsSpend stops immediately with a plain message on 403 and never calls rate_limit', async () => {
  const seenPaths: string[] = [];
  const api: ApiClient = async (endpoint) => {
    seenPaths.push(endpoint);
    if (endpoint === '/user') return { login: 'octocat' };
    if (endpoint === '/user/orgs?per_page=100') return [];
    if (endpoint === '/users/octocat/settings/billing/usage?year=2026&month=12') {
      return {
        usageItems: [
          { date: '2026-12-30', product: 'Actions', repositoryName: 'app', unitType: 'Minutes', quantity: 20, grossAmount: 0.12, netAmount: 0.12 },
        ],
      };
    }
    if (endpoint === '/repos/octocat/app/actions/runs?created=2026-12-30&per_page=100') {
      return [{ workflow_runs: [{ id: 501, path: '.github/workflows/ci.yml', name: 'CI', event: 'push', conclusion: 'success' }] }];
    }
    if (endpoint === '/repos/octocat/app/actions/runs/501/jobs?per_page=100&filter=all') {
      throw new ActionsApiError(403, endpoint, 'API rate limit exceeded');
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  await assert.rejects(
    () => collectActionsSpend({ from: '2026-12-30', to: '2026-12-30', hourlyLimit: 100, api }),
    (err: unknown) => {
      assert.ok(err instanceof ActionsApiError);
      assert.equal(err.status, 403);
      assert.match(err.message, /403/);
      assert.match(err.message, /stopped/i);
      return true;
    },
  );
  assert.ok(!seenPaths.some((p) => p.includes('rate_limit')), 'must never call /rate_limit after a 403');
});

test('detectHttpStatus identifies 403 and 404 from gh api error output', () => {
  assert.equal(detectHttpStatus('gh: Not Found (HTTP 404)', ''), 404);
  assert.equal(detectHttpStatus('gh: API rate limit exceeded (HTTP 403)', ''), 403);
  assert.equal(detectHttpStatus('', '{"message":"Resource not accessible","status":"403"}'), 403);
  assert.equal(detectHttpStatus('gh: something else', ''), 0);
});

test('collectActionsSpend with billOnly skips workflow runs and job fetches', async () => {
  const seenPaths: string[] = [];
  const api: ApiClient = async (endpoint) => {
    seenPaths.push(endpoint);
    if (endpoint === '/user') return { login: 'octocat' };
    if (endpoint === '/user/orgs?per_page=100') return [];
    if (endpoint === '/users/octocat/settings/billing/usage?year=2026&month=12') {
      return {
        usageItems: [
          { date: '2026-12-30', product: 'Actions', repositoryName: 'app', unitType: 'Minutes', quantity: 42, grossAmount: 0.25, netAmount: 0 },
        ],
      };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const res = await collectActionsSpend({ from: '2026-12-30', to: '2026-12-30', billOnly: true, api });
  assert.equal(res.totalMinutes, 42);
  assert.equal(res.repos[0].workflows.length, 0);
  assert.ok(!seenPaths.some((p) => p.includes('/actions/runs')), 'billOnly must not fetch workflow runs');
});

test('collectActionsSpend sums sub-cent monetary rows unrounded across rows, repos, and storage', async () => {
  const tenSubCentRows = Array.from({ length: 10 }, () => ({
    date: '2026-12-30',
    product: 'Actions',
    repositoryName: 'micro',
    unitType: 'Minutes',
    quantity: 1,
    grossAmount: 0.006,
    netAmount: 0.006,
  }));
  const tenStorageRows = Array.from({ length: 10 }, () => ({
    date: '2026-12-30',
    product: 'Actions',
    repositoryName: 'micro',
    unitType: 'GigabyteHours',
    quantity: 1,
    grossAmount: 0.006,
    netAmount: 0.006,
  }));
  // Two repos with $0.004 each round individually to $0.00, while unrounded cross-repo sum adds $0.008 -> +$0.01.
  const crossRepoRows = [
    { date: '2026-12-30', product: 'Actions', repositoryName: 'tiny-a', unitType: 'Minutes', quantity: 1, grossAmount: 0.004, netAmount: 0.004 },
    { date: '2026-12-30', product: 'Actions', repositoryName: 'tiny-b', unitType: 'Minutes', quantity: 1, grossAmount: 0.004, netAmount: 0.004 },
  ];

  const api: ApiClient = async (endpoint) => {
    if (endpoint === '/user') return { login: 'octocat' };
    if (endpoint === '/user/orgs?per_page=100') return [];
    if (endpoint === '/users/octocat/settings/billing/usage?year=2026&month=12') {
      return { usageItems: [...tenSubCentRows, ...tenStorageRows, ...crossRepoRows] };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const res = await collectActionsSpend({ from: '2026-12-30', to: '2026-12-30', billOnly: true, api });
  const micro = res.repos.find((r) => r.repo === 'octocat/micro');
  assert.equal(micro?.grossAmount, 0.06, '10 x $0.006 must total $0.06, not $0.10');
  assert.equal(micro?.netAmount, 0.06);
  assert.equal(res.storageGross, 0.06, '10 x $0.006 storage rows must total $0.06');
  assert.equal(res.storageNet, 0.06);
  // 0.06 + 0.004 + 0.004 = 0.068 -> 0.07 (not 0.06 from summing rounded repo totals).
  assert.equal(res.totalGross, 0.07);
  assert.equal(res.totalNet, 0.07);
});

test('collectActionsSpend enforces the remaining budget before each paginated request and reports incomplete coverage', async () => {
  const seenPaths: string[] = [];
  const api: ApiClient = async (endpoint) => {
    seenPaths.push(endpoint);
    if (endpoint === '/user') return { login: 'octocat' };
    if (endpoint === '/user/orgs?per_page=100') return { data: [], nextEndpoint: null };
    if (endpoint === '/users/octocat/settings/billing/usage?year=2026&month=12') {
      return {
        usageItems: [
          { date: '2026-12-30', product: 'Actions', repositoryName: 'app', unitType: 'Minutes', quantity: 10, grossAmount: 0.06, netAmount: 0.06 },
        ],
      };
    }
    if (endpoint === '/repos/octocat/app/actions/runs?created=2026-12-30&per_page=100') {
      return {
        data: {
          workflow_runs: [{ id: 501, path: '.github/workflows/ci.yml', name: 'CI', event: 'push', conclusion: 'success' }],
        },
        nextEndpoint: null,
      };
    }
    if (endpoint === '/repos/octocat/app/actions/runs/501/jobs?per_page=100&filter=all') {
      return {
        data: {
          jobs: [{ name: 'job-1', conclusion: 'success', started_at: '2026-12-30T10:00:00Z', completed_at: '2026-12-30T10:00:30Z' }],
        },
        nextEndpoint: '/repos/octocat/app/actions/runs/501/jobs?per_page=100&filter=all&page=2',
      };
    }
    throw new Error(`Should never have called over-budget endpoint: ${endpoint}`);
  };

  // Limit 5: /user (1), /user/orgs (2), billing (3), runs (4), jobs page 1 (5) -> must stop BEFORE jobs page 2.
  await assert.rejects(
    () => collectActionsSpend({ from: '2026-12-30', to: '2026-12-30', hourlyLimit: 5, api }),
    (err: unknown) => {
      assert.ok(err instanceof ActionsBudgetError);
      assert.equal(err.callsUsed, 5);
      assert.equal(err.hourlyLimit, 5);
      assert.equal(err.incomplete, true);
      assert.match(err.message, /incomplete/i);
      assert.match(err.message, /page=2/);
      return true;
    },
  );
  assert.equal(seenPaths.length, 5, 'must not issue a 6th request past the 5-call budget');
  assert.ok(!seenPaths.some((p) => p.includes('page=2')), 'page 2 must not be fetched when budget is exhausted');
});

test('collectActionsSpend enforces budget guard during discovery and billOnly', async () => {
  const seenPaths: string[] = [];
  const api: ApiClient = async (endpoint) => {
    seenPaths.push(endpoint);
    if (endpoint === '/user') return { login: 'octocat' };
    if (endpoint === '/user/orgs?per_page=100') return [{ login: 'acme' }];
    throw new Error(`Should not have reached billing endpoint: ${endpoint}`);
  };

  await assert.rejects(
    () => collectActionsSpend({ from: '2026-12-30', to: '2026-12-30', billOnly: true, hourlyLimit: 2, api }),
    (err: unknown) => {
      assert.ok(err instanceof ActionsBudgetError);
      assert.equal(err.callsUsed, 2);
      assert.equal(err.hourlyLimit, 2);
      assert.equal(err.incomplete, true);
      return true;
    },
  );
  assert.equal(seenPaths.length, 2, 'billOnly must stop at the 2-call limit before billing requests');
});

test('parseGhIncludeOutput and parseNextLink extract Link rel=next across HTTP header blocks', () => {
  const raw = [
    'HTTP/1.1 301 Moved Permanently',
    'Location: https://api.github.com/repos/acme/app/actions/runs?created=2026-12-30&per_page=100',
    '',
    'HTTP/2.0 200 OK',
    'Content-Type: application/json; charset=utf-8',
    'Link: <https://api.github.com/repos/acme/app/actions/runs?created=2026-12-30&per_page=100&page=1>; rel="prev", <https://api.github.com/repos/acme/app/actions/runs?created=2026-12-30&per_page=100&page=2>; rel="next", <https://api.github.com/repos/acme/app/actions/runs?created=2026-12-30&per_page=100&page=4>; rel="last"',
    '',
    '{"workflow_runs":[{"id":1}]}',
  ].join('\r\n');

  const parsed = parseGhIncludeOutput(raw);
  assert.deepEqual(parsed.data, { workflow_runs: [{ id: 1 }] });
  assert.equal(parsed.nextEndpoint, '/repos/acme/app/actions/runs?created=2026-12-30&per_page=100&page=2');
  assert.equal(parseNextLink('<https://evil.example/api?page=2>; rel="next"'), null);
});
