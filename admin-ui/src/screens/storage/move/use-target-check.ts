// "Check connection" of step 1: runs `sites.checkStorageTarget` for the draft and keeps what it found,
// with the draft it was run for, so a pass stops counting as soon as a field changes.
import { useCallback, useState } from 'react';

import { ApiError } from '../../../api/client';
import type { CoreClient } from '../../../api/core';
import type { CheckStorageTargetResult, StorageTarget } from '../../../api/storage-types';
import type { CheckRefusal } from './check-texts';

export type TargetCheck =
  | { state: 'idle' }
  | { state: 'running'; key: string }
  | { state: 'done'; key: string; result: CheckStorageTargetResult }
  | { state: 'refused'; key: string; refusal: CheckRefusal; fields: Record<string, string> };

function refusalOf(error: unknown): { refusal: CheckRefusal; fields: Record<string, string> } {
  if (error instanceof ApiError) return { refusal: { code: error.code, message: error.message }, fields: error.fields };
  const message = error instanceof Error ? error.message : 'The check could not run.';
  return { refusal: { code: 'UNKNOWN', message }, fields: {} };
}

export function useTargetCheck(core: CoreClient, siteId: string) {
  const [check, setCheck] = useState<TargetCheck>({ state: 'idle' });

  const run = useCallback(
    async (target: StorageTarget, key: string) => {
      setCheck({ state: 'running', key });
      try {
        const result = await core.checkStorageTarget(siteId, target);
        setCheck({ state: 'done', key, result });
      } catch (error) {
        setCheck({ state: 'refused', key, ...refusalOf(error) });
      }
    },
    [core, siteId],
  );

  const clear = useCallback(() => setCheck({ state: 'idle' }), []);
  return { check, run, clear };
}

/** Whether the check passed for exactly this draft. */
export function passedFor(check: TargetCheck, key: string): boolean {
  return check.state === 'done' && check.key === key && check.result.ok;
}
