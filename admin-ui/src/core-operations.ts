// The operations core records for a site (`operations.list`): those started by the CLI, a code deploy,
// Release, Roll back … — also the ones this admin process did not start. Read once when a reader
// mounts, then every two seconds while one of them is queued or running, and every ten while one of them
// stopped halfway.
import { useCallback, useEffect, useMemo, useState } from 'react';

import { CoreClient, type CoreOperation } from './api/core';
import { useApp } from './app-context';
import { isActive, isStopped } from './operation-state';

export { isActive, isStopped };

const POLL_MS = 2000;
/** While one stopped halfway: somebody else may finish it. */
const STOPPED_POLL_MS = 10_000;

/** The site's code deploy that is still waiting or running (the newest, as listed), or null. */
export const activeDeploy = (operations: CoreOperation[] | null): CoreOperation | null =>
  operations?.find((operation) => operation.kind === 'code.deploy' && isActive(operation)) ?? null;

/** How often the list is read again; null: it does not change by itself. */
function pollEvery(operations: CoreOperation[] | null): number | null {
  if (operations?.some(isActive)) return POLL_MS;
  return operations?.some(isStopped) ? STOPPED_POLL_MS : null;
}

/** The site's recorded operations, newest first (null until read), the read error and a re-read. */
export function useCoreOperations(siteId: string): {
  operations: CoreOperation[] | null;
  error: string | null;
  reload: () => Promise<void>;
} {
  const { api } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [operations, setOperations] = useState<CoreOperation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setOperations((await core.operations(siteId)).operations);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The operations could not be read.');
    }
  }, [core, siteId]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const every = pollEvery(operations);
  useEffect(() => {
    if (every === null) return undefined;
    const timer = window.setInterval(() => void reload(), every);
    return () => window.clearInterval(timer);
  }, [every, reload]);
  return { operations, error, reload };
}

/** "Step 3 of 5": the first step not finished yet (or the last one), counted from 1. */
export function stepPosition(operation: CoreOperation): { current: number; total: number } | null {
  const steps = operation.steps ?? [];
  if (steps.length === 0) return null;
  const open = steps.findIndex((s) => s.state === 'running' || s.state === 'pending');
  return { current: open === -1 ? steps.length : open + 1, total: steps.length };
}
