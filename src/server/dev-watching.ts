// What `foliwake dev` watches besides the code: the pages of the content folder, the files of the collections and the
// drafts of pictures. Local files only. A change of any of them is told in one way, by the names of the files.
import path from 'node:path';

import { draftsFolderOf, observeDrafts } from '../catalog/index.js';
import { propertyOf } from '../publish/records.js';
import { watchCollections } from './dev-collections.js';
import type { StartDevServerOptions } from './dev-options.js';
import { watchPolled } from './polled-files.js';

export interface ContentWatching {
  /** Filled with what ends each watcher, as soon as it is there: a later one may fail to start. */
  stops: Array<() => Promise<void> | void>;
  rescanIntervalMs: number | undefined;
  /** The first scan of the pages is what later ones are compared with, and no change. */
  skipsFirstScan: boolean;
  /** Told the changed files, by their names below the code root. */
  changed: (files: string[]) => void;
  log: (text: string) => void;
}

type Watched = Pick<StartDevServerOptions, 'cwd' | 'contentRoot' | 'collections' | 'assetSource' | 'drafts'>;

/** A file named by a content-source event (cwd-relative); never an absolute path. */
const projectFile = (file: string): string =>
  path.isAbsolute(file) ? path.basename(file) : file.split(path.sep).join('/');

async function watchPages({ cwd, contentRoot }: Watched, watching: ContentWatching): Promise<void> {
  const { stops, rescanIntervalMs, skipsFirstScan, changed, log } = watching;
  const { createContentSource } = await import('../source/index.js');
  let isStarted = false;
  const source = createContentSource({
    cwd,
    contentRoot,
    ...(rescanIntervalMs === undefined ? {} : { rescanIntervalMs }),
    onChange: ({ events }) => {
      if (isStarted || !skipsFirstScan) changed(events.map(({ file }) => projectFile(file)));
    },
    onError: (error) => log(`file watching: ${propertyOf(error, 'message')}; periodic rescans continue`),
  });
  stops.push(() => source.stop());
  await source.start();
  isStarted = true;
}

/** Starts the watchers, one after another. */
export async function watchContent(watched: Watched, watching: ContentWatching): Promise<void> {
  const { cwd, collections, assetSource } = watched;
  const { stops, rescanIntervalMs: intervalMs, changed: onChange, log } = watching;
  await watchPages(watched, watching);
  const polled = (what: string) => ({
    intervalMs,
    onChange,
    onError: (error: unknown) => log(`${what} watching: ${propertyOf(error, 'message')}`),
  });
  if (collections) stops.push(await watchCollections(collections, { codeRoot: cwd, ...polled('collection') }));
  if (!assetSource) return;
  // Nothing else watches the drafts: they are polled also where the rescans of the pages are turned off (0).
  const drafts = watched.drafts ?? draftsFolderOf({ codeRoot: cwd });
  const polling = { ...polled('draft'), intervalMs: intervalMs || undefined };
  stops.push(await watchPolled({ observe: async () => observeDrafts(drafts).files, ...polling }));
}
