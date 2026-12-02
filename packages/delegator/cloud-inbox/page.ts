// Cloud Inbox's owner page at /delegator/ and its optional WorkOS AuthKit sign-in. Anyone
// who finishes an AuthKit sign-in is an owner: WorkOS decides who, with self sign-up off.
// Without WorkOS the page asks for the owner password. Uses only fetch and WebCrypto.

import { cookie, hex, isAdmin, ownerSession, readToken, SESSION_COOKIE, signToken, timingSafeEqual, type Config } from './auth.ts';
import { BASE_PATH, log, text, type Inbox } from './routes.ts';

const AUTHORIZE_URL = 'https://api.workos.com/user_management/authorize';
const AUTHENTICATE_URL = 'https://api.workos.com/user_management/authenticate';
const STATE_COOKIE = '__Secure-inbox_state';
const STATE_TTL_S = 10 * 60;
const SESSION_TTL_S = 7 * 86_400;

// Lax, so it comes back on the redirect from WorkOS; it binds the state to this browser.
const stateCookie = (value: string, maxAge: number) =>
  `${STATE_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${BASE_PATH}/auth/; Max-Age=${maxAge}`;
const sessionCookie = (value: string, maxAge: number) =>
  `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=${BASE_PATH}/; Max-Age=${maxAge}`;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

function html(status: number, body: string, headers: [string, string][] = [], head = ''): Response {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cloud Inbox</title>${head}</head>
<body><h1>Cloud Inbox</h1>
${body}
</body></html>
`, { status, headers: [['Content-Type', 'text/html; charset=utf-8'], ['Cache-Control', 'no-store'],
    ['Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'"], ...headers] });
}

const failed = (reason: 'state' | 'denied' | 'exchange') => {
  log({ event: 'signin', outcome: reason });
  const why = { state: 'the link is invalid, used or expired', denied: 'WorkOS returned no code',
    exchange: 'WorkOS did not complete the sign-in' }[reason];
  return text(400, `Sign-in failed: ${why}. Start again from /delegator/.`, { 'Set-Cookie': stateCookie('', 0) });
};

/** Handles `/` and `/auth/*` under the base path: the owner page and the WorkOS sign-in. */
export async function handlePage(
  request: Request, config: Config, inbox: Pick<Inbox, 'settings'>,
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
  const { apiKey, clientId } = config.workos;

  if (url.pathname === '/auth/signout') {
    if (request.method !== 'POST') return text(405, 'Method not allowed', { Allow: 'POST' });
    return new Response(null, { status: 303, headers: { Location: `${BASE_PATH}/`, 'Set-Cookie': sessionCookie('', 0) } });
  }
  if (url.pathname !== '/auth/signin' && url.pathname !== '/auth/callback') return text(404, 'Not found');
  if (request.method !== 'GET') return text(405, 'Method not allowed', { Allow: 'GET' });

  if (url.pathname === '/auth/signin') {
    const state = await signToken(config.adminSecret, {
      kind: 'state', sub: hex(crypto.getRandomValues(new Uint8Array(16))), exp: now + STATE_TTL_S * 1000 });
    const authorize = new URL(AUTHORIZE_URL);
    authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: `${url.origin}${BASE_PATH}/auth/callback`,
      response_type: 'code', provider: 'authkit', state }).toString();
    return new Response(null, { status: 302, headers: { Location: authorize.href, 'Set-Cookie': stateCookie(state, STATE_TTL_S) } });
  }

  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code');
  if (!state || !timingSafeEqual(state, cookie(request, STATE_COOKIE) ?? '') ||
    !await readToken(config.adminSecret, state, 'state', now)) return failed('state');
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

  const session = await signToken(config.adminSecret, { kind: 'session', sub: userId, exp: now + SESSION_TTL_S * 1000 });
  log({ event: 'signin', outcome: 'signed-in' });
  // A page, not a redirect: a SameSite=Strict cookie isn't sent on a redirect that continues
  // WorkOS's cross-site navigation, so the refresh starts a same-site one.
  return html(200, `<p>Signed in. <a href="${BASE_PATH}/">Continue</a>.</p>`,
    [['Set-Cookie', sessionCookie(session, SESSION_TTL_S)], ['Set-Cookie', stateCookie('', 0)]],
    `<meta http-equiv="refresh" content="0;url=${BASE_PATH}/">`);
}

async function page(request: Request, config: Config, inbox: Pick<Inbox, 'settings'>, now: number): Promise<Response> {
  const signedIn = await ownerSession(request, config, now);
  if (!signedIn && !isAdmin(request, config.adminSecret)) {
    if (config.workos) return html(200, `<p><a href="${BASE_PATH}/auth/signin">Sign in</a> to see the pool settings.</p>`);
    return html(401, '<p>Enter the owner password to see the pool settings.</p>', [['WWW-Authenticate', 'Basic realm="cloud-inbox"']]);
  }
  const settings = await inbox.settings();
  return html(200, `<h2>Pool settings</h2>
${settings ? `<pre>${escape(JSON.stringify(settings, null, 2))}</pre>`
    : '<p>No pool settings saved yet. Run <code>npm run inbox -- settings import</code>.</p>'}
${signedIn ? `<form method="post" action="${BASE_PATH}/auth/signout"><button>Sign out</button></form>` : ''}`);
}
