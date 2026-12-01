import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isFresh, readCache, writeCache, type CacheEntry } from '../cache.js';
import { TIMED_OUT } from '../exec.js';
import type { AutostartEntry, Context, Trigger } from '../types.js';

export interface BtmItem {
  uid: number;
  type: string;
  disposition: string[];
  embedded: boolean;
  name?: string;
  identifier?: string;
  url?: string;
  executablePath?: string;
  parent?: string;
}

export interface BtmEntries {
  entries: AutostartEntry[];
  /** Absolute plist paths of legacy agents and daemons that the user switched off in System Settings. */
  legacyDisabled: Set<string>;
}

export interface BtmResult extends BtmEntries {
  /** Problems that did not stop the scan, e.g. a cache file that could not be saved. */
  warnings: string[];
}

export interface ReadBtmOptions {
  /** Skip the cached output, run `sfltool dumpbtm` and cache the fresh result. */
  noCache?: boolean;
  /** Never run `sfltool`: use the cache even when it expired, or return no entries with a warning. */
  cacheOnly?: boolean;
  /** How long `sfltool dumpbtm` may run; `SFLTOOL_TIMEOUT_MS` by default. */
  timeoutMs?: number;
}

const COMMAND = 'sfltool dumpbtm';
/** `sfltool dumpbtm` can wait this long for the user to answer the administrator password dialog. */
export const SFLTOOL_TIMEOUT_MS = 5 * 60_000;
/** Without a terminal nobody is expected to answer the dialog, so the wait is short. */
export const SFLTOOL_NO_TTY_TIMEOUT_MS = 10_000;
const MS_PER_SECOND = 1000;
const NO_ENTRIES: BtmEntries = { entries: [], legacyDisabled: new Set() };
const NO_CACHE_WARNING =
  '[btm] skipped: no cached sfltool dumpbtm output, and sfltool runs only in a terminal because it can ask for an administrator password; the "disabled" state of launchd jobs is unknown. Run macos-autostart once in a terminal (or with --btm) to cache it';
const CACHE_FILE = 'sfltool-dumpbtm.json';

interface Draft {
  uid: number;
  fields: Map<string, string>;
  embedded: boolean;
}

const RECORDS = /Records for UID (-?\d+)/;
const ITEM_START = /^\s*#\d+:\s*$/;
const EMBEDDED = /^\s+Embedded Item Identifiers:\s*$/;
const FIELD = /^\s+([A-Za-z][A-Za-z ]*?):\s(.*)$/;
/** Items registered through SMAppService: login items, agents and daemons inside an app bundle. */
const APP_SERVICE_TYPES = new Set(['login item', 'agent', 'daemon']);
const LEGACY_TYPES = new Set(['legacy agent', 'legacy daemon']);
const SHARED_UIDS = [0, -2];

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' || trimmed === '(null)'
    ? undefined
    : trimmed;
}

