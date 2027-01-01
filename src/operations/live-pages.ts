// How many pages of their own a version of a site has: the one answer to «is anything live?» and «does this version
// have pages?». Counted with the header and footer that the version's own code names; those are no pages of their own.
// A version without any is empty: every address answers «not found».
//
// A release never changes, so an answer is kept. Null: a record cannot be read, and then nothing is known. That is
// never told as «no pages».
import {
  type ContentReleaseId,
  type SiteReleaseId,
  createRawReader,
} from '@foliwake/versioned-repository/foliwake-records';

import type { ContentReleaseRecord } from '../publish/records.js';
import { KeptValues } from '../shared/kept-values.js';
import type { Store } from '../store/types.js';
import { ordinaryPages } from './rollback-shared.js';
import { requireChrome } from './shell-chrome.js';

export interface LivePages {
  count: number;
  /** The ID of the only page of its own; null: none, or more than one. Without it the version is empty. */
  last: string | null;
}

type Readable = Pick<Store, 'get'>;

const kept = new KeptValues<LivePages>();

async function countedIn(store: Readable, release: string): Promise<LivePages> {
  const reader = createRawReader(store);
  const site = await reader.readSiteReleaseRecord('live', release as SiteReleaseId);
  if (site.status !== 'ok') throw new Error(`site release ${release} is unreadable`);
  const { content_release: id, code_release: code } = site.value as { content_release: string; code_release: string };
  const content = await reader.readContentReleaseRecord('live', id as ContentReleaseId);
  if (content.status !== 'ok') throw new Error(`content release ${id} is unreadable`);
  const { entries } = content.value as ContentReleaseRecord;
  const paths = ordinaryPages({ chrome: await requireChrome(store, code), entries });
  return { count: paths.length, last: paths.length === 1 ? entries[paths[0]].page_id : null };
}

/** The pages of the live version `release`, kept with the storage (`target`) it is in. */
export function livePagesOf(target: string | null, store: Readable, release: string): Promise<LivePages | null> {
  return kept.valueOf(`${target}\0${release}`, () => countedIn(store, release)).catch(() => null);
}
