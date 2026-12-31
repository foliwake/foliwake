// What became of a choice whose answer did not come: the server is asked by the ID of the submission until it says how
// that one ended. That it does not know is no refusal: the choice can still arrive, or its record can be lost.
// Pure: test/admin-ui/follow-decision.test.js runs it in node.
import type { DetailsDecision, Submission } from '../../../api/operation-details';

const ASK_EVERY_MS = 2000;
/** A choice can still be on its way when the server is asked for the first time. */
const ASKED_IN_VAIN = 2;

export const UNKNOWN =
  'It is not known whether this decision was carried out. Look at the setting line, or read the numbers again.';

const unreadable = (reason: string): string => `What became of this choice cannot be read any more: ${reason}`;

export const isRunning = (decision: DetailsDecision | null): boolean => decision !== null && decision.step !== 'ended';

const statusOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'status' in error ? error.status : null;

/** Refused by the server, as without the right or a site that can be read: asking again does not change it. */
export function isFinal(error: unknown): boolean {
  const status = statusOf(error);
  return typeof status === 'number' && status >= 400 && status < 500;
}

/** Why a choice was not approved; `isKnown` false: nobody can tell whether it was. */
export interface Refusal {
  text: string;
  isKnown: boolean;
}

/**
 * The choice that was sent from this page last, and what is known of it. Another submission takes its place; neither
 * the dialog nor what is read later does.
 */
export interface LatestChoice extends Submission {
  /** `sent`: the answer is awaited. `lost`: it did not come, and the server is asked. `unknown`: nobody can tell. */
  status: 'sent' | 'lost' | 'approved' | 'refused' | 'unknown';
  /** Why it was not approved, or that nobody can tell. */
  text: string | null;
  /** When the decision was made that the server told of before this one: its record says nothing of this one. */
  earlier: string | null;
}

export const isAwaited = (latest: LatestChoice | null): boolean =>
  latest?.status === 'sent' || latest?.status === 'lost';

/** What is known of a choice once it is not awaited any more; `refusal` null: it was approved. */
export function withOutcome(latest: LatestChoice, refusal: Refusal | null): LatestChoice {
  if (refusal === null) return { ...latest, status: 'approved', text: null };
  return { ...latest, status: refusal.isKnown ? 'refused' : 'unknown', text: refusal.text };
}

const NOT_KNOWN: Refusal = { text: UNKNOWN, isKnown: false };

export type Fate = { state: 'open' } | { state: 'approved' } | { state: 'refused'; refusal: Refusal };

/** What the server says of the choice. */
export function fateOf(decision: DetailsDecision): Fate {
  if (decision.step === 'asked') return { state: 'open' };
  if (decision.step === 'approved' || decision.end?.isApproved === true) return { state: 'approved' };
  const { text = null, isApproved = null } = decision.end ?? {};
  return { state: 'refused', refusal: { text: text ?? UNKNOWN, isKnown: isApproved === false } };
}

/** What was read; `missing`: the server knows nothing of the choice. */
type Answer = Fate | { state: 'missing' };

export interface Following {
  read: () => Promise<{ decision: DetailsDecision | null }>;
  /** False when nobody waits for it any more. */
  isWanted: () => boolean;
  pause?: (ms: number) => Promise<void>;
}

async function ask(read: Following['read']): Promise<Answer> {
  try {
    const { decision } = await read();
    return decision === null ? { state: 'missing' } : fateOf(decision);
  } catch (error) {
    if (!isFinal(error)) return { state: 'open' }; // out of reach for now
    const text = unreadable(error instanceof Error ? error.message : String(error));
    return { state: 'refused', refusal: { text, isKnown: false } };
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Why the choice was not approved, or that nobody knows; null: it was, or nobody waits any more. */
export async function followDecision({ read, isWanted, pause = sleep }: Following): Promise<Refusal | null> {
  let inVain = 0;
  while (isWanted()) {
    const answer = await ask(read);
    if (answer.state === 'approved') return null;
    if (answer.state === 'refused') return answer.refusal;
    inVain = answer.state === 'missing' ? inVain + 1 : 0;
    if (inVain === ASKED_IN_VAIN) return NOT_KNOWN;
    await pause(ASK_EVERY_MS);
  }
  return null;
}
