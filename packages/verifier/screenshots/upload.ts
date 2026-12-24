#!/usr/bin/env node
// Uploads PR evidence screenshots to a public R2 bucket with the machine's Wrangler sign-in, then prints the dated
// Evidence comment Markdown. The bucket and its public URL come from FACTORY_EVIDENCE_BUCKET and FACTORY_EVIDENCE_URL.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, globSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { isMain } from './run.ts';

export type Exec = (cmd: string, args: string[], cwd?: string) => { status: number | null; stdout: string; stderr: string };

const USAGE = 'usage: upload.ts --issue <ID> --pr <number> [--page <path>] [--as <person>] <file.png> [[--page ...] [--as ...] <file.png>]...';

const realExec: Exec = (cmd, args, cwd) => {
  // Wrangler's and npx's launchers run the first `node` on PATH, so put the Node running this script there.
  const PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd, env: { ...process.env, PATH } });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? r.error?.message ?? '' };
};

type File = { path: string; name: string; page?: string; as?: string };

function parseArgs(args: string[]): { issue: string; pr: string; files: File[] } {
  let issue = '';
  let pr = '';
  let next: { page?: string; as?: string } = {};
  const files: File[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      // --page and --as label only the file that follows them.
      files.push({ path: arg, name: basename(arg), ...next });
      next = {};
      continue;
    }
    const value = args[++i];
    if (value === undefined) throw new Error(`${arg} needs a value\n${USAGE}`);
    if (arg === '--issue') issue = value;
    else if (arg === '--pr') pr = value;
    else if (arg === '--page') next.page = value;
    else if (arg === '--as') next.as = value;
    else throw new Error(`unknown flag ${arg}\n${USAGE}`);
  }
  if (!/^[A-Za-z]+-\d+$/.test(issue)) throw new Error(`--issue needs an issue id like ABC-123\n${USAGE}`);
  if (!/^[1-9]\d*$/.test(pr)) throw new Error(`--pr needs a PR number\n${USAGE}`);
  if (files.length === 0) throw new Error(USAGE);
  const seen = new Set<string>();
  for (const file of files) {
    if (!file.name.endsWith('.png')) throw new Error(`${file.path}: not a .png file`);
    if (!existsSync(file.path)) throw new Error(`${file.path}: file not found`);
    if (seen.has(file.name)) throw new Error(`two files named ${file.name}; each upload needs its own name`);
    seen.add(file.name);
  }
  return { issue, pr, files };
}

function git(exec: Exec, ...args: string[]): string {
  const r = exec('git', args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The installed Wrangler: the repo root's, then a workspace package's (such as apps/web), then PATH's. */
function findWrangler(root: string, path = ''): string | undefined {
  const bin = 'node_modules/.bin/wrangler';
  // ponytail: looks two folders deep, not at workspace manifests; read those if a repo nests packages deeper.
  const packages = globSync([`*/${bin}`, `*/*/${bin}`], { cwd: root, exclude: ['node_modules'] }).sort();
  return [
    ...[bin, ...packages].map((file) => join(root, file)),
    ...path.split(delimiter).filter(Boolean).map((dir) => join(dir, 'wrangler')),
  ].find(isExecutable);
}

/** Uploads every file and returns the Evidence comment Markdown. Throws, having printed nothing, on any refusal or failure. */
export function upload(args: string[], deps: { env?: NodeJS.ProcessEnv; exec?: Exec; today?: string } = {}): string {
  const env = deps.env ?? process.env;
  const exec = deps.exec ?? realExec;
  const bucket = env.FACTORY_EVIDENCE_BUCKET;
  const base = env.FACTORY_EVIDENCE_URL;
  if (!bucket) throw new Error('Screenshots are off: FACTORY_EVIDENCE_BUCKET is not set.');
  if (!base) throw new Error('Screenshots are off: FACTORY_EVIDENCE_URL is not set.');
  const { issue, pr, files } = parseArgs(args);

  const origin = git(exec, 'remote', 'get-url', 'origin');
  const repo = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(origin)?.[1];
  if (!repo) throw new Error(`can't read owner/name from origin ${origin}`);
  const sha = git(exec, 'rev-parse', 'HEAD');
  // The path names a commit, so the tree must be that commit. Gitignored files don't count.
  if (git(exec, 'status', '--porcelain')) {
    throw new Error('The tree has uncommitted changes; commit them first, since the upload path names the commit.');
  }

  const wrangler = findWrangler(git(exec, 'rev-parse', '--show-toplevel'), env.PATH);
  // npx runs outside the repo: inside it, npm enforces the repo's pinned Node and can pick a package it can't launch.
  // Home, not the temp folder: npx runs any node_modules/.bin/wrangler above it, and anyone can write to a shared /tmp.
  const [cmd, cmdArgs, cwd] = wrangler ? [wrangler, [], undefined] : ['npx', ['--yes', 'wrangler'], homedir()];

  const prefix = `${repo}/${issue}/pr-${pr}/${sha}`;
  const lines = [`${deps.today ?? new Date().toLocaleDateString('en-CA')} — Evidence: screenshots at ${sha.slice(0, 7)}`, ''];
  for (const file of files) {
    const key = `${prefix}/${file.name}`;
    const r = exec(cmd, [...cmdArgs, 'r2', 'object', 'put', `${bucket}/${key}`, '--file', resolve(file.path), '--content-type', 'image/png', '--remote'], cwd);
    if (r.status !== 0) throw new Error(`${file.path}: upload failed (wrangler exit ${r.status}):\n${(r.stderr || r.stdout).trim()}`);
    const where = [file.page && `\`${file.page}\``, file.as && `as ${file.as}`].filter(Boolean).join(' ');
    lines.push(where ? `**${file.name}** · ${where}` : `**${file.name}**`);
    lines.push(`![${file.name}](${base.replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')})`, '');
  }
  return lines.join('\n');
}

if (isMain(import.meta.filename)) {
  try {
    process.stdout.write(upload(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
