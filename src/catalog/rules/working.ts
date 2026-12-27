// The state an entry's changes run on: the items and the path index of the replayed state, with what the entry
// changes kept beside them (an overlay) until the entry applies. A void entry leaves the state as it was. An applied
// entry is written into the state in place: versions are appended, aliases added to and removed from a set, and the
// replaced values set. So an entry costs its changes and the bytes of the values it changes, never a copy of an item's
// lists or of the whole state.
import type { AltText, CatalogItem, ItemVersion, Stamp } from '../journal/types.js';

/** An item as replay keeps it: aliases as a set, tags as the list the last edit gave (sorted when materialized). */
export interface StoredItem {
  id: string;
  kind: string;
  path: string;
  title: string;
  aliases: Set<string>;
  tags: string[];
  fields: { alt?: AltText };
  rev: number;
  current: number;
  versions: ItemVersion[];
  created: Stamp;
  /** When it was put in the trash, and by whom; null for an active item. */
  trashed: Stamp | null;
}

/** The part of a replayed state that changes touch: items by id, and which item holds each path or alias. */
export interface ItemTables {
  epoch: string | null;
  readonly items: Map<string, StoredItem>;
  readonly holders: Map<string, string>;
}

/** An item as a record of its own (contract §4.4): a copy, with aliases and tags sorted. */
export function materializeItem(item: StoredItem): CatalogItem {
  return {
    id: item.id,
    kind: item.kind,
    path: item.path,
    title: item.title,
    aliases: [...item.aliases].sort(),
    tags: [...item.tags].sort(),
    fields: structuredClone(item.fields),
    origins: [],
    state: item.trashed === null ? 'active' : 'trashed',
    ...(item.trashed === null ? {} : { trashed: { ...item.trashed } }),
    rev: item.rev,
    current: item.current,
    versions: item.versions.map((version) => ({ ...version })),
    created: { ...item.created },
  };
}

/** What one entry changes of one item, read through to the item as the state holds it. */
export class ItemDraft {
  path: string;
  title: string;
  rev: number;
  current: number;
  tags: string[];
  fields: { alt?: AltText };
  trashed: Stamp | null;
  readonly #added: ItemVersion[] = [];
  readonly #aliasesAdded = new Set<string>();
  readonly #aliasesRemoved = new Set<string>();

  constructor(
    readonly base: StoredItem,
    readonly fresh: boolean,
  ) {
    this.path = base.path;
    this.title = base.title;
    this.rev = base.rev;
    this.current = base.current;
    this.tags = base.tags;
    this.fields = base.fields;
    this.trashed = base.trashed;
  }

  get id(): string {
    return this.base.id;
  }

  get kind(): string {
    return this.base.kind;
  }

  get versionCount(): number {
    return this.base.versions.length + this.#added.length;
  }

  hasAlias(path: string): boolean {
    if (this.#aliasesAdded.has(path)) return true;
    return !this.#aliasesRemoved.has(path) && this.base.aliases.has(path);
  }

  addVersion(version: ItemVersion): void {
    this.#added.push(version);
  }

  addAlias(path: string): void {
    this.#aliasesRemoved.delete(path);
    this.#aliasesAdded.add(path);
  }

  removeAlias(path: string): void {
    this.#aliasesAdded.delete(path);
    this.#aliasesRemoved.add(path);
  }

  /** The item as this entry left it so far, as a record of its own. */
  materialize(): CatalogItem {
    const preview: StoredItem = {
      ...this.base,
      path: this.path,
      title: this.title,
      rev: this.rev,
      current: this.current,
      tags: this.tags,
      fields: this.fields,
      trashed: this.trashed,
      aliases: new Set([...this.base.aliases].filter((alias) => this.hasAlias(alias))),
      versions: [...this.base.versions, ...this.#added],
    };
    for (const alias of this.#aliasesAdded) preview.aliases.add(alias);
    return materializeItem(preview);
  }

  /** Writes what the entry changed into the item, in place. */
  commit(): void {
    const { base } = this;
    Object.assign(base, { path: this.path, title: this.title, rev: this.rev, current: this.current });
    Object.assign(base, { tags: this.tags, fields: this.fields, trashed: this.trashed });
    for (const version of this.#added) base.versions.push(version);
    for (const alias of this.#aliasesRemoved) base.aliases.delete(alias);
    for (const alias of this.#aliasesAdded) base.aliases.add(alias);
  }
}

export class Working {
  epoch: string | null;
  readonly #drafts = new Map<string, ItemDraft>();
  readonly #holders = new Map<string, string>();

  constructor(private readonly base: ItemTables) {
    this.epoch = base.epoch;
  }

  /** The item as the state holds it before this entry; undefined when it does not exist there. */
  committed(id: string): StoredItem | undefined {
    return this.base.items.get(id);
  }

  /** The item as the entry sees it so far, ready to be changed; undefined when no item has this id. */
  item(id: string): ItemDraft | undefined {
    const drafted = this.#drafts.get(id);
    if (drafted) return drafted;
    const item = this.base.items.get(id);
    if (!item) return undefined;
    const draft = new ItemDraft(item, false);
    this.#drafts.set(id, draft);
    return draft;
  }

  /** A new item of this entry. */
  add(item: StoredItem): ItemDraft {
    const draft = new ItemDraft(item, true);
    this.#drafts.set(item.id, draft);
    return draft;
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
    for (const draft of this.#drafts.values()) {
      draft.commit();
      if (draft.fresh) this.base.items.set(draft.id, draft.base);
    }
    for (const [path, id] of this.#holders) this.base.holders.set(path, id);
  }
}
