// Hopper Runner: claims one Cloud Inbox job at a time, checks it, starts the issue's
// agent in a new Orca worktree (or in the existing worktree on a retry, review or closeout),
// and reports the outcome back through Cloud Inbox.
// It holds no Linear credential. Everything Cloud Inbox sends is untrusted input.

import { execFile, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { CONTRACT_VERSION, ENDED_STATUSES, JOB_KINDS, LIVE_STATUSES, PULL_REQUEST, REFUSAL_STATUS, type ClaimedJob, type FailureBody, type FailureReason, type Head, type IssueStates, type JobKind, type Outcome as JobOutcome, type Refusal, type Task, type UpdateType, type Watch, type Watching } from '../contract.ts';
import { isLaunchEvidence, type Claim, type LaunchEvidence } from '../job.ts';
import { matchModel, parseIssue, readTag, type HopperIssue, type Level } from '../parse-issue.ts';
import { parseSettings, SETTING_KEYS, type ModelSettings, type PoolSettings } from '../settings.ts';

export const CONFIG_PATH = join(homedir(), '.config', 'factory-hopper', 'config.json');
const POLL_MS = 15_000;
/** Cloud Inbox's history window: a session not reclaimed by then never will be. */
const LAUNCH_KEEP_MS = 30 * 24 * 60 * 60_000;
const RETRY = 'Fix it and delegate again to retry.';
const DELEGATED = 'Delegated run: nobody is watching this session.';
/** Orca's id for a launch whose reply was lost, replayed with `--retry-launch`. */
const OPERATION = /^\d{13}-[0-9a-f]{32}$/;
const ATTENDED = 'Attended run: a person will join this session in Orca. Ask every question with your question tool (AskUserQuestion) and wait for the answer.';
export const NOT_ALLOWED = "This machine doesn't accept dispatches from you.";

/** This machine's `config.json`. The pool settings come from Cloud Inbox with each claim. */
export type RunnerConfig = {
  inboxUrl: string;
  bearerSecret: string;
  /** The Linear app's name, as Cloud Inbox's queued thought shows it. */
  machine: string;
  /** Optional Claude Code settings written into `.claude/settings.local.json` before follow-up launches. */
  leanSettings?: Record<string, unknown>;
  /** Pool settings still in `config.json`: ignored, and named once in the start log. */
  moved?: string[];
};

/** `input` goes to the command's stdin; `cwd` is where it runs. */
export type Exec = (file: string, args: string[], timeoutMs: number, options?: { input?: string; cwd?: string }) => Promise<{ stdout: string }>;
const run = promisify(execFile);
/** The real `Exec`: no shell, so arguments and input reach the command unchanged. */
export const execFileWith: Exec = (file, args, timeout, { input, cwd } = {}) => {
  const running = run(file, args, { timeout, maxBuffer: 4 * 1024 * 1024, cwd });
  // A command that exits before reading its input mustn't crash the Runner with EPIPE.
  if (input !== undefined) running.child.stdin?.on('error', () => {}).end(input);
  return running;
};
export type Deps = {
  fetch: typeof fetch;
  exec: Exec;
  log: (fields: Record<string, string | number>) => void;
  /** Private file of launch intents and outcomes, keyed by session id. */
  launches: string;
  watches: string;
  status: string;
  paused: string;
  /** The Fable check's criteria file, `docs/fable-check.md` in the Factory checkout. */
  criteria?: string;
  /** Setup's drain request; the acknowledgment is written beside it as `<drain>.ack`. */
  drain?: string;
  /** The Factory checkout this Runner was installed from, and how to start its setup script apart from this process. */
  update?: { checkout: string; start: (setupScript: string, failed: () => void) => void };
  now?: () => number;
};

type Outcome = { identifier: string | null; outcome: string; stage?: Stage; time: string };
type ReportsStatus = 'serving' | 'port-in-use' | 'failed';
type Status = {
  version: 1; updatedAt: string; pid: number;
  inbox: { status: 'ok' | 'unreachable'; lastOkAt: string | null };
  paused: boolean;
  current: { identifier: string; sessionId: string } | null;
  watching: { identifier: string; since: string }[];
  /** Why this Runner and Cloud Inbox are on different contract versions, and what happens next. */
  notice: string | null;
  reports: ReportsStatus | null;
  lastError: Outcome | null;
  recent: Outcome[];
};
const statuses = new WeakMap<Deps, Status>();
const failedStatusWrites = new WeakSet<Deps>();
const time = (deps: Deps) => new Date((deps.now ?? Date.now)()).toISOString();
const safeId = (id: string) => /^[\w-]{1,200}$/.test(id) ? id : null;
function status(deps: Deps): Status {
  let value = statuses.get(deps);
  if (!value) {
    value = { version: 1, updatedAt: time(deps), pid: process.pid,
      inbox: { status: 'unreachable', lastOkAt: null }, paused: false,
      current: null, watching: [], notice: null, reports: null, lastError: null, recent: [] };
    statuses.set(deps, value);
  }
  return value;
}

/** A disposable projection: failure must never affect launch or watch recovery. */
function writeStatus(deps: Deps) {
  try {
    const value = status(deps);
    value.updatedAt = time(deps);
    value.paused = existsSync(deps.paused);
    value.notice = notice(deps);
    try {
      // Only launches still waiting for a PR: an opened one is nothing to wait for.
      value.watching = Object.values(readWatches(deps)).filter((job) => !job.opened).map((job) => ({
        identifier: job.identifier ?? safeId(job.issueId) ?? 'unknown', since: new Date(job.at).toISOString(),
      }));
    } catch { /* Keep the last readable watch projection. */ }
    mkdirSync(dirname(deps.status), { recursive: true, mode: 0o700 });
    rmSync(`${deps.status}.tmp`, { force: true });
    writeFileSync(`${deps.status}.tmp`, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(`${deps.status}.tmp`, deps.status);
  } catch {
    if (!failedStatusWrites.has(deps)) {
      failedStatusWrites.add(deps);
      deps.log({ event: 'status', outcome: 'status-write-failed' });
    }
  }
}

export function startStatusHeartbeat(deps: Deps) {
  writeStatus(deps);
  return setInterval(() => { writeStatus(deps); acknowledgeDrain(deps); }, 10_000);
}

const active = new WeakMap<Deps, number>();

/** Counts claim and watch work, so a drain is acknowledged only between operations. */
async function busy<T>(deps: Deps, work: () => Promise<T>): Promise<T> {
  active.set(deps, (active.get(deps) ?? 0) + 1);
  try { return await work(); }
  finally { active.set(deps, active.get(deps)! - 1); acknowledgeDrain(deps); }
}

/** An unexpired setup request's nonce. While it stands, no claim or watch check starts. */
function drainRequest(deps: Deps): string | null {
  if (!deps.drain) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(deps.drain, 'utf8'));
    return isObject(value) && isText(value.nonce) && typeof value.until === 'number'
      && value.until > (deps.now ?? Date.now)() ? value.nonce : null;
  } catch { return null; }
}

/** Acknowledges a drain only with nothing in flight: no claim, job or watch check. Saved watches resume after a restart. */
export function acknowledgeDrain(deps: Deps) {
  const nonce = drainRequest(deps);
  if (!nonce || active.get(deps) || status(deps).current) return;
  try { readWatches(deps); } catch { return; }
  try {
    rmSync(`${deps.drain}.ack.tmp`, { force: true });
    writeFileSync(`${deps.drain}.ack.tmp`, JSON.stringify({ nonce, pid: process.pid }), { mode: 0o600, flag: 'wx' });
    renameSync(`${deps.drain}.ack.tmp`, `${deps.drain}.ack`);
  } catch { deps.log({ event: 'drain', outcome: 'drain-ack-failed' }); }
}

const IDENTIFIER = /^[A-Z][A-Z0-9]*-[0-9]+$/;
// Every segment starts alphanumeric, so the last one is safe as `--name` too.
const BRANCH = /^[A-Za-z0-9][\w.-]*(\/[A-Za-z0-9][\w.-]*)*$/;

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads and checks the config, throwing with a reason (never a value) when it's unusable. */
export function loadConfig(path = CONFIG_PATH): RunnerConfig {
  let mode: number;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    throw new Error(`no config at ${path}`);
  }
  if (mode !== 0o600) throw new Error(`${path} must have mode 600 (chmod 600 it)`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (!isObject(raw)) throw new Error('config must be a JSON object');
  const fail = (key: string, expected: string): never => {
    throw new Error(`config \`${key}\` must be ${expected}`);
  };

  const { inboxUrl, bearerSecret, machine, leanSettings } = raw;
  let url: URL | undefined;
  try {
    url = new URL(String(inboxUrl));
  } catch {}
  if (!url || url.protocol !== 'https:' || url.search || url.hash) fail('inboxUrl', 'an https URL with no query');
  if (!isText(bearerSecret)) fail('bearerSecret', 'a nonempty string');
  if (!isText(machine)) fail('machine', 'a nonempty string');
  if (leanSettings !== undefined && !isObject(leanSettings)) fail('leanSettings', 'a JSON object');
  const moved = SETTING_KEYS.filter((key) => Object.hasOwn(raw, key));
  return {
    inboxUrl: url!.href.replace(/\/+$/, ''),
    bearerSecret: bearerSecret as string,
    machine: machine as string,
    ...(leanSettings !== undefined ? { leanSettings: leanSettings as Record<string, unknown> } : {}),
    ...(moved.length ? { moved } : {}),
  };
}

/** The start log, after one line naming any pool settings left in `config.json` (never their values). */
export function logStart(config: RunnerConfig, log: Deps['log']) {
  if (config.moved?.length) log({ event: 'config', outcome: 'moved-keys', keys: config.moved.join(',') });
  log({ event: 'start', outcome: 'ok' });
}

class RefusalError extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(`cloud-inbox-${REFUSAL_STATUS[reason]}`);
    this.reason = reason;
  }
}

const isRefusal = (value: unknown): value is Refusal =>
  typeof value === 'string' && Object.hasOwn(REFUSAL_STATUS, value);

const isOpened = (value: unknown): value is true | undefined => value === undefined || value === true;
const isHead = (value: unknown): value is Head => isObject(value) && typeof value.sha === 'string' && /^[0-9a-f]{40,64}$/.test(value.sha)
  && typeof value.draft === 'boolean' && typeof value.reviewed === 'boolean'
  && ['success', 'pending', 'failure', 'none'].includes(value.verifier as string);