function parseDisposition(value: string): string[] {
  const [, inside = ''] = /\[(.*)\]/.exec(value) ?? [];
  return inside
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function toItem(draft: Draft): BtmItem {
  const get = (key: string): string | undefined => clean(draft.fields.get(key));
  return {
    uid: draft.uid,
    name: get('Name'),
    type: (get('Type') ?? '').replace(/\s*\(0x[0-9a-f]+\)$/i, ''),
    disposition: parseDisposition(get('Disposition') ?? ''),
    identifier: get('Identifier'),
    url: get('URL'),
    executablePath: get('Executable Path'),
    parent: get('Parent Identifier'),
    embedded: draft.embedded,
  };
}

/** Applies one output line to the drafts and returns the (possibly updated) UID. */
function applyLine(drafts: Draft[], line: string, uid: number): number {
  const records = RECORDS.exec(line);
  const field = FIELD.exec(line);
  const current = drafts.at(-1);
  if (records) {
    return Number(records[1]);
  }
  if (ITEM_START.test(line)) {
    drafts.push({ uid, fields: new Map(), embedded: false });
  } else if (current && EMBEDDED.test(line)) {
    current.embedded = true;
  } else if (current && field?.[1]) {
    current.fields.set(field[1].trim(), field[2] ?? '');
  }
  return uid;
}

/** Parses the undocumented output of `sfltool dumpbtm` (macOS 13+). */
export function parseBtm(output: string): BtmItem[] {
  const drafts: Draft[] = [];
  let uid = Number.NaN;
  for (const line of output.split('\n')) {
    uid = applyLine(drafts, line, uid);
  }
  return drafts.map(toItem);
}

function isDisabled(item: BtmItem): boolean {
  return (
    item.disposition.includes('disabled') ||
    item.disposition.includes('disallowed')
  );
}

/** A classic "Open at Login" app: enabled and not just a group of embedded items. */
function isLoginApp(item: BtmItem): boolean {
  return (
    item.type === 'app' &&
    !item.embedded &&
    item.disposition.includes('enabled')
  );
}

/** Third-party items can carry malformed URLs (`100%.app`, `file://host/x`): undefined instead of a throw. */
function tryFileUrlToPath(url: string): string | undefined {
  try {
    return fileURLToPath(url).replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function tryDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

function appPaths(items: BtmItem[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const item of items) {
    const path =
      item.type === 'app' && item.url?.startsWith('file://')
        ? tryFileUrlToPath(item.url)
        : undefined;
    if (item.identifier && path !== undefined) {
      paths.set(item.identifier, path);
    }
  }
  return paths;
}

function resolvePath(
  value: string | undefined,
  base: string | undefined,
): string | undefined {
  if (value === undefined || value.startsWith('/')) {
    return value;
  }
  if (value.startsWith('file://')) {
    return tryFileUrlToPath(value) ?? value;
  }
  const relative = tryDecode(value) ?? value;
  return base === undefined ? relative : join(base, relative);
}

function triggerOf(item: BtmItem): Trigger {
  return item.type === 'daemon'
    ? { kind: 'load', detail: 'at boot' }
    : { kind: 'load' };
}

function toEntry(item: BtmItem, apps: Map<string, string>): AutostartEntry {
  const base = item.parent === undefined ? undefined : apps.get(item.parent);
  const file = resolvePath(item.url, base);
  return {
    source: 'btm',
    label: item.identifier?.replace(/^\d+\./, '') ?? item.name ?? 'unknown',
    program: resolvePath(item.executablePath, base) ?? file,
    file,
    triggers: [triggerOf(item)],
    state: isDisabled(item) ? { disabled: true } : {},
  };
}

function legacyDisabledPaths(items: BtmItem[]): Set<string> {
  const paths = new Set<string>();
  for (const item of items) {
    if (
      LEGACY_TYPES.has(item.type) &&
      isDisabled(item) &&
      item.url?.startsWith('file://')
    ) {
      paths.add(tryFileUrlToPath(item.url) ?? item.url);
    }
  }
  return paths;
}

export function btmEntries(items: BtmItem[], uid: number): BtmEntries {
  const relevant = items.filter(
    (item) => item.uid === uid || SHARED_UIDS.includes(item.uid),
  );
  const apps = appPaths(relevant);
  return {
    entries: relevant
      .filter((item) => APP_SERVICE_TYPES.has(item.type) || isLoginApp(item))
      .map((item) => toEntry(item, apps)),
    legacyDisabled: legacyDisabledPaths(relevant),
  };
}

class SfltoolTimeout extends Error {}

/** Runs `sfltool dumpbtm` and returns its output, or throws when it failed or printed something unknown. */
async function dumpBtm(ctx: Context, timeoutMs: number): Promise<string> {
  const result = await ctx.exec('sfltool', ['dumpbtm'], { timeoutMs });
  if (result.code === TIMED_OUT) {
    throw new SfltoolTimeout(
      `[btm] ${COMMAND} gave no answer within ${timeoutMs / MS_PER_SECOND} s, it may be waiting for an administrator password; run macos-autostart in a terminal to answer it, or pass --no-btm to skip it`,
    );
  }
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() || `sfltool exited with ${result.code}`,
    );
  }
  if (RECORDS.test(result.stdout)) {
    return result.stdout;
  }
  throw new Error(`unrecognized output of ${COMMAND}`);
}

async function cachedEntry(ctx: Context): Promise<CacheEntry | undefined> {
  const entry = await readCache(ctx, CACHE_FILE);
  return entry && RECORDS.test(entry.stdout) ? entry : undefined;
}

async function cachedDump(ctx: Context): Promise<string | undefined> {
  const entry = await cachedEntry(ctx);
  return entry && isFresh(ctx, entry) ? entry.stdout : undefined;
}

/** `YYYY-MM-DD HH:mm UTC` */
function formatTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Reads BTM from the cache only, never from `sfltool`. */
async function readCachedBtm(ctx: Context): Promise<BtmResult> {
  const entry = await cachedEntry(ctx);
  if (entry === undefined) {
    return { ...NO_ENTRIES, warnings: [NO_CACHE_WARNING] };
  }
  const stale = `[btm] using ${COMMAND} output cached on ${formatTime(entry.savedAt)}, older than ${ctx.cacheTtlHours} h; run macos-autostart in a terminal to refresh it`;
  const warnings = isFresh(ctx, entry) ? [] : [stale];
  return { ...btmEntries(parseBtm(entry.stdout), ctx.uid), warnings };
}

/**
 * Reads Background Task Management. `sfltool dumpbtm` can ask for an administrator
 * password on every call, so its successful output is cached for `Context.cacheTtlHours`.
 * A timeout is not an error: it comes back as a warning that explains the dialog.
 */
export async function readBtm(
  ctx: Context,
  options: ReadBtmOptions = {},
): Promise<BtmResult> {
  if (options.cacheOnly) {
    return readCachedBtm(ctx);
  }
  const cached = options.noCache ? undefined : await cachedDump(ctx);
  if (cached !== undefined) {
    return { ...btmEntries(parseBtm(cached), ctx.uid), warnings: [] };
  }
  let stdout: string;
  try {
    stdout = await dumpBtm(ctx, options.timeoutMs ?? SFLTOOL_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof SfltoolTimeout) {
      return { ...NO_ENTRIES, warnings: [error.message] };
    }
    throw error;
  }
  const warnings = await writeCache(ctx, CACHE_FILE, {
    command: COMMAND,
    savedAt: ctx.now(),
    stdout,
  });
  return { ...btmEntries(parseBtm(stdout), ctx.uid), warnings };
}
