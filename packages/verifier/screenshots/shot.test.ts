import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Locator, Page } from './capture.ts';
import type { ClosableBrowser } from './run.ts';
import { parseShotArgs, shoot } from './shot.ts';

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

/** A project whose seed and server append to events.log, so a test can see one seed and one start. */
async function project() {
  const root = mkdtempSync(join(tmpdir(), 'shot-'));
  const port = await freePort();
  const events = join(root, 'events.log');
  writeFileSync(join(root, 'seed.mjs'), `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(events)}, 'seed\\n');`);
  writeFileSync(join(root, 'server.mjs'), `
    import { appendFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    appendFileSync(${JSON.stringify(events)}, 'start\\n');
    const server = createServer((req, res) => res.writeHead(200).end('ok')).listen(${port}, '127.0.0.1');
    process.on('SIGTERM', () => { appendFileSync(${JSON.stringify(events)}, 'stop\\n'); server.close(() => process.exit(0)); });
  `);
  const node = JSON.stringify(process.execPath);
  mkdirSync(join(root, '.factory'));
  writeFileSync(join(root, '.factory/screenshots.ts'), `
    import { appendFileSync } from 'node:fs';
    export default {
      baseURL: 'http://127.0.0.1:${port}',
      seed: ${JSON.stringify(`${node} seed.mjs`)},
      start: { command: ${JSON.stringify(`${node} server.mjs`)}, url: 'http://127.0.0.1:${port}/' },
      async signIn(_context: unknown, person: string) { appendFileSync(${JSON.stringify(events)}, 'sign in ' + person + '\\n'); },
      articles: 'docs/help',
      imageRoot: 'public',
      defaultPerson: 'admin',
    };
  `);
  const readEvents = () => readFileSync(events, 'utf8').trim().split('\n');
  return { root, events, readEvents };
}

/** Records each page visit, click and wait, and returns the viewport width as the image. */
function fakeBrowser(log: (line: string) => void): ClosableBrowser {
  const locator = (what: string): Locator => ({
    first() { return this; },
    async click() { log(`click ${what}`); },
    async waitFor() { log(`wait ${what}`); },
    async scrollIntoViewIfNeeded() {},
    async boundingBox() { return null; },
  });
  return {
    async newContext({ viewport }) {
      return {
        async newPage(): Promise<Page> {
          return {
            async goto(url) { log(`goto ${new URL(url).pathname}`); return { status: () => 200 }; },
            getByRole: (role, { name }) => locator(`${role} "${name}"`),
            locator: (selector) => locator(selector),
            async evaluate() { return { x: 0, y: 0 } as never; },
            async screenshot() { return Buffer.from(`width ${viewport.width}`); },
          };
        },
        async close() {},
      };
    },
    async close() {},
  };
}

test('shoot takes each shot as its person, with one seed and one app start, then stops the app', async () => {
  const { root, readEvents } = await project();
  const out = mkdtempSync(join(tmpdir(), 'shot-out-'));
  const { appendFileSync } = await import('node:fs');
  const browserLog: string[] = [];
  await shoot({
    root,
    shots: parseShotArgs([
      '--page', '/absences', '--as', 'alice', '--out', join(out, 'absences.png'),
      '--page', '/absences/new', '--viewport', 'mobile', '--click', 'button "New absence"', '--wait', 'dialog "New absence"', '--out', join(out, 'new.png'),
    ]),
    launchBrowser: async () => fakeBrowser((line) => { browserLog.push(line); appendFileSync(join(root, 'events.log'), 'shoot\n'); }),
  });

  assert.equal(readFileSync(join(out, 'absences.png'), 'utf8'), 'width 1280');
  assert.equal(readFileSync(join(out, 'new.png'), 'utf8'), 'width 390');
  assert.deepEqual(browserLog, ['goto /absences', 'goto /absences/new', 'wait button "New absence"', 'click button "New absence"', 'wait dialog "New absence"']);
  // The second shot names no person, so it signs in as the config's defaultPerson.
  assert.deepEqual(readEvents().filter((e) => e !== 'shoot'), ['seed', 'start', 'sign in alice', 'sign in admin', 'stop']);
});

test('parseShotArgs rejects a shot with no --out, a bad target, or a flag before any --page', () => {
  assert.throws(() => parseShotArgs(['--page', '/a']), /--page \/a: needs --out/);
  assert.throws(() => parseShotArgs(['--page', '/a', '--click', 'Menu', '--out', 'a.png']), /--click needs a role and a quoted name/);
  assert.throws(() => parseShotArgs(['--out', 'a.png']), /--out comes before any --page/);
  assert.throws(() => parseShotArgs(['--page', '/a', '--viewport', 'tablet', '--out', 'a.png']), /--viewport must be desktop or mobile/);
  assert.throws(() => parseShotArgs([]), /usage/);
});
