import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Browser } from './capture.ts';
import { loadProjectPlaywright, run, type ClosableBrowser } from './run.ts';

const RUN_CLI = join(import.meta.dirname, 'run.ts');

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('no port'));
      server.close(() => resolve(address.port));
    });
  });
}

function fakeBrowser(onGoto: (url: string, viewport: string) => { status?: number; fail?: string } | void): ClosableBrowser {
  const browser: Browser & { close(): Promise<void> } = {
    async newContext(options) {
      const viewport = options.viewport.width >= 1000 ? 'desktop' : 'mobile';
      return {
        async newPage() {
          return {
            async goto(url) {
              const res = onGoto(url, viewport);
              if (res?.fail) throw new Error(res.fail);
              return { status: () => res?.status ?? 200 };
            },
            getByRole: () => ({
              first: () => ({
                first() { return this; },
                async waitFor() {},
                async click() {},
                async scrollIntoViewIfNeeded() {},
                async boundingBox() { return { x: 0, y: 0, width: 100, height: 100 }; },
              }),
              async waitFor() {},
              async click() {},
              async scrollIntoViewIfNeeded() {},
              async boundingBox() { return { x: 0, y: 0, width: 100, height: 100 }; },
            }),
            locator: () => ({
              first: () => ({
                first() { return this; },
                async waitFor() {},
                async click() {},
                async scrollIntoViewIfNeeded() {},
                async boundingBox() { return { x: 0, y: 0, width: 100, height: 100 }; },
              }),
              async waitFor() {},
              async click() {},
              async scrollIntoViewIfNeeded() {},
              async boundingBox() { return { x: 0, y: 0, width: 100, height: 100 }; },
            }),
            async evaluate() { return { x: 0, y: 0 } as any; },
            async screenshot() { return Buffer.from(`shot:${viewport}`); },
          };
        },
        async close() {},
      };
    },
    async close() {},
  };
  return browser;
}

async function setupProject(options: {
  seedCode?: string;
  serverCode?: string;
  startEnv?: Record<string, string>;
  timeout?: number;
  articles: Record<string, string>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'shot-run-'));
  const port = await freePort();
  const eventsFile = join(root, 'events.log');
  const seedScript = join(root, 'seed.mjs');
  const serverScript = join(root, 'server.mjs');

  writeFileSync(seedScript, options.seedCode ?? `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(eventsFile)}, 'seed\\n');
  `);

  writeFileSync(serverScript, options.serverCode ?? `
    import { appendFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    const envTag = process.env.TEST_ENV ? ' ' + process.env.TEST_ENV : '';
    appendFileSync(${JSON.stringify(eventsFile)}, 'start' + envTag + '\\n');
    let healthLogged = false;
    const server = createServer((req, res) => {
      if (req.url === '/health') {
        if (!healthLogged) {
          healthLogged = true;
          appendFileSync(${JSON.stringify(eventsFile)}, 'ready\\n');
        }
        res.writeHead(200).end('ok');
        return;
      }
      res.writeHead(200).end('page');
    });
    server.listen(${port}, '127.0.0.1');
    const shutdown = () => {
      appendFileSync(${JSON.stringify(eventsFile)}, 'stop\\n');
      server.close(() => process.exit(0));
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  `);

  mkdirSync(join(root, '.factory'), { recursive: true });
  writeFileSync(join(root, '.factory/screenshots.ts'), `
    export default {
      baseURL: 'http://127.0.0.1:${port}',
      seed: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(seedScript)}`)},
      start: {
        command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)}`)},
        url: 'http://127.0.0.1:${port}/health',
        ${options.timeout !== undefined ? `timeout: ${options.timeout},` : ''}
        ${options.startEnv !== undefined ? `env: ${JSON.stringify(options.startEnv)},` : ''}
      },
      async signIn(_context: unknown, _person: string) {},
      articles: 'docs/help',
      imageRoot: 'public',
    };
  `);

  for (const [rel, content] of Object.entries(options.articles)) {
    const full = join(root, 'docs/help', rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }

  const readEvents = () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean) : []);
  return { root, port, eventsFile, readEvents };
}

