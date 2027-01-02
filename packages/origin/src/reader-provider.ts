// Who a reader is, and which rights they hold: asked of the provider the installation connects to a site. The engine
// knows no accounts, payments or cookies. It takes one answer as a yes: a signed-in session that holds the right until
// a moment still to come. Every other answer, a late one and none at all are a no.
import type { IncomingHttpHeaders } from 'node:http';

import { guardedSignal } from './guarded-signal.js';

/** What the provider is told of a request for a page with closed blocks. */
export interface ReaderRequest {
  site: string;
  method: string;
  /** The whole address as the reader knows it. */
  url: string;
  headers: Readonly<IncomingHttpHeaders>;
  /** Aborted when the engine stops waiting. */
  signal: AbortSignal;
}

export type ReaderResult =
  | {
      kind: 'session';
      state: 'guest' | 'signed-in';
      rights: readonly string[];
      /** Until when this answer holds, in milliseconds since 1970. Rights without such a moment open nothing. */
      validUntil: number | null;
    }
  | { kind: 'unavailable' };

/** Decides for one site. It sends nothing to the reader itself: no redirect and no cookie. */
export interface ReaderProvider {
  read(request: ReaderRequest): Promise<ReaderResult>;
}

/** How long a page waits for the provider. */
export const READER_TIMEOUT_MS = 2000;
/** How many requests of one site wait for its provider at once. Any more get the public version without a question. */
export const MAX_WAITING_READERS = 500;

/** `problem`: why a provider that should have known did not say; null for an ordinary yes or no. */
export interface ReaderDecision {
  granted: boolean;
  /** Until when a yes holds, in milliseconds since 1970; null for a no. */
  until: number | null;
  problem: string | null;
}

const LATE = Symbol('late');

const refused = (problem: string | null): ReaderDecision => ({ granted: false, until: null, problem });

async function answerInTime(provider: ReaderProvider, request: Omit<ReaderRequest, 'signal'>): Promise<unknown> {
  const waiting = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => {
      resolve(LATE);
      waiting.abort();
    }, READER_TIMEOUT_MS);
  });
  const ask = async () => provider.read({ ...request, signal: guardedSignal(waiting) });
  try {
    return await Promise.race([ask(), late]);
  } finally {
    clearTimeout(timer);
  }
}

type Session = Extract<ReaderResult, { kind: 'session' }>;

function isSession(answer: unknown): answer is Session {
  const { kind, state, rights, validUntil } = (answer ?? {}) as Partial<Record<keyof Session, unknown>>;
  const isKnownState = state === 'guest' || state === 'signed-in';
  const areNames = Array.isArray(rights) && rights.every((right) => typeof right === 'string');
  const isMoment = validUntil === null || typeof validUntil === 'number';
  return kind === 'session' && isKnownState && areNames && isMoment;
}

function decide(answer: unknown, right: string): ReaderDecision {
  if (answer === LATE) return refused(`the provider did not answer within ${READER_TIMEOUT_MS} ms`);
  if ((answer as ReaderResult | null)?.kind === 'unavailable') return refused('the provider is unavailable');
  if (!isSession(answer)) return refused('the provider gave an answer of an unknown shape');
  const { state, rights, validUntil } = answer;
  if (state !== 'signed-in' || !rights.includes(right)) return refused(null);
  if (validUntil === null || !Number.isFinite(validUntil)) {
    return refused('the provider named no moment until which the right holds');
  }
  return validUntil > Date.now() ? { granted: true, until: validUntil, problem: null } : refused(null);
}

interface Waiting {
  count: number;
  /** Whether the log has been told that there are too many; not again until half of them have gone. */
  isTold: boolean;
}

/** By site, while anything waits: a provider of several sites gives each of them its own limit. */
const waitingFor = new Map<string, Waiting>();

function tooMany(waiting: Waiting): ReaderDecision {
  const problem = waiting.isTold
    ? null
    : `${waiting.count} requests wait for the provider already; any more are not asked`;
  waiting.isTold = true;
  return refused(problem);
}

/** Whether the reader of this request holds `right` now. Never throws: what a provider throws may hold a token. */
export async function readerHolds(
  provider: ReaderProvider,
  right: string,
  request: Omit<ReaderRequest, 'signal'>,
): Promise<ReaderDecision> {
  const waiting = waitingFor.get(request.site) ?? { count: 0, isTold: false };
  if (waiting.count >= MAX_WAITING_READERS) return tooMany(waiting);
  waiting.count += 1;
  waitingFor.set(request.site, waiting);
  try {
    return decide(await answerInTime(provider, request), right);
  } catch {
    return refused('the provider failed');
  } finally {
    waiting.count -= 1;
    if (waiting.count <= MAX_WAITING_READERS / 2) waiting.isTold = false;
    if (waiting.count === 0) waitingFor.delete(request.site);
  }
}
