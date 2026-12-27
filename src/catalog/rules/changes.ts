// What each change does (docs/contracts/media-catalog.md §4.1), and when it does not hold (§4.2). A change runs on
// the working state of its entry (working.ts), after the entry passed its shape checks (entry-shape.ts). One that
// does not hold throws `ChangeVoid` before it changes anything, with what the writer is told about it.
import type { CatalogChange, CatalogEntry, Stamp, VoidReason } from '../journal/types.js';
import { CATALOG_KINDS } from './kinds.js';
import { type ItemDraft, type Working, materializeItem } from './working.js';

/** What a refused writer is told about a change that does not hold; made only when a writer is refused. */
export type VoidDetails = () => Record<string, unknown>;

/**
 * A change that does not hold: the whole entry is void (contract §4.2). Its details are made on demand: replay and
 * adoption need only the reason, so a void entry never copies an item's history.
 */
export class ChangeVoid extends Error {
  readonly reason: VoidReason;
  readonly details: VoidDetails;

  constructor(reason: VoidReason, details: Record<string, unknown> | VoidDetails = {}) {
    super(reason);
    this.reason = reason;
    this.details = typeof details === 'function' ? details : () => details;
  }
}

type ChangeOf<Op extends CatalogChange['op']> = Extract<CatalogChange, { op: Op }>;
type Apply<Op extends CatalogChange['op']> = (working: Working, change: ChangeOf<Op>, entry: CatalogEntry) => void;

/** Refuses a path held by another item, saying whether it is that item's path or one of its aliases. */
function requireFree(working: Working, path: string, self: string | null): void {
  const holder = working.holder(path);
  if (holder === undefined || holder === self) return;
  const alias = working.item(holder)!.hasAlias(path);
  throw new ChangeVoid('name-taken', { path, holder, alias });
}

/**
 * What a writer is told about an item at another revision: the item as the journal holds it (`item`), and, when an
 * earlier change of the same refused request had changed it, the item as that change left it (`pending`).
 */
function changedDetails(working: Working, id: string, seen: ItemDraft): Record<string, unknown> {
  const committed = working.committed(id);
  const item = committed ? materializeItem(committed) : null;
  const untouched = committed !== undefined && seen.rev === committed.rev;
  return untouched ? { item } : { item, pending: seen.materialize() };
}

/** The item a change names, at the revision it expects, ready to be changed. */
function itemAt(working: Working, change: { item: string; expect: { rev: number } }): ItemDraft {
  const item = working.item(change.item);
  if (!item) throw new ChangeVoid('unknown-item', { item: change.item });
  if (item.rev !== change.expect.rev) {
    throw new ChangeVoid('item-changed', () => changedDetails(working, change.item, item));
  }
  return item;
}

/** The item of a change that only an active item takes: one in the trash is restored first. */
function activeItemAt(working: Working, change: { item: string; expect: { rev: number } }): ItemDraft {
  const item = itemAt(working, change);
  if (item.trashed !== null) throw new ChangeVoid('item-trashed', { item: change.item });
  return item;
}

const stampOf = (entry: CatalogEntry): Stamp => ({ at: entry.request.at, by: entry.request.by });

const openEpoch: Apply<'epoch.open'> = (working, _change, entry) => {
  working.epoch = entry.epoch;
};

const createItem: Apply<'item.create'> = (working, change, entry) => {
  if (working.item(change.item)) throw new ChangeVoid('item-exists', { item: change.item });
  requireFree(working, change.path, null);
  working.add({
    id: change.item,
    kind: change.kind,
    path: change.path,
    title: change.title,
    aliases: new Set(),
    tags: [],
    fields: {},
    rev: 1,
    current: 1,
    versions: [{ ...change.version, n: 1, ...stampOf(entry) }],
    created: stampOf(entry),
    trashed: null,
  });
  working.hold(change.path, change.item);
};

const addVersion: Apply<'version.add'> = (working, change, entry) => {
  const item = activeItemAt(working, change);
  const kind = CATALOG_KINDS.get(item.kind)!;
  if (!kind.exts.includes(change.version.ext)) throw new ChangeVoid('kind-differs', { item: change.item });
  const n = item.versionCount + 1;
  item.addVersion({ ...change.version, n, ...stampOf(entry) });
  item.current = n;
  item.rev += 1;
};

const editItem: Apply<'item.edit'> = (working, change) => {
  const item = activeItemAt(working, change);
  const { set } = change;
  if (set.title !== undefined) item.title = set.title;
  // A replacement list, duplicates kept; it is sorted when the state is materialized (contract §4.1).
  if (set.tags !== undefined) item.tags = [...set.tags];
  if (set.fields !== undefined) item.fields = { ...item.fields, ...set.fields };
  item.rev += 1;
};

/** The old path becomes an alias; a move onto one of the item's own aliases takes it back (contract §4.1). */
const moveItem: Apply<'item.move'> = (working, change) => {
  const item = activeItemAt(working, change);
  if (change.to === item.path) throw new ChangeVoid('same-path', { item: change.item });
  requireFree(working, change.to, change.item);
  item.removeAlias(change.to);
  item.addAlias(item.path);
  item.path = change.to;
  item.rev += 1;
  working.hold(change.to, change.item);
};

/** Its path and its aliases stay its own, so nothing can be in the way of a restore. */
const trashItem: Apply<'item.trash'> = (working, change, entry) => {
  const item = itemAt(working, change);
  if (item.trashed !== null) throw new ChangeVoid('same-state', { item: change.item });
  item.trashed = stampOf(entry);
  item.rev += 1;
};

const restoreItem: Apply<'item.restore'> = (working, change) => {
  const item = itemAt(working, change);
  if (item.trashed === null) throw new ChangeVoid('same-state', { item: change.item });
  item.trashed = null;
  item.rev += 1;
};

/** Applies one change to the working state; the entry's shape was checked, so its op is a known one. */
export function applyChange(working: Working, change: CatalogChange, entry: CatalogEntry): void {
  switch (change.op) {
    case 'epoch.open':
      return openEpoch(working, change, entry);
    case 'item.create':
      return createItem(working, change, entry);
    case 'version.add':
      return addVersion(working, change, entry);
    case 'item.edit':
      return editItem(working, change, entry);
    case 'item.move':
      return moveItem(working, change, entry);
    case 'item.trash':
      return trashItem(working, change, entry);
    case 'item.restore':
      return restoreItem(working, change, entry);
  }
}
