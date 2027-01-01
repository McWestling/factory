// Cloud Inbox's owner page at /hopper/, its section forms, and its optional WorkOS AuthKit sign-in, which lets in
// only the WorkOS user ids listed as owners. Without WorkOS the page asks for the owner password.
// Uses only fetch and WebCrypto.

import { PULL_REQUEST, type JobKind } from '../contract.ts';
import { LEVELS } from '../parse-issue.ts';
import { parseSettings, SettingsError, type PoolSettings } from '../settings.ts';
import type { IssueSummary, LinearUser, Overview, OverviewPullRequest } from './queue.ts';
import { cookie, hex, isAdmin, ownerSession, readToken, SESSION_COOKIE, signToken, timingSafeEqual, type Config } from './auth.ts';
import { BASE_PATH, log, MAX_SETTINGS_BYTES, readBounded, text, type Inbox } from './routes.ts';

const AUTHORIZE_URL = 'https://api.workos.com/user_management/authorize';
const AUTHENTICATE_URL = 'https://api.workos.com/user_management/authenticate';
const STATE_COOKIE = '__Secure-inbox_state';
const STATE_TTL_S = 10 * 60;
const SESSION_TTL_S = 86_400;
const NO_OWNERS = 'Sign-in is off until an owner is listed.';

// Lax, so it comes back on the redirect from WorkOS; it binds the state to this browser.
const stateCookie = (value: string, maxAge: number) =>
  `${STATE_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${BASE_PATH}/auth/; Max-Age=${maxAge}`;
const sessionCookie = (value: string, maxAge: number) =>
  `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=${BASE_PATH}/; Max-Age=${maxAge}`;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/** A page; `script`, if any, runs inline under a fresh nonce, the only script the policy allows. */
function html(status: number, body: string, headers: [string, string][] = [], head = '', script = ''): Response {
  const nonce = script && hex(crypto.getRandomValues(new Uint8Array(16)));
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cloud Inbox</title>${head}</head>
<body><h1>Cloud Inbox</h1>
${body}
${script && `<script nonce="${nonce}">${script}</script>\n`}</body></html>
`, { status, headers: [['Content-Type', 'text/html; charset=utf-8'], ['Cache-Control', 'no-store'],
    ['Content-Security-Policy', `default-src 'none'; ${nonce && `script-src 'nonce-${nonce}'; `}form-action 'self'; frame-ancestors 'none'`], ...headers] });
}

const failed = (reason: 'state' | 'denied' | 'exchange') => {
  log({ event: 'signin', outcome: reason });
  const why = { state: 'the link is invalid, used or expired', denied: 'WorkOS returned no code',
    exchange: 'WorkOS did not complete the sign-in' }[reason];
  return text(400, `Sign-in failed: ${why}. Start again from /hopper/.`, { 'Set-Cookie': stateCookie('', 0) });
};

/** Handles `/` and `/auth/*` under the base path: the owner page and the WorkOS sign-in. */
export async function handlePage(
  request: Request, config: Config, inbox: Pick<Inbox, 'settings' | 'users' | 'overview'>,
  // Bounded, so a slow WorkOS can't hold the request open.
  fetchFn: typeof fetch = (input, init) => fetch(input, { signal: AbortSignal.timeout(10_000), ...init }),
  now = Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/') {
    if (request.method !== 'GET') return text(405, 'Method not allowed', { Allow: 'GET' });
    return page(request, config, inbox, now);
  }
  if (!config.workos) return text(404, 'Not found');
  const { apiKey, clientId, owners, sessionSecret } = config.workos;

  if (url.pathname === '/auth/signout') {
    if (request.method !== 'POST') return text(405, 'Method not allowed', { Allow: 'POST' });
    return new Response(null, { status: 303, headers: { Location: `${BASE_PATH}/`, 'Set-Cookie': sessionCookie('', 0) } });
  }
  if (url.pathname !== '/auth/signin' && url.pathname !== '/auth/callback') return text(404, 'Not found');
  if (request.method !== 'GET') return text(405, 'Method not allowed', { Allow: 'GET' });

  if (!sessionSecret || !owners.length) {
    log({ event: 'signin', outcome: 'no-owners' });
    return text(403, `${NO_OWNERS} Run npm run inbox -- workos.`);
  }

  if (url.pathname === '/auth/signin') {
    const state = await signToken(sessionSecret, {
      kind: 'state', sub: hex(crypto.getRandomValues(new Uint8Array(16))), exp: now + STATE_TTL_S * 1000 });
    const authorize = new URL(AUTHORIZE_URL);
    authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: `${url.origin}${BASE_PATH}/auth/callback`,
      response_type: 'code', provider: 'authkit', state }).toString();
    return new Response(null, { status: 302, headers: { Location: authorize.href, 'Set-Cookie': stateCookie(state, STATE_TTL_S) } });
  }

  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code');
  if (!state || !timingSafeEqual(state, cookie(request, STATE_COOKIE) ?? '') ||
    !await readToken(sessionSecret, state, 'state', now)) return failed('state');
  if (!code) return failed('denied');
  let userId: unknown;
  try {
    const res = await fetchFn(AUTHENTICATE_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: apiKey, grant_type: 'authorization_code', code }),
    });
    if (res.ok) userId = (await res.json() as { user?: { id?: unknown } }).user?.id;
  } catch { /* A parse or network error could quote the body; the reason is enough. */ }
  if (typeof userId !== 'string' || !userId) return failed('exchange');

  if (!owners.includes(userId)) {
    log({ event: 'signin', outcome: 'not-owner' });
    return text(403, `Sign-in refused: WorkOS user ${userId} isn't an owner. To add it, run npm run inbox -- workos.`, { 'Set-Cookie': stateCookie('', 0) });
  }

  const session = await signToken(sessionSecret, { kind: 'session', sub: userId, exp: now + SESSION_TTL_S * 1000 });
  log({ event: 'signin', outcome: 'signed-in' });
  // A page, not a redirect: a SameSite=Strict cookie isn't sent on a redirect that continues
  // WorkOS's cross-site navigation, so the refresh starts a same-site one.
  return html(200, `<p>Signed in. <a href="${BASE_PATH}/">Continue</a>.</p>`,
    [['Set-Cookie', sessionCookie(session, SESSION_TTL_S)], ['Set-Cookie', stateCookie('', 0)]],
    `<meta http-equiv="refresh" content="0;url=${BASE_PATH}/">`);
}

