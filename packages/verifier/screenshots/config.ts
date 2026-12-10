// Reads and validates a project's .factory/screenshots.ts config.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VIEWPORTS, type Context, type Shot, type Size } from './capture.ts';

export const CONFIG_PATH = '.factory/screenshots.ts';
export const DEFAULT_CROP_PADDING = 16;
export const DEFAULT_START_TIMEOUT = 60_000;

export type StartConfig = {
  command: string;
  url: string;
  timeout: number;
  env?: Record<string, string>;
};

export type ScreenshotConfig = {
  baseURL: string;
  seed: string;
  start: StartConfig;
  signIn(context: Context, person: string): Promise<void> | void;
  articles: string;
  imageRoot: string;
  defaultPerson?: string;
  viewports: Record<Shot['viewport'], Size>;
  cropPadding: number;
};

export type RawScreenshotConfig = {
  baseURL: string;
  seed: string;
  start: { command: string; url: string; timeout?: number; env?: Record<string, string> };
  signIn(context: Context, person: string): Promise<void> | void;
  articles: string;
  imageRoot: string;
  defaultPerson?: string;
  viewports?: Partial<Record<Shot['viewport'], Size>>;
  cropPadding?: number;
};

const TOP_KEYS = new Set(['baseURL', 'seed', 'start', 'signIn', 'articles', 'imageRoot', 'defaultPerson', 'viewports', 'cropPadding']);
const START_KEYS = new Set(['command', 'url', 'timeout', 'env']);
const VIEWPORT_KEYS = new Set(['desktop', 'mobile']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

function isHttpUrl(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function fail(key: string, why: string): never {
  throw new Error(`${CONFIG_PATH}: ${key} ${why}`);
}

function checkUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, prefix = '') {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(prefix ? `${prefix}.${key}` : key, 'is not a known config key');
  }
}

function parseStart(raw: unknown): StartConfig {
  if (!isObject(raw)) fail('start', 'must be an object with command and url');
  checkUnknownKeys(raw, START_KEYS, 'start');
  if (!isNonEmptyString(raw.command)) fail('start.command', 'must be a non-empty string');
  if (!isHttpUrl(raw.url)) fail('start.url', 'must be an http(s) URL');
  let timeout = DEFAULT_START_TIMEOUT;
  if (raw.timeout !== undefined) {
    if (typeof raw.timeout !== 'number' || !Number.isFinite(raw.timeout) || raw.timeout <= 0) {
      fail('start.timeout', 'must be a positive number of milliseconds');
    }
    timeout = raw.timeout;
  }
  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!isObject(raw.env)) fail('start.env', 'must be an object of string values');
    env = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (typeof v !== 'string') fail(`start.env.${k}`, 'must be a string');
      env[k] = v;
    }
  }
  return { command: raw.command, url: raw.url, timeout, ...(env !== undefined ? { env } : {}) };
}

function parseSize(key: string, raw: unknown): Size {
  if (!isObject(raw)) fail(key, 'must be an object with width and height');
  for (const k of Object.keys(raw)) {
    if (k !== 'width' && k !== 'height') fail(`${key}.${k}`, 'is not a known viewport key');
  }
  const { width, height } = raw;
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) fail(`${key}.width`, 'must be a positive number');
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) fail(`${key}.height`, 'must be a positive number');
  return { width, height };
}

function parseViewports(raw: unknown): Record<Shot['viewport'], Size> {
  if (raw === undefined) return { desktop: { ...VIEWPORTS.desktop }, mobile: { ...VIEWPORTS.mobile } };
  if (!isObject(raw)) fail('viewports', 'must be an object with desktop and/or mobile sizes');
  checkUnknownKeys(raw, VIEWPORT_KEYS, 'viewports');
  return {
    desktop: raw.desktop === undefined ? { ...VIEWPORTS.desktop } : parseSize('viewports.desktop', raw.desktop),
    mobile: raw.mobile === undefined ? { ...VIEWPORTS.mobile } : parseSize('viewports.mobile', raw.mobile),
  };
}

/** Validates a screenshot config object and fills built-in defaults. Throws naming any missing, wrong or unknown key. */
export function parseConfig(raw: unknown): ScreenshotConfig {
  if (!isObject(raw)) throw new Error(`${CONFIG_PATH}: default export must be an object`);
  checkUnknownKeys(raw, TOP_KEYS);
  if (!isHttpUrl(raw.baseURL)) fail('baseURL', 'must be an http(s) URL');
  if (!isNonEmptyString(raw.seed)) fail('seed', 'must be a non-empty string');
  const start = parseStart(raw.start);
  if (typeof raw.signIn !== 'function') fail('signIn', 'must be a function');
  if (!isNonEmptyString(raw.articles)) fail('articles', 'must be a non-empty folder path');
  if (!isNonEmptyString(raw.imageRoot)) fail('imageRoot', 'must be a non-empty folder path');
  if (raw.defaultPerson !== undefined && !isNonEmptyString(raw.defaultPerson)) {
    fail('defaultPerson', 'must be a non-empty string');
  }
  const viewports = parseViewports(raw.viewports);
  let cropPadding = DEFAULT_CROP_PADDING;
  if (raw.cropPadding !== undefined) {
    if (typeof raw.cropPadding !== 'number' || !Number.isFinite(raw.cropPadding) || raw.cropPadding < 0) {
      fail('cropPadding', 'must be a non-negative number');
    }
    cropPadding = raw.cropPadding;
  }
  return {
    baseURL: raw.baseURL,
    seed: raw.seed,
    start,
    signIn: raw.signIn as ScreenshotConfig['signIn'],
    articles: raw.articles,
    imageRoot: raw.imageRoot,
    ...(raw.defaultPerson !== undefined ? { defaultPerson: raw.defaultPerson } : {}),
    viewports,
    cropPadding,
  };
}

/** Loads and validates `<root>/.factory/screenshots.ts`. */
export async function loadConfig(root: string): Promise<ScreenshotConfig> {
  const file = join(root, CONFIG_PATH);
  if (!existsSync(file)) throw new Error(`${CONFIG_PATH}: file not found in ${root}`);
  const mod = await import(pathToFileURL(file).href);
  if (!('default' in mod) || mod.default === undefined) {
    throw new Error(`${CONFIG_PATH}: must have a default export`);
  }
  return parseConfig(mod.default);
}
