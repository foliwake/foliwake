// What the text of a reference names (docs/contracts/media-catalog.md §6), and the item it means in a state: by id, by
// path, or by a former path (an alias). Pure.
import { ASSET_SCHEME } from '../content/page-assets.js';
import { nearestNames } from '../content/near-names.js';
import type { CatalogItem, CatalogState } from './journal/types.js';
import { isItemIdOf, isPath } from './rules/values.js';

/** A name inside a reference: a path (or alias), or an id. */
export type AssetName = { by: 'path'; path: string } | { by: 'id'; id: string };

/** Why a text is no reference this engine reads. */
export type NameProblem = 'version' | 'library' | 'form';

/** The name `reference` holds, or why it holds none. `reference` starts with `asset:` (content/page-assets.ts). */
export const nameOf = (reference: string): AssetName | NameProblem =>
  nameIn(reference.trim().slice(ASSET_SCHEME.length));

/** The same of a name without its scheme. */
export function nameIn(name: string): AssetName | NameProblem {
  if (name.startsWith('@')) return 'library';
  if (name.includes('@')) return 'version';
  if (name.startsWith('~')) return isItemIdOf('site', name.slice(1)) ? { by: 'id', id: name.slice(1) } : 'form';
  return isPath(name) ? { by: 'path', path: name } : 'form';
}

/** A name as it stands after `asset:`. */
export const textOf = (name: AssetName): string => (name.by === 'id' ? `~${name.id}` : name.path);

/** The items of one state, as references look them up. */
export class AssetIndex {
  readonly #byId: ReadonlyMap<string, CatalogItem>;
  readonly #byPath = new Map<string, CatalogItem>();

  constructor(state: Pick<CatalogState, 'items'>) {
    this.#byId = new Map(Object.entries(state.items));
    for (const item of this.#byId.values()) {
      for (const name of [item.path, ...item.aliases]) this.#byPath.set(name, item);
    }
  }

  find(name: AssetName): CatalogItem | null {
    const found = name.by === 'id' ? this.#byId.get(name.id) : this.#byPath.get(name.path);
    return found ?? null;
  }

  /** Up to three existing names nearest to an unknown path; an alias counts. */
  near(path: string): string[] {
    return nearestNames(path, this.#byPath.keys(), 3);
  }
}
