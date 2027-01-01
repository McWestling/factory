// The Cloud Inbox Worker: routes /install, /callback, /status and /disconnect to the one
// Durable Object, which holds the Hopper app's Linear install, token, shared job
// queue, pool status and pool settings. /webhook, the Runner API, /issues/states, /pool and /settings are handled in routes.ts;
// the owner page at /, its section forms under /settings/<section> and its WorkOS sign-in under /auth/ in page.ts.

import { DurableObject } from 'cloudflare:workers';
import type { FailureReason, JobKind, Outcome, UpdateType } from '../contract.ts';
import type { LaunchEvidence } from '../job.ts';
import type { PoolSettings } from '../settings.ts';
import { AppAuth, isOwner, passwordPrompt, readConfig, type InstallResult } from './auth.ts';
import { handlePage, handleSectionPage } from './page.ts';
import { JobQueue, type AgentEvent, type DelegatedEvent, type MergeEvent, type Snapshot } from './queue.ts';
import { BASE_PATH, handleRunner, handleSettings, handleWebhook, log, text, underBasePath, type Inbox } from './routes.ts';

interface Env {
  MACHINE: DurableObjectNamespace<Machine>;
  LINEAR_ORG_ID?: string;
  ADMIN_SECRET?: string;
  LINEAR_CLIENT_ID?: string;
  LINEAR_CLIENT_SECRET?: string;
  LINEAR_WEBHOOK_SECRET?: string;
  MACHINES?: string;
  VIEWERS?: string;
  /** Optional: lets the PR check read private repos. */
  GITHUB_TOKEN?: string;
  /** The GitHub App Autopilot writes as. The key is read here and held in memory only. */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Optional, together: WorkOS AuthKit sign-in for the owner page. */
  WORKOS_API_KEY?: string;
  WORKOS_CLIENT_ID?: string;
  /** JSON array of the WorkOS user ids that are owners. Without it WorkOS sign-in lets nobody in. */
  WORKOS_OWNER_IDS?: string;
  /** Signs owner sessions. Without it WorkOS sign-in lets nobody in. */
  SESSION_SECRET?: string;
}

/**
 * The one Durable Object's name. Not a valid machine name, so it never reaches the
 * storage of a per-machine object from before the shared queue; that storage is unused.
 * Changing it starts an empty object: reconnect Linear and import the pool settings again.
 */
const INBOX = 'Hopper';

const FAILURES: Record<Extract<InstallResult, { ok: false }>['reason'], string> = {
  state: 'Install failed: the link is invalid, used or expired. Start again from /install.',
  reinstall: 'Install failed: Hopper is already installed. Reinstall with the admin secret.',
  superseded: 'Install failed: another install finished first. Start again from /install.',
  exchange: 'Install failed: Linear did not complete the token exchange.',
  org: 'Install failed: the app was installed in the wrong workspace.',
};

export default {
  async fetch(incoming, env): Promise<Response> {
    const request = underBasePath(incoming);
    if (!request) return text(404, 'Not found');
    const config = readConfig({ ...env });
    if (typeof config === 'string') {
      log({ event: 'config', outcome: config });
      return text(503, 'Cloud Inbox is not configured');
    }

    const url = new URL(request.url);
    const [, route, ...rest] = url.pathname.split('/');
    const stub = env.MACHINE.get(env.MACHINE.idFromName(INBOX));
    const inbox: Inbox = {
      webhook: (event) => stub.webhook(event),
      claim: (machine, snapshot, kinds) => stub.claim(machine, snapshot, kinds),
      finish: (machine, id, claimId, outcome, launch, reason) => stub.finish(machine, id, claimId, outcome, launch, reason),
      task: (machine, id, claimId) => stub.task(machine, id, claimId),
      update: (machine, id, claimId, type, body) => stub.update(machine, id, claimId, type, body),
      watch: (machine, id, claimId, idle) => stub.watch(machine, id, claimId, idle),
      watching: (machine) => stub.watching(machine),
      linkPullRequest: (machine, id, claimId) => stub.linkPullRequest(machine, id, claimId),
      pool: (names) => stub.pool(names),
      states: (identifiers) => stub.states(identifiers),
      settings: () => stub.settings(),
      versionedSettings: () => stub.versionedSettings(),
      saveSettings: (settings, expected) => stub.saveSettings(settings, expected),
      users: () => stub.users(),
      overview: () => stub.overview(),
    };
    if (url.pathname === '/webhook' && request.method === 'POST') return handleWebhook(request, config, inbox);
    if (route === 'jobs' || route === 'pool' || route === 'issues') return handleRunner(request, config, inbox);

    // Only owner routes follow. A browser resends a saved owner password on a request from another
    // site, so refuse a foreign `Origin` on all of them. Some GETs change something too (`/install`, the
    // sign-in and both callbacks). Setup commands and a redirect back from Linear or WorkOS send none.
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) {
      log({ event: 'owner', outcome: 'foreign-origin' });
      return text(403, 'Forbidden');
    }
    if (route === 'settings') return rest.length ? handleSectionPage(request, config, inbox) : handleSettings(request, config, inbox);
    if (url.pathname === '/' || route === 'auth') return handlePage(request, config, inbox);

    if (!rest.length && ((route === 'status' && request.method === 'GET') || (route === 'disconnect' && request.method === 'POST'))) {
      if (!await isOwner(request, config)) return text(401, 'Owner authentication required.');
      try {
        if (route === 'status') return Response.json(await stub.status(), { headers: { 'Cache-Control': 'no-store' } });
        await stub.disconnect();
        return text(200, 'Disconnected; Linear access and refresh are revoked. Stored jobs are preserved.');
      } catch {
        return text(502, route === 'status'
          ? 'Linear access could not be verified. Check workspace and app access, then reconnect.'
          : 'Revocation could not be confirmed. Access is blocked locally; retry disconnect or revoke the app in Linear.');
      }
    }

    if (request.method !== 'GET' || rest.length || (route !== 'install' && route !== 'callback')) return text(404, 'Not found');

    const redirectUri = `${url.origin}${BASE_PATH}/callback`;

    if (route === 'install') {
      const location = await stub.startInstall(redirectUri, await isOwner(request, config));
      if (!location) {
        log({ event: 'install', outcome: 'unauthorized' });
        return text(401, 'Installation requires the admin secret.', passwordPrompt(config));
      }
      return Response.redirect(location, 302);
    }

    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (!state || !code) {
      log({ event: 'install', outcome: 'denied' });
      return text(400, 'Install failed: Linear returned no code.');
    }
    const result = await stub.completeInstall(state, code, redirectUri);
    log({ event: 'install', outcome: result.ok ? 'installed' : result.reason });
    return result.ok ? text(200, 'Installed Hopper. Cloud Inbox holds the Linear credentials.') : text(400, FAILURES[result.reason]);
  },
} satisfies ExportedHandler<Env>;

