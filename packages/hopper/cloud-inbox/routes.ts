// Cloud Inbox's webhook route and Runner API. The Worker hands each request here with
// a way to reach the shared queue, so `node:test` can drive the whole route.

import { CONTRACT_VERSION, JOB_KINDS, REFUSAL_STATUS, type FailureReason, type JobKind, type Refusal, type RefusalBody, type UpdateType } from '../contract.ts';
import { isLaunchEvidence } from '../job.ts';
import { parseSettings } from '../settings.ts';
import { hex, isOwner, passwordPrompt, sha256, timingSafeEqual, type Config } from './auth.ts';
import { MAX_UPDATE_CHARS, type AgentEvent, type DelegatedEvent, type JobQueue, type MergeEvent, type Snapshot } from './queue.ts';

const TIMESTAMP_WINDOW_MS = 60_000;
/** Far above any agent session event; anything larger is refused before it's parsed. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** Room for the longest status update in JSON, escapes included. */
const MAX_UPDATE_BYTES = 16 * 1024;
/** Far above a Runner's `status.json`, which keeps ten recent jobs. */
const MAX_SNAPSHOT_BYTES = 64 * 1024;
/** Far above any pool's settings. */
export const MAX_SETTINGS_BYTES = 64 * 1024;
/** Room for a Mac's few hundred worktrees. */
const MAX_IDENTIFIERS = 1000;
/** Room for `MAX_IDENTIFIERS` identifiers in JSON. */
const MAX_STATES_BYTES = 32 * 1024;
/** A Linear issue identifier, like `ABC-123`. */
const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,8}$/;

/** Every Cloud Inbox route lives here, so a shared hostname can route `/hopper/*` to this Worker. */
export const BASE_PATH = '/hopper';

/** The request with the base path removed, or null if it's outside the base path. */
export function underBasePath(request: Request): Request | null {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(`${BASE_PATH}/`)) return null;
  url.pathname = url.pathname.slice(BASE_PATH.length);
  return new Request(url, request);
}

/** The shared queue, as the Durable Object exposes it. */
export type Inbox = Pick<JobQueue, 'webhook' | 'claim' | 'finish' | 'task' | 'update' | 'watch' | 'watching' | 'linkPullRequest' | 'pool' | 'states' | 'settings' | 'versionedSettings' | 'saveSettings' | 'users' | 'overview'>;

// Logs ids and outcomes only: never bodies, headers, tokens or state.
export const log = (fields: Record<string, string>) => console.log(JSON.stringify(fields));
export const text = (status: number, body: string, headers?: HeadersInit) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });

type Payload = {
  type?: unknown;
  action?: unknown;
  oauthClientId?: unknown;
  organizationId?: unknown;
  appUserId?: unknown;
  webhookTimestamp?: unknown;
  agentSession?: { id?: unknown; issueId?: unknown; issue?: { id?: unknown }; creatorId?: unknown; createdAt?: unknown };
  agentActivity?: { id?: unknown; signal?: unknown };
  data?: { issueId?: unknown; metadata?: PullRequest };
  notification?: { id?: unknown; issueId?: unknown; issue?: { id?: unknown }; actorId?: unknown; actor?: { id?: unknown }; createdAt?: unknown };
  updatedFrom?: { metadata?: PullRequest };
};
type PullRequest = { status?: unknown; url?: unknown; repoLogin?: unknown; repoName?: unknown; branch?: unknown };

const filled = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
/** A webhook's `type` or `action` for a log line: a short string, or empty. */
const label = (value: unknown) => typeof value === 'string' ? value.slice(0, 64) : '';
/** Linear's timestamp as epoch milliseconds, or undefined. */
const time = (value: unknown) => (typeof value === 'string' && Date.parse(value)) || undefined;

/**
 * An Inbox notification that an issue was delegated to the app, or null for any other
 * notification, an undelegation included. `actorId` is the person who delegated.
 */
function delegatedEvent({ action, appUserId, notification }: Payload): DelegatedEvent | null {
  if (action !== 'issueAssignedToYou') return null;
  const issueId = notification?.issueId ?? notification?.issue?.id;
  const actorId = notification?.actorId ?? notification?.actor?.id;
  if (!filled(notification?.id) || !filled(issueId)) return null;
  return { action: 'delegated', appUserId: filled(appUserId) ? appUserId : '', notificationId: notification.id, issueId,
    actorId: filled(actorId) ? actorId : undefined, createdAt: time(notification.createdAt) };
}