/** Lets the owner through, or answers with how to sign in. While WorkOS is on, the owner password doesn't open a page. */
async function gate(request: Request, config: Config, now: number): Promise<Response | { signedIn: boolean }> {
  if (config.workos) {
    if (await ownerSession(request, config, now)) return { signedIn: true };
    return html(200, config.workos.sessionSecret && config.workos.owners.length
      ? `<p><a href="${BASE_PATH}/auth/signin">Sign in</a> to see the queue and pool settings.</p>`
      : `<p>${NO_OWNERS} Run <code>npm run inbox -- workos</code>.</p>`);
  }
  if (isAdmin(request, config.adminSecret)) return { signedIn: false };
  return html(401, '<p>Enter the owner password to see the queue and pool settings.</p>', [['WWW-Authenticate', 'Basic realm="cloud-inbox"']]);
}

/** A PR reading older than this shows its age on the owner page (matches the offline window). */
const STALE_READING_MS = 5 * 60_000;

const KIND_LABELS: Record<JobKind, string> = {
  delegation: 'Delegation',
  refinement: 'Refinement',
  review: 'Review',
  fix: 'Fix',
  closeout: 'Closeout',
};

const formatAge = (ageMs: number) => {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const issueLink = (issueId: string, issues?: Record<string, IssueSummary>) => {
  const issue = issues?.[issueId];
  if (!issue) return `<code>${escape(issueId)}</code>`;
  const label = /^https:\/\//.test(issue.url)
    ? `<a href="${escape(issue.url)}">${escape(issue.identifier)}</a>`
    : escape(issue.identifier);
  return issue.title && issue.title !== issue.identifier ? `${label}: ${escape(issue.title)}` : label;
};

const prLink = (url?: string) => {
  if (!url || !PULL_REQUEST.test(url)) return '';
  const [, owner, repo, , number] = new URL(url).pathname.split('/');
  return `<a href="${escape(url)}">${escape(`${owner}/${repo}#${number}`)}</a>`;
};

const hasBlockingResult = (reading: NonNullable<OverviewPullRequest['reading']>) =>
  reading.autopilot?.state === 'failure' || reading.autopilot?.state === 'error' || reading.autopilot?.state === 'pending'
  || reading.verifier === 'failure' || reading.verifier === 'pending'
  || reading.reviewState === 'failure' || reading.reviewState === 'error' || reading.reviewState === 'pending';

const isReadyToMerge = (reading: NonNullable<OverviewPullRequest['reading']>) =>
  !reading.draft && !hasBlockingResult(reading);

const readingAge = (reading: NonNullable<OverviewPullRequest['reading']>) =>
  reading.ageMs >= STALE_READING_MS ? ` (reading ${formatAge(reading.ageMs)} old)` : '';

const jobReadingNotice = (pr?: OverviewPullRequest) =>
  !pr ? '' : !pr.reading ? ' (no PR reading yet)' : readingAge(pr.reading);

function needsYouStep(reading: NonNullable<OverviewPullRequest['reading']>): string {
  const ready = isReadyToMerge(reading);
  const base = ready && reading.needsYou
    ? 'Ready for you to merge; PR has Needs you items'
    : ready
      ? 'Ready for you to merge'
      : 'Needs your decision on the PR';
  return `${base}${readingAge(reading)}`;
}

function waitingStep(reading?: OverviewPullRequest['reading']): string {
  if (!reading) return 'No PR reading yet';
  const { autopilot, verifier, reviewed, reviewState } = reading;
  let base: string;
  if (autopilot?.state === 'failure' || autopilot?.state === 'error') {
    const detail = autopilot.description?.startsWith('needs fix: ') ? autopilot.description.slice('needs fix: '.length) : '';
    base = detail ? `Waiting for a fix (${detail})` : 'Waiting for a fix';
  } else if (verifier === 'failure') {
    base = 'Waiting for a fix (checks failed)';
  } else if (reviewState === 'failure' || reviewState === 'error') {
    base = 'Waiting for a fix (review failed)';
  } else if (verifier === 'pending' || verifier === 'none') {
    base = 'Waiting for checks';
  } else if (!reviewed || reviewState === 'pending') {
    base = 'Waiting for review';
  } else if (autopilot?.state === 'pending' && autopilot.description?.includes('review')) {
    base = 'Waiting for review';
  } else if (autopilot?.state === 'pending' && autopilot.description?.startsWith('waiting on: ')) {
    base = `Waiting for checks (${autopilot.description.slice('waiting on: '.length)})`;
  } else {
    base = 'Waiting for checks';
  }
  return `${base}${readingAge(reading)}`;
}

function renderRow(issue: string, pr: string, detail: string): string {
  return `<li>${issue}${pr ? ` · ${pr}` : ''} — ${escape(detail)}</li>`;
}

function renderOverview(overview: Overview): string {
  const seenIssues = new Set<string>();
  const seenPrs = new Set<string>();
  const take = (issueId: string, pr?: string) => {
    if (seenIssues.has(issueId) || (pr && seenPrs.has(pr))) return false;
    seenIssues.add(issueId);
    if (pr) seenPrs.add(pr);
    return true;
  };
  const openPrByUrl = new Map<string, OverviewPullRequest>();
  for (const pr of overview.openPullRequests) {
    if (!openPrByUrl.has(pr.url)) openPrByUrl.set(pr.url, pr);
  }

  const needsYou: string[] = [];
  for (const pr of overview.openPullRequests) {
    if (!pr.reading || (!isReadyToMerge(pr.reading) && !pr.reading.needsYou)) continue;
    if (!take(pr.issueId, pr.url)) continue;
    needsYou.push(renderRow(issueLink(pr.issueId, overview.issues), prLink(pr.url), needsYouStep(pr.reading)));
  }

  const running: string[] = [];
  for (const job of overview.claimed) {
    if (!take(job.issueId, job.pullRequest)) continue;
    const kind = KIND_LABELS[job.kind];
    const notice = jobReadingNotice(job.pullRequest ? openPrByUrl.get(job.pullRequest) : undefined);
    running.push(renderRow(issueLink(job.issueId, overview.issues), prLink(job.pullRequest),
      `${kind} · Running on ${job.machine}${notice}`));
  }

  const upNext: string[] = [];
  for (const job of overview.queued) {
    if (!take(job.issueId, job.pullRequest)) continue;
    const kind = KIND_LABELS[job.kind];
    const next = job.held
      ? `Held: ${job.held}`
      : job.machine ? `Waiting for ${job.machine} to claim` : 'Waiting for a machine to claim';
    const notice = jobReadingNotice(job.pullRequest ? openPrByUrl.get(job.pullRequest) : undefined);
    upNext.push(renderRow(issueLink(job.issueId, overview.issues), prLink(job.pullRequest), `${kind} · ${next}${notice}`));
  }

  const waiting: string[] = [];
  for (const pr of overview.openPullRequests) {
    if (!take(pr.issueId, pr.url)) continue;
    waiting.push(renderRow(issueLink(pr.issueId, overview.issues), prLink(pr.url), waitingStep(pr.reading)));
  }

  // Autopilot's PRs that no Hopper launch already listed above, by their title.
  const autopilot = overview.autopilot ?? [];
  for (const { pullRequests, checkedAgoMs = 0 } of autopilot) {
    for (const pr of pullRequests) {
      if (seenPrs.has(pr.url)) continue;
      seenPrs.add(pr.url);
      // `verifier` and `reviewed` are placeholders: only the `autopilot` status is known here.
      const reading = { ageMs: checkedAgoMs, draft: pr.draft, verifier: 'success' as const, reviewed: true, autopilot: pr, needsYou: false };
      const ready = isReadyToMerge(reading);
      (ready ? needsYou : waiting).push(renderRow(escape(pr.title), prLink(pr.url),
        ready ? needsYouStep(reading) : pr.description.startsWith('skipped') ? 'Held by the no-autopilot label' : waitingStep(reading)));
    }
  }
  const checks = autopilot.map(({ repo, checkedAgoMs, error, errorAgoMs = 0 }) => `<li>${escape(repo)} — ${
    checkedAgoMs === undefined ? 'Not checked yet' : `Checked ${formatAge(checkedAgoMs)} ago`}${
    error ? ` · Last error ${formatAge(errorAgoMs)} ago: ${escape(error)}` : ' · No errors'}</li>`);

  const notice = overview.issues === undefined && (needsYou.length || running.length || upNext.length || waiting.length)
    ? `<p role="alert">Couldn't load issue details from Linear.</p>\n` : '';
  const groups = [
    ['needs-you', 'Needs you', 'Nothing needs you right now.', needsYou],
    ['running', 'Running', 'Nothing running right now.', running],
    ['up-next', 'Up next', 'Nothing queued right now.', upNext],
    ['waiting', 'Waiting', 'Nothing waiting right now.', waiting],
  ] as const;
  return `${notice}${groups.map(([id, title, empty, items]) =>
    `<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>\n${items.length ? `<ul>\n${items.join('\n')}\n</ul>` : `<p>${empty}</p>`}\n</section>`).join('\n')}
<section aria-labelledby="autopilot"><h2 id="autopilot">Autopilot</h2>
${checks.length ? `<ul>\n${checks.join('\n')}\n</ul>` : '<p>Off. Cloud Inbox runs Autopilot in the repos listed under Autopilot repos below, once it has a GitHub App key.</p>'}
</section>`;
}

async function page(request: Request, config: Config, inbox: Pick<Inbox, 'settings' | 'users' | 'overview'>, now: number): Promise<Response> {
  const allowed = await gate(request, config, now);
  if (allowed instanceof Response) return allowed;
  const [settings, overview] = await Promise.all([inbox.settings(), inbox.overview()]);
  const users = settings ? await inbox.users() : undefined;
  const saved = new URL(request.url).searchParams.has('saved');
  return html(200, `${saved ? '<p role="status"><strong>Saved. Runners use these settings from their next claim.</strong></p>\n' : ''}${renderOverview(overview)}
<h2>Pool settings</h2>
${settings ? Object.entries(SECTIONS).map(([id, { title, keys, edit, needsUsers, summary }]) => `<h3>${title}${edit && (users || !needsUsers)
    ? ` <a href="${BASE_PATH}/settings/${id}">Edit</a>` : ''}</h3>
${summary ? summary(settings, users)
    : `<pre>${escape(JSON.stringify(Object.fromEntries(keys.filter((key) => key in settings).map((key) => [key, settings[key]])), null, 2))}</pre>`}`).join('\n')
    : '<p>No pool settings saved yet. Run <code>npm run inbox -- settings import</code>.</p>'}
${allowed.signedIn ? `<form method="post" action="${BASE_PATH}/auth/signout"><button>Sign out</button></form>` : ''}`);
}

/**
 * The page's sections, in order. Each owns some setting keys; an editable one also says
 * how its form shows saved settings, draws its fields from a form (saved or posted), and
 * reads a post back into settings. A later section form adds one entry here.
 */
type Section = {
  title: string;
  /** The setting keys it owns. A refusal naming one, or a key under one, belongs to this section. */
  keys: readonly (keyof PoolSettings)[];
  /** Shows Linear's users. Without them it can't be edited, and its summary gets none. */
  needsUsers?: true;
  /** The summary's body, when not the keys as JSON. */
  summary?: (settings: PoolSettings, users?: readonly LinearUser[]) => string;
  edit?: {
    fields: (settings: Partial<PoolSettings>) => [string, string][];
    /** `invalid` is the refused key, when it's this section's. `users` is empty unless `needsUsers`. */
    render: (form: URLSearchParams, invalid: string | undefined, users: readonly LinearUser[], saved: Partial<PoolSettings>) => string;
    /** A key set to `undefined` removes it. */
    read: (form: URLSearchParams, saved: Partial<PoolSettings>) => Partial<PoolSettings>;
    /** The form's inline script. Only Levels has one, and it has no no-script fallback. */
    script?: string;
  };
};

const marked = (label: string, invalid: boolean) => invalid ? `<mark>${label}</mark>` : label;
const input = (name: string, value: string, invalid: boolean, extra = '') =>
  `<input name="${name}" value="${escape(value)}"${invalid ? ' aria-invalid="true"' : ''}${extra}>`;

const NO_NAMES = `<p role="alert">Couldn't load names from Linear.</p>`;
const person = ({ name, email }: LinearUser) => `${escape(name)} &lt;${escape(email)}&gt;`;
/** A user id by name and email, or marked as not in the workspace. */
const named = (id: string, users: readonly LinearUser[]) => {
  const user = users.find((u) => u.id === id);
  return user ? person(user) : `<code>${escape(id)}</code>: not in the workspace`;
};

const MODEL_FIELDS = ['name', 'agent', 'model', 'effort'] as const;
/** The Models form's rows, trimmed, leaving out blank ones. */
function modelRows(form: URLSearchParams) {
  const rows = [];
  for (let i = 0; form.has(`name${i}`); i++) {
    const row = Object.fromEntries(MODEL_FIELDS.map((field) => [field, form.get(`${field}${i}`)?.trim() ?? '']));
    if (Object.values(row).some(Boolean)) rows.push({ ...row as Record<typeof MODEL_FIELDS[number], string>, remove: form.has(`remove${i}`) });
  }
  return rows;
}

const KINDS = [
  ['closeouts', 'Closeouts', 'Finish an issue after its PR merges. While off, closeout jobs wait in the queue.'],
  ['refinement', 'Refinement', 'Run <code>do-refine</code> for delegated decision tickets. While off, or with no planning repo, they wait.'],
  ['fixes', 'Fixes', 'Run <code>do-implement</code> on draft PRs Hopper opened when Autopilot reports a failed verifier or a conflict with main.'],
  ['reviews', 'Reviews', 'Run <code>do-review</code> on each draft PR Hopper opened once its checks pass. Needs a reviewer.'],
] as const;
/** Reviews and fixes are off until set; the other kinds are on. */
const kindOn = (settings: Partial<PoolSettings>, key: typeof KINDS[number][0]) => key === 'reviews' || key === 'fixes' ? settings[key] === true : settings[key] !== false;

/** A select of model names after a blank first option, the posted one selected. */
const modelSelect = (name: string, label: string, blank: string, names: string[], form: URLSearchParams, invalid: boolean, hint = '') =>
  `<p><label>${marked(label, invalid)}<br><select name="${name}"${invalid ? ' aria-invalid="true"' : ''}><option value="">${blank}</option>${
    names.map((n) => `<option value="${escape(n)}"${n === form.get(name) ? ' selected' : ''}>${escape(n)}</option>`).join('')}</select>${hint}</label></p>`;

const LEVEL_HINTS = { light: 'Small, well-specified changes.', standard: 'Most issues.', deep: 'Hard or risky changes.' };
/** One of a level's models: its hidden input posts the name, in the order the list shows. */
const levelRow = (level: string, name: string) => `<li draggable="true"><input type="hidden" name="${level}" value="${escape(name)}"><span aria-hidden="true">⋮⋮</span> <span data-name>${
  escape(name)}</span> <button type="button" data-move="up" aria-label="Move ${escape(name)} up">↑</button><button type="button" data-move="down" aria-label="Move ${
  escape(name)} down">↓</button><button type="button" data-move="remove" aria-label="Remove ${escape(name)}">×</button></li>`;
/** Drag, ↑ ↓, × and Add model… for each level's list. Native drag and drop; the hidden inputs move with their rows. */
const LEVELS_SCRIPT = `
const template = document.getElementById('level-row');
let dragged = null;
for (const ul of document.querySelectorAll('ul[data-level]')) {
  const level = ul.dataset.level;
  const add = document.querySelector('select[data-level="' + level + '"]');
  const sync = () => {
    const names = [...ul.querySelectorAll('input')].map((input) => input.value);
    // Safari ignores hidden on an option, so it's disabled too.
    for (const option of add.options) if (option.value) option.hidden = option.disabled = names.includes(option.value);
  };
  ul.addEventListener('dragstart', (e) => { dragged = e.target.closest?.('li') ?? null; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); });
  ul.addEventListener('dragend', () => { dragged = null; });
  ul.addEventListener('dragover', (e) => {
    if (!dragged || dragged.parentElement !== ul) return;
    e.preventDefault();
    const after = [...ul.children].find((li) => li !== dragged && e.clientY < li.getBoundingClientRect().top + li.offsetHeight / 2);
    if (after !== dragged.nextElementSibling) ul.insertBefore(dragged, after ?? null);
  });
  ul.addEventListener('drop', (e) => e.preventDefault());
  ul.addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const li = button.closest('li');
    if (button.dataset.move === 'remove') { li.remove(); sync(); add.focus(); return; }
    const up = button.dataset.move === 'up';
    const sibling = up ? li.previousElementSibling : li.nextElementSibling;
    if (sibling) ul.insertBefore(li, up ? sibling : sibling.nextElementSibling);
    button.focus();
  });
  add.addEventListener('change', () => {
    const name = add.value;
    if (!name) return;
    // The template is levelRow with a {name} placeholder; fill it without parsing the name as markup.
    const li = template.content.firstElementChild.cloneNode(true);
    const input = li.querySelector('input');
    input.name = level;
    input.value = name;
    li.querySelector('[data-name]').textContent = name;
    for (const button of li.querySelectorAll('button')) button.setAttribute('aria-label', button.getAttribute('aria-label').replace('{name}', () => name));
    ul.append(li);
    add.value = '';
    sync();
  });
}`;

const SECTIONS: Record<string, Section> = {
  kinds: {
    title: 'Job kinds',
    keys: ['closeouts', 'refinement', 'fixes', 'reviews', 'reviewer'],
    summary: ({ closeouts, refinement, refineRepo, fixes, reviews, reviewer }) => `<dl><dt>Closeouts</dt><dd>${closeouts === false ? 'Off' : 'On'}</dd><dt>Refinement</dt><dd>${
      refinement === false ? 'Off' : refineRepo ? 'On' : 'On, but waiting: no planning repo is set'}</dd><dt>Fixes</dt><dd>${fixes ? 'On' : 'Off'}</dd><dt>Reviews</dt><dd>${
      reviews === true ? 'On' : 'Off'}</dd><dt>Reviewer</dt><dd>${escape(reviewer ?? 'None')}</dd></dl>`,
    edit: {
      fields: (settings) => [...KINDS.filter(([key]) => kindOn(settings, key)).map(([key]) => [key, 'on'] as [string, string]), ['reviewer', settings.reviewer ?? '']],
      render: (form, invalid, _users, { models = {} }) => `${KINDS.map(([key, label, hint]) =>
        `<p><label><input type="checkbox" name="${key}"${form.has(key) ? ' checked' : ''}> ${label}</label><br>${hint}</p>`).join('\n')}
${
        modelSelect('reviewer', 'Reviewer', 'None', Object.keys(models), form, invalid === 'reviewer',
          '<br>Reviews each PR, unless the Fable check said its issue needs Fable.')}`,
      read: (form) => ({ ...Object.fromEntries(KINDS.map(([key]) => [key, form.has(key)])), reviewer: form.get('reviewer') || undefined }),
    },
  },
  levels: {
    title: 'Levels',
    keys: ['levels'],
    edit: {
      fields: ({ levels }) => LEVELS.flatMap((level) => (levels?.[level] ?? []).map((name) => [level, name] as [string, string])),
      render: (form, invalid, _users, { models = {} }) => `<p>Drag models, or use ↑ ↓, to set the order: most preferred first. The Runner uses the first for now.</p>
${LEVELS.map((level) => {
    const names = form.getAll(level);
    return `<fieldset><legend>${marked(level, invalid === `levels.${level}`)}</legend>
<p>${LEVEL_HINTS[level]}</p>
<ul data-level="${level}">${names.map((name) => levelRow(level, name)).join('')}</ul>
<p><select data-level="${level}" aria-label="Add a model to ${level}"><option value="">Add model…</option>${Object.keys(models).map((name) =>
    `<option value="${escape(name)}"${names.includes(name) ? ' hidden disabled' : ''}>${escape(name)}</option>`).join('')}</select></p>
</fieldset>`;
  }).join('\n')}
<template id="level-row">${levelRow('', '{name}')}</template>`,
      read: (form) => ({ levels: { light: form.getAll('light'), standard: form.getAll('standard'), deep: form.getAll('deep') } }),
      script: LEVELS_SCRIPT,
    },
  },
  fable: {
    title: 'Fable check',
    keys: ['fableCheck'],
    summary: ({ fableCheck }) => fableCheck
      ? `<dl><dt>Fable model</dt><dd>${escape(fableCheck.model)}</dd><dt>Judge</dt><dd>${escape(fableCheck.judge ?? 'No judge')}</dd></dl>`
      : `<p>Off. Refinement uses the deep level's model.</p>`,
    edit: {
      fields: ({ fableCheck }) => [['model', fableCheck?.model ?? ''], ['judge', fableCheck?.judge ?? '']],
      render: (form, invalid, _users, { models = {} }) => {
        const names = Object.keys(models);
        return `<p>Refinement runs on the Fable model while it has usage left. With a judge, deep issues ask it first whether they need Fable.</p>
${modelSelect('model', 'Fable model', 'Off', names, form, invalid === 'fableCheck' || invalid === 'fableCheck.model')}
${modelSelect('judge', 'Judge', 'No judge', names.filter((n) => models[n]!.agent === 'claude'), form, invalid === 'fableCheck.judge', '<br>Only Claude models can judge.')}`;
      },
      read: (form, { fableCheck }) => {
        const model = form.get('model') ?? '';
        const judge = form.get('judge') ?? '';
        if (!model) return { fableCheck: undefined };
        // Keys this form doesn't show pass through, as they do in settings.
        const { model: _model, judge: _judge, ...rest } = fableCheck ?? {};
        return { fableCheck: { ...rest, model, ...(judge && { judge }) } };
      },
    },
  },
  models: {
    title: 'Models',
    keys: ['models'],
    edit: {
      fields: ({ models = {} }) => Object.entries(models).flatMap(([name, { agent, model, effort = '' }], i) =>
        [[`name${i}`, name], [`agent${i}`, agent], [`model${i}`, model], [`effort${i}`, effort]] as [string, string][]),
      render: (form, invalid) => {
        const bad = invalid !== undefined;
        const rows = [...modelRows(form), { name: '', agent: '', model: '', effort: '', remove: false }];
        return `<p>The names levels and <code>[model=]</code> pins refer to, and how Orca starts each. Fill the blank row to add one.</p>
<table><caption>${marked('Models', bad)}</caption>
<thead><tr><th>Name</th><th>Agent</th><th>Model id</th><th>Effort</th><th>Remove</th></tr></thead>
<tbody>
${rows.map((row, i) => `<tr>${MODEL_FIELDS.map((field) => `<td>${input(`${field}${i}`, row[field], bad,
    ` aria-label="${field === 'model' ? 'Model id' : field[0]!.toUpperCase() + field.slice(1)}"`)}</td>`).join('')
    }<td><input type="checkbox" name="remove${i}" aria-label="Remove"${row.remove ? ' checked' : ''}></td></tr>`).join('\n')}
</tbody></table>`;
      },
      read: (form) => {
        const rows = modelRows(form).filter((row) => !row.remove);
        if (new Set(rows.map((row) => row.name)).size < rows.length) throw new SettingsError('setting `models` must name each model once', 'models');
        return { models: Object.fromEntries(rows.map(({ name, agent, model, effort }) => [name, { agent, model, ...(effort && { effort }) }])) };
      },
    },
  },
  who: {
    title: 'Who can delegate',
    keys: ['allowedCreatorIds'],
    needsUsers: true,
    summary: ({ allowedCreatorIds }, users) => `${users ? '' : NO_NAMES}<ul>
${allowedCreatorIds.map((id) => `<li>${users ? named(id, users) : `<code>${escape(id)}</code>`}</li>`).join('\n')}
</ul>`,
    edit: {
      fields: ({ allowedCreatorIds = [] }) => allowedCreatorIds.map((id) => ['allowed', id]),
      render: (form, invalid, users, { allowedCreatorIds = [] }) => {
        const checked = form.getAll('allowed');
        // Every active person (no apps), then any other id allowed now or in the form, so it can be unchecked.
        const ids = [...new Set([...users.filter((u) => u.active && !u.app).map((u) => u.id), ...allowedCreatorIds, ...checked])];
        return `<p>Delegations from anyone else are refused.</p>
<fieldset><legend>${marked('Who can delegate', invalid !== undefined)}</legend>
${ids.map((id) => `<p><label><input type="checkbox" name="allowed" value="${escape(id)}"${checked.includes(id) ? ' checked' : ''}> ${named(id, users)}</label></p>`).join('\n')}
</fieldset>`;
      },
      read: (form) => ({ allowedCreatorIds: [...new Set(form.getAll('allowed'))] }),
    },
  },
  repo: {
    title: 'Skill and planning repo',
    keys: ['skill', 'refineRepo'],
    edit: {
      fields: ({ skill = '', refineRepo = '' }) => [['skill', skill], ['refineRepo', refineRepo]],
      render: (form, invalid) => [['skill', 'Implementation skill'], ['refineRepo', 'Planning repo (owner/name; empty for none)']]
        .map(([name, label]) => `<p><label>${marked(label!, invalid === name)}<br>${input(name!, form.get(name!) ?? '', invalid === name)}</label></p>`)
        .join('\n'),
      read: (form) => ({ skill: form.get('skill')?.trim() ?? '', refineRepo: form.get('refineRepo')?.trim() || undefined }),
    },
  },
  autopilot: {
    title: 'Autopilot repos',
    keys: ['autopilotRepos'],
    edit: {
      fields: ({ autopilotRepos = [] }) => [['autopilotRepos', autopilotRepos.join(' ')]],
      render: (form, invalid) => `<p><label>${marked('Repos Cloud Inbox runs Autopilot in (owner/name, separated by spaces; empty for off)', invalid !== undefined)}<br>${
        input('autopilotRepos', form.get('autopilotRepos') ?? '', invalid !== undefined, ' size="60"')}</label></p>
<p>List a repo here only after removing its Autopilot workflows. A repo uses one version or the other.</p>`,
      read: (form) => ({ autopilotRepos: (form.get('autopilotRepos') ?? '').split(/[\s,]+/).filter(Boolean) }),
    },
  },
};

/** The section that owns a refused key, if any. */
const sectionOf = (key: string) =>
  Object.keys(SECTIONS).find((id) => SECTIONS[id]!.keys.some((owned) => key === owned || key.startsWith(`${owned}.`)));

/**
 * `GET /settings/<section>`: the section's form for the saved settings. `POST`: saves it into
 * the current settings, from Cloud Inbox's own origin only, and only over the version it loaded.
 */
export async function handleSectionPage(
  request: Request, config: Config, inbox: Pick<Inbox, 'versionedSettings' | 'saveSettings' | 'users'>, now = Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  const [, , id = '', ...rest] = url.pathname.split('/');
  const section = !rest.length && Object.hasOwn(SECTIONS, id) ? SECTIONS[id]! : undefined;
  if (!section?.edit) return text(404, 'Not found');
  const { title, edit } = section;
  if (request.method !== 'GET' && request.method !== 'POST') return text(405, 'Method not allowed', { Allow: 'GET, POST' });
  const allowed = await gate(request, config, now);
  if (allowed instanceof Response) return allowed;
  const users = section.needsUsers ? await inbox.users() : [];
  if (!users) {
    // Without names the form can't show who it allows, so it isn't offered or accepted.
    log({ event: 'settings', section: id, outcome: 'no-users' });
    return html(503, `<p><a href="${BASE_PATH}/">Pool settings</a></p>
<h2>Edit ${title.toLowerCase()}</h2>
${NO_NAMES}`);
  }
  const current = await inbox.versionedSettings();

  const form = (status: number, fields: URLSearchParams, banner = '', invalid?: string) => html(status, `<p><a href="${BASE_PATH}/">Pool settings</a></p>
<h2>Edit ${title.toLowerCase()}</h2>
${banner}
<form method="post" action="${BASE_PATH}/settings/${id}">
<input type="hidden" name="version" value="${escape(fields.get('version') ?? '')}">
${edit.render(fields, invalid, users, current.settings ?? {})}
<p><button>Save ${title.toLowerCase()}</button> <a href="${BASE_PATH}/">Cancel</a></p>
</form>`, [], '', edit.script);
  if (request.method === 'GET') {
    return form(200, new URLSearchParams([['version', String(current.version)], ...edit.fields(current.settings ?? {})]));
  }

  // A browser resends the owner password on a cross-site post, so only this check stops another site saving.
  if (request.headers.get('Origin') !== url.origin) {
    log({ event: 'settings', section: id, outcome: 'foreign-origin' });
    return text(403, 'Forbidden');
  }
  const raw = await readBounded(request, MAX_SETTINGS_BYTES);
  if (!raw) return text(413, 'Payload too large');
  const posted = new URLSearchParams(new TextDecoder().decode(raw));
  const version = posted.get('version') ?? '';
  if (!/^\d{1,15}$/.test(version)) return text(400, 'Bad request');
  const stale = () => {
    log({ event: 'settings', section: id, outcome: 'stale' });
    return form(409, posted, `<p role="alert"><strong>Settings changed since you opened this form. <a href="${BASE_PATH}/settings/${id}">Reload</a> to see them.</strong></p>`);
  };
  // Checked before validating too, so a stale form isn't judged against settings its author never saw.
  if (Number(version) !== current.version) return stale();
  let settings: PoolSettings;
  try {
    settings = parseSettings({ ...current.settings, ...edit.read(posted, current.settings ?? {}) });
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    log({ event: 'settings', section: id, outcome: 'invalid' });
    const owner = error.key === undefined ? undefined : sectionOf(error.key);
    const elsewhere = owner && owner !== id ? ` Change ${SECTIONS[owner]!.title} first.` : '';
    return form(400, posted, `<p role="alert"><strong>Not saved. ${escape(error.message)}.${elsewhere} Nothing changed; your edits are still below.</strong></p>`,
      owner === id ? error.key : undefined);
  }
  if (!await inbox.saveSettings(settings, Number(version))) return stale();
  log({ event: 'settings', section: id, outcome: 'saved' });
  return new Response(null, { status: 303, headers: { Location: `${BASE_PATH}/?saved` } });
}
