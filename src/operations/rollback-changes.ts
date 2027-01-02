// What making an earlier site release live again would change on live, page by page, and whether its
// code differs: the same comparison the publisher makes for a full rollback (entry digests by path),
// told by page so a person can read it before confirming. Read-only.
import type { ChromeSlot } from '@foliwake/release-formats/site-chrome';

import { differingLookups } from '../publish/live-lookups.js';
import {
  type PlacedEntry,
  contentReleaseKey,
  createRecordReader,
  entryDigest,
  pagesById,
  refKey,
  siteReleaseKey,
} from '../publish/records.js';
import type {
  ContentEntry,
  ContentReleaseRecord,
  SiteRefRecord,
  SiteReleaseId,
  SiteReleaseRecord,
} from '../publish/records.js';
import type { CredentialedSite } from '../sites/config.js';
import { openStoreToRead } from '../store/index.js';
import type { Store } from '../store/types.js';
import { type ChromeSide, ordinaryPages, sharedSlot } from './rollback-shared.js';
import { readChrome } from './shell-chrome.js';

/** `returns`: not on live, back with the rollback; `removed`: on live, gone after it; `moved`: another address. */
export type PageChange = 'returns' | 'removed' | 'changed' | 'moved';

export interface RollbackPage {
  id: string;
  /** Its address after the rollback (for `removed`: its address on live now). */
  path: string;
  title: string | null;
  change: PageChange;
  /** Its address on live now (null: not live). */
  livePath: string | null;
  /** The header or footer of every page (on either side): changing it changes every page. */
  shared: ChromeSlot | null;
}

export interface RollbackChanges {
  beforeEntries: ContentReleaseRecord['entries'];
  afterEntries: ContentReleaseRecord['entries'];
  current: SiteReleaseRecord;
  target: SiteReleaseRecord;
  live: string;
  to: string;
  code: { changes: boolean; live: string; to: string };
  pages: RollbackPage[];
  /** The collections whose records go back too; absent: none. */
  collections?: string[];
  /** The pages of their own live serves after the rollback (the header and footer are not counted). */
  pagesAfter: number;
}

/** Which release to go to: one by its ID, or the one before a given release (its parent). */
export type RollbackTarget = { to: string } | { before: string };

/** Why there is nothing to compare: no live release yet, or a target this site does not have. */
export type RollbackChangesProblem = 'not-live' | 'unknown-target' | 'no-earlier';

interface Side {
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
  chrome: ChromeSide;
}

async function jsonAt<T>(store: Pick<Store, 'get'>, key: string): Promise<T | null> {
  const got = await store.get(key);
  return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as T) : null;
}

const titleOf = (entry: ContentEntry): string | null => {
  const title = entry.metadata?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
};

/** One page present on both sides: unchanged (null), at another address, or rendered otherwise. */
function compared(live: PlacedEntry, target: PlacedEntry, contracts: [number, number]): PageChange | null {
  if (live.path !== target.path) return 'moved';
  const same = entryDigest(live.entry, contracts[0]) === entryDigest(target.entry, contracts[1]);
  return same ? null : 'changed';
}

/** The pages that differ between live and the target, sorted by address. */
export function pageChanges(live: ContentReleaseRecord, target: ContentReleaseRecord): RollbackPage[] {
  const before = pagesById(live);
  const after = pagesById(target);
  const contracts: [number, number] = [live.html_contract, target.html_contract];
  const pages: RollbackPage[] = [];
  for (const [id, now] of after) {
    const was = before.get(id);
    const change = was ? compared(was, now, contracts) : 'returns';
    if (!change) continue;
    pages.push({ id, path: now.path, title: titleOf(now.entry), change, livePath: was?.path ?? null, shared: null });
  }
  for (const [id, was] of before) {
    if (after.has(id)) continue;
    pages.push({ id, path: was.path, title: titleOf(was.entry), change: 'removed', livePath: was.path, shared: null });
  }
  return pages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function sideOf(store: Pick<Store, 'get'>, sr: SiteReleaseRecord): Promise<Side> {
  const cr = (await createRecordReader(store)(contentReleaseKey(sr.content_release))) as ContentReleaseRecord;
  const chrome = await readChrome(store, sr.code_release).catch(() => null);
  return { sr, cr, chrome: { chrome, entries: cr.entries } };
}

async function targetId(store: Pick<Store, 'get'>, target: RollbackTarget): Promise<string | RollbackChangesProblem> {
  if ('to' in target) return target.to;
  const release = await jsonAt<SiteReleaseRecord>(store, siteReleaseKey(target.before as SiteReleaseId));
  if (!release) return 'unknown-target';
  return release.parent ?? 'no-earlier';
}

/** What a rollback to `target` changes on live now; a problem when there is nothing to compare. */
export async function rollbackChanges(
  site: CredentialedSite,
  target: RollbackTarget,
): Promise<RollbackChanges | RollbackChangesProblem> {
  const store = openStoreToRead(site.store);
  const pair = await rollbackPair(store, target);
  return typeof pair === 'string' ? pair : comparePages(store, pair);
}

type Pair = Pick<RollbackChanges, 'live' | 'to' | 'current' | 'target'>;

export async function rollbackPair(store: Store, target: RollbackTarget): Promise<Pair | RollbackChangesProblem> {
  const ref = await jsonAt<SiteRefRecord>(store, refKey('live'));
  if (!ref) return 'not-live';
  const to = await targetId(store, target);
  if (to === 'unknown-target' || to === 'no-earlier') return to;
  const current = await jsonAt<SiteReleaseRecord>(store, siteReleaseKey(ref.site_release));
  if (!current) return 'not-live';
  const chosen = await jsonAt<SiteReleaseRecord>(store, siteReleaseKey(to as SiteReleaseId));
  if (!chosen) return 'unknown-target';
  return { live: ref.site_release, to, current, target: chosen };
}

export async function comparePages(store: Store, pair: Pair): Promise<RollbackChanges> {
  const [live, chosen] = await Promise.all([sideOf(store, pair.current), sideOf(store, pair.target)]);
  const code = {
    changes: live.sr.code_release !== chosen.sr.code_release,
    live: live.sr.code_release,
    to: chosen.sr.code_release,
  };
  const sides = [live.chrome, chosen.chrome];
  const pages = pageChanges(live.cr, chosen.cr).map((page) => ({ ...page, shared: sharedSlot(sides, pathsOf(page)) }));
  const collections = differingLookups(chosen.sr, live.sr);
  return {
    beforeEntries: live.cr.entries,
    afterEntries: chosen.cr.entries,
    ...pair,
    code,
    pages,
    ...(collections.length > 0 ? { collections } : {}),
    pagesAfter: ordinaryPages(chosen.chrome),
  };
}

/** Every address a page has in the comparison: after the rollback and on live now. */
const pathsOf = (page: RollbackPage): string[] => (page.livePath ? [page.path, page.livePath] : [page.path]);
