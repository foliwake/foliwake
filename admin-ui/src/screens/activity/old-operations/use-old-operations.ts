// What the server knows of the old operations of a site. Only the installation's owner has it: for others nothing is
// asked and nothing is shown. A reading that fails shows nothing either: the screen itself says when the server is
// gone.
import { useCallback, useEffect, useState } from 'react';

import { type OperationDetailsView, readDetails } from '../../../api/operation-details';
import { useApp } from '../../../app-context';

const WHILE_REMOVING_MS = 3000;

export function useOldOperations(siteId: string) {
  const { api, owner } = useApp();
  const [view, setView] = useState<OperationDetailsView | null>(null);
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => setTurn((last) => last + 1), []);
  useEffect(() => {
    if (!owner) return undefined;
    let mounted = true;
    readDetails(api, siteId).then(
      (next) => mounted && setView(next),
      () => mounted && setView(null),
    );
    return () => {
      mounted = false;
    };
  }, [api, owner, siteId, turn]);
  useEffect(() => {
    if (!view?.isRemoving) return undefined;
    const timer = window.setTimeout(reload, WHILE_REMOVING_MS);
    return () => window.clearTimeout(timer);
  }, [view, reload]);
  return { view, reload };
}
