// What a working folder knows about the items its pages name: one answer for all names of its present pages, kept in
// this process only. It is replaced as a whole. Whatever fails on the way leaves no answer, never an older one.
import type { AssetNote } from '../../content/page-assets.js';
import type { AssetServer, AssetSource, NamedItem } from './server.js';

/** How long an answer is taken as it is: a change of an item is seen at the first request after this time. */
export const ANSWER_LIVES_MS = 30_000;

export type Standing =
  | { kind: 'told'; names: ReadonlyMap<string, NamedItem>; maxBytes: number }
  | { kind: 'untold'; note: AssetNote };

const ASK_LATER = 'Load the page again when the server can be reached and lets you in; the page itself is fine.';

const untold = (why: string, fix = ASK_LATER): Standing => ({
  kind: 'untold',
  note: { message: `Pictures of the media catalog are not shown: ${why}`, fix },
});

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Two standings that read the same give the same text. */
const textOfStanding = (standing: Standing): string =>
  JSON.stringify(standing.kind === 'told' ? [standing.maxBytes, ...standing.names] : standing.note);

async function askedOf(server: AssetServer, names: readonly string[]): Promise<Standing> {
  try {
    const { names: answers, maxBytes } = await server.resolve(names);
    const told = new Map(answers.map((each) => [each.name, each]));
    if (!names.every((name) => told.has(name))) return untold(`${server.title} did not answer for every name.`);
    return { kind: 'told', names: told, maxBytes };
  } catch (error) {
    return untold(`${server.title} gave no answer: ${reasonOf(error)}`);
  }
}

export class AssetView {
  #names: readonly string[] = [];
  #standing: Standing | null = null;
  #askedAt = 0;
  #generation = 0;
  /** Questions are asked one after another, so an answer is never overtaken by an older one. */
  #turn: Promise<unknown> = Promise.resolve();

  constructor(
    readonly source: AssetSource,
    readonly now: () => number = Date.now,
  ) {}

  /** Grows when the answer changed after a site was built from it: that site is out of date. */
  get generation(): number {
    return this.#generation;
  }

  /** The present answer; null before the first question. */
  get standing(): Standing | null {
    return this.#standing;
  }

  /** Has the answer for exactly these names, the ones of all pages of a build that begins now. */
  prepare(names: readonly string[]): Promise<void> {
    const wanted = [...new Set(names)].sort();
    return this.#inTurn(async () => {
      const isSame = JSON.stringify(wanted) === JSON.stringify(this.#names);
      if (isSame && this.#isPresent()) return;
      this.#names = wanted;
      this.#standing = await this.#ask();
    });
  }

  /** Asks again for the same names when the answer is old or there is none; nothing before the first question. */
  renew(): Promise<void> {
    return this.#inTurn(async () => {
      if (this.#standing !== null && !this.#isPresent()) this.#replace(await this.#ask());
    });
  }

  /** The server refused something it had told of: nothing it told counts any more. */
  drop(error: unknown): void {
    this.#replace(untold(`the server refused one of them: ${reasonOf(error)}`));
  }

  #isPresent(): boolean {
    return this.#standing?.kind === 'told' && this.now() - this.#askedAt < ANSWER_LIVES_MS;
  }

  #replace(standing: Standing): void {
    const isOther = this.#standing === null || textOfStanding(this.#standing) !== textOfStanding(standing);
    this.#standing = standing;
    if (isOther) this.#generation += 1;
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#turn.then(work);
    this.#turn = result.catch(() => undefined);
    return result;
  }

  async #ask(): Promise<Standing> {
    this.#askedAt = this.now();
    if (this.#names.length === 0) return { kind: 'told', names: new Map(), maxBytes: 0 };
    try {
      const link = await this.source();
      return link.kind === 'server' ? await askedOf(link.server, this.#names) : untold(link.why, link.fix);
    } catch (error) {
      return untold(reasonOf(error));
    }
  }
}
