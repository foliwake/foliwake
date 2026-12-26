// Every page of a site's preview (and the live pages the preview lacks) with its publication status, by
// the release view's rules (src/admin/release.ts): new, changed, moved, the same as live, or live only.
// A page is publishable when it is in the preview and differs from live. While new code waits in the
// preview, a page differs from live by its text (source and path), as the release view decides.
import type { ChromeSlot, SiteChrome } from '@foliwake/release-formats/site-chrome';

import { samePageInputs } from '../../bindings/review.js';
import type { Side, SideEntry } from './release-sides.js';
import { type SharedPart, sharedParts } from './shared-parts.js';

export type PageStatus = 'new' | 'changed' | 'moved' | 'same' | 'live-only';

const PUBLISHABLE: ReadonlySet<PageStatus> = new Set(['new', 'changed', 'moved']);

export interface PageRow {
  id: string;
  /** The preview path; a live-only page's live path. */
  path: string;
  livePath: string | null;
  title: string | null;
  status: PageStatus;
  publishable: boolean;
  /** Its source changed in the selected snapshot after the preview was built (fetched, not previewed yet). */
  edited: boolean;
  /** What it shows from collections changed since its preview (structured-content.md §6.6): preview it again. */
  dataUpdated: boolean;
  source: string | null;
  /** The page is the site's header or footer (a shared part), not a page of its own. */
  shared: ChromeSlot | null;
  /** The paths its review links open: its own, or for a shared part a page that shows it. */
  review: { preview: string | null; live: string | null };
  /** The folder it is listed in (folders.ts). */
  folder: string;
  /** Path, then ID: the order of every list. */
  key: string;
  /** Title and path in lower case, for search. */
  haystack: string;
}

export interface RowFacts {
  preview: Side | null;
  live: Side | null;
  chrome: SiteChrome | null;
  sourceOf: (pageId: string) => string | null;
  edited: ReadonlySet<string>;
  /** The preview's pages marked "data updated". */
  dataUpdated: ReadonlySet<string>;
}

const lower = (value: string): string => value.normalize('NFC').toLowerCase();

/** New code waits in the preview: its pages render with code live does not run. */
function codeWaits(preview: Side | null, live: Side | null): boolean {
  if (!preview || !live || preview.update !== 'migration') return false;
  return preview.code !== null && preview.code !== live.code;
}

const inputsOf = ({ sourceDigest, bound }: SideEntry) => ({ source_digest: sourceDigest, metadata: bound });

function statusOf(entry: SideEntry, current: SideEntry | undefined, byInputs: boolean): PageStatus {
  if (!current) return 'new';
  if (current.path !== entry.path) return 'moved';
  const same = byInputs ? samePageInputs(inputsOf(entry), inputsOf(current)) : entry.rendering === current.rendering;
  return same ? 'same' : 'changed';
}

interface Placement {
  status: PageStatus;
  livePath: string | null;
}

interface Shared {
  parts: ReadonlyMap<string, SharedPart>;
  livePaths: ReadonlySet<string>;
}

/** Its own paths, or for a shared part the page that shows it (live only when that page is live). */
function reviewOf(path: string, { status, livePath }: Placement, shared: Shared): PageRow['review'] {
  const own = { preview: status === 'live-only' ? null : path, live: livePath };
  const part = shared.parts.get(path);
  if (!part) return own;
  const host = part.host;
  const live = own.live !== null && host !== null && shared.livePaths.has(host) ? host : null;
  return { preview: own.preview === null ? null : host, live };
}

function rowOf(id: string, entry: SideEntry, placement: Placement, facts: RowFacts, shared: Shared): PageRow {
  const { path } = entry;
  const { status, livePath } = placement;
  const title = entry.title ?? facts.live?.entries.get(id)?.title ?? null;
  return {
    id,
    path,
    livePath,
    title,
    status,
    publishable: PUBLISHABLE.has(status),
    edited: facts.edited.has(id),
    dataUpdated: status !== 'live-only' && facts.dataUpdated.has(id),
    source: facts.sourceOf(id),
    shared: shared.parts.get(path)?.slot ?? null,
    review: reviewOf(path, placement, shared),
    folder: '/',
    key: `${path}\u0000${id}`,
    haystack: lower(`${title ?? ''}\n${path}`),
  };
}

/** The order of every list: by path, then ID. */
export const byKey = (a: PageRow, b: PageRow): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** The rows of the preview's pages and of the live pages it lacks, sorted by path. None without a preview. */
export function pageRows(facts: RowFacts): PageRow[] {
  const { preview, live } = facts;
  if (!preview) return [];
  const byInputs = codeWaits(preview, live);
  const livePaths = new Set([...(live?.entries.values() ?? [])].map((entry) => entry.path));
  const shared = { parts: sharedParts(facts.chrome, preview, live), livePaths };
  const rows: PageRow[] = [];
  for (const [id, entry] of preview.entries) {
    const current = live?.entries.get(id);
    const status = statusOf(entry, current, byInputs);
    rows.push(rowOf(id, entry, { status, livePath: current?.path ?? null }, facts, shared));
  }
  for (const [id, entry] of live?.entries ?? []) {
    if (preview.entries.has(id)) continue;
    rows.push(rowOf(id, entry, { status: 'live-only', livePath: entry.path }, facts, shared));
  }
  return rows.sort(byKey);
}
