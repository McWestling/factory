#!/usr/bin/env node
// Takes one-off screenshots outside any Help article, such as PR evidence, from a project's .factory/screenshots.ts:
// seed -> start -> shoot each --page -> stop. Several shots in one run share one seed and one app start.
import { resolve } from 'node:path';
import { takeShot, type Shot } from './capture.ts';
import { loadConfig } from './config.ts';
import { TARGET, target } from './read-figures.ts';
import { isMain, withApp, type RunOptions } from './run.ts';

const USAGE = 'usage: shot.ts --page <path> [--as <person>] [--click \'<role> "<name>"\']... [--wait \'<role> "<name>"\']... [--viewport desktop|mobile] --out <file.png> [--page ...]';

/** Reads shots from arguments. Each --page starts a new shot; the flags after it, up to the next --page, belong to it. */
export function parseShotArgs(args: string[]): Shot[] {
  if (args.length === 0) throw new Error(USAGE);
  const shots: Shot[] = [];
  let shot: Shot | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (flag === '--page') {
      shot = { page: value, viewport: 'desktop', out: '' };
      shots.push(shot);
      continue;
    }
    if (!shot) throw new Error(`${flag} comes before any --page\n${USAGE}`);
    if (flag === '--as') shot.as = value;
    else if (flag === '--out') shot.out = value;
    else if (flag === '--viewport') {
      if (value !== 'desktop' && value !== 'mobile') throw new Error('--viewport must be desktop or mobile');
      shot.viewport = value;
    } else if (flag === '--click' || flag === '--wait') {
      if (!TARGET.test(value)) throw new Error(`${flag} needs a role and a quoted name, like button "Menu"`);
      const key = flag === '--click' ? 'click' : 'wait';
      shot[key] = [...shot[key] ?? [], target(value)];
    } else throw new Error(`unknown flag ${flag}\n${USAGE}`);
  }
  for (const s of shots) if (!s.out) throw new Error(`--page ${s.page}: needs --out`);
  return shots;
}

/** Seeds and starts the app once, takes every shot, then stops the app. A shot with no --as signs in as defaultPerson. */
export async function shoot(options: { root: string; shots: Shot[] } & Pick<RunOptions, 'launchBrowser' | 'stopTimeoutMs'>): Promise<void> {
  const root = resolve(options.root);
  const config = await loadConfig(root);
  await withApp(root, config, options, async ({ browser, shotOptions, checkInterrupted }) => {
    for (const shot of options.shots) {
      checkInterrupted();
      const as = shot.as ?? config.defaultPerson;
      await takeShot(browser, { ...shot, ...as && { as } }, shotOptions);
    }
  });
}

if (isMain(import.meta.filename)) {
  try {
    const shots = parseShotArgs(process.argv.slice(2));
    await shoot({ root: process.cwd(), shots });
    for (const shot of shots) console.log(shot.out);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
