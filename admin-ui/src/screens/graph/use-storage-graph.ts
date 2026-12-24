// Reads the storage graph of the open address. A new address or leaving the screen aborts the read, and the server
// stops its own. The server reads one graph per site at a time: a read that meets another (often the one just left,
// still finishing) waits and asks again for a few seconds before it says so.
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import type { StorageGraph } from '../../api/storage-graph-types';
import type { GraphRoute } from '../../graph-route';
import { useCore } from '../live-change/use-live-change';

const BUSY_WAITS_MS = [300, 600, 1200, 2000, 3000];

export interface GraphRead {
  graph: StorageGraph | null;
  loading: boolean;
  error: ApiError | Error | null;
  /** Reads the storage again, past the answer the server keeps for 30 seconds. */
  refresh: () => void;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (window.clearTimeout(timer), resolve()), { once: true });
  });
}

const isBusy = (error: unknown): boolean => error instanceof ApiError && error.code === 'INSPECT_BUSY';

/** Asks until it is answered, is refused for another reason than being busy, or has waited long enough. */
async function askPatiently<T>(ask: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (const wait of BUSY_WAITS_MS) {
    try {
      return await ask();
    } catch (error) {
      if (!isBusy(error) || signal.aborted) throw error;
      await pause(wait, signal);
    }
  }
  return ask();
}

export function useStorageGraph(site: string, route: GraphRoute): GraphRead {
  const core = useCore();
  const [state, setState] = useState<Omit<GraphRead, 'refresh'>>({ graph: null, loading: true, error: null });
  const [asked, setAsked] = useState(0);
  /** Set by refresh() for the next read only: a later address may be answered from what the server keeps. */
  const fresh = useRef(false);
  const key = JSON.stringify(route);
  useEffect(() => {
    const gone = new AbortController();
    const { signal } = gone;
    const query = { site, ...(JSON.parse(key) as GraphRoute), refresh: fresh.current };
    fresh.current = false;
    setState((before) => ({ ...before, loading: true, error: null }));
    askPatiently(() => core.storageGraph(query, signal), signal).then(
      (graph) => signal.aborted || setState({ graph, loading: false, error: null }),
      (error: Error) => signal.aborted || setState({ graph: null, loading: false, error }),
    );
    return () => gone.abort();
  }, [core, site, key, asked]);
  const refresh = useCallback(() => {
    fresh.current = true;
    setAsked((times) => times + 1);
  }, []);
  return { ...state, refresh };
}
