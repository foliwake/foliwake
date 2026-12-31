// Calls back when a removal has ended since the screen was opened: the operations in the list then say so.
import { useEffect, useRef } from 'react';

import type { OperationDetailsView } from '../../../api/operation-details';
import { isRunning } from './follow-decision';

const AT_WORK = 'at work';

/** Names what was removed so far; null: not known. */
function stateOf(view: OperationDetailsView | null): string | null {
  if (view === null) return null;
  if (isRunning(view.decision)) return AT_WORK;
  const last = view.lastCleaning;
  return last === null ? 'none' : `${last.id} ${last.batches} ${last.endedAt}`;
}

export function useRemovalEnd(view: OperationDetailsView | null, onRemoved: () => void): void {
  const known = useRef<string | null>(null);
  const state = stateOf(view);
  useEffect(() => {
    if (state === null) return;
    const hasEnded = known.current !== null && known.current !== state && state !== AT_WORK;
    known.current = state;
    if (hasEnded) onRemoved();
    // Only a new state counts, not a new function.
  }, [state]);
}
