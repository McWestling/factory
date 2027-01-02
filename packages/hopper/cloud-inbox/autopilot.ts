// Autopilot run from Cloud Inbox with a GitHub App, for repos that don't run the Actions
// version. The rules are the Actions version's own (`packages/verifier/autopilot.mjs`); this
// file only signs in, lists a repo's open PRs and hands each to those rules. It never merges.
//
// The App's private key and the tokens made from it stay in memory: nothing here stores,
// logs or returns them.

import { github, run, type GithubRequest } from '../../verifier/autopilot.mjs';
import { log } from './routes.ts';

const API = 'https://api.github.com';
const TIMEOUT_MS = 10_000;
/** What each token may do. GitHub requires contents write to mark a PR ready or draft. */
export const PERMISSIONS = { actions: 'read', checks: 'read', contents: 'write', pull_requests: 'write', statuses: 'write' } as const;

/** The App's id and its private key as PKCS#8 PEM, which is how setup stores it. */
export type GithubApp = { appId: string; privateKey: string };
/** A PR Autopilot has a verdict on, for the owner page. */
export type AutopilotPullRequest = { url: string; title: string; draft: boolean; state: string; description: string };
export type RepoCheck = { pullRequests: AutopilotPullRequest[]; error?: string };

const base64url = (data: string | ArrayBuffer) =>
  btoa(typeof data === 'string' ? data : String.fromCharCode(...new Uint8Array(data)))
    .replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');

/** Only this file's and the rules' own messages pass; anything else could quote a response. */
const reason = (error: unknown) => error instanceof Error && error.message.startsWith('GitHub ')
  ? error.message.slice(0, 200) : `GitHub request failed (${error instanceof Error ? error.name : 'unknown'})`;