test('runs in order: seed, start (with env), wait for start.url, shoot every article under articles, then stop', async () => {
  const { root, port, eventsFile, readEvents } = await setupProject({
    startEnv: { TEST_ENV: 'seeded' },
    articles: {
      'absences.md': [
        '# Absences',
        ':::figure',
        'desktop: /help-assets/absences-desktop.png',
        'mobile: /help-assets/absences-mobile.png',
        'page: /absences',
        ':::',
        ':::figure',
        'desktop: /help-assets/diagram.png',
        ':::',
      ].join('\n'),
      'nested/home.md': [
        '# Home',
        ':::figure',
        'desktop: /help-assets/home-desktop.png',
        'page: /',
        ':::',
      ].join('\n'),
    },
  });

  const { appendFileSync } = await import('node:fs');
  const logs: string[] = [];
  const result = await run({
    root,
    log: (line) => logs.push(line),
    launchBrowser: async () => fakeBrowser((url, viewport) => {
      appendFileSync(eventsFile, `shoot ${new URL(url).pathname} ${viewport}\n`);
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.shots, 3);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.skipped, [{ article: 'docs/help/absences.md', line: 7 }]);
  assert.deepEqual(readEvents(), [
    'seed',
    'start seeded',
    'ready',
    'shoot /absences desktop',
    'shoot /absences mobile',
    'shoot / desktop',
    'stop',
  ]);
  assert.equal(readFileSync(join(root, 'public/help-assets/absences-desktop.png'), 'utf8'), 'shot:desktop');
  assert.equal(readFileSync(join(root, 'public/help-assets/absences-mobile.png'), 'utf8'), 'shot:mobile');
  assert.equal(readFileSync(join(root, 'public/help-assets/home-desktop.png'), 'utf8'), 'shot:desktop');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
  assert.ok(logs.some((line) => line.includes('docs/help/absences.md:7')));
});

test('a failed seed ends the run before starting the app or taking any shot', async () => {
  const { root, readEvents } = await setupProject({
    seedCode: `
      import { appendFileSync } from 'node:fs';
      appendFileSync('events.log', 'seed-fail\\n');
      console.error('db seed broke');
      process.exit(2);
    `,
    articles: {
      'a.md': [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'),
    },
  });
  let browserLaunched = false;
  await assert.rejects(
    run({
      root,
      log: () => {},
      launchBrowser: async () => {
        browserLaunched = true;
        return fakeBrowser(() => {});
      },
    }),
    /seed failed \(exit code 2\)[\s\S]*db seed broke/,
  );
  assert.equal(browserLaunched, false);
  assert.deepEqual(readEvents(), ['seed-fail']);
});

test('a failed start ends the run before any shot', async () => {
  const { root, readEvents } = await setupProject({
    serverCode: `
      console.error('port bind exploded');
      process.exit(1);
    `,
    articles: {
      'a.md': [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'),
    },
  });
  let browserLaunched = false;
  await assert.rejects(
    run({
      root,
      log: () => {},
      launchBrowser: async () => {
        browserLaunched = true;
        return fakeBrowser(() => {});
      },
    }),
    /start command exited before[\s\S]*port bind exploded/,
  );
  assert.equal(browserLaunched, false);
  assert.deepEqual(readEvents(), ['seed']);
});

test('a start timeout stops the app and ends the run before any shot', async () => {
  const { root, readEvents } = await setupProject({
    timeout: 300,
    serverCode: `
      import { appendFileSync } from 'node:fs';
      appendFileSync('events.log', 'start-hung\\n');
      const timer = setInterval(() => {}, 1000);
      process.on('SIGTERM', () => {
        clearInterval(timer);
        appendFileSync('events.log', 'stop-hung\\n');
        process.exit(0);
      });
    `,
    articles: {
      'a.md': [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'),
    },
  });
  let browserLaunched = false;
  await assert.rejects(
    run({
      root,
      log: () => {},
      launchBrowser: async () => {
        browserLaunched = true;
        return fakeBrowser(() => {});
      },
    }),
    /timed out after 300ms/,
  );
  assert.equal(browserLaunched, false);
  assert.deepEqual(readEvents(), ['seed', 'start-hung', 'stop-hung']);
});

test('refuses to reuse an already-running server at start.url', async () => {
  const { createServer: createHttpServer } = await import('node:http');
  const { root, port, readEvents } = await setupProject({
    articles: {
      'a.md': [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'),
    },
  });
  const existing = createHttpServer((_req, res) => res.writeHead(200).end('already here'));
  await new Promise<void>((r) => existing.listen(port, '127.0.0.1', r));
  try {
    let browserLaunched = false;
    await assert.rejects(
      run({
        root,
        log: () => {},
        launchBrowser: async () => {
          browserLaunched = true;
          return fakeBrowser(() => {});
        },
      }),
      /already answering/,
    );
    assert.equal(browserLaunched, false);
    assert.deepEqual(readEvents(), []);
  } finally {
    await new Promise<void>((r) => existing.close(() => r()));
  }
});

test('article arguments shoot only those articles and reject unknown article paths before seeding', async () => {
  const { root, readEvents } = await setupProject({
    articles: {
      'first.md': [':::figure', 'desktop: /first.png', 'page: /first', ':::'].join('\n'),
      'second.md': [':::figure', 'desktop: /second.png', 'page: /second', ':::'].join('\n'),
      'third.md': [':::figure', 'desktop: /third.png', 'page: /third', ':::'].join('\n'),
    },
  });

  await assert.rejects(
    run({ root, articles: ['docs/help/missing.md'], log: () => {}, launchBrowser: async () => fakeBrowser(() => {}) }),
    /article not found: docs\/help\/missing\.md/,
  );
  assert.deepEqual(readEvents(), []);

  const shotPages: string[] = [];
  const result = await run({
    root,
    articles: ['docs/help/second.md', 'third.md'],
    log: () => {},
    launchBrowser: async () => fakeBrowser((url) => { shotPages.push(new URL(url).pathname); }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.shots, 2);
  assert.deepEqual(shotPages, ['/second', '/third']);
  assert.equal(existsSync(join(root, 'public/first.png')), false);
  assert.equal(existsSync(join(root, 'public/second.png')), true);
  assert.equal(existsSync(join(root, 'public/third.png')), true);
});

test('a failing figure keeps going, leaves both of its existing images untouched, lists failures and skipped figures, and stops the app', async () => {
  const { root, port, readEvents } = await setupProject({
    articles: {
      'a.md': [
        '# Article A',
        ':::figure',
        'desktop: /help-assets/broken-desktop.png',
        'mobile: /help-assets/broken-mobile.png',
        'page: /broken',
        ':::',
        ':::figure',
        'desktop: /help-assets/diagram.png',
        ':::',
        ':::figure',
        'desktop: /help-assets/good-desktop.png',
        'page: /good',
        ':::',
      ].join('\n'),
    },
  });

  mkdirSync(join(root, 'public/help-assets'), { recursive: true });
  writeFileSync(join(root, 'public/help-assets/broken-desktop.png'), 'old-desktop');
  writeFileSync(join(root, 'public/help-assets/broken-mobile.png'), 'old-mobile');

  const logs: string[] = [];
  const result = await run({
    root,
    log: (line) => logs.push(line),
    launchBrowser: async () => fakeBrowser((url, viewport) => {
      // Desktop succeeds, mobile fails: BOTH existing images of this figure must remain untouched.
      if (new URL(url).pathname === '/broken' && viewport === 'mobile') return { status: 404 };
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.shots, 1);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].article, 'docs/help/a.md');
  assert.equal(result.failures[0].line, 2);
  assert.equal(result.failures[0].viewport, 'mobile');
  assert.match(result.failures[0].error, /404/);
  assert.deepEqual(result.skipped, [{ article: 'docs/help/a.md', line: 7 }]);

  // Failed figure's existing images untouched; later figure's image written.
  assert.equal(readFileSync(join(root, 'public/help-assets/broken-desktop.png'), 'utf8'), 'old-desktop');
  assert.equal(readFileSync(join(root, 'public/help-assets/broken-mobile.png'), 'utf8'), 'old-mobile');
  assert.equal(readFileSync(join(root, 'public/help-assets/good-desktop.png'), 'utf8'), 'shot:desktop');

  // No staged temp files left behind.
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(join(root, 'public/help-assets')).sort(), [
    'broken-desktop.png',
    'broken-mobile.png',
    'good-desktop.png',
  ]);

  // Output lists both skipped and failed figures, and app was stopped.
  assert.ok(logs.some((line) => line.includes('docs/help/a.md:7')));
  assert.ok(logs.some((line) => line.includes('docs/help/a.md:2') && line.includes('404')));
  assert.equal(readEvents().at(-1), 'stop');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});

test('stops the app even when browser launch throws after the app has started', async () => {
  const { root, port, readEvents } = await setupProject({
    articles: {
      'a.md': [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'),
    },
  });
  await assert.rejects(
    run({
      root,
      log: () => {},
      launchBrowser: async () => { throw new Error('chromium missing'); },
    }),
    /chromium missing/,
  );
  assert.deepEqual(readEvents(), ['seed', 'start', 'ready', 'stop']);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});

function installFakePlaywright(root: string, options: { failPath?: string; delayMs?: number } = {}) {
  const pkgDir = join(root, 'node_modules/playwright');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'playwright', type: 'module', main: 'index.mjs' }));
  writeFileSync(join(pkgDir, 'index.mjs'), `
    export const chromium = {
      async launch() {
        const timers = new Set();
        return {
          async newContext(opts) {
            const vp = opts.viewport.width >= 1000 ? 'desktop' : 'mobile';
            return {
              async newPage() {
                return {
                  async goto(url) {
                    const pathname = new URL(url).pathname;
                    if (${options.delayMs ?? 0} > 0) {
                      process.stdout.write('SHOOTING ' + pathname + '\\n');
                      await new Promise((resolve, reject) => {
                        const t = setTimeout(() => { timers.delete(entry); resolve(); }, ${options.delayMs ?? 0});
                        const entry = { t, reject };
                        timers.add(entry);
                      });
                    }
                    if (${JSON.stringify(options.failPath ?? null)} === pathname) return { status: () => 404 };
                    return { status: () => 200 };
                  },
                  getByRole() { return { first() { return this; }, async waitFor() {}, async click() {}, async scrollIntoViewIfNeeded() {}, async boundingBox() { return { x: 0, y: 0, width: 10, height: 10 }; } }; },
                  locator() { return { first() { return this; }, async waitFor() {}, async click() {}, async scrollIntoViewIfNeeded() {}, async boundingBox() { return { x: 0, y: 0, width: 10, height: 10 }; } }; },
                  async evaluate() { return { x: 0, y: 0 }; },
                  async screenshot() { return Buffer.from('pw:' + vp); },
                };
              },
              async close() {},
            };
          },
          async close() {
            for (const entry of timers) {
              clearTimeout(entry.t);
              entry.reject(new Error('browser closed'));
            }
            timers.clear();
          },
        };
      },
    };
  `);
}

function runCli(cwd: string, args: string[] = []): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUN_CLI, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('CLI imports Playwright from the project at run time, exits 0 on success and non-zero with failure list when a figure fails', async () => {
  const { root, readEvents } = await setupProject({
    articles: {
      'good.md': [':::figure', 'desktop: /good.png', 'page: /good', ':::'].join('\n'),
      'bad.md': [
        ':::figure', 'desktop: /bad.png', 'page: /missing', ':::',
        ':::figure', 'desktop: /skip.png', ':::',
      ].join('\n'),
    },
  });
  installFakePlaywright(root, { failPath: '/missing' });

  const okRun = await runCli(root, ['docs/help/good.md']);
  assert.equal(okRun.code, 0, okRun.stderr);
  assert.equal(readFileSync(join(root, 'public/good.png'), 'utf8'), 'pw:desktop');

  const failRun = await runCli(root);
  assert.notEqual(failRun.code, 0);
  assert.match(failRun.stdout, /docs\/help\/bad\.md:1[\s\S]*404/);
  assert.match(failRun.stdout, /docs\/help\/bad\.md:5/);
  assert.equal(readEvents().at(-1), 'stop');
});

test('CLI stops the app and exits non-zero on SIGINT during a run', async () => {
  const { root, port, readEvents } = await setupProject({
    articles: {
      'slow.md': [':::figure', 'desktop: /slow.png', 'page: /slow', ':::'].join('\n'),
    },
  });
  installFakePlaywright(root, { delayMs: 5_000 });

  const child = spawn(process.execPath, [RUN_CLI], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const exitCode = await new Promise<number | null>((resolve) => {
    let sent = false;
    child.stdout.on('data', (chunk) => {
      if (!sent && String(chunk).includes('SHOOTING /slow')) {
        sent = true;
        child.kill('SIGINT');
      }
    });
    child.once('close', (code) => resolve(code));
  });

  assert.notEqual(exitCode, 0);
  assert.equal(readEvents().at(-1), 'stop');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});

test('reports a clear error and stops the app when Playwright is not installed in the project', async () => {
  const { root, readEvents } = await setupProject({
    articles: {
      'a.md': [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'),
    },
  });
  await assert.rejects(run({ root, log: () => {} }), /Playwright is not installed/);
  assert.deepEqual(readEvents(), ['seed', 'start', 'ready', 'stop']);
});

// No speed bound: a slow machine may take as long as it needs. The timeout only turns a
// broken SIGKILL path, where run() waits forever on the grandchild, into a failure.
// So this proves the SIGKILL happens, not how soon: no test checks that stopTimeoutMs is honored.
test('SIGKILLs a stubborn grandchild that ignores SIGTERM even after its shell leader exits', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'shot-stubborn-'));
  const port = await freePort();
  const seedScript = join(root, 'seed.mjs');
  const serverScript = join(root, 'stubborn.mjs');
  const pidFile = join(root, 'stubborn.pid');
  let provedDead = false;
  t.after(() => {
    // If the runner failed to kill it, don't leave it holding the port and the test process open.
    if (provedDead) return;
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (pid > 0) process.kill(pid, 'SIGKILL'); // never 0, which would signal our own process group
    } catch {}
  });

  writeFileSync(seedScript, '');
  writeFileSync(serverScript, `
    import { createServer } from 'node:http';
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.on('SIGTERM', () => { /* ignore SIGTERM like a stuck dev server */ });
    createServer((_req, res) => res.writeHead(200).end('ok')).listen(${port}, '127.0.0.1');
  `);

  mkdirSync(join(root, '.factory'), { recursive: true });
  writeFileSync(join(root, '.factory/screenshots.ts'), `
    export default {
      baseURL: 'http://127.0.0.1:${port}',
      seed: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(seedScript)}`)},
      start: {
        command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)} & wait`)},
        url: 'http://127.0.0.1:${port}/health',
      },
      async signIn() {},
      articles: 'docs/help',
      imageRoot: 'public',
    };
  `);
  mkdirSync(join(root, 'docs/help'), { recursive: true });
  writeFileSync(join(root, 'docs/help/a.md'), [':::figure', 'desktop: /a.png', 'page: /a', ':::'].join('\n'));

  const result = await run({
    root,
    log: () => {},
    stopTimeoutMs: 300,
    launchBrowser: async () => fakeBrowser(() => {}),
  });

  assert.equal(result.ok, true);
  // It ignores SIGTERM, so only the SIGKILL can close its port.
  // The port, not the pid: a pid check can see a not-yet-reaped zombie on Linux.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
  provedDead = true;
});

/** A project with one Playwright package installed, whose entry is CommonJS like the real ones. */
function playwrightProject(name: string, entry: string): string {
  const root = mkdtempSync(join(tmpdir(), 'shot-pw-'));
  writeFileSync(join(root, 'package.json'), '{}');
  const dir = join(root, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), entry);
  return root;
}

