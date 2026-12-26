// `asset:` references of one build of a working folder, for `foliwake dev` and `page check` alike
// (docs/contracts/media-catalog.md §6.2). The build asks once, for the names of all its pages, and what it is told is
// its answer: a name is checked as at a sync; without an answer every such picture is a placeholder, and the page says
// why once. Another build has another one of these: nothing is kept from an earlier build.
import type {
  AssetAnswer,
  AssetNote,
  AssetPlace,
  AssetVersion,
  BoundAsset,
  PageAssets,
  UncheckedAsset,
} from '../../content/page-assets.js';
import type { PageResult } from '../../content/page.js';
import type { MediaDescription } from '../../media/index.js';
import { OriginalUnavailable } from '../asset-objects.js';
import { badReference, unknownAsset } from '../asset-problems.js';
import { UNSEEN } from '../page-assets.js';
import { nameOf, textOf } from '../references.js';
import { usableAsset } from '../usable.js';
import { ANSWER_LIVES_MS, type Answer, askFor } from './question.js';
import type { AssetSource, LocalAsset } from './server.js';

/** A picture a page shows, and how its bytes are had when they are not here. */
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

const unchecked = (note: AssetNote): UncheckedAsset => ({ kind: 'unchecked', note });

export interface LocalAssetsOptions {
  /** Who answers now: asked before every request, so a link or a sign-in that changed counts at once. */
  source: AssetSource;
  /** Null: nothing is shown, only checked. */
  pictures?: LocalPictures | null;
  now?: () => number;
}

export class LocalAssets implements PageAssets {
  readonly #source: AssetSource;
  readonly #pictures: LocalPictures | null;
  readonly #now: () => number;
  /** Null: the pages of the build name nothing. */
  #answer: Answer | null = null;
  #askedAt = 0;
  /** What the pages were given, by bound version (`<item>@<n>`). */
  readonly #given = new Map<string, LocalPicture>();

  constructor({ source, pictures = null, now = Date.now }: LocalAssetsOptions) {
    this.#source = source;
    this.#pictures = pictures;
    this.#now = now;
  }

  /** `none`: there was no answer, or the server refused what it had told of. */
  standing(): 'present' | 'old' | 'none' {
    if (this.#answer === null) return 'present';
    if (this.#answer.kind === 'untold') return 'none';
    return this.#now() - this.#askedAt < ANSWER_LIVES_MS ? 'present' : 'old';
  }

  async prepare(references: readonly string[]): Promise<void> {
    const names = references.map(nameOf).flatMap((name) => (typeof name === 'string' ? [] : [textOf(name)]));
    if (names.length === 0) return;
    this.#askedAt = this.#now();
    this.#answer = await askFor(this.#source, [...new Set(names)].sort(), this.#now);
  }

  async resolve({ reference }: AssetPlace): Promise<AssetAnswer> {
    const name = nameOf(reference);
    if (typeof name === 'string') return badReference(reference, name);
    if (this.#answer?.kind === 'untold') return unchecked(this.#answer.note);
    const known = this.#answer?.names.get(textOf(name));
    if (!this.#answer || known === undefined)
      throw new Error(`${reference} was not asked for before its page was made`);
    if (known.item === null) return unknownAsset(reference, known.near);
    const found = usableAsset(known.item, reference, this.#answer.maxBytes);
    if (found.kind === 'bound') this.#give(found, reference, known.item);
    return found;
  }

  #give({ item: id, n }: BoundAsset, reference: string, item: LocalAsset): void {
    const { version, size } = item;
    this.#given.set(`${id}@${n}`, { reference, version, size, read: () => this.#read(item) });
  }

  async describe(asset: BoundAsset | UncheckedAsset, { reference }: AssetPlace): Promise<MediaDescription> {
    if (this.#pictures === null) return UNSEEN;
    if (asset.kind === 'unchecked') return this.#pictures.placeholder(reference);
    return this.#pictures.describe(this.#given.get(`${asset.item}@${asset.n}`)!);
  }

  /** The pictures that finished pages really show. */
  shownBy(pages: readonly PageResult[]): LocalPicture[] {
    const bound = pages.flatMap(({ body, assets }) => (body === null ? [] : Object.keys(assets?.versions ?? {})));
    return [...new Set(bound)].map((version) => this.#given.get(version)!);
  }

  /** The bytes, asked for as the folder is linked and signed in now. Only a lost file is about this picture alone. */
  async #read(item: LocalAsset): Promise<Buffer> {
    try {
      const link = await this.#source();
      if (link.kind === 'unasked') throw new Error(link.why);
      return await link.server.original(item);
    } catch (error) {
      if (!(error instanceof OriginalUnavailable)) this.#drop();
      throw error;
    }
  }

  /** The server refused what it had told of: nothing it told counts any more. */
  #drop(): void {
    const message = 'Pictures of the media catalog are not shown: the server did not give one of them.';
    this.#answer = { kind: 'untold', note: { message, fix: 'Load the page again.' } };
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
