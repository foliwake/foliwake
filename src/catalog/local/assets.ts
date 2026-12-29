// `asset:` references of one build of a working folder, for `foliwake dev` and `page check` alike
// (docs/contracts/media-catalog.md §6.2). The build asks once, for the names of all its pages, and what it is told is
// its answer: a name is checked as at a sync; without an answer every such picture is a placeholder, and the page says
// why once. Another build has another one of these: nothing is kept from an earlier build.
//
// `foliwake dev` also brings the author's drafts (§6.3): a name with a draft is shown from its file, with an answer and
// without one. A draft never becomes a bound version, so nothing of a page says it was there.
import { isDeepStrictEqual } from 'node:util';

import type {
  AssetAnswer,
  AssetNote,
  AssetPlace,
  AssetUseKind,
  AssetVersion,
  BoundAsset,
  DraftAsset,
  PageAssets,
  ShownAsset,
  UncheckedAsset,
} from '../../content/page-assets.js';
import type { PageResult } from '../../content/page.js';
import type { MediaDescription } from '../../media/index.js';
import { OriginalUnavailable } from '../asset-objects.js';
import { altIn } from '../asset-facts.js';
import { badDraft, badReference, unknownAsset } from '../asset-problems.js';
import type { Reading } from '../original-stream.js';
import { UNSEEN } from '../page-assets.js';
import { nameOf, textOf } from '../references.js';
import { usableAsset } from '../usable.js';
import { type JudgedDraft, judged } from './draft-state.js';
import type { Draft, DraftPicture, DraftSource } from './drafts.js';
import { ANSWER_LIVES_MS, type Answer, askFor, isSameAnswer, untold } from './question.js';
import type { AssetServer, AssetSource, LocalAsset } from './server.js';

/** A picture a page shows, and how its bytes are had when they are not here. */
export interface LocalPicture {
  reference: string;
  version: AssetVersion;
  /** Null: known only from the bytes. */
  size: LocalAsset['size'];
  read: () => Promise<Buffer>;
  /** The name it is a draft of: no answer of a server allows or forbids it, and it is kept nowhere. Null: no draft. */
  draft: string | null;
}

