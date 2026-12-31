// The dialog about old operations, and the choice that was sent from it. The choice outlives the dialog: closing it
// takes nothing back, and an answer that is lost is looked up at the server (follow-decision.ts).
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../../api/client';
import {
  type DetailsChoice,
  type DetailsNumbers,
  type OperationDetailsView,
  type Submission,
  decide,
  readDecision,
  readNumbers,
} from '../../../api/operation-details';
import { useApp } from '../../../app-context';
import { type Refusal, followDecision, isRunning } from './follow-decision';

/** While a decision runs, the numbers cannot be read. */
const READ_AGAIN_MS = 2000;

export interface DialogState {
  isOpen: boolean;
  /** Null: they are being read, or could not be. */
  numbers: DetailsNumbers | null;
  /** Why the numbers are missing, or why the last choice was not taken. */
  problem: string | null;
  /** The last choice was sent, and nobody can tell what became of it. */
  isOutcomeUnknown: boolean;
}

export type SentChoice = Submission & { isAnswerLost: boolean };

const BASIS_CHANGED = 'The setting of this website, or what is approved for it, changed while this dialog was open.';

const CLOSED: DialogState = { isOpen: false, numbers: null, problem: null, isOutcomeUnknown: false };
const OPENED: DialogState = { ...CLOSED, isOpen: true };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Of an answer that came: the server can say itself that it does not know. */
const refusalIn = (error: unknown): Refusal => ({
  text: messageOf(error),
  isKnown: !(error instanceof ApiError && error.code === 'OPERATION_DETAILS_UNKNOWN'),
});
const isBusy = (error: unknown): boolean => error instanceof ApiError && error.code === 'OPERATION_DETAILS_BUSY';
/** The server said nothing, or not whether it approved the choice. */
const isUnclear = (error: unknown): boolean =>
  !(error instanceof ApiError) || error.status === 0 || error.status >= 500;

const pause = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

/** The numbers for the open dialog. `turn` counts what was asked for: an answer to an earlier question is dropped. */
function useNumbers(siteId: string, reload: () => void) {
  const { api } = useApp();
  const [dialog, setDialog] = useState<DialogState>(CLOSED);
  const turn = useRef(0);
  const read = useCallback(
    async (problem: string | null, isOutcomeUnknown = false) => {
      const mine = ++turn.current;
      const opened = { ...OPENED, problem, isOutcomeUnknown };
      setDialog(opened);
      while (turn.current === mine) {
        try {
          const numbers = await readNumbers(api, siteId);
          if (turn.current === mine) setDialog({ ...opened, numbers });
          return;
        } catch (error) {
          if (turn.current !== mine) return;
          if (!isBusy(error)) {
            setDialog({ ...opened, problem: [problem, messageOf(error)].filter(Boolean).join(' ') });
            return;
          }
          reload(); // the screen says what runs
          await pause(READ_AGAIN_MS);
        }
      }
    },
    [api, siteId, reload],
  );
  /** That nobody knows the outcome is told beside the closed dialog too: an older record would say something else. */
  const close = useCallback(() => {
    turn.current += 1;
    setDialog(({ isOutcomeUnknown, problem }) =>
      isOutcomeUnknown ? { ...CLOSED, isOutcomeUnknown, problem } : CLOSED,
    );
  }, []);
  /** Closes it with the outcome of the last choice; null: it was approved. */
  const settle = useCallback((refusal: Refusal | null) => {
    turn.current += 1;
    setDialog(refusal === null ? CLOSED : { ...CLOSED, problem: refusal.text, isOutcomeUnknown: !refusal.isKnown });
  }, []);
  useEffect(
    () => () => {
      turn.current += 1;
    },
    [],
  );
  return { dialog, read, close, settle };
}

export function useDecision(siteId: string, reload: () => void, onSent: (sent: SentChoice | null) => void) {
  const { api } = useApp();
  const { dialog, read, close, settle } = useNumbers(siteId, reload);
  const isMounted = useRef(true);
  const isOpen = useRef(false);
  isOpen.current = dialog.isOpen;
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  /** Why the choice was not approved; null: it was. */
  const send = async (sent: Submission): Promise<Refusal | null> => {
    try {
      await decide(api, siteId, sent);
      return null;
    } catch (error) {
      if (!isUnclear(error)) return refusalIn(error);
    }
    if (isMounted.current) onSent({ ...sent, isAnswerLost: true });
    return followDecision({ read: () => readDecision(api, siteId, sent), isWanted: () => isMounted.current });
  };

  const choose = async (choice: DetailsChoice) => {
    const { numbers } = dialog;
    if (numbers === null) return;
    const sent = { id: numbers.id, choice };
    onSent({ ...sent, isAnswerLost: false });
    const refusal = await send(sent);
    if (!isMounted.current) return;
    onSent(null);
    reload();
    if (refusal !== null && isOpen.current) await read(refusal.text, !refusal.isKnown);
    else settle(refusal);
  };
  const open = () => {
    reload();
    void read(null);
  };
  return { dialog, open, close, choose, readAgain: read };
}

/** Reads the numbers again as soon as the screen knows that somebody decided otherwise since they were read. */
export function useChangedBasis(
  view: OperationDetailsView | null,
  { numbers }: DialogState,
  isBusy: boolean,
  readAgain: (problem: string) => Promise<void>,
): void {
  useEffect(() => {
    if (view === null || view.basis === null || numbers === null || isBusy || isRunning(view.decision)) return;
    if (view.basis !== numbers.basis) void readAgain(BASIS_CHANGED);
    // Only a newer view says anything about the numbers: one from before them may be older than they are.
  }, [view]);
}
