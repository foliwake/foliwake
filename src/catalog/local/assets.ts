// `asset:` references of a working folder, for `foliwake dev` and `page check` alike (docs/contracts/media-catalog.md
// §6.2). A name the server tells is checked as at a sync. Without an answer nothing is an error: every such picture is
// a placeholder, and the page says why once.
import type {
  AssetAnswer,
  AssetNote,
  AssetPlace,
  AssetVersion,
  BoundAsset,
  PageAssets,
  UncheckedAsset,
} from '../../content/page-assets.js';
import { ASSET_SCHEME } from '../../content/page-assets.js';
import type { MediaDescription } from '../../media/index.js';
import { OriginalUnavailable } from '../asset-objects.js';
import { badReference, unknownAsset } from '../asset-problems.js';
import { UNSEEN } from '../page-assets.js';
import { nameOf, textOf } from '../references.js';
import { usableAsset } from '../usable.js';
import type { AssetSource, LocalAsset } from './server.js';
import { AssetView } from './view.js';

/** A picture the present answer lets a page show, and how its bytes are had when they are not here. */
export interface LocalPicture {
  reference: string;
  version: AssetVersion;
  /** Null: known only from the bytes. */
  size: LocalAsset['size'];
  read: () => Promise<Buffer>;
}

/** The pictures as `foliwake dev` shows them; `page check` shows none. */
export interface LocalPictures {
  /** The picture as a page shows it; its bytes are read when a browser asks for it, or now without a size. */
  describe(picture: LocalPicture): Promise<MediaDescription>;
  placeholder(reference: string): MediaDescription;
}

export interface LocalAssets extends PageAssets {
  /** Asks the server again when its answer is old or missing; answers how often it changed so far. */
  renewed(): Promise<number>;
  /** The picture of this original, when the present answer lets a page of this folder show it; else null. */
  pictureOf(original: Pick<AssetVersion, 'sha256' | 'ext'>): Promise<LocalPicture | null>;
}

const unchecked = (note: AssetNote): UncheckedAsset => ({ kind: 'unchecked', note });

/** A page changed between the reading of all names and its own turn. */
const NOT_ASKED = unchecked({
  message: 'Pictures of the media catalog are not shown: the page changed while it was read.',
  fix: 'Load the page again.',
});

type LocalBound = BoundAsset & { picture: LocalPicture };

class LinkedAssets implements LocalAssets {
  readonly #view: AssetView;

  constructor(
    readonly source: AssetSource,
    readonly pictures: LocalPictures | null,
    now?: () => number,
  ) {
    this.#view = new AssetView(source, now);
  }

  async renewed(): Promise<number> {
    await this.#view.renew();
    return this.#view.generation;
  }

  async prepare(references: readonly string[]): Promise<void> {
    const names = references.map(nameOf).flatMap((name) => (typeof name === 'string' ? [] : [textOf(name)]));
    await this.#view.prepare(names);
  }

  async resolve({ reference }: AssetPlace): Promise<AssetAnswer> {
    const name = nameOf(reference);
    if (typeof name === 'string') return badReference(reference, name);
    const { standing } = this.#view;
    if (standing?.kind === 'untold') return unchecked(standing.note);
    const known = standing?.names.get(textOf(name));
    if (standing === null || known === undefined) return NOT_ASKED;
    if (known.item === null) return unknownAsset(reference, known.near);
    const found = usableAsset(known.item, reference, standing.maxBytes);
    return found.kind === 'bound' ? this.#bound(found, reference, known.item) : found;
  }

  #bound(bound: BoundAsset, reference: string, item: LocalAsset): LocalBound {
    return { ...bound, picture: this.#picture(reference, item) };
  }

  async describe(asset: BoundAsset | UncheckedAsset, { reference }: AssetPlace): Promise<MediaDescription> {
    if (this.pictures === null) return UNSEEN;
    if (asset.kind === 'unchecked') return this.pictures.placeholder(reference);
    return this.pictures.describe((asset as LocalBound).picture);
  }

  async pictureOf({ sha256, ext }: Pick<AssetVersion, 'sha256' | 'ext'>): Promise<LocalPicture | null> {
    // Without an answer the next page asks again, not each of its pictures.
    if (this.#view.standing?.kind === 'told') await this.#view.renew();
    const { standing } = this.#view;
    if (standing?.kind !== 'told') return null;
    for (const { name, item } of standing.names.values()) {
      if (item?.version.sha256 !== sha256 || item.version.ext !== ext) continue;
      const reference = `${ASSET_SCHEME}${name}`;
      if (usableAsset(item, reference, standing.maxBytes).kind === 'bound') return this.#picture(reference, item);
    }
    return null;
  }

  #picture(reference: string, item: LocalAsset): LocalPicture {
    return { reference, version: item.version, size: item.size, read: () => this.#read(item) };
  }

  /** The bytes, asked for as the folder is linked and signed in now. Only a lost file is about this picture alone. */
  async #read(item: LocalAsset): Promise<Buffer> {
    try {
      const link = await this.source();
      if (link.kind === 'unasked') throw new Error(link.why);
      return await link.server.original(item);
    } catch (error) {
      if (!(error instanceof OriginalUnavailable)) this.#view.drop(error);
      throw error;
    }
  }
}

/** References of a page nobody is asked about: each is a placeholder, and the page says why once. */
export function unaskedAssets(note: AssetNote): PageAssets {
  return {
    resolve: async ({ reference }) => {
      const name = nameOf(reference);
      return typeof name === 'string' ? badReference(reference, name) : unchecked(note);
    },
    describe: async () => UNSEEN,
  };
}

export interface LocalAssetsOptions {
  /** Who answers now: asked before every question, so a link or a sign-in that changed counts at once. */
  source: AssetSource;
  /** Null: nothing is shown, only checked. */
  pictures?: LocalPictures | null;
  now?: () => number;
}

export const localAssets = ({ source, pictures = null, now }: LocalAssetsOptions): LocalAssets =>
  new LinkedAssets(source, pictures, now);