/** The Runner API from Cloud Inbox. Every operation on a job carries its claim id. */
function inbox(config: RunnerConfig, deps: Deps) {
  const call = async (method: string, path: string, body?: unknown) => {
    let response: Response;
    try {
      response = await deps.fetch(`${config.inboxUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${config.bearerSecret}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      const version = response.headers.get('Factory-Contract-Version') ?? '';
      versions(deps).inbox = /^\d+$/.test(version) ? Number(version) : null;
      if (!response.ok) {
        const refused: unknown = response.status === 409 || response.status === 502
          ? await response.json().catch(() => null)
          : null;
        if (isObject(refused) && isRefusal(refused.error) && REFUSAL_STATUS[refused.error] === response.status) {
          throw new RefusalError(refused.error);
        }
        throw new Error(`cloud-inbox-${response.status}`);
      }
      status(deps).inbox = { status: 'ok', lastOkAt: time(deps) };
    } catch (error) {
      // A named 409 is Cloud Inbox answering, so the menu bar doesn't show it as unreachable.
      if (error instanceof RefusalError && REFUSAL_STATUS[error.reason] === 409) status(deps).inbox = { status: 'ok', lastOkAt: time(deps) };
      else status(deps).inbox.status = 'unreachable';
      throw error;
    }
    return response;
  };
  const job = (claim: Claim, op: string) =>
    `/jobs/${encodeURIComponent(claim.sessionId)}/${op}?claimId=${encodeURIComponent(claim.claimId)}`;
  return {
    /** Claims a job of `kinds`, sending the status snapshot that tells the pool this Mac is still in it. */
    async claim(kinds: readonly JobKind[]): Promise<ClaimedJob | 'no-settings' | null> {
      let response: Response;
      try {
        response = await call('POST', `/jobs/claim?kinds=${kinds.join(',')}`, status(deps));
      } catch (error) {
        if (error instanceof RefusalError && error.reason === 'no-settings') return 'no-settings';
        throw error;
      }
      if (response.status === 204) return null;
      const claim = await response.json() as Partial<ClaimedJob>;
      if (!isText(claim.issueId) || !isText(claim.sessionId) || !isText(claim.claimId)) throw new Error('cloud-inbox-claim');
      // Checked again here: model ids and the skill reach argv.
      let settings: PoolSettings;
      try { settings = parseSettings(claim.settings); } catch { throw new Error('cloud-inbox-settings'); }
      return { issueId: claim.issueId, sessionId: claim.sessionId, claimId: claim.claimId, settings };
    },
    async task(claim: Claim): Promise<Partial<Task>> {
      const task: unknown = await (await call('GET', job(claim, 'task'))).json();
      if (!isObject(task)) throw new Error('cloud-inbox-task');
      return task as Partial<Task>;
    },
    update: (claim: Claim, type: UpdateType, body: string) => call('POST', job(claim, 'updates'), { type, body }),
    finish: (claim: Claim, outcome: JobOutcome, body?: LaunchEvidence | FailureBody) => call('POST', job(claim, outcome), body),
    watching: async () => {
      const value: unknown = await (await call('GET', '/jobs/watching')).json();
      if (!Array.isArray(value) || !value.every((entry) => isObject(entry) && isText(entry.sessionId)
        && isText(entry.issueId) && isText(entry.claimId) && typeof entry.at === 'number' && Number.isFinite(entry.at)
        && (entry.launch === undefined || isLaunchEvidence(entry.launch)) && isOpened(entry.opened))) {
        throw new Error('cloud-inbox-watching');
      }
      return value as Watching[];
    },
    /** `idle`: no agent is working in the launch's worktree. */
    watch: async (claim: Claim, idle: boolean) => {
      const value: unknown = await (await call('GET', `${job(claim, 'watch')}${idle ? '&idle=true' : ''}`)).json();
      if (!isObject(value) || !isText(value.sessionStatus) || (value.issueState !== undefined && !isText(value.issueState)) || !Array.isArray(value.pullRequests)
        || !value.pullRequests.every((url) => typeof url === 'string' && PULL_REQUEST.test(url))
        || !isOpened(value.opened) || (value.head !== undefined && !isHead(value.head))
        || (value.waiting !== undefined && value.waiting !== 'review' && value.waiting !== 'fix')) {
        throw new Error('cloud-inbox-watch');
      }
      return value as Watch;
    },
    states: async (identifiers: string[]) => {
      const value: unknown = await (await call('POST', '/issues/states', { identifiers })).json();
      if (!isObject(value) || !Object.values(value).every(isText)) throw new Error('cloud-inbox-states');
      return value as IssueStates;
    },
    /** Links the PR and posts `Opened <url>.` in one request: the URL, or why it didn't. */
    open: async (claim: Claim): Promise<string | 'ended' | 'no-pr'> => {
      let response: Response;
      try {
        response = await call('POST', job(claim, 'pull-request'));
      } catch (error) {
        if (error instanceof RefusalError && (error.reason === 'ended' || error.reason === 'no-pr')) return error.reason;
        throw error;
      }
      const value: unknown = await response.json().catch(() => null);
      if (!isObject(value) || typeof value.url !== 'string'
        || !PULL_REQUEST.test(value.url)) throw new Error('cloud-inbox-pr');
      return value.url;
    },
  };
}

/** How Orca starts a configured model; Luna runs at high effort or more. */
function settings(pool: PoolSettings, model: string) {
  const { agent, model: id, effort: configuredEffort } = pool.models[model]!;
  const effort = agent === 'codex' && /(?:^|-)luna(?:-|$)/i.test(id)
    && !['high', 'xhigh', 'max'].includes(configuredEffort ?? '') ? 'high' : configuredEffort;
  return { agent, id, effort };
}

/** A `session` window blocks its provider's models at this percent, for every launch. */
const SESSION_CAP = 90;
/** Weekly windows block at these percents, so lower levels leave a reserve for higher ones. Refine launches and the Fable entry run at `deep`. */
const WEEKLY_CAP: Record<Level, number> = { light: 70, standard: 80, deep: 90 };
/** Use it or lose it: a provider's `weekly` window that resets within this long, and is under this percent used. */
const SOON_MS = 24 * 60 * 60_000;
const SOON_UNDER = 75;
/** A provider's reading older than this is no reading. */
const USAGE_MAX_AGE_MS = 60 * 60_000;

type UsageWindow = { used: number; resetsAt?: number };
/** Each provider Orca has a reading for, by its `rateLimits` key, which is the agent's name: the reading's age and its windows. */
type Usage = Map<string, { ageMs: number; windows: Record<string, UsageWindow> }>;

/**
 * Every provider's usage windows from `orca account list --json`. A provider has no reading, and is left out, when the
 * command fails, its `status` isn't `ok`, its `updatedAt` is over an hour old, or it has no usable window. A window whose `resetsAt` has passed counts as 0% used. The shape is undocumented, so read defensively.
 */
async function readUsage(deps: Pick<Deps, 'exec' | 'now'>): Promise<Usage> {
  const usage: Usage = new Map();
  try {
    const reply = JSON.parse((await deps.exec('orca', ['account', 'list', '--json'], 30_000)).stdout);
    const limits: unknown = reply?.ok === true ? reply.result?.rateLimits : undefined;
    const now = (deps.now ?? Date.now)();
    for (const [provider, reading] of Object.entries(isObject(limits) ? limits : {})) {
      if (!isObject(reading) || reading.status !== 'ok' || typeof reading.updatedAt !== 'number') continue;
      const ageMs = now - reading.updatedAt;
      if (!(ageMs <= USAGE_MAX_AGE_MS)) continue;
      const windows: Record<string, UsageWindow> = {};
      for (const [name, window] of Object.entries(reading)) {
        if (!/^(session|weekly|.+Weekly)$/.test(name) || !isObject(window)) continue;
        const { usedPercent: used, resetsAt } = window;
        if (typeof used !== 'number' || !Number.isFinite(used)) continue;
        if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) windows[name] = { used };
        else windows[name] = resetsAt <= now ? { used: 0 } : { used, resetsAt };
      }
      if (Object.keys(windows).length) usage.set(provider, { ageMs, windows });
    }
  } catch { /* No reading for any provider. */ }
  return usage;
}

type Reading = { window: string; label: string; used: number; cap: number; resetsAt?: number };
/** One model judged against a usage reading. `at` is the window that blocks it, or the weekly window about to reset. */
type Candidate = { name: string; verdict: 'open' | 'blocked' | 'use-or-lose' | 'no-reading'; readings: Reading[]; at?: Reading };

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Judges a configured model at a level. Its provider's `session` and `weekly` windows cover it, and so does a
 * `<name>Weekly` window when the model's id contains `<name>`: `fableWeekly` covers Fable. It is blocked when any
 * covering window is at or over its cap, and in use-it-or-lose-it state when it isn't blocked and its provider's
 * `weekly` window resets within 24 hours under 75% used.
 */
function judgeModel(usage: Usage, pool: PoolSettings, name: string, level: Level, now: number): Candidate {
  const { agent, model: id } = pool.models[name]!;
  const provider = usage.get(agent);
  if (!provider) return { name, verdict: 'no-reading', readings: [] };
  const readings: Reading[] = [];
  for (const [window, { used, resetsAt }] of Object.entries(provider.windows)) {
    const own = /^(.+)Weekly$/.exec(window)?.[1];
    if (own && !id.toLowerCase().includes(own.toLowerCase())) continue;
    readings.push({ window, label: `${capitalize(own ?? agent)} ${own ? 'weekly' : window}`, used,
      cap: window === 'session' ? SESSION_CAP : WEEKLY_CAP[level], resetsAt });
  }
  const over = readings.find(({ used, cap }) => used >= cap);
  if (over) return { name, verdict: 'blocked', readings, at: over };
  const weekly = readings.find(({ window }) => window === 'weekly');
  const soon = weekly?.resetsAt !== undefined && weekly.resetsAt - now <= SOON_MS && weekly.used < SOON_UNDER;
  return soon ? { name, verdict: 'use-or-lose', readings, at: weekly } : { name, verdict: 'open', readings };
}

/**
 * The pick rule over a level's judged list: the first model in use-it-or-lose-it state, otherwise the first that isn't
 * blocked, otherwise the first. `reason` is the sentence the started thought ends with.
 */
function pickModel(candidates: Candidate[], level: Level, now: number): { model: string; reason: string } {
  const first = candidates[0]!;
  const soon = candidates.find(({ verdict }) => verdict === 'use-or-lose');
  const chosen = soon ?? candidates.find(({ verdict }) => verdict !== 'blocked') ?? first;
  const percent = (reading: Reading) => `${Math.round(reading.used)}%`;
  let reason = `First choice for ${level}.`;
  if (chosen.verdict === 'blocked') reason = `Every ${level} model is running out; launched the first.`;
  else if (chosen !== first && soon) {
    reason = `${soon.at!.label} resets in ${Math.ceil((soon.at!.resetsAt! - now) / 3_600_000)} h with ${percent(soon.at!)} used.`;
  } else if (chosen !== first) reason = `${first.name} is running out (${first.at!.label} ${percent(first.at!)} used, cap ${first.at!.cap}%).`;
  return { model: chosen.name, reason };
}

/** The `pick` log line's fields: every candidate's readings and verdict, and each provider's reading age. */
function pickLog(usage: Usage, candidates: Candidate[]) {
  return {
    candidates: candidates.map(({ name, verdict, readings }) =>
      `${name}: ${verdict}${readings.length ? ` (${readings.map(({ window, used }) => `${window} ${Math.round(used)}%`).join(', ')})` : ''}`).join('; '),
    age: [...usage].map(([provider, { ageMs }]) => `${provider} ${Math.round(ageMs / 60_000)} min`).join('; ') || 'no reading',
  };
}

const JUDGE_TIMEOUT_MS = 60_000;
export type Verdict = { answer: 'yes' | 'no'; reason: string } | { answer: 'error'; reason: 'timeout' | 'exit' | 'unreadable answer' | 'no criteria' };

/**
 * Asks the `fableCheck.judge` model whether a deep issue needs Fable: one `claude -p` with no tools, no settings and no
 * MCP servers, run outside any repo. The issue text is untrusted, so it goes on stdin, never into argv.
 */
export async function askJudge(deps: Pick<Deps, 'exec' | 'criteria'>, judge: ModelSettings, task: Partial<Task>): Promise<Verdict> {
  let criteria: string;
  try { criteria = readFileSync(deps.criteria!, 'utf8'); } catch { return { answer: 'error', reason: 'no criteria' }; }
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  const prompt = `${criteria}\n\n# Issue title\n\n${text(task.title)}\n\n# Issue description\n\n${text(task.description)}\n\n`
    + `# Project description\n\n${text(task.projectDescription)}\n`;
  const args = ['-p', '--model', judge.model, ...(judge.effort ? ['--effort', judge.effort] : []),
    '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'];
  let stdout: string;
  try {
    ({ stdout } = await deps.exec('claude', args, JUDGE_TIMEOUT_MS, { input: prompt, cwd: tmpdir() }));
  } catch (error) {
    return { answer: 'error', reason: (error as { killed?: boolean }).killed ? 'timeout' : 'exit' };
  }
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const found = /^(yes|no)\b[\s.,:;—–-]*(.*)$/i.exec(lines[0] ?? '');
  if (!found) return { answer: 'error', reason: 'unreadable answer' };
  const reason = (found[2] || lines[1] || '').replace(/[\s.]+$/, '').slice(0, 300);
  return { answer: found[1]!.toLowerCase() as 'yes' | 'no', reason };
}

/** The exact argv for `orca worktree create`, per docs/issue-format.md. `withAgent` false leaves the agent to a later `orca agent launch`. */
export function launchArgs(pool: PoolSettings, repoPath: string, model: string, task: Pick<Task, 'identifier' | 'branchName'>, stage: Exclude<Stage, FollowUp> = 'implement', withAgent = true) {
  const { agent, id, effort } = settings(pool, model);
  const skill = stage === 'refine' ? 'do-refine' : pool.skill;
  return [
    'worktree', 'create',
    '--name', task.branchName.split('/').pop()!,
    '--repo', `path:${repoPath}`,
    '--branch', task.branchName,
    ...(withAgent ? [
      '--agent', agent,
      '--model', id,
      ...(effort ? ['--effort', effort] : []),
      `--prompt=${agent === 'codex' ? '$' : '/'}${skill} ${task.identifier}\n${stage === 'refine' ? ATTENDED : DELEGATED}`,
    ] : []),
    '--setup', skill === 'do-implement' ? 'run' : 'skip',
    '--linear-issue', task.identifier,
    '--json',
  ];
}

const LEAN_SETTINGS_PATH = '.claude/settings.local.json';
/** How long one launch call may take; a split launch's two calls share it. */
const LAUNCH_TIMEOUT = 120_000;

/**
 * Whether this repo asks Orca to hold the agent until its setup script has finished. Orca holds only an agent the
 * create call starts, so such a repo keeps the single call.
 * ponytail: reads the registered checkout's orca.yaml, not the new worktree's; read the base branch's copy if they ever differ.
 */
function waitsForSetup(row: Record<string, unknown>, repoPath: string): boolean {
  if (isObject(row.hookSettings) && row.hookSettings.setupAgentStartupPolicy === 'wait-for-setup') return true;
  try {
    return /^setupAgentStartupPolicy:\s*["']?wait-for-setup\b/m.test(readFileSync(join(repoPath, 'orca.yaml'), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Writes `<worktree>/.claude/settings.local.json` when absent and lists it once in
 * `<git-common-dir>/info/exclude`. Rejects a symlinked `.claude` so writes stay inside
 * the worktree, leaves existing files untouched, and only logs failures.
 */
async function writeLeanSettings(
  deps: Deps,
  worktree: string,
  leanSettings: Record<string, unknown>,
  log: (outcome: string) => void,
): Promise<void> {
  const dir = join(worktree, '.claude');
  const file = join(dir, 'settings.local.json');
  try {
    if (!statSync(worktree).isDirectory()) throw new Error('worktree is not a directory');
    try {
      const entry = lstatSync(dir);
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('.claude is not a real directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      mkdirSync(dir);
    }
  } catch {
    log('lean-settings-write-failed');
    return;
  }
  try {
    writeFileSync(file, `${JSON.stringify(leanSettings, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    log('lean-settings-write-failed');
    return;
  }
  try {
    const common = (await deps.exec('git', ['-C', worktree, 'rev-parse', '--git-common-dir'], 10_000)).stdout.trim();
    if (!common) throw new Error('empty git-common-dir');
    const exclude = join(resolve(worktree, common), 'info', 'exclude');
    let existing = '';
    try { existing = readFileSync(exclude, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (existing.split(/\r?\n/).includes(LEAN_SETTINGS_PATH)) return;
    mkdirSync(dirname(exclude), { recursive: true });
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    appendFileSync(exclude, `${prefix}${LEAN_SETTINGS_PATH}\n`);
  } catch {
    log('lean-settings-exclude-failed');
  }
}

/** The exact argv for `orca agent launch` in an existing worktree (a retry or follow-up). */
function agentLaunchArgs(pool: PoolSettings, worktree: string, model: string, identifier: string, skill: string, extra?: string) {
  const { agent, id, effort } = settings(pool, model);
  return ['agent', 'launch', '--agent', agent, '--worktree', `path:${worktree}`, '--model', id,
    ...(effort ? ['--effort', effort] : []),
    '--prompt', `${agent === 'codex' ? '$' : '/'}${skill} ${identifier}\n${DELEGATED}${extra ? `\n${extra}` : ''}`, '--json'];
}

/** The line `do-review` reads its reviewer from. */
function reviewerLine(pool: PoolSettings, { name, reason }: { name: string; reason: string }) {
  const { agent, id, effort } = settings(pool, name);
  return `Reviewer: ${agent} ${id}${effort ? ` ${effort}` : ''} (${reason})`;
}

/** Runs `orca`, returning null on success or Orca's error code; a lost launch reply's id, or a created worktree's selector, goes in `reply`. */
// Open, create and its retry stay well inside Cloud Inbox's 10-minute lease. A review's, closeout's or retry's worst case
// (open, lookups, judge, ps, launch, retry and replay) comes near or slightly over it; an expired lease stays on this machine and its record recovers it.
// ponytail: a create killed at its timeout may leave a worktree behind; the job still fails.
async function orca(exec: Exec, args: string[], reply?: Reply, timeout = args[0] === 'open' ? 60_000 : args[1] === 'set' ? 30_000 : LAUNCH_TIMEOUT): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await exec('orca', args, timeout));
  } catch (error) {
    // Orca prints its JSON error and exits non-zero; no output means it never ran.
    stdout = String((error as { stdout?: unknown }).stdout ?? '');
    if (!stdout) return (error as { code?: unknown }).code === 'ENOENT' ? 'orca_not_found' : 'orca_failed';
  }
  try {
    const result = JSON.parse(stdout);
    if (result?.ok === true) {
      // Orca leaves out the worktree when it can't show it after a launch; the launch's worktree id still selects it.
      const path = result.result?.worktree?.path;
      const id = result.result?.launch?.worktreeId;
      if (reply && isText(path) && isAbsolute(path) && !path.includes('\0')) reply.worktree = `path:${path}`;
      else if (reply && isText(id) && !id.includes('\0')) reply.worktree = `id:${id}`;
      // Orca suffixes a taken branch name (such as when the branch exists without a reusable worktree), so the branch it made is the launch's, not the one asked for.
      const branch = result.result?.worktree?.branch;
      if (reply && isText(branch) && branch.startsWith('refs/heads/')) reply.branch = branch.slice('refs/heads/'.length);
      return null;
    }
    const code = result?.error?.code;
    const operationId = result?.error?.data?.operationId;
    if (reply && typeof operationId === 'string' && OPERATION.test(operationId)) reply.operationId = operationId;
    return typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? code : 'orca_failed';
  } catch {
    return 'orca_bad_output';
  }
}

type Reply = { operationId?: string; worktree?: string; branch?: string };

/** Each stage the Runner launches, marked on its Orca workspace and Linear messages; GLOSSARY.md defines them. */
const STAGES = { refine: '🗺️', implement: '🛠️', fix: '🛠️', review: '🔍', closeout: '🧹' } as const;
export type Stage = keyof typeof STAGES;
/** The stages Cloud Inbox starts itself, in the worktree of an earlier launch's PR. */
type FollowUp = NonNullable<Task['kind']>;
const isFollowUp = (stage: Stage): stage is FollowUp => stage === 'review' || stage === 'fix' || stage === 'closeout';
const isStage = (value: unknown): value is Stage => typeof value === 'string' && Object.hasOwn(STAGES, value);
/** Decides the stage once when the Runner takes a Job. */
const stageOf = (task: Partial<Task>): Stage => task.kind !== undefined && isFollowUp(task.kind) ? task.kind
  : Array.isArray(task.labels) && task.labels.some((label) => typeof label === 'string' && label.startsWith('wayfinder:')) ? 'refine'
  : 'implement';

type Launch = {
  at: number;
  repo: string;
  branch: string;
  model: string;
  stage: Stage;
  launched: boolean;
  thoughtPosted: boolean;
  githubRepo?: string;
  /** A retry launched into an existing worktree, which therefore can't prove an interrupted launch. */
  reused?: boolean;
  /** What the started thought ends with: any Fable check clause, then why this model was picked. */
  note?: string;
  /** An implement launch's Fable check answer, kept for its PR's review. */
  fableCheck?: string;
  /** A review's reviewer and why, as its started thought shows them. */
  reviewer?: string;
};
type Launches = Record<string, Launch>;

function readLaunches(deps: Deps): Launches {
  try {
    const launches: unknown = JSON.parse(readFileSync(deps.launches, 'utf8'));
    if (!isObject(launches) || !Object.values(launches).every((entry) =>
      isObject(entry)
        && typeof entry.at === 'number' && Number.isFinite(entry.at)
        && typeof entry.repo === 'string' && isAbsolute(entry.repo)
        && typeof entry.branch === 'string' && entry.branch.length <= 200 && BRANCH.test(entry.branch) && !entry.branch.includes('..')
        && (entry.githubRepo === undefined || isLaunchEvidence({ repo: entry.githubRepo, branch: entry.branch }))
        && isText(entry.model) && isStage(entry.stage) && typeof entry.launched === 'boolean' && typeof entry.thoughtPosted === 'boolean'
        && (entry.reused === undefined || typeof entry.reused === 'boolean')
        && [entry.note, entry.fableCheck, entry.reviewer].every((text) => text === undefined || typeof text === 'string')
    )) throw new Error('invalid launch record');
    return launches as Launches;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      deps.log({ event: 'launches', outcome: 'launches-unreadable' });
    }
    return {};
  }
}

function record(deps: Deps, log: (outcome: string) => void, change: (launches: Launches) => void): boolean {
  try {
    const launches = readLaunches(deps);
    change(launches);
    for (const [session, entry] of Object.entries(launches)) {
      if (!(entry.at > Date.now() - LAUNCH_KEEP_MS)) delete launches[session];
    }
    // Renamed into place, so a crash mid-write never leaves half a file.
    writeFileSync(`${deps.launches}.tmp`, JSON.stringify(launches), { mode: 0o600 });
    renameSync(`${deps.launches}.tmp`, deps.launches);
    return true;
  } catch {
    log('launch-record-failed');
    return false;
  }
}

/** The checkout's one local, linked Orca worktree at `branch`, or undefined unless Orca shows exactly one. */
async function findWorktree(deps: Deps, repoPath: string, branch: string): Promise<Record<string, unknown> | undefined> {
  try {
    const selector = `path:${repoPath}`;
    const repo = JSON.parse((await deps.exec('orca', ['repo', 'show', '--repo', selector, '--json'], 30_000)).stdout);
    if (repo?.ok !== true || !isText(repo.result?.repo?.id) || repo.result.repo.path !== repoPath) return undefined;
    const list = JSON.parse((await deps.exec('orca', ['worktree', 'list', '--repo', selector, '--limit', '10000', '--json'], 30_000)).stdout);
    if (list?.ok !== true || !Array.isArray(list.result?.worktrees)) return undefined;
    // The primary checkout and archived worktrees never count: job content mustn't steer an agent into them.
    const rows = list.result.worktrees.filter((row: unknown): row is Record<string, unknown> =>
      isObject(row) && row.repoId === repo.result.repo.id && row.hostId === 'local'
      && row.branch === `refs/heads/${branch}` && row.isMainWorktree !== true && row.isArchived !== true);
    return rows.length === 1 ? rows[0] : undefined;
  } catch {
    return undefined;
  }
}

/** When each watch's agent was first seen stopped; a restart forgets it. */
const stoppedSince = new WeakMap<Deps, Map<string, number>>();
/** The last logged state of each opened PR's head commit; a restart logs it again. */
const seenHeads = new WeakMap<Deps, Map<string, string>>();
/** The last logged busy-worktree wait for each opened PR (`kind:sha`); cleared once it stops waiting. */
const waitingHeads = new WeakMap<Deps, Map<string, string>>();
const STOP_WAIT_MS = 10 * 60_000;

/** A registered Orca repo row that is a checkout of GitHub `owner/name`. */
const isCheckoutOf = (row: Record<string, unknown>, repo: string) => row.kind === 'git'
  && isObject(row.gitRemoteIdentity) && typeof row.gitRemoteIdentity.canonicalKey === 'string'
  && row.gitRemoteIdentity.canonicalKey.toLowerCase() === `github.com/${repo.toLowerCase()}`;

type OrcaState = { repos: unknown[]; worktrees: unknown[] };

/** Orca's local and remote worktree agent status rows, or null when Orca can't answer. */
async function worktreePs(deps: Deps): Promise<unknown[] | null> {
  try {
    const ps = JSON.parse((await deps.exec('orca', ['worktree', 'ps', '--limit', '10000', '--json'], 30_000)).stdout);
    return ps?.ok === true && Array.isArray(ps.result?.worktrees) ? ps.result.worktrees : null;
  } catch {
    return null;
  }
}

/** Orca's registered repos and worktrees, for one watch pass; null when Orca can't say. */
async function orcaState(deps: Deps): Promise<OrcaState | null> {
  try {
    const repos = JSON.parse((await deps.exec('orca', ['repo', 'list', '--json'], 30_000)).stdout);
    if (repos?.ok !== true || !Array.isArray(repos.result?.repos)) return null;
    const worktrees = await worktreePs(deps);
    return worktrees ? { repos: repos.result.repos, worktrees } : null;
  } catch {
    return null;
  }
}

/**
 * Whether every agent in the launch's worktree is done, matched like findWorktree: the one registered
 * checkout of its GitHub repo, on this machine, at its exact branch. Undefined unless exactly one matches.
 */
function agentsDone(orca: OrcaState, launch: LaunchEvidence): boolean | undefined {
  const repos = orca.repos.filter(isObject).filter((row) => isCheckoutOf(row, launch.repo));
  const id = repos.length === 1 ? repos[0]!.id : undefined;
  if (!isText(id)) return undefined;
  const rows = orca.worktrees.filter(isObject).filter((row) => row.repoId === id && row.hostId === 'local'
    && row.branch === `refs/heads/${launch.branch}` && row.isMainWorktree !== true && row.isArchived !== true);
  const agents = rows.length === 1 ? rows[0]!.agents : undefined;
  return Array.isArray(agents) ? agents.every((agent: unknown) => isObject(agent) && agent.state === 'done') : undefined;
}

type SavedWatch = Watching & { ready: boolean; identifier?: string };
type Watches = Record<string, SavedWatch>;

/** The saved watches, or a throw when the file can't be trusted. Setup checks a stopped Runner's file with it. */
export function readWatches(deps: Pick<Deps, 'watches'>): Watches {
  try {
    const value: unknown = JSON.parse(readFileSync(deps.watches, 'utf8'));
    if (!isObject(value) || !Object.entries(value).every(([id, entry]) => isObject(entry)
      && entry.sessionId === id && isText(entry.issueId) && isText(entry.claimId)
      && (entry.launch === undefined || isLaunchEvidence(entry.launch))
      && (entry.identifier === undefined || typeof entry.identifier === 'string' && IDENTIFIER.test(entry.identifier))
      && isOpened(entry.opened)
      && typeof entry.at === 'number' && Number.isFinite(entry.at) && typeof entry.ready === 'boolean')) {
      throw new Error('invalid watches');
    }
    return value as Watches;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('watches-unreadable');
  }
}

function changeWatches(deps: Deps, change: (watches: Watches) => void) {
  const watches = readWatches(deps);
  change(watches);
  mkdirSync(dirname(deps.watches), { recursive: true, mode: 0o700 });
  writeFileSync(`${deps.watches}.tmp`, JSON.stringify(watches), { mode: 0o600 });
  renameSync(`${deps.watches}.tmp`, deps.watches);
}

/** Import only this machine's open launches; local timestamps and claims survive restarts. */
export async function resumeWatches(config: RunnerConfig, deps: Deps): Promise<void> {
  try {
    const jobs = await inbox(config, deps).watching();
    changeWatches(deps, (watches) => {
      for (const job of jobs) watches[job.sessionId] ??= { ...job, ready: true };
    });
  } catch { deps.log({ event: 'watch', outcome: 'watch-resume-failed' }); }
  finally { writeStatus(deps); }
}

/** Watch recovery then completion checks, held off while setup drains the Runner. */
export async function checkWatches(config: RunnerConfig, deps: Deps): Promise<void> {
  if (drainRequest(deps)) return;
  await busy(deps, async () => { await resumeWatches(config, deps); await watchJobs(config, deps); });
}

/**
 * One check per saved job; transient failures leave it for the next check. A launch is watched until its PR is linked
 * and its session answered, then until Cloud Inbox says the PR merged or closed, so a review can start in between.
 */
export async function watchJobs(config: RunnerConfig, deps: Deps): Promise<void> {
  let watches: Watches;
  try { watches = readWatches(deps); }
  catch { deps.log({ event: 'watch', outcome: 'watches-unreadable' }); writeStatus(deps); return; }
  const api = inbox(config, deps);
  const launches = readLaunches(deps);
  const since = stoppedSince.get(deps) ?? new Map<string, number>();
  stoppedSince.set(deps, since);
  for (const session of since.keys()) if (!watches[session]) since.delete(session);
  const heads = seenHeads.get(deps) ?? new Map<string, string>();
  seenHeads.set(deps, heads);
  for (const session of heads.keys()) if (!watches[session]) heads.delete(session);
  const waiting = waitingHeads.get(deps) ?? new Map<string, string>();
  waitingHeads.set(deps, waiting);
  for (const session of waiting.keys()) if (!watches[session]) waiting.delete(session);
  let orca: Promise<OrcaState | null> | undefined;
  const agentsStopped = async (job: SavedWatch) => {
    const state = job.launch && await (orca ??= orcaState(deps));
    return state ? agentsDone(state, job.launch!) : undefined;
  };
  /** True once the watch's agent has been stopped for STOP_WAIT_MS; unknown leaves the clock alone. */
  const stoppedLong = async (job: SavedWatch) => {
    const stopped = await agentsStopped(job);
    if (stopped === false) since.delete(job.sessionId);
    if (stopped !== true) return false;
    const now = (deps.now ?? Date.now)();
    if (!since.has(job.sessionId)) since.set(job.sessionId, now);
    return now - since.get(job.sessionId)! >= STOP_WAIT_MS;
  };
  for (const job of Object.values(watches)) {
    const log = (outcome: string, fields: Record<string, string> = {}) => deps.log({ event: 'watch', session: job.sessionId, outcome, ...fields });
    const change = (edit: (watches: Watches) => void) => changeWatches(deps, (current) => {
      // A reclaim may have replaced this claim while a request was in flight.
      if (current[job.sessionId]?.claimId === job.claimId) edit(current);
    });
    try {
      const saved = launches[job.sessionId];
      if (saved && saved.stage !== 'implement') {
        // Its launched report landed but the response didn't: post that instead of watching.
        await api.update(job, 'response', stageResponse(saved.stage, config));
        change((current) => delete current[job.sessionId]);
        record(deps, log, (current) => delete current[job.sessionId]);
        log('finished');
        continue;
      }
      if (!job.ready) {
        // A lost launch acknowledgement may already have committed; watch verifies the claim below.
        await api.finish(job, 'launched', job.launch).catch((error: unknown) => {
          if (!(error instanceof RefusalError && error.reason === 'not-claimed')) throw error;
        });
      }
      // An agent Orca can't show counts as working, so a review never starts beside one.
      const stopped = job.opened === true ? await agentsStopped(job) : undefined;
      const status = await api.watch(job, stopped === true);
      if (status.opened) {
        if (!job.opened) change((current) => { Object.assign(current[job.sessionId]!, { ready: true, opened: true }); });
        const { head } = status;
        if (head && heads.get(job.sessionId) !== JSON.stringify(head)) {
          heads.set(job.sessionId, JSON.stringify(head));
          log('pr-open', { head: head.sha, draft: head.draft ? 'yes' : 'no', verifier: head.verifier, reviewed: head.reviewed ? 'yes' : 'no',
            autopilot: head.autopilot?.state ?? 'none' });
        }
        if (job.opened && status.waiting && head) {
          const key = `${status.waiting}:${head.sha}`;
          if (waiting.get(job.sessionId) !== key) {
            waiting.set(job.sessionId, key);
            log(`${status.waiting}-waiting`, { head: head.sha, reason: stopped === false ? 'worktree-busy' : 'worktree-unknown' });
          }
        } else {
          waiting.delete(job.sessionId);
        }
        continue;
      }
      if (ENDED_STATUSES.includes(status.sessionStatus)) {
        change((current) => delete current[job.sessionId]);
        log('ended');
        continue;
      }
      if (!LIVE_STATUSES.includes(status.sessionStatus)) {
        throw new Error('unknown session status');
      }
      if (!job.ready) change((current) => { current[job.sessionId]!.ready = true; });
      if (status.pullRequests.length) {
        // Cloud Inbox posts the reply, unless the session ended or the PR stopped verifying meanwhile.
        const opened = await api.open(job);
        if (opened === 'no-pr') { log('pr-unconfirmed'); continue; }
        if (opened === 'ended') {
          change((current) => delete current[job.sessionId]);
          log('ended');
          continue;
        }
        change((current) => { current[job.sessionId]!.opened = true; });
        log('finished');
        continue;
      }
      let body: string;
      if (status.issueState === 'canceled') {
        body = 'Issue canceled; stopped watching.';
      } else if (status.issueState === 'completed') {
        body = 'Issue completed; stopped watching. No PR from this launch was recognized.';
      } else if (await stoppedLong(job)) {
        body = 'The agent stopped without a PR; see its comment if it left one, or check the Orca worktree. Undelegate to release; delegate again after that to retry.';
      } else if ((deps.now ?? Date.now)() - job.at >= 24 * 60 * 60_000) {
        body = 'No PR after 24 h; check the Orca worktree.';
      } else { log('no-pr-yet'); continue; }
      await api.update(job, 'response', body);
      change((current) => delete current[job.sessionId]);
      log('finished');
    } catch (error) {
      if (error instanceof RefusalError && (error.reason === 'not-claimed' || error.reason === 'ended')) {
        try { change((current) => delete current[job.sessionId]); }
        catch { log('watch-save-failed'); }
        log('watch-conflict');
      } else log('watch-retry');
    } finally { writeStatus(deps); }
  }
}

const stageResponse = (stage: Exclude<Stage, 'implement'>, { machine }: RunnerConfig) => `${STAGES[stage]} ${{
  closeout: `Closing out in Orca on ${machine}; its completion comment lists anything still open.`,
  fix: `Fixing the draft PR in Orca on ${machine}.`,
  review: `Reviewing in Orca on ${machine}; its report goes on the PR and this issue.`,
  refine: `Refining in Orca on ${machine}; continue there.`,
}[stage]}`;

/** The launched outcome, which names a follow-up's stage. */
const launchedAs = (stage: Stage) => isFollowUp(stage) ? `${stage}-launched` : 'launched';

/** The newest launch here that built a PR on `branch`, kept for LAUNCH_KEEP_MS. */
const builtBy = (launches: Launches, { repo, branch }: LaunchEvidence) => Object.values(launches)
  .filter((entry) => entry.stage === 'implement' && entry.launched && entry.branch === branch && entry.githubRepo?.toLowerCase() === repo.toLowerCase())
  .sort((a, b) => b.at - a.at)[0];

/** Reports a recorded launch, retaining its claim for completion watching only for implement launches. */
async function reportLaunch(config: RunnerConfig, api: ReturnType<typeof inbox>, deps: Deps, claim: Claim, log: (outcome: string) => void, launch: Launch) {
  const launched = launchedAs(launch.stage);
  if (!launch.thoughtPosted) {
    const posted = await api.update(claim, 'thought', `${STAGES[launch.stage]} Started ${launch.model} in Orca on \`${launch.branch}\`${isFollowUp(launch.stage) ? ` for ${launch.stage}` : ''}.${launch.note ? ` ${launch.note}` : ''}${launch.reviewer ? ` Reviewer: ${launch.reviewer}.` : ''}`)
      .then(() => true, () => false);
    if (!posted) {
      // Keep the claim recoverable until its thought can be queued too.
      log('thought-failed');
      return launched;
    }
    launch.thoughtPosted = true;
    record(deps, log, (launches) => { launches[claim.sessionId] = launch; });
  }
  if (launch.stage !== 'implement') {
    // Only implement launches send evidence, so no refine, review or closeout launch queues a follow-up.
    // A lost report leaves the launch record: a reclaim, or watch recovery once launched, finishes it.
    if (!await api.finish(claim, 'launched').then(() => true, () => false)) log('launched-report-failed');
    else if (!await api.update(claim, 'response', stageResponse(launch.stage, config)).then(() => true, () => false)) log('response-failed');
    else record(deps, log, (launches) => delete launches[claim.sessionId]);
    return launched;
  }
  const evidence = launch.githubRepo ? { repo: launch.githubRepo, branch: launch.branch } : undefined;
  try {
    changeWatches(deps, (watches) => {
      if (watches[claim.sessionId]?.claimId !== claim.claimId) {
        const identifier = status(deps).current?.identifier;
        watches[claim.sessionId] = { ...claim, at: launch.at, ready: false,
          ...(evidence ? { launch: evidence } : {}),
          ...(identifier && IDENTIFIER.test(identifier) ? { identifier } : {}) };
      }
    });
  } catch {
    log('watch-save-failed');
    return 'launched';
  }
  if (await api.finish(claim, 'launched', evidence).then(() => true, () => false)) {
    try { changeWatches(deps, (watches) => { watches[claim.sessionId]!.ready = true; }); }
    catch { log('watch-save-failed'); }
    // The launch record stays: the PR's review reads its model and Fable check answer.
  } else {
    log('launched-report-failed');
  }
  return 'launched';
}

/** Checks one claimed job, launches it if it passes, and reports the outcome. */
export async function handleJob(config: RunnerConfig, deps: Deps, claim: ClaimedJob): Promise<string> {
  const value = status(deps);
  value.current = { identifier: safeId(claim.issueId) ?? 'unknown', sessionId: safeId(claim.sessionId) ?? 'unknown' };
  writeStatus(deps);
  let outcome = 'job-failed';
  const job: { stage?: Stage } = {};
  let willRetry = false;
  try { return outcome = await runJob(config, deps, claim, job, () => { willRetry = true; }); }
  finally {
    const entry = { identifier: value.current.identifier, outcome, ...job, time: time(deps) };
    value.recent = [...value.recent, entry].slice(-10);
    value.lastError = willRetry || ['launched', 'undelegated', 'closeout-launched', 'closeout-canceled', 'review-launched', 'review-canceled', 'review-not-draft', 'fix-launched', 'fix-canceled', 'fix-not-draft', 'fix-new-head'].includes(outcome) ? null : entry;
    value.current = null;
    writeStatus(deps);
  }
}

/** Sets `job.stage` once the stage is known, for the job's recent outcome. */
async function runJob(config: RunnerConfig, deps: Deps, claim: ClaimedJob, job: { stage?: Stage }, onRetry: () => void): Promise<string> {
  const api = inbox(config, deps);
  const pool = claim.settings;
  const log = (outcome: string, fields: Record<string, string> = {}) => deps.log({ event: 'job', session: claim.sessionId, outcome, ...fields });
  const refuse = async (outcome: string, message: string, type: 'error' | 'response' = 'error', reason?: FailureReason) => {
    if (job.stage && isFollowUp(job.stage)) outcome = `${job.stage}-${outcome}`;
    log(outcome);
    // Each report is tried even if the one before it failed; a lost report leaves the lease to expire.
    await api.update(claim, type, message).catch(() => log(`${type}-update-failed`));
    await api.finish(claim, 'failed', reason ? { reason } : undefined).catch(() => log('failed-report-failed'));
    return outcome;
  };

  const launches = readLaunches(deps);
  const saved = launches[claim.sessionId];
  if (saved?.launched) {
    // Launched under an earlier claim whose report was lost: the agent is already running.
    log('launch-recovered');
    job.stage = saved.stage;
    return reportLaunch(config, api, deps, claim, log, saved);
  }

  let task: Partial<Task>;
  try {
    task = await api.task(claim);
    if (typeof task.identifier === 'string' && IDENTIFIER.test(task.identifier)) {
      status(deps).current!.identifier = task.identifier;
      writeStatus(deps);
    }
  } catch {
    return refuse('task-unreadable', `Couldn't read the issue from Cloud Inbox. Check that Cloud Inbox is connected. ${RETRY}`);
  }
  const stage = stageOf(task);
  job.stage = stage;
  const skill = stage === 'fix' ? 'do-implement' : `do-${stage}`;
  const byHand = `Run ${skill} by hand if it's still needed.`;
  const retry = isFollowUp(stage) ? byHand : RETRY;
  const description = typeof task.description === 'string' ? task.description : '';
  let issue: HopperIssue;
  let branchName = task.branchName;
  let built: Launch | undefined;
  let reviewer: { name: string; reason: string } | undefined;
  if (isFollowUp(stage)) {
    // Cloud Inbox made this session itself and verified the launch, so the delegate and creator don't apply.
    const pr = stage === 'closeout' ? 'merged PR' : 'draft PR';
    if (task.skip === 'canceled') return refuse('canceled', `Issue canceled; no ${stage} launched.`, 'response');
    if (task.skip === 'new-head') return refuse('new-head', 'The PR has a newer commit. No fix launched.', 'response');
    if (task.skip === 'not-draft') return refuse('not-draft', `The PR is no longer an open draft; no ${stage} launched.`, 'response');
    if (task.skip === 'unreadable') {
      return refuse('unreadable', `Couldn't read the ${pr} from GitHub; check Cloud Inbox's GitHub token. Nothing launched. ${byHand}`, 'response');
    }
    if (task.skip !== undefined || !isLaunchEvidence(task.launch)) {
      return refuse('unverified', `Couldn't verify the ${pr} came from this launch; nothing launched. ${byHand}`, 'response');
    }
    if (stage !== 'closeout') built = builtBy(launches, task.launch);
    if (stage === 'fix' && (!pool.fixes || !task.fixReason)) {
      return refuse('refused', `Automated fixes are off or the reason is missing. ${byHand}`, 'response');
    }
    if (stage === 'review') {
      // Cloud Inbox hands out reviews only with both set, so this guards only against a broken answer.
      if (pool.reviews !== true || !pool.reviewer) {
        return refuse('refused', `Automated review is off in the pool settings; nothing launched. ${byHand}`, 'response');
      }
      reviewer = built?.fableCheck === 'yes' && pool.fableCheck
        ? { name: pool.fableCheck.model, reason: 'Fable check: yes' } : { name: pool.reviewer, reason: 'pool reviewer' };
    }
    issue = { repo: task.launch.repo, level: 'standard' };
    branchName = task.launch.branch;
  } else if (task.delegated !== true) {
    // Reporting ends the claim; Cloud Inbox clears the delegate only while it's still this app.
    log('undelegated');
    await api.finish(claim, 'failed').catch(() => log('failed-report-failed'));
    return 'undelegated';
  } else if (!isText(task.creatorId) || !pool.allowedCreatorIds.includes(task.creatorId)) {
    return refuse('creator-refused', NOT_ALLOWED);
  } else if (stage === 'refine') {
    // Decision tickets carry no level or repo tag: they run in the planning repo with the deep model.
    // Cloud Inbox withholds Refinement jobs while these settings forbid them; one arrives here when, for example, its label read failed.
    if (pool.refinement === false || !pool.refineRepo) {
      return refuse('refused-refinement', 'Refinement is off in the pool settings; delegate again to retry.');
    }
    issue = { repo: pool.refineRepo, level: 'deep', model: readTag(description, 'model') };
  } else {
    const parsed = parseIssue(description);
    if ('field' in parsed) {
      return refuse(`refused-${parsed.field}`, `Refused \`${parsed.field}\`: expected ${parsed.expected}. ${RETRY}`);
    }
    issue = parsed;
  }
  const { identifier } = task;
  if (typeof identifier !== 'string' || !IDENTIFIER.test(identifier)) {
    return refuse('bad-identifier', `The issue id isn't a plain Linear id like ABC-123. ${retry}`);
  }
  if (typeof branchName !== 'string' || branchName.length > 200 || !BRANCH.test(branchName) || branchName.includes('..')) {
    return refuse('bad-branch', `The issue's Linear branch name isn't a plain git branch name. ${retry}`);
  }

  const matched = issue.model === undefined ? undefined : matchModel(issue.model, Object.keys(pool.models));
  // A matched pin launches its model with no usage reading. Otherwise the picker chooses from the level's list, after a
  // refine launch or a deep implementation issue the judge approves has tried the Fable entry.
  // Read before `orca open`: an Orca that isn't up yet gives no reading, which blocks nothing.
  let model: string;
  let note: string | undefined;
  const fableLog: Record<string, string> = {};
  let fableCheck: string | undefined;
  const { level } = issue;
  const judge = stage === 'implement' && level === 'deep' ? pool.fableCheck?.judge : undefined;
  const again = saved && saved.stage === stage && saved.branch === branchName && Object.hasOwn(pool.models, saved.model) ? saved : undefined;
  if (matched !== undefined) {
    model = matched;
    note = 'Pinned.';
    log('pick', { level, choice: model, reason: note });
  } else if (built && Object.hasOwn(pool.models, built.model)) {
    // The review's session fixes what the reviewer finds, so it runs on the model that built the PR.
    model = built.model;
    note = 'Built the PR.';
    log('pick', { level, choice: model, reason: note });
  } else if (again) {
    // A relaunch of an unfinished launch keeps the model it chose; the check and the picker never run twice for one launch.
    ({ model, note } = again);
    fableCheck = again.fableCheck;
  } else {
    const usage = await readUsage(deps);
    const now = (deps.now ?? Date.now)();
    const notes: string[] = [];
    let fable: Candidate | undefined;
    let useFable = false;
    if (pool.fableCheck && (stage === 'refine' || judge)) {
      fable = judgeModel(usage, pool, pool.fableCheck.model, level, now);
      if (fable.verdict === 'blocked') {
        const reason = `${fable.at!.window} ${Math.round(fable.at!.used)}%`;
        notes.push(`Fable out of usage (${reason}).`);
        Object.assign(fableLog, { fableCheck: 'out-of-usage', fableCheckReason: reason });
      } else {
        if (fable.verdict === 'no-reading') notes.push('Fable usage unreadable.');
        if (judge) {
          const verdict = await askJudge(deps, pool.models[judge]!, task);
          useFable = verdict.answer === 'yes';
          notes.push(verdict.answer === 'error' ? `Fable check failed (${verdict.reason}).`
            : `Fable check: ${verdict.answer}${verdict.reason ? ` — ${verdict.reason}` : ''}.`);
          Object.assign(fableLog, { fableCheck: verdict.answer, fableCheckReason: verdict.reason });
        } else {
          useFable = true;
          if (fable.verdict === 'no-reading') fableLog.fableCheckReason = 'unreadable';
          else fableLog.fableCheck = 'ok';
        }
      }
    }
    fableCheck = fableLog.fableCheck;
    const candidates = pool.levels[level].map((name) => judgeModel(usage, pool, name, level, now));
    const picked = useFable ? { model: fable!.name, reason: 'Fable check.' } : pickModel(candidates, level, now);
    model = picked.model;
    // The Fable check clause already says why Fable launched.
    if (!useFable) notes.push(picked.reason);
    note = notes.join(' ') || undefined;
    log('pick', { level, ...pickLog(usage, useFable ? [fable!] : fable && !pool.levels[level].includes(fable.name) ? [fable, ...candidates] : candidates), choice: model, reason: picked.reason });
  }
  if (issue.model !== undefined && matched === undefined) {
    await api.update(claim, 'thought', `Couldn't match model pin \`${issue.model}\`; using level \`${issue.level}\` with ${model}.`);
  }
  const opened = await orca(deps.exec, ['open', '--json']);
  if (opened === 'orca_not_found') {
    return refuse('orca-not-found', `The Runner can't find the \`orca\` command on ${config.machine}. Put Orca's CLI on its PATH. ${retry}`);
  }
  let repos: unknown[];
  let paths: string[];
  let repoRow: Record<string, unknown> = {};
  try {
    const listing = JSON.parse((await deps.exec('orca', ['repo', 'list', '--json'], 30_000)).stdout);
    if (listing?.ok !== true || !Array.isArray(listing.result?.repos)) throw new Error('invalid repo list');
    repos = listing.result.repos;
    paths = [];
    for (const row of repos) {
      if (!isObject(row)) throw new Error('invalid repo row');
      if (!isCheckoutOf(row, issue.repo)) continue;
      if (!isText(row.path) || !isAbsolute(row.path) || row.path.includes('\0')) throw new Error('invalid repo path');
      paths.push(row.path);
      repoRow = row;
    }
  } catch {
    return refuse('orca-repos-unreadable', `Couldn't read registered repos from Orca on ${config.machine}. Check \`orca repo list --json\`. ${retry}`);
  }
  if (paths.length !== 1) {
    return refuse('refused-repo', paths.length === 0
      ? `Orca has no registered GitHub checkout for \`${issue.repo}\` on ${config.machine}. Add its checkout in Orca. ${retry}`
      : `Orca has multiple registered checkouts for \`${issue.repo}\` on ${config.machine}. Keep one registration for that GitHub repo. ${retry}`);
  }
  const repoPath = paths[0]!;

  // A follow-up's or existing-worktree retry's worktree exists before it launches, so it can't show an interrupted launch.
  // shortcut: a worktree does not prove agent startup; use a durable caller-supplied launch id when Orca supports one.
  // ponytail: a Runner killed mid-launch relaunches a review or closeout on reclaim; save Orca's operation id before launching if Orca ever takes one.
  const canRecoverCreate = !isFollowUp(stage) && !saved?.reused && saved && saved.stage === stage && saved.repo === repoPath
    && saved.branch === branchName && Object.hasOwn(pool.models, saved.model);
  if (canRecoverCreate && await findWorktree(deps, saved.repo, saved.branch)) {
    saved.launched = true;
    record(deps, log, (launches) => { launches[claim.sessionId] = saved; });
    log('launch-recovered');
    return reportLaunch(config, api, deps, claim, log, saved);
  }

  let worktree: string | undefined;
  if (isFollowUp(stage)) {
    const path = (await findWorktree(deps, repoPath, branchName))?.path;
    if (!isText(path) || !isAbsolute(path) || path.includes('\0')) {
      return refuse('no-worktree', `The worktree for ${branchName} is gone on ${config.machine}; nothing launched. ${byHand}`, 'response');
    }
    if (stage !== 'closeout') {
      // Cloud Inbox queued this with no agent working, but one may have started since.
      const ps = await worktreePs(deps);
      const done = ps ? agentsDone({ repos, worktrees: ps }, { repo: issue.repo, branch: branchName }) : undefined;
      if (done === false) {
        if (task.retryable === true) {
          onRetry();
          return refuse('agent-working', `An agent is working in the worktree for ${branchName} on ${config.machine}; nothing launched. Hopper will try again once it finishes.`, 'response', 'agent-working');
        }
        return refuse('agent-working', `An agent is working in the worktree for ${branchName} on ${config.machine}; nothing launched. ${byHand}`, 'response');
      }
      if (done === undefined) {
        return refuse('orca-agents-unreadable', `Couldn't check running agents in Orca on ${config.machine}. Check \`orca worktree ps --json\`. ${byHand}`, 'response');
      }
    }
    worktree = path;
  } else if (stage === 'implement') {
    const existing = canRecoverCreate ? undefined : await findWorktree(deps, repoPath, branchName);
    if (existing && isText(existing.path) && isAbsolute(existing.path) && !existing.path.includes('\0')) {
      const ps = await worktreePs(deps);
      const done = ps ? agentsDone({ repos, worktrees: ps }, { repo: issue.repo, branch: branchName }) : undefined;
      if (done === false) {
        return refuse('agent-working', `An agent is still working in the worktree for ${branchName} on ${config.machine}. Stop it in Orca, then delegate again to retry.`);
      }
      if (done === undefined) {
        return refuse('orca-agents-unreadable', `Couldn't check running agents in Orca on ${config.machine}. Check \`orca worktree ps --json\`. ${RETRY}`);
      }
      worktree = existing.path;
    }
  }

  // A lean first launch creates the worktree with no agent, writes the file, then starts the agent in it.
  let split = stage === 'implement' && !worktree && config.leanSettings !== undefined;
  if (split && waitsForSetup(repoRow, repoPath)) {
    split = false;
    log('lean-settings-skipped-setup-wait');
  }
  // A split launch is marked reused up front: its worktree exists before its agent does, so a reclaim must not take the worktree as the launch.
  const launch: Launch = { at: (deps.now ?? Date.now)(), repo: repoPath, branch: branchName, model, stage, launched: false, thoughtPosted: false,
    ...(stage === 'implement' ? { githubRepo: issue.repo, ...(fableCheck ? { fableCheck } : {}) } : {}),
    ...(reviewer ? { reviewer: `${reviewer.name} (${reviewer.reason})` } : {}),
    ...(stage === 'implement' && (worktree || split) ? { reused: true } : {}), ...(note ? { note } : {}) };
  if (!record(deps, log, (launches) => { launches[claim.sessionId] = launch; })) {
    return refuse('launch-record-failed', `Couldn't save the launch intent. Check the Runner config directory is writable. ${retry}`);
  }
  const extra = stage === 'fix'
    ? `Autopilot: ${task.fixReason}.${task.fixReason?.includes('conflicts with main') ? ' Merge the default branch first.' : ''}`
    : reviewer && reviewerLine(pool, reviewer);
  const created: Reply = {};
  const reply: Reply = split ? {} : created;
  const now = deps.now ?? Date.now;
  const started = now();
  let code: string | null = null;
  if (split) {
    const create = launchArgs(pool, repoPath, model, { identifier, branchName }, 'implement', false);
    code = await orca(deps.exec, create, created);
    if (code === 'runtime_unavailable') code = await orca(deps.exec, create, created);
    if (!code) {
      if (created.worktree?.startsWith('path:')) worktree = created.worktree.slice('path:'.length);
      else code = 'orca_bad_output';
    }
  }
  if (!code) {
    const args = isFollowUp(stage) ? agentLaunchArgs(pool, worktree!, model, identifier, skill, extra)
      : worktree ? agentLaunchArgs(pool, worktree, model, identifier, pool.skill)
      : launchArgs(pool, repoPath, model, { identifier, branchName }, stage);
    if (worktree && config.leanSettings) await writeLeanSettings(deps, worktree, config.leanSettings, log);
    // The split launch's second call gets what the create left of the single call's allowance.
    const left = () => split ? Math.max(1_000, LAUNCH_TIMEOUT - (now() - started)) : undefined;
    code = await orca(deps.exec, args, reply, left());
    if (code === 'runtime_unavailable') code = await orca(deps.exec, args, reply, left());
    // A lost reply may have started the agent: replay it once by its id, never as a fresh launch.
    if (worktree && code === 'agent_session_operation_unknown' && reply.operationId) {
      code = await orca(deps.exec, [...args, '--retry-launch', reply.operationId], undefined, left());
    }
  }
  if (code === 'runtime_unavailable') {
    return refuse('orca-unavailable', `Orca isn't running on ${config.machine}. ${isFollowUp(stage) ? `Open Orca. ${byHand}` : 'Open Orca and delegate again to retry.'}`);
  }
  if (code === 'orca_not_found') {
    return refuse('orca-not-found', `The Runner can't find the \`orca\` command on ${config.machine}. Put Orca's CLI on its PATH. ${retry}`);
  }
  if (code === 'repo_not_found') {
    return refuse('orca-repo_not_found', `Orca doesn't know ${issue.repo}'s checkout on ${config.machine}. Check its registration in Orca. ${retry}`);
  }
  if (worktree && code === 'agent_session_operation_unknown') {
    return refuse(`orca-${code}`, isFollowUp(stage)
      ? `Orca lost the launch reply, so the ${stage} may have started. Check the worktree for ${branchName} on ${config.machine} before you run ${skill} by hand.`
      : `Orca lost the launch reply, so the agent may have started. Check the worktree for ${branchName} on ${config.machine} before you delegate again.`);
  }
  if (code) return refuse(`orca-${code}`, `Orca couldn't start the agent (\`${code}\`). Check Orca on ${config.machine}. ${retry}`);

  // The watch, the merge match and closeout all go by this branch.
  // ponytail: a reply without the worktree, or a Runner killed before the record below, keeps the asked branch,
  // which when Orca suffixed a taken branch is the earlier branch; read the branch by the launch's worktree id if either ever happens.
  if ((split || !worktree) && created.branch && isLaunchEvidence({ repo: issue.repo, branch: created.branch })) launch.branch = created.branch;
  launch.launched = true;
  record(deps, log, (launches) => { launches[claim.sessionId] = launch; });
  log(launchedAs(stage), { ...fableLog, ...(reviewer ? { reviewer: reviewer.name, reviewerReason: reviewer.reason } : {}) });
  const outcome = await reportLaunch(config, api, deps, claim, log, launch);
  // Cosmetic, after the report: a failed rename is only logged, and a recovered launch keeps whatever name it has.
  const selector = worktree ? `path:${worktree}` : created.worktree;
  const name = `${STAGES[stage]} ${branchName.split('/').pop()}`;
  if (!selector || await orca(deps.exec, ['worktree', 'set', '--worktree', selector, '--display-name', name, '--json'])) log('rename-failed');
  return outcome;
}

export type FinishedWorktree = { name: string; repo: string; branch: string; path: string; identifier: string };
export type Removal = FinishedWorktree & { outcome: 'removed' | 'kept' | 'failed'; reason?: string };
/** Cloud Inbox's limit on identifiers per `/issues/states` request. */
const STATES_BATCH = 1000;
/** An issue id at the start of a branch's last segment, as Linear names branches; Cloud Inbox's own bounds. */
const BRANCH_ISSUE = /^([a-z][a-z0-9]{0,9}-[1-9][0-9]{0,8})(?:-|$)/i;

/**
 * This Mac's Orca worktrees whose issue is completed or canceled, with every agent done and a clean
 * working tree; never a main checkout or a branch without an issue id. `only` narrows it to one path.
 * Throws a reason when Orca or Cloud Inbox can't answer, so nothing is acted on.
 */
export async function finishedWorktrees(config: RunnerConfig, deps: Deps, only?: string): Promise<FinishedWorktree[]> {
  let rows: unknown;
  try {
    const ps = JSON.parse((await deps.exec('orca', ['worktree', 'ps', '--limit', '10000', '--json'], 30_000)).stdout);
    if (ps?.ok !== true || !Array.isArray(ps.result?.worktrees)) throw new Error('invalid worktree list');
    rows = ps.result.worktrees;
  } catch { throw new Error('orca-unreachable'); }
  const found: FinishedWorktree[] = [];
  for (const row of rows as unknown[]) {
    if (!isObject(row) || row.hostId !== 'local' || row.isMainWorktree !== false || row.isArchived === true) continue;
    const { path, branch, agents } = row;
    if (!isText(path) || !isAbsolute(path) || path.includes('\0') || (only !== undefined && path !== only)) continue;
    if (typeof branch !== 'string' || !branch.startsWith('refs/heads/')) continue;
    if (!Array.isArray(agents) || !agents.every((agent) => isObject(agent) && agent.state === 'done')) continue;
    const name = branch.slice('refs/heads/'.length);
    const identifier = BRANCH_ISSUE.exec(name.split('/').pop()!)?.[1]?.toUpperCase();
    if (!identifier) continue;
    found.push({ name: isText(row.displayName) ? row.displayName : path.split('/').pop()!,
      repo: isText(row.repo) ? row.repo : '', branch: name, path, identifier });
  }
  const ids = [...new Set(found.map((worktree) => worktree.identifier))];
  const states: IssueStates = {};
  for (let i = 0; i < ids.length; i += STATES_BATCH) {
    try { Object.assign(states, await inbox(config, deps).states(ids.slice(i, i + STATES_BATCH))); }
    catch (error) {
      const message = (error as Error).message;
      throw new Error(message.startsWith('cloud-inbox-') ? message : 'cloud-inbox-unreachable');
    }
  }
  const finished: FinishedWorktree[] = [];
  for (const worktree of found) {
    if (!['completed', 'canceled'].includes(states[worktree.identifier]!)) continue;
    // Ignored files, like node_modules, don't count; anything git can't answer for does.
    const clean = await deps.exec('git', ['-C', worktree.path, 'status', '--porcelain', '--untracked-files=normal'], 30_000)
      .then(({ stdout }) => stdout.trim() === '', () => false);
    if (clean) finished.push(worktree);
  }
  return finished;
}

/**
 * Removes each finished worktree after checking it again, with Orca's archive hook and its safe branch
 * deletion; one failure never stops the rest. Logs one entry with the counts.
 * ponytail: each re-check lists every Orca worktree again; fine for a few hundred.
 */
export async function removeFinishedWorktrees(config: RunnerConfig, deps: Deps): Promise<Removal[]> {
  const results: Removal[] = [];
  for (const worktree of await finishedWorktrees(config, deps)) {
    let still: boolean;
    try { still = (await finishedWorktrees(config, deps, worktree.path)).length === 1; }
    catch (error) { results.push({ ...worktree, outcome: 'failed', reason: (error as Error).message }); continue; }
    if (!still) { results.push({ ...worktree, outcome: 'kept', reason: 'no-longer-finished' }); continue; }
    // Never --force or --allow-failed-archive-hook: a failed archive hook keeps the worktree.
    const code = await orca(deps.exec, ['worktree', 'rm', '--worktree', `path:${worktree.path}`, '--run-hooks', '--delete-branch', '--json']);
    results.push(code ? { ...worktree, outcome: 'failed', reason: code } : { ...worktree, outcome: 'removed' });
  }
  const count = (outcome: Removal['outcome']) => results.filter((result) => result.outcome === outcome).length;
  deps.log({ event: 'worktrees', outcome: 'worktrees-cleared', removed: count('removed'), kept: count('kept'), failed: count('failed'), time: time(deps) });
  return results;
}

const REPORTS = join(homedir(), 'Reports');
const REPORTS_PORT = 8765;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
type ReportReply = { status: number; headers?: Record<string, string>; body?: string | Buffer };

/** The real path of `path` when it resolves, symlinks included, inside `root`; otherwise null. */
async function inside(root: string, path: string): Promise<string | null> {
  try {
    const [base, real] = await Promise.all([realpath(root), realpath(path)]);
    return real === base || real.startsWith(base + sep) ? real : null;
  } catch { return null; }
}

/** One read-only request against the reports folder: a file, a folder's `index.html`, or a folder listing. */
async function answerReport(root: string, method: string, url: string, host: string): Promise<ReportReply> {
  // Only this Mac's own names, or its tailnet name that `tailscale serve` forwards: a page whose domain was rebound to 127.0.0.1 is refused.
  const name = host.toLowerCase().replace(/:\d+$/, '');
  if (name !== '127.0.0.1' && name !== 'localhost' && !name.endsWith('.ts.net')) return { status: 403 };
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, headers: { Allow: 'GET, HEAD' } };
  try {
    const { pathname } = new URL(url, 'http://reports');
    const path = decodeURIComponent(pathname);
    if (path.includes('\0')) return { status: 400 };
    const real = await inside(root, join(root, path));
    if (!real) return { status: 404 };
    let file = real;
    if ((await stat(real)).isDirectory()) {
      // Relative, so a path like `/.//host` can't turn it into a redirect off this server.
      if (!pathname.endsWith('/')) return { status: 301, headers: { Location: `${pathname.slice(pathname.lastIndexOf('/') + 1)}/` } };
      const index = await inside(root, join(real, 'index.html'));
      if (index && (await stat(index)).isFile()) file = index;
      else {
        const items = (await readdir(real, { withFileTypes: true }))
          .filter((entry) => !entry.name.startsWith('.'))
          .sort((a, b) => a.name < b.name ? -1 : 1)
          .map((entry) => {
            const slash = entry.isDirectory() ? '/' : '';
            return `<li><a href="${encodeURIComponent(entry.name)}${slash}">${escapeHtml(entry.name + slash)}</a></li>`;
          });
        const title = escapeHtml(`Reports${path}`);
        return { status: 200, headers: { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache' },
          body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1><ul>${items.join('')}</ul>\n` };
      }
    }
    return { status: 200, body: await readFile(file),
      headers: { 'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' } };
  } catch { return { status: 404 }; }
}

/** Serves `root` read-only on localhost. A failure to listen, such as a taken port, is only logged. */
export function serveReports(root: string, port: number, log: Deps['log'], deps?: Deps): Server {
  const set = (reports: ReportsStatus | null) => {
    if (!deps) return;
    status(deps).reports = reports;
    writeStatus(deps);
  };
  const server = createServer((req, res) => {
    void answerReport(root, req.method ?? '', req.url ?? '/', req.headers.host ?? '').then(({ status, headers, body }) => res.writeHead(status, headers).end(body));
  });
  server.on('listening', () => set('serving'));
  server.on('error', (error: NodeJS.ErrnoException) => {
    const outcome = error.code === 'EADDRINUSE' ? 'port-in-use' : 'reports-failed';
    log({ event: 'reports', outcome });
    set(outcome === 'port-in-use' ? 'port-in-use' : 'failed');
  });
  server.on('close', () => {
    if (deps && status(deps).reports === 'serving') set(null);
  });
  server.listen(port, '127.0.0.1');
  return server;
}

/** Runners told no pool settings are saved, so that's logged once per change. */
const waitingForSettings = new WeakSet<Deps>();

type Versions = { inbox: number | null; reason: string | null; triedAt: number };
const versionsByDeps = new WeakMap<Deps, Versions>();
/** Cloud Inbox's contract version from its last answer, and how the last update attempt went. */
function versions(deps: Deps): Versions {
  let value = versionsByDeps.get(deps);
  if (!value) versionsByDeps.set(deps, value = { inbox: null, reason: null, triedAt: -Infinity });
  return value;
}

/** The menu bar's line for a contract version mismatch; no paths, since the pool sees it too. */
function notice(deps: Deps): string | null {
  const { inbox, reason } = versions(deps);
  if (inbox === null || inbox === CONTRACT_VERSION) return null;
  if (inbox < CONTRACT_VERSION) return `Cloud Inbox needs a deploy: it's on contract v${inbox}, this Runner is on v${CONTRACT_VERSION}.`;
  return status(deps).current ? 'Update waiting: a Job is in progress.' : reason;
}

// ponytail: one fixed retry gap; a failed setup run is retried on the same clock. Back off if it ever loops noisily.
const UPDATE_RETRY_MS = 10 * 60_000;

/**
 * A Runner behind Cloud Inbox, with no claimed Job and a clean checkout on `main`, pulls `main` and
 * hands over to setup's Runner refresh, which drains, checks and rolls back. Returns whether it started.
 */
async function updateIfBehind(deps: Deps): Promise<boolean> {
  const state = versions(deps);
  state.triedAt = (deps.now ?? Date.now)();
  const [outcome, reason] = await tryUpdate(deps, state.inbox!);
  if (reason !== state.reason) deps.log({ event: 'update', outcome });
  state.reason = reason;
  writeStatus(deps);
  return outcome === 'started';
}

/** Whether an update attempt is due: behind, no claimed Job, no drain under way, and the last attempt long enough ago. */
function updateDue(deps: Deps): boolean {
  const { inbox, triedAt } = versions(deps);
  return inbox !== null && inbox > CONTRACT_VERSION && !status(deps).current && !drainRequest(deps)
    && (deps.now ?? Date.now)() - triedAt >= UPDATE_RETRY_MS;
}

async function tryUpdate(deps: Deps, inboxVersion: number): Promise<[outcome: string, reason: string]> {
  const update = deps.update;
  if (!update) return ['no-checkout', 'Update needed: run npm run setup from the Factory checkout.'];
  const git = async (timeout: number, ...args: string[]) => (await deps.exec('git', ['-C', update.checkout, ...args], timeout)).stdout.trim();
  try {
    if (await git(30_000, 'symbolic-ref', '--short', 'HEAD') !== 'main') return ['off-main', 'Update waiting: the Factory checkout isn\'t on main.'];
    if (await git(30_000, '--no-optional-locks', 'status', '--porcelain')) return ['dirty', 'Update waiting: the Factory checkout has uncommitted changes.'];
  } catch {
    return ['unreadable', 'Update waiting: couldn\'t read the Factory checkout.'];
  }
  try { await git(120_000, 'pull', '--ff-only', 'origin', 'main'); } catch {
    return ['pull-failed', 'Update waiting: couldn\'t pull main into the Factory checkout.'];
  }
  // Without this, a main that hasn't caught up would reinstall the same Runner every retry.
  let pulled = 0;
  try {
    pulled = Number(/^export const CONTRACT_VERSION = (\d+);/m.exec(readFileSync(join(update.checkout, 'packages', 'hopper', 'contract.ts'), 'utf8'))?.[1]);
  } catch { /* Reported below. */ }
  if (!(pulled > CONTRACT_VERSION)) {
    return ['main-behind', `Update waiting: Cloud Inbox is on contract v${inboxVersion}, but main is still on v${pulled || '?'}.`];
  }
  // A setup someone started by hand while the pull ran already holds the lock.
  if (drainRequest(deps)) return ['draining', 'Update waiting: setup is already running.'];
  const failed = () => {
    versions(deps).reason = 'Update failed: see update.log in the Runner\'s logs folder.';
    deps.log({ event: 'update', outcome: 'failed' });
    writeStatus(deps);
  };
  try { update.start(join(update.checkout, 'packages', 'setup', 'setup.ts'), failed); } catch {
    return ['start-failed', 'Update waiting: couldn\'t start setup.'];
  }
  return ['started', 'Updating this Runner to match Cloud Inbox.'];
}

/**
 * One poll: one claim, which carries the status snapshot so the pool sees this Mac, and handles
 * any job it gets. Returns whether there was one.
 */
export async function poll(config: RunnerConfig, deps: Deps): Promise<boolean> {
  writeStatus(deps);
  // Setup's drain request follows within seconds, so this poll claims nothing.
  // Awaited only when due: an idle poll must reach its drain check below in the same tick.
  // Busy, so a drain isn't acknowledged in the middle of the pull.
  const updating = updateDue(deps) && await busy(deps, () => updateIfBehind(deps));
  const value = status(deps);
  const take = async (kinds: readonly JobKind[]) => {
    let claim: ClaimedJob | 'no-settings' | null;
    try {
      claim = await inbox(config, deps).claim(kinds);
      value.inbox = { status: 'ok', lastOkAt: time(deps) };
      if (claim === 'no-settings') {
        if (!waitingForSettings.has(deps)) {
          waitingForSettings.add(deps);
          deps.log({ event: 'claim', outcome: 'no-settings' });
          value.lastError = { identifier: null, outcome: 'no-settings', time: time(deps) };
        }
        return false;
      }
      // A claim for no kinds is answered before Cloud Inbox looks at settings, so it says nothing about them.
      if (kinds.length) {
        waitingForSettings.delete(deps);
        if (value.lastError?.identifier === null) value.lastError = null;
      }
    } catch (error) {
      waitingForSettings.delete(deps);
      value.inbox.status = 'unreachable';
      const message = (error as Error).message;
      value.lastError = { identifier: null, outcome: /^cloud-inbox-(\d{3}|claim|settings)$/.test(message) ? message : 'unreachable', time: time(deps) };
      throw error;
    } finally { writeStatus(deps); }
    if (!claim) return false;
    // An older Cloud Inbox reads no kinds as delegations. Leave its job alone: the lease expires and it waits again.
    if (!kinds.length) {
      deps.log({ event: 'claim', outcome: 'unasked-job' });
      return false;
    }
    await handleJob(config, deps, claim);
    return true;
  };
  // Checked and counted with no await between, so a drain can't slip in before the claim.
  // Updating, paused or draining, the claim asks for no kinds: it only keeps this Mac in the pool.
  return updating || value.paused || drainRequest(deps) ? take([]) : busy(deps, () => take(JOB_KINDS));
}

if (import.meta.main) {
  let config: RunnerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`factory-runner: ${(error as Error).message}`);
    process.exit(1);
  }
  // Setup checks a staged bundle against the installed config this way.
  if (process.argv[2] === '--check-config') process.exit(0);
  const stateDir = join(isAbsolute(process.env.XDG_STATE_HOME ?? '') ? process.env.XDG_STATE_HOME!
    : join(homedir(), '.local', 'state'), 'factory');
  const deps: Deps = {
    fetch,
    exec: execFileWith,
    log: (fields) => console.log(JSON.stringify(fields)),
    launches: join(dirname(CONFIG_PATH), 'launches.json'),
    watches: join(stateDir, 'watching.json'),
    status: join(stateDir, 'status.json'),
    paused: join(stateDir, 'paused'),
    drain: join(stateDir, 'drain.json'),
  };
  // install.sh records the checkout in the bundle; a Runner run from the checkout itself has none.
  const checkoutFile = join(import.meta.dirname, '..', 'checkout');
  const bundled = existsSync(checkoutFile);
  deps.criteria = join(bundled ? readFileSync(checkoutFile, 'utf8').trim() : join(import.meta.dirname, '..', '..', '..'), 'docs', 'fable-check.md');
  if (bundled) {
    deps.update = {
      checkout: readFileSync(checkoutFile, 'utf8').trim(),
      // Its own session, so it outlives this Runner when setup stops the LaunchAgent.
      start(setupScript, failed) {
        const log = openSync(join(homedir(), 'Library', 'Logs', 'factory-hopper', 'update.log'), 'a');
        try {
          spawn(process.execPath, [setupScript, '--runner-only'], { detached: true, stdio: ['ignore', log, log] })
            .on('error', failed).on('exit', (code) => { if (code !== 0) failed(); }).unref();
        } finally { closeSync(log); }
      },
    };
  }
  // Clears finished worktrees without the LaunchAgent: it claims nothing and writes no Runner state.
  const mode = process.argv[2];
  if (mode === '--list-finished-worktrees' || mode === '--remove-finished-worktrees') {
    // The entry goes to the Runner's own log, where install.sh points the LaunchAgent; stdout is the result.
    const log = (fields: Record<string, string | number>) => {
      try { appendFileSync(join(homedir(), 'Library', 'Logs', 'factory-hopper', 'runner.log'), `${JSON.stringify(fields)}\n`); } catch {}
    };
    // Exits once the write lands: a pipe on macOS is asynchronous, so exiting first could cut the JSON short.
    try {
      const result = mode === '--list-finished-worktrees' ? await finishedWorktrees(config, deps) : await removeFinishedWorktrees(config, { ...deps, log });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, () => process.exit(0));
    } catch (error) {
      process.stderr.write(`factory-runner: ${(error as Error).message}; nothing removed\n`, () => process.exit(1));
    }
    await new Promise(() => {});
  }
  startStatusHeartbeat(deps);
  serveReports(REPORTS, REPORTS_PORT, deps.log, deps);
  logStart(config, deps.log);
  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try { await checkWatches(config, deps); }
    finally { checking = false; }
  };
  void check();
  setInterval(check, 45_000);
  for (;;) {
    // Ids and outcomes only: the error itself may carry the URL or a body.
    await poll(config, deps).catch((error: Error) => deps.log({ event: 'claim', outcome: error.message.startsWith('cloud-inbox-') ? error.message : 'unreachable' }));
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
