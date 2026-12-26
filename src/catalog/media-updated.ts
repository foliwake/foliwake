// Which pages show something of the media catalog that is another now (docs/contracts/media-catalog.md §7.5), told from
// the pages' own bindings: a bound version that is no longer the item's current one, or an alt text a page took that
// reads differently now. Nothing is rendered. A page whose uses record cannot be read counts too, and the answer then
// is not whole: it may be another one next time.
import { SHELL_LANG } from '@foliwake/release-formats/constants';

import { readUses } from '../bindings/store.js';
import type { AssetUse } from '../content/page-assets.js';
import type { Digest } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { altIn } from './asset-facts.js';
import type { CatalogState } from './journal/types.js';

/** A page with a binding, as far as this comparison reads it. */
export interface AssetBoundPage {
  page_id: string;
  lang?: string | undefined;
  assets: { versions: Readonly<Record<string, unknown>>; uses: string };
}

type Items = CatalogState['items'];

const isCurrent = (items: Items, bound: string): boolean => {
  const [id, n] = bound.split('@') as [string, string];
  return items[id]?.current === Number(n);
};

function showsNow(items: Items, { to, took }: AssetUse, language: string): boolean {
  if (took.alt === undefined) return true;
  const item = items[to.split('@')[0]!];
  return altIn(item?.fields.alt ?? null, language) === took.alt;
}

type Verdict = 'same' | 'updated' | 'unread';

async function verdictOf(store: Pick<Store, 'get'>, items: Items, page: AssetBoundPage): Promise<Verdict> {
  const { versions, uses } = page.assets;
  if (!Object.keys(versions).every((bound) => isCurrent(items, bound))) return 'updated';
  const record = await readUses(store, 'assets', uses as Digest);
  if (record === null) return 'unread';
  const rows = (JSON.parse(Buffer.from(record).toString('utf8')) as { uses: AssetUse[] }).uses;
  return rows.every((use) => showsNow(items, use, page.lang ?? SHELL_LANG)) ? 'same' : 'updated';
}

/** How many uses records are read at once. */
const RECORDS_AT_ONCE = 16;

export interface MediaUpdated {
  /** The pages whose pictures or their texts changed since they were built, or that cannot be told. */
  pages: Set<string>;
  /** Whether every page was told from its record: such an answer holds while the catalog and the pages are the same. */
  whole: boolean;
}

export async function mediaUpdatedPages(
  store: Pick<Store, 'get'>,
  { items }: Pick<CatalogState, 'items'>,
  pages: readonly AssetBoundPage[],
): Promise<MediaUpdated> {
  const updated: MediaUpdated = { pages: new Set(), whole: true };
  for (let at = 0; at < pages.length; at += RECORDS_AT_ONCE) {
    const some = pages.slice(at, at + RECORDS_AT_ONCE);
    const verdicts = await Promise.all(some.map((page) => verdictOf(store, items, page)));
    if (verdicts.includes('unread')) updated.whole = false;
    some.forEach((page, index) => verdicts[index] !== 'same' && updated.pages.add(page.page_id));
  }
  return updated;
}
