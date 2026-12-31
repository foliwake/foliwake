// What became of a choice whose answer did not come: the server keeps every submission by its ID, so it is asked until
// it says how that one ended. Pure: test/admin-ui/follow-decision.test.js runs it in node.
import type { DetailsDecision } from '../../../api/operation-details';

const ASK_EVERY_MS = 2000;
/** A choice can still be on its way when the server is asked for the first time. */
const ASKED_IN_VAIN = 2;

export const NO_RECORD =
  'The answer of the server was lost, and it has no record of this choice, so it was not approved. ' +
  'Look at what holds now.';
export const UNREADABLE =
  'The answer of the server was lost, and what became of this choice cannot be read any more: this account may not ' +
  'ask, or the website is gone.';

export const isRunning = (decision: DetailsDecision | null): boolean => decision !== null && decision.step !== 'ended';

const statusOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'status' in error ? error.status : null;

/** Signed out, without the right, or no such site: asking again does not change it. */
export function isFinal(error: unknown): boolean {
  const status = statusOf(error);
  return status === 401 || status === 403 || status === 404;
}

export type Fate = { state: 'open' } | { state: 'approved' } | { state: 'refused'; text: string };

/** What the server says of the choice. */
export function fateOf(decision: DetailsDecision): Fate {
  if (decision.step === 'asked') return { state: 'open' };
  if (decision.step === 'approved' || decision.end?.isApproved === true) return { state: 'approved' };
  return { state: 'refused', text: decision.end?.text ?? NO_RECORD };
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
    return isFinal(error) ? { state: 'refused', text: UNREADABLE } : { state: 'open' }; // out of reach for now
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Why the choice was not approved; null: it was, or nobody waits any more. */
export async function followDecision({ read, isWanted, pause = sleep }: Following): Promise<string | null> {
  let inVain = 0;
  while (isWanted()) {
    const answer = await ask(read);
    if (answer.state === 'approved') return null;
    if (answer.state === 'refused') return answer.text;
    inVain = answer.state === 'missing' ? inVain + 1 : 0;
    if (inVain === ASKED_IN_VAIN) return NO_RECORD;
    await pause(ASK_EVERY_MS);
  }
  return null;
}
