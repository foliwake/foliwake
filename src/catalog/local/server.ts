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

export interface NamesAnswer {
  names: NamedItem[];
  /** The site's limit of an image, in bytes. */
  maxBytes: number;
}

export interface AssetServer {
  /** How messages name it. */
  title: string;
  /** The link and the sign-in as one text, to compare: another one is another server. Never shown. */
  signIn: string;
  /** The first of `names`, at least one: as many as one request holds. */
  firstRequest(names: readonly string[]): readonly string[];
  /** What the names of one request mean, or an error whose message is shown. */
  resolve(names: readonly string[]): Promise<NamesAnswer>;
  /** The original of a version; OriginalUnavailable when only its file cannot be had. The caller checks its SHA-256. */
  original(version: ItemVersionRef): Promise<Buffer>;
}

/** One version of one item. */
export type ItemVersionRef = Pick<AssetFacts, 'id' | 'n' | 'version'>;

/** Where the pictures of a working folder come from; `unasked`: nobody is asked, and why. */
export type AssetLink = { kind: 'server'; server: AssetServer } | { kind: 'unasked'; why: string; fix: string };

/** Tells who answers at this moment: the link of the folder and the sign-in as they are now. */
export type AssetSource = () => Promise<AssetLink>;

export interface OwnAssetsOptions {
  catalog: AssetCatalog;
  original(version: AssetFacts['version']): Promise<Buffer>;
  maxBytes: number;
  /** Whether the names of other items may be told. */
  suggest: boolean;
}

/** The site's own catalog and storage as such a server. */
export function ownAssets({ catalog, original, maxBytes, suggest }: OwnAssetsOptions): AssetServer {
  return {
    title: 'the media catalog of this site',
    signIn: '',
    firstRequest: (names) => names,
    async resolve(names) {
      const index = new AssetIndex((await catalog.read()).state);
      const answers = names.map((name) => {
        const parsed = nameIn(name);
        const item = typeof parsed === 'string' ? null : index.find(parsed);
        const near = item === null && suggest && !name.startsWith('~') ? index.near(name) : [];
        return { name, item: item && { ...factsOf(item), size: null }, near };
      });
      return { names: answers, maxBytes };
    },
    original: ({ version }) => original(version),
  };
}
