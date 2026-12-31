// The dialog about old operations, and the choice that was sent from it. The choice outlives the dialog: closing it
// takes nothing back, and an answer that is lost is looked up at the server (follow-decision.ts).
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../../api/client';
import {
  type DetailsChoice,
  type DetailsNumbers,
  decide,
  readDetails,
  readNumbers,
} from '../../../api/operation-details';
import { useApp } from '../../../app-context';
import { type Sent, followDecision } from './follow-decision';

/** While a decision runs, the numbers cannot be read. */
const READ_AGAIN_MS = 2000;

export interface DialogState {
  isOpen: boolean;
  /** Null: they are being read, or could not be. */
  numbers: DetailsNumbers | null;
  /** Why the numbers are missing, or why the last choice was not taken. */
  problem: string | null;
}

export type SentChoice = Sent & { isAnswerLost: boolean };

const CLOSED: DialogState = { isOpen: false, numbers: null, problem: null };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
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
    async (problem: string | null) => {
      const mine = ++turn.current;
      setDialog({ isOpen: true, numbers: null, problem });
      while (turn.current === mine) {
        try {
          const numbers = await readNumbers(api, siteId);
          if (turn.current === mine) setDialog({ isOpen: true, numbers, problem });
          return;
        } catch (error) {
          if (turn.current !== mine) return;
          if (!isBusy(error)) {
            setDialog({ isOpen: true, numbers: null, problem: [problem, messageOf(error)].filter(Boolean).join(' ') });
            return;
          }
          reload(); // the screen says what runs
          await pause(READ_AGAIN_MS);
        }
      }
    },
    [api, siteId, reload],
  );
  const close = useCallback((problem: string | null = null) => {
    turn.current += 1;
    setDialog({ ...CLOSED, problem });
  }, []);
  useEffect(
    () => () => {
      turn.current += 1;
    },
    [],
  );
  return { dialog, read, close };
}

export function useDecision(siteId: string, reload: () => void, onSent: (sent: SentChoice | null) => void) {
  const { api } = useApp();
  const { dialog, read, close } = useNumbers(siteId, reload);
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
  const send = async (sent: Sent, numbers: DetailsNumbers): Promise<string | null> => {
    try {
      await decide(api, siteId, sent.choice, numbers);
      return null;
    } catch (error) {
      if (!isUnclear(error)) return messageOf(error);
    }
    if (isMounted.current) onSent({ ...sent, isAnswerLost: true });
    return followDecision({ sent, read: () => readDetails(api, siteId), isWanted: () => isMounted.current });
  };

  const choose = async (choice: DetailsChoice) => {
    const { numbers } = dialog;
    if (numbers === null) return;
    const sent = { choice, seen: numbers.seen };
    onSent({ ...sent, isAnswerLost: false });
    const refusal = await send(sent, numbers);
    if (!isMounted.current) return;
    onSent(null);
    reload();
    if (refusal !== null && isOpen.current) await read(refusal);
    else close(refusal);
  };
  return { dialog, open: () => void read(null), close: () => close(), choose };
}
