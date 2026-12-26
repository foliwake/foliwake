// `asset:` references of one build of a working folder, for `foliwake dev` and `page check` alike
// (docs/contracts/media-catalog.md §6.2). The build asks once, for the names of all its pages, and what it is told is
// its answer: a name is checked as at a sync; without an answer every such picture is a placeholder, and the page says
// why once. Another build has another one of these: nothing is kept from an earlier build.
import { isDeepStrictEqual } from 'node:util';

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
import { ANSWER_LIVES_MS, type Answer, askFor, isSameAnswer, untold } from './question.js';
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

/** An answer, and when it was asked for. */
interface Told {
  answer: Answer;
  askedAt: number;
}

/** `early` for these names. When the files changed after it was asked for and name more, there is no answer. */
function answerFor(names: readonly string[], early: Told): Told {
  const { answer } = early;
  if (answer.kind === 'untold' || names.every((name) => answer.names.has(name))) return early;
  return { ...early, answer: untold('the pages changed meanwhile.') };
}

export class LocalAssets implements PageAssets {
  readonly #options: LocalAssetsOptions;
  /** An answer that was had before the build began (`again`). */
  readonly #early: Told | null;
  /** What the pages name, sorted, and what they are made from; null: they name nothing. */
  #names: readonly string[] = [];
  #told: Told | null = null;
  /** The server refused something it had told of: nothing it told counts any more. */
  #isLost = false;
  /** Whether each picture could be shown when its page was made: no later answer mends a placeholder in a page. */
  #isWhole = true;
  /** What the pages were given, by bound version (`<item>@<n>`). */
  readonly #given = new Map<string, LocalPicture>();

  constructor(options: LocalAssetsOptions, early: Told | null = null) {
    this.#options = options;
    this.#early = early;
  }

  /** `none`: there was no answer, or it counts no more. */
  standing(): 'present' | 'old' | 'none' {
    if (this.#told === null) return 'present';
    if (this.#isLost || this.#told.answer.kind === 'untold') return 'none';
    return this.#now() - this.#told.askedAt < ANSWER_LIVES_MS ? 'present' : 'old';
  }

  async prepare(references: readonly string[]): Promise<void> {
    const names = references.map(nameOf).flatMap((name) => (typeof name === 'string' ? [] : [textOf(name)]));
    if (names.length === 0) return;
    this.#names = [...new Set(names)].sort();
    this.#told = this.#early === null ? await this.#ask() : answerFor(this.#names, this.#early);
  }

  /**
   * Asks once more for the same names. This again when its pages would be the same: it counts anew. Else the one for
   * the next build, which has the answer already and asks nothing.
   */
  async again(): Promise<LocalAssets> {
    if (this.#told === null) return this;
    const told = await this.#ask();
    if (!this.#isWhole || !isSameAnswer(told.answer, this.#told.answer)) return new LocalAssets(this.#options, told);
    this.#told = told;
    this.#isLost = false;
    return this;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  async #ask(): Promise<Told> {
    const askedAt = this.#now();
    return { answer: await askFor(this.#options.source, this.#names, () => this.#now()), askedAt };
  }

  async resolve({ reference }: AssetPlace): Promise<AssetAnswer> {
    const name = nameOf(reference);
    if (typeof name === 'string') return badReference(reference, name);
    const answer = this.#told?.answer;
    if (answer?.kind === 'untold') return unchecked(answer.note);
    const known = answer?.names.get(textOf(name));
    if (!answer || known === undefined) throw new Error(`${reference} was not asked for before its page was made`);
    if (known.item === null) return unknownAsset(reference, known.near);
    const found = usableAsset(known.item, reference, answer.maxBytes);
    if (found.kind === 'bound') this.#give(found, reference, known.item);
    return found;
  }

  #give({ item: id, n }: BoundAsset, reference: string, item: LocalAsset): void {
    const { version, size } = item;
    this.#given.set(`${id}@${n}`, { reference, version, size, read: () => this.#read(item) });
  }

  async describe(asset: BoundAsset | UncheckedAsset, { reference }: AssetPlace): Promise<MediaDescription> {
    const { pictures = null } = this.#options;
    if (pictures === null) return UNSEEN;
    const placeholder = pictures.placeholder(reference);
    if (asset.kind === 'unchecked') return placeholder;
    const shown = await pictures.describe(this.#given.get(`${asset.item}@${asset.n}`)!);
    if (isDeepStrictEqual(shown, placeholder)) this.#isWhole = false;
    return shown;
  }

  /** The pictures that finished pages really show. */
  shownBy(pages: readonly PageResult[]): LocalPicture[] {
    const bound = pages.flatMap(({ body, assets }) => (body === null ? [] : Object.keys(assets?.versions ?? {})));
    return [...new Set(bound)].map((version) => this.#given.get(version)!);
  }

  /** The bytes, asked for as the folder is linked and signed in now. Only a lost file is about this picture alone. */
  async #read(item: LocalAsset): Promise<Buffer> {
    try {
      const link = await this.#options.source();
      if (link.kind === 'unasked') throw new Error(link.why);
      return await link.server.original(item);
    } catch (error) {
      if (!(error instanceof OriginalUnavailable)) this.#isLost = true;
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
