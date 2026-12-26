// `asset:` references of a working folder, for `foliwake dev` and `page check` alike (docs/contracts/media-catalog.md
// §6.2). A name the server tells is checked as at a sync. What it refuses or cannot be asked is never an error: the
// page shows a placeholder and says so; only without an answer it may show the picture as it was last known.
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
import { badReference, unknownAsset } from '../asset-problems.js';
import { UNSEEN } from '../page-assets.js';
import { nameOf, textOf } from '../references.js';
import { usableAsset } from '../usable.js';
import { type AssetLink, type AssetServer, type LocalAsset, ServerRefused } from './server.js';
import { AssetView, type Known } from './view.js';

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
  /** Whether the original is on this computer: bytes, not a permission to show them. */
  has(version: AssetVersion): Promise<boolean>;
  /** The picture as a page shows it; its bytes are read when a browser asks for it, or now without a size. */
  describe(picture: LocalPicture): Promise<MediaDescription>;
  placeholder(reference: string): MediaDescription;
}

export interface LocalAssets extends PageAssets {
  /** Asks the server again when its answers are old; answers how often they changed so far. */
  renewed(): Promise<number>;
  /** The picture of this original, when the present answer lets a page of this folder show it; else null. */
  pictureOf(original: Pick<AssetVersion, 'sha256' | 'ext'>): Promise<LocalPicture | null>;
}

const ASK_LATER = 'Try again when the server can be reached; the page itself is fine.';
const ASK_ACCESS = 'Sign in again, or ask for access to the site; the page itself is fine.';

const unchecked = (note: AssetNote): UncheckedAsset => ({ kind: 'unchecked', note });

const notAsked = (server: AssetServer, reference: string, why: string): UncheckedAsset =>
  unchecked({
    message: `${JSON.stringify(reference)} could not be looked up in ${server.title}: ${why}`,
    fix: ASK_LATER,
  });

const refused = (server: AssetServer, why: string): UncheckedAsset =>
  unchecked({
    message: `Pictures of the media catalog are not shown: ${server.title} refused: ${why}`,
    fix: ASK_ACCESS,
  });

const asOf = (server: AssetServer, at: string, why: string): AssetNote => ({
  message: `The pictures of the media catalog are shown as of ${at}: ${server.title} could not be asked (${why})`,
  fix: ASK_LATER,
});

type Shown = Extract<Known, { kind: 'item' | 'earlier' }>;

/** The item of an answer, the site's limit then, and what to say of an answer that is not the server's of now. */
const itemOf = (known: Shown) =>
  known.kind === 'item' ? known : { item: known.answer.item, maxBytes: known.answer.maxBytes };

class LinkedAssets implements LocalAssets {
  readonly #view: AssetView;
  readonly #server: AssetServer;
  readonly #pictures: LocalPictures | null;

  constructor(server: AssetServer, pictures: LocalPictures | null, now?: () => number) {
    this.#server = server;
    this.#pictures = pictures;
    this.#view = new AssetView(server, now);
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
    const known = await this.#view.lookUp(textOf(name));
    if (known.kind === 'silent') return notAsked(this.#server, reference, known.why);
    if (known.kind === 'refused') return refused(this.#server, known.why);
    if (known.kind === 'unknown') return unknownAsset(reference, known.near);
    return this.#usable(reference, known);
  }

  async #usable(reference: string, known: Shown): Promise<AssetAnswer> {
    const { item, maxBytes } = itemOf(known);
    const found = usableAsset(item, reference, maxBytes);
    if (found.kind === 'problem' || known.kind === 'item') return found;
    const isHere = this.#pictures === null || (await this.#pictures.has(item.version));
    if (!isHere) return notAsked(this.#server, reference, known.why);
    return { ...found, note: asOf(this.#server, known.answer.at, known.why) };
  }

  async describe(asset: BoundAsset | UncheckedAsset, { reference }: AssetPlace): Promise<MediaDescription> {
    if (this.#pictures === null) return UNSEEN;
    const picture = asset.kind === 'bound' ? this.#shown(asset.version) : null;
    return picture === null ? this.#pictures.placeholder(reference) : this.#pictures.describe(picture);
  }

  async pictureOf(original: Pick<AssetVersion, 'sha256' | 'ext'>): Promise<LocalPicture | null> {
    await this.#view.renew();
    return this.#shown(original);
  }

  /** The one place that decides whether an original may be shown: a name of this folder means it now. */
  #shown({ sha256, ext }: Pick<AssetVersion, 'sha256' | 'ext'>): LocalPicture | null {
    for (const { name, known } of this.#view.shown()) {
      const { item, maxBytes } = itemOf(known);
      const reference = `${ASSET_SCHEME}${name}`;
      const { version, size } = item;
      if (version.sha256 !== sha256 || version.ext !== ext) continue;
      if (usableAsset(item, reference, maxBytes).kind === 'problem') continue;
      return { reference, version, size, read: () => this.#read(name, item) };
    }
    return null;
  }

  async #read(name: string, item: LocalAsset): Promise<Buffer> {
    try {
      return await this.#server.original(item);
    } catch (error) {
      if (error instanceof ServerRefused) await this.#view.refused(name, error);
      throw error;
    }
  }
}

/** Nobody is asked: a folder that is not linked, or a computer that is not signed in. */
function unaskedAssets(note: AssetNote, pictures: LocalPictures | null): LocalAssets {
  return {
    renewed: async () => 0,
    pictureOf: async () => null,
    resolve: async ({ reference }) => {
      const name = nameOf(reference);
      return typeof name === 'string' ? badReference(reference, name) : unchecked(note);
    },
    describe: async (_asset, { reference }) => pictures?.placeholder(reference) ?? UNSEEN,
  };
}

export interface LocalAssetsOptions {
  link: AssetLink;
  /** Null: nothing is shown, only checked. */
  pictures?: LocalPictures | null;
  now?: () => number;
}

export function localAssets({ link, pictures = null, now }: LocalAssetsOptions): LocalAssets {
  if (link.kind === 'server') return new LinkedAssets(link.server, pictures, now);
  return unaskedAssets({ message: link.why, fix: link.fix }, pictures);
}
