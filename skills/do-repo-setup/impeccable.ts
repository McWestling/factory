// Installs or updates Impeccable's skill for each selected agent app, from one pinned and verified release.
// Usage: node impeccable.ts <claude|codex|antigravity>... [--check] [--adopt]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export type Pin = { skill: string; engine: string; bundle: string };

/** Bump all three together; README.md's "Bumping Impeccable" says where each value comes from. */
export const PIN: Pin = {
  skill: '4.13.16',
  engine: '0.1.51',
  bundle: '91db45cbe75895da50e14be0295e76ea685cd8f72e6e5dc3f1b1c28ae631e654',
};

/** Each app's copy inside the release bundle, and where the app reads user-level skills, relative to home. */
export const APPS: Record<string, { from: string; to: string }> = {
  claude: { from: '.claude/skills/impeccable', to: '.claude/skills/impeccable' },
  codex: { from: '.agents/skills/impeccable', to: '.agents/skills/impeccable' },
  antigravity: { from: '.agent/skills/impeccable', to: '.gemini/config/skills/impeccable' },
};

export type ImpeccableDeps = {
  home: string;
  stateDir: string;
  engineHome: string;
  platform: string;
  arch: string;
  /** The command a person reruns to finish, named in messages. */
  rerun: string;
  pin?: Pin;
  download(url: string): Promise<Buffer>;
  /** Asks whether Factory may manage a copy it didn't install that already matches the pinned bundle. */
  adopt(app: string, path: string): Promise<boolean>;
};

type Result = { ok: boolean; line: string };
type Tree = Record<string, string>;
type Records = { copies: Record<string, { skill: string; engine: string; files: Tree }> };

const RELEASES = 'https://github.com/pbakaus/impeccable/releases/download';
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const version = (dir: string) => /^\s*version:\s*["']?([^\s"']+)/m.exec(readText(join(dir, 'SKILL.md')))?.[1];
const readText = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

/** Every file under a real directory, by digest, or null when the path isn't one. */
function tree(dir: string): Tree | null {
  try { if (!lstatSync(dir).isDirectory()) return null; } catch { return null; }
  const files: Tree = {};
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel))) {
      if (name === '.DS_Store') continue;
      const path = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(join(dir, path));
      if (stat.isSymbolicLink()) files[path] = `link:${readlinkSync(join(dir, path))}`;
      else if (stat.isDirectory()) walk(path);
      else files[path] = sha(readFileSync(join(dir, path)));
    }
  };
  walk('');
  return files;
}

/** The release bundle, from Factory's cache when it still matches the pinned digest, otherwise downloaded and checked. */
async function bundle(deps: ImpeccableDeps, pin: Pin) {
  const cached = join(deps.stateDir, 'impeccable', `universal-${pin.skill}.zip`);
  if (existsSync(cached) && sha(readFileSync(cached)) === pin.bundle) return cached;
  let bytes: Buffer;
  try { bytes = await deps.download(`${RELEASES}/skill-v${pin.skill}/universal.zip`); } catch (error) {
    throw new Error(`Couldn't download Impeccable ${pin.skill}: ${(error as Error).message}`);
  }
  if (sha(bytes) !== pin.bundle) throw new Error(`Impeccable ${pin.skill}'s download doesn't match Factory's pinned digest`);
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, bytes);
  return cached;
}