// Built at run time like Playwright's own entry, so Node can't see `chromium` as a named export.
const cjsEntry = `
  const pw = {};
  pw['chrom' + 'ium'] = { launch: async () => ({ close: async () => {}, from: 'cjs' }) };
  module.exports = pw;
`;

for (const name of ['@playwright/test', 'playwright', 'playwright-core']) {
  test(`loadProjectPlaywright launches chromium from a CommonJS ${name} entry`, async () => {
    const launch = await loadProjectPlaywright(playwrightProject(name, cjsEntry));
    assert.equal(((await launch()) as unknown as { from: string }).from, 'cjs');
  });
}

test('loadProjectPlaywright launches chromium from a named ESM export', async () => {
  const root = playwrightProject('playwright', '');
  const dir = join(root, 'node_modules', 'playwright');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'playwright', type: 'module', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), "export const chromium = { launch: async () => ({ close: async () => {}, from: 'esm' }) };");
  const launch = await loadProjectPlaywright(root);
  assert.equal(((await launch()) as unknown as { from: string }).from, 'esm');
});

test('loadProjectPlaywright rejects a module without chromium.launch()', async () => {
  await assert.rejects(
    loadProjectPlaywright(playwrightProject('playwright', 'module.exports = { firefox: {} };')),
    /does not export chromium\.launch\(\)/,
  );
});
