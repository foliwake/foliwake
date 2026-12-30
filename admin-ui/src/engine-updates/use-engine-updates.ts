// What the server knows of newer engines. It is read again every hour and when the account menu opens: the server may
// have been updated, or have learned of a release, under an open dashboard. A reading that fails changes nothing on the
// screen but the word that it is old; only a refusal takes the news away.
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../api/api-error';
import type { AdminApi } from '../api/client';
import { type EngineUpdatesView, isEngineUpdatesView } from '../api/types';

const EVERY_MS = 60 * 60 * 1000;

export interface EngineNews {
  view: EngineUpdatesView;
  /** When the server last answered, once a later reading has failed; null: it answers. */
  silentSince: string | null;
}

export interface EngineUpdates {
  /** Null: not read yet, or not for this account. */
  news: EngineNews | null;
  reload: () => void;
}

async function read(api: AdminApi): Promise<EngineUpdatesView> {
  const view = await api.engineUpdates();
  if (!isEngineUpdatesView(view)) throw new Error('The answer about newer engines cannot be used.');
  return view;
}

const isRefused = (error: unknown): boolean => error instanceof ApiError && [401, 403].includes(error.status);

export function useEngineUpdates(api: AdminApi): EngineUpdates {
  const [news, setNews] = useState<EngineNews | null>(null);
  const asked = useRef(0);
  const shown = useRef(0);
  const answeredAt = useRef('');
  const reload = useCallback(() => {
    const turn = ++asked.current;
    /** Whether no later reading was shown before this one: an answer that comes late is not news. */
    const isNews = () => {
      if (turn < shown.current) return false;
      shown.current = turn;
      return true;
    };
    read(api).then(
      (view) => {
        if (!isNews()) return;
        answeredAt.current = new Date().toISOString();
        setNews({ view, silentSince: null });
      },
      (error: unknown) => {
        if (!isNews()) return;
        setNews((last) => (last && !isRefused(error) ? { ...last, silentSince: answeredAt.current } : null));
      },
    );
  }, [api]);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, EVERY_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  return { news, reload };
}
