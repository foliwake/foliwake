// The one question a build asks about the items its pages name (docs/contracts/media-catalog.md §6.2). It may take
// several requests. The link and the sign-in are read before each: when they changed since the first, when the whole
// took too long, or when anything failed, there is no answer, and no part of one.
import type { AssetNote } from '../../content/page-assets.js';
import { type AssetSource, type NamedItem, type NamesAnswer, VersionsUnknown } from './server.js';

/** How long an answer counts from the moment it was asked for, and so also how long a question may take. */
export const ANSWER_LIVES_MS = 30_000;

export type Answer =
  | {
      kind: 'told';
      names: ReadonlyMap<string, NamedItem>;
      maxBytes: number;
      /** Whose answer it is: the server, the site and the sign-in (AssetServer `signIn`). It counts for no other. */
      signIn: string;
    }
  | { kind: 'untold'; note: AssetNote };

/** Whether pages made from one answer are the pages the other one makes, whoever gave them. */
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

/** The answer to one request; null when the server cannot tell versions. */
async function answerOf(work: Promise<NamesAnswer>): Promise<NamesAnswer | null> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof VersionsUnknown) return null;
    throw error;
  }
}

async function askAll(source: AssetSource, question: Question, isLate: () => boolean): Promise<Answer> {
  const { names } = question;
  let versions = question.versions ?? false;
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
    const answer = await answerOf(server.resolve(some, { versions }));
    if (isLate()) return untold(`${server.title} took too long to answer.`);
    if (answer === null) {
      versions = false; // the same names again, after another look at the link
      continue;
    }
    const items = new Map(answer.names.map((each) => [each.name, each]));
    for (const name of some) {
      const item = items.get(name);
      if (item === undefined) return untold(`${server.title} did not answer for every name.`);
      told.set(name, item);
    }
    maxBytes = answer.maxBytes;
  }
  return { kind: 'told', names: told, maxBytes, signIn: signIn ?? '' };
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
