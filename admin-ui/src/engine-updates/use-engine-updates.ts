// What the server knows of newer engines. It is read again every hour and when the account menu opens: the server may
// have been updated, or have learned of a release, under an open dashboard.
import { useCallback, useEffect, useState } from 'react';

import type { AdminApi } from '../api/client';
import type { EngineUpdatesView } from '../api/types';

const EVERY_MS = 60 * 60 * 1000;

export interface EngineUpdates {
  /** Null: not read, or the last reading failed. */
  view: EngineUpdatesView | null;
  reload: () => void;
}

export function useEngineUpdates(api: AdminApi): EngineUpdates {
  const [view, setView] = useState<EngineUpdatesView | null>(null);
  const reload = useCallback(() => {
    api.engineUpdates().then(setView, () => setView(null));
  }, [api]);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, EVERY_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  return { view, reload };
}
