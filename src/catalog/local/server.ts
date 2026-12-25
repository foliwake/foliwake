// Who answers about the items a working folder names (docs/contracts/media-catalog.md §6.2): the site's own catalog,
// where its storage is at hand, or the server the folder is linked to. `foliwake dev` and `page check` ask through this
// one interface.
import { type AssetFacts, factsOf } from '../asset-facts.js';
import type { AssetCatalog } from '../page-assets.js';
import { AssetIndex, nameIn } from '../references.js';

/** An item, with the size of its current picture as it is shown; null when nobody knows it without its bytes. */
export type LocalAsset = AssetFacts & { size: { width: number; height: number } | null };

/** What one name (a path, a former path, `~<id>`) means now. */
export interface NamedItem {
  name: string;
  item: LocalAsset | null;
  /** For an unknown path: the nearest existing names the caller may see. */
  near: string[];
}

export interface AssetServer {
  /** How messages name it. */
  title: string;
  /** Where answers are remembered for work without it: `<origin>/<site>`; null: they are not. */
  memory: { origin: string; site: string } | null;
  resolve(names: readonly string[]): Promise<NamedItem[]>;
  /** The original of a version; its SHA-256 is checked by the caller. */
  original(version: ItemVersionRef): Promise<Buffer>;
}

/** One version of one item. */
export type ItemVersionRef = Pick<AssetFacts, 'id' | 'n' | 'version'>;

/** Where the pictures of a working folder come from; `unasked`: nobody is asked, and why. */
export type AssetLink = { kind: 'server'; server: AssetServer } | { kind: 'unasked'; why: string; fix: string };

/** The site's own catalog and storage as such a server. `suggest`: whether the names of other items may be told. */
export function ownAssets(
  catalog: AssetCatalog,
  original: (version: AssetFacts['version']) => Promise<Buffer>,
  suggest: boolean,
): AssetServer {
  return {
    title: 'the media catalog of this site',
    memory: null,
    async resolve(names) {
      const index = new AssetIndex((await catalog.read()).state);
      return names.map((name) => {
        const parsed = nameIn(name);
        const item = typeof parsed === 'string' ? null : index.find(parsed);
        const near = item === null && suggest && !name.startsWith('~') ? index.near(name) : [];
        return { name, item: item && { ...factsOf(item), size: null }, near };
      });
    },
    original: ({ version }) => original(version),
  };
}
