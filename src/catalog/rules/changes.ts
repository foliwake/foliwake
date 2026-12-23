// What each change does to the state (docs/contracts/media-catalog.md §4.1), and when it does not hold (§4.2). A
// change runs on a copy of the state, after the entry passed its shape checks (entry-shape.ts); one that does not
// hold throws `ChangeVoid`, and the whole entry is void.
import type { CatalogChange, CatalogEntry, CatalogItem, CatalogState, Stamp, VoidReason } from '../journal/types.js';
import { CATALOG_KINDS } from './kinds.js';

/** A change that does not hold against the state before it: the whole entry is void (contract §4.2). */
export class ChangeVoid extends Error {
  readonly reason: VoidReason;

  constructor(reason: VoidReason) {
    super(reason);
    this.reason = reason;
  }
}

type ChangeOf<Op extends CatalogChange['op']> = Extract<CatalogChange, { op: Op }>;
type Apply<Op extends CatalogChange['op']> = (state: CatalogState, change: ChangeOf<Op>, entry: CatalogEntry) => void;

/** Which item holds `path`, as its current path or as an alias; null when the path is free. */
export function holderOf(state: CatalogState, path: string): CatalogItem | null {
  const items = Object.values(state.items);
  return items.find((item) => item.path === path || item.aliases.includes(path)) ?? null;
}

/** The item a change names, at the revision it expects. */
function itemAt(state: CatalogState, change: { item: string; expect: { rev: number } }): CatalogItem {
  const item = Object.hasOwn(state.items, change.item) ? state.items[change.item] : undefined;
  if (!item) throw new ChangeVoid('unknown-item');
  if (item.rev !== change.expect.rev) throw new ChangeVoid('item-changed');
  return item;
}

const stampOf = (entry: CatalogEntry): Stamp => ({ at: entry.request.at, by: entry.request.by });

const openEpoch: Apply<'epoch.open'> = (state, _change, entry) => {
  state.epoch = entry.epoch;
};

const createItem: Apply<'item.create'> = (state, change, entry) => {
  if (Object.hasOwn(state.items, change.item)) throw new ChangeVoid('item-exists');
  if (holderOf(state, change.path)) throw new ChangeVoid('name-taken');
  state.items[change.item] = {
    id: change.item,
    kind: change.kind,
    path: change.path,
    title: change.title,
    aliases: [],
    tags: [],
    fields: {},
    origins: [],
    state: 'active',
    rev: 1,
    current: 1,
    versions: [{ ...change.version, n: 1, ...stampOf(entry) }],
    created: stampOf(entry),
  };
};

const addVersion: Apply<'version.add'> = (state, change, entry) => {
  const item = itemAt(state, change);
  if (!CATALOG_KINDS.get(item.kind)!.exts.includes(change.version.ext)) throw new ChangeVoid('kind-differs');
  const n = item.versions.length + 1;
  item.versions.push({ ...change.version, n, ...stampOf(entry) });
  item.current = n;
  item.rev += 1;
};

const editItem: Apply<'item.edit'> = (state, change) => {
  const item = itemAt(state, change);
  const { set } = change;
  if (set.title !== undefined) item.title = set.title;
  if (set.tags !== undefined) item.tags = [...set.tags].sort();
  if (set.fields !== undefined) item.fields = { ...item.fields, ...set.fields };
  item.rev += 1;
};

const moveItem: Apply<'item.move'> = (state, change) => {
  const item = itemAt(state, change);
  if (change.to === item.path) throw new ChangeVoid('same-path');
  const holder = holderOf(state, change.to);
  if (holder && holder.id !== item.id) throw new ChangeVoid('name-taken');
  const aliases = item.aliases.filter((alias) => alias !== change.to);
  item.aliases = [...aliases, item.path].sort();
  item.path = change.to;
  item.rev += 1;
};

/** Applies one change to `state` in place; the entry's shape was checked, so its op is a known one. */
export function applyChange(state: CatalogState, change: CatalogChange, entry: CatalogEntry): void {
  switch (change.op) {
    case 'epoch.open':
      return openEpoch(state, change, entry);
    case 'item.create':
      return createItem(state, change, entry);
    case 'version.add':
      return addVersion(state, change, entry);
    case 'item.edit':
      return editItem(state, change, entry);
    case 'item.move':
      return moveItem(state, change, entry);
  }
}