/** A token for `repo` alone, with `PERMISSIONS` alone. GitHub expires it within the hour. */
async function repoToken(repo: string, app: GithubApp, fetchFn: typeof fetch, now: number): Promise<string> {
  const der = Uint8Array.from(atob(app.privateKey.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const seconds = Math.floor(now / 1000);
  const claims = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: app.appId }))}`;
  const jwt = `${claims}.${base64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(claims)))}`;
  const asApp = github(API, jwt, fetchFn);
  const { id } = await asApp(`/repos/${repo}/installation`);
  if (!Number.isInteger(id)) throw new Error('GitHub named no installation for this repo');
  const granted = await asApp(`/app/installations/${id}/access_tokens`, { repositories: [repo.split('/')[1]], permissions: PERMISSIONS });
  // Exact, case included: the rules compare names exactly, so a mismatch must show as an error.
  // GitHub adds metadata read to every token; anything else beyond what was asked is refused.
  const allowed: Record<string, string> = { ...PERMISSIONS, metadata: 'read' };
  if (typeof granted?.token !== 'string' || granted.repositories?.length !== 1 || granted.repositories[0]?.full_name !== repo
    || Object.entries(granted.permissions ?? {}).some(([name, level]) => allowed[name] !== level)) {
    throw new Error('GitHub did not limit the token to this repo and these permissions');
  }
  return granted.token;
}

/** The writes the rules make without merging. Anything else is refused before it is sent. */
function writeAction(repo: string, pr: Record<string, any>, path: string, body?: Record<string, any> | null, method?: string): string | undefined {
  const issue = `/repos/${repo}/issues/${pr.number}/labels`;
  if (!method && body?.context === 'autopilot' && path === `/repos/${repo}/statuses/${pr.head?.sha}`) return `status ${body.state}: ${body.description}`;
  // The whole query must be one of the two mutations, on this PR: a query can carry a second mutation.
  const mutation = !method && path === '/graphql' && body?.variables?.id === pr.node_id && Object.keys(body!.variables).length === 1
    && String(body!.query).match(/^mutation\(\$id:ID!\)\{(convertPullRequestToDraft|markPullRequestReadyForReview)\(input:\{pullRequestId:\$id\}\)\{pullRequest\{id\}\}\}$/)?.[1];
  if (mutation) return mutation === 'convertPullRequestToDraft' ? 'draft' : 'ready';
  if (!method && path === issue && String(body?.labels) === 'ready-to-merge') return 'label ready-to-merge';
  if (method === 'DELETE' && !body && path === `${issue}/ready-to-merge`) return 'unlabel ready-to-merge';
  return undefined;
}

/**
 * Runs the Autopilot rules once on every open PR GitHub lists for `repo`. The caller takes
 * `repo` from the pool setting; PR numbers come only from GitHub's list. One PR's failure is
 * logged and kept as the repo's error while the rest still run. Never throws.
 * `between` runs before each PR, so the caller's other work doesn't wait out a long check.
 */
export async function checkRepo(repo: string, app: GithubApp, fetchFn: typeof fetch, now: number, between?: () => Promise<unknown>): Promise<RepoCheck> {
  const pullRequests: AutopilotPullRequest[] = [];
  let error: string | undefined;
  const failed = (fields: Record<string, string>, caught: unknown) => {
    error ??= `${fields.pr ? `PR #${fields.pr}: ` : ''}${reason(caught)}`;
    log({ event: 'autopilot', repo, ...fields, outcome: reason(caught) });
  };
  // Never follow a redirect: one could carry the sign-in or a token to another host. Workers' fetch
  // throws on `redirect: 'error'`, so `manual` hands the 3xx back and `github` rejects it as a non-2xx.
  // A timeout or network failure gets status 0, so the check can tell it from a rules error.
  const timed: typeof fetch = (input, init) => fetchFn(input, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
    .catch((caught) => { throw Object.assign(new Error(reason(caught)), { status: 0 }); });
  try {
    const api = github(API, await repoToken(repo, app, timed, now), timed);
    const open: Record<string, any>[] = [];
    for (let page = 1; ; page++) {
      const batch = await api(`/repos/${repo}/pulls?state=open&per_page=100&page=${page}`);
      open.push(...batch);
      if (batch.length < 100) break;
    }
    let repository: unknown;
    for (const pr of open) {
      const number: unknown = pr.number;
      // Anyone can open fork PRs, and the rules skip them: spend no requests on them.
      if (typeof number !== 'number' || !Number.isInteger(number) || pr.head?.repo?.full_name !== repo) continue;
      await between?.();
      const seen = { url: String(pr.html_url), title: String(pr.title ?? ''), draft: pr.draft === true, state: '', description: '' };
      const request: GithubRequest = async (path, body, method) => {
        if (!body && !method) {
          // Every PR asks for the repo; one answer serves the whole check.
          if (path === `/repos/${repo}`) return repository ??= await api(path);
          const result = await api(path);
          // The rules write the status on the head they read, which a push can move past the list's.
          if (path === `/repos/${repo}/pulls/${number}` && typeof result?.head?.sha === 'string') pr.head = { ...pr.head, sha: result.head.sha };
          const current = path.endsWith('/status') && result.statuses?.find((s: any) => s.context === 'autopilot');
          if (current) Object.assign(seen, { state: String(current.state), description: String(current.description ?? '') });
          return result;
        }
        const action = writeAction(repo, pr, path, body, method);
        // One line for every write: repo, PR, head commit, action and outcome.
        const fields = { pr: String(number), head: String(pr.head?.sha), action: action ?? 'refused' };
        if (!action) throw new Error('GitHub write refused: Autopilot in Cloud Inbox never makes it');
        try {
          const result = await api(path, body, method);
          log({ event: 'autopilot', repo, ...fields, outcome: 'ok' });
          if (action.startsWith('status')) Object.assign(seen, { state: body!.state, description: body!.description });
          if (action === 'draft' || action === 'ready') seen.draft = action === 'draft';
          return result;
        } catch (caught) {
          log({ event: 'autopilot', repo, ...fields, outcome: reason(caught) });
          throw caught;
        }
      };
      try {
        await run({ request, repo, number, eventName: 'schedule', event: {}, changesOnly: true });
      } catch (caught) {
        failed({ pr: String(number) }, caught);
        // Rate limited, shut out or unreachable: the rest of this repo's PRs would only fail the same way.
        if ([0, 403, 429].includes((caught as { status?: number }).status!)) break;
      }
      if (seen.state) pullRequests.push(seen);
    }
  } catch (caught) {
    failed({}, caught);
  }
  return { pullRequests, ...(error ? { error } : {}) };
}
