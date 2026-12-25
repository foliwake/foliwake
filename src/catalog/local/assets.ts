// `asset:` references of a working folder, for `foliwake dev` and `page check` alike (docs/contracts/media-catalog.md
// §6.2). A name the server answers about is checked as at a sync. What cannot be asked is never an error: the page
// shows a placeholder, or the picture as it was last known, and says so once.
import type {
  AssetAnswer,
  AssetNote,
  AssetPlace,
  AssetVersion,
  BoundAsset,
  PageAssets,
  UncheckedAsset,
} from '../../content/page-assets.js';
import type { MediaDescription } from '../../media/index.js';
import { boundTo } from '../asset-facts.js';
import { badReference, notAPicture, unknownAsset } from '../asset-problems.js';
import { UNSEEN } from '../page-assets.js';
import { nameOf } from '../references.js';
import type { AssetLink, AssetServer, LocalAsset } from './server.js';
import { AssetView, type Known } from './view.js';

/** A picture to show: its version, its size when known, and how its bytes are had when they are not here. */
export interface LocalPicture {
  reference: string;
  version: AssetVersion;
  size: LocalAsset['size'];
  read: () => Promise<Buffer>;
}

/** The pictures as `foliwake dev` shows them; `page check` shows none. */
export interface LocalPictures {
  /** Whether the original is on this computer. */
  has(version: AssetVersion): Promise<boolean>;
  /** The picture as a page shows it; its bytes are read when a browser asks for it, or now without a size. */
  describe(picture: LocalPicture): Promise<MediaDescription>;
  placeholder(reference: string): MediaDescription;
}

export interface LocalAssets extends PageAssets {
  /** Asks the server again when its answers are old; answers how often they changed so far. */
  renewed(): Promise<number>;
}

const ASK_LATER = 'Try again when the server can be reached; the page itself is fine.';

const unchecked = (note: AssetNote): UncheckedAsset => ({ kind: 'unchecked', note });

const notAsked = (server: AssetServer, reference: string, why: string): UncheckedAsset =>
  unchecked({
    message: `${JSON.stringify(reference)} could not be looked up in ${server.title}: ${why}`,
    fix: ASK_LATER,
  });

const asOf = (server: AssetServer, at: string, why: string): AssetNote => ({
  message: `The pictures of the media catalog are shown as of ${at}: ${server.title} could not be asked (${why})`,
  fix: ASK_LATER,
});

/** A bound version that keeps the size of its picture for `describe`. */
type LocalBound = BoundAsset & { size: LocalAsset['size'] };

const boundWith = (item: LocalAsset): LocalBound => ({ ...boundTo(item), size: item.size });

class LinkedAssets implements LocalAssets {
  readonly #view: AssetView;
  readonly #server: AssetServer;
  readonly #pictures: LocalPictures | null;

  constructor(server: AssetServer, contentRoot: string, pictures: LocalPictures | null, now?: () => number) {
    this.#server = server;
    this.#pictures = pictures;
    this.#view = new AssetView(server, contentRoot, now);
  }

  async renewed(): Promise<number> {
    await this.#view.renew();
    return this.#view.generation;
  }

  async resolve({ reference }: AssetPlace): Promise<AssetAnswer> {
    const name = nameOf(reference);
    if (typeof name === 'string') return badReference(reference, name);
    const known = await this.#view.lookUp(name.by === 'id' ? `~${name.id}` : name.path);
    if (known.kind === 'nothing') return notAsked(this.#server, reference, known.why);
    if (known.kind === 'earlier') return this.#earlier(reference, known);
    const { item, near } = known;
    if (item === null) return unknownAsset(reference, near);
    return item.version.kind === 'image' ? boundWith(item) : notAPicture(reference, item.version.kind);
  }

  /** The item as the server last told it, when its picture is here too; else a placeholder. */
  async #earlier(reference: string, { answer, why }: Extract<Known, { kind: 'earlier' }>): Promise<AssetAnswer> {
    const { item, at } = answer;
    const isHere = this.#pictures === null || (await this.#pictures.has(item.version));
    if (!isHere) return notAsked(this.#server, reference, why);
    return { ...boundWith(item), note: asOf(this.#server, at, why) };
  }

  async describe(asset: BoundAsset | UncheckedAsset, { reference }: AssetPlace): Promise<MediaDescription> {
    if (this.#pictures === null) return UNSEEN;
    if (asset.kind === 'unchecked') return this.#pictures.placeholder(reference);
    const { item: id, n, version, size } = asset as LocalBound; // every bound version of this resolver is one
    return this.#pictures.describe({
      reference,
      version,
      size,
      read: () => this.#server.original({ id, n, version }),
    });
  }
}

/** Nobody is asked: a folder that is not linked, or a computer that is not signed in. */
function unaskedAssets(note: AssetNote, pictures: LocalPictures | null): LocalAssets {
  return {
    renewed: async () => 0,
    resolve: async ({ reference }) => {
      const name = nameOf(reference);
      return typeof name === 'string' ? badReference(reference, name) : unchecked(note);
    },
    describe: async (_asset, { reference }) => pictures?.placeholder(reference) ?? UNSEEN,
  };
}

export interface LocalAssetsOptions {
  link: AssetLink;
  contentRoot: string;
  /** Null: nothing is shown, only checked. */
  pictures?: LocalPictures | null;
  now?: () => number;
}

export function localAssets({ link, contentRoot, pictures = null, now }: LocalAssetsOptions): LocalAssets {
  if (link.kind === 'server') return new LinkedAssets(link.server, contentRoot, pictures, now);
  return unaskedAssets({ message: link.why, fix: link.fix }, pictures);
}
