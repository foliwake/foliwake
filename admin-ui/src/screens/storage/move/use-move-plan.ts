// Steps 2 and 3 of "Move storage…": core's plan for the checked target (`sites.moveStoragePlan`, it reads
// only) and the start of the move (`sites.moveStorage`). The plan is kept with the draft it was made for, so
// a changed field makes a new one; a refused start keeps core's code and fixed text.
import { useCallback, useState } from 'react';

import { ApiError } from '../../../api/client';
import type { CoreClient, CoreOperation } from '../../../api/core';
import type { MoveStoragePlan } from '../../../api/storage-move-types';
import type { StorageTarget } from '../../../api/storage-types';

export type PlanRead =
  | { state: 'idle' }
  | { state: 'loading'; key: string }
  | { state: 'ready'; key: string; plan: MoveStoragePlan }
  | { state: 'failed'; key: string; message: string };

export type MoveStart = { state: 'idle' } | { state: 'starting' } | { state: 'refused'; code: string; message: string };

function refusalOf(error: unknown): { code: string; message: string } {
  if (error instanceof ApiError) return { code: error.code, message: error.message };
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : 'The move could not start.' };
}

export function useMovePlan(core: CoreClient, siteId: string) {
  const [plan, setPlan] = useState<PlanRead>({ state: 'idle' });

  const load = useCallback(
    async (target: StorageTarget, key: string) => {
      setPlan({ state: 'loading', key });
      try {
        setPlan({ state: 'ready', key, plan: await core.moveStoragePlan(siteId, target) });
      } catch (error) {
        setPlan({ state: 'failed', key, message: refusalOf(error).message });
      }
    },
    [core, siteId],
  );

  return { plan, load };
}

export interface StartInput {
  target: StorageTarget;
  plan: MoveStoragePlan;
  typed: string;
  pausePublishing: boolean;
}

export function useMoveStart(core: CoreClient, siteId: string, onStarted: (operation: CoreOperation) => void) {
  const [start, setStart] = useState<MoveStart>({ state: 'idle' });

  const run = useCallback(
    async ({ target, plan, typed, pausePublishing }: StartInput) => {
      setStart({ state: 'starting' });
      try {
        const confirm = typed.trim();
        const operation = await core.moveStorage({
          site: siteId,
          target,
          confirm,
          expect: plan.expect,
          pausePublishing,
        });
        setStart({ state: 'idle' });
        onStarted(operation);
      } catch (error) {
        setStart({ state: 'refused', ...refusalOf(error) });
      }
    },
    [core, onStarted, siteId],
  );

  return { start, run };
}
