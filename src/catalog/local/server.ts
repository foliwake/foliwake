// Who answers about the items a working folder names (docs/contracts/media-catalog.md §6.2): the site's own catalog,
// where its storage is at hand, or the server the folder is linked to. `foliwake dev` and `page check` ask through this
// one interface.
import { type AssetFacts, type VersionFile, factsOf, historyOf } from '../asset-facts.js';
import type { CatalogItem } from '../journal/types.js';
import type { Reading } from '../original-stream.js';
import type { AssetCatalog } from '../page-assets.js';
import { AssetIndex, nameIn } from '../references.js';

/** An item as its server tells it. */
export type LocalAsset = AssetFacts & {
  /** The size of its current picture as it is shown; null when nobody knows it without its bytes. */
  size: { width: number; height: number } | null;
  /** The files of its versions; absent: not asked for, or the server is older than the question. */
  versions?: readonly VersionFile[] | undefined;
  /** False: it has earlier versions that are not told. */
  versionsComplete?: boolean | undefined;
};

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

/** A server older than the question for versions refused it: the same is asked again without them. */
export class VersionsUnknown extends Error {}

export interface AssetServer {
  /** How messages name it. */
  title: string;
  of: ItemsOf;
  /** The link and the sign-in as one text, to compare: another one is another server. Never shown. */
  signIn: string;
  /** The first of `names`, at least one: as many as one request holds. */
  firstRequest(names: readonly string[]): readonly string[];
  /** What the names of one request mean, or an error whose message is shown. `versions`: with each item's versions, or VersionsUnknown. */
  resolve(names: readonly string[], ask: { versions: boolean }): Promise<NamesAnswer>;
  /** The original of a version; OriginalUnavailable when only its file cannot be had. The caller checks its SHA-256. */
  original(version: ItemVersionRef): Promise<Buffer>;
  /**
   * The file of a version in pieces, whatever its size, for as long as somebody reads them. Fails as `original` does;
   * one that ends early fails with OriginalUnavailable. The caller checks its size and its SHA-256.
   */
  pieces(version: ItemVersionRef, reading: Reading): Promise<AsyncGenerator<Uint8Array>>;
  /** How many bytes of the file this process holds in memory at once while `pieces` gives them; 0: a few pieces. */
  held(version: ItemVersionRef): Promise<number>;
}

/** One version of one item. */
export type ItemVersionRef = Pick<AssetFacts, 'id' | 'n' | 'version'>;

/** Whose items are told: the site, and the address of its server; null: its catalog is read here. */
export interface ItemsOf {
  site: string;
  origin: string | null;
}

/**
 * Where the pictures of a working folder come from; `unasked`: nobody is asked, and why. `of`: whose items they are,
 * also when nobody can be asked; absent: the folder does not say.
 */
export type AssetLink =
  { kind: 'server'; server: AssetServer } | { kind: 'unasked'; why: string; fix: string; of?: ItemsOf };

/** Tells who answers at this moment: the link of the folder and the sign-in as they are now. */
export type AssetSource = () => Promise<AssetLink>;

export interface OwnAssetsOptions {
  site: string;
  catalog: AssetCatalog;
  original(version: AssetFacts['version']): Promise<Buffer>;
  pieces(version: AssetFacts['version'], reading: Reading): Promise<AsyncGenerator<Uint8Array>>;
  held(version: AssetFacts['version']): Promise<number>;
  maxBytes: number;
  /** Whether the names of other items may be told. */
  suggest: boolean;
}

/** An item of the state as an answer has it. */
function toldItem(item: CatalogItem, withVersions: boolean): LocalAsset {
  return { ...factsOf(item), size: null, ...(withVersions ? historyOf(item) : {}) };
}

/** The site's own catalog and storage as such a server. */
export function ownAssets({ site, catalog, original, pieces, held, maxBytes, suggest }: OwnAssetsOptions): AssetServer {
  return {
    title: 'the media catalog of this site',
    of: { site, origin: null },
    signIn: '',
    firstRequest: (names) => names,
    async resolve(names, { versions }) {
      const index = new AssetIndex((await catalog.read()).state);
      const answers = names.map((name) => {
        const parsed = nameIn(name);
        const item = typeof parsed === 'string' ? null : index.find(parsed);
        const near = item === null && suggest && !name.startsWith('~') ? index.near(name) : [];
        return { name, item: item && toldItem(item, versions), near };
      });
      return { names: answers, maxBytes };
    },
    original: ({ version }) => original(version),
    pieces: ({ version }, reading) => pieces(version, reading),
    held: ({ version }) => held(version),
  };
}
