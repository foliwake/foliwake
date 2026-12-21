// The collections of `foliwake dev` on a site with the setting `collections` (collections/dev-inputs.ts): the
// code pictures are served at their release path, as `page check` shows them, and with watching an edit of a model,
// a collection, a code picture or a table re-checks the pages. The content watcher sees pages only, and a table may
// sit outside the code root, so these files are polled: their size and time, at the rescan interval.
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, realpath, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { CODE_ASSET_TYPES, codeFileHeaders } from '@foliwake/release-formats/code-files';

import type { DevCollections } from '../collections/dev-inputs.js';
import { isCodePicture } from '../collections/site-code.js';
import { BASE_HEADERS, NotFound } from './local-code.js';

/** Whether a request names a code picture of the collections; never without the setting. */
export function isPictureRequest(collections: DevCollections | null, segments: readonly string[]): boolean {
  return collections !== null && segments[0] === 'collections' && isCodePicture(segments.join('/'));
}

/**
 * The file a picture request names: every step from the code root a real folder, the last a regular file. A link
 * anywhere on the way, `collections/` itself included, is refused: a picture name must not reach another file.
 */
async function pictureFile(codeRoot: string, segments: readonly string[]): Promise<string> {
  let current = codeRoot;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    const isLast = index === segments.length - 1;
    if (info === null || info.isSymbolicLink()) throw new NotFound();
    if (isLast ? !info.isFile() : !info.isDirectory()) throw new NotFound();
  }
  return current;
}

/**
 * The size of the opened picture, once the descriptor is shown to be the file the path names inside the real
 * `collections/` folder: a regular file, reached through no link even if a folder on the way changed since the walk.
 * The bytes are then read from the descriptor only.
 */
async function openedPicture(handle: FileHandle, codeRoot: string, file: string): Promise<number> {
  const opened = await handle.stat();
  if (!opened.isFile()) throw new NotFound();
  const paths = [codeRoot, path.join(codeRoot, 'collections'), file];
  const [realCode, realRoot, real] = await Promise.all(paths.map((named) => realpath(named))).catch(() => {
    throw new NotFound();
  });
  const root = path.join(realCode!, 'collections');
  if (realRoot !== root || !real.startsWith(root + path.sep)) throw new NotFound();
  const named = await stat(real).catch(() => null);
  if (named === null || named.dev !== opened.dev || named.ino !== opened.ino) throw new NotFound();
  return opened.size;
}

/** Answers a code picture (isPictureRequest) with the headers of code files; its extension in any case. */
export async function serveCollectionPicture(
  res: ServerResponse,
  codeRoot: string,
  segments: readonly string[],
  method: string | undefined,
): Promise<void> {
  const file = await pictureFile(codeRoot, segments);
  const extension = path.extname(file).toLowerCase();
  const contentType = CODE_ASSET_TYPES[extension];
  if (contentType === undefined) throw new NotFound();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
    throw new NotFound(); // replaced by a link, or gone, since it was looked at
  });
  try {
    const size = await openedPicture(handle, codeRoot, file);
    res.writeHead(200, {
      ...BASE_HEADERS,
      ...codeFileHeaders(extension),
      'Content-Type': contentType,
      'Content-Length': size,
    });
    if (method === 'HEAD') return void res.end();
    res.end(await handle.readFile());
  } finally {
    await handle.close();
  }
}

type Observed = Map<string, string>;

async function observe(collections: DevCollections): Promise<Observed> {
  const observed: Observed = new Map();
  for (const file of await collections.files()) {
    const info = await stat(file).catch(() => null);
    if (info?.isFile()) observed.set(file, `${info.size}:${info.mtimeMs}`);
  }
  return observed;
}

function changes(before: Observed, now: Observed): string[] {
  const names = new Set([...before.keys(), ...now.keys()]);
  return [...names].filter((file) => before.get(file) !== now.get(file)).sort();
}

/** A changed file as the reload event names it: relative to the code root, else its name only (no local path). */
function shownFile(codeRoot: string, file: string): string {
  const relative = path.relative(codeRoot, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return path.basename(file);
  return relative.split(path.sep).join('/');
}

/** Polling interval without one given: the content rescan of `dev --watch`. */
const DEFAULT_INTERVAL_MS = 1000;
/** The shortest interval polled: a smaller one is raised to it, so a poll never runs back to back. */
export const MIN_INTERVAL_MS = 100;

export interface CollectionWatch {
  codeRoot: string;
  /** As the content watcher's `rescanIntervalMs`: 0 turns polling off; at least MIN_INTERVAL_MS otherwise. */
  intervalMs?: number | undefined;
  onChange: (files: string[]) => void;
  onError: (error: unknown) => void;
}

/** The interval polled, or null when polling is off; refuses what the content watcher refuses. */
function intervalOf(intervalMs: number | undefined): number | null {
  const value = intervalMs ?? DEFAULT_INTERVAL_MS;
  if (!Number.isFinite(value) || value < 0)
    throw new TypeError('watchCollections: `intervalMs` must be a non-negative number');
  return value === 0 ? null : Math.max(value, MIN_INTERVAL_MS);
}

/** Starts polling the collection files; the files present now are the baseline. Resolves with the stop. */
export async function watchCollections(collections: DevCollections, watch: CollectionWatch): Promise<() => void> {
  const interval = intervalOf(watch.intervalMs);
  if (interval === null) return () => {};
  let known = await observe(collections);
  let stopped = false;
  let running = false;
  const tick = async (): Promise<void> => {
    const now = await observe(collections);
    const changed = changes(known, now);
    known = now;
    if (changed.length > 0 && !stopped) watch.onChange(changed.map((file) => shownFile(watch.codeRoot, file)));
  };
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    tick()
      .catch(watch.onError)
      .finally(() => (running = false));
  }, interval);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
