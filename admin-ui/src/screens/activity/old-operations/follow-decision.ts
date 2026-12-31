// What became of a choice whose answer did not come: the server keeps the decision, so it is asked until it says how
// that one ended. Pure: test/admin-ui/follow-decision.test.js runs it in node.
import type { DetailsChoice, DetailsDecision, OperationDetailsView } from '../../../api/operation-details';

const ASK_EVERY_MS = 2000;
/** A choice can still be on its way when the server is asked for the first time. */
const ASKED_IN_VAIN = 2;

export const NO_RECORD =
  'The answer of the server was lost, and it has no record of this choice: the choice did not arrive, or the server ' +
  'was started again since. Look at what holds now.';

export interface Sent {
  choice: DetailsChoice;
  /** The numbers that it was about; every reading has its own, so this names the choice. */
  seen: string;
}

export const isRunning = (decision: DetailsDecision | null): boolean => decision !== null && decision.step !== 'ended';

export type Fate = { state: 'running' } | { state: 'approved' } | { state: 'refused'; text: string } | null;

/** What the server says of the choice that was sent; null: it knows nothing of it. */
export function fateOf(decision: DetailsDecision | null, sent: Sent): Fate {
  if (decision === null || decision.seen !== sent.seen || decision.choice !== sent.choice) return null;
  if (decision.step === 'asked') return { state: 'running' };
  if (decision.step === 'approved' || decision.end?.isApproved === true) return { state: 'approved' };
  return { state: 'refused', text: decision.end?.text ?? NO_RECORD };
}

export interface Following {
  sent: Sent;
  read: () => Promise<Pick<OperationDetailsView, 'decision'>>;
  /** False when nobody waits for it any more. */
  isWanted: () => boolean;
  pause?: (ms: number) => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Why the choice was not approved; null: it was, or nobody waits any more. */
export async function followDecision({ sent, read, isWanted, pause = sleep }: Following): Promise<string | null> {
  let inVain = 0;
  while (isWanted()) {
    const view = await read().catch(() => null); // the server is out of reach: it is asked again
    const fate = view === null ? null : fateOf(view.decision, sent);
    if (fate?.state === 'approved') return null;
    if (fate?.state === 'refused') return fate.text;
    inVain = view !== null && fate === null ? inVain + 1 : 0;
    if (inVain === ASKED_IN_VAIN) return NO_RECORD;
    await pause(ASK_EVERY_MS);
  }
  return null;
}