/** A file a page links, and how its bytes are had when they are not here. */
export interface LocalFile {
  /** The name of its item now, for messages and commands. */
  name: string;
  version: AssetVersion;
  /** Its bytes in pieces; whoever reads them checks the size and the SHA-256. */
  pieces: (reading: Reading) => Promise<AsyncGenerator<Uint8Array>>;
  /** How many of them are in memory at once meanwhile; 0: a few pieces. */
  held: () => Promise<number>;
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
  /** The drafts of the project, for `foliwake dev`; absent: they count nowhere. */
  drafts?: DraftSource | null;
  /** Where links lead that somebody follows here; absent: the address each file is published at. */
  linkAddress?: ((version: AssetVersion) => string) | undefined;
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

/** A draft a page names, and the pages that do, by their files. */
export interface DraftUse extends JudgedDraft {
  sources: ReadonlySet<string>;
}

const pictureOfDraft = (name: string, { version, size, read }: DraftPicture): LocalPicture => ({
  reference: `asset:${name}`,
  ...{ version, size, read, draft: name },
});

const draftAsset = ({ name, item }: JudgedDraft): DraftAsset => ({
  kind: 'draft',
  name,
  alt: (language) => (item ? altIn(item.alt, language) : item),
});

const finishedOf = (pages: readonly PageResult[]) => pages.filter(({ body }) => body !== null);

/** The versions that pages bind for one kind of place, as `<item>@<n>`. */
function boundOn(pages: readonly PageResult[], place: AssetUseKind): Set<string> {
  const uses = pages.flatMap(({ assets }) => assets?.uses ?? []);
  return new Set(uses.filter(({ use }) => use === place).map(({ to }) => to));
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
  /** The pictures the pages were given, by bound version (`<item>@<n>`). */
  readonly #given = new Map<string, LocalPicture>();
  /** The files the pages were given for their links, by bound version. */
  readonly #linked = new Map<string, LocalFile>();
  /** The drafts of the names, each with the pages it is on. */
  #drafts: ReadonlyMap<string, JudgedDraft & { sources: Set<string> }> = new Map();

  constructor(options: LocalAssetsOptions, early: Told | null = null) {
    this.#options = options;
    this.#early = early;
  }

  /**
   * What the answer is worth now. `none`: there was no answer, or it counts no more. `old`: it has to be asked for
   * again, for its time is over or the folder has another server, site or sign-in now.
   */
  async standing(): Promise<'present' | 'old' | 'none'> {
    if (this.#told === null) return 'present';
    if (this.#isLost || this.#told.answer.kind === 'untold') return 'none';
    if (this.#now() - this.#told.askedAt >= ANSWER_LIVES_MS) return 'old';
    return (await this.#answerer()) === null ? 'old' : 'present';
  }

  /** The server of the folder as it is now, when it is the one that gave the answer; else null. */
  async #answerer(): Promise<AssetServer | null> {
    const answer = this.#told?.answer;
    const link = await this.#options.source().catch(() => null);
    if (answer?.kind !== 'told' || link?.kind !== 'server') return null;
    return link.server.signIn === answer.signIn ? link.server : null;
  }

  async prepare(references: readonly string[]): Promise<void> {
    const names = references.map(nameOf).flatMap((name) => (typeof name === 'string' ? [] : [textOf(name)]));
    if (names.length === 0) return;
    this.#names = [...new Set(names)].sort();
    const paths = this.#names.filter((name) => !name.startsWith('~')); // an id is an item of the catalog, never a draft
    const drafts = (await this.#options.drafts?.read(paths)) ?? new Map<string, Draft>();
    const told = this.#early === null ? await this.#ask(drafts.size > 0) : answerFor(this.#names, this.#early);
    this.#told = told;
    this.#drafts = new Map(
      [...drafts].map(([name, draft]) => [name, { ...judged(name, draft, told.answer), sources: new Set() }]),
    );
  }

  /** What the build was told of the names on its pages, or why nothing; null: they name nothing to ask about. */
  answer(): Answer | null {
    return this.#told?.answer ?? null;
  }

  /**
   * Asks once more for the same names. This again when its pages would be the same: it counts anew. Else the one for
   * the next build, which has the answer already and asks nothing.
   */
  async again(): Promise<LocalAssets> {
    if (this.#told === null) return this;
    const told = await this.#ask(this.#drafts.size > 0);
    if (!this.#isWhole || !isSameAnswer(told.answer, this.#told.answer)) return new LocalAssets(this.#options, told);
    this.#told = told;
    this.#isLost = false;
    return this;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** `versions`: a draft is compared with them. */
  async #ask(versions: boolean): Promise<Told> {
    const askedAt = this.#now();
    const question = { names: this.#names, versions };
    return { answer: await askFor(this.#options.source, question, () => this.#now()), askedAt };
  }

  async resolve({ reference, use, source }: AssetPlace): Promise<AssetAnswer> {
    const name = nameOf(reference);
    if (typeof name === 'string') return badReference(reference, name);
    const draft = use === 'file' ? undefined : this.#drafts.get(textOf(name)); // drafts are of pictures only
    draft?.sources.add(source);
    if (draft?.state === 'invalid') return badDraft(draft.says, draft.fix!);
    if (draft?.shows) return draftAsset(draft);
    const answer = this.#told?.answer;
    if (answer?.kind === 'untold') return unchecked(answer.note);
    const known = answer?.names.get(textOf(name));
    if (!answer || known === undefined) throw new Error(`${reference} was not asked for before its page was made`);
    const near = use === 'file' ? [] : known.near; // a server tells the names of pictures only
    if (known.item === null) return unknownAsset(reference, near);
    const found = usableAsset(known.item, { reference, use, maxBytes: answer.maxBytes });
    if (found.kind !== 'bound') return found;
    if (use === 'file') return this.#link(found, known.item);
    this.#give(found, reference, known.item);
    return found;
  }

  #link(asset: BoundAsset, item: LocalAsset): BoundAsset {
    const { item: id, n } = asset;
    const pieces = (reading: Reading) => this.#ofServer((server) => server.pieces(item, reading));
    const held = () => this.#ofServer((server) => server.held(item));
    this.#linked.set(`${id}@${n}`, { name: item.path, version: item.version, pieces, held });
    const address = this.#options.linkAddress?.(item.version);
    return address === undefined ? asset : { ...asset, address };
  }

  #give({ item: id, n }: BoundAsset, reference: string, item: LocalAsset): void {
    const { version, size } = item;
    const read = () => this.#ofServer((server) => server.original(item));
    this.#given.set(`${id}@${n}`, { reference, version, size, read, draft: null });
  }

  async describe(asset: ShownAsset, { reference }: AssetPlace): Promise<MediaDescription> {
    const { pictures = null } = this.#options;
    if (pictures === null) return UNSEEN;
    if (asset.kind === 'draft') return pictures.describe(this.#draftPicture(asset.name)!);
    const placeholder = pictures.placeholder(reference);
    if (asset.kind === 'unchecked') return placeholder;
    const shown = await pictures.describe(this.#given.get(`${asset.item}@${asset.n}`)!);
    if (isDeepStrictEqual(shown, placeholder)) this.#isWhole = false;
    return shown;
  }

  /** The picture a page shows for a name with a draft; null: not the draft's. */
  #draftPicture(name: string): LocalPicture | null {
    const shows = this.#drafts.get(name)?.shows ?? null;
    return shows && pictureOfDraft(name, shows);
  }

  /** The pictures that finished pages really show. */
  shownBy(pages: readonly PageResult[]): LocalPicture[] {
    const finished = finishedOf(pages);
    const bound = boundOn(finished, 'image');
    const sources = new Set(finished.map(({ source }) => source));
    const used = this.draftsInUse().filter((draft) => [...draft.sources].some((source) => sources.has(source)));
    const drafts = used.map(({ name }) => this.#draftPicture(name)).filter((picture) => picture !== null);
    return [...[...bound].map((version) => this.#given.get(version)!), ...drafts];
  }

  /** The files that finished pages really link. */
  linkedBy(pages: readonly PageResult[]): LocalFile[] {
    return [...boundOn(finishedOf(pages), 'file')].map((version) => this.#linked.get(version)!);
  }

  /** The drafts of the names on pages, whatever their state, by name. */
  draftsInUse(): DraftUse[] {
    return [...this.#drafts.values()].filter(({ sources }) => sources.size > 0);
  }

  /** What the server whose items these are gives of a file. Only a lost file is about this item alone. */
  async #ofServer<T>(ask: (server: AssetServer) => Promise<T>): Promise<T> {
    const told = this.#told;
    const server = await this.#answerer();
    // The answer is old, which its standing tells everybody who asks.
    if (server === null) throw new Error('the folder has another link or sign-in now');
    try {
      return await ask(server);
    } catch (error) {
      if (!(error instanceof OriginalUnavailable) && (await this.#isStill(told))) this.#isLost = true;
      throw error;
    }
  }

  /** Whether `told` is the answer that counts, of the server and sign-in of now: another one says nothing. */
  async #isStill(told: Told | null): Promise<boolean> {
    return (await this.#answerer()) !== null && this.#told === told;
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