/** The pinned engine in Impeccable's shared cache, verified against the bundle's checksums, with the stamp its launcher trusts. */
async function engine(deps: ImpeccableDeps, pin: Pin, checksums: string) {
  const tag = `${deps.platform}-${deps.arch}`;
  const expected = new RegExp(`^${pin.engine.replaceAll('.', '\\.')} impeccable-${tag} ([0-9a-f]{64})$`, 'm').exec(readText(checksums))?.[1];
  if (!expected) throw new Error(`Impeccable's engine ${pin.engine} has no checksum for ${tag}`);
  const binary = join(deps.engineHome, 'bin', pin.engine, 'impeccable');
  let bytes: Buffer | null = existsSync(binary) ? readFileSync(binary) : null;
  if (!bytes || sha(bytes) !== expected) {
    try { bytes = await deps.download(`${RELEASES}/engine-v${pin.engine}/impeccable-${tag}`); } catch (error) {
      throw new Error(`Couldn't download Impeccable's engine ${pin.engine}: ${(error as Error).message}`);
    }
    if (sha(bytes) !== expected) throw new Error(`Impeccable's engine ${pin.engine} download doesn't match the bundle's checksum`);
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(`${binary}.part.${process.pid}`, bytes, { mode: 0o755 });
    renameSync(`${binary}.part.${process.pid}`, binary);
  }
  // Written after the binary, so the launcher sees a stamp no older than what it vouches for.
  writeFileSync(`${binary}.verified`, `${expected} ${bytes.length}\n`);
}

const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** Fixed names beside the copy, so a later run finds what an interrupted one left. */
const aside = (to: string) => ({ stage: join(dirname(to), '.impeccable.factory-stage'), old: join(dirname(to), '.impeccable.factory-old') });

