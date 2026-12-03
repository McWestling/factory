#!/usr/bin/env node
// Runs the Help screenshot generator from a project's .factory/screenshots.ts config:
// seed -> start -> wait for start.url -> shoot -> stop.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { takeShot, type Browser, type Shot } from './capture.ts';
import { loadConfig, type ScreenshotConfig } from './config.ts';
import { readArticleFigures, type Figure, type Skipped } from './read-figures.ts';

export interface ClosableBrowser extends Browser {
  close(): Promise<void>;
}

export type FigureFailure = {
  article: string;
  line: number;
  viewport: Shot['viewport'];
  error: string;
};

export type RunResult = {
  ok: boolean;
  shots: number;
  failures: FigureFailure[];
  skipped: Skipped[];
};

export type RunOptions = {
  root: string;
  articles?: string[];
  launchBrowser?: () => Promise<ClosableBrowser>;
  log?: (line: string) => void;
  stopTimeoutMs?: number;
};

const POLL_MS = 100;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const OUTPUT_LIMIT = 4_000;

/** Runs the full screenshot workflow from `<root>/.factory/screenshots.ts`. */
export async function run(options: RunOptions): Promise<RunResult> {
  const root = resolve(options.root);
  const log = options.log ?? ((line: string) => console.log(line));
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const config = await loadConfig(root);
  const articlePaths = resolveArticles(root, config, options.articles ?? []);

  const figures: Figure[] = [];
  const skipped: Skipped[] = [];
  const imageRoot = resolve(root, config.imageRoot);
  for (const file of articlePaths) {
    const label = toPosix(relative(root, file));
    const parsed = readArticleFigures(label, readFileSync(file, 'utf8'), {
      ...(config.defaultPerson !== undefined ? { defaultPerson: config.defaultPerson } : {}),
      imageRoot,
    });
    figures.push(...parsed.figures);
    skipped.push(...parsed.skipped);
  }

  let interrupted: NodeJS.Signals | null = null;
  let activeSeed: ChildProcess | null = null;
  let activeApp: ChildProcess | null = null;
  let activeBrowser: ClosableBrowser | null = null;
  let interruptNotify: (() => void) | null = null;
  let rejectOnInterrupt!: (error: Error) => void;
  const interruptedPromise = new Promise<never>((_, reject) => { rejectOnInterrupt = reject; });
  interruptedPromise.catch(() => {});

  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = signal;
    if (activeSeed) killProcessGroup(activeSeed, 'SIGTERM');
    if (activeApp) killProcessGroup(activeApp, 'SIGTERM');
    if (activeBrowser) void activeBrowser.close().catch(() => {});
    interruptNotify?.();
    rejectOnInterrupt(new Error(`Interrupted by ${signal}`));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const checkInterrupted = () => {
    if (interrupted) throw new Error(`Interrupted by ${interrupted}`);
  };

  try {
    // 1. Seed
    await runSeed(config.seed, root, (child) => { activeSeed = child; });
    activeSeed = null;
    checkInterrupted();

    // 2. Never reuse a running server
    if (await urlAnswers(config.start.url)) {
      throw new Error(`start.url (${config.start.url}) is already answering; stop the running server first`);
    }

    // 3. Start and wait for start.url, always stopping the app afterward
    const app = startApp(config, root);
    activeApp = app.child;
    try {
      await waitForReady(config.start.url, config.start.timeout, app, () => interrupted, (fn) => { interruptNotify = fn; });
      interruptNotify = null;
      checkInterrupted();

      // 4. Shoot
      const launch = options.launchBrowser ?? (await loadProjectPlaywright(root));
      const launchPromise = launch();
      launchPromise.then((b) => { if (interrupted) void b.close().catch(() => {}); }, () => {});
      const browser = await Promise.race([launchPromise, interruptedPromise]);
      activeBrowser = browser;
      const failures: FigureFailure[] = [];
      let shots = 0;
      const shotOptions = {
        baseURL: config.baseURL,
        signIn: async (context: Parameters<ScreenshotConfig['signIn']>[0], person: string) => {
          await config.signIn(context, person);
        },
        cropPadding: config.cropPadding,
        viewports: config.viewports,
      };
      try {
        let stageCounter = 0;
        for (const figure of figures) {
          checkInterrupted();
          const staged: Array<{ tmp: string; out: string }> = [];
          let failed: FigureFailure | null = null;
          for (const shot of figure.shots) {
            checkInterrupted();
            const tmp = `${shot.out}.stage-${process.pid}-${++stageCounter}`;
            staged.push({ tmp, out: shot.out });
            try {
              const shotPromise = takeShot(browser, { ...shot, out: tmp }, shotOptions);
              shotPromise.then(() => { if (interrupted) rmSync(tmp, { force: true }); }, () => {});
              await Promise.race([shotPromise, interruptedPromise]);
            } catch (error) {
              if (interrupted) {
                for (const entry of staged) rmSync(entry.tmp, { force: true });
                throw error;
              }
              failed = {
                article: figure.article,
                line: figure.line,
                viewport: shot.viewport,
                error: error instanceof Error ? error.message : String(error),
              };
              break;
            }
          }
          if (interrupted) {
            for (const entry of staged) rmSync(entry.tmp, { force: true });
            checkInterrupted();
          }
          if (failed) {
            for (const entry of staged) rmSync(entry.tmp, { force: true });
            failures.push(failed);
            continue;
          }
          try {
            for (const entry of staged) renameSync(entry.tmp, entry.out);
            shots += staged.length;
          } catch (error) {
            for (const entry of staged) rmSync(entry.tmp, { force: true });
            failures.push({
              article: figure.article,
              line: figure.line,
              viewport: figure.shots[0].viewport,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        checkInterrupted();
      } finally {
        activeBrowser = null;
        await browser.close().catch(() => {});
      }

      const result: RunResult = { ok: failures.length === 0, shots, failures, skipped };
      report(result, log);
      return result;
    } finally {
      interruptNotify = null;
      activeApp = null;
      await stopProcess(app.child, app.exited, stopTimeoutMs);
    }
  } finally {
    activeSeed = null;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function report(result: RunResult, log: (line: string) => void) {
  log(`Screenshots: ${result.shots} taken, ${result.failures.length} failed, ${result.skipped.length} skipped`);
  if (result.skipped.length > 0) {
    log('Skipped figures:');
    for (const s of result.skipped) log(`- ${s.article}:${s.line} (no page:)`);
  }
  if (result.failures.length > 0) {
    log('Failed figures:');
    for (const f of result.failures) log(`- ${f.article}:${f.line} (${f.viewport}): ${f.error}`);
  }
}

function resolveArticles(root: string, config: ScreenshotConfig, requested: string[]): string[] {
  const articlesDir = resolve(root, config.articles);
  if (requested.length === 0) {
    if (!existsSync(articlesDir) || !statSync(articlesDir).isDirectory()) {
      throw new Error(`articles folder not found: ${config.articles}`);
    }
    return collectMarkdown(articlesDir).sort((a, b) => toPosix(relative(root, a)).localeCompare(toPosix(relative(root, b))));
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const arg of requested) {
    const direct = resolve(root, arg);
    const nested = resolve(articlesDir, arg);
    let found: string | null = null;
    if (existsSync(direct) && statSync(direct).isFile()) found = direct;
    else if (existsSync(nested) && statSync(nested).isFile()) found = nested;
    if (!found) throw new Error(`article not found: ${arg}`);
    if (!seen.has(found)) {
      seen.add(found);
      resolved.push(found);
    }
  }
  return resolved;
}

function collectMarkdown(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
  }
  return files;
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

function attachTail(child: ChildProcess): () => string {
  let tail = '';
  const append = (chunk: Buffer | string) => {
    tail += String(chunk);
    if (tail.length > OUTPUT_LIMIT) tail = tail.slice(-OUTPUT_LIMIT);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return () => tail.trim();
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    // Already exited.
  }
}

async function stopProcess(child: ChildProcess, exited: Promise<void>, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited;
    return;
  }
  killProcessGroup(child, 'SIGTERM');
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((r) => { timer = setTimeout(() => r(true), timeoutMs); timer.unref(); }),
  ]);
  if (timer) clearTimeout(timer);
  if (timedOut) {
    killProcessGroup(child, 'SIGKILL');
    await exited;
  }
}

async function runSeed(command: string, root: string, track: (child: ChildProcess) => void): Promise<void> {
  const child = spawn(command, {
    cwd: root,
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  track(child);
  const getTail = attachTail(child);
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((r) => {
    child.once('error', (error) => r({ code: null, signal: null, error }));
    child.once('close', (code, signal) => r({ code, signal }));
  });
  if (result.error) throw new Error(`seed failed to start: ${result.error.message}`);
  if (result.code !== 0) {
    const detail = getTail();
    const status = result.signal ? `signal ${result.signal}` : `exit code ${result.code}`;
    throw new Error(`seed failed (${status})${detail ? `:\n${detail}` : ''}`);
  }
}

type StartedApp = {
  child: ChildProcess;
  exited: Promise<void>;
  exitInfo: () => { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null;
  getTail: () => string;
};

function startApp(config: ScreenshotConfig, root: string): StartedApp {
  const child = spawn(config.start.command, {
    cwd: root,
    shell: true,
    detached: process.platform !== 'win32',
    env: { ...process.env, ...(config.start.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const getTail = attachTail(child);
  let info: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null = null;
  const exited = new Promise<void>((r) => {
    child.once('error', (error) => { info = { code: null, signal: null, error }; r(); });
    child.once('close', (code, signal) => { info = { code, signal }; r(); });
  });
  return { child, exited, exitInfo: () => info, getTail };
}

async function urlAnswers(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

async function waitForReady(
  url: string,
  timeoutMs: number,
  app: StartedApp,
  getInterrupted: () => NodeJS.Signals | null,
  setNotify: (fn: (() => void) | null) => void,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const abort = new AbortController();
  let wake: (() => void) | null = null;
  const trigger = () => {
    abort.abort();
    wake?.();
  };
  void app.exited.then(trigger);
  setNotify(trigger);
  try {
    while (true) {
      const sig = getInterrupted();
      if (sig) throw new Error(`Interrupted by ${sig}`);
      const exited = app.exitInfo();
      if (exited) {
        const detail = app.getTail();
        const why = exited.error ? exited.error.message : exited.signal ? `signal ${exited.signal}` : `exit code ${exited.code}`;
        throw new Error(`start command exited before ${url} was ready (${why})${detail ? `:\n${detail}` : ''}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const detail = app.getTail();
        throw new Error(`timed out after ${timeoutMs}ms waiting for ${url}${detail ? `:\n${detail}` : ''}`);
      }
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(Math.min(2_000, remaining))]);
        const res = await fetch(url, { signal });
        await res.body?.cancel();
        if (res.status < 400) return;
      } catch {
        // Not ready yet; keep polling.
      }
      const waitMs = Math.min(POLL_MS, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) {
        await new Promise<void>((r) => {
          const timer = setTimeout(done, waitMs);
          timer.unref();
          function done() {
            clearTimeout(timer);
            wake = null;
            r();
          }
          wake = done;
        });
      }
    }
  } finally {
    wake = null;
    setNotify(null);
  }
}

/** Dynamically loads Playwright from the target project at run time; Factory itself has no Playwright dependency. */
export async function loadProjectPlaywright(root: string): Promise<() => Promise<ClosableBrowser>> {
  const req = createRequire(join(root, 'package.json'));
  const candidates = ['playwright', '@playwright/test', 'playwright-core'];
  let resolvedPath: string | null = null;
  for (const name of candidates) {
    try {
      resolvedPath = req.resolve(name);
      break;
    } catch {
      // Try next candidate.
    }
  }
  if (!resolvedPath) {
    throw new Error(`Playwright is not installed in ${root}: install playwright or @playwright/test`);
  }
  const pw = await import(pathToFileURL(resolvedPath).href) as { chromium?: { launch(): Promise<ClosableBrowser> } };
  if (!pw.chromium || typeof pw.chromium.launch !== 'function') {
    throw new Error(`Playwright module at ${resolvedPath} does not export chromium.launch()`);
  }
  return () => pw.chromium!.launch();
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(import.meta.filename);
  } catch {
    return process.argv[1] === import.meta.filename;
  }
}

if (isMain()) {
  try {
    const result = await run({ root: process.cwd(), articles: process.argv.slice(2) });
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
