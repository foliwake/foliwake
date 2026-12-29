// Whether a recorded operation runs, or stopped halfway. Pure (no React).
import type { CoreOperation } from './api/core';

type Shown = Pick<CoreOperation, 'state' | 'abandoned'>;

/** Whether the operation is still waiting or running. */
export const isActive = (operation: Shown): boolean =>
  (operation.state === 'queued' || operation.state === 'running') && !operation.abandoned;

/** Whether it stopped halfway: its worker is gone, or ended without knowing what came of it. */
export const isStopped = (operation: Shown): boolean => Boolean(operation.abandoned) || operation.state === 'unknown';
