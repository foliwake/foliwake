// The one question a build asks about the items its pages name (docs/contracts/media-catalog.md §6.2). It may take
// several requests. The link and the sign-in are read before each: when they changed since the first, when the whole
// took too long, or when anything failed, there is no answer, and no part of one.
import type { AssetNote } from '../../content/page-assets.js';
import type { AssetSource, NamedItem } from './server.js';

/** How long an answer counts from the moment it was asked for, and so also how long a question may take. */
export const ANSWER_LIVES_MS = 30_000;

export type Answer =
  { kind: 'told'; names: ReadonlyMap<string, NamedItem>; maxBytes: number } | { kind: 'untold'; note: AssetNote };

/** Whether pages made from one answer are the pages the other one makes. */
export const isSameAnswer = (a: Answer, b: Answer): boolean => textOf(a) === textOf(b);

const textOf = (answer: Answer): string =>
  JSON.stringify(answer.kind === 'told' ? [answer.maxBytes, ...answer.names] : answer.note);

const ASK_LATER = 'Load the page again when the server can be reached and lets you in; the page itself is fine.';

export const untold = (why: string, fix = ASK_LATER): Answer => ({
  kind: 'untold',
  note: { message: `Pictures of the media catalog are not shown: ${why}`, fix },
});

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What a build asks: the items `names` mean, each name given once; `versions`: with the versions of each. */
export interface Question {
  names: readonly string[];
  versions?: boolean;
}

async function askAll(source: AssetSource, question: Question, isLate: () => boolean): Promise<Answer> {
  const { names, versions = false } = question;
  const told = new Map<string, NamedItem>();
  let signIn: string | null = null;
  let maxBytes = 0;
  while (told.size < names.length) {
    const link = await source();
    if (link.kind === 'unasked') return untold(link.why, link.fix);
    const { server } = link;
    if (signIn !== null && signIn !== server.signIn) return untold('the link or the sign-in changed meanwhile.');
    signIn = server.signIn;
    const some = server.firstRequest(names.slice(told.size));
    const answer = await server.resolve(some, { versions });
    if (isLate()) return untold(`${server.title} took too long to answer.`);
    const items = new Map(answer.names.map((each) => [each.name, each]));
    for (const name of some) {
      const item = items.get(name);
      if (item === undefined) return untold(`${server.title} did not answer for every name.`);
      told.set(name, item);
    }
    maxBytes = answer.maxBytes;
  }
  return { kind: 'told', names: told, maxBytes };
}

/** Asks the question; `now`: the clock. */
export async function askFor(source: AssetSource, question: Question, now: () => number): Promise<Answer> {
  const since = now();
  try {
    return await askAll(source, question, () => now() - since >= ANSWER_LIVES_MS);
  } catch (error) {
    return untold(`the server gave no answer: ${reasonOf(error)}`);
  }
}
