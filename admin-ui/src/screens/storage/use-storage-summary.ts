// The Storage tab's data: core's summary of the site's storage (`sites.storageSummary`) and "Check now"
// (`sites.checkStorage`), which writes, reads and deletes test files, counts the files and is kept as the
// last check. After a check the summary is read again, so Stored and Last check show what core recorded.
import { useCallback, useEffect, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { CheckStorageResult, StorageSummary } from '../../api/storage-types';

export type SummaryState =
  { state: 'loading' } | { state: 'ready'; summary: StorageSummary } | { state: 'failed'; message: string };

export type CheckNow =
  | { state: 'idle' }
  | { state: 'running' }
  | { state: 'done'; result: CheckStorageResult }
  | { state: 'failed'; message: string };

const messageOf = (error: unknown, fallback: string): string => (error instanceof Error ? error.message : fallback);

export function useStorageSummary(core: CoreClient, siteId: string) {
  const [summary, setSummary] = useState<SummaryState>({ state: 'loading' });
  const [check, setCheck] = useState<CheckNow>({ state: 'idle' });

  const load = useCallback(async () => {
    try {
      setSummary({ state: 'ready', summary: await core.storageSummary(siteId) });
    } catch (error) {
      setSummary({ state: 'failed', message: messageOf(error, 'The storage summary could not be read.') });
    }
  }, [core, siteId]);

  useEffect(() => {
    setSummary({ state: 'loading' });
    setCheck({ state: 'idle' });
    void load();
  }, [load]);

  const checkNow = useCallback(async () => {
    setCheck({ state: 'running' });
    try {
      setCheck({ state: 'done', result: await core.checkStorage(siteId) });
    } catch (error) {
      setCheck({ state: 'failed', message: messageOf(error, 'The check could not run.') });
    }
    await load();
  }, [core, load, siteId]);

  return { summary, check, checkNow, reload: load };
}