/** Swaps in a fresh copy of `from` at `to`, putting the old copy back if the swap fails, then checks the result matches. */
function place(from: string, to: string, want: Tree) {
  const { stage, old } = aside(to);
  mkdirSync(dirname(to), { recursive: true });
  rmSync(stage, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  try {
    cpSync(from, stage, { recursive: true, verbatimSymlinks: true });
    const had = exists(to);
    if (had) renameSync(to, old);
    try { renameSync(stage, to); } catch (error) {
      if (had) renameSync(old, to);
      throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
    // Without a copy in place, the old one stays aside for the next run to put back.
    if (exists(to)) rmSync(old, { recursive: true, force: true });
  }
  if (!isDeepStrictEqual(tree(to), want)) throw new Error(`the copy at ${to} doesn't match the bundle after installing`);
}

export async function impeccable(deps: ImpeccableDeps, apps: string[], { check = false } = {}): Promise<Result[]> {
  if (!apps.length) return [];
  const pin = deps.pin ?? PIN;
  const work = mkdtempSync(join(tmpdir(), 'impeccable-'));
  const recordsPath = join(deps.stateDir, 'impeccable.json');
  let records: Records;
  try {
    try {
      records = existsSync(recordsPath) ? JSON.parse(readFileSync(recordsPath, 'utf8')) : { copies: {} };
      if (typeof records?.copies !== 'object' || records.copies === null) throw new Error(`Factory's record of its copies at ${recordsPath} is unreadable`);
      execFileSync('unzip', ['-q', await bundle(deps, pin), ...apps.map((app) => `${APPS[app]!.from}/*`), '-d', work], { stdio: 'ignore' });
      for (const app of apps) {
        const from = join(work, APPS[app]!.from);
        if (version(from) !== pin.skill) throw new Error(`Impeccable's bundle holds skill ${version(from) ?? 'with no version'} for ${app}, not ${pin.skill}`);
        const bundled = readText(join(from, 'scripts/VERSION')).trim();
        if (bundled !== pin.engine) throw new Error(`Impeccable's bundle pairs skill ${pin.skill} with engine ${bundled || 'none'}, not ${pin.engine}`);
      }
      if (!check) await engine(deps, pin, join(work, APPS[apps[0]!]!.from, 'scripts/engine-checksums.txt'));
    } catch (error) {
      return apps.map((app) => ({ ok: false, line: `impeccable (${app}): failed. ${(error as Error).message}. Nothing was changed.` }));
    }

    const results: Result[] = [];
    for (const app of apps) {
      const from = join(work, APPS[app]!.from);
      const to = join(deps.home, APPS[app]!.to);
      const shown = `~/${APPS[app]!.to}`;
      const pair = `skill ${pin.skill} with engine ${pin.engine}`;
      const line = (text: string) => `impeccable (${app}): ${text}`;
      const save = (want: Tree) => {
        records.copies[to] = { skill: pin.skill, engine: pin.engine, files: want };
        mkdirSync(deps.stateDir, { recursive: true });
        writeFileSync(recordsPath, `${JSON.stringify(records, null, 2)}\n`);
      };
      try {
        // An interrupted swap left the old copy aside: put it back before judging it.
        if (!check && !exists(to) && exists(aside(to).old)) renameSync(aside(to).old, to);
        const want = tree(from)!;
        const have = tree(to);
        const record = records.copies[to];
        if (!exists(to)) {
          if (check) { results.push({ ok: true, line: line(`install. ${shown} has no Impeccable; Factory would install ${pair}.`) }); continue; }
          place(from, to, want);
          save(want);
          results.push({ ok: true, line: line(`installed ${pair} at ${shown}.`) });
        } else if (record && isDeepStrictEqual(have, record.files)) {
          if (isDeepStrictEqual(have, want)) { results.push({ ok: true, line: line(`current. ${pair} at ${shown}.`) }); continue; }
          if (check) { results.push({ ok: true, line: line(`update. Factory would update ${shown} from skill ${record.skill} to ${pair}.`) }); continue; }
          place(from, to, want);
          save(want);
          results.push({ ok: true, line: line(`updated ${shown} from skill ${record.skill} to ${pair}.`) });
        } else if (isDeepStrictEqual(have, want)) {
          if (check) { results.push({ ok: true, line: line(`adopt. ${shown} already matches Factory's pinned ${pair}, but Factory didn't install it.`) }); continue; }
          if (await deps.adopt(app, shown)) {
            save(want);
            results.push({ ok: true, line: line(`adopted ${shown}; Factory will keep it on its pinned version from now on.`) });
          } else {
            results.push({ ok: true, line: line(`left ${shown} as is, unmanaged. Rerun ${deps.rerun} and accept to let Factory manage it.`) });
          }
        } else {
          const why = record ? `changed since Factory installed skill ${record.skill}`
            : have ? `holds Impeccable ${version(to) ?? 'of an unknown version'} that Factory didn't install`
              : `isn't a folder Factory installed`;
          results.push({
            ok: false,
            line: line(`conflict. ${shown} ${why}, so Factory left it untouched. To hand it to Factory, move it aside with mv ${shown} ~/impeccable-${app}-backup, then rerun ${deps.rerun}.`),
          });
        }
      } catch (error) {
        results.push({ ok: false, line: line(`failed. ${(error as Error).message}.`) });
      }
    }
    return results;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** This machine's real paths and network, for the command line and Mac setup. */
export function local(rerun: string, adopt: ImpeccableDeps['adopt']): ImpeccableDeps {
  const state = process.env.XDG_STATE_HOME;
  return {
    home: homedir(),
    stateDir: join(state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'), 'factory'),
    engineHome: process.env.IMPECCABLE_HOME || join(homedir(), '.impeccable'),
    platform: process.platform,
    arch: process.arch,
    rerun,
    async download(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${response.status} from ${url}`);
      return Buffer.from(await response.arrayBuffer());
    },
    adopt,
  };
}

if (process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const apps = args.filter((arg) => !arg.startsWith('--'));
  const unknown = apps.filter((app) => !APPS[app]);
  if (!apps.length || unknown.length) {
    console.error(`Usage: node impeccable.ts <${Object.keys(APPS).join('|')}>... [--check] [--adopt]`);
    process.exit(2);
  }
  const results = await impeccable(local('do-repo-setup', async () => args.includes('--adopt')), apps, { check: args.includes('--check') });
  for (const result of results) console.log(result.line);
  process.exitCode = results.every((result) => result.ok) ? 0 : 1;
}
