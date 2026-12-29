// The one question a build asks about the items its pages name (docs/contracts/media-catalog.md §6.2). It may take
// several requests, a few of them sent together. The link and the sign-in are read before the first and after each such
// group: when they changed, when the whole took too long, or when anything failed, there is no answer, and no part of one.
import type { AssetNote } from '../../content/page-assets.js';
import { type AssetServer, type AssetSource, type NamedItem, type NamesAnswer, VersionsUnknown } from './server.js';

/** How long an answer counts from the moment it was asked for, and so also how long a question may take. */
export const ANSWER_LIVES_MS = 30_000;

export type Answer =
  | {
      kind: 'told';
      names: ReadonlyMap<string, NamedItem>;
      maxBytes: number;
      /** Whose answer it is: the server, the site and the sign-in (AssetServer `signIn`). It counts for no other. */
      signIn: string;
      /** How messages name who answered. */
      title: string;
    }
  | Untold;

/** Why there is no answer. */
export interface Untold {
  kind: 'untold';
  note: AssetNote;
}

/** Whether pages made from one answer are the pages the other one makes, whoever gave them. */
export const isSameAnswer = (a: Answer, b: Answer): boolean => textOf(a) === textOf(b);

const textOf = (answer: Answer): string =>
  JSON.stringify(answer.kind === 'told' ? [answer.maxBytes, ...answer.names] : answer.note);

const ASK_LATER = 'Load the page again when the server can be reached and lets you in; the page itself is fine.';

export const untold = (why: string, fix = ASK_LATER): Untold => ({
  kind: 'untold',
  note: { message: `Pictures and files of the media catalog are missing here: ${why}`, fix },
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

/** How many requests are on their way at once. */
const AT_ONCE = 6;

/** The names as the requests that hold them. */
function requestsOf(names: readonly string[], server: AssetServer): (readonly string[])[] {
  const requests: (readonly string[])[] = [];
  for (let at = 0; at < names.length; at += requests.at(-1)!.length) {
    requests.push(server.firstRequest(names.slice(at)));
  }
  return requests;
}

/** The server as the folder is linked now, or why nobody is asked or the answer counts no more. */
async function serverNow(source: AssetSource, signIn: string | null): Promise<AssetServer | Untold> {
  const link = await source();
  if (link.kind === 'unasked') return untold(link.why, link.fix);
  if (signIn !== null && signIn !== link.server.signIn) return untold('the link or the sign-in changed meanwhile.');
  return link.server;
}

const isUntold = (value: AssetServer | Untold): value is Untold => 'kind' in value;

/** The answers to some requests, sent together; null when the server cannot tell versions. */
async function answersOf(server: AssetServer, requests: readonly (readonly string[])[], versions: boolean) {
  const answers = await Promise.all(requests.map((names) => answerOf(server.resolve(names, { versions }))));
  return answers.includes(null) ? null : (answers as NamesAnswer[]);
}

async function askAll(source: AssetSource, question: Question, isLate: () => boolean): Promise<Answer> {
  const { names } = question;
  let versions = question.versions ?? false;
  const first = await serverNow(source, null);
  if (isUntold(first)) return first;
  const { signIn, title } = first;
  const told = new Map<string, NamedItem>();
  let maxBytes = 0;
  let server = first;
  for (let left = requestsOf(names, first); left.length > 0;) {
    const some = left.slice(0, AT_ONCE);
    const answers = await answersOf(server, some, versions);
    if (isLate()) return untold(`${title} took too long to answer.`);
    const now = await serverNow(source, signIn); // also after the last answer: it is of the link as it is now
    if (isUntold(now)) return now;
    server = now;
    if (answers === null) {
      versions = false; // the same names again
      continue;
    }
    for (const answer of answers) {
      for (const each of answer.names) told.set(each.name, each);
      maxBytes = answer.maxBytes;
    }
    left = left.slice(some.length);
  }
  if (names.some((name) => !told.has(name))) return untold(`${title} did not answer for every name.`);
  return { kind: 'told', names: told, maxBytes, signIn, title };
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