/** An `Attachment` update that moved a PR to `merged`, or null for any other `Attachment` event. */
function mergeEvent({ action, data, updatedFrom }: Payload): MergeEvent | null {
  const pr = data?.metadata;
  if (action !== 'update' || pr?.status !== 'merged' || !updatedFrom?.metadata || updatedFrom.metadata.status === 'merged') return null;
  const { issueId } = data!;
  if (!filled(issueId) || !filled(pr.url) || !filled(pr.repoLogin) || !filled(pr.repoName) || !filled(pr.branch)) return null;
  return { action: 'merged', issueId, url: pr.url, repo: `${pr.repoLogin}/${pr.repoName}`, branch: pr.branch };
}

async function signatureMatches(secret: string, raw: ArrayBuffer, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, raw)));
  return timingSafeEqual(mac, signature.toLowerCase());
}

/** The body, or null past `limit` bytes. Counts as it reads, since Content-Length may be absent or wrong. */
export async function readBounded(request: Request, limit: number): Promise<ArrayBuffer | null> {
  if (Number(request.headers.get('Content-Length')) > limit) return null;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      reader.cancel().catch(() => {}); // Stop reading; the sender's fate doesn't affect the answer.
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks).arrayBuffer();
}

/** `POST /webhook`: every check runs before the queue sees the event. */
export async function handleWebhook(request: Request, config: Config, inbox: Inbox, now = Date.now()) {
  const reject = (status: number, outcome: string) => {
    log({ event: 'webhook', outcome });
    return text(status, status === 401 ? 'Unauthorized' : status === 413 ? 'Payload too large' : 'Forbidden');
  };
  // Refused before the body is read: only a well-formed HMAC-SHA256 can ever match.
  const signature = request.headers.get('Linear-Signature') ?? '';
  if (!/^[0-9a-f]{64}$/i.test(signature)) return reject(401, 'signature');
  const raw = await readBounded(request, MAX_WEBHOOK_BYTES);
  if (!raw) return reject(413, 'too-large');
  let payload: Payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return text(400, 'Bad request');
  }
  if (typeof payload !== 'object' || payload === null) return text(400, 'Bad request');

  // Data-change events such as `Attachment` carry no `oauthClientId`, so the signature comes first.
  if (!(await signatureMatches(config.app.webhookSecret, raw, signature))) return reject(401, 'signature');
  if (payload.oauthClientId != null && payload.oauthClientId !== config.app.clientId) return reject(401, 'unknown-client');
  const sent = payload.webhookTimestamp;
  if (typeof sent !== 'number' || Math.abs(now - sent) > TIMESTAMP_WINDOW_MS) return reject(401, 'stale');
  if (payload.organizationId !== config.orgId) return reject(403, 'org');

  const { type, action, appUserId, agentSession, agentActivity } = payload;
  if (type === 'Attachment') {
    const merge = mergeEvent(payload);
    const outcome = merge ? await inbox.webhook(merge) : 'ignored';
    log({ event: 'webhook', type, action: label(action), ...(merge && { issue: merge.issueId }), outcome });
    return text(200, 'OK');
  }
  const delegated = type === 'AppUserNotification' ? delegatedEvent(payload) : null;
  if (delegated) {
    const outcome = await inbox.webhook(delegated);
    log({
      event: 'webhook', type: label(type), action: label(action), issue: delegated.issueId,
      notification: delegated.notificationId,
      ...(delegated.createdAt && { createdAt: new Date(delegated.createdAt).toISOString() }),
      outcome,
    });
    return outcome === 'app-user' ? text(403, 'Forbidden') : text(200, 'OK');
  }
  if (type !== 'AgentSessionEvent' || (action !== 'created' && action !== 'prompted')) {
    log({ event: 'webhook', type: label(type), action: label(action), outcome: 'ignored' });
    return text(200, 'OK');
  }
  const sessionId = agentSession?.id;
  if (typeof sessionId !== 'string' || !sessionId) return text(400, 'Bad request');
  const issueId = agentSession?.issue?.id ?? agentSession?.issueId;
  const activityId = agentActivity?.id;
  const stop = agentActivity?.signal === 'stop';
  // A stop needs no id, as a session ends once; it still has to work if the id is ever absent.
  if (action === 'prompted' && !stop && (typeof activityId !== 'string' || !activityId)) return text(400, 'Bad request');
  const event: AgentEvent = {
    action,
    appUserId: typeof appUserId === 'string' ? appUserId : '',
    sessionId,
    issueId: typeof issueId === 'string' && issueId ? issueId : undefined,
    activityId: typeof activityId === 'string' ? activityId : undefined,
    stop,
    creatorId: filled(agentSession?.creatorId) ? agentSession.creatorId : undefined,
    createdAt: time(agentSession?.createdAt),
  };

  const result = await inbox.webhook(event);
  log({
    event: 'webhook', action, session: sessionId,
    ...(event.createdAt && { createdAt: new Date(event.createdAt).toISOString() }),
    outcome: result,
  });
  return result === 'app-user' ? text(403, 'Forbidden') : text(200, 'OK');
}

