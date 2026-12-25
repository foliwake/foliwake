// One operation of core followed by its id (`operations.get`): the cancel of a move, or the removal of the
// old copy. It is read at once, then every second while it is queued or running, and no more once it ended.
// The polling and the ordered reads are the move's own (use-polling.ts, latest-read.ts): only the answer to
// the latest read is shown, a hidden page reads nothing, and failed reads back off.
import { useCallback, useEffect, useMemo, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import type { OperationWith } from '../../../api/storage-old-copy-types';
import { latestReads } from './latest-read';
import { usePolling } from './use-polling';

/** While the operation runs: every second. */
const ACTIVE_MS = 1_000;
/** Once it ended nothing is read; the poll only wakes up, rarely. */
const ENDED_MS = 60_000;

/** Whether the operation is still queued or running. */
export const isRunning = (operation: { state: string }): boolean =>
  operation.state === 'queued' || operation.state === 'running';

/**
 * The operation `id` of the site with its kind's result; null until read (or with no id). A new `attempt`
 * reads it again at once (an action asked for again may answer an operation already shown as ended).
 */
export function useOperation<R>(core: CoreClient, siteId: string, id: string | null, attempt = 0) {
  const [operation, setOperation] = useState<OperationWith<R> | null>(null);
  const reads = useMemo(() => {
    if (!id) return null;
    return latestReads(() => core.operationWith<R>(siteId, id), setOperation);
    // `attempt` is a dependency only: a new one makes new reads, which read at once.
  }, [core, siteId, id, attempt]);
  useEffect(() => {
    void reads?.read();
  }, [reads]);
  const shown = operation !== null && operation.id === id ? operation : null;
  const running = reads !== null && (shown === null || isRunning(shown));
  const poll = useCallback(async () => (reads && running ? reads.read().answered : true), [reads, running]);
  usePolling(poll, running ? ACTIVE_MS : ENDED_MS);
  return shown;
}
