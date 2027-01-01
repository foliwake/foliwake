// What the release view tells of live beside its list: whether it has any page of its own, which page is the last one,
// and whether the last publication can be undone on Pages. A site has a live version from the day it is made, but that
// one is empty: it is not called live, and Undo never goes back to one.
//
// Told from the list that the view has read, up to the first page that answers the question. The version before is
// read only when every page of live came with the last publication.
import { type SiteChrome, isFragmentPage } from '@foliwake/release-formats/site-chrome';
import {
  type ContentReleaseId,
  type SiteReleaseId,
  type SiteReleaseRecord,
  createRawReader,
} from '@foliwake/versioned-repository/foliwake-records';

import { requireChrome } from '../operations/shell-chrome.js';
import type { ContentReleaseRecord } from '../publish/records.js';
import { KeptValues } from '../shared/kept-values.js';
import type { Site } from '../sites/config.js';
import type { Store } from '../store/types.js';
import type { Channel } from './release.js';
import { type Entries, byPath } from './release-chrome.js';

type Readable = Pick<Store, 'get'>;
type Live = Pick<Channel, 'code' | 'entries' | 'record'>;

/** The first addresses that are neither header nor footer, at most `limit`. Without chrome no list is walked. */
function ownPaths(chrome: SiteChrome | null, paths: Iterable<string>, entriesOf: () => Entries, limit: number) {
  const found: string[] = [];
  for (const path of paths) {
    if (chrome !== null && isFragmentPage(chrome, entriesOf(), path)) continue;
    found.push(path);
    if (found.length === limit) break;
  }
  return found;
}

function* pathsOf({ entries }: Live): Iterable<string> {
  for (const { path } of entries.values()) yield path;
}

/** `lastPage`: the address of the page without which no page is live. */
function pagesOf(chrome: SiteChrome | null, live: Live) {
  const [own, another] = ownPaths(chrome, pathsOf(live), () => byPath(live.entries), 2);
  if (own === undefined) return { isEmpty: true, lastPage: null };
  if (another !== undefined) return { isEmpty: false, lastPage: null };
  const { [own]: _taken, ...rest } = byPath(live.entries);
  // A header that only this page names is an ordinary page without it.
  const isLast = ownPaths(chrome, Object.keys(rest), () => rest, 1).length === 0;
  return { isEmpty: false, lastPage: isLast ? own : null };
}

/** A release never changes, so the answer is kept. */
const withPages = new KeptValues<boolean>();

async function hasPages(store: Readable, { content_release: id }: SiteReleaseRecord, chrome: SiteChrome | null) {
  const content = await createRawReader(store).readContentReleaseRecord('live', id as ContentReleaseId);
  if (content.status !== 'ok') throw new Error(`content release ${id} is unreadable`);
  const entries = (content.value as ContentReleaseRecord).entries as Entries;
  return ownPaths(chrome, Object.keys(entries), () => entries, 1).length > 0;
}

/** A publication of pages made live, without other redirects, over a version that has pages. */
async function isUndoable(target: string | null, store: Readable, live: Live, chrome: SiteChrome | null) {
  const { parent, operation, redirects } = live.record as SiteReleaseRecord;
  if (operation.kind !== 'content_publish' || parent === null) return false;
  const before = await createRawReader(store).readSiteReleaseRecord('live', parent as SiteReleaseId);
  if (before.status !== 'ok') return false;
  const record = before.value as SiteReleaseRecord;
  if (record.redirects?.digest !== redirects?.digest) return false;
  const published = new Set(operation.pages);
  for (const [id, { path }] of live.entries) {
    if (published.has(id)) continue;
    if (ownPaths(chrome, [path], () => byPath(live.entries), 1).length > 0) return true;
  }
  return withPages.valueOf(`${target}\0${parent}`, () => hasPages(store, record, chrome));
}

/** `isEmpty` null: the code of live, which names the header and footer, cannot be read. Then nothing is claimed. */
export async function livePageFacts({ storageTarget }: Pick<Site, 'storageTarget'>, store: Readable, live: Live) {
  const chrome = live.code === null ? undefined : await requireChrome(store, live.code).catch(() => undefined);
  if (chrome === undefined) return { isEmpty: null, lastPage: null, undoable: false };
  const undoable = await isUndoable(storageTarget, store, live, chrome).catch(() => false);
  return { ...pagesOf(chrome, live), undoable };
}