const refusal = (error: Refusal) => Response.json({ error } satisfies RefusalBody, { status: REFUSAL_STATUS[error] });
const UPDATE_TYPES: readonly string[] = ['thought', 'response', 'error'] satisfies UpdateType[];

/** A status update's `{type, body}`, or null. Any other field is ignored. */
async function readUpdate(request: Request): Promise<{ type: UpdateType; body: string } | 'too-large' | null> {
  const raw = await readBounded(request, MAX_UPDATE_BYTES);
  if (!raw) return 'too-large';
  let parsed: { type?: unknown; body?: unknown } | null;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  const { type, body } = parsed ?? {};
  if (typeof type !== 'string' || !UPDATE_TYPES.includes(type)) return null;
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_UPDATE_CHARS) return null;
  return { type: type as UpdateType, body };
}

/** `{identifiers: [...]}`'s distinct identifiers, or null unless it holds 1 to `MAX_IDENTIFIERS` well-formed ones. */
async function readIdentifiers(request: Request): Promise<string[] | 'too-large' | null> {
  const raw = await readBounded(request, MAX_STATES_BYTES);
  if (!raw) return 'too-large';
  let parsed: { identifiers?: unknown } | null;
  try { parsed = JSON.parse(new TextDecoder().decode(raw)); } catch { return null; }
  const list = parsed?.identifiers;
  if (!Array.isArray(list) || !list.length || list.length > MAX_IDENTIFIERS) return null;
  if (!list.every((id) => typeof id === 'string' && IDENTIFIER.test(id))) return null;
  return [...new Set(list as string[])];
}

/**
 * `GET /pool` for a viewer or a machine. For a machine only: `POST /issues/states`,
 * `POST /jobs/claim` with the Runner's status snapshot as its body, and named operations on a claimed job: `GET /jobs/<id>/task|watch`,
 * `POST /jobs/<id>/updates|pull-request|launched|failed`, each with `?claimId=<claimId>`.
 * `watch` also takes `&idle=true`: no agent is working in the launch's worktree.
 * The machine comes only from the bearer secret that matched, and the issue and session
 * only from the job, never from the request.
 */
export async function handleRunner(request: Request, config: Config, inbox: Inbox) {
  const response = await answerRunner(request, config, inbox);
  // Every answer carries the contract version, so a Runner can tell when it's behind or ahead.
  response.headers.set('Factory-Contract-Version', String(CONTRACT_VERSION));
  return response;
}

