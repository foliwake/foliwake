// What the server knows of the old operations of a site. Only the installation's owner has it: for others nothing is
// asked and nothing is shown. It is read again now and then, for another owner can decide at the same time. A reading
// that fails shows nothing, and is tried again; but while a decision is carried out, what was known of it stays on the
// screen. After a refusal that is final nothing is asked any more.
import { useCallback, useEffect, useState } from 'react';

import { type OperationDetailsView, readDetails } from '../../../api/operation-details';
import { useApp } from '../../../app-context';
import { isFinal, isRunning } from './follow-decision';

const WHILE_RUNNING_MS = 2000;
const AFTER_FAILURE_MS = 10_000;
const WHILE_QUIET_MS = 60_000;

interface Reading {
  view: OperationDetailsView | null;
  outcome: 'read' | 'failed' | 'refused';
}

/** Null: nothing is asked any more. */
function nextReadingIn({ outcome }: Reading, isWatched: boolean): number | null {
  if (outcome === 'refused') return null;
  if (isWatched) return WHILE_RUNNING_MS;
  return outcome === 'failed' ? AFTER_FAILURE_MS : WHILE_QUIET_MS;
}

/** What stays on the screen: the state of a decision that runs, while the server is out of reach. */
function afterFailure({ view }: Reading, error: unknown): Reading {
  if (isFinal(error)) return { view: null, outcome: 'refused' };
  return { view: isRunning(view?.decision ?? null) ? view : null, outcome: 'failed' };
}

/** Reads when somebody comes back to the page: what it shows may be old. */
function useReadOnReturn(isAsking: boolean, reload: () => void): void {
  useEffect(() => {
    if (!isAsking) return undefined;
    const onReturn = () => {
      if (document.visibilityState === 'visible') reload();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [isAsking, reload]);
}

/** `isAwaited`: a choice was sent from here, and it is not known yet what became of it. */
export function useOldOperations(siteId: string, isAwaited: boolean) {
  const { api, owner } = useApp();
  const [reading, setReading] = useState<Reading>({ view: null, outcome: 'read' });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => setTurn((last) => last + 1), []);
  useEffect(() => {
    if (!owner) return undefined;
    let mounted = true;
    readDetails(api, siteId).then(
      (view) => mounted && setReading({ view, outcome: 'read' }),
      (error: unknown) => mounted && setReading((last) => afterFailure(last, error)),
    );
    return () => {
      mounted = false;
    };
  }, [api, owner, siteId, turn]);
  const isWatched = isAwaited || isRunning(reading.view?.decision ?? null);
  const isAsking = owner && reading.outcome !== 'refused';
  useReadOnReturn(isAsking, reload);
  useEffect(() => {
    const delay = isAsking ? nextReadingIn(reading, isWatched) : null;
    if (delay === null) return undefined;
    // A page that nobody sees asks when it is seen again.
    const readIfSeen = () => (isWatched || document.visibilityState === 'visible') && reload();
    const timer = window.setTimeout(readIfSeen, delay);
    return () => window.clearTimeout(timer);
  }, [reading, isAsking, isWatched, reload]);
  return { view: reading.view, reload };
}
