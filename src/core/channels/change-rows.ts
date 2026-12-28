// The pages of `channels.changes` with `detail`: each page that differs, those only on live too, in the order of their
// addresses; and for the pages of one answer, how they differ.
import { type PlacedEntry, type PreviewChanges, changesBetween, pagesById } from '../../operations/preview-changes.js';
import { type UsesRecords, readUsesRecords } from '../../operations/release-diff/item-binding.js';
import { recordsNeeded } from '../../operations/release-diff/item-uses.js';
import { type PageDifference, pageDifference, pageWarnings } from '../../operations/release-diff/page-difference.js';
import type { PartsShown } from '../../operations/release-diff/parts-shown.js';
import type { ContentEntry } from '../../publish/records.js';
import type { Store } from '../../store/types.js';
import type { ItemsNow } from '../../inspect/items-now.js';
import type { Scrub } from '../scrub.js';
import type { ChangeWarning, ChangedPage } from './change-detail-schema.js';
import type { DetailRights } from './detail-rights.js';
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

/** The header and footer pages of each channel; null: not known. */
export type PartsOfPair = { live: PartsShown; preview: PartsShown } | null;

const placeOf = (id: string, live: PlacedEntry | null, preview: PlacedEntry | null) => {
  const { path } = (preview ?? live)!;
  return { id, path, live, preview, key: `${path}\u0000${id}` };
};

function changeOf(live: PlacedEntry | null, preview: PlacedEntry | null, isSameEntry: boolean): ChangeRow['change'] {
  if (preview === null) return 'live-only';
  if (live === null) return 'new';
  if (live.path !== preview.path) return 'moved';
  return isSameEntry ? 'role' : 'changed';
}

type RoleChange = 'PAGE_BECOMES_PART' | 'PART_BECOMES_PAGE';

/**
 * Whether a page of live has an address of its own on one side only: a header or footer page has none. A page the
 * preview lacks stays at its address, so the preview's own headers and footers decide about it too.
 */
function roleChange({ live, preview }: Pick<ChangeRow, 'live' | 'preview'>, parts: PartsOfPair): RoleChange | null {
  if (parts === null || live === null) return null;
  const isPart = { live: parts.live.has(live.path), preview: parts.preview.has((preview ?? live).path) };
  if (isPart.live === isPart.preview) return null;
  return isPart.preview ? 'PAGE_BECOMES_PART' : 'PART_BECOMES_PAGE';
}

const byKey = (a: ChangeRow, b: ChangeRow): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * The rows of the pages that `changes` names, and of every page whose role changes, sorted. The role is never left
 * out of a selection: a field of another page decides it, and the page itself may be equal on both sides.
 */
export function changeRows(
  pair: PinnedPair,
  changes: Pick<PreviewChanges, 'pages' | 'onlyLive'>,
  parts: PartsOfPair,
): ChangeRow[] {
  const [inPreview, onLive] = [pagesById(pair.preview), pagesById(pair.live)];
  const named = new Set([...changes.pages, ...changes.onlyLive].map(({ id }) => id));
  const entriesDiffer = new Set([...named, ...changesBetween(pair.preview, pair.live).pages.map(({ id }) => id)]);
  const rows: ChangeRow[] = [];
  for (const id of new Set([...inPreview.keys(), ...onLive.keys()])) {
    const [live, preview] = [onLive.get(id) ?? null, inPreview.get(id) ?? null];
    if (!named.has(id) && roleChange({ live, preview }, parts) === null) continue;
    rows.push({ ...placeOf(id, live, preview), change: changeOf(live, preview, !entriesDiffer.has(id)) });
  }
  return rows.sort(byKey);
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

export const warningsIn = (compared: readonly ComparedRow[], parts: PartsOfPair): ChangeWarning[] =>
  compared.flatMap(({ row, difference }) => {
    const role = roleChange(row, parts);
    const codes = [...(difference === null ? [] : pageWarnings(difference)), ...(role === null ? [] : [role])];
    return codes.map((code) => ({ code, page: row.id }));
  });

/** What an answer adds to the rows. */
export interface RowContext {
  pair: PinnedPair;
  parts: PartsOfPair;
  rights: DetailRights;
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

function sharedOf({ live, preview }: ChangeRow, parts: PartsOfPair): ChangedPage['shared'] {
  if (parts === null) return null;
  const shown = {
    live: (live && parts.live.get(live.path)) ?? null,
    preview: parts.preview.get((preview ?? live)!.path) ?? null,
  };
  return shown.live === null && shown.preview === null ? null : shown;
}

/** The page the preview has at the live address of a page that is not there in it. */
function takenBy({ change, live }: ChangeRow, { preview }: PinnedPair): string | null {
  if (live === null || (change !== 'moved' && change !== 'live-only')) return null;
  return preview.cr.entries[live.path]?.page_id ?? null;
}

/** The changes for who may read them; for others their number alone. */
function told<T, Shown>(changes: readonly T[], isAllowed: boolean, show: (change: T) => Shown) {
  const details = isAllowed ? ('shown' as const) : ('withheld' as const);
  return { details, count: changes.length, changes: isAllowed ? changes.map(show) : [] };
}

function shownDifference(difference: PageDifference, context: RowContext): ChangedPage['difference'] {
  const { items: now, rights, scrubName } = context;
  const nowOf = (id: string) => {
    const item = now.get(id);
    return item === undefined ? null : { ...item, title: scrubName(item.title), path: scrubName(item.path) };
  };
  const { items, files } = difference;
  const shownItems = told(items.changes, rights.items, (change) => ({ ...change, now: nowOf(change.item) }));
  const shownFiles = told(files.changes, rights.files, (file) => ({
    ...file,
    name: scrubName(file.name),
    companionOf: file.companionOf === null ? null : scrubName(file.companionOf),
  }));
  return { ...difference, items: { state: items.state, ...shownItems }, files: { state: files.state, ...shownFiles } };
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