/**
 * The one Durable Object, holding the Hopper app's token and the shared queue. The
 * only place the token is refreshed. Its class keeps the name from per-machine days, so
 * no Wrangler migration is needed.
 */
export class Machine extends DurableObject<Env> {
  #auth?: AppAuth;
  #queue?: JobQueue;

  get #app(): AppAuth {
    const config = readConfig({ ...this.env });
    if (typeof config === 'string') throw new Error('Cloud Inbox is not configured');
    return (this.#auth ??= new AppAuth(this.ctx.storage, config.app, config.orgId));
  }

  get #jobs(): JobQueue {
    return (this.#queue ??= new JobQueue(this.ctx.storage.sql, this.#app, (at) => void this.ctx.storage.setAlarm(at),
      undefined, undefined, this.env.GITHUB_TOKEN || undefined,
      this.env.GITHUB_APP_ID && this.env.GITHUB_APP_PRIVATE_KEY
        ? { appId: this.env.GITHUB_APP_ID, privateKey: this.env.GITHUB_APP_PRIVATE_KEY } : undefined));
  }

  startInstall(redirectUri: string, admin: boolean) { return this.#app.startInstall(redirectUri, admin); }

  completeInstall(state: string, code: string, redirectUri: string) { return this.#app.completeInstall(state, code, redirectUri); }

  status() { return this.#app.status(); }

  disconnect() { return this.#app.disconnect(); }

  /** Delivers the outbox. Fires right after a queue change and again for each retry. */
  // The outbox first, then Autopilot, which needs no Runner. Neither stops the other.
  async alarm() {
    try { await this.#jobs.deliver(); } finally { await this.#jobs.autopilot(); }
  }

  webhook(event: AgentEvent | MergeEvent | DelegatedEvent) { return this.#jobs.webhook(event); }

  claim(machine: string, snapshot: Snapshot, kinds: readonly JobKind[]) { return this.#jobs.claim(machine, snapshot, kinds); }

  finish(machine: string, id: string, claimId: string, outcome: Outcome, launch?: LaunchEvidence, reason?: FailureReason) {
    return this.#jobs.finish(machine, id, claimId, outcome, launch, reason);
  }

  task(machine: string, id: string, claimId: string) { return this.#jobs.task(machine, id, claimId); }

  update(machine: string, id: string, claimId: string, type: UpdateType, body: string) {
    return this.#jobs.update(machine, id, claimId, type, body);
  }

  watch(machine: string, id: string, claimId: string, idle?: boolean) { return this.#jobs.watch(machine, id, claimId, idle); }

  watching(machine: string) { return this.#jobs.watching(machine); }

  linkPullRequest(machine: string, id: string, claimId: string) { return this.#jobs.linkPullRequest(machine, id, claimId); }

  pool(names: string[]) { return this.#jobs.pool(names); }

  states(identifiers: string[]) { return this.#jobs.states(identifiers); }

  settings() { return this.#jobs.settings(); }

  versionedSettings() { return this.#jobs.versionedSettings(); }

  saveSettings(settings: PoolSettings, expected?: number) { return this.#jobs.saveSettings(settings, expected); }

  users() { return this.#jobs.users(); }

  overview() { return this.#jobs.overview(); }
}
