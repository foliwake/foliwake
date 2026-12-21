// The collections of `foliwake dev` on a site with the setting `collections` (collections/local-entities.ts): the
// code pictures are served at their release path, as `page check` shows them, and with watching an edit of a model,
// a collection, a code picture or a working folder's table re-checks the pages. The content watcher sees pages only,
// and a table may sit outside the code root, so these files are polled: their size and time, at the rescan interval.
import { stat } from 'node:fs/promises';
import path from 'node:path';

import type { DevCollections } from '../collections/local-entities.js';
import { isCodePicture } from '../collections/site-code.js';

/** Whether a request names a code picture of the collections; never without the setting. */
export function isPictureRequest(collections: DevCollections | null, segments: readonly string[]): boolean {
  return collections !== null && segments[0] === 'collections' && isCodePicture(segments.join('/'));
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

export interface CollectionWatch {
  codeRoot: string;
  intervalMs?: number | undefined;
  onChange: (files: string[]) => void;
  onError: (error: unknown) => void;
}

/** Starts polling the collection files; the files present now are the baseline. Resolves with the stop. */
export async function watchCollections(collections: DevCollections, watch: CollectionWatch): Promise<() => void> {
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
  }, watch.intervalMs ?? DEFAULT_INTERVAL_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
