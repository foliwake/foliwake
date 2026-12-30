// What the dashboard read about its sites besides their settings: each site's status, and the checks run on this page.
import { useCallback, useState } from 'react';

import { ApiError, type AdminApi } from './api/client';
import type { SiteStatus } from './api/types';
import type { AppState, CheckRun } from './app-context';

export function useSiteChecks(api: AdminApi) {
  const [status, setStatus] = useState<AppState['status']>({});
  const [checks, setChecks] = useState<Record<string, CheckRun>>({});

  const loadStatus = useCallback(
    async (siteId: string) => {
      setStatus((s) => ({ ...s, [siteId]: { loading: true } }));
      try {
        const result: SiteStatus = await api.siteStatus(siteId);
        setStatus((s) => ({ ...s, [siteId]: result }));
      } catch (error) {
        setStatus((s) => ({
          ...s,
          [siteId]: { error: error instanceof Error ? error.message : 'Status unavailable.' },
        }));
      }
    },
    [api],
  );

  const runCheck = useCallback<AppState['runCheck']>(async (key, run) => {
    setChecks((c) => ({ ...c, [key]: { state: 'running' } }));
    try {
      const result = await run();
      setChecks((c) => ({ ...c, [key]: { state: 'done', result } }));
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'ERROR';
      setChecks((c) => ({
        ...c,
        [key]: { state: 'failed', code, message: error instanceof Error ? error.message : 'Check failed.' },
      }));
    }
  }, []);

  const forgetChecks = useCallback(() => setChecks({}), []);
  return { status, loadStatus, checks, runCheck, forgetChecks };
}
