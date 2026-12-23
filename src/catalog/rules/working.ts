// The state an entry's changes run on: the items and the path index of the replayed state, with the changes of the
// entry kept beside them until the entry applies (copy on write). A void entry leaves the state as it was, and an
// applied one costs its changes and a copy of the lists of each item it touches (the version list of an item grows
// with its versions), never a copy of the whole state.
import type { CatalogItem } from '../journal/types.js';

/** The part of a replayed state that changes touch: items by id, and which item holds each path or alias. */
export interface ItemTables {
  epoch: string | null;
  readonly items: Map<string, CatalogItem>;
  readonly holders: Map<string, string>;
}

/**
 * A copy of an item that a change may modify: its own lists and maps. The versions and texts in them are shared,
 * because no change modifies one in place; each is replaced whole. A copy for anyone outside replay is
 * `structuredClone`.
 */
export function copyItem(item: CatalogItem): CatalogItem {
  const { aliases, tags, fields, versions, origins, created } = item;
  return {
    ...item,
    aliases: [...aliases],
    tags: [...tags],
    fields: { ...fields },
    versions: [...versions],
    origins: [...origins],
    created: { ...created },
  };
}

export class Working {
  epoch: string | null;
  readonly #items = new Map<string, CatalogItem>();
  readonly #holders = new Map<string, string>();

  constructor(private readonly base: ItemTables) {
    this.epoch = base.epoch;
  }

  /** The item as the journal holds it before this entry; undefined when the entry creates it. */
  committed(id: string): CatalogItem | undefined {
    return this.base.items.get(id);
  }

  /** The item as the entry sees it so far; never to be changed in place (see `mutable`). */
  item(id: string): CatalogItem | undefined {
    return this.#items.get(id) ?? this.base.items.get(id);
  }

  /** The item, copied once for this entry, to be changed. */
  mutable(id: string): CatalogItem | undefined {
    const touched = this.#items.get(id);
    if (touched) return touched;
    const item = this.base.items.get(id);
    if (!item) return undefined;
    const copy = copyItem(item);
    this.#items.set(id, copy);
    return copy;
  }

  add(item: CatalogItem): void {
    this.#items.set(item.id, item);
  }

  /** The id of the item whose path or alias `path` is; undefined when it is free. */
  holder(path: string): string | undefined {
    return this.#holders.get(path) ?? this.base.holders.get(path);
  }

  hold(path: string, id: string): void {
    this.#holders.set(path, id);
  }

  /** Writes the entry's changes into the tables it was made from. */
  commit(): void {
    this.base.epoch = this.epoch;
    for (const [id, item] of this.#items) this.base.items.set(id, item);
    for (const [path, id] of this.#holders) this.base.holders.set(path, id);
  }
}
