// What the server knows of the old operations of a site. Only the installation's owner has it: for others nothing is
// asked and nothing is shown. A reading that fails shows nothing either, and is tried again; but while a decision is
// carried out, what was known of it stays on the screen.
import { useCallback, useEffect, useState } from 'react';

import { type OperationDetailsView, readDetails } from '../../../api/operation-details';
import { useApp } from '../../../app-context';
import { isRunning } from './follow-decision';

const WHILE_RUNNING_MS = 2000;
const AFTER_FAILURE_MS = 10_000;

interface Reading {
  view: OperationDetailsView | null;
  hasFailed: boolean;
}

function nextReadingIn({ hasFailed }: Reading, isWatched: boolean): number | null {
  if (isWatched) return WHILE_RUNNING_MS;
  return hasFailed ? AFTER_FAILURE_MS : null;
}

/** `isAwaited`: a choice was sent from here, and it is not known yet what became of it. */
export function useOldOperations(siteId: string, isAwaited: boolean) {
  const { api, owner } = useApp();
  const [reading, setReading] = useState<Reading>({ view: null, hasFailed: false });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => setTurn((last) => last + 1), []);
  useEffect(() => {
    if (!owner) return undefined;
    let mounted = true;
    readDetails(api, siteId).then(
      (view) => mounted && setReading({ view, hasFailed: false }),
      () =>
        mounted &&
        setReading(({ view }) => ({ view: isRunning(view?.decision ?? null) ? view : null, hasFailed: true })),
    );
    return () => {
      mounted = false;
    };
  }, [api, owner, siteId, turn]);
  const isWatched = isAwaited || isRunning(reading.view?.decision ?? null);
  useEffect(() => {
    const delay = nextReadingIn(reading, isWatched);
    if (delay === null) return undefined;
    const timer = window.setTimeout(reload, delay);
    return () => window.clearTimeout(timer);
  }, [reading, isWatched, reload]);
  return { view: reading.view, reload };
}
