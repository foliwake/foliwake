// What a working folder knows about the items its pages name: the present answer of its server (./server.ts). A page
// says its names before it is built, all together; the answers are taken as they are for ANSWERS_LIVE_MS, then all
// names are asked for again. The present answer is one of three: the server told the names; it refused, and nothing it
// told before counts any more; or it gave no answer, and what it told last is used (./memory.ts).
import { type Memory, type Remembered, forgetSite, learned, recall, remember } from './memory.js';
import { type AssetServer, type LocalAsset, type NamedItem, type NamesAnswer, ServerRefused } from './server.js';

/** How long answers are taken as they are: a change of an item is seen at the first request after this time. */
export const ANSWERS_LIVE_MS = 30_000;

type Standing =
  | { kind: 'told'; names: ReadonlyMap<string, NamedItem>; maxBytes: number }
  | { kind: 'refused'; why: string }
  | { kind: 'silent'; why: string };

/** What is known of one name now. */
export type Known =
  | { kind: 'item'; item: LocalAsset; maxBytes: number }
  | { kind: 'unknown'; near: readonly string[] }
  | { kind: 'earlier'; answer: Remembered; why: string }
  | { kind: 'silent'; why: string }
  | { kind: 'refused'; why: string };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isoOf = (ms: number): string => new Date(ms).toISOString();

export class AssetView {
  /** Every name a page of this process named. */
  readonly #named = new Set<string>();
  #standing: Standing | null = null;
  #askedAt = 0;
  /** What the server told last, also in earlier runs; null: not read yet. */
  #memory: Memory | null = null;
  #generation = 0;
  /** Questions are asked one after another, so an answer is never overtaken by an older one. */
  #turn: Promise<unknown> = Promise.resolve();

  constructor(
    readonly server: AssetServer,
    readonly now: () => number = Date.now,
  ) {}

  /** Grows when a later answer differs from an earlier one: a site built before that is out of date. */
  get generation(): number {
    return this.#generation;
  }

  /** Has an answer for these names; asks only for those that were not asked for yet. */
  prepare(names: readonly string[]): Promise<void> {
    return this.#inTurn(async () => {
      for (const name of names) this.#named.add(name);
      const standing = this.#standing;
      const told = standing?.kind === 'told' ? standing.names : new Map<string, NamedItem>();
      const missing = [...new Set(names)].filter((name) => !told.has(name));
      if (missing.length === 0 || (standing !== null && standing.kind !== 'told')) return;
      await this.#ask(missing, told);
    });
  }

  /** Asks for every name again when the answers are old; nothing before the first name. */
  renew(): Promise<void> {
    return this.#inTurn(async () => {
      const isOld = this.now() - this.#askedAt >= ANSWERS_LIVE_MS;
      if (this.#standing !== null && isOld) await this.#ask([...this.#named], new Map());
    });
  }

  async lookUp(name: string): Promise<Known> {
    await this.prepare([name]);
    return this.#known(name);
  }

  /** The names that mean an item by the present answer. */
  shown(): { name: string; known: Extract<Known, { kind: 'item' | 'earlier' }> }[] {
    return [...this.#named].flatMap((name) => {
      const known = this.#known(name);
      return known.kind === 'item' || known.kind === 'earlier' ? [{ name, known }] : [];
    });
  }

  /** The server refused while a picture was read: a "no" for the site counts as one to every name. */
  refused(name: string, refusal: ServerRefused): Promise<void> {
    return this.#inTurn(async () => {
      if (refusal.about === 'site') return this.#stand({ kind: 'refused', why: refusal.message });
      await this.#learn({ names: [{ name, item: null, near: [] }], maxBytes: 0 });
    });
  }

  #known(name: string): Known {
    const standing = this.#standing!;
    if (standing.kind === 'refused') return standing;
    if (standing.kind === 'silent') {
      const answer = this.#memory?.get(name);
      return answer === undefined ? standing : { kind: 'earlier', answer, why: standing.why };
    }
    const { item, near } = standing.names.get(name)!;
    return item === null ? { kind: 'unknown', near } : { kind: 'item', item, maxBytes: standing.maxBytes };
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#turn.then(work);
    this.#turn = result.catch(() => undefined);
    return result;
  }

  /** Asks for `names`; `told`: what the present answer says of other names. */
  async #ask(names: readonly string[], told: ReadonlyMap<string, NamedItem>): Promise<void> {
    this.#askedAt = this.now();
    try {
      const answer = await this.server.resolve(names);
      await this.#learn(answer);
      const all = new Map([...told, ...answer.names.map((each) => [each.name, each] as const)]);
      await this.#stand({ kind: 'told', names: all, maxBytes: answer.maxBytes });
    } catch (error) {
      await this.#stand({ kind: error instanceof ServerRefused ? 'refused' : 'silent', why: reasonOf(error) });
    }
  }

  async #learn(answer: NamesAnswer): Promise<void> {
    const at = isoOf(this.#askedAt);
    this.#memory = learned(this.#memory ?? new Map(), answer, at);
    if (this.server.memory !== null) await remember(this.server.memory, answer, at);
  }

  async #stand(standing: Standing): Promise<void> {
    const before = this.#standing;
    if (standing.kind === 'refused') await this.#forget();
    if (standing.kind === 'silent') await this.#recall();
    this.#standing = standing;
    if (before !== null && differ(before, standing)) this.#generation += 1;
  }

  async #forget(): Promise<void> {
    this.#memory = new Map();
    if (this.server.memory !== null) await forgetSite(this.server.memory);
  }

  /** The answers of earlier runs, under those of this one. */
  async #recall(): Promise<void> {
    const kept = this.server.memory === null ? new Map() : await recall(this.server.memory);
    this.#memory = this.server.memory === null ? (this.#memory ?? kept) : kept;
  }
}

/** Whether a name both answers speak of reads differently, or the kind of answer is another. */
function differ(before: Standing, after: Standing): boolean {
  if (before.kind !== 'told' || after.kind !== 'told') return before.kind !== after.kind;
  if (before.maxBytes !== after.maxBytes) return true;
  const same = ([name, item]: [string, NamedItem]) => {
    const now = after.names.get(name);
    return now === undefined || JSON.stringify(now) === JSON.stringify(item);
  };
  return ![...before.names].every(same);
}
