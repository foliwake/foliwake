// The steps of a `site.move-storage` operation, as the owner sees them: copy, verify, switch, caches.
import type { MoveStep } from '../../../operations/storage-move/records.js';
import type { Step } from '../../operations/schemas.js';

const STEPS: readonly MoveStep[] = ['copy', 'verify', 'switch', 'caches'];

/** The steps with `current` in `state`, the ones before it done; null: every step done. */
export function stepsAt(current: MoveStep | null, state: Step['state'] = 'running'): Step[] {
  const at = current === null ? STEPS.length : STEPS.indexOf(current);
  return STEPS.map((name, index) => ({
    name,
    state: index < at ? 'succeeded' : index === at ? state : 'pending',
  }));
}
