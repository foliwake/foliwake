// The dialog about old operations: it reads the numbers, sends the choice with what was shown, and shows new numbers
// when the server refuses because something changed.
import { useCallback, useEffect, useRef, useState } from 'react';

import { type DetailsChoice, type DetailsNumbers, decide, readNumbers } from '../../../api/operation-details';
import { useApp } from '../../../app-context';

export interface DecisionState {
  /** Null: they are being read, or could not be. */
  numbers: DetailsNumbers | null;
  /** The choice that is on its way. */
  sending: DetailsChoice | null;
  /** Why the numbers are missing, or why the last choice was refused. */
  problem: string | null;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function useDecision(siteId: string, onApproved: () => void) {
  const { api } = useApp();
  const [state, setState] = useState<DecisionState>({ numbers: null, sending: null, problem: null });
  const isOpen = useRef(true);
  /** `problem`: what stays on the screen beside the new numbers. */
  const read = useCallback(
    async (problem: string | null) => {
      const next = await readNumbers(api, siteId).then(
        (numbers) => ({ numbers, sending: null, problem }),
        (error: unknown) => ({ numbers: null, sending: null, problem: messageOf(error) }),
      );
      if (isOpen.current) setState(next);
    },
    [api, siteId],
  );
  useEffect(() => {
    isOpen.current = true;
    void read(null);
    return () => {
      isOpen.current = false;
    };
  }, [read]);

  const choose = async (choice: DetailsChoice) => {
    const { numbers, sending } = state;
    if (numbers === null || sending !== null) return;
    setState({ numbers, sending: choice, problem: null });
    try {
      await decide(api, siteId, choice, numbers);
    } catch (error) {
      if (isOpen.current) await read(messageOf(error));
      return;
    }
    if (isOpen.current) onApproved();
  };
  return { ...state, choose };
}