async function answerRunner(request: Request, config: Config, inbox: Inbox): Promise<Response> {
  const header = request.headers.get('Authorization') ?? '';
  const secret = header.startsWith('Bearer ') ? header.slice(7) : '';
  let machine: string | undefined;
  let viewer = false;
  // Compare against every machine and viewer, so the time taken doesn't say which matched.
  for (const [name, bearerSecret] of Object.entries(config.machines)) {
    if (timingSafeEqual(secret, bearerSecret)) machine = name;
  }
  const hash = await sha256(secret);
  for (const viewerHash of Object.values(config.viewers ?? {})) {
    if (secret && timingSafeEqual(hash, viewerHash)) viewer = true;
  }
  if (!machine && !viewer) {
    log({ event: 'runner', outcome: 'unauthorized' });
    return text(401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });
  }

  const url = new URL(request.url);
  const [, route, id, op, ...rest] = url.pathname.split('/');
  const method = request.method;

  if (route === 'pool' && method === 'GET' && id === undefined) {
    return Response.json(await inbox.pool(Object.keys(config.machines)), { headers: { 'Cache-Control': 'no-store' } });
  }
  // A viewer reads the pool and nothing else.
  if (!machine) {
    log({ event: 'runner', outcome: 'viewer-refused' });
    return text(403, 'Forbidden');
  }

  if (route === 'issues') {
    if (method !== 'POST' || id !== 'states' || op !== undefined) return text(404, 'Not found');
    const identifiers = await readIdentifiers(request);
    if (identifiers === 'too-large') return text(413, 'Payload too large');
    if (!identifiers) return text(400, `Expected {identifiers: 1-${MAX_IDENTIFIERS} identifiers like ABC-123}`);
    const states = await inbox.states(identifiers);
    if (!states) {
      log({ event: 'states', machine, outcome: 'linear' });
      return refusal('linear');
    }
    const unknown = Object.values(states).filter((state) => state === 'unknown').length;
    log({ event: 'states', machine, outcome: 'ok', asked: String(identifiers.length), unknown: String(unknown) });
    return Response.json(states);
  }

  if (method === 'GET' && route === 'jobs' && id === 'watching' && op === undefined) {
    return Response.json(await inbox.watching(machine));
  }

  if (method === 'POST' && route === 'jobs' && id === 'claim' && op === undefined) {
    // Every poll is one claim: its snapshot marks the machine seen. Absent or unknown kinds claim nothing.
    const raw = await readBounded(request, MAX_SNAPSHOT_BYTES);
    if (!raw) return text(413, 'Payload too large');
    let snapshot: unknown;
    try { snapshot = JSON.parse(new TextDecoder().decode(raw)); } catch { snapshot = null; }
    if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) return text(400, 'Expected a JSON object');
    const asked = (url.searchParams.get('kinds') ?? '').split(',').filter((kind): kind is JobKind => JOB_KINDS.includes(kind as JobKind));
    const job = await inbox.claim(machine, snapshot as Snapshot, [...new Set(asked)]);
    // Without settings a Runner can't take a job, so the job keeps waiting. Settings are never removed, only replaced.
    if (job === 'no-settings') {
      log({ event: 'claim', machine, outcome: 'no-settings' });
      return refusal('no-settings');
    }
    log({ event: 'claim', machine, outcome: job ? 'claimed' : 'empty', ...(job && { session: job.sessionId }) });
    return job ? Response.json(job) : new Response(null, { status: 204 });
  }
  const operation = `${method} ${op}`;
  const known = ['GET task', 'GET watch', 'POST updates', 'POST pull-request', 'POST launched', 'POST failed'];
  if (route !== 'jobs' || !id || id === 'claim' || !known.includes(operation) || rest.length) return text(404, 'Not found');
  const claimId = url.searchParams.get('claimId');
  if (!claimId) return text(400, 'claimId is required');
  const done = (outcome: string, extra?: Record<string, string>) =>
    log({ event: op!, machine: machine!, session: id, outcome, ...extra });
  const refused = (reason: Refusal) => {
    done(reason);
    return refusal(reason);
  };

  if (op === 'launched' || op === 'failed') {
    let launch;
    let reason: FailureReason | undefined;
    const body = await request.text();
    if (op === 'launched' && body) {
      try { launch = JSON.parse(body); } catch { return text(400, 'Invalid launch evidence'); }
      if (!isLaunchEvidence(launch)) return text(400, 'Invalid launch evidence');
    }
    if (op === 'failed' && body) {
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { return text(400, 'Invalid failure reason'); }
      if (typeof parsed !== 'object' || parsed === null || (parsed as { reason?: unknown }).reason !== 'agent-working') {
        return text(400, 'Invalid failure reason');
      }
      reason = 'agent-working';
    }
    const recorded = await inbox.finish(machine, id, claimId, op, launch, reason);
    if (!recorded) return refused('not-claimed');
    done('recorded', reason ? { reason } : undefined);
    return new Response(null, { status: 204 });
  }
  if (op === 'updates') {
    const update = await readUpdate(request);
    if (update === 'too-large') return text(413, 'Payload too large');
    if (!update) return text(400, `Expected {type: thought|response|error, body: 1-${MAX_UPDATE_CHARS} characters}`);
    const result = await inbox.update(machine, id, claimId, update.type, update.body);
    if (result !== 'queued') return refused(result);
    done('queued', { type: update.type });
    return new Response(null, { status: 202 });
  }
  if (op === 'pull-request') {
    const result = await inbox.linkPullRequest(machine, id, claimId);
    if (typeof result === 'string') return refused(result);
    done('opened');
    return Response.json(result);
  }
  const result = op === 'task' ? await inbox.task(machine, id, claimId) : await inbox.watch(machine, id, claimId, url.searchParams.get('idle') === 'true');
  if (typeof result === 'string') return refused(result);
  done('ok');
  return Response.json(result);
}

/** The owner's `GET /settings` and `PUT /settings`: the pool settings every claim carries. */
export async function handleSettings(request: Request, config: Config, inbox: Pick<Inbox, 'settings' | 'saveSettings'>, now = Date.now()) {
  if (!await isOwner(request, config, now)) {
    log({ event: 'settings', outcome: 'unauthorized' });
    return text(401, 'Owner authentication required.', passwordPrompt(config));
  }
  if (request.method === 'GET') {
    const settings = await inbox.settings();
    return settings ? Response.json(settings, { headers: { 'Cache-Control': 'no-store' } }) : text(404, 'No settings saved yet');
  }
  if (request.method !== 'PUT') return text(405, 'Method not allowed', { Allow: 'GET, PUT' });
  const raw = await readBounded(request, MAX_SETTINGS_BYTES);
  if (!raw) return text(413, 'Payload too large');
  let settings;
  try {
    settings = parseSettings(JSON.parse(new TextDecoder().decode(raw)));
  } catch (error) {
    log({ event: 'settings', outcome: 'invalid' });
    return text(400, error instanceof SyntaxError ? 'settings must be valid JSON' : (error as Error).message);
  }
  await inbox.saveSettings(settings);
  log({ event: 'settings', outcome: 'saved' });
  return new Response(null, { status: 204 });
}
