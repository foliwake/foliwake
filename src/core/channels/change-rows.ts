// The pages of `channels.changes` with `detail`: each page that differs, those only on live too, in the order of their
// addresses; and for the pages of one answer, how they differ.
import { type PlacedEntry, type PreviewChanges, pagesById } from '../../operations/preview-changes.js';
import { type UsesRecords, readUsesRecords, recordsNeeded } from '../../operations/release-diff/item-uses.js';
import { type PageDifference, pageDifference, pageWarnings } from '../../operations/release-diff/page-difference.js';
import type { PartsShown } from '../../operations/release-diff/parts-shown.js';
import type { ContentEntry } from '../../publish/records.js';
import type { Store } from '../../store/types.js';
import type { ItemsNow } from '../../inspect/items-now.js';
import type { Scrub } from '../scrub.js';
import type { ChangeWarning, ChangedPage } from './change-detail-schema.js';
import type { PinnedPair } from './release-facts.js';

export interface ChangeRow {
  id: string;
  path: string;
  change: ChangedPage['change'];
  live: PlacedEntry | null;
  preview: PlacedEntry | null;
  /** Path, then ID: the order of the list. */
  key: string;
}

const changeOf = (live: PlacedEntry | null, preview: PlacedEntry): ChangeRow['change'] => {
  if (live === null) return 'new';
  return live.path === preview.path ? 'changed' : 'moved';
};

const byKey = (a: ChangeRow, b: ChangeRow): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** The rows of the pages that `changes` names, sorted. */
export function changeRows(pair: PinnedPair, changes: Pick<PreviewChanges, 'pages' | 'onlyLive'>): ChangeRow[] {
  const [inPreview, onLive] = [pagesById(pair.preview), pagesById(pair.live)];
  const rows = changes.pages.map(({ id, path }): ChangeRow => {
    const [preview, live] = [inPreview.get(id)!, onLive.get(id) ?? null];
    return { id, path, change: changeOf(live, preview), live, preview, key: `${path}\u0000${id}` };
  });
  const gone = changes.onlyLive.map(({ id, path }): ChangeRow => {
    return { id, path, change: 'live-only', live: onLive.get(id)!, preview: null, key: `${path}\u0000${id}` };
  });
  return [...rows, ...gone].sort(byKey);
}

/** Both entries of a page that is on both sides. */
function pairOf({ live, preview }: ChangeRow): { live: ContentEntry; preview: ContentEntry } | null {
  return live && preview && { live: live.entry, preview: preview.entry };
}

export interface ComparedRow {
  row: ChangeRow;
  difference: PageDifference | null;
}

/** How the pages of one answer differ; reads at most two records for each. */
export async function compareRows(store: Pick<Store, 'get'>, rows: readonly ChangeRow[]): Promise<ComparedRow[]> {
  const pairs = rows.map(pairOf);
  const records: UsesRecords = await readUsesRecords(
    store,
    pairs.flatMap((pair) => (pair === null ? [] : recordsNeeded(pair))),
  );
  return rows.map((row, at) => {
    const pair = pairs[at]!;
    return { row, difference: pair && pageDifference(pair, records) };
  });
}

export const itemsIn = (compared: readonly ComparedRow[]): string[] => [
  ...new Set(compared.flatMap(({ difference }) => difference?.items.changes.map(({ item }) => item) ?? [])),
];

export const warningsIn = (compared: readonly ComparedRow[]): ChangeWarning[] =>
  compared.flatMap(({ row, difference }) =>
    difference === null ? [] : pageWarnings(difference).map((code) => ({ code, page: row.id })),
  );

/** What an answer adds to the rows. */
export interface RowContext {
  pair: PinnedPair;
  /** The header and footer pages of each channel; null: not known. */
  parts: { live: PartsShown; preview: PartsShown } | null;
  items: ItemsNow['items'];
  /** For a page's title, which may hold any text. */
  scrub: Scrub;
  /** For a name of an item or a file. */
  scrubName: Scrub;
}

function titleOf({ live, preview }: ChangeRow, scrub: Scrub): string | null {
  const title = preview?.entry.metadata.title ?? live?.entry.metadata.title ?? null;
  return title === null ? null : scrub(title);
}

function sharedOf({ live, preview }: ChangeRow, parts: RowContext['parts']): ChangedPage['shared'] {
  if (parts === null) return null;
  const shown = {
    live: (live && parts.live.get(live.path)) ?? null,
    preview: (preview && parts.preview.get(preview.path)) ?? null,
  };
  return shown.live === null && shown.preview === null ? null : shown;
}

/** The page the preview has at the live address of a page that is not there in it. */
function takenBy({ change, live }: ChangeRow, { preview }: PinnedPair): string | null {
  if (live === null || change === 'changed') return null;
  return preview.cr.entries[live.path]?.page_id ?? null;
}

function shownDifference(difference: PageDifference, { items, scrubName }: RowContext): ChangedPage['difference'] {
  const nowOf = (id: string) => {
    const now = items.get(id);
    return now === undefined ? null : { ...now, title: scrubName(now.title), path: scrubName(now.path) };
  };
  return {
    ...difference,
    items: {
      state: difference.items.state,
      changes: difference.items.changes.map((change) => ({ ...change, now: nowOf(change.item) })),
    },
    files: difference.files.map((file) => ({
      ...file,
      name: scrubName(file.name),
      companionOf: file.companionOf === null ? null : scrubName(file.companionOf),
    })),
  };
}

export function changedPageOf({ row, difference }: ComparedRow, context: RowContext): ChangedPage {
  const { id, path, change, live } = row;
  return {
    id,
    path,
    title: titleOf(row, context.scrub),
    change,
    livePath: live?.path ?? null,
    livePathTakenBy: takenBy(row, context.pair),
    shared: sharedOf(row, context.parts),
    difference: difference && shownDifference(difference, context),
  };
}
