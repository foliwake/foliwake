// Two facts about live that the release view tells: how many pages of their own it has, and whether the last
// publication can be undone. A site has a live version from the day it is made, but that one is empty: every page
// address answers «not found». So a version without pages is not called live, and Undo never goes back to one.
import {
  type ContentReleaseId,
  type SiteReleaseId,
  createRawReader,
} from '@foliwake/versioned-repository/foliwake-records';

import { ordinaryPages } from '../operations/rollback-shared.js';
import { requireChrome } from '../operations/shell-chrome.js';
import type { ContentReleaseRecord, SiteReleaseRecord } from '../publish/records.js';
import { KeptValues } from '../shared/kept-values.js';
import type { Site } from '../sites/config.js';
import type { Store } from '../store/types.js';
import { isObject } from './config-file.js';

type Readable = Pick<Store, 'get'>;

/** A release never changes, so its count is kept. */
const counts = new KeptValues<number>();

async function countPages(store: Readable, release: string): Promise<number> {
  const reader = createRawReader(store);
  const site = await reader.readSiteReleaseRecord('live', release as SiteReleaseId);
  if (site.status !== 'ok') throw new Error(`site release ${release} is unreadable`);
  const { content_release: id, code_release: code } = site.value as SiteReleaseRecord;
  const content = await reader.readContentReleaseRecord('live', id as ContentReleaseId);
  if (content.status !== 'ok') throw new Error(`content release ${id} is unreadable`);
  const { entries } = content.value as ContentReleaseRecord;
  return ordinaryPages({ chrome: await requireChrome(store, code), entries });
}

/** The release before this one, when a publication of pages made it. */
export function publishedOver(record: unknown): string | null {
  if (!isObject(record) || !isObject(record.operation)) return null;
  const { parent, operation } = record;
  return operation.kind === 'content_publish' && typeof parent === 'string' ? parent : null;
}

/**
 * `ownPages`: without the header and footer that the code of live names; null: they cannot be counted, and then
 * nothing is said about it. `undoable`: a publication of pages made live, over a version that has pages.
 */
export async function livePageFacts(
  { storageTarget }: Pick<Site, 'storageTarget'>,
  store: Readable,
  { release, publishedOver: before }: { release: string; publishedOver: string | null },
) {
  const countOf = (id: string) =>
    counts.valueOf(`${storageTarget}\0${id}`, () => countPages(store, id)).catch((): null => null);
  const [ownPages, pagesBefore] = await Promise.all([countOf(release), before === null ? null : countOf(before)]);
  return { ownPages, undoable: pagesBefore !== null && pagesBefore > 0 };
}
