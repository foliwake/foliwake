// What a working folder knows about the items it names: the answers of its server (./server.ts), asked for all names of
// the folder together, at the first reference of a build, and again once they are older than ANSWERS_LIVE_MS. When the
// server cannot be asked, its last answers are used and the view says since when (./memory.ts).
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { nameIn } from '../references.js';
import { type Memory, type Remembered, recall, remember } from './memory.js';
import type { AssetServer, LocalAsset, NamedItem } from './server.js';

/** How long answers are taken as they are: a change of an item is seen at the first request after this time. */
export const ANSWERS_LIVE_MS = 30_000;

/** The most names one request asks for (core `media.resolve`). */
const NAMES_AT_ONCE = 200;

const WRITTEN = /asset:([~a-z0-9_/-]+)/g;

/** Every name the pages below `root` may hold, found as text: more than they use does no harm. */
async function namesWritten(root: string): Promise<string[]> {
  const files = await readdir(root, { recursive: true }).catch((): string[] => []);
  const names = new Set<string>();
  for (const file of files.filter((each) => each.endsWith('.md'))) {
    const text = await readFile(path.join(root, file), 'utf8').catch(() => '');
    for (const [, name] of text.matchAll(WRITTEN)) if (typeof nameIn(name!) !== 'string') names.add(name!);
  }
  return [...names];
}

/** What is known of one name: the server's answer now, or its last one from before it could not be asked. */
export type Known =
  | { kind: 'answer'; item: LocalAsset | null; near: readonly string[] }
  | { kind: 'earlier'; answer: Remembered; why: string }
  | { kind: 'nothing'; why: string };

interface Answers {
  askedAt: number;
  names: Map<string, NamedItem>;
  /** Why the server could not be asked; null when it answered. */
  failure: string | null;
  earlier: Memory;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class AssetView {
  #answers: Answers | null = null;
  #asking: Promise<Answers> | null = null;
  #generation = 0;

  constructor(
    readonly server: AssetServer,
    readonly contentRoot: string,
    readonly now: () => number = Date.now,
  ) {}

  /** Grows when a later answer differs from an earlier one: a site built before that is out of date. */
  get generation(): number {
    return this.#generation;
  }

  /** Asks again when the answers are old; nothing before the first reference of a build. */
  async renew(): Promise<void> {
    if (this.#answers === null || this.now() - this.#answers.askedAt < ANSWERS_LIVE_MS) return;
    const before = this.#answers;
    const after = await this.#ask([...before.names.keys()]);
    if (differ(before, after)) this.#generation += 1;
  }

  async lookUp(name: string): Promise<Known> {
    const answers = this.#answers ?? (await this.#ask([name]));
    if (answers.failure !== null) return this.#earlier(answers, name, answers.failure);
    try {
      const { item, near } = answers.names.get(name) ?? (await this.#askOne(answers, name));
      return { kind: 'answer', item, near };
    } catch (error) {
      return { kind: 'nothing', why: reasonOf(error) };
    }
  }

  #earlier({ earlier }: Answers, name: string, why: string): Known {
    const answer = earlier.get(name);
    return answer === undefined ? { kind: 'nothing', why } : { kind: 'earlier', answer, why };
  }

  /** A name that the text of the folder did not show. */
  async #askOne(answers: Answers, name: string): Promise<NamedItem> {
    const [answer] = await this.server.resolve([name]);
    answers.names.set(name, answer!);
    return answer!;
  }

  #ask(names: readonly string[]): Promise<Answers> {
    this.#asking ??= this.#askAll(names).finally(() => (this.#asking = null));
    return this.#asking;
  }

  async #askAll(known: readonly string[]): Promise<Answers> {
    const names = [...new Set([...(await namesWritten(this.contentRoot)), ...known])];
    const answers: Answers = { askedAt: this.now(), names: new Map(), failure: null, earlier: new Map() };
    try {
      for (let at = 0; at < names.length; at += NAMES_AT_ONCE) {
        const found = await this.server.resolve(names.slice(at, at + NAMES_AT_ONCE));
        for (const each of found) answers.names.set(each.name, each);
      }
      await this.#remember(answers);
    } catch (error) {
      answers.failure = reasonOf(error);
      answers.earlier = await this.#recall();
    }
    this.#answers = answers;
    return answers;
  }

  /** The last answers: those of this process first, then what the computer remembers. */
  async #recall(): Promise<Memory> {
    const memory = this.server.memory === null ? new Map<string, Remembered>() : await recall(this.server.memory);
    const last = this.#answers;
    if (last === null) return memory;
    for (const [name, remembered] of last.earlier) memory.set(name, remembered);
    for (const [name, remembered] of itemsOf(last)) memory.set(name, remembered);
    return memory;
  }

  async #remember(answers: Answers): Promise<void> {
    if (this.server.memory !== null) await remember(this.server.memory, itemsOf(answers));
  }
}

/** The items of answers, with when they were given. */
function itemsOf({ names, askedAt }: Answers): Memory {
  const at = new Date(askedAt).toISOString();
  const found = [...names.values()].filter((each) => each.item !== null);
  return new Map(found.map(({ name, item }) => [name, { at, item: item! }]));
}

const shown = ({ names, failure, earlier }: Answers): string =>
  JSON.stringify([failure === null, [...names].sort(byName), [...earlier].map(([name, { item }]) => [name, item])]);

const byName = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : 1);

const differ = (before: Answers, after: Answers): boolean => shown(before) !== shown(after);
